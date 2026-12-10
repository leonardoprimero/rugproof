import {
  applyParamsToScript,
  type IFetcher,
  type PlutusScript,
  resolveScriptHash,
} from "@meshsdk/core";
import { type Credential, vestingScript } from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// The lowest layer of the library: the bundled on-chain blueprint, the script
// hashes every other module derives addresses and policy ids from, and small
// Plutus-data and chain-reading helpers. It imports no other module of this
// package, so ./contract.ts, ./sale.ts and ./verify.ts can all build on it
// without import cycles. ./contract.ts re-exports its public part.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** Basis points denominator: 10_000 bps = 100%. */
export const BPS_DENOMINATOR = 10_000n;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

// Aiken prefixes validator titles with their module name, e.g.
// "launch.launch.mint". We match on the "<validator>.<purpose>" suffix so the
// lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The compiled code of the bundled validator `suffix` (e.g. "launch.mint"),
 * before its parameters are applied. Throws if no blueprint was bundled.
 */
export function bundledValidator(suffix: string): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return findValidator(bundledBlueprint, suffix);
}

/**
 * The compiled `launch` minting policy bundled at build time, before its
 * parameters are applied. Throws if none was bundled — build the on-chain
 * component and run the off-chain `just build`.
 */
export function getBundledValidator(): string {
  return bundledValidator("launch.mint");
}

/** Script hash of the contracts-library linear vesting validator. */
export const VESTING_HASH = resolveScriptHash(vestingScript().code, LANGUAGE_VERSION);

let saleCache: { script: PlutusScript; hash: string } | undefined;

/**
 * The `sale` spending validator applied to its one parameter, the
 * contracts-library vesting hash, and its script hash. Every `launch` policy
 * of this build is parameterised with that hash (see ../../spec/sale.md).
 */
export function saleValidator(): { script: PlutusScript; hash: string } {
  if (saleCache === undefined) {
    const code = applyParamsToScript(bundledValidator("sale.spend"), [VESTING_HASH]);
    saleCache = {
      script: { code, version: LANGUAGE_VERSION },
      hash: resolveScriptHash(code, LANGUAGE_VERSION),
    };
  }
  return saleCache;
}

/** What `deserializeDatum` returns: Plutus data as JSON. */
export type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  list?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
export function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

/** `Constr 0 [hash]` (key) or `Constr 1 [hash]` (script) as a Credential. */
export function decodeCredential(value: PlutusJson | undefined): Credential {
  const hash = value?.fields?.[0]?.bytes;
  const index = constrIndex(value);
  if (hash === undefined || (index !== 0 && index !== 1)) {
    throw new Error("Not a credential");
  }
  return { kind: index === 0 ? "key" : "script", hash };
}

/** A Plutus integer. */
export function decodeInt(value: PlutusJson | undefined, what = "datum"): bigint {
  if (value?.int === undefined) throw new Error(`Not a ${what}`);
  return BigInt(value.int);
}

/** A Plutus integer that fits a JS number (POSIX times, basis points). */
export function decodeSafeInt(value: PlutusJson | undefined, what = "datum"): number {
  const n = decodeInt(value, what);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error(`Not a ${what}: integer out of range`);
  }
  return Number(n);
}

/** Structural key of decoded Plutus data, so two encodings of one value compare equal. */
export function plutusKey(value: unknown): string {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
}

/**
 * What the verifier and the sale finder read: any Mesh provider
 * (BlockfrostProvider, YaciProvider, ...) is one. `get` takes a Blockfrost
 * API path.
 */
export type ChainReader = Pick<IFetcher, "get" | "fetchAddressUTxOs">;

/**
 * Blockfrost answers 404, not an empty list, for a policy id with no token.
 * Mesh's provider throws the response as JSON text.
 */
export function isNotFound(error: unknown): boolean {
  if (typeof error !== "string") return false;
  try {
    return JSON.parse(error)?.data?.status_code === 404;
  } catch {
    return false;
  }
}

/** An output of a transaction, as Blockfrost's `txs/{hash}/utxos` lists it. */
export type ChainTxOutput = {
  address: string;
  amount: { unit: string; quantity: string }[];
  inline_datum: string | null;
  output_index?: number;
};

/** An input of a transaction, as Blockfrost's `txs/{hash}/utxos` lists it. */
export type ChainTxInput = {
  tx_hash: string;
  output_index: number;
  address?: string;
  inline_datum?: string | null;
  /** What the spent UTxO held (Blockfrost lists it; a reader may omit it). */
  amount?: { unit: string; quantity: string }[];
  /** A collateral input, spent only if a script fails. */
  collateral?: boolean;
  /** A reference input, read and not spent. */
  reference?: boolean;
};

/** A transaction's inputs and outputs, as Blockfrost's `txs/{hash}/utxos` lists them. */
export type ChainTxUtxos = {
  inputs: ChainTxInput[];
  outputs: ChainTxOutput[];
};

/** The quantity of `unit` in an amount list. */
export function quantityOf(amount: { unit: string; quantity: string }[], unit: string): bigint {
  return amount
    .filter((a) => a.unit === unit)
    .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
}

/**
 * The one transaction that minted `policyId`'s one asset name, or a reason it
 * has none: "not-found" when nothing exists under the policy, "not-single"
 * when there are several asset names or several mints/burns (a launch mints
 * one asset name, once). Throws for text that is not a policy id.
 */
export async function findMintTx(
  chain: ChainReader,
  policyId: string,
): Promise<
  | { found: true; unit: string; mintTxHash: string; tx: ChainTxUtxos }
  | { found: false; reason: "not-found" | "not-single" }
> {
  if (!/^[0-9a-f]{56}$/.test(policyId)) {
    throw new Error(
      `Not a policy id: expected 56 lowercase hexadecimal characters, got "${policyId}"`,
    );
  }
  const assets: { asset: string }[] = await chain
    .get(`assets/policy/${policyId}`)
    .catch((error: unknown) => {
      if (isNotFound(error)) return [];
      throw error;
    });
  if (assets.length === 0) return { found: false, reason: "not-found" };
  if (assets.length > 1) return { found: false, reason: "not-single" };
  const unit = assets[0]!.asset;
  const history: { tx_hash: string }[] = await chain.get(`assets/${unit}/history`);
  if (history.length !== 1) return { found: false, reason: "not-single" };
  const mintTxHash = history[0]!.tx_hash;
  const tx: ChainTxUtxos = await chain.get(`txs/${mintTxHash}/utxos`);
  return { found: true, unit, mintTxHash, tx };
}

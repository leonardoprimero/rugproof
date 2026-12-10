import {
  applyParamsToScript,
  BuiltTx,
  deserializeDatum,
  mConStr0,
  mint,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  spend,
  stringToHex,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  claimParts,
  type Credential,
  lockParts,
  type VestingDatum,
  vestingScript,
  vestingScriptAddress,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";
import {
  chainTime,
  decodeSettings,
  findSettingsUtxo,
  type LaunchpadProvider,
  type SettingsDeployment,
  type SettingsRef,
} from "./settings.js";

// Core, framework-agnostic bindings for the rugproof `launch` minting policy.
// A token can only be minted if, in the same transaction, the team's share is
// locked in the contracts-library linear vesting contract for at least the
// launchpad's floors, and the launch fee is paid (see ../../spec/launch.md).
//
// This module has no Node-only dependencies (no `fs`), so it is safe to import
// in a browser frontend as well as a backend. The on-chain blueprint is bundled
// in at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so consumers never supply the validator. The
// vesting and Settings validators ship precompiled in
// @contracts-library/meshjs.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** Basis points denominator: 10_000 bps = 100%. */
export const BPS_DENOMINATOR = 10_000n;

/**
 * How long a launch transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission. The lock's vesting starts
 * when this window closes.
 */
export const LAUNCH_TTL_MS = 180_000;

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
 * The compiled `launch` minting policy bundled at build time, before its
 * parameters are applied. Throws if none was bundled — build the on-chain
 * component and run the off-chain `just build`.
 */
export function getBundledValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return findValidator(bundledBlueprint, "launch.mint");
}

/** Script hash of the contracts-library linear vesting validator. */
export const VESTING_HASH = resolveScriptHash(vestingScript().code, LANGUAGE_VERSION);

/**
 * The anti-rug floors of a launchpad: every token it launches locks at least
 * `minLockedBps` of its supply for at least `minVestingMs`. They are parameters
 * of the `launch` policy, so they are part of every policy id.
 */
export type LaunchFloors = {
  /** Minimum share of the supply that must be locked, in basis points. */
  minLockedBps: number;
  /** Minimum vesting duration, in milliseconds. */
  minVestingMs: number;
};

/**
 * Throws unless the floors guarantee something and can be met: a whole share
 * in `(0, 10_000]` bps and a whole, positive duration.
 */
export function assertValidFloors(floors: LaunchFloors): void {
  const { minLockedBps, minVestingMs } = floors;
  const whole = Number.isSafeInteger(minLockedBps) && Number.isSafeInteger(minVestingMs);
  if (!(whole && minLockedBps > 0 && minLockedBps <= Number(BPS_DENOMINATOR) && minVestingMs > 0)) {
    throw new Error(
      `Invalid floors: need whole numbers with 0 < minLockedBps <= ${BPS_DENOMINATOR} and minVestingMs > 0, ` +
        `got ${minLockedBps} bps and ${minVestingMs} ms`,
    );
  }
}

/**
 * A launchpad: the Settings instance its policies read and its floors.
 * Everything needed to derive a launch policy id besides the one-shot UTxO.
 * Persist it (see `saveDeployment` in ./node.ts).
 */
export type LaunchpadDeployment = {
  settings: SettingsDeployment;
  floors: LaunchFloors;
};

/** A reference to a UTxO. */
export type OutRef = { txHash: string; outputIndex: number };

/**
 * The `launch` policy of the launchpad (`settings`, `floors`) bound to the
 * one-shot UTxO `utxoRef`, and its policy id. Pure: a verifier recomputes a
 * token's policy id with it from the launch transaction's inputs.
 */
export function launchPolicy(
  settings: Pick<SettingsRef, "policyId" | "tokenName">,
  floors: LaunchFloors,
  utxoRef: OutRef,
): { script: PlutusScript; policyId: string } {
  const code = applyParamsToScript(getBundledValidator(), [
    settings.policyId,
    settings.tokenName,
    VESTING_HASH,
    BigInt(floors.minLockedBps),
    BigInt(floors.minVestingMs),
    mConStr0([utxoRef.txHash, utxoRef.outputIndex]),
  ]);
  return {
    script: { code, version: LANGUAGE_VERSION },
    policyId: resolveScriptHash(code, LANGUAGE_VERSION),
  };
}

/** What a launcher chooses for a new token. */
export type LaunchInput = {
  /** Asset name, as text (UTF-8). */
  tokenName: string;
  /** The whole supply, minted once. */
  supply: bigint;
  /** How much of the supply to lock in vesting. */
  locked: bigint;
  /** How long the lock vests for, in ms, from the end of the validity range. */
  vestingMs: number;
  /**
   * Who claims the lock as it vests. It is also the lock's `locker`, the only
   * one who can recover what is left unclaimed once vesting has ended.
   */
  beneficiary: Credential;
};

export type LaunchTokenParams = LaunchInput & {
  /** The launchpad's Settings instance. */
  settings: SettingsRef;
  floors: LaunchFloors;
  /** The UTxO the launch spends, which makes the policy one-shot. */
  seed: UTxO;
  /** The Settings UTxO, read as a reference input. */
  settingsUtxo: UTxO;
  /** The launch fee and the treasury it goes to, as the Settings UTxO holds them. */
  launchFee: bigint;
  treasury: string;
  /** Upper bound of the validity range (POSIX ms); vesting starts there. */
  validUntil: number;
  /** Network id of the vesting script address: 0 for test networks, 1 for mainnet. */
  networkId: number;
};

/**
 * The parts of a launch transaction: spend the seed, mint the supply under the
 * seed's `launch` policy, lock `locked` of it at the vesting script, pay the
 * fee tagged with the policy id, and read the Settings UTxO. The validity range
 * ends at `validUntil`, where the vesting schedule starts, so the policy sees a
 * schedule that cannot have started before the launch. The rest of the supply
 * goes to the payer's change. Throws for floors `assertValidFloors` refuses.
 */
export function launchTokenParts(p: LaunchTokenParams): {
  parts: PartEntry[];
  policyId: string;
} {
  assertValidFloors(p.floors);
  const { script, policyId } = launchPolicy(p.settings, p.floors, p.seed.input);
  const assetName = stringToHex(p.tokenName);
  const endTime = p.validUntil + p.vestingMs;
  const parts = [
    spend.pubKey({ utxo: p.seed, label: "seed" }),
    mint.plutus({
      script,
      redeemer: { data: mConStr0([]) },
      assets: { [assetName]: p.supply },
      label: "launch",
    }),
    // The lock holds the token only; the builder adds the min-ada it needs.
    lockParts({
      datum: {
        beneficiary: p.beneficiary,
        locker: p.beneficiary,
        vesting: [{ policyId, assetName, total: p.locked }],
        startTime: p.validUntil,
        endTime,
        recoveryTime: endTime + 1,
      },
      networkId: p.networkId,
      minUtxoLovelace: 0n,
    }),
    output({
      address: p.treasury,
      value: { lovelace: p.launchFee },
      datum: { type: "inline", data: policyId },
      label: "fee",
    }),
    referenceInput({ utxo: p.settingsUtxo, label: "settings" }),
    validity({ until: p.validUntil }),
  ];
  return { parts, policyId };
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  list?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

function decodeCredential(value: PlutusJson | undefined): Credential {
  const hash = value?.fields?.[0]?.bytes;
  const index = value?.constructor;
  if (hash === undefined || (index !== 0 && index !== 1 && index !== 0n && index !== 1n)) {
    throw new Error("Not a vesting credential");
  }
  return { kind: Number(index) === 0 ? "key" : "script", hash };
}

function decodeInt(value: PlutusJson | undefined): bigint {
  if (value?.int === undefined) throw new Error("Not a vesting datum");
  return BigInt(value.int);
}

/** Decode a vesting UTxO's inline datum (the inverse of `vestingDatumToData`). */
export function decodeVestingDatum(datumCbor: string): VestingDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [beneficiary, locker, vesting, start, end, recovery] = json.fields ?? [];
  if (vesting?.list === undefined) throw new Error("Not a vesting datum");
  return {
    beneficiary: decodeCredential(beneficiary),
    locker: decodeCredential(locker),
    vesting: vesting.list.map((asset) => {
      const [policyId, assetName, total] = asset.fields ?? [];
      if (policyId?.bytes === undefined || assetName?.bytes === undefined) {
        throw new Error("Not a vesting datum");
      }
      return { policyId: policyId.bytes, assetName: assetName.bytes, total: decodeInt(total) };
    }),
    startTime: Number(decodeInt(start)),
    endTime: Number(decodeInt(end)),
    recoveryTime: Number(decodeInt(recovery)),
  };
}

export type LaunchpadInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: LaunchpadProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  /** The launchpad's Settings instance. */
  settings: SettingsRef;
  floors: LaunchFloors;
};

/** Launch tokens through a launchpad, and claim their vested locks. */
export class Launchpad {
  private readonly input: LaunchpadInput;
  private readonly networkId: number;
  private readonly builder: TxBuilder;

  constructor(input: LaunchpadInput) {
    this.input = input;
    this.networkId = networkConfig(input.network).networkId;
    // One builder builds every launch and claim. It reads protocol parameters
    // and cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /**
   * Build a launch transaction (see `launchTokenParts`), valid until `now`
   * (default: the chain's) plus `LAUNCH_TTL_MS`. The seed is one of the
   * wallet's UTxOs; the fee and treasury are read from the Settings UTxO.
   * Returns the built, UNSIGNED transaction (`await built.sign()` then
   * `await built.submit()`) and the new token's policy id. The build fails
   * script evaluation when the policy rejects the launch.
   */
  launch = async (
    input: LaunchInput,
    now?: number,
  ): Promise<{ built: BuiltTx; policyId: string }> => {
    const validUntil = (now ?? (await chainTime(this.input.provider))) + LAUNCH_TTL_MS;
    const settingsUtxo = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.input.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    const { current } = decodeSettings(settingsUtxo.output.plutusData!, this.networkId).state;
    const { utxos } = await this.builder.readPayer(this.input.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");

    const { parts, policyId } = launchTokenParts({
      ...input,
      settings: this.input.settings,
      floors: this.input.floors,
      seed: toMeshUtxo(seed),
      settingsUtxo,
      launchFee: current.launchFee,
      treasury: current.treasury,
      validUntil,
      networkId: this.networkId,
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, policyId };
  };

  /**
   * The vesting UTxO produced by transaction `txHash` (a launch, or a claim
   * that left a remainder), or undefined if it has none.
   */
  getLockUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const address = vestingScriptAddress(this.networkId);
    const utxos = await this.input.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.address === address);
  };

  /**
   * Build the transaction that claims what `lockUtxo` has vested by `now`
   * (default: the chain's), with the library's `claimParts`. The remainder
   * stays locked under the same datum. The wallet must be the beneficiary.
   * Returns the built, UNSIGNED transaction.
   */
  claim = async (lockUtxo: UTxO, now?: number): Promise<BuiltTx> => {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const parts = claimParts({
      vestingUtxo: lockUtxo,
      datum: decodeVestingDatum(lockUtxo.output.plutusData!),
      validFrom,
      // The remainder holds the token only; the builder adds the min-ada.
      minUtxoLovelace: 0n,
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  };
}

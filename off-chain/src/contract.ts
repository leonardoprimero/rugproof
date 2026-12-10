import {
  applyParamsToScript,
  type BuiltTx,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  minCoin,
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
  type ScriptAuthorizer,
  type VestingDatum,
  vestingDatumToData,
} from "@contracts-library/meshjs";

import {
  BPS_DENOMINATOR,
  type ChainReader,
  decodeCredential,
  decodeInt,
  getBundledValidator,
  LANGUAGE_VERSION,
  type PlutusJson,
  saleValidator,
  VESTING_HASH,
} from "./core.js";
import {
  buyParts,
  closeParts,
  decodeSaleDatum,
  findMintedSale,
  findSaleUtxo,
  isProceedsLockDatum,
  type MintedSale,
  openSaleDatum,
  proceedsAddress,
  type PurchaseQuote,
  type SaleDatum,
  saleAddress,
  saleDatumToData,
} from "./sale.js";
import {
  chainTime,
  decodeSettings,
  findSettingsUtxo,
  type LaunchpadProvider,
  type SettingsDeployment,
  type SettingsRef,
} from "./settings.js";

// Core, framework-agnostic bindings for the rugproof `launch` minting policy
// and the public sale it opens. A token can only be minted if, in the same
// transaction, the team's share is locked in the contracts-library linear
// vesting contract for at least the launchpad's floors, the rest of the supply
// goes to one `sale` UTxO, and the launch fee is paid (see
// ../../spec/launch.md and ../../spec/sale.md).
//
// This module has no Node-only dependencies (no `fs`), so it is safe to import
// in a browser frontend as well as a backend. The on-chain blueprint is bundled
// in at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so consumers never supply the validator. The
// vesting and Settings validators ship precompiled in
// @contracts-library/meshjs.

export {
  BPS_DENOMINATOR,
  type Blueprint,
  bundledBlueprint,
  findValidator,
  getBundledValidator,
  hasBundledBlueprint,
  LANGUAGE_VERSION,
  saleValidator,
  VESTING_HASH,
} from "./core.js";

/**
 * How long a launch transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission. The lock's vesting starts
 * when this window closes.
 */
export const LAUNCH_TTL_MS = 180_000;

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
 * A launchpad: the Settings instance its policies read, its floors, and the
 * hash of the `sale` validator its launches open their sales at. Everything
 * needed to derive a launch policy id besides the one-shot UTxO. Persist it
 * (see `saveDeployment` in ./node.ts).
 */
export type LaunchpadDeployment = {
  settings: SettingsDeployment;
  floors: LaunchFloors;
  /**
   * Script hash of the `sale` validator applied to `VESTING_HASH` (see
   * `saleValidator`), as the deployment's launches are parameterised with it.
   * Anyone can recompute it from the published blueprint.
   */
  saleHash: string;
};

/** A reference to a UTxO. */
export type OutRef = { txHash: string; outputIndex: number };

/**
 * The `launch` policy of the launchpad (`settings`, `floors`, `saleHash`)
 * bound to the one-shot UTxO `utxoRef`, and its policy id. Pure: a verifier
 * recomputes a token's policy id with it from the launch transaction's
 * inputs. `saleHash` defaults to this build's `sale` validator.
 */
export function launchPolicy(
  settings: Pick<SettingsRef, "policyId" | "tokenName">,
  floors: LaunchFloors,
  utxoRef: OutRef,
  saleHash: string = saleValidator().hash,
): { script: PlutusScript; policyId: string } {
  const code = applyParamsToScript(getBundledValidator(), [
    settings.policyId,
    settings.tokenName,
    VESTING_HASH,
    saleHash,
    BigInt(floors.minLockedBps),
    BigInt(floors.minVestingMs),
    mConStr0([utxoRef.txHash, utxoRef.outputIndex]),
  ]);
  return {
    script: { code, version: LANGUAGE_VERSION },
    policyId: resolveScriptHash(code, LANGUAGE_VERSION),
  };
}

/**
 * Throws unless `saleHash` is this build's `sale` validator: a launch opens
 * its sale at the bundled validator's address, which the policy only accepts
 * when its `sale_hash` parameter is that hash.
 */
export function assertBundledSale(saleHash: string): void {
  const bundled = saleValidator().hash;
  if (saleHash !== bundled) {
    throw new Error(
      `The deployment's sale validator (${saleHash}) is not this build's (${bundled}). ` +
        "Use the off-chain build the launchpad was deployed with, or deploy a new one.",
    );
  }
}

/** What a launcher chooses for a new token. */
export type LaunchInput = {
  /** Asset name, as text (UTF-8). */
  tokenName: string;
  /** The whole supply, minted once. */
  supply: bigint;
  /** How much of the supply to lock in vesting. The rest goes to the public sale. */
  locked: bigint;
  /**
   * How long the lock vests for, in ms, from the end of the validity range.
   * The sale's proceeds vest on the same schedule.
   */
  vestingMs: number;
  /**
   * Who claims the lock as it vests. It is also the lock's `locker`, the only
   * one who can recover what is left unclaimed once vesting has ended, and the
   * sale's beneficiary: it claims the proceeds as they vest and closes the sale.
   */
  beneficiary: Credential;
  /**
   * Sale price, in lovelace per unit of the token. Must be positive unless the
   * lock takes the whole supply (then there is no sale).
   */
  price: bigint;
};

export type LaunchTokenParams = LaunchInput & {
  /** The launchpad's Settings instance. */
  settings: SettingsRef;
  floors: LaunchFloors;
  /** The UTxO the launch spends, which makes the policy one-shot. */
  seed: UTxO;
  /** The Settings UTxO, read as a reference input. */
  settingsUtxo: UTxO;
  /**
   * The launch fee, the treasury it goes to, and the sale fee, as the
   * Settings UTxO holds them. The sale copies the treasury and its fee.
   */
  launchFee: bigint;
  treasury: string;
  saleFeeBps: number;
  /** Upper bound of the validity range (POSIX ms); vesting starts there. */
  validUntil: number;
  /** Network id of the script addresses: 0 for test networks, 1 for mainnet. */
  networkId: number;
};

/**
 * The parts of a launch transaction: spend the seed, mint the supply under the
 * seed's `launch` policy, lock `locked` of it at the vesting script, put the
 * rest (if any) up for sale at the `sale` script, pay the fee tagged with the
 * policy id, and read the Settings UTxO. The validity range ends at
 * `validUntil`, where the vesting schedule and the proceeds schedule start, so
 * the policy sees schedules that cannot have started before the launch. No
 * token goes to the payer. Throws for floors `assertValidFloors` refuses, a
 * lock outside `(0, supply]`, or a sale without a positive price.
 */
export function launchTokenParts(p: LaunchTokenParams): {
  parts: PartEntry[];
  policyId: string;
} {
  assertValidFloors(p.floors);
  if (!(p.locked > 0n && p.locked <= p.supply)) {
    throw new Error(`Lock between 1 and the supply (${p.supply}), got ${p.locked}`);
  }
  const rest = p.supply - p.locked;
  if (rest > 0n && p.price <= 0n) {
    throw new Error(`The sale needs a positive price in lovelace per unit, got ${p.price}`);
  }
  const { script, policyId } = launchPolicy(p.settings, p.floors, p.seed.input);
  const assetName = stringToHex(p.tokenName);
  const endTime = p.validUntil + p.vestingMs;
  const sale = openSaleDatum({
    policyId,
    assetName,
    price: p.price,
    beneficiary: p.beneficiary,
    startTime: p.validUntil,
    endTime,
    saleFeeBps: p.saleFeeBps,
    treasury: p.treasury,
  });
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
    // The sale holds the rest of the supply; the builder adds its min-ada.
    rest > 0n &&
      output({
        address: saleAddress(p.networkId),
        value: [{ unit: policyId + assetName, quantity: rest.toString() }],
        datum: { type: "inline", data: saleDatumToData(sale) },
        label: "sale",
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
      return {
        policyId: policyId.bytes,
        assetName: assetName.bytes,
        total: decodeInt(total, "vesting datum"),
      };
    }),
    startTime: Number(decodeInt(start, "vesting datum")),
    endTime: Number(decodeInt(end, "vesting datum")),
    recoveryTime: Number(decodeInt(recovery, "vesting datum")),
  };
}

/**
 * The parts of a claim of what `lockUtxo` has vested by `validFrom`, with the
 * library's `claimParts`: a team lock of tokens or a sale's ada proceeds lock.
 * The remainder stays locked under the same datum, at the same address. A
 * remainder of tokens gets its min-ada from the builder (no lovelace given); a
 * remainder of ada must itself cover the min-UTxO, so the library raises it to
 * that floor, which the vesting contract allows. The vested part goes to the
 * payer, who must be the beneficiary.
 */
export function claimLockParts(p: {
  lockUtxo: UTxO;
  validFrom: number;
  coinsPerUtxoSize: number;
  authorizer?: ScriptAuthorizer;
}): PartEntry[] {
  const datum = decodeVestingDatum(p.lockUtxo.output.plutusData!);
  const adaOnly = datum.vesting.every((a) => a.policyId === "" && a.assetName === "");
  const minUtxoLovelace = adaOnly
    ? minCoin(
        output({
          address: p.lockUtxo.output.address,
          value: [],
          datum: { type: "inline", data: vestingDatumToData(datum) },
        }),
        { coinsPerUtxoSize: p.coinsPerUtxoSize },
      )
    : 0n;
  return claimParts({
    vestingUtxo: p.lockUtxo,
    datum,
    validFrom: p.validFrom,
    minUtxoLovelace,
    authorizer: p.authorizer,
  });
}

/** A vesting datum, or undefined for a UTxO with none or another shape. */
export function tryVestingDatum(utxo: UTxO): VestingDatum | undefined {
  if (utxo.output.plutusData === undefined) return undefined;
  try {
    return decodeVestingDatum(utxo.output.plutusData);
  } catch {
    return undefined;
  }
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
  /**
   * The deployment's `sale` validator hash. When given, it must be this
   * build's (`assertBundledSale`); launches always use this build's.
   */
  saleHash?: string;
  /**
   * Where a sale is looked up by policy id (Blockfrost paths
   * `assets/policy/{id}`, `assets/{unit}/history`, `txs/{hash}/utxos`). The
   * provider by default.
   */
  chain?: ChainReader;
};

/** A live sale: its UTxO, its decoded terms, and how it was opened. */
export type SaleState = { utxo: UTxO; datum: SaleDatum; minted?: MintedSale };

/**
 * Launch tokens through a launchpad, claim their vested locks, and buy from,
 * claim the proceeds of, and close their sales.
 */
export class Launchpad {
  private readonly input: LaunchpadInput;
  readonly networkId: number;
  private readonly builder: TxBuilder;

  constructor(input: LaunchpadInput) {
    if (input.saleHash !== undefined) assertBundledSale(input.saleHash);
    this.input = input;
    this.networkId = networkConfig(input.network).networkId;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /**
   * Build a launch transaction (see `launchTokenParts`), valid until `now`
   * (default: the chain's) plus `LAUNCH_TTL_MS`. The seed is one of the
   * wallet's UTxOs; the fees and treasury are read from the Settings UTxO.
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
      saleFeeBps: current.saleFeeBps,
      validUntil,
      networkId: this.networkId,
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, policyId };
  };

  /**
   * The vesting UTxO produced by transaction `txHash` (a launch, a claim that
   * left a remainder, or a purchase's proceeds lock), or undefined if it has
   * none. Any stake credential.
   */
  getLockUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.input.provider.fetchUTxOs(txHash);
    return utxos.find((u) => isVestingAddress(u.output.address));
  };

  /**
   * Build the transaction that claims what `lockUtxo` has vested by `now`
   * (default: the chain's), with the library's `claimParts`: a team lock of
   * tokens or a sale's ada proceeds lock. The remainder stays locked under the
   * same datum, at the same address. The wallet must be the beneficiary.
   * Returns the built, UNSIGNED transaction.
   */
  claim = async (lockUtxo: UTxO, now?: number): Promise<BuiltTx> => {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { coinsPerUtxoSize } = (await this.builder.chain()).params;
    const parts = claimLockParts({ lockUtxo, validFrom, coinsPerUtxoSize });
    return this.builder.build(parts, { payer: this.input.wallet });
  };

  /**
   * The genuine live sale of `policyId` (see `findSaleUtxo`), or undefined
   * when the token opened no sale or it is sold out or closed. This does not
   * check that the token is a launch of this launchpad: `verifyLaunch` does.
   */
  findSale = async (policyId: string): Promise<SaleState | undefined> => {
    const found = await findSaleUtxo(
      this.input.chain ?? this.input.provider,
      policyId,
      this.networkId,
      this.input.saleHash,
    );
    return found && { utxo: found.utxo, datum: found.minted.datum, minted: found.minted };
  };

  /**
   * The sale UTxO produced by transaction `txHash` (a launch or a purchase),
   * or undefined if it has none.
   */
  getSaleUtxo = async (txHash: string): Promise<SaleState | undefined> => {
    const saleHash = saleValidator().hash;
    const utxos = await this.input.provider.fetchUTxOs(txHash);
    const utxo = utxos.find(
      (u) => scriptHashOf(u.output.address) === saleHash && u.output.plutusData !== undefined,
    );
    return utxo && { utxo, datum: decodeSaleDatum(utxo.output.plutusData!, this.networkId) };
  };

  /** A sale given by policy id (its genuine live sale) or by its UTxO. */
  private saleOf = async (target: string | UTxO): Promise<SaleState> => {
    if (typeof target !== "string") {
      if (target.output.plutusData === undefined) throw new Error("Not a sale UTxO: no datum");
      return { utxo: target, datum: decodeSaleDatum(target.output.plutusData, this.networkId) };
    }
    const sale = await this.findSale(target);
    if (sale === undefined) {
      throw new Error(`No live sale for policy ${target}: none was opened, or it is sold out or closed.`);
    }
    return sale;
  };

  /**
   * Build a purchase of `amount` units from a sale, given by the token's
   * policy id or by the sale UTxO itself (see `buyParts`). The wallet pays the
   * proceeds lock, the fee and the transaction fee, and receives the units.
   * Returns the built, UNSIGNED transaction, what it pays, and the sale it
   * spends. Check the token with `verifyLaunch` before buying.
   */
  buy = async (
    target: string | UTxO,
    amount: bigint,
  ): Promise<{ built: BuiltTx; quote: PurchaseQuote; sale: SaleState }> => {
    const sale = await this.saleOf(target);
    const { params } = await this.builder.chain();
    const { parts, quote } = buyParts({
      saleUtxo: sale.utxo,
      sale: sale.datum,
      amount,
      coinsPerUtxoSize: params.coinsPerUtxoSize,
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, quote, sale };
  };

  /**
   * The sale `policyId`'s mint transaction opened (see `findMintedSale`),
   * whether or not it is still live, or undefined when it opened none.
   */
  getMintedSale = async (policyId: string): Promise<MintedSale | undefined> =>
    findMintedSale(
      this.input.chain ?? this.input.provider,
      policyId,
      this.networkId,
      this.input.saleHash,
    );

  /**
   * The proceeds locks of a sale still at the vesting script: ada only, for
   * its beneficiary, on its proceeds schedule, at the vesting address with the
   * stake credential of the sale's `address`. Claim each with `claim`.
   */
  getProceedsLocks = async (sale: { address: string; datum: SaleDatum }): Promise<UTxO[]> => {
    const utxos = await this.input.provider.fetchAddressUTxOs(proceedsAddress(sale.address));
    return utxos.filter((u) => {
      const datum = tryVestingDatum(u);
      return datum !== undefined && isProceedsLockDatum(datum, sale.datum);
    });
  };

  /**
   * Build the transaction that closes a sale (see `closeParts`), given by
   * policy id or by its UTxO, valid from `now` (default: the chain's). The
   * wallet must be the beneficiary; it receives the unsold tokens and the
   * sale's ada. Throws before `proceedsEnd`, when the validator would reject
   * it. Returns the built, UNSIGNED transaction.
   */
  close = async (
    target: string | UTxO,
    now?: number,
    authorizer?: ScriptAuthorizer,
  ): Promise<{ built: BuiltTx; sale: SaleState }> => {
    const sale = await this.saleOf(target);
    const validFrom = now ?? (await chainTime(this.input.provider));
    if (validFrom <= sale.datum.proceedsEnd) {
      throw new Error(
        `The sale can only be closed after ${new Date(sale.datum.proceedsEnd).toISOString()}.`,
      );
    }
    const parts = closeParts({ saleUtxo: sale.utxo, sale: sale.datum, validFrom, authorizer });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, sale };
  };
}

/** The payment script hash of a bech32 address, or "" for a key address. */
function scriptHashOf(address: string): string {
  if (!address.startsWith("addr")) return "";
  try {
    return deserializeAddress(address).scriptHash;
  } catch {
    return "";
  }
}

/** Is `address` at the contracts-library vesting script, with any stake credential? */
export function isVestingAddress(address: string): boolean {
  return scriptHashOf(address) === VESTING_HASH;
}

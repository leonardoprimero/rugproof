import { deserializeAddress, type UTxO } from "@meshsdk/core";
import { type Credential, vestedQuantity, type VestingDatum } from "@contracts-library/meshjs";

import {
  BPS_DENOMINATOR,
  decodeVestingDatum,
  type LaunchFloors,
  type LaunchpadDeployment,
  launchPolicy,
  VESTING_HASH,
} from "./contract.js";
import { type ChainReader, type ChainTxOutput, findMintTx, quantityOf } from "./core.js";
import {
  type Holding,
  maxPurchase,
  mintedSaleIn,
  releasedNow,
  type SalePurchase,
  traceSale,
} from "./sale.js";
import { chainTime, settingsRefFor } from "./settings.js";

// The verifier: given a policy id, tell a token holder whether the token was
// launched by this launchpad, and so whether the team's share is locked.
//
// It trusts no metadata and no registry. It takes the transaction that minted
// the token and, for each of that transaction's inputs, applies the
// launchpad's parameters and the input's reference to the `launch` script
// (`launchPolicy`). Only when one of those hashes is the policy id was the
// token minted under the `launch` policy, which guaranteed the lock in that
// same transaction (see ../../spec/launch.md, "Verifying a token").
//
// It reads the chain through a Blockfrost-compatible API with these paths:
//   assets/policy/{policy_id}            the token under the policy
//   assets/{unit}/history                its mint transaction
//   txs/{hash}/utxos                     that transaction's inputs and outputs
//   addresses/{address}/utxos/{unit}     the lock's and the sale's UTxOs now
//   addresses/{address}/utxos            a sold-out sale's last UTxO
//   txs/{hash}/redeemers                 each purchase's Buy redeemer
//   scripts/datum/{hash}/cbor            its data (the units bought)
//   blocks/latest                        the chain's time
//
// It reads them one at a time, never in parallel bursts (free provider tiers
// rate-limit).

export type { ChainReader };

/** The team's lock, as the launch created it and as it stands now. */
export type LockReport = {
  /** Address of the lock at the vesting contract. */
  address: string;
  /** Quantity locked at launch. */
  locked: bigint;
  /** `locked` as a share of the supply, in basis points (rounded down). */
  shareBps: number;
  /** The schedule releases `locked` linearly from `startTime` to `endTime` (POSIX ms). */
  startTime: number;
  endTime: number;
  /** Who can claim what has vested. */
  beneficiary: Credential;
  /** How much the schedule has released by `now`, claimed or not. */
  vested: bigint;
  /** How much nobody can move yet: `locked - vested`. */
  stillLocked: bigint;
  /** How much has left the vesting contract since the launch. */
  withdrawn: bigint;
  /** The lock's UTxOs at the vesting contract now; the beneficiary claims from them. */
  utxos: UTxO[];
};

/**
 * The public sale a launch opened, as the mint transaction wrote it and as
 * it stands now. Every term is immutable: the launch wrote it once.
 */
export type SaleReport = {
  /** The sale script address the mint transaction put the sale at. */
  address: string;
  /** Lovelace per unit. */
  price: bigint;
  /** Units put up for sale at launch: the supply less the team lock. */
  forSale: bigint;
  /** Largest purchase per transaction: in basis points of `forSale`, and in units. */
  maxBuyBps: number;
  maxPerPurchase: bigint;
  /** No purchase before this time (POSIX ms). */
  saleStart: number;
  /** The sale is released linearly over `saleRampMs`, all of it at `rampEnd` (POSIX ms). */
  saleRampMs: number;
  rampEnd: number;
  /** Every purchase's ada vests for the team over exactly this many ms, from the purchase. */
  proceedsDuration: number;
  /** The team may close the sale and take the unsold units after this time (POSIX ms). */
  closeAfter: number;
  /** The launchpad's fee on each purchase, in basis points of its cost, paid on top. */
  feeBps: number;
  treasury: string;
  /** Who receives the proceeds (through vesting) and may close: the team lock's beneficiary. */
  beneficiary: Credential;
  /**
   * "live": units left to buy; "sold-out": every unit sold; "ended": no UTxO
   * descends from the launch's sale through purchases any more, so the team
   * closed it (after `closeAfter`), and what it had sold is not traced.
   */
  status: "live" | "sold-out" | "ended";
  /**
   * The genuine sale UTxO now (live or sold out): buy from it, or close it
   * after `closeAfter`. Null once the sale has ended.
   */
  utxo: UTxO | null;
  /** Units sold so far and still for sale; null once the sale has ended. */
  sold: bigint | null;
  remaining: bigint | null;
  /** `sold * price`: the lovelace locked for the team by the purchases (fees apart). */
  raised: bigint | null;
  /**
   * The release ramp now (`releasedNow`): units released so far, the most one
   * purchase may take now, and when the next unit is released (POSIX ms, null
   * once everything is released). Null once the sale has ended.
   */
  released: bigint | null;
  buyableNow: bigint | null;
  nextUnitAt: number | null;
  /** Every purchase, oldest first, found by following the sale from the launch. */
  purchases: SalePurchase[];
  /** Where the purchased units went, per address, largest first: the sale's concentration. */
  buyers: Holding[];
};

export type LaunchReport =
  | {
      policyId: string;
      launched: false;
      /**
       * "not-found": no token was ever minted under this policy id.
       * "not-launch": tokens exist, but not minted by this launchpad.
       */
      reason: "not-found" | "not-launch";
    }
  | {
      policyId: string;
      launched: true;
      /** Asset name, hex. */
      assetName: string;
      /** The whole supply, minted once in `mintTxHash`. */
      supply: bigint;
      mintTxHash: string;
      /** The chain's time the report was made at (POSIX ms). */
      now: number;
      lock: LockReport;
      /** Every other output of the mint transaction that received the token. */
      distribution: Holding[];
      /**
       * The launchpad's floors, immutable and part of the policy id: the
       * guarantees above hold only as strongly as these values.
       */
      floors: LaunchFloors;
      /** The public sale the launch opened, or null when the lock took the whole supply. */
      sale: SaleReport | null;
      /**
       * Units of the token the mint transaction put anywhere but the team
       * lock and the sale: tokens the team (or anyone) received free at
       * launch. The `launch` policy makes this 0.
       */
      freeAtLaunch: bigint;
    };

type TxOutput = ChainTxOutput;

/** A vesting datum, or undefined for a datum of another shape. */
function tryVestingDatum(datumCbor: string | null | undefined): VestingDatum | undefined {
  if (datumCbor === null || datumCbor === undefined) return undefined;
  try {
    return decodeVestingDatum(datumCbor);
  } catch {
    return undefined;
  }
}

/** The vesting datum of an output at the vesting contract, or undefined. */
function vestingDatumOf(output: TxOutput): VestingDatum | undefined {
  // Shelley addresses only: a Byron one has no payment credential to check.
  if (output.inline_datum === null || !output.address.startsWith("addr")) return undefined;
  if (deserializeAddress(output.address).scriptHash !== VESTING_HASH) return undefined;
  return tryVestingDatum(output.inline_datum);
}

const datumKey = (d: VestingDatum) =>
  JSON.stringify(d, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/**
 * Check whether `policyId` is a `launch` policy of the launchpad in
 * `deployment`, and report its lock, its public sale (terms, progress,
 * release ramp and buyers), the launchpad's floors, and where its supply went
 * (with the units anyone got free at launch, which the policy makes 0). A policy id
 * that is not one gives a negative report. Throws for text that is not a
 * policy id, and when the chain cannot be read.
 */
export async function verifyLaunch(
  chain: ChainReader,
  deployment: LaunchpadDeployment,
  policyId: string,
): Promise<LaunchReport> {
  const negative = (reason: "not-found" | "not-launch"): LaunchReport => ({
    policyId,
    launched: false,
    reason,
  });

  // A launch mints one asset name, once: any other history is not a launch.
  const mint = await findMintTx(chain, policyId);
  if (!mint.found) return negative(mint.reason === "not-found" ? "not-found" : "not-launch");
  const { unit, mintTxHash, tx } = mint;

  // The proof: the policy id recomputes from one of the transaction's inputs.
  // The policy's hash commits to every parameter, so a match means the token
  // was minted under the launchpad's `launch` policy and its floors.
  const settings = settingsRefFor(deployment.settings, 0); // network-independent part
  const launched = tx.inputs.some(
    (input) =>
      launchPolicy(
        settings,
        deployment.floors,
        { txHash: input.tx_hash, outputIndex: input.output_index },
        deployment.saleHash,
      ).policyId === policyId,
  );
  if (!launched) return negative("not-launch");

  // No token existed before this transaction, so its outputs hold the supply.
  const assetName = unit.slice(policyId.length);
  const supply = tx.outputs.reduce((sum, o) => sum + quantityOf(o.amount, unit), 0n);

  // The lock the policy required: at the vesting contract, scheduling exactly
  // this token for what it holds, at or above the floors.
  const { minLockedBps, minVestingMs } = deployment.floors;
  const lockOutput = tx.outputs.find((output) => {
    const datum = vestingDatumOf(output);
    const scheduled = datum?.vesting;
    return (
      datum !== undefined &&
      scheduled?.length === 1 &&
      scheduled[0]!.policyId === policyId &&
      scheduled[0]!.assetName === assetName &&
      scheduled[0]!.total === quantityOf(output.amount, unit) &&
      scheduled[0]!.total * BPS_DENOMINATOR >= supply * BigInt(minLockedBps) &&
      datum.endTime - datum.startTime >= minVestingMs
    );
  });
  if (lockOutput === undefined) {
    throw new Error(`The mint transaction ${mintTxHash} has no lock the launch policy accepts`);
  }
  const datum = vestingDatumOf(lockOutput)!;
  const locked = datum.vesting[0]!.total;

  // Claims keep the remainder at the same address under the same datum.
  const now = await chainTime(chain);
  const utxos = (await chain.fetchAddressUTxOs(lockOutput.address, unit)).filter((u) => {
    const current = tryVestingDatum(u.output.plutusData);
    return current !== undefined && datumKey(current) === datumKey(datum);
  });
  const held = utxos.reduce((sum, u) => sum + quantityOf(u.output.amount, unit), 0n);
  const vested = vestedQuantity(locked, datum.startTime, datum.endTime, now);

  // The sale the launch opened, followed purchase by purchase to where it
  // stands now: a copy with the same datum is not it (see ./sale.ts).
  const minted = mintedSaleIn(mint, deployment.saleHash);
  const saleOutput =
    minted === undefined
      ? undefined
      : tx.outputs.find((o, i) => (o.output_index ?? i) === minted.outputIndex);
  let sale: SaleReport | null = null;
  if (minted !== undefined) {
    const traced = await traceSale(chain, minted);
    const terms = minted.datum;
    const purchases = traced.status === "ended" ? [] : traced.purchases;
    const remaining =
      traced.status === "ended" ? null : quantityOf(traced.utxo.output.amount, unit);
    const sold = remaining === null ? null : minted.forSale - remaining;
    const ramp = remaining === null ? null : releasedNow(terms, remaining, now);
    const perBuyer = new Map<string, bigint>();
    for (const p of purchases) {
      for (const r of p.recipients) {
        perBuyer.set(r.address, (perBuyer.get(r.address) ?? 0n) + r.quantity);
      }
    }
    sale = {
      address: minted.address,
      price: terms.price,
      forSale: minted.forSale,
      maxBuyBps: terms.maxBuyBps,
      maxPerPurchase: maxPurchase(terms),
      saleStart: terms.saleStart,
      saleRampMs: terms.saleRampMs,
      rampEnd: terms.saleStart + terms.saleRampMs,
      proceedsDuration: terms.proceedsDuration,
      closeAfter: terms.closeAfter,
      feeBps: terms.feeBps,
      treasury: terms.treasury,
      beneficiary: terms.beneficiary,
      status: traced.status,
      utxo: traced.status === "ended" ? null : traced.utxo,
      sold,
      remaining,
      raised: sold === null ? null : sold * terms.price,
      released: ramp?.released ?? null,
      buyableNow: ramp?.buyableNow ?? null,
      nextUnitAt: ramp?.nextUnitAt ?? null,
      purchases,
      buyers: [...perBuyer.entries()]
        .map(([address, quantity]) => ({ address, quantity }))
        .sort((a, b) => (b.quantity > a.quantity ? 1 : b.quantity < a.quantity ? -1 : 0)),
    };
  }
  const freeAtLaunch = tx.outputs
    .filter((o) => o !== lockOutput && o !== saleOutput)
    .reduce((sum, o) => sum + quantityOf(o.amount, unit), 0n);

  return {
    policyId,
    launched: true,
    assetName,
    supply,
    mintTxHash,
    now,
    lock: {
      address: lockOutput.address,
      locked,
      shareBps: Number((locked * BPS_DENOMINATOR) / supply),
      startTime: datum.startTime,
      endTime: datum.endTime,
      beneficiary: datum.beneficiary,
      vested,
      stillLocked: locked - vested,
      withdrawn: locked - held,
      utxos,
    },
    distribution: tx.outputs
      .filter((o) => o !== lockOutput && quantityOf(o.amount, unit) > 0n)
      .map((o) => ({ address: o.address, quantity: quantityOf(o.amount, unit) })),
    floors: deployment.floors,
    sale,
    freeAtLaunch,
  };
}

import { deserializeAddress, type IFetcher, type UTxO } from "@meshsdk/core";
import { type Credential, vestedQuantity, type VestingDatum } from "@contracts-library/meshjs";

import {
  BPS_DENOMINATOR,
  decodeVestingDatum,
  type LaunchpadDeployment,
  launchPolicy,
  VESTING_HASH,
} from "./contract.js";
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
//   addresses/{address}/utxos/{unit}     the lock's UTxOs now
//   blocks/latest                        the chain's time

/**
 * What the verifier reads: any Mesh provider (BlockfrostProvider,
 * YaciProvider, ...) is one. `get` takes a Blockfrost API path.
 */
export type ChainReader = Pick<IFetcher, "get" | "fetchAddressUTxOs">;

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

/** Where a quantity of the token went in its mint transaction. */
export type Holding = { address: string; quantity: bigint };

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
    };

type TxUtxos = {
  inputs: { tx_hash: string; output_index: number }[];
  outputs: {
    address: string;
    amount: { unit: string; quantity: string }[];
    inline_datum: string | null;
  }[];
};
type TxOutput = TxUtxos["outputs"][number];

function quantityOf(amount: { unit: string; quantity: string }[], unit: string): bigint {
  return amount
    .filter((a) => a.unit === unit)
    .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
}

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

/**
 * Blockfrost answers 404, not an empty list, for a policy id with no token.
 * Mesh's provider throws the response as JSON text.
 */
function isNotFound(error: unknown): boolean {
  if (typeof error !== "string") return false;
  try {
    return JSON.parse(error)?.data?.status_code === 404;
  } catch {
    return false;
  }
}

const datumKey = (d: VestingDatum) =>
  JSON.stringify(d, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/**
 * Check whether `policyId` is a `launch` policy of the launchpad in
 * `deployment`, and report its lock and where its supply went. A policy id
 * that is not one gives a negative report. Throws for text that is not a
 * policy id, and when the chain cannot be read.
 */
export async function verifyLaunch(
  chain: ChainReader,
  deployment: LaunchpadDeployment,
  policyId: string,
): Promise<LaunchReport> {
  if (!/^[0-9a-f]{56}$/.test(policyId)) {
    throw new Error(
      `Not a policy id: expected 56 lowercase hexadecimal characters, got "${policyId}"`,
    );
  }
  const negative = (reason: "not-found" | "not-launch"): LaunchReport => ({
    policyId,
    launched: false,
    reason,
  });

  // A launch mints one asset name, once: any other history is not a launch.
  const assets: { asset: string }[] = await chain
    .get(`assets/policy/${policyId}`)
    .catch((error: unknown) => {
      if (isNotFound(error)) return [];
      throw error;
    });
  if (assets.length === 0) return negative("not-found");
  if (assets.length > 1) return negative("not-launch");
  const unit = assets[0]!.asset;
  const history: { tx_hash: string }[] = await chain.get(`assets/${unit}/history`);
  if (history.length !== 1) return negative("not-launch");
  const mintTxHash = history[0]!.tx_hash;
  const tx: TxUtxos = await chain.get(`txs/${mintTxHash}/utxos`);

  // The proof: the policy id recomputes from one of the transaction's inputs.
  // The policy's hash commits to every parameter, so a match means the token
  // was minted under the launchpad's `launch` policy and its floors.
  const settings = settingsRefFor(deployment.settings, 0); // network-independent part
  const launched = tx.inputs.some(
    (input) =>
      launchPolicy(settings, deployment.floors, {
        txHash: input.tx_hash,
        outputIndex: input.output_index,
      }).policyId === policyId,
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
  };
}

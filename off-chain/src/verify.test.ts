import {
  pubKeyAddress,
  serializeAddressObj,
  serializeData,
  stringToHex,
  type UTxO,
} from "@meshsdk/core";
import {
  type VestingDatum,
  vestingDatumToData,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  hasBundledBlueprint,
  type LaunchpadDeployment,
  launchPolicy,
  saleValidator,
} from "./contract.js";
import { settingsRefFor } from "./settings.js";
import { type ChainReader, verifyLaunch } from "./verify.js";

// The verifier reads the chain through a Blockfrost-compatible API. These
// tests serve it a made-up launch: a fake that answers the Blockfrost paths
// the verifier asks for, and fails on any other, as an indexer answers 404.

const bundled = hasBundledBlueprint();

const DEPLOYMENT: LaunchpadDeployment = {
  settings: {
    seedUtxo: { txHash: "00".repeat(32), outputIndex: 9 },
    authKeyHash: "aa".repeat(28),
    applyDelay: 0,
  },
  floors: {
    minLockedBps: 2_000,
    minVestingMs: 600_000,
    minRaise: 1_200_000_000,
    minSaleDelayMs: 60_000,
    maxBuyBps: 500,
  },
  saleHash: bundled ? saleValidator().hash : "",
};
const SETTINGS = settingsRefFor(DEPLOYMENT.settings, 0);

const MINT_TX = "11".repeat(32);
const SEED = { txHash: "22".repeat(32), outputIndex: 3 };
const OTHER_INPUT = { txHash: "33".repeat(32), outputIndex: 0 };
const TEAM_KEY = "bb".repeat(28);
const LAUNCHER = serializeAddressObj(pubKeyAddress("cc".repeat(28)), 0);
const MARKET = serializeAddressObj(pubKeyAddress("dd".repeat(28)), 0);
const VESTING = vestingScriptAddress(0);
const NAME = stringToHex("RUG");
const START = 1_800_000_000_000;
const END = START + 600_000;

type Output = { address: string; amount: { unit: string; quantity: string }[]; inline_datum: string | null };

function lockDatum(policyId: string, total: bigint): string {
  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: TEAM_KEY },
    locker: { kind: "key", hash: TEAM_KEY },
    vesting: [{ policyId, assetName: NAME, total }],
    startTime: START,
    endTime: END,
    recoveryTime: END + 1,
  };
  return serializeData(vestingDatumToData(datum), "Mesh");
}

function tokens(unit: string, quantity: bigint, lovelace = "2000000") {
  return [
    { unit: "lovelace", quantity: lovelace },
    { unit, quantity: quantity.toString() },
  ];
}

/**
 * A chain where `policyId` minted 1,000,000 RUG in `MINT_TX`, spending
 * `inputs`: 200,000 locked at the vesting contract, 700,000 to the launcher,
 * 100,000 to a market address. Since then the team claimed 30,000, so the
 * lock now holds 170,000. The chain's time is a quarter into the schedule.
 */
function fakeChain(policyId: string, inputs: { txHash: string; outputIndex: number }[]) {
  const unit = policyId + NAME;
  const datum = lockDatum(policyId, 200_000n);
  const outputs: Output[] = [
    { address: VESTING, amount: tokens(unit, 200_000n), inline_datum: datum },
    { address: LAUNCHER, amount: tokens(unit, 700_000n), inline_datum: null },
    { address: MARKET, amount: tokens(unit, 100_000n), inline_datum: null },
    {
      address: serializeAddressObj(pubKeyAddress("ee".repeat(28)), 0),
      amount: [{ unit: "lovelace", quantity: "5000000" }],
      inline_datum: serializeData(policyId, "Mesh"),
    },
  ];
  const remainder: UTxO = {
    input: { txHash: "44".repeat(32), outputIndex: 0 },
    output: { address: VESTING, amount: tokens(unit, 170_000n), plutusData: datum },
  };
  const responses: Record<string, unknown> = {
    [`assets/policy/${policyId}`]: [{ asset: unit, quantity: "1000000" }],
    [`assets/${unit}/history`]: [{ tx_hash: MINT_TX, amount: "1000000", action: "minted" }],
    [`txs/${MINT_TX}/utxos`]: {
      hash: MINT_TX,
      inputs: inputs.map((i) => ({ tx_hash: i.txHash, output_index: i.outputIndex })),
      outputs: outputs.map((o, i) => ({ ...o, output_index: i })),
    },
    "blocks/latest": { time: (START + 150_000) / 1000 },
  };
  const chain: ChainReader = {
    get: async (path: string) => {
      if (!(path in responses)) throw new Error(`404: ${path}`);
      return responses[path];
    },
    fetchAddressUTxOs: async (address: string, asset?: string) =>
      address === VESTING && asset === unit ? [remainder] : [],
  };
  return { chain, remainder };
}

describe.runIf(bundled)("verifyLaunch", () => {
  it("reports a token launched by the launchpad: its lock, schedule and distribution", async () => {
    const { policyId } = launchPolicy(SETTINGS, DEPLOYMENT.floors, SEED);
    const { chain, remainder } = fakeChain(policyId, [OTHER_INPUT, SEED]);

    expect(await verifyLaunch(chain, DEPLOYMENT, policyId)).toEqual({
      policyId,
      launched: true,
      assetName: NAME,
      supply: 1_000_000n,
      mintTxHash: MINT_TX,
      now: START + 150_000,
      lock: {
        address: VESTING,
        locked: 200_000n,
        shareBps: 2_000,
        startTime: START,
        endTime: END,
        beneficiary: { kind: "key", hash: TEAM_KEY },
        vested: 50_000n,
        stillLocked: 150_000n,
        withdrawn: 30_000n,
        utxos: [remainder],
      },
      distribution: [
        { address: LAUNCHER, quantity: 700_000n },
        { address: MARKET, quantity: 100_000n },
      ],
    });
  });

  it("gives a negative report for a policy id with no token", async () => {
    const { chain } = fakeChain("ab".repeat(28), [SEED]);
    const unrelated = "cd".repeat(28);
    const missing: ChainReader = {
      ...chain,
      get: async (path) => (path === `assets/policy/${unrelated}` ? [] : chain.get(path)),
    };

    expect(await verifyLaunch(missing, DEPLOYMENT, unrelated)).toEqual({
      policyId: unrelated,
      launched: false,
      reason: "not-found",
    });
  });

  // Blockfrost answers 404, not an empty list, for a policy id with no token,
  // and Mesh's provider throws the response as JSON text.
  const providerError = (status: number) =>
    JSON.stringify({ data: { status_code: status, error: "x", message: "x" }, headers: {} });

  it("gives a negative report when the provider answers 404 for the policy id", async () => {
    const { chain } = fakeChain("ab".repeat(28), [SEED]);
    const unrelated = "cd".repeat(28);
    const missing: ChainReader = {
      ...chain,
      get: async (path) => {
        if (path === `assets/policy/${unrelated}`) throw providerError(404);
        return chain.get(path);
      },
    };

    expect(await verifyLaunch(missing, DEPLOYMENT, unrelated)).toEqual({
      policyId: unrelated,
      launched: false,
      reason: "not-found",
    });
  });

  it("throws when the provider fails for another reason", async () => {
    const { chain } = fakeChain("ab".repeat(28), [SEED]);
    const unrelated = "cd".repeat(28);
    const failing: ChainReader = {
      ...chain,
      get: async () => {
        throw providerError(500);
      },
    };

    await expect(verifyLaunch(failing, DEPLOYMENT, unrelated)).rejects.toBe(providerError(500));
  });

  it("gives a negative report when a lock is present but the policy id does not recompute", async () => {
    // Same transaction shape, vesting output included, but the policy is not
    // the launchpad's `launch` policy applied to any of the inputs.
    const policyId = "ab".repeat(28);
    const { chain } = fakeChain(policyId, [OTHER_INPUT, SEED]);

    expect(await verifyLaunch(chain, DEPLOYMENT, policyId)).toEqual({
      policyId,
      launched: false,
      reason: "not-launch",
    });
  });

  it("gives a negative report for a launch policy of different floors", async () => {
    const floors = { ...DEPLOYMENT.floors, minLockedBps: 1_000 };
    const { policyId } = launchPolicy(SETTINGS, floors, SEED);
    const { chain } = fakeChain(policyId, [SEED]);

    expect(await verifyLaunch(chain, DEPLOYMENT, policyId)).toMatchObject({
      launched: false,
      reason: "not-launch",
    });
  });

  it.each([
    ["minimum raise", { minRaise: 1 }],
    ["sale delay", { minSaleDelayMs: 0 }],
    ["purchase cap", { maxBuyBps: 10_000 }],
  ])("gives a negative report for a launch policy of another %s", async (_, change) => {
    const { policyId } = launchPolicy(SETTINGS, { ...DEPLOYMENT.floors, ...change }, SEED);
    const { chain } = fakeChain(policyId, [SEED]);

    expect(await verifyLaunch(chain, DEPLOYMENT, policyId)).toMatchObject({
      launched: false,
      reason: "not-launch",
    });
  });

  it("gives a negative report for a launch policy bound to another sale validator", async () => {
    const { policyId } = launchPolicy(SETTINGS, DEPLOYMENT.floors, SEED, "ef".repeat(28));
    const { chain } = fakeChain(policyId, [SEED]);

    expect(await verifyLaunch(chain, DEPLOYMENT, policyId)).toMatchObject({
      launched: false,
      reason: "not-launch",
    });
  });

  it("refuses text that is not a policy id", async () => {
    const { chain } = fakeChain("ab".repeat(28), [SEED]);
    await expect(verifyLaunch(chain, DEPLOYMENT, "assets/../x")).rejects.toThrow(/policy id/);
  });
});

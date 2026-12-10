import {
  type Data,
  pubKeyAddress,
  resolveDataHash,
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
import {
  buyRedeemer,
  closeRedeemer,
  type Holding,
  type SaleDatum,
  saleAddress,
  saleDatumToData,
} from "./sale.js";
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
    saleRampMs: 1_200_000,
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

const TREASURY = serializeAddressObj(pubKeyAddress("ee".repeat(28)), 0);
const BUYER_A = serializeAddressObj(pubKeyAddress("a1".repeat(28)), 0);
const BUYER_B = serializeAddressObj(pubKeyAddress("b2".repeat(28)), 0);
const BUY_1 = "51".repeat(32);
const BUY_2 = "52".repeat(32);
const BUY_3 = "53".repeat(32);
const BUY_4 = "54".repeat(32);
const COPY_TX = "55".repeat(32);
const CLOSE_TX = "56".repeat(32);
/** The sale opens a minute after the lock starts and is released over 20 minutes. */
const SALE_START = START + 60_000;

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

/** 800,000 RUG at 1,500 lovelace, 5% per purchase, released over 20 minutes. */
function saleTerms(policyId: string): SaleDatum {
  return {
    policyId,
    assetName: NAME,
    price: 1_500n,
    forSale: 800_000n,
    maxBuyBps: 500,
    saleRampMs: 1_200_000,
    saleStart: SALE_START,
    beneficiary: { kind: "key", hash: TEAM_KEY },
    proceedsDuration: 600_000,
    closeAfter: END,
    feeBps: 100,
    treasury: TREASURY,
  };
}

function tokens(unit: string, quantity: bigint, lovelace = "2000000") {
  return [
    { unit: "lovelace", quantity: lovelace },
    { unit, quantity: quantity.toString() },
  ];
}

/** A Blockfrost input entry. */
function input(
  txHash: string,
  outputIndex: number,
  address?: string,
  inlineDatum?: string | null,
  amount?: { unit: string; quantity: string }[],
) {
  return { tx_hash: txHash, output_index: outputIndex, address, inline_datum: inlineDatum, amount, collateral: false, reference: false };
}

/**
 * A chain where `policyId` minted 1,000,000 RUG in `MINT_TX`, spending
 * `inputs`. With `sale` (the default, a real launch's shape): 200,000 locked
 * at the vesting contract, 800,000 on sale, and three purchases since: buyer
 * A 30,000, buyer B 10,000, buyer A 5,000; at the sale address, besides the
 * live sale, a copy with the same datum and more units. "sold-out" adds a
 * fourth purchase of the last 755,000 by B; "ended" has the team close the
 * sale after the third and put a UTxO with its datum back. Without `sale`:
 * 700,000 to the launcher and 100,000 to a market address instead. Since the
 * launch the team claimed 30,000 of its lock, which holds 170,000 now. The
 * chain's time is `now` (a quarter into the lock by default).
 */
function fakeChain(
  policyId: string,
  inputs: { txHash: string; outputIndex: number }[],
  options: { sale?: "live" | "sold-out" | "ended" | false; now?: number } = {},
) {
  const { sale = "live", now = START + 150_000 } = options;
  const unit = policyId + NAME;
  const datum = lockDatum(policyId, 200_000n);
  const saleAddr = saleAddress(0);
  const saleDatum = serializeData(saleDatumToData(saleTerms(policyId)), "Mesh");
  const outputs: Output[] = [
    { address: VESTING, amount: tokens(unit, 200_000n), inline_datum: datum },
    ...(sale === false
      ? [
          { address: LAUNCHER, amount: tokens(unit, 700_000n), inline_datum: null },
          { address: MARKET, amount: tokens(unit, 100_000n), inline_datum: null },
        ]
      : [{ address: saleAddr, amount: tokens(unit, 800_000n), inline_datum: saleDatum }]),
    {
      address: TREASURY,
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
      inputs: inputs.map((i) => input(i.txHash, i.outputIndex, LAUNCHER)),
      outputs: outputs.map((o, i) => ({ ...o, output_index: i })),
    },
    "blocks/latest": { time: now / 1000 },
  };
  const saleUtxo = (txHash: string, units: bigint): UTxO => ({
    input: { txHash, outputIndex: 0 },
    output: {
      address: saleAddr,
      amount: units > 0n ? tokens(unit, units) : [{ unit: "lovelace", quantity: "2000000" }],
      plutusData: saleDatum,
    },
  });
  /**
   * Transaction `txHash` spends `from` with `redeemer`, leaving `left` and
   * sending `to`; the payer's own input holds `held` units of the token.
   */
  const step = (
    txHash: string,
    from: [string, number],
    redeemer: Data,
    left: bigint | null,
    to: Holding[],
    held = 0n,
  ) => {
    const cbor = serializeData(redeemer, "Mesh");
    const hash = resolveDataHash(cbor, "CBOR");
    const payerAmount = held > 0n ? tokens(unit, held, "900000000") : [{ unit: "lovelace", quantity: "900000000" }];
    responses[`txs/${txHash}/utxos`] = {
      inputs: [
        input("99".repeat(32), 0, to[0]?.address ?? LAUNCHER, null, payerAmount),
        input(from[0], from[1], saleAddr, saleDatum, saleUtxo(from[0], 0n).output.amount),
      ],
      outputs: [
        ...(left === null ? [] : [{ address: saleAddr, amount: saleUtxo(txHash, left).output.amount, inline_datum: saleDatum, output_index: 0 }]),
        ...to.map((h, i) => ({ address: h.address, amount: tokens(unit, h.quantity), inline_datum: null, output_index: i + 1 })),
      ],
    };
    responses[`txs/${txHash}/redeemers`] = [
      { tx_index: 1, purpose: "spend", script_hash: saleValidator().hash, redeemer_data_hash: hash },
    ];
    responses[`scripts/datum/${hash}/cbor`] = { cbor };
  };
  const atSale: UTxO[] = [];
  if (sale !== false) {
    step(BUY_1, [MINT_TX, 1], buyRedeemer(30_000n), 770_000n, [{ address: BUYER_A, quantity: 30_000n }]);
    step(BUY_2, [BUY_1, 0], buyRedeemer(10_000n), 760_000n, [{ address: BUYER_B, quantity: 10_000n }]);
    // Buyer A spends the 30,000 it holds in this purchase too: its output
    // holds 35,000, of which it received 5,000.
    step(BUY_3, [BUY_2, 0], buyRedeemer(5_000n), 755_000n, [{ address: BUYER_A, quantity: 35_000n }], 30_000n);
    // Anyone can put a UTxO with the sale's datum at the sale address.
    responses[`txs/${COPY_TX}/utxos`] = { inputs: [input("98".repeat(32), 0, LAUNCHER)], outputs: [] };
    atSale.push(saleUtxo(COPY_TX, 900_000n));
    if (sale === "live") atSale.push(saleUtxo(BUY_3, 755_000n));
    if (sale === "sold-out") {
      step(BUY_4, [BUY_3, 0], buyRedeemer(755_000n), 0n, [{ address: BUYER_B, quantity: 755_000n }]);
      atSale.push(saleUtxo(BUY_4, 0n));
    }
    if (sale === "ended") {
      step(CLOSE_TX, [BUY_3, 0], closeRedeemer(), 1n, [{ address: LAUNCHER, quantity: 754_999n }]);
      atSale.push(saleUtxo(CLOSE_TX, 1n));
    }
  }
  const holds = (u: UTxO, asset: string) => u.output.amount.some((a) => a.unit === asset && BigInt(a.quantity) > 0n);
  const chain: ChainReader = {
    get: async (path: string) => {
      if (!(path in responses)) throw new Error(`404: ${path}`);
      return responses[path];
    },
    fetchAddressUTxOs: async (address: string, asset?: string) => {
      if (address === VESTING && asset === unit) return [remainder];
      if (address === saleAddr) return asset === undefined ? atSale : atSale.filter((u) => holds(u, asset));
      return [];
    },
  };
  return { chain, remainder, saleAddr };
}

describe.runIf(bundled)("verifyLaunch", () => {
  /** The lock report shared by every launch below. */
  function lockReport(remainder: UTxO) {
    return {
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
    };
  }

  it("reports a launch: its lock, the floors, no free tokens, and its live sale with its buyers", async () => {
    const { policyId } = launchPolicy(SETTINGS, DEPLOYMENT.floors, SEED);
    const { chain, remainder, saleAddr } = fakeChain(policyId, [OTHER_INPUT, SEED]);

    expect(await verifyLaunch(chain, DEPLOYMENT, policyId)).toEqual({
      policyId,
      launched: true,
      assetName: NAME,
      supply: 1_000_000n,
      mintTxHash: MINT_TX,
      now: START + 150_000,
      lock: lockReport(remainder),
      distribution: [{ address: saleAddr, quantity: 800_000n }],
      floors: DEPLOYMENT.floors,
      freeAtLaunch: 0n,
      sale: {
        address: saleAddr,
        price: 1_500n,
        forSale: 800_000n,
        maxBuyBps: 500,
        maxPerPurchase: 40_000n,
        saleStart: SALE_START,
        saleRampMs: 1_200_000,
        rampEnd: SALE_START + 1_200_000,
        proceedsDuration: 600_000,
        closeAfter: END,
        feeBps: 100,
        treasury: TREASURY,
        beneficiary: { kind: "key", hash: TEAM_KEY },
        status: "live",
        utxo: expect.objectContaining({ input: { txHash: BUY_3, outputIndex: 0 } }),
        sold: 45_000n,
        remaining: 755_000n,
        raised: 67_500_000n,
        // 90 s into a 20-minute ramp: 60,000 released, 15,000 of them unsold.
        released: 60_000n,
        buyableNow: 15_000n,
        // The 60,001st unit: ceil(60,001 * 1,200,000 / 800,000) ms after the opening.
        nextUnitAt: SALE_START + 90_002,
        purchases: [
          { txHash: BUY_1, amount: 30_000n, recipients: [{ address: BUYER_A, quantity: 30_000n }] },
          { txHash: BUY_2, amount: 10_000n, recipients: [{ address: BUYER_B, quantity: 10_000n }] },
          { txHash: BUY_3, amount: 5_000n, recipients: [{ address: BUYER_A, quantity: 5_000n }] },
        ],
        buyers: [
          { address: BUYER_A, quantity: 35_000n },
          { address: BUYER_B, quantity: 10_000n },
        ],
      },
    });
  });

  it("reports a sale before its opening: nothing released, the first unit's time", async () => {
    const { policyId } = launchPolicy(SETTINGS, DEPLOYMENT.floors, SEED);
    const { chain } = fakeChain(policyId, [SEED], { now: SALE_START - 1_000 });
    const report = await verifyLaunch(chain, DEPLOYMENT, policyId);
    if (!report.launched) throw new Error("expected a launch");
    // The fake chain has 45,000 sold already; the ramp is computed for "now":
    // the next unit to release is the 45,001st, ceil(45,001 * 1.5) ms in.
    expect(report.sale).toMatchObject({ released: 0n, buyableNow: 0n, nextUnitAt: SALE_START + 67_502 });
  });

  it("reports a sold-out sale, found among the UTxOs without the token", async () => {
    const { policyId } = launchPolicy(SETTINGS, DEPLOYMENT.floors, SEED);
    const { chain } = fakeChain(policyId, [SEED], { sale: "sold-out", now: SALE_START + 1_200_000 });
    const report = await verifyLaunch(chain, DEPLOYMENT, policyId);
    if (!report.launched) throw new Error("expected a launch");
    expect(report.sale).toMatchObject({
      status: "sold-out",
      utxo: expect.objectContaining({ input: { txHash: BUY_4, outputIndex: 0 } }),
      sold: 800_000n,
      remaining: 0n,
      raised: 1_200_000_000n,
      released: 800_000n,
      buyableNow: 0n,
      nextUnitAt: null,
      buyers: [
        { address: BUYER_B, quantity: 765_000n },
        { address: BUYER_A, quantity: 35_000n },
      ],
    });
    expect(report.sale!.purchases.map((p) => p.txHash)).toEqual([BUY_1, BUY_2, BUY_3, BUY_4]);
  });

  it("reports a closed sale as ended, not the UTxO the close put back", async () => {
    const { policyId } = launchPolicy(SETTINGS, DEPLOYMENT.floors, SEED);
    const { chain } = fakeChain(policyId, [SEED], { sale: "ended", now: END + 1_000 });
    const report = await verifyLaunch(chain, DEPLOYMENT, policyId);
    if (!report.launched) throw new Error("expected a launch");
    expect(report.freeAtLaunch).toBe(0n);
    expect(report.sale).toMatchObject({
      status: "ended",
      utxo: null,
      price: 1_500n,
      forSale: 800_000n,
      sold: null,
      remaining: null,
      raised: null,
      released: null,
      buyableNow: null,
      nextUnitAt: null,
      purchases: [],
      buyers: [],
    });
  });

  it("counts every unit outside the lock and the sale as free at launch", async () => {
    // Not a shape the launch policy accepts; the report derives the count
    // from the mint outputs, whatever they are.
    const { policyId } = launchPolicy(SETTINGS, DEPLOYMENT.floors, SEED);
    const { chain, remainder } = fakeChain(policyId, [OTHER_INPUT, SEED], { sale: false });
    expect(await verifyLaunch(chain, DEPLOYMENT, policyId)).toMatchObject({
      launched: true,
      lock: lockReport(remainder),
      distribution: [
        { address: LAUNCHER, quantity: 700_000n },
        { address: MARKET, quantity: 100_000n },
      ],
      sale: null,
      freeAtLaunch: 800_000n,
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
    ["sale delay", { minSaleDelayMs: 1 }],
    ["purchase cap", { maxBuyBps: 10_000 }],
    ["release ramp", { saleRampMs: 1 }],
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

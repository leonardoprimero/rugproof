import {
  type BuiltOutput,
  type BuiltTx,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  deserializeAddress,
  mConStr0,
  minCoin,
  output,
  type PartEntry,
  pubKeyAddress,
  resolveDataHash,
  scriptAddress,
  serializeAddressObj,
  serializeData,
  slotAt,
  stringToHex,
  timeAt,
  TxBuilder,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { vestingDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  bundledBlueprint,
  claimLockParts,
  decodeVestingDatum,
  hasBundledBlueprint,
  saleValidator,
  VESTING_HASH,
} from "./contract.js";
import type { ChainReader } from "./core.js";
import {
  BUY_TTL_MS,
  buyParts,
  buyRedeemer,
  closeParts,
  closeRedeemer,
  decodeSaleDatum,
  descendsFromMint,
  findMintedSale,
  findSaleUtxo,
  isProceedsLockDatum,
  MAX_BUY_VALIDITY_MS,
  maxPurchase,
  proceedsAddress,
  proceedsLockDatum,
  proceedsTotal,
  purchaseSchedule,
  releasedNow,
  SALE_DATUM_FIELDS,
  type SaleDatum,
  saleAddress,
  saleDatumToData,
  saleFee,
  spentWithBuy,
} from "./sale.js";

// The sale's off-chain rules, checked two ways: the data and amounts the
// builders produce, and (once the on-chain component is built) the real `sale`
// validator run by Mesh's local evaluator against made-up UTxOs. No wallet or
// network is needed.
const bundled = hasBundledBlueprint();

const TX_HASH = "00".repeat(32);
const POLICY = "cc".repeat(28);
const NAME = stringToHex("RUG");
const UNIT = POLICY + NAME;
const TEAM_KEY = "aa".repeat(28);
const TREASURY_KEY = "bb".repeat(28);
const BUYER_KEY = "dd".repeat(28);
const STAKE_KEY = "ee".repeat(28);
const TREASURY = serializeAddressObj(pubKeyAddress(TREASURY_KEY), 0);
const BUYER = serializeAddressObj(pubKeyAddress(BUYER_KEY), 0);
/** The network the offline builder builds for: its slot clock turns times into slots. */
const NETWORK = "preview";
/** The sale opens here (a slot boundary on preview). */
const SALE_START = 1_800_000_000_000;
/** A purchase's lower bound, a minute after the opening. */
const NOW = SALE_START + 60_000;
/** Its default upper bound, where its proceeds start vesting. */
const LOCK_START = NOW + BUY_TTL_MS;
const DURATION = 600_000;
const CLOSE_AFTER = SALE_START + 3_600_000;
/**
 * The sale is released over two minutes: 400,000 units (the cap) a minute in,
 * at `NOW`, and all 800,000 at `SALE_START + RAMP`.
 */
const RAMP = 120_000;
const COINS_PER_UTXO_SIZE = DEFAULT_PROTOCOL_PARAMETERS.coinsPerUtxoSize;

/**
 * 800,000 units on sale at 1,500 lovelace, at most half of them per purchase,
 * released over `RAMP`.
 */
const SALE: SaleDatum = {
  policyId: POLICY,
  assetName: NAME,
  price: 1_500n,
  forSale: 800_000n,
  maxBuyBps: 5_000,
  saleRampMs: RAMP,
  saleStart: SALE_START,
  beneficiary: { kind: "key", hash: TEAM_KEY },
  proceedsDuration: DURATION,
  closeAfter: CLOSE_AFTER,
  feeBps: 100,
  treasury: TREASURY,
};

function saleDatumCbor(sale: SaleDatum = SALE): string {
  return serializeData(saleDatumToData(sale), "Mesh");
}

/** The sale UTxO: `units` (800,000) and 2 ADA under `sale`, at `address`. */
function saleUtxo(address = SALE_ADDRESS(), sale: SaleDatum = SALE, units = "800000"): UTxO {
  return {
    input: { txHash: "11".repeat(32), outputIndex: 1 },
    output: {
      address,
      amount: [
        { unit: "lovelace", quantity: "2000000" },
        { unit: UNIT, quantity: units },
      ],
      plutusData: saleDatumCbor(sale),
    },
  };
}

function SALE_ADDRESS(): string {
  return saleAddress(0);
}

function buyerUtxo(index: number, lovelace = "1000000000"): UTxO {
  return {
    input: { txHash: TX_HASH, outputIndex: index },
    output: { address: BUYER, amount: [{ unit: "lovelace", quantity: lovelace }] },
  };
}

function offlineBuilder(): TxBuilder {
  return new TxBuilder({
    network: NETWORK,
    params: DEFAULT_PROTOCOL_PARAMETERS,
    costModels: [
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ],
  });
}

/** Build `parts` offline with the buyer paying; the local evaluator runs every script. */
function build(parts: PartEntry[]): Promise<BuiltTx> {
  return offlineBuilder().build(parts, {
    payer: { changeAddress: BUYER, utxos: [buyerUtxo(0), buyerUtxo(1), buyerUtxo(2, "5000000")] },
  });
}

/** A purchase from the sale UTxO, valid from `NOW` unless told otherwise. */
function buy(
  amount: bigint,
  over: Partial<Parameters<typeof buyParts>[0]> = {},
): ReturnType<typeof buyParts> {
  return buyParts({
    saleUtxo: saleUtxo(),
    sale: SALE,
    amount,
    coinsPerUtxoSize: COINS_PER_UTXO_SIZE,
    network: NETWORK,
    validFrom: NOW,
    ...over,
  });
}

/** The CBOR of an output's inline datum. */
function inlineDatum(datum: BuiltOutput["datum"]): string {
  if (datum?.type !== "inline") throw new Error("no inline datum");
  return datum.data.content;
}

/** The parts with the one labelled `label` replaced (or dropped, with no replacement). */
function replacePart(parts: PartEntry[], label: string, replacement?: PartEntry): PartEntry[] {
  return parts.map((p) =>
    p && typeof p === "object" && "label" in p && p.label === label ? replacement : p,
  );
}

/** A proceeds lock of `total` lovelace at `address` under `datum`. */
function proceedsPart(total: bigint, datum = proceedsLockDatum(SALE, total, LOCK_START), address = proceedsAddress(SALE_ADDRESS())) {
  return output({
    address,
    value: [{ unit: "lovelace", quantity: total.toString() }],
    datum: { type: "inline", data: vestingDatumToData(datum) },
  });
}

describe("Sale datum and redeemers", () => {
  it("encodes SaleDatum as the on-chain type", () => {
    // Constr 0 [policy, name, 1500, 800000, 5000, 120000, sale_start,
    //   Key(aa..), 600000, close_after, 100, Address { Key(bb..), None }]
    expect(saleDatumCbor()).toBe(
      "d8799f" +
        `581c${POLICY}` + // policy_id
        `43${NAME}` + // asset_name
        "1905dc" + // price: 1_500
        "1a000c3500" + // for_sale: 800_000
        "191388" + // max_buy_bps: 5_000
        "1a0001d4c0" + // sale_ramp_ms: 120_000
        "1b000001a3185c5000" + // sale_start: 1_800_000_000_000
        `d8799f581c${TEAM_KEY}ff` + // beneficiary: VerificationKey
        "1a000927c0" + // proceeds_duration: 600_000
        "1b000001a318933e80" + // close_after: 1_800_003_600_000
        "1864" + // fee_bps: 100
        `d8799fd8799f581c${TREASURY_KEY}ffd87a80ff` + // treasury
        "ff",
    );
  });

  it.each<[string, SaleDatum]>([
    ["a key beneficiary and an enterprise treasury", SALE],
    [
      "a script beneficiary and a base treasury",
      {
        ...SALE,
        beneficiary: { kind: "script", hash: "12".repeat(28) },
        treasury: serializeAddressObj(pubKeyAddress(TREASURY_KEY, STAKE_KEY), 0),
        feeBps: 0,
        price: 10n ** 15n,
        forSale: 10n ** 18n,
        maxBuyBps: 1,
        saleRampMs: 1,
      },
    ],
  ])("round-trips %s", (_, sale) => {
    expect(decodeSaleDatum(saleDatumCbor(sale), 0)).toEqual(sale);
  });

  it("refuses data of another shape", () => {
    const vesting = serializeData(vestingDatumToData(proceedsLockDatum(SALE, 1n, LOCK_START)), "Mesh");
    expect(() => decodeSaleDatum(vesting, 0)).toThrow(/sale datum/);
  });

  it("refuses the datum of the sale validator before the ramp (11 fields)", () => {
    const fields = SALE_DATUM_FIELDS.filter((f) => f !== "sale_ramp_ms");
    expect(fields).toHaveLength(11);
    const { saleRampMs: _, ...rest } = SALE;
    const eleven = mConStr0([
      rest.policyId,
      rest.assetName,
      rest.price,
      rest.forSale,
      rest.maxBuyBps,
      rest.saleStart,
      { alternative: 0, fields: [TEAM_KEY] },
      rest.proceedsDuration,
      rest.closeAfter,
      rest.feeBps,
      { alternative: 0, fields: [{ alternative: 0, fields: [TREASURY_KEY] }, { alternative: 1, fields: [] }] },
    ]);
    expect(() => decodeSaleDatum(serializeData(eleven, "Mesh"), 0)).toThrow(/sale datum/);
  });

  it("refuses the datum of the first sale validator (8 fields)", () => {
    const first = mConStr0([
      POLICY,
      NAME,
      1_500n,
      { alternative: 0, fields: [TEAM_KEY] },
      SALE_START,
      SALE_START + DURATION,
      100,
      { alternative: 0, fields: [{ alternative: 0, fields: [TREASURY_KEY] }, { alternative: 1, fields: [] }] },
    ]);
    expect(() => decodeSaleDatum(serializeData(first, "Mesh"), 0)).toThrow(/sale datum/);
  });

  it("encodes Buy { amount } as Constr 0 [amount] and Close as Constr 1 []", () => {
    expect(serializeData(buyRedeemer(1_000n), "Mesh")).toBe("d8799f1903e8ff");
    expect(serializeData(closeRedeemer(), "Mesh")).toBe("d87a80");
  });
});

describe("Sale amounts", () => {
  it("rounds the fee up, in the protocol's favour", () => {
    expect(saleFee(1_500_000n, 100)).toBe(15_000n); // exact
    expect(saleFee(150n, 100)).toBe(2n); // 1.5 -> 2
    expect(saleFee(1n, 1)).toBe(1n); // 0.0001 -> 1
    expect(saleFee(10_000n, 1)).toBe(1n); // exact
    expect(saleFee(10_001n, 1)).toBe(2n);
    expect(saleFee(1_500_000n, 0)).toBe(0n);
    expect(saleFee(1_500_000n, 10_000)).toBe(1_500_000n);
  });

  it("caps a purchase at max_buy_bps of the units put up for sale, rounded down", () => {
    expect(maxPurchase(SALE)).toBe(400_000n);
    expect(maxPurchase({ forSale: 333n, maxBuyBps: 100 })).toBe(3n); // 3.33
    expect(maxPurchase({ forSale: 10_000n, maxBuyBps: 1 })).toBe(1n);
    expect(maxPurchase({ forSale: 800_000n, maxBuyBps: 10_000 })).toBe(800_000n);
  });

  it("locks the cost when it covers the lock's min-UTxO", () => {
    expect(proceedsTotal(SALE, SALE_ADDRESS(), 50_000_000n, COINS_PER_UTXO_SIZE, LOCK_START)).toBe(
      50_000_000n,
    );
  });

  it("raises a small cost to the lock's min-UTxO, the datum's total included", () => {
    const total = proceedsTotal(SALE, SALE_ADDRESS(), 1_500n, COINS_PER_UTXO_SIZE, LOCK_START);
    expect(total).toBeGreaterThan(1_500n);
    expect(minCoin(proceedsPart(total), { coinsPerUtxoSize: COINS_PER_UTXO_SIZE })).toBeLessThanOrEqual(
      total,
    );
  });

  it("vests the proceeds from the purchase for the sale's duration, for its beneficiary, recoverable by nobody else", () => {
    const datum = proceedsLockDatum(SALE, 7n, LOCK_START);
    expect(datum).toEqual({
      beneficiary: SALE.beneficiary,
      locker: SALE.beneficiary,
      vesting: [{ policyId: "", assetName: "", total: 7n }],
      startTime: LOCK_START,
      endTime: LOCK_START + DURATION,
      recoveryTime: LOCK_START + DURATION + 1,
    });
    expect(isProceedsLockDatum(datum, SALE)).toBe(true);
    // A lock that starts later still belongs to the sale; one that vests for
    // another duration does not.
    expect(isProceedsLockDatum(proceedsLockDatum(SALE, 7n, LOCK_START + 86_400_000), SALE)).toBe(true);
    expect(isProceedsLockDatum({ ...datum, endTime: datum.endTime - 1 }, SALE)).toBe(false);
    expect(isProceedsLockDatum({ ...datum, locker: { kind: "key", hash: BUYER_KEY } }, SALE)).toBe(false);
  });
});

describe("Release ramp", () => {
  /** 3 units over 10 ms, from time 0, no cap: units at 4, 7 and 10 ms. */
  const TINY = { forSale: 3n, maxBuyBps: 10_000, saleRampMs: 10, saleStart: 0 };

  it("releases nothing before or at the opening", () => {
    expect(releasedNow(TINY, 3n, -5)).toEqual({ released: 0n, sold: 0n, buyableNow: 0n, nextUnitAt: 4 });
    expect(releasedNow(TINY, 3n, 0)).toEqual({ released: 0n, sold: 0n, buyableNow: 0n, nextUnitAt: 4 });
    expect(releasedNow(TINY, 3n, 3)).toEqual({ released: 0n, sold: 0n, buyableNow: 0n, nextUnitAt: 4 });
  });

  it("releases the first unit at ceil(ramp / for_sale), and each next one as the ramp goes", () => {
    expect(releasedNow(TINY, 3n, 4)).toEqual({ released: 1n, sold: 0n, buyableNow: 1n, nextUnitAt: 7 });
    expect(releasedNow(TINY, 3n, 6)).toEqual({ released: 1n, sold: 0n, buyableNow: 1n, nextUnitAt: 7 });
    expect(releasedNow(TINY, 3n, 7)).toEqual({ released: 2n, sold: 0n, buyableNow: 2n, nextUnitAt: 10 });
    // Agrees with the validator's check at every millisecond:
    // sold_after * ramp <= for_sale * elapsed.
    for (let t = 0; t <= 12; t++) {
      const { released } = releasedNow(TINY, 3n, t);
      expect(released * 10n <= 3n * BigInt(t)).toBe(true);
      if (released < 3n) expect((released + 1n) * 10n <= 3n * BigInt(t)).toBe(false);
    }
  });

  it("releases the whole sale exactly at the end of the ramp, and no more after it", () => {
    expect(releasedNow(TINY, 3n, 9)).toMatchObject({ released: 2n, nextUnitAt: 10 });
    expect(releasedNow(TINY, 3n, 10)).toEqual({ released: 3n, sold: 0n, buyableNow: 3n, nextUnitAt: null });
    expect(releasedNow(TINY, 3n, 10_000)).toEqual({ released: 3n, sold: 0n, buyableNow: 3n, nextUnitAt: null });
    expect(releasedNow(SALE, 800_000n, SALE_START + RAMP - 1).released).toBe(799_993n);
    expect(releasedNow(SALE, 800_000n, SALE_START + RAMP).released).toBe(800_000n);
  });

  it("subtracts what is sold, caps a purchase, and never goes below zero", () => {
    // Two of three sold at 7 ms: nothing to buy until the third at 10 ms.
    expect(releasedNow(TINY, 1n, 7)).toEqual({ released: 2n, sold: 2n, buyableNow: 0n, nextUnitAt: 10 });
    expect(releasedNow(TINY, 1n, 10)).toEqual({ released: 3n, sold: 2n, buyableNow: 1n, nextUnitAt: null });
    // Sold out.
    expect(releasedNow(TINY, 0n, 10)).toEqual({ released: 3n, sold: 3n, buyableNow: 0n, nextUnitAt: null });
    // The cap: at the end of the ramp, 800,000 are out but one purchase takes 400,000.
    expect(releasedNow(SALE, 800_000n, SALE_START + RAMP).buyableNow).toBe(400_000n);
    // ...and with 500,000 sold, the last 300,000.
    expect(releasedNow(SALE, 300_000n, SALE_START + RAMP)).toEqual({
      released: 800_000n,
      sold: 500_000n,
      buyableNow: 300_000n,
      nextUnitAt: null,
    });
    // A minute in, exactly the cap is out.
    expect(releasedNow(SALE, 800_000n, NOW)).toEqual({
      released: 400_000n,
      sold: 0n,
      buyableNow: 400_000n,
      nextUnitAt: NOW + 1,
    });
  });

  it("computes with big integers, without rounding or overflow", () => {
    const big = { forSale: 10n ** 30n, maxBuyBps: 10_000, saleRampMs: 7, saleStart: 0 };
    expect(releasedNow(big, 10n ** 30n, 1).released).toBe(10n ** 30n / 7n);
    // One more unit than floor(10^30 / 7) needs a little more than 1 ms.
    expect(releasedNow(big, 10n ** 30n, 1).nextUnitAt).toBe(2);
    expect(releasedNow(big, 10n ** 30n, 7).released).toBe(10n ** 30n);
  });
});

describe("Purchase schedule", () => {
  it("starts the proceeds at the POSIX time of the upper-bound slot, for the sale's duration", () => {
    expect(purchaseSchedule(SALE, NETWORK, NOW)).toEqual({
      invalidBefore: slotAt(NETWORK, NOW),
      validFrom: NOW,
      invalidHereafter: slotAt(NETWORK, NOW + BUY_TTL_MS),
      validUntil: NOW + BUY_TTL_MS,
      startTime: NOW + BUY_TTL_MS,
      endTime: NOW + BUY_TTL_MS + DURATION,
    });
  });

  it("rounds the lower bound up and the upper bound down to slots, as the ledger shows them", () => {
    const schedule = purchaseSchedule(SALE, NETWORK, NOW + 400, NOW + 400 + 120_000);
    expect(schedule.validFrom).toBe(NOW + 1_000);
    expect(schedule.validUntil).toBe(NOW + 120_000);
    expect(timeAt(NETWORK, schedule.invalidHereafter)).toBe(schedule.startTime);
    expect(schedule.startTime).toBe(NOW + 120_000);
  });

  it("opens exactly at sale_start, and refuses a purchase before it, naming the opening time", () => {
    expect(purchaseSchedule(SALE, NETWORK, SALE_START).validFrom).toBe(SALE_START);
    expect(() => purchaseSchedule(SALE, NETWORK, SALE_START - 1)).toThrow(
      `The sale opens at ${new Date(SALE_START).toISOString()}`,
    );
  });

  it("allows a validity range of a day at most", () => {
    expect(purchaseSchedule(SALE, NETWORK, NOW, NOW + MAX_BUY_VALIDITY_MS).startTime).toBe(
      NOW + MAX_BUY_VALIDITY_MS,
    );
    expect(() => purchaseSchedule(SALE, NETWORK, NOW, NOW + MAX_BUY_VALIDITY_MS + 1_000)).toThrow(
      /at most 86400000 ms/,
    );
  });

  it("refuses an empty validity range", () => {
    expect(() => purchaseSchedule(SALE, NETWORK, NOW, NOW + 999)).toThrow(/at least a slot/);
  });
});

describe.runIf(bundled)("Sale script", () => {
  type Schema = { title: string; index?: number; fields?: { title: string }[] };
  const definitions = () => bundledBlueprint!.definitions as Record<string, { anyOf: Schema[] }>;

  it("encodes the datum with exactly the bundled validator's SaleDatum fields, in order", () => {
    const [constr] = definitions()["sale_types/SaleDatum"]!.anyOf;
    expect(constr!.index).toBe(0);
    expect(constr!.fields!.map((f) => f.title)).toEqual([...SALE_DATUM_FIELDS]);
  });

  it("encodes the redeemers as the bundled validator's SaleRedeemer", () => {
    expect(
      definitions()["sale_types/SaleRedeemer"]!.anyOf.map((c) => [c.title, c.index, c.fields!.map((f) => f.title)]),
    ).toEqual([
      ["Buy", 0, ["amount"]],
      ["Close", 1, []],
    ]);
  });

  it("takes the vesting hash as its one parameter", () => {
    const validator = bundledBlueprint!.validators.find((v) => v.title === "sale.sale.spend");
    expect(((validator?.parameters ?? []) as { title: string }[]).map((p) => p.title)).toEqual([
      "vesting_hash",
    ]);
  });

  it("is the sale validator applied to the library vesting hash", () => {
    expect(saleValidator().hash).toMatch(/^[0-9a-f]{56}$/);
    expect(deserializeAddress(saleAddress(0)).scriptHash).toBe(saleValidator().hash);
    // The unparameterised validator has another hash: the parameter is applied.
    expect(saleValidator().hash).not.toBe("75d4aa8eff178e417c94fc20754d33c0b5412b3ddee33c84b26dda5c");
  });

  it("locks the proceeds at the vesting script with the sale's stake credential", () => {
    expect(proceedsAddress(saleAddress(0))).toBe(
      serializeAddressObj(scriptAddress(VESTING_HASH), 0),
    );
    const staked = saleAddress(0, { kind: "key", hash: STAKE_KEY });
    expect(deserializeAddress(proceedsAddress(staked))).toMatchObject({
      scriptHash: VESTING_HASH,
      stakeCredentialHash: STAKE_KEY,
    });
    const scriptStaked = saleAddress(0, { kind: "script", hash: STAKE_KEY });
    expect(deserializeAddress(proceedsAddress(scriptStaked))).toMatchObject({
      scriptHash: VESTING_HASH,
      stakeScriptCredentialHash: STAKE_KEY,
    });
  });
});

describe.runIf(bundled)("Buy transaction (offline evaluation)", () => {
  it("continues the sale, locks the exact proceeds from the upper bound and pays the tagged fee", async () => {
    // 300,000 units at 1,500 lovelace: 450 ADA, fee 1% = 4.5 ADA, both above
    // their outputs' min-UTxO.
    const { parts, quote, schedule } = buy(300_000n);
    expect(quote).toEqual({ cost: 450_000_000n, proceeds: 450_000_000n, fee: 4_500_000n });
    const built = await build(parts);
    expect(built.redeemers).toHaveLength(1);

    // The validity range is the schedule's: from the lower bound, a few
    // minutes wide.
    expect(built.validity).toMatchObject({
      invalidBefore: schedule.invalidBefore,
      invalidHereafter: schedule.invalidHereafter,
      from: NOW,
      until: LOCK_START,
    });

    const continuation = built.outputs.find((o) => o.address === SALE_ADDRESS());
    expect(continuation?.value).toEqual({ lovelace: 2_000_000n, [UNIT]: 500_000n });
    expect(inlineDatum(continuation?.datum)).toBe(saleDatumCbor());

    // The proceeds vest from the upper bound for exactly the sale's duration.
    const lock = built.outputs.find((o) => o.address === proceedsAddress(SALE_ADDRESS()));
    expect(lock?.value).toEqual({ lovelace: 450_000_000n });
    const lockDatum = decodeVestingDatum(inlineDatum(lock?.datum));
    expect(lockDatum).toEqual(proceedsLockDatum(SALE, 450_000_000n, built.validity!.until!));
    expect(lockDatum.endTime - lockDatum.startTime).toBe(DURATION);

    const fee = built.outputs.find((o) => o.address === TREASURY);
    expect(fee?.value).toEqual({ lovelace: 4_500_000n });
    expect(inlineDatum(fee?.datum)).toBe(`581c${POLICY}`);

    // The units bought go to the buyer's change.
    const bought = built.outputs
      .filter((o) => o.address === BUYER)
      .reduce((sum, o) => sum + (o.value[UNIT] ?? 0n), 0n);
    expect(bought).toBe(300_000n);
  });

  it("is accepted at the cap, at the first released slot, and with a one-day validity range", async () => {
    await expect(build(buy(maxPurchase(SALE)).parts)).resolves.toBeDefined();
    // A second after the opening (the first slot after it), 6,666 units are out.
    await expect(build(buy(6_666n, { validFrom: SALE_START + 1_000 }).parts)).resolves.toBeDefined();
    const day = buy(1_000n, { validUntil: NOW + MAX_BUY_VALIDITY_MS });
    expect(day.schedule.startTime).toBe(NOW + MAX_BUY_VALIDITY_MS);
    await expect(build(day.parts)).resolves.toBeDefined();
  });

  it("raises a small purchase's proceeds and fee to their min-UTxO", async () => {
    // One unit: 1,500 lovelace, fee 15 lovelace; both outputs need ~1 ADA.
    const { parts, quote } = buy(1n);
    expect(quote.proceeds).toBeGreaterThan(1_500n);
    expect(quote.fee).toBeGreaterThan(15n);
    const built = await build(parts);

    const lock = built.outputs.find((o) => o.address === proceedsAddress(SALE_ADDRESS()));
    expect(lock?.value).toEqual({ lovelace: quote.proceeds });
    // The datum schedules every lovelace the lock holds.
    expect(decodeVestingDatum(inlineDatum(lock?.datum)).vesting[0]!.total).toBe(quote.proceeds);
    expect(built.outputs.find((o) => o.address === TREASURY)?.value.lovelace).toBe(quote.fee);
  });

  it("makes no fee output for a sale without a fee", async () => {
    const free = { ...SALE, feeBps: 0 };
    const { parts, quote } = buy(20_000n, { saleUtxo: saleUtxo(SALE_ADDRESS(), free), sale: free });
    expect(quote.fee).toBe(0n);
    const built = await build(parts);
    expect(built.outputs.find((o) => o.address === TREASURY)).toBeUndefined();
  });

  it("sells out at the end of the ramp: the continuation keeps the ada and no token entry", async () => {
    // 500,000 sold; the last 300,000 are released at the end of the ramp.
    const { parts } = buy(300_000n, {
      saleUtxo: saleUtxo(SALE_ADDRESS(), SALE, "300000"),
      validFrom: SALE_START + RAMP,
    });
    const built = await build(parts);
    expect(built.outputs.find((o) => o.address === SALE_ADDRESS())?.value).toEqual({
      lovelace: 2_000_000n,
    });
  });

  it("keeps a staked sale's stake credential on the continuation and the proceeds", async () => {
    const staked = saleAddress(0, { kind: "key", hash: STAKE_KEY });
    const { parts } = buy(20_000n, { saleUtxo: saleUtxo(staked) });
    const built = await build(parts);
    expect(built.outputs.some((o) => o.address === staked)).toBe(true);
    const lock = built.outputs.find((o) => o.address === proceedsAddress(staked));
    expect(lock).toBeDefined();
    expect(deserializeAddress(lock!.address).stakeCredentialHash).toBe(STAKE_KEY);
  });

  it("is rejected by the validator when a staked sale's proceeds lose its stake credential", async () => {
    const staked = saleAddress(0, { kind: "key", hash: STAKE_KEY });
    const { parts, quote } = buy(300_000n, { saleUtxo: saleUtxo(staked) });
    const unstaked = replacePart(parts, "proceeds", proceedsPart(quote.proceeds));
    await expect(build(parts)).resolves.toBeDefined();
    await expect(build(unstaked)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it.each([0n, -1n, 800_001n])("refuses to buy %s units", (amount) => {
    expect(() => buy(amount)).toThrow();
  });

  it("refuses a purchase above the cap, naming it", () => {
    expect(() => buy(400_001n)).toThrow(/at most 400000 units \(5000 bps of the 800000/);
  });

  it("refuses a purchase before the sale opens, naming the opening time", () => {
    expect(() => buy(1_000n, { validFrom: SALE_START - 1_000 })).toThrow(
      `The sale opens at ${new Date(SALE_START).toISOString()}`,
    );
  });

  it("refuses a purchase at the opening, when nothing is released, naming the next release", () => {
    expect(() => buy(1n, { validFrom: SALE_START })).toThrow(
      `Nothing is released for sale yet at ${new Date(SALE_START).toISOString()}`,
    );
    // The first unit is out ceil(120,000 / 800,000) = 1 ms after the opening.
    expect(() => buy(1n, { validFrom: SALE_START })).toThrow(
      `The next unit is released at ${new Date(SALE_START + 1).toISOString()}`,
    );
  });

  it("refuses a purchase beyond what is released and unsold, naming the next release", () => {
    // A second in: 6,666 released; the 6,667th at ceil(6,667 * 120,000 / 800,000) ms.
    expect(() => buy(6_667n, { validFrom: SALE_START + 1_000 })).toThrow(
      `Only 6666 units are released and unsold at ${new Date(SALE_START + 1_000).toISOString()}; ` +
        `cannot buy 6667. The next unit is released at ${new Date(SALE_START + 1_001).toISOString()}.`,
    );
    // With 6,666 already sold, nothing is left to buy until then.
    expect(() =>
      buy(1n, { saleUtxo: saleUtxo(SALE_ADDRESS(), SALE, "793334"), validFrom: SALE_START + 1_000 }),
    ).toThrow(/Nothing is released for sale yet[\s\S]*6666 are sold/);
  });

  it("refuses a purchase valid for more than a day", () => {
    expect(() => buy(1_000n, { validUntil: NOW + MAX_BUY_VALIDITY_MS + 1_000 })).toThrow(/at most/);
  });

  // The same purchase with one rule broken: the validator rejects each.
  type Tamper = (
    parts: PartEntry[],
    ctx: { cost: bigint; fee: bigint; proceeds: bigint; invalidBefore: number },
  ) => PartEntry[];
  const tampered: [string, Tamper][] = [
    [
      "the proceeds lock schedules less than the cost",
      (parts, { cost }) => replacePart(parts, "proceeds", proceedsPart(cost - 1n)),
    ],
    [
      "the proceeds lock vests sooner than the sale's duration",
      (parts, { proceeds }) =>
        replacePart(
          parts,
          "proceeds",
          proceedsPart(proceeds, {
            ...proceedsLockDatum(SALE, proceeds, LOCK_START),
            endTime: LOCK_START + DURATION - 1,
          }),
        ),
    ],
    [
      "the proceeds lock vests longer than the sale's duration",
      (parts, { proceeds }) =>
        replacePart(
          parts,
          "proceeds",
          proceedsPart(proceeds, {
            ...proceedsLockDatum(SALE, proceeds, LOCK_START),
            endTime: LOCK_START + DURATION + 1,
            recoveryTime: LOCK_START + DURATION + 2,
          }),
        ),
    ],
    [
      "the proceeds lock starts before the upper bound",
      (parts, { proceeds }) =>
        replacePart(parts, "proceeds", proceedsPart(proceeds, proceedsLockDatum(SALE, proceeds, LOCK_START - 1))),
    ],
    [
      "the validity range is wider than a day",
      (parts, { proceeds, invalidBefore }) => {
        // A day and a slot wide, with the proceeds starting at its upper bound.
        const invalidHereafter = invalidBefore + MAX_BUY_VALIDITY_MS / 1_000 + 1;
        const start = timeAt(NETWORK, invalidHereafter);
        return replacePart(
          replacePart(
            parts,
            "proceeds",
            proceedsPart(proceeds, proceedsLockDatum(SALE, proceeds, start)),
          ),
          "validity",
          validity({ invalidBefore, invalidHereafter }),
        );
      },
    ],
    [
      "the validity range has no lower bound",
      (parts) =>
        replacePart(parts, "validity", validity({ invalidHereafter: slotAt(NETWORK, LOCK_START) })),
    ],
    ["the fee is missing", (parts) => replacePart(parts, "fee")],
    [
      "the fee is one lovelace short",
      (parts, { fee }) =>
        replacePart(
          parts,
          "fee",
          output({
            address: TREASURY,
            value: [{ unit: "lovelace", quantity: (fee - 1n).toString() }],
            datum: { type: "inline", data: POLICY },
          }),
        ),
    ],
    [
      "the fee is not tagged with the policy id",
      (parts, { fee }) =>
        replacePart(
          parts,
          "fee",
          output({ address: TREASURY, value: [{ unit: "lovelace", quantity: fee.toString() }] }),
        ),
    ],
    [
      "the continuation's datum changes the price",
      (parts) =>
        replacePart(
          parts,
          "continuation",
          output({
            address: SALE_ADDRESS(),
            value: [
              { unit: "lovelace", quantity: "2000000" },
              { unit: UNIT, quantity: "500000" },
            ],
            datum: { type: "inline", data: saleDatumToData({ ...SALE, price: 1n }) },
          }),
        ),
    ],
    [
      "the continuation keeps more units than were sold",
      (parts) =>
        replacePart(
          parts,
          "continuation",
          output({
            address: SALE_ADDRESS(),
            value: [
              { unit: "lovelace", quantity: "2000000" },
              { unit: UNIT, quantity: "500001" },
            ],
            datum: { type: "inline", data: saleDatumToData(SALE) },
          }),
        ),
    ],
  ];

  it.each(tampered)("is rejected by the validator when %s", async (_, tamper) => {
    // A purchase big enough that the fee is above its min-UTxO: 300,000 units,
    // 450 ADA, fee 4.5 ADA.
    const { parts, quote, schedule } = buy(300_000n);
    // The untampered purchase is accepted...
    await expect(build(parts)).resolves.toBeDefined();
    // ...and the tampered one is not.
    await expect(
      build(tamper(parts, { ...quote, invalidBefore: schedule.invalidBefore })),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("is rejected by the validator above the cap", async () => {
    // Built against looser terms than the UTxO's datum: the datum caps a
    // purchase at 400,000 units.
    // A second later than NOW, so the ramp has released more than that.
    const { parts } = buy(400_001n, { sale: { ...SALE, maxBuyBps: 10_000 }, validFrom: NOW + 1_000 });
    await expect(build(parts)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("is rejected by the validator before the sale opens", async () => {
    // Built against an earlier opening than the UTxO's datum has.
    const { parts } = buy(1_000n, {
      sale: { ...SALE, saleStart: 0 },
      validFrom: SALE_START - 1_000,
    });
    await expect(build(parts)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
    await expect(build(buy(1_000n, { validFrom: SALE_START + 1_000 }).parts)).resolves.toBeDefined();
  });

  it("is rejected by the validator beyond what the ramp has released", async () => {
    // Built against a ramp of 1 ms (everything released): a second after the
    // opening the datum's ramp has released 6,666 units, not 6,667.
    const from = SALE_START + 1_000;
    const loose = buy(6_667n, { sale: { ...SALE, saleRampMs: 1 }, validFrom: from });
    await expect(build(loose.parts)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
    await expect(build(buy(6_666n, { validFrom: from }).parts)).resolves.toBeDefined();
    // Counting what was sold before: with 6,000 sold, 666 more, not 667.
    const left = saleUtxo(SALE_ADDRESS(), SALE, "794000");
    const over = buy(667n, { saleUtxo: left, sale: { ...SALE, saleRampMs: 1 }, validFrom: from });
    await expect(build(over.parts)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
    await expect(build(buy(666n, { saleUtxo: left, validFrom: from }).parts)).resolves.toBeDefined();
  });

  it("checks the ramp at the lower bound's slot time, as the ledger shows it to the script", async () => {
    // 400 ms after the opening rounds up to the next slot, a second in: the
    // builder allows what that slot releases, and the validator agrees.
    const { parts, schedule } = buy(6_666n, { validFrom: SALE_START + 400 });
    expect(schedule.validFrom).toBe(SALE_START + 1_000);
    await expect(build(parts)).resolves.toBeDefined();
  });
});

describe.runIf(bundled)("Close transaction (offline evaluation)", () => {
  const TEAM = serializeAddressObj(pubKeyAddress(TEAM_KEY), 0);

  function buildClose(validFrom: number) {
    return offlineBuilder().build(closeParts({ saleUtxo: saleUtxo(), sale: SALE, validFrom }), {
      payer: { changeAddress: TEAM, utxos: [{ ...buyerUtxo(0), output: { ...buyerUtxo(0).output, address: TEAM } }] },
    });
  }

  it("is accepted after close_after, signed by the beneficiary", async () => {
    const built = await buildClose(CLOSE_AFTER + 1);
    expect(built.redeemers).toHaveLength(1);
    expect(built.validity?.from).toBeGreaterThan(CLOSE_AFTER);
    // The unsold units go back to the payer, the beneficiary.
    expect(built.outputs.find((o) => o.address === TEAM)?.value[UNIT]).toBe(800_000n);
  });

  it("is rejected by the validator at or before close_after", async () => {
    await expect(buildClose(CLOSE_AFTER)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
    await expect(buildClose(CLOSE_AFTER - 1_000)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
    await expect(buildClose(SALE_START)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });
});

describe.runIf(bundled)("Claiming proceeds (offline evaluation)", () => {
  const TEAM = serializeAddressObj(pubKeyAddress(TEAM_KEY), 0);
  const TOTAL = 450_000_000n;
  const lockUtxo: UTxO = {
    input: { txHash: "99".repeat(32), outputIndex: 1 },
    output: {
      address: proceedsAddress(SALE_ADDRESS()),
      amount: [{ unit: "lovelace", quantity: TOTAL.toString() }],
      plutusData: serializeData(vestingDatumToData(proceedsLockDatum(SALE, TOTAL, LOCK_START)), "Mesh"),
    },
  };

  function buildClaim(validFrom: number) {
    return offlineBuilder().build(
      claimLockParts({ lockUtxo, validFrom, coinsPerUtxoSize: COINS_PER_UTXO_SIZE }),
      { payer: { changeAddress: TEAM, utxos: [{ ...buyerUtxo(0), output: { ...buyerUtxo(0).output, address: TEAM } }] } },
    );
  }

  it("releases the vested ada and keeps the rest locked under the same datum", async () => {
    // Halfway through the schedule: half has vested.
    const built = await buildClaim(LOCK_START + DURATION / 2);
    const rest = built.outputs.find((o) => o.address === lockUtxo.output.address);
    expect(rest?.value).toEqual({ lovelace: TOTAL / 2n });
    expect(inlineDatum(rest?.datum)).toBe(lockUtxo.output.plutusData);
  });

  it("raises a remainder below the min-UTxO to it", async () => {
    // A millisecond before the end, 750 lovelace remain: the output needs more.
    const built = await buildClaim(LOCK_START + DURATION - 1);
    const rest = built.outputs.find((o) => o.address === lockUtxo.output.address);
    expect(rest?.value.lovelace).toBeGreaterThan(750n);
    expect(inlineDatum(rest?.datum)).toBe(lockUtxo.output.plutusData);
  });

  it("leaves nothing locked once the schedule has ended", async () => {
    const built = await buildClaim(LOCK_START + DURATION);
    expect(built.outputs.find((o) => o.address === lockUtxo.output.address)).toBeUndefined();
  });
});

describe.runIf(bundled)("Finding the genuine sale", () => {
  const MINT_TX = "22".repeat(32);
  const BUY_1 = "33".repeat(32);
  const BUY_2 = "44".repeat(32);
  const COPY_TX = "55".repeat(32);
  const CLOSE_TX = "88".repeat(32);
  const LAUNCHER = serializeAddressObj(pubKeyAddress("ab".repeat(28)), 0);

  function at(txHash: string, outputIndex: number, units: string, sale = SALE): UTxO {
    const u = saleUtxo(SALE_ADDRESS(), sale);
    u.input = { txHash, outputIndex };
    u.output.amount = [
      { unit: "lovelace", quantity: "2000000" },
      { unit: UNIT, quantity: units },
    ];
    return u;
  }

  /** A Blockfrost input entry spending `utxo`. */
  function spending(utxo: UTxO) {
    return {
      tx_hash: utxo.input.txHash,
      output_index: utxo.input.outputIndex,
      address: utxo.output.address,
      inline_datum: utxo.output.plutusData ?? null,
      collateral: false,
      reference: false,
    };
  }

  /** Redeemer data as an indexer serves it: its hash, and its CBOR under `scripts/datum/{hash}/cbor`. */
  function redeemer(data: Parameters<typeof serializeData>[0], txIndex = 0) {
    const cbor = serializeData(data, "Mesh");
    const hash = resolveDataHash(cbor, "CBOR");
    return {
      entry: { tx_index: txIndex, purpose: "spend", script_hash: saleValidator().hash, redeemer_data_hash: hash },
      datum: [`scripts/datum/${hash}/cbor`, { cbor }] as const,
    };
  }

  /**
   * A chain where POLICY minted 1,000,000 RUG in MINT_TX, opening a sale of
   * 800,000 (output 1) with SALE. Two purchases followed: BUY_1 spent the
   * mint's sale output, BUY_2 spent BUY_1's continuation and left 600,000. At
   * the sale address now: that continuation, a copy with the same datum and
   * more units made by COPY_TX (which spent no sale UTxO), and a UTxO with
   * another price. With `closed`, CLOSE_TX then spent BUY_2's continuation
   * with `Close` and put back a UTxO with the same datum and the same 600,000
   * units: the only one left at the address with the sale's datum.
   */
  function fakeChain(
    mintSaleOutput: { address: string; datum: string | null },
    options: { closed?: boolean; redeemers?: boolean; buy2Redeemer?: Parameters<typeof serializeData>[0] } = {},
  ) {
    const { closed = false, redeemers = true, buy2Redeemer = buyRedeemer(100_000n) } = options;
    const opened = at(MINT_TX, 1, "800000");
    const afterBuy1 = at(BUY_1, 0, "700000");
    const genuine = at(BUY_2, 0, "600000");
    const copy = at(COPY_TX, 0, "750000");
    const otherPrice = at(COPY_TX, 1, "790000", { ...SALE, price: 1n });
    const recreated = at(CLOSE_TX, 0, "600000");
    const buyer = { tx_hash: "66".repeat(32), output_index: 0, address: BUYER, collateral: false, reference: false };
    const collateral = { ...spending(afterBuy1), tx_hash: "77".repeat(32), collateral: true };
    const buy1 = redeemer(buyRedeemer(100_000n), 1);
    const buy2 = redeemer(buy2Redeemer, 1);
    const close = redeemer(closeRedeemer(), 1);
    const responses: Record<string, unknown> = {
      [`assets/policy/${POLICY}`]: [{ asset: UNIT, quantity: "1000000" }],
      [`assets/${UNIT}/history`]: [{ tx_hash: MINT_TX, action: "minted" }],
      [`txs/${MINT_TX}/utxos`]: {
        inputs: [{ tx_hash: TX_HASH, output_index: 0, address: LAUNCHER }],
        outputs: [
          { address: LAUNCHER, amount: [{ unit: "lovelace", quantity: "5000000" }], inline_datum: null, output_index: 0 },
          {
            address: mintSaleOutput.address,
            amount: opened.output.amount,
            inline_datum: mintSaleOutput.datum,
            output_index: 1,
          },
        ],
      },
      [`txs/${BUY_1}/utxos`]: { inputs: [buyer, spending(opened)], outputs: [] },
      [`txs/${BUY_2}/utxos`]: { inputs: [collateral, spending(afterBuy1), buyer], outputs: [] },
      [`txs/${COPY_TX}/utxos`]: { inputs: [buyer], outputs: [] },
      [`txs/${CLOSE_TX}/utxos`]: { inputs: [buyer, spending(genuine)], outputs: [] },
      ...(redeemers && {
        [`txs/${BUY_1}/redeemers`]: [buy1.entry],
        [`txs/${BUY_2}/redeemers`]: [buy2.entry],
        [`txs/${CLOSE_TX}/redeemers`]: [close.entry],
        [buy1.datum[0]]: buy1.datum[1],
        [buy2.datum[0]]: buy2.datum[1],
        [close.datum[0]]: close.datum[1],
      }),
    };
    const atSale = closed ? [otherPrice, copy, recreated] : [otherPrice, copy, genuine];
    const chain: ChainReader = {
      get: async (path: string) => {
        if (path in responses) return responses[path];
        if (path.startsWith("assets/policy/")) return [];
        throw new Error(`404: ${path}`);
      },
      fetchAddressUTxOs: async (address: string, asset?: string) =>
        address === SALE_ADDRESS() && asset === UNIT ? atSale : [],
    };
    return { chain, genuine, copy, recreated };
  }

  it("is the UTxO that descends from the mint's sale output, not a copy with the same datum", async () => {
    const { chain, genuine, copy } = fakeChain({ address: SALE_ADDRESS(), datum: saleDatumCbor() });
    const minted = await findMintedSale(chain, POLICY, 0);
    expect(minted).toMatchObject({
      unit: UNIT,
      mintTxHash: MINT_TX,
      outputIndex: 1,
      address: SALE_ADDRESS(),
      datum: SALE,
      forSale: 800_000n,
    });
    expect(await descendsFromMint(chain, copy, minted!)).toBe(false);
    expect(await descendsFromMint(chain, genuine, minted!)).toBe(true);
    const found = await findSaleUtxo(chain, POLICY, 0);
    expect(found?.utxo).toBe(genuine);
  });

  it("is not a UTxO put back by a Close, even with the sale's datum and units", async () => {
    const { chain, recreated } = fakeChain(
      { address: SALE_ADDRESS(), datum: saleDatumCbor() },
      { closed: true },
    );
    const minted = (await findMintedSale(chain, POLICY, 0))!;
    expect(await spentWithBuy(chain, CLOSE_TX, saleValidator().hash)).toBe(false);
    expect(await spentWithBuy(chain, BUY_2, saleValidator().hash)).toBe(true);
    expect(await descendsFromMint(chain, recreated, minted)).toBe(false);
    // The sale is closed: no live sale.
    expect(await findSaleUtxo(chain, POLICY, 0)).toBeUndefined();
  });

  it.each<[string, Parameters<typeof serializeData>[0]]>([
    ["Close", closeRedeemer()],
    ["Buy of nothing", buyRedeemer(0n)],
    ["another constructor", { alternative: 2, fields: [] }],
  ])("does not follow a step spent with %s", async (_, data) => {
    const { chain, genuine } = fakeChain(
      { address: SALE_ADDRESS(), datum: saleDatumCbor() },
      { buy2Redeemer: data },
    );
    const minted = (await findMintedSale(chain, POLICY, 0))!;
    expect(await descendsFromMint(chain, genuine, minted)).toBe(false);
  });

  it("refuses to guess when the indexer serves no redeemers", async () => {
    const { chain, genuine } = fakeChain(
      { address: SALE_ADDRESS(), datum: saleDatumCbor() },
      { redeemers: false },
    );
    const minted = (await findMintedSale(chain, POLICY, 0))!;
    await expect(descendsFromMint(chain, genuine, minted)).rejects.toThrow(
      /Cannot tell how transaction .* spent the sale/,
    );
  });

  it("gives up past the hop limit", async () => {
    const { chain, genuine } = fakeChain({ address: SALE_ADDRESS(), datum: saleDatumCbor() });
    const minted = (await findMintedSale(chain, POLICY, 0))!;
    expect(await descendsFromMint(chain, genuine, minted, 1)).toBe(false);
    expect(await descendsFromMint(chain, genuine, minted, 2)).toBe(true);
  });

  it("finds no sale when the mint opened none at the sale script", async () => {
    const { chain } = fakeChain({ address: BUYER, datum: saleDatumCbor() });
    expect(await findMintedSale(chain, POLICY, 0)).toBeUndefined();
    expect(await findSaleUtxo(chain, POLICY, 0)).toBeUndefined();
  });

  it("finds no sale for a policy with no token", async () => {
    const { chain } = fakeChain({ address: SALE_ADDRESS(), datum: saleDatumCbor() });
    expect(await findSaleUtxo(chain, "ef".repeat(28), 0)).toBeUndefined();
  });
});

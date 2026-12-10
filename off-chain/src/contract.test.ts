import {
  type BuiltOutput,
  DEFAULT_PROTOCOL_PARAMETERS,
  output,
  type PartEntry,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  pubKeyAddress,
  serializeAddressObj,
  serializeData,
  stringToHex,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import {
  settingsDatumToData,
  type VestingDatum,
  vestingDatumToData,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  bundledBlueprint,
  decodeVestingDatum,
  getBundledValidator,
  LAUNCH_PARAMETERS,
  hasBundledBlueprint,
  type LaunchFloors,
  type LaunchInput,
  launchPolicy,
  launchTokenParts,
  saleTerms,
  saleValidator,
  VESTING_HASH,
} from "./contract.js";
import { decodeSaleDatum, type SaleDatum, saleAddress, saleDatumToData } from "./sale.js";
import { type LaunchParams, launchSettingsData, settingsRefFor } from "./settings.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so the tests that need the launch policy run
// only once the on-chain component has been built. None of them needs a
// wallet or a network: the launch transaction is built and its scripts are
// evaluated offline, against made-up UTxOs.
const bundled = hasBundledBlueprint();

const TX_HASH = "00".repeat(32);
const LAUNCHER_KEY = "aa".repeat(28);
const TREASURY_KEY = "bb".repeat(28);
const LAUNCHER = serializeAddressObj(pubKeyAddress(LAUNCHER_KEY), 0);
const TREASURY = serializeAddressObj(pubKeyAddress(TREASURY_KEY), 0);

const SETTINGS = settingsRefFor(
  {
    seedUtxo: { txHash: TX_HASH, outputIndex: 9 },
    authKeyHash: LAUNCHER_KEY,
    applyDelay: 0,
  },
  0,
);

/**
 * 20% locked for 10 minutes; the rest on sale raising at least 1,200 ADA,
 * opening a minute after the launch, at most 5% of it per purchase.
 */
const FLOORS: LaunchFloors = {
  minLockedBps: 2_000,
  minVestingMs: 600_000,
  minRaise: 1_200_000_000,
  minSaleDelayMs: 60_000,
  maxBuyBps: 500,
};

const SEED = { txHash: TX_HASH, outputIndex: 0 };

/** Upper bound of the launch's validity range (a time on preview). */
const VALID_UNTIL = 1_800_000_000_000;

function utxo(outputIndex: number, address: string, amount: UTxO["output"]["amount"]): UTxO {
  return { input: { txHash: TX_HASH, outputIndex }, output: { address, amount } };
}

/** The sale fee the Settings UTxO holds: 1%. */
const SALE_FEE_BPS = 100;

function settingsUtxo(paused: boolean): UTxO {
  const value: LaunchParams = {
    paused,
    launchFee: 5_000_000n,
    treasury: TREASURY,
    saleFeeBps: SALE_FEE_BPS,
  };
  const u = utxo(9, SETTINGS.address, [
    { unit: "lovelace", quantity: "2000000" },
    { unit: SETTINGS.policyId + SETTINGS.tokenName, quantity: "1" },
  ]);
  u.output.plutusData = serializeData(
    settingsDatumToData({ current: launchSettingsData(value), next: null, nextApply: null }),
    "Mesh",
  );
  return u;
}

/**
 * A launch at the floors: 20% of the supply locked for exactly the minimum
 * duration, the other 80% on sale at 1,500 lovelace per unit, which raises
 * exactly the minimum (800,000 * 1,500 = 1,200 ADA).
 */
const AT_FLOORS: LaunchInput = {
  tokenName: "RUG",
  supply: 1_000_000n,
  locked: 200_000n,
  vestingMs: 600_000,
  beneficiary: { kind: "key", hash: LAUNCHER_KEY },
  price: 1_500n,
};

/** The CBOR of an output's inline datum. */
function inlineDatum(datum: BuiltOutput["datum"]): string {
  if (datum?.type !== "inline") throw new Error("no inline datum");
  return datum.data.content;
}

/** The sale datum the launch of `input` opens, with its policy id. */
function openedSale(input: LaunchInput, policyId: string, floors = FLOORS): SaleDatum {
  const terms = saleTerms(input, floors, VALID_UNTIL, { saleFeeBps: SALE_FEE_BPS, treasury: TREASURY });
  return { policyId, assetName: stringToHex(input.tokenName), ...terms! };
}

/** The parts with the one labelled `label` replaced. */
function replacePart(parts: PartEntry[], label: string, replacement: PartEntry): PartEntry[] {
  return parts.map((p) =>
    p && typeof p === "object" && "label" in p && p.label === label ? replacement : p,
  );
}

/**
 * The launch's parts with its sale output's datum changed by `change`: what
 * the builder refuses to make, for the policy to judge.
 */
function withSaleDatum(change: (sale: SaleDatum) => SaleDatum) {
  return (parts: PartEntry[], policyId: string, input: LaunchInput) => {
    const sale = openedSale(input, policyId);
    return replacePart(
      parts,
      "sale",
      output({
        address: saleAddress(0),
        value: [{ unit: policyId + sale.assetName, quantity: sale.forSale.toString() }],
        datum: { type: "inline", data: saleDatumToData(change(sale)) },
      }),
    );
  };
}

/** Build a launch offline; the local evaluator runs the launch policy. */
async function buildLaunch(
  input: LaunchInput,
  paused = false,
  floors = FLOORS,
  saleFeeBps = SALE_FEE_BPS,
  tamper?: (parts: PartEntry[], policyId: string, input: LaunchInput) => PartEntry[],
) {
  const builder = new TxBuilder({
    network: "preview",
    params: DEFAULT_PROTOCOL_PARAMETERS,
    costModels: [
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ],
  });
  const seed = utxo(0, LAUNCHER, [{ unit: "lovelace", quantity: "100000000" }]);
  const funds = utxo(1, LAUNCHER, [{ unit: "lovelace", quantity: "100000000" }]);
  const { parts, policyId } = launchTokenParts({
    ...input,
    settings: SETTINGS,
    floors,
    seed,
    settingsUtxo: settingsUtxo(paused),
    launchFee: 5_000_000n,
    treasury: TREASURY,
    saleFeeBps,
    validUntil: VALID_UNTIL,
    networkId: 0,
  });
  const built = await builder.build(tamper ? tamper(parts, policyId, input) : parts, {
    payer: { changeAddress: LAUNCHER, utxos: [seed, funds] },
  });
  return { built, policyId };
}

describe("Launch policy parameters", () => {
  it("pins the contracts-library linear vesting script", () => {
    expect(VESTING_HASH).toBe("22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1");
  });

  it.runIf(bundled)("bundles the launch policy from the blueprint", () => {
    expect(getBundledValidator().length).toBeGreaterThan(0);
  });

  it.runIf(bundled)("applies exactly the parameters the bundled launch validator takes, in order", () => {
    // A stale blueprint, or a parameter added on-chain and not here, would
    // give every launch a policy id the chain never sees.
    const validator = bundledBlueprint!.validators.find((v) => v.title === "launch.launch.mint");
    const params = (validator?.parameters ?? []) as { title: string }[];
    expect(params.map((p) => p.title)).toEqual([...LAUNCH_PARAMETERS]);
  });

  it.runIf(bundled)("binds the policy id to every parameter", () => {
    const base = launchPolicy(SETTINGS, FLOORS, SEED).policyId;
    // The sale hash defaults to this build's sale validator.
    expect(launchPolicy(SETTINGS, FLOORS, SEED, saleValidator().hash).policyId).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{56}$/);
    expect(launchPolicy(SETTINGS, FLOORS, SEED).policyId).toBe(base);

    const variants = [
      launchPolicy({ ...SETTINGS, policyId: "11".repeat(28) }, FLOORS, SEED),
      launchPolicy({ ...SETTINGS, tokenName: "00" }, FLOORS, SEED),
      launchPolicy(SETTINGS, { ...FLOORS, minLockedBps: 1_999 }, SEED),
      launchPolicy(SETTINGS, { ...FLOORS, minVestingMs: 599_999 }, SEED),
      launchPolicy(SETTINGS, { ...FLOORS, minRaise: 1_199_999_999 }, SEED),
      launchPolicy(SETTINGS, { ...FLOORS, minSaleDelayMs: 59_999 }, SEED),
      launchPolicy(SETTINGS, { ...FLOORS, maxBuyBps: 499 }, SEED),
      launchPolicy(SETTINGS, FLOORS, { ...SEED, outputIndex: 1 }),
      launchPolicy(SETTINGS, FLOORS, { ...SEED, txHash: "01".repeat(32) }),
      launchPolicy(SETTINGS, FLOORS, SEED, "11".repeat(28)),
    ].map((p) => p.policyId);
    expect(new Set([base, ...variants]).size).toBe(variants.length + 1);
  });
});

describe("Vesting datum", () => {
  it("decodes what the library encodes", () => {
    const datum: VestingDatum = {
      beneficiary: { kind: "key", hash: LAUNCHER_KEY },
      locker: { kind: "script", hash: TREASURY_KEY },
      vesting: [{ policyId: "cc".repeat(28), assetName: "525547", total: 15_552_000_000n }],
      startTime: VALID_UNTIL,
      endTime: VALID_UNTIL + 15_552_000_000,
      recoveryTime: VALID_UNTIL + 15_552_000_001,
    };
    expect(decodeVestingDatum(serializeData(vestingDatumToData(datum), "Mesh"))).toEqual(datum);
  });
});

describe.runIf(bundled)("Launch transaction (offline evaluation)", () => {
  it("mints the supply and locks the share from the end of the validity range", async () => {
    const { built, policyId } = await buildLaunch(AT_FLOORS);
    const unit = policyId + stringToHex("RUG");

    // The policy accepted it: the build evaluated the mint script.
    expect(built.redeemers).toHaveLength(1);

    const lock = built.outputs.find((o) => o.value[unit] === 200_000n);
    expect(lock, "a lock output holding the locked share").toBeDefined();
    const datum = decodeVestingDatum(inlineDatum(lock!.datum));
    expect(datum).toMatchObject({
      vesting: [{ policyId, assetName: stringToHex("RUG"), total: 200_000n }],
      startTime: VALID_UNTIL,
      endTime: VALID_UNTIL + 600_000,
    });
    expect(datum.recoveryTime).toBeGreaterThan(datum.endTime);

    const fee = built.outputs.find((o) => o.address === TREASURY);
    expect(fee?.value.lovelace).toBeGreaterThanOrEqual(5_000_000n);
    // The fee is tagged with the policy id: an inline 28-byte bytestring.
    expect(inlineDatum(fee?.datum)).toBe(`581c${policyId}`);
  });

  it("puts the rest of the supply on sale, for the lock's beneficiary, opening after the delay", async () => {
    const { built, policyId } = await buildLaunch(AT_FLOORS);
    const unit = policyId + stringToHex("RUG");

    const sale = built.outputs.find((o) => o.address === saleAddress(0));
    expect(sale, "a sale output at the sale script").toBeDefined();
    // Exactly the rest of the supply, and nothing but ada besides.
    expect(Object.keys(sale!.value).sort()).toEqual([unit, "lovelace"].sort());
    expect(sale!.value[unit]).toBe(800_000n);
    // The proceeds vest for as long as the lock by default, and the sale
    // closes when the lock ends.
    expect(decodeSaleDatum(inlineDatum(sale!.datum), 0)).toEqual({
      policyId,
      assetName: stringToHex("RUG"),
      price: 1_500n,
      forSale: 800_000n,
      maxBuyBps: 500,
      saleStart: VALID_UNTIL + 60_000,
      beneficiary: AT_FLOORS.beneficiary,
      proceedsDuration: 600_000,
      closeAfter: VALID_UNTIL + 600_000,
      feeBps: SALE_FEE_BPS,
      treasury: TREASURY,
    });

    // No token reaches anyone else: the lock and the sale hold the supply.
    const holders = built.outputs.filter((o) => (o.value[unit] ?? 0n) > 0n);
    expect(holders.map((o) => o.value[unit])).toEqual(
      expect.arrayContaining([200_000n, 800_000n]),
    );
    expect(holders).toHaveLength(2);
  });

  it("is rejected by the policy when the sale's fee is not the Settings' fee", async () => {
    await expect(buildLaunch(AT_FLOORS, false, FLOORS, SALE_FEE_BPS - 1)).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
  });

  it.each([0n, -1n])("refuses a sale at a price of %s", async (price) => {
    await expect(buildLaunch({ ...AT_FLOORS, price })).rejects.toThrow(/positive price/);
  });

  it("refuses a sale that raises less than min_raise, before building", async () => {
    // 800,000 units at 1,499 lovelace: 1,199.2 ADA, below the 1,200 ADA floor.
    await expect(buildLaunch({ ...AT_FLOORS, price: 1_499n })).rejects.toThrow(
      /raises 1199200000 lovelace, below the launchpad's minimum raise of 1200000000 lovelace/,
    );
    // Fewer units on sale at the same price raise less, too.
    await expect(buildLaunch({ ...AT_FLOORS, locked: 200_001n })).rejects.toThrow(/minimum raise/);
  });

  it("is rejected by the policy when the sale raises less than min_raise", async () => {
    await expect(
      buildLaunch(AT_FLOORS, false, FLOORS, SALE_FEE_BPS, withSaleDatum((s) => ({ ...s, price: 1_499n }))),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("refuses a sale too small for one unit per purchase at the cap", async () => {
    // 10 units on sale, 5% of them per purchase: half a unit.
    await expect(
      buildLaunch({ ...AT_FLOORS, supply: 50n, locked: 40n, price: 200_000_000n }),
    ).rejects.toThrow(/less than one unit per purchase/);
    // 20 units: one unit per purchase, accepted.
    const { built } = await buildLaunch({ ...AT_FLOORS, supply: 100n, locked: 80n, price: 60_000_000n });
    expect(built.redeemers).toHaveLength(1);
  });

  it("is rejected by the policy when the sale's cap is not the launchpad's", async () => {
    await expect(
      buildLaunch(AT_FLOORS, false, FLOORS, SALE_FEE_BPS, withSaleDatum((s) => ({ ...s, maxBuyBps: 10_000 }))),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("opens the sale later on request, and refuses an opening sooner than min_sale_delay_ms", async () => {
    const later = await buildLaunch({ ...AT_FLOORS, saleDelayMs: 120_000 });
    const sale = later.built.outputs.find((o) => o.address === saleAddress(0));
    expect(decodeSaleDatum(inlineDatum(sale!.datum), 0).saleStart).toBe(VALID_UNTIL + 120_000);
    await expect(buildLaunch({ ...AT_FLOORS, saleDelayMs: 59_999 })).rejects.toThrow(
      /open at least 60000 ms after the launch/,
    );
  });

  it("is rejected by the policy when the sale opens sooner than min_sale_delay_ms", async () => {
    await expect(
      buildLaunch(
        AT_FLOORS,
        false,
        FLOORS,
        SALE_FEE_BPS,
        withSaleDatum((s) => ({ ...s, saleStart: VALID_UNTIL + 59_999 })),
      ),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("vests the proceeds longer on request, and refuses a duration below min_vesting_ms", async () => {
    const longer = await buildLaunch({ ...AT_FLOORS, proceedsDuration: 900_000 });
    const sale = longer.built.outputs.find((o) => o.address === saleAddress(0));
    expect(decodeSaleDatum(inlineDatum(sale!.datum), 0).proceedsDuration).toBe(900_000);
    await expect(buildLaunch({ ...AT_FLOORS, proceedsDuration: 599_999 })).rejects.toThrow(
      /proceeds must vest for at least 600000 ms/,
    );
  });

  it("is rejected by the policy when the proceeds vest shorter than min_vesting_ms", async () => {
    await expect(
      buildLaunch(
        AT_FLOORS,
        false,
        FLOORS,
        SALE_FEE_BPS,
        withSaleDatum((s) => ({ ...s, proceedsDuration: 599_999 })),
      ),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("closes the sale later on request, and refuses a close before the lock ends", async () => {
    const end = VALID_UNTIL + 600_000;
    const later = await buildLaunch({ ...AT_FLOORS, closeAfter: end + 1 });
    const sale = later.built.outputs.find((o) => o.address === saleAddress(0));
    expect(decodeSaleDatum(inlineDatum(sale!.datum), 0).closeAfter).toBe(end + 1);
    await expect(buildLaunch({ ...AT_FLOORS, closeAfter: end - 1 })).rejects.toThrow(
      /close no earlier than the lock's end/,
    );
  });

  it("is rejected by the policy when the sale closes before the lock ends", async () => {
    await expect(
      buildLaunch(
        AT_FLOORS,
        false,
        FLOORS,
        SALE_FEE_BPS,
        withSaleDatum((s) => ({ ...s, closeAfter: VALID_UNTIL + 599_999 })),
      ),
    ).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it("the untampered sale output passes the policy (control for the cases above)", async () => {
    const { built } = await buildLaunch(AT_FLOORS, false, FLOORS, SALE_FEE_BPS, withSaleDatum((s) => s));
    expect(built.redeemers).toHaveLength(1);
  });

  it.each([0n, 1_000_001n])("refuses a lock of %s units", async (locked) => {
    await expect(buildLaunch({ ...AT_FLOORS, locked })).rejects.toThrow(/Lock between/);
  });

  it("is rejected by the policy when the lock is below the floor", async () => {
    await expect(buildLaunch({ ...AT_FLOORS, locked: 199_999n })).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
  });

  it("is rejected by the policy when the vesting is shorter than the floor", async () => {
    // The proceeds keep the minimum duration, so only the lock is below it.
    await expect(
      buildLaunch({ ...AT_FLOORS, vestingMs: 599_999, proceedsDuration: 600_000 }),
    ).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
  });

  it.each<[string, LaunchFloors]>([
    ["no minimum share", { ...FLOORS, minLockedBps: 0 }],
    ["a share above 100%", { ...FLOORS, minLockedBps: 10_001 }],
    ["no minimum duration", { ...FLOORS, minVestingMs: 0 }],
    ["a fractional share", { ...FLOORS, minLockedBps: 2_000.5 }],
    ["a fractional duration", { ...FLOORS, minVestingMs: 600_000.5 }],
    ["a negative minimum raise", { ...FLOORS, minRaise: -1 }],
    ["a fractional minimum raise", { ...FLOORS, minRaise: 0.5 }],
    ["a minimum raise beyond a safe integer", { ...FLOORS, minRaise: 2 ** 53 }],
    ["a negative sale delay", { ...FLOORS, minSaleDelayMs: -1 }],
    ["a fractional sale delay", { ...FLOORS, minSaleDelayMs: 0.5 }],
    ["no purchase cap", { ...FLOORS, maxBuyBps: 0 }],
    ["a purchase cap above 100%", { ...FLOORS, maxBuyBps: 10_001 }],
    ["a fractional purchase cap", { ...FLOORS, maxBuyBps: 1.5 }],
  ])("refuses a launchpad with %s", async (_, floors) => {
    expect(() =>
      launchTokenParts({
        ...AT_FLOORS,
        settings: SETTINGS,
        floors,
        seed: utxo(0, LAUNCHER, [{ unit: "lovelace", quantity: "100000000" }]),
        settingsUtxo: settingsUtxo(false),
        launchFee: 5_000_000n,
        treasury: TREASURY,
        saleFeeBps: SALE_FEE_BPS,
        validUntil: VALID_UNTIL,
        networkId: 0,
      }),
    ).toThrow(/floors/);
  });

  it("accepts sale floors of zero raise, zero delay and a 100% cap", async () => {
    const floors = { ...FLOORS, minRaise: 0, minSaleDelayMs: 0, maxBuyBps: 10_000 };
    const { built, policyId } = await buildLaunch({ ...AT_FLOORS, price: 1n }, false, floors);
    expect(built.redeemers).toHaveLength(1);
    const sale = built.outputs.find((o) => o.address === saleAddress(0));
    expect(decodeSaleDatum(inlineDatum(sale!.datum), 0)).toEqual(
      openedSale({ ...AT_FLOORS, price: 1n }, policyId, floors),
    );
    expect(decodeSaleDatum(inlineDatum(sale!.datum), 0).saleStart).toBe(VALID_UNTIL);
  });

  it("accepts a launchpad that locks the whole supply, with no sale and any price", async () => {
    const { built } = await buildLaunch(
      { ...AT_FLOORS, locked: AT_FLOORS.supply, price: 0n },
      false,
      { ...FLOORS, minLockedBps: 10_000, minVestingMs: 1 },
    );
    expect(built.redeemers).toHaveLength(1);
    expect(built.outputs.find((o) => o.address === saleAddress(0))).toBeUndefined();
  });

  it("is rejected by the policy while the launchpad is paused", async () => {
    await expect(buildLaunch(AT_FLOORS, true)).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
  });
});

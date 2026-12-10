import {
  type BuiltOutput,
  DEFAULT_PROTOCOL_PARAMETERS,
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
  decodeVestingDatum,
  getBundledValidator,
  hasBundledBlueprint,
  type LaunchFloors,
  type LaunchInput,
  launchPolicy,
  launchTokenParts,
  saleValidator,
  VESTING_HASH,
} from "./contract.js";
import { decodeSaleDatum, saleAddress } from "./sale.js";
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

const FLOORS: LaunchFloors = { minLockedBps: 2_000, minVestingMs: 600_000 };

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
 * duration, the other 80% on sale at 1,500 lovelace per unit.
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

/** Build a launch offline; the local evaluator runs the launch policy. */
async function buildLaunch(
  input: LaunchInput,
  paused = false,
  floors = FLOORS,
  saleFeeBps = SALE_FEE_BPS,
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
  const built = await builder.build(parts, {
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

  it("puts the rest of the supply on sale, for the lock's beneficiary, on the lock's schedule", async () => {
    const { built, policyId } = await buildLaunch(AT_FLOORS);
    const unit = policyId + stringToHex("RUG");

    const sale = built.outputs.find((o) => o.address === saleAddress(0));
    expect(sale, "a sale output at the sale script").toBeDefined();
    // Exactly the rest of the supply, and nothing but ada besides.
    expect(Object.keys(sale!.value).sort()).toEqual([unit, "lovelace"].sort());
    expect(sale!.value[unit]).toBe(800_000n);
    expect(decodeSaleDatum(inlineDatum(sale!.datum), 0)).toEqual({
      policyId,
      assetName: stringToHex("RUG"),
      price: 1_500n,
      beneficiary: AT_FLOORS.beneficiary,
      proceedsStart: VALID_UNTIL,
      proceedsEnd: VALID_UNTIL + 600_000,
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

  it.each([0n, 1_000_001n])("refuses a lock of %s units", async (locked) => {
    await expect(buildLaunch({ ...AT_FLOORS, locked })).rejects.toThrow(/Lock between/);
  });

  it("is rejected by the policy when the lock is below the floor", async () => {
    await expect(buildLaunch({ ...AT_FLOORS, locked: 199_999n })).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
  });

  it("is rejected by the policy when the vesting is shorter than the floor", async () => {
    await expect(buildLaunch({ ...AT_FLOORS, vestingMs: 599_999 })).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });
  });

  it.each<[string, LaunchFloors]>([
    ["no minimum share", { minLockedBps: 0, minVestingMs: 600_000 }],
    ["a share above 100%", { minLockedBps: 10_001, minVestingMs: 600_000 }],
    ["no minimum duration", { minLockedBps: 2_000, minVestingMs: 0 }],
    ["a fractional share", { minLockedBps: 2_000.5, minVestingMs: 600_000 }],
    ["a fractional duration", { minLockedBps: 2_000, minVestingMs: 600_000.5 }],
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

  it("accepts a launchpad that locks the whole supply, with no sale and any price", async () => {
    const { built } = await buildLaunch(
      { ...AT_FLOORS, locked: AT_FLOORS.supply, price: 0n },
      false,
      { minLockedBps: 10_000, minVestingMs: 1 },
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

import { mConStr0, pubKeyAddress, serializeAddressObj, serializeData } from "@meshsdk/core";
import { addressToData, settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  assertValidSaleFee,
  decodeSettings,
  type LaunchParams,
  launchSettingsData,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

const KEY = "33".repeat(28);
const STAKE_KEY = "44".repeat(28);

/** An enterprise (payment key only) and a base (payment + stake key) address. */
const ENTERPRISE = serializeAddressObj(pubKeyAddress(KEY), 0);
const BASE = serializeAddressObj(pubKeyAddress(KEY, STAKE_KEY), 0);

function datumCbor(current: LaunchParams, next: LaunchParams | null, nextApply: number | null) {
  return serializeData(
    settingsDatumToData({
      current: launchSettingsData(current),
      next: next === null ? null : launchSettingsData(next),
      nextApply,
    }),
    "Mesh",
  );
}

describe("Launchpad Settings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
  });

  it("encodes LaunchSettings { params: LaunchParams } as the on-chain type", () => {
    const cbor = serializeData(
      launchSettingsData({
        paused: false,
        launchFee: 5_000_000n,
        treasury: ENTERPRISE,
        saleFeeBps: 100,
      }),
      "Mesh",
    );
    // Constr 0 [Constr 0 [False, 5_000_000, Address { Key(33..), None }, 100]]
    expect(cbor).toBe(
      "d8799f" + // LaunchSettings
        "d8799f" + // LaunchParams
        "d87980" + // pause_protocol: False
        "1a004c4b40" + // launch_fee: 5_000_000
        "d8799f" + // treasury: Address
        `d8799f581c${KEY}ff` + // payment_credential: VerificationKey
        "d87a80" + // stake_credential: None
        "ff" +
        "1864" + // sale_fee_bps: 100
        "ff" +
        "ff",
    );
  });

  it.each([ENTERPRISE, BASE])("round-trips the value and a pending proposal (%s)", (treasury) => {
    const current: LaunchParams = { paused: false, launchFee: 5_000_000n, treasury, saleFeeBps: 100 };
    const next: LaunchParams = { ...current, paused: true, saleFeeBps: 250 };
    expect(decodeSettings(datumCbor(current, next, 1_700_000_000_000), 0).state).toEqual({
      current,
      pending: { value: next, applyAfter: 1_700_000_000_000 },
    });
  });

  it("decodes a datum with no pending proposal", () => {
    const current: LaunchParams = { paused: true, launchFee: 2_000_000n, treasury: BASE, saleFeeBps: 0 };
    expect(decodeSettings(datumCbor(current, null, null), 0).state).toEqual({
      current,
      pending: null,
    });
  });

  it("rejects a value that is not a LaunchSettings record", () => {
    const cbor = serializeData(
      settingsDatumToData({ current: mConStr0([5]), next: null, nextApply: null }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor, 0)).toThrow(/not a LaunchSettings record/);
  });

  it("rejects the layout before the public sale (no sale fee)", () => {
    // Constr 0 [Constr 0 [False, 5_000_000, Address]]: three fields, not four.
    const cbor = serializeData(
      settingsDatumToData({
        current: mConStr0([mConStr0([mConStr0([]), 5_000_000, addressToData(ENTERPRISE)])]),
        next: null,
        nextApply: null,
      }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor, 0)).toThrow(/not a LaunchSettings record/);
  });

  it("accepts sale fees from 0 to 10000 bps, whole numbers only", () => {
    for (const ok of [0, 1, 100, 10_000]) expect(() => assertValidSaleFee(ok)).not.toThrow();
    for (const bad of [-1, 10_001, 1.5, Number.NaN]) {
      expect(() => assertValidSaleFee(bad)).toThrow(/sale fee/);
    }
  });
});

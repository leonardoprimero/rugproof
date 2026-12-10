import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  decodeVestingDatum,
  hasBundledBlueprint,
  type LaunchFloors,
  type LaunchInput,
  Launchpad,
} from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";
import { type ChainReader, verifyLaunch } from "./verify.js";

// End-to-end integration test against a real local devnet (Yaci DevKit):
// launch a Settings instance, launch a token at the floors, see a launch below
// the floor and a launch while paused rejected by the policy, claim the vested
// part of the lock, and verify the token from the chain. It is gated so it
// runs ONLY when a devnet is available and the on-chain blueprint has been
// built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). See the plain MeshJS
// template's integration test for the reasoning.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Launchpad on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/** A fresh throwaway wallet. (brew() returns the mnemonic words; tolerate string or string[].) */
async function brewWallet(provider: YaciProvider) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return { wallet, words, address: await wallet.getChangeAddress() };
}

/**
 * The verifier's view of the devnet. Its indexer (Yaci Store) serves every
 * Blockfrost path the verifier reads except `assets/policy/{policy_id}`; that
 * one is answered from the indexer's own `assets/policy/{policy}/history`.
 */
function devnetChain(provider: YaciProvider): ChainReader {
  return {
    fetchAddressUTxOs: (address, asset) => provider.fetchAddressUTxOs(address, asset),
    get: async (path: string) => {
      if (!/^assets\/policy\/[0-9a-f]{56}$/.test(path)) return provider.get(path);
      const history: { unit: string }[] = await provider.get(`${path}/history`);
      return [...new Set(history.map((h) => h.unit))].map((asset) => ({ asset }));
    },
  };
}

// Short floors, so the lock vests while the test runs. Real deployments use
// months, not minutes; the floors are deployment configuration either way.
const FLOORS: LaunchFloors = { minLockedBps: 2_000, minVestingMs: 600_000 };
const LAUNCH_FEE = 5_000_000n;

(canRun ? describe : describe.skip)("Launchpad on a Yaci devnet", () => {
  it("launches only at the floors and while not paused; the beneficiary claims", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const { wallet, words, address } = await brewWallet(provider);
    // The treasury only receives: it needs no funds.
    const { address: treasury } = await brewWallet(provider);

    // Fund from the faucet: a small UTxO usable as collateral + large ones to
    // spend. NOTE: Yaci's topup amount is in ADA, not lovelace.
    await provider.addressTopup(address, "10"); // collateral
    await provider.addressTopup(address, "10000");
    await provider.addressTopup(address, "10000");
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= 3,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );
    const settingsInput = { provider, wallet, network };

    // Launch the Settings instance, unpaused, with the fee and the treasury.
    const init = await launchSettings({
      ...settingsInput,
      launchFee: LAUNCH_FEE,
      treasury,
      applyDelay: 0,
    });
    await waitForTx(provider, await signAndSubmit(init.built));
    const settings = new ProtocolSettings({ ...settingsInput, deployment: init.deployment });
    expect(await settings.read()).toEqual({
      current: { paused: false, launchFee: LAUNCH_FEE, treasury },
      pending: null,
    });

    const launchpad = new Launchpad({
      provider,
      network,
      wallet,
      settings: settings.ref,
      floors: FLOORS,
    });

    // A launch at the floors: 20% of the supply locked for the minimum duration.
    const atFloors: LaunchInput = {
      tokenName: "RUGPROOF",
      supply: 1_000_000n,
      locked: 200_000n,
      vestingMs: FLOORS.minVestingMs,
      beneficiary: { kind: "key", hash: deserializeAddress(address).pubKeyHash },
    };

    // Accepted: the token is minted and its share is locked in vesting.
    const launch = await launchpad.launch(atFloors);
    await waitForTx(provider, await signAndSubmit(launch.built), address);
    const unit = launch.policyId + Buffer.from("RUGPROOF").toString("hex");
    const lock = await launchpad.getLockUtxo(launch.built.txHash);
    expect(lock, "the launch should lock the share in vesting").toBeDefined();
    expect(lock!.output.amount.find((a) => a.unit === unit)?.quantity).toBe("200000");
    // The fee reached the treasury, tagged with the policy id.
    const fee = (await provider.fetchAddressUTxOs(treasury)).find(
      (u) => u.input.txHash === launch.built.txHash,
    );
    expect(fee?.output.plutusData).toBe(`581c${launch.policyId}`);

    // Rejected by the policy: the lock is one token below the floor.
    await expect(launchpad.launch({ ...atFloors, locked: 199_999n })).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });

    // Rejected by the policy: the same launch that was accepted, while paused.
    const proposal = await settings.proposePaused(true);
    await waitForTx(provider, await signAndSubmit(proposal.built));
    await waitUntil(provider, proposal.applyAfter);
    await waitForTx(provider, await signAndSubmit(await settings.apply()));
    expect((await settings.read()).current.paused).toBe(true);
    await expect(launchpad.launch(atFloors)).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });

    // The beneficiary claims what has vested a minute into the schedule; the
    // rest stays locked under the same datum.
    const datum = decodeVestingDatum(lock!.output.plutusData!);
    await waitUntil(provider, datum.startTime + 60_000);
    const claim = await launchpad.claim(lock!);
    await waitForTx(provider, await signAndSubmit(claim), address);
    const remainder = await launchpad.getLockUtxo(claim.txHash);
    const left = BigInt(remainder?.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
    expect(left).toBeGreaterThan(0n);
    expect(left).toBeLessThan(200_000n);
    expect(decodeVestingDatum(remainder!.output.plutusData!)).toEqual(datum);

    // The verifier recognises the token from the chain alone, with its lock,
    // the claim, and the rest of the supply in the launcher's change.
    const chain = devnetChain(provider);
    const deployment = { settings: init.deployment, floors: FLOORS };
    const report = await verifyLaunch(chain, deployment, launch.policyId);
    expect(report).toMatchObject({
      launched: true,
      assetName: Buffer.from("RUGPROOF").toString("hex"),
      supply: 1_000_000n,
      mintTxHash: launch.built.txHash,
      lock: {
        locked: 200_000n,
        shareBps: 2_000,
        startTime: datum.startTime,
        endTime: datum.endTime,
        beneficiary: atFloors.beneficiary,
        withdrawn: 200_000n - left,
      },
      distribution: [{ address, quantity: 800_000n }],
    });
    if (!report.launched) throw new Error("unreachable");
    expect(report.lock.utxos.map((u) => u.input.txHash)).toEqual([claim.txHash]);
    expect(report.lock.vested + report.lock.stillLocked).toBe(200_000n);

    // An unrelated policy id, the Settings NFT's, is not a launch.
    expect(await verifyLaunch(chain, deployment, settings.ref.policyId)).toEqual({
      policyId: settings.ref.policyId,
      launched: false,
      reason: "not-launch",
    });
  }, 600_000);
});

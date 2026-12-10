import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  MeshWallet,
  type NetworkInput,
  output,
  type PartEntry,
  spend,
  TxBuilder,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { vestingDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeVestingDatum,
  hasBundledBlueprint,
  type LaunchFloors,
  type LaunchInput,
  Launchpad,
  saleValidator,
} from "./contract.js";
import { chainReader, resolveNetwork, waitForTx, waitUntil } from "./node.js";
import {
  buyParts,
  buyRedeemer,
  closeParts,
  closeRedeemer,
  proceedsLockDatum,
  type SaleDatum,
  saleAddress,
  saleDatumToData,
} from "./sale.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";
import { verifyLaunch } from "./verify.js";

// End-to-end integration test against a real local devnet (Yaci DevKit):
// launch a Settings instance; launch a token at the floors with the rest of
// its supply on sale; buy from the sale; submit bad purchases and see the node
// reject them; see a launch below the floor and a launch while paused rejected
// by the policy, while purchases go on; claim the vested part of the lock and
// of the sale's proceeds; see the sale closed only after its proceeds have
// vested; and verify the token from the chain. It is gated so it runs ONLY
// when a devnet is available and the on-chain blueprint has been built:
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

// Short floors, so the lock and the proceeds vest while the test runs. Real
// deployments use months, not minutes; the floors are deployment
// configuration either way.
const FLOORS: LaunchFloors = { minLockedBps: 2_000, minVestingMs: 120_000 };
const LAUNCH_FEE = 5_000_000n;
/** 1% of every purchase to the treasury. */
const SALE_FEE_BPS = 100;
/** Lovelace per unit of the token on sale. */
const PRICE = 10_000n;
/**
 * Execution units declared on a sale redeemer when a transaction is built
 * without evaluation, so a transaction the validator rejects still reaches
 * the node. Well above what the sale validator uses, within a transaction's
 * limits.
 */
const BUDGET = { mem: 10_000_000, steps: 4_000_000_000 };

/** The parts with the one labelled `label` replaced (or dropped, with no replacement). */
function replacePart(parts: PartEntry[], label: string, replacement?: PartEntry): PartEntry[] {
  return parts.map((p) =>
    p && typeof p === "object" && "label" in p && p.label === label ? replacement : p,
  );
}

/** The parts with the sale input's redeemer carrying `BUDGET`. */
function withBudget(parts: PartEntry[], saleUtxo: UTxO, redeemer: Data): PartEntry[] {
  return replacePart(
    parts,
    "sale",
    spend.plutus({
      utxo: saleUtxo,
      script: saleValidator().script,
      redeemer: { data: redeemer, exUnits: BUDGET },
      label: "sale",
    }),
  );
}

/**
 * Build `parts` without running any script locally, sign with the payer and
 * submit: the node alone decides. Returns the tx hash.
 */
async function submitUnchecked(
  network: NetworkInput,
  provider: YaciProvider,
  wallet: MeshWallet,
  parts: PartEntry[],
): Promise<string> {
  const builder = new TxBuilder({ network, provider, evaluator: null });
  return signAndSubmit(await builder.build(parts, { payer: wallet }));
}

/** Submit `parts` unchecked; `{ accepted }` with the tx hash, or `{ rejected }` with why. */
async function trySubmitUnchecked(
  network: NetworkInput,
  provider: YaciProvider,
  wallet: MeshWallet,
  parts: PartEntry[],
): Promise<{ accepted: string } | { rejected: string }> {
  try {
    return { accepted: await submitUnchecked(network, provider, wallet, parts) };
  } catch (error) {
    const e = error as { message?: string; code?: string; details?: unknown; cause?: unknown };
    const detail = JSON.stringify(
      { code: e.code, message: e.message ?? String(error), details: e.details, cause: String(e.cause ?? "") },
      (_, v) => (typeof v === "bigint" ? v.toString() : v),
    );
    return { rejected: detail };
  }
}

/**
 * How a submission ended, in short: accepted, rejected because a Plutus
 * script failed (the node's `ValidationTagMismatch ... PlutusFailure`), or
 * rejected for another reason (with the start of it).
 */
function scriptFailure(outcome: { accepted: string } | { rejected: string }): string {
  if ("accepted" in outcome) return `accepted: ${outcome.accepted}`;
  return /ValidationTagMismatch[\s\S]*PlutusFailure/.test(outcome.rejected)
    ? "rejected: Plutus script failed"
    : `rejected otherwise: ${outcome.rejected.slice(0, 600)}`;
}

/** The quantity of `unit` across `utxos`. */
function units(utxos: UTxO[], unit: string): bigint {
  return utxos
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === unit)
    .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
}

/** A UTxO's value as `unit -> quantity` (the indexer adds other fields to each entry). */
function valueOf(utxo: UTxO): Record<string, bigint> {
  const value: Record<string, bigint> = {};
  for (const a of utxo.output.amount) value[a.unit] = (value[a.unit] ?? 0n) + BigInt(a.quantity);
  return value;
}

/** Is `utxo` still unspent at its address? */
async function isUnspent(provider: YaciProvider, utxo: UTxO): Promise<boolean> {
  const utxos = await provider.fetchAddressUTxOs(utxo.output.address);
  return utxos.some(
    (u) => u.input.txHash === utxo.input.txHash && u.input.outputIndex === utxo.input.outputIndex,
  );
}

/** The outputs of transaction `txHash` at `address`. */
async function outputsAt(provider: YaciProvider, txHash: string, address: string): Promise<UTxO[]> {
  return (await provider.fetchUTxOs(txHash)).filter((u) => u.output.address === address);
}

(canRun ? describe : describe.skip)("Launchpad on a Yaci devnet", () => {
  it("launches only at the floors and while not paused; sells, claims and closes", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const launcher = await brewWallet(provider);
    const buyer = await brewWallet(provider);
    // The treasury only receives: it needs no funds.
    const { address: treasury } = await brewWallet(provider);

    // Fund from the faucet: a small UTxO usable as collateral + large ones to
    // spend. NOTE: Yaci's topup amount is in ADA, not lovelace.
    await provider.addressTopup(launcher.address, "10"); // collateral
    await provider.addressTopup(launcher.address, "10000");
    await provider.addressTopup(launcher.address, "10000");
    await provider.addressTopup(buyer.address, "10"); // collateral
    await provider.addressTopup(buyer.address, "10000");
    await poll(
      () => provider.fetchAddressUTxOs(launcher.address),
      (utxos) => utxos.length >= 3,
    );
    await poll(
      () => provider.fetchAddressUTxOs(buyer.address),
      (utxos) => utxos.length >= 2,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: launcher.words,
      },
      provider,
    );
    const settingsInput = { provider, wallet: launcher.wallet, network };

    // Launch the Settings instance, unpaused, with the fees and the treasury.
    const init = await launchSettings({
      ...settingsInput,
      launchFee: LAUNCH_FEE,
      treasury,
      saleFeeBps: SALE_FEE_BPS,
      applyDelay: 0,
    });
    await waitForTx(provider, await signAndSubmit(init.built));
    const settings = new ProtocolSettings({ ...settingsInput, deployment: init.deployment });
    expect(await settings.read()).toEqual({
      current: { paused: false, launchFee: LAUNCH_FEE, treasury, saleFeeBps: SALE_FEE_BPS },
      pending: null,
    });

    const deployment = { settings: init.deployment, floors: FLOORS, saleHash: saleValidator().hash };
    const chain = chainReader(provider);
    const padFor = (wallet: MeshWallet) =>
      new Launchpad({
        provider,
        network,
        wallet,
        settings: settings.ref,
        floors: FLOORS,
        saleHash: deployment.saleHash,
        chain,
      });
    const launchpad = padFor(launcher.wallet);
    const buyerPad = padFor(buyer.wallet);
    const { coinsPerUtxoSize } = (await new TxBuilder({ network, provider }).chain()).params;

    // A launch at the floors: 20% of the supply locked for the minimum
    // duration, the other 80% on sale.
    const beneficiary = {
      kind: "key" as const,
      hash: deserializeAddress(launcher.address).pubKeyHash,
    };
    const atFloors: LaunchInput = {
      tokenName: "RUGPROOF",
      supply: 1_000_000n,
      locked: 200_000n,
      vestingMs: FLOORS.minVestingMs,
      beneficiary,
      price: PRICE,
    };

    // Accepted: the token is minted, its share is locked in vesting, and the
    // rest is on sale.
    const launch = await launchpad.launch(atFloors);
    await waitForTx(provider, await signAndSubmit(launch.built), launcher.address);
    const unit = launch.policyId + Buffer.from("RUGPROOF").toString("hex");
    const lock = await launchpad.getLockUtxo(launch.built.txHash);
    expect(lock, "the launch should lock the share in vesting").toBeDefined();
    expect(lock!.output.amount.find((a) => a.unit === unit)?.quantity).toBe("200000");
    const lockDatum = decodeVestingDatum(lock!.output.plutusData!);
    // The launch fee reached the treasury, tagged with the policy id.
    const launchFee = await outputsAt(provider, launch.built.txHash, treasury);
    expect(launchFee.map((u) => u.output.plutusData)).toEqual([`581c${launch.policyId}`]);

    // The sale holds the other 80%, for the lock's beneficiary, with the
    // proceeds vesting on the lock's schedule and the Settings' fee.
    const opened = await launchpad.getSaleUtxo(launch.built.txHash);
    expect(opened, "the launch should open a sale").toBeDefined();
    const saleAddr = opened!.utxo.output.address;
    expect(saleAddr).toBe(saleAddress(0));
    expect(units([opened!.utxo], unit)).toBe(800_000n);
    const terms: SaleDatum = {
      policyId: launch.policyId,
      assetName: Buffer.from("RUGPROOF").toString("hex"),
      price: PRICE,
      beneficiary,
      proceedsStart: lockDatum.startTime,
      proceedsEnd: lockDatum.endTime,
      feeBps: SALE_FEE_BPS,
      treasury,
    };
    expect(opened!.datum).toEqual(terms);
    // The team holds no free token.
    expect(units(await provider.fetchAddressUTxOs(launcher.address), unit)).toBe(0n);
    // The finder finds the sale the mint opened.
    expect((await buyerPad.findSale(launch.policyId))?.utxo.input).toEqual(opened!.utxo.input);

    // Accepted: a purchase of 20,000 units, 200 ADA, fee 2 ADA.
    const buy1 = await buyerPad.buy(launch.policyId, 20_000n);
    expect(buy1.quote).toEqual({ cost: 200_000_000n, proceeds: 200_000_000n, fee: 2_000_000n });
    await waitForTx(provider, await signAndSubmit(buy1.built), buyer.address);
    const buy1Tx = buy1.built.txHash;
    // The buyer received the units.
    expect(units(await provider.fetchAddressUTxOs(buyer.address), unit)).toBe(20_000n);
    // The price is locked for the team, exactly, on the sale's schedule.
    const proceeds1 = await launchpad.getLockUtxo(buy1Tx);
    expect(valueOf(proceeds1!)).toEqual({ lovelace: 200_000_000n });
    expect(decodeVestingDatum(proceeds1!.output.plutusData!)).toEqual(
      proceedsLockDatum(terms, 200_000_000n),
    );
    // The fee reached the treasury, tagged with the policy id.
    const fee1 = await outputsAt(provider, buy1Tx, treasury);
    expect(fee1.map((u) => [valueOf(u), u.output.plutusData])).toEqual([
      [{ lovelace: 2_000_000n }, `581c${launch.policyId}`],
    ]);
    // The sale continues with 20,000 fewer units, the same datum and its ada.
    const afterBuy1 = await launchpad.getSaleUtxo(buy1Tx);
    expect(afterBuy1?.utxo.output.address).toBe(saleAddr);
    expect(units([afterBuy1!.utxo], unit)).toBe(780_000n);
    expect(afterBuy1!.utxo.output.plutusData).toBe(opened!.utxo.output.plutusData);
    expect(units([afterBuy1!.utxo], "lovelace")).toBe(units([opened!.utxo], "lovelace"));
    // The finder follows the sale through the purchase.
    expect((await buyerPad.findSale(launch.policyId))?.utxo.input).toEqual(
      afterBuy1!.utxo.input,
    );

    // Rejected by the node: the same purchase from the continuation, built
    // without local evaluation and submitted with one rule broken. The sale
    // UTxO stays where it is.
    const good = buyParts({
      saleUtxo: afterBuy1!.utxo,
      sale: afterBuy1!.datum,
      amount: 20_000n,
      coinsPerUtxoSize,
    });
    const budgeted = withBudget(good.parts, afterBuy1!.utxo, buyRedeemer(20_000n));
    const { cost } = good.quote;
    const continuationValue = [
      { unit: "lovelace", quantity: units([afterBuy1!.utxo], "lovelace").toString() },
      { unit, quantity: "760000" },
    ];
    const badBuys: [string, PartEntry[]][] = [
      [
        "underpaid proceeds",
        replacePart(
          budgeted,
          "proceeds",
          output({
            address: proceeds1!.output.address,
            value: [{ unit: "lovelace", quantity: (cost - 1n).toString() }],
            datum: {
              type: "inline",
              data: vestingDatumToData(proceedsLockDatum(terms, cost - 1n)),
            },
          }),
        ),
      ],
      ["missing fee", replacePart(budgeted, "fee")],
      [
        "changed datum",
        replacePart(
          budgeted,
          "continuation",
          output({
            address: saleAddr,
            value: continuationValue,
            datum: { type: "inline", data: saleDatumToData({ ...terms, price: 1n }) },
          }),
        ),
      ],
    ];
    for (const [name, parts] of badBuys) {
      const outcome = await trySubmitUnchecked(network, provider, buyer.wallet, parts);
      console.log(`bad buy (${name}):`, scriptFailure(outcome));
      expect(scriptFailure(outcome), `the node should reject the ${name}`).toBe(
        "rejected: Plutus script failed",
      );
      expect(await isUnspent(provider, afterBuy1!.utxo), `${name}: the sale UTxO stays`).toBe(
        true,
      );
    }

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

    // Accepted while paused (a pause stops launches only), and through the
    // same unevaluated path the bad purchases took: one unit, 0.01 ADA, so the
    // proceeds and the fee are raised to their min-UTxO.
    const small = buyParts({
      saleUtxo: afterBuy1!.utxo,
      sale: afterBuy1!.datum,
      amount: 1n,
      coinsPerUtxoSize,
    });
    expect(small.quote.proceeds).toBeGreaterThan(PRICE);
    expect(small.quote.fee).toBeGreaterThan(100n);
    const buy2Tx = await submitUnchecked(
      network,
      provider,
      buyer.wallet,
      withBudget(small.parts, afterBuy1!.utxo, buyRedeemer(1n)),
    );
    await waitForTx(provider, buy2Tx, buyer.address);
    const proceeds2 = await launchpad.getLockUtxo(buy2Tx);
    expect(valueOf(proceeds2!)).toEqual({ lovelace: small.quote.proceeds });
    expect(decodeVestingDatum(proceeds2!.output.plutusData!).vesting).toEqual([
      { policyId: "", assetName: "", total: small.quote.proceeds },
    ]);
    const fee2 = await outputsAt(provider, buy2Tx, treasury);
    expect(fee2.map((u) => [valueOf(u), u.output.plutusData])).toEqual([
      [{ lovelace: small.quote.fee }, `581c${launch.policyId}`],
    ]);
    const afterBuy2 = await launchpad.getSaleUtxo(buy2Tx);
    expect(units([afterBuy2!.utxo], unit)).toBe(779_999n);
    expect(units(await provider.fetchAddressUTxOs(buyer.address), unit)).toBe(20_001n);

    // The beneficiary claims what has vested a minute into the schedule; the
    // rest stays locked under the same datum.
    await waitUntil(provider, lockDatum.startTime + 60_000);
    const claim = await launchpad.claim(lock!);
    await waitForTx(provider, await signAndSubmit(claim), launcher.address);
    const remainder = await launchpad.getLockUtxo(claim.txHash);
    const left = BigInt(remainder?.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
    expect(left).toBeGreaterThan(0n);
    expect(left).toBeLessThan(200_000n);
    expect(decodeVestingDatum(remainder!.output.plutusData!)).toEqual(lockDatum);

    // The beneficiary claims the vested part of the first purchase's proceeds;
    // the rest stays locked under the same datum at the same address.
    const proceedsLocks = await launchpad.getProceedsLocks({ address: saleAddr, datum: terms });
    expect(proceedsLocks.map((u) => u.input.txHash).sort()).toEqual([buy1Tx, buy2Tx].sort());
    const claimProceeds = await launchpad.claim(proceeds1!);
    await waitForTx(provider, await signAndSubmit(claimProceeds), launcher.address);
    const proceedsLeft = await launchpad.getLockUtxo(claimProceeds.txHash);
    expect(proceedsLeft?.output.address).toBe(proceeds1!.output.address);
    const adaLeft = units([proceedsLeft!], "lovelace");
    expect(adaLeft).toBeGreaterThan(0n);
    expect(adaLeft).toBeLessThan(200_000_000n);
    expect(proceedsLeft!.output.plutusData).toBe(proceeds1!.output.plutusData);

    // Close: refused by the builder and rejected by the node before the
    // proceeds have fully vested; accepted after.
    const live = await launchpad.findSale(launch.policyId);
    expect(live?.utxo.input).toEqual(afterBuy2!.utxo.input);
    await expect(launchpad.close(live!.utxo)).rejects.toThrow(/only be closed after/);
    const earlyClose = withBudget(
      closeParts({ saleUtxo: live!.utxo, sale: live!.datum, validFrom: await chainTime(provider) }),
      live!.utxo,
      closeRedeemer(),
    );
    const early = await trySubmitUnchecked(network, provider, launcher.wallet, earlyClose);
    console.log("early close:", scriptFailure(early));
    expect(scriptFailure(early), "the node should reject an early close").toBe(
      "rejected: Plutus script failed",
    );
    expect(await isUnspent(provider, live!.utxo)).toBe(true);

    await waitUntil(provider, terms.proceedsEnd + 1_000);
    const closed = await launchpad.close(live!.utxo);
    await waitForTx(provider, await signAndSubmit(closed.built), launcher.address);
    expect(await isUnspent(provider, live!.utxo)).toBe(false);
    // The unsold units went back to the beneficiary.
    expect(units(await outputsAt(provider, closed.built.txHash, launcher.address), unit)).toBe(
      779_999n,
    );
    expect(await launchpad.findSale(launch.policyId)).toBeUndefined();

    // The verifier recognises the token from the chain alone, with its lock,
    // the claim, and the rest of the supply in the sale.
    const report = await verifyLaunch(chain, deployment, launch.policyId);
    expect(report).toMatchObject({
      launched: true,
      assetName: Buffer.from("RUGPROOF").toString("hex"),
      supply: 1_000_000n,
      mintTxHash: launch.built.txHash,
      lock: {
        locked: 200_000n,
        shareBps: 2_000,
        startTime: lockDatum.startTime,
        endTime: lockDatum.endTime,
        beneficiary,
        withdrawn: 200_000n - left,
      },
      distribution: [{ address: saleAddr, quantity: 800_000n }],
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
  }, 900_000);
});

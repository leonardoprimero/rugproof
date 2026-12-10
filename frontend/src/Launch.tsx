import { type FormEvent, useEffect, useState } from "react";
import type { BlockfrostProvider } from "@meshsdk/core";
import {
  BPS_DENOMINATOR,
  decodeSettings,
  findSettingsUtxo,
  type LaunchParams,
  Launchpad as LaunchpadTx,
} from "rugproof-off-chain";

import { errorMessage, Floors, WalletPicker } from "./common";
import type { Launchpad } from "./config";
import { ada, amount, duration, percent } from "./format";
import type { Wallet } from "./wallet";

const DAY_MS = 86_400_000;

type Fields = { name: string; supply: string; sharePercent: string; days: string };

type Plan = { tokenName: string; supply: bigint; locked: bigint; vestingMs: number };

/** Check the form against the launchpad's floors; a plan, or what to fix. */
function plan(fields: Fields, launchpad: Launchpad): Plan | string {
  const { minLockedBps, minVestingMs } = launchpad.deployment.floors;
  const nameBytes = new TextEncoder().encode(fields.name).length;
  if (nameBytes === 0 || nameBytes > 32) return "The token name must be 1 to 32 bytes long.";
  if (!/^[1-9]\d*$/.test(fields.supply)) return "The supply must be a whole number above 0.";
  if (!/^\d+(\.\d{1,2})?$/.test(fields.sharePercent)) {
    return "The locked share must be a percentage with at most two decimals.";
  }
  const shareBps = Math.round(Number(fields.sharePercent) * 100);
  if (shareBps < minLockedBps || shareBps > Number(BPS_DENOMINATOR)) {
    return `The locked share must be between ${percent(minLockedBps)} and 100%.`;
  }
  const days = Number(fields.days);
  const vestingMs = Math.ceil(days * DAY_MS);
  if (!Number.isFinite(days) || vestingMs < minVestingMs || !Number.isSafeInteger(vestingMs)) {
    return `The vesting must last at least ${duration(minVestingMs)}.`;
  }
  const supply = BigInt(fields.supply);
  // Round the lock up, so it never falls below the share asked for.
  const locked = (supply * BigInt(shareBps) + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
  return { tokenName: fields.name, supply, locked, vestingMs };
}

type Result =
  | { status: "idle" }
  | { status: "working"; step: string }
  | { status: "launched"; policyId: string; txHash: string }
  | { status: "error"; message: string };

export function Launch(props: {
  provider: BlockfrostProvider;
  launchpad: Launchpad;
  wallet: Wallet | null;
  onWallet: (wallet: Wallet) => void;
  onVerify: (policyId: string) => void;
}) {
  const { provider, launchpad, wallet } = props;
  const [settings, setSettings] = useState<LaunchParams | string | null>(null);
  const [fields, setFields] = useState<Fields>({
    name: "",
    supply: "",
    sharePercent: String(launchpad.deployment.floors.minLockedBps / 100),
    days: String(Math.ceil(launchpad.deployment.floors.minVestingMs / DAY_MS)),
  });
  const [result, setResult] = useState<Result>({ status: "idle" });

  // The fee and the pause flag live in the launchpad's Settings UTxO.
  useEffect(() => {
    findSettingsUtxo(provider, launchpad.settings)
      .then((utxo) => {
        if (utxo?.output.plutusData === undefined) {
          setSettings("The launchpad's settings were not found on the chain.");
        } else {
          setSettings(decodeSettings(utxo.output.plutusData, launchpad.networkId).state.current);
        }
      })
      .catch((err) => setSettings(`Could not read the launchpad's settings: ${errorMessage(err)}`));
  }, [provider, launchpad]);

  const checked = plan(fields, launchpad);
  const set = (key: keyof Fields) => (e: { target: { value: string } }) =>
    setFields({ ...fields, [key]: e.target.value });

  async function launch(event: FormEvent) {
    event.preventDefault();
    if (wallet === null || typeof checked === "string") return;
    try {
      setResult({ status: "working", step: "Building the transaction…" });
      const launchpadTx = new LaunchpadTx({
        provider,
        network: launchpad.network,
        wallet: wallet.api,
        settings: launchpad.settings,
        floors: launchpad.deployment.floors,
      });
      const { built, policyId } = await launchpadTx.launch({
        ...checked,
        beneficiary: { kind: "key", hash: wallet.keyHash },
      });
      setResult({ status: "working", step: "Waiting for your wallet to sign…" });
      await built.sign();
      setResult({ status: "working", step: "Submitting…" });
      await built.submit();
      setResult({ status: "launched", policyId, txHash: built.txHash });
    } catch (err) {
      setResult({ status: "error", message: errorMessage(err) });
    }
  }

  return (
    <section aria-labelledby="launch-title">
      <h2 id="launch-title">Launch a token</h2>
      <Floors launchpad={launchpad} />
      {/* Hold the fee line's place while the settings load, so the buttons below don't move. */}
      {settings === null && <p>Launch fee: reading the launchpad's settings…</p>}
      {typeof settings === "string" && <p className="verdict bad">{settings}</p>}
      {settings !== null && typeof settings !== "string" && (
        <p>
          Launch fee: {ada(settings.launchFee)}, paid to the launchpad in the launch transaction.
          {settings.paused && (
            <strong> Launching is paused by the launchpad right now; a launch would fail.</strong>
          )}
        </p>
      )}
      <WalletPicker launchpad={launchpad} wallet={wallet} onWallet={props.onWallet} />

      <form onSubmit={launch} className="form">
        <label htmlFor="name">Token name</label>
        <input id="name" value={fields.name} onChange={set("name")} required />
        <label htmlFor="supply">Total supply</label>
        <input id="supply" value={fields.supply} onChange={set("supply")} inputMode="numeric" required />
        <label htmlFor="share">Share locked for the team (%)</label>
        <input id="share" value={fields.sharePercent} onChange={set("sharePercent")} inputMode="decimal" required />
        <label htmlFor="days">Vesting duration (days)</label>
        <input id="days" value={fields.days} onChange={set("days")} inputMode="decimal" required />

        {typeof checked === "string" ? (
          fields.supply !== "" && <p className="verdict bad">{checked}</p>
        ) : (
          <p>
            {amount(checked.locked)} of {amount(checked.supply)} {checked.tokenName} will be locked
            and released gradually over {duration(checked.vestingMs)}, starting about three minutes
            after you launch. This wallet receives the released tokens and the rest of the supply.
          </p>
        )}
        <button
          type="submit"
          disabled={wallet === null || typeof checked === "string" || result.status === "working"}
        >
          Launch token
        </button>
      </form>

      <div aria-live="polite">
        {result.status === "working" && <p>{result.step}</p>}
        {result.status === "error" && <p className="verdict bad">Not launched: {result.message}</p>}
        {result.status === "launched" && (
          <div className="verdict good">
            <p>
              Submitted. It takes a minute or two to reach the chain.
              <br />
              Policy id: <code>{result.policyId}</code>
              <br />
              Transaction: <code>{result.txHash}</code>
            </p>
            <button type="button" onClick={() => props.onVerify(result.policyId)}>
              Verify this token
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

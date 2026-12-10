import { type FormEvent, useState } from "react";
import type { BlockfrostProvider } from "@meshsdk/core";
import { type LaunchReport, Launchpad as LaunchpadTx, verifyLaunch } from "rugproof-off-chain";

import { errorMessage, WalletPicker } from "./common";
import type { Launchpad } from "./config";
import { amount, date, tokenName } from "./format";
import type { Wallet } from "./wallet";

type Lookup =
  | { status: "idle" }
  | { status: "finding" }
  | { status: "found"; report: Extract<LaunchReport, { launched: true }> }
  | { status: "none"; message: string };

type Claimed =
  | { status: "idle" }
  | { status: "working"; step: string }
  | { status: "claimed"; txHash: string }
  | { status: "error"; message: string };

export function Claim(props: {
  provider: BlockfrostProvider;
  launchpad: Launchpad;
  wallet: Wallet | null;
  onWallet: (wallet: Wallet) => void;
  policyId: string;
  onPolicyId: (policyId: string) => void;
}) {
  const { provider, launchpad, wallet } = props;
  const [lookup, setLookup] = useState<Lookup>({ status: "idle" });
  const [claimed, setClaimed] = useState<Claimed>({ status: "idle" });

  async function find(event: FormEvent) {
    event.preventDefault();
    setLookup({ status: "finding" });
    setClaimed({ status: "idle" });
    try {
      const report = await verifyLaunch(
        provider,
        launchpad.deployment,
        props.policyId.trim().toLowerCase(),
      );
      setLookup(
        report.launched
          ? { status: "found", report }
          : { status: "none", message: "This policy id is not a token launched through rugproof." },
      );
    } catch (err) {
      setLookup({ status: "none", message: `Could not look it up: ${errorMessage(err)}` });
    }
  }

  async function claim() {
    if (wallet === null || lookup.status !== "found") return;
    const utxo = lookup.report.lock.utxos[0];
    if (utxo === undefined) return;
    try {
      setClaimed({ status: "working", step: "Building the transaction…" });
      const launchpadTx = new LaunchpadTx({
        provider,
        network: launchpad.network,
        wallet: wallet.api,
        settings: launchpad.settings,
        floors: launchpad.deployment.floors,
      });
      const built = await launchpadTx.claim(utxo);
      setClaimed({ status: "working", step: "Waiting for your wallet to sign…" });
      await built.sign();
      setClaimed({ status: "working", step: "Submitting…" });
      await built.submit();
      setClaimed({ status: "claimed", txHash: built.txHash });
    } catch (err) {
      setClaimed({ status: "error", message: errorMessage(err) });
    }
  }

  return (
    <section aria-labelledby="claim-title">
      <h2 id="claim-title">Claim your vested tokens</h2>
      <p>For the wallet that receives a launch's locked share.</p>
      <WalletPicker launchpad={launchpad} wallet={wallet} onWallet={props.onWallet} />
      <form onSubmit={find} className="row">
        <label htmlFor="claim-policy-id">Policy id</label>
        <input
          id="claim-policy-id"
          value={props.policyId}
          onChange={(e) => props.onPolicyId(e.target.value)}
          placeholder="56 characters, 0-9 and a-f"
          spellCheck={false}
          autoComplete="off"
          required
        />
        <button type="submit" disabled={lookup.status === "finding"}>
          {lookup.status === "finding" ? "Looking…" : "Find the lock"}
        </button>
      </form>

      <div aria-live="polite">
        {lookup.status === "none" && <p className="verdict bad">{lookup.message}</p>}
        {lookup.status === "found" && (
          <LockStatus report={lookup.report} wallet={wallet} claimed={claimed} onClaim={claim} />
        )}
      </div>
    </section>
  );
}

function LockStatus(props: {
  report: Extract<LaunchReport, { launched: true }>;
  wallet: Wallet | null;
  claimed: Claimed;
  onClaim: () => void;
}) {
  const { lock } = props.report;
  const name = tokenName(props.report.assetName);
  const claimable = lock.vested - lock.withdrawn;
  const mine = lock.beneficiary.kind === "key" && lock.beneficiary.hash === props.wallet?.keyHash;
  return (
    <>
      <dl className="facts">
        <dt>Locked at launch</dt>
        <dd>
          {amount(lock.locked)} {name}, released from {date(lock.startTime)} to {date(lock.endTime)}
        </dd>
        <dt>Released so far</dt>
        <dd>{amount(lock.vested)}</dd>
        <dt>Already claimed</dt>
        <dd>{amount(lock.withdrawn)}</dd>
        <dt>Ready to claim now</dt>
        <dd>{amount(claimable)}</dd>
      </dl>
      {props.wallet === null ? (
        <p>Connect the wallet that receives this lock to claim.</p>
      ) : !mine ? (
        <p className="verdict warn">
          This wallet does not receive this lock, so it cannot claim it. Only the key{" "}
          <code>{lock.beneficiary.hash}</code> can.
        </p>
      ) : lock.utxos.length === 0 ? (
        <p>Nothing is left in this lock.</p>
      ) : (
        <button
          type="button"
          onClick={props.onClaim}
          disabled={claimable <= 0n || props.claimed.status === "working"}
        >
          Claim the released {name}
        </button>
      )}
      {props.claimed.status === "working" && <p>{props.claimed.step}</p>}
      {props.claimed.status === "error" && (
        <p className="verdict bad">Not claimed: {props.claimed.message}</p>
      )}
      {props.claimed.status === "claimed" && (
        <p className="verdict good">
          Submitted. The tokens reach your wallet in a minute or two. Transaction:{" "}
          <code>{props.claimed.txHash}</code>
        </p>
      )}
    </>
  );
}

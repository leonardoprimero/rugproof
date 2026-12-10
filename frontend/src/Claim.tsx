import { type FormEvent, useState } from "react";
import type { UTxO } from "@meshsdk/core";
import {
  isProceedsLockDatum,
  type LaunchpadProvider,
  type LaunchReport,
  Launchpad as LaunchpadTx,
  proceedsAddress,
  type SaleDatum,
  type SaleReport,
  tryVestingDatum,
  verifyLaunch,
} from "rugproof-off-chain";

import { errorMessage, WalletPicker } from "./common";
import type { Launchpad } from "./config";
import { ada, amount, date, short, tokenName } from "./format";
import type { Wallet } from "./wallet";

type Report = Extract<LaunchReport, { launched: true }>;

/** One ADA proceeds lock of the sale, as it stands at the report's time. */
type ProceedsLock = {
  utxo: UTxO;
  total: bigint;
  held: bigint;
  startTime: number;
  endTime: number;
  /** What has vested and is still in the lock: what a claim takes now. */
  claimable: bigint;
};

type Lookup =
  | { status: "idle" }
  | { status: "finding" }
  | { status: "found"; report: Report; proceeds: ProceedsLock[] }
  | { status: "none"; message: string };

type Action =
  | { status: "idle" }
  | { status: "working"; step: string }
  | { status: "done"; what: string; txHash: string }
  | { status: "error"; message: string };

/** What the library's linear vesting has released of `total` at `now`. */
function vestedAt(total: bigint, start: number, end: number, now: number): bigint {
  if (now <= start) return 0n;
  if (now >= end) return total;
  return (total * BigInt(now - start)) / BigInt(end - start);
}

/** The sale's terms, as the report gives them. */
function saleDatumOf(report: Report, sale: SaleReport): SaleDatum {
  return {
    policyId: report.policyId,
    assetName: report.assetName,
    price: sale.price,
    forSale: sale.forSale,
    maxBuyBps: sale.maxBuyBps,
    saleRampMs: sale.saleRampMs,
    saleStart: sale.saleStart,
    beneficiary: sale.beneficiary,
    proceedsDuration: sale.proceedsDuration,
    closeAfter: sale.closeAfter,
    feeBps: sale.feeBps,
    treasury: sale.treasury,
  };
}

export function Claim(props: {
  provider: LaunchpadProvider;
  launchpad: Launchpad;
  wallet: Wallet | null;
  onWallet: (wallet: Wallet) => void;
  policyId: string;
  onPolicyId: (policyId: string) => void;
}) {
  const { provider, launchpad, wallet } = props;
  const [lookup, setLookup] = useState<Lookup>({ status: "idle" });
  const [action, setAction] = useState<Action>({ status: "idle" });

  async function find(event: FormEvent) {
    event.preventDefault();
    setLookup({ status: "finding" });
    setAction({ status: "idle" });
    try {
      const report = await verifyLaunch(
        provider,
        launchpad.deployment,
        props.policyId.trim().toLowerCase(),
      );
      if (!report.launched) {
        setLookup({ status: "none", message: "This policy id is not a token launched through rugproof." });
        return;
      }
      // Then, one request later, the sale's ADA proceeds locks.
      const proceeds: ProceedsLock[] = [];
      if (report.sale !== null) {
        const terms = saleDatumOf(report, report.sale);
        const utxos = await provider.fetchAddressUTxOs(proceedsAddress(report.sale.address));
        for (const utxo of utxos) {
          const datum = tryVestingDatum(utxo);
          if (datum === undefined || !isProceedsLockDatum(datum, terms)) continue;
          const total = datum.vesting[0]!.total;
          const held = BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
          const stillLocked = total - vestedAt(total, datum.startTime, datum.endTime, report.now);
          proceeds.push({
            utxo,
            total,
            held,
            startTime: datum.startTime,
            endTime: datum.endTime,
            claimable: held > stillLocked ? held - stillLocked : 0n,
          });
        }
      }
      setLookup({ status: "found", report, proceeds });
    } catch (err) {
      setLookup({ status: "none", message: `Could not look it up: ${errorMessage(err)}` });
    }
  }

  function launchpadTx(w: Wallet) {
    return new LaunchpadTx({
      provider,
      network: launchpad.network,
      wallet: w.api,
      settings: launchpad.settings,
      floors: launchpad.deployment.floors,
      saleHash: launchpad.deployment.saleHash,
      chain: provider,
    });
  }

  /** Build with `build`, have the wallet sign, submit, and report it as `what`. */
  async function run(what: string, build: (tx: LaunchpadTx) => Promise<{ sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }>) {
    if (wallet === null) return;
    try {
      setAction({ status: "working", step: "Building the transaction…" });
      const built = await build(launchpadTx(wallet));
      setAction({ status: "working", step: "Waiting for your wallet to sign…" });
      await built.sign();
      setAction({ status: "working", step: "Submitting…" });
      await built.submit();
      setAction({ status: "done", what, txHash: built.txHash });
    } catch (err) {
      setAction({ status: "error", message: errorMessage(err) });
    }
  }

  return (
    <section aria-labelledby="claim-title">
      <h2 id="claim-title">Claim what has vested</h2>
      <p>
        For the wallet that receives a launch's locked share: claim the tokens released so far, the
        ADA buyers paid as it is released, and close the sale once it may be closed.
      </p>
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
          {lookup.status === "finding" ? "Looking…" : "Find the locks"}
        </button>
      </form>

      <div aria-live="polite">
        {lookup.status === "finding" && <p>Reading the chain, one request at a time…</p>}
        {lookup.status === "none" && <p className="verdict bad">{lookup.message}</p>}
        {lookup.status === "found" && (
          <>
            <LockStatus
              report={lookup.report}
              wallet={wallet}
              busy={action.status === "working"}
              onClaim={(utxo) => run("the released tokens", (tx) => tx.claim(utxo))}
            />
            {lookup.report.sale !== null && (
              <SaleClaims
                report={lookup.report}
                sale={lookup.report.sale}
                proceeds={lookup.proceeds}
                wallet={wallet}
                busy={action.status === "working"}
                onClaim={(utxo) => run("the released ADA", (tx) => tx.claim(utxo))}
                onClose={(utxo) => run("the sale's close", async (tx) => (await tx.close(utxo)).built)}
              />
            )}
          </>
        )}
        {action.status === "working" && <p>{action.step}</p>}
        {action.status === "error" && <p className="verdict bad">Not done: {action.message}</p>}
        {action.status === "done" && (
          <p className="verdict good">
            Submitted {action.what}. It reaches your wallet in a minute or two. Transaction:{" "}
            <code>{action.txHash}</code>
          </p>
        )}
      </div>
    </section>
  );
}

/** Is the connected wallet the key `beneficiary`? */
const isMine = (beneficiary: { kind: string; hash: string }, wallet: Wallet | null) =>
  beneficiary.kind === "key" && beneficiary.hash === wallet?.keyHash;

function NotYours({ hash }: { hash: string }) {
  return (
    <p className="verdict warn">
      This wallet is not the team's, so it cannot claim or close. Only the key <code>{hash}</code>{" "}
      can.
    </p>
  );
}

function LockStatus(props: {
  report: Report;
  wallet: Wallet | null;
  busy: boolean;
  onClaim: (utxo: UTxO) => void;
}) {
  const { lock } = props.report;
  const name = tokenName(props.report.assetName);
  const claimable = lock.vested - lock.withdrawn;
  const utxo = lock.utxos[0];
  return (
    <>
      <h3>Locked {name}</h3>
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
      ) : !isMine(lock.beneficiary, props.wallet) ? (
        <NotYours hash={lock.beneficiary.hash} />
      ) : utxo === undefined ? (
        <p>Nothing is left in this lock.</p>
      ) : (
        <button type="button" onClick={() => props.onClaim(utxo)} disabled={claimable <= 0n || props.busy}>
          Claim the released {name}
        </button>
      )}
    </>
  );
}

function SaleClaims(props: {
  report: Report;
  sale: SaleReport;
  proceeds: ProceedsLock[];
  wallet: Wallet | null;
  busy: boolean;
  onClaim: (utxo: UTxO) => void;
  onClose: (utxo: UTxO) => void;
}) {
  const { sale, report, proceeds } = props;
  const mine = isMine(sale.beneficiary, props.wallet);
  const name = tokenName(report.assetName);
  return (
    <>
      <h3>ADA from the sale</h3>
      <p>
        Each purchase locked its ADA for the team, released gradually from the purchase. Claim what
        each lock has released.
      </p>
      {props.wallet !== null && !mine && proceeds.length > 0 && <NotYours hash={sale.beneficiary.hash} />}
      {proceeds.length === 0 ? (
        <p>No purchase has locked ADA for the team yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Purchase</th>
              <th scope="col">Locked</th>
              <th scope="col">Released</th>
              <th scope="col">Ready now</th>
              <th scope="col">
                <span className="visually-hidden">Claim</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {proceeds.map((p) => (
              <tr key={`${p.utxo.input.txHash}#${p.utxo.input.outputIndex}`}>
                <td>
                  <code title={p.utxo.input.txHash}>{short(p.utxo.input.txHash)}</code>
                </td>
                <td>{ada(p.total)}</td>
                <td>
                  {date(p.startTime)} to {date(p.endTime)}
                </td>
                <td>{ada(p.claimable)}</td>
                <td>
                  {mine && (
                    <button
                      type="button"
                      onClick={() => props.onClaim(p.utxo)}
                      disabled={p.claimable <= 0n || props.busy}
                    >
                      Claim
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>Close the sale</h3>
      {sale.utxo === null ? (
        <p>The sale is already closed.</p>
      ) : report.now <= sale.closeAfter ? (
        <p>
          The team can close the sale and take back the unsold {name} only after{" "}
          {date(sale.closeAfter)}, once its own lock has fully vested.
        </p>
      ) : props.wallet === null ? (
        <p>Connect the team's wallet to close the sale.</p>
      ) : !mine ? (
        <NotYours hash={sale.beneficiary.hash} />
      ) : (
        <button type="button" onClick={() => props.onClose(sale.utxo!)} disabled={props.busy}>
          Close the sale and take back {amount(sale.remaining ?? 0n)} unsold {name}
        </button>
      )}
    </>
  );
}

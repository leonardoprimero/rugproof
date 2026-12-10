import { type FormEvent, useRef, useState } from "react";
import type { UTxO } from "@meshsdk/core";
import {
  isProceedsLockDatum,
  type LaunchpadProvider,
  type LaunchReport,
  Launchpad as LaunchpadTx,
  proceedsAddress,
  type SaleReport,
  tryVestingDatum,
  verifyLaunch,
} from "rugproof-off-chain";

import {
  errorMessage,
  PolicyIdInput,
  type Signable,
  TxSteps,
  useChainWait,
  useTx,
  WaitNote,
  WalletPicker,
} from "./common";
import type { Launchpad } from "./config";
import { ada, amount, date, short, tokenName } from "./format";
import { saleDatumOf } from "./quote";
import { usable, type Wallet } from "./wallet";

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

/** What a claim or close spends: the UTxO the refreshed lookup must no longer show. */
type Pending = { what: string; spent: string };

/** What the library's linear vesting has released of `total` at `now`. */
function vestedAt(total: bigint, start: number, end: number, now: number): bigint {
  if (now <= start) return 0n;
  if (now >= end) return total;
  return (total * BigInt(now - start)) / BigInt(end - start);
}

const refOf = (utxo: UTxO) => `${utxo.input.txHash}#${utxo.input.outputIndex}`;

/** Every UTxO a lookup shows: the team lock's, the proceeds locks', the live sale's. */
function shownRefs(lookup: Lookup): Set<string> {
  if (lookup.status !== "found") return new Set();
  const { report, proceeds } = lookup;
  return new Set([
    ...report.lock.utxos.map(refOf),
    ...proceeds.map((p) => refOf(p.utxo)),
    ...(report.sale?.utxo ? [refOf(report.sale.utxo)] : []),
  ]);
}

export function Claim(props: {
  provider: LaunchpadProvider;
  launchpad: Launchpad;
  wallet: Wallet | null;
  onWallet: (wallet: Wallet | null) => void;
  policyId: string;
  onPolicyId: (policyId: string) => void;
}) {
  const { provider, launchpad } = props;
  const wallet = usable(props.wallet);
  const [lookup, setLookup] = useState<Lookup>({ status: "idle" });
  // The claim or close being built and, once submitted, waited for.
  const building = useRef<Pending | null>(null);
  const [submitted, setSubmitted] = useState<Pending | null>(null);
  const chainWait = useChainWait<Lookup>();
  const tx = useTx(() => {
    const done = building.current;
    if (done === null || lookup.status !== "found") return;
    setSubmitted(done);
    const policyId = lookup.report.policyId;
    // Read the locks again until the spent UTxO is gone from them.
    void chainWait.start(
      () => load(policyId),
      (l) => l.status === "found" && !shownRefs(l).has(done.spent),
      setLookup,
    );
  });

  /** The token's report, then (one request later) the sale's ADA proceeds locks. */
  async function load(policyId: string): Promise<Lookup> {
    const report = await verifyLaunch(provider, launchpad.deployment, policyId);
    if (!report.launched) {
      return { status: "none", message: "This policy id is not a token launched through rugproof." };
    }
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
    return { status: "found", report, proceeds };
  }

  async function find(event: FormEvent) {
    event.preventDefault();
    chainWait.stop();
    setSubmitted(null);
    if (!tx.busy) tx.reset();
    setLookup({ status: "finding" });
    try {
      setLookup(await load(props.policyId.trim().toLowerCase()));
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

  /** Build with `build` (spending `utxo`), show its network fee, then sign and submit on request. */
  function run(what: string, utxo: UTxO, build: (tx: LaunchpadTx) => Promise<Signable>) {
    if (wallet === null) return;
    chainWait.stop();
    setSubmitted(null);
    building.current = { what, spent: refOf(utxo) };
    void tx.prepare(what, () => build(launchpadTx(wallet)));
  }

  // While a claim waits for the chain, its button says so; every button waits.
  const waitingFor = chainWait.pending && submitted !== null ? submitted.spent : null;
  const busy = tx.busy || chainWait.pending;

  return (
    <section aria-labelledby="claim-title">
      <h2 id="claim-title">Claim what has vested</h2>
      <p>
        For the wallet that receives a launch's locked share: claim the tokens released so far, the
        ADA buyers paid as it is released, and close the sale once it may be closed.
      </p>
      <WalletPicker launchpad={launchpad} provider={provider} wallet={props.wallet} onWallet={props.onWallet} />
      <form onSubmit={find} className="row">
        <label htmlFor="claim-policy-id">Policy id</label>
        <PolicyIdInput id="claim-policy-id" value={props.policyId} onChange={props.onPolicyId} />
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
              busy={busy}
              waitingFor={waitingFor}
              onClaim={(utxo) => run("the claim of the released tokens", utxo, (t) => t.claim(utxo))}
            />
            {lookup.report.sale !== null && (
              <SaleClaims
                report={lookup.report}
                sale={lookup.report.sale}
                proceeds={lookup.proceeds}
                wallet={wallet}
                busy={busy}
                waitingFor={waitingFor}
                onClaim={(utxo) => run("the claim of the released ADA", utxo, (t) => t.claim(utxo))}
                onClose={(utxo) =>
                  run("the sale's close", utxo, async (t) => (await t.close(utxo)).built)
                }
              />
            )}
          </>
        )}
        <TxSteps tx={tx} failed="Not done" />
        {tx.state.status === "submitted" && submitted !== null && (
          <>
            <p className="verdict good" data-state="submitted">
              Submitted {tx.state.what}, with a network fee of {ada(tx.state.fee)}. It reaches your
              wallet in a minute or two. Transaction: <code>{tx.state.txHash}</code>
            </p>
            <WaitNote
              wait={chainWait.wait}
              onRefresh={() => void chainWait.refresh()}
              seen="The chain shows it: the amounts above are up to date."
            />
          </>
        )}
      </div>
    </section>
  );
}

/** The label of a claim button: what it does, or that its claim waits for the chain. */
const claimLabel = (utxo: UTxO, waitingFor: string | null, label: string) =>
  waitingFor === refOf(utxo) ? "Claim submitted, waiting for the chain…" : label;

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
  waitingFor: string | null;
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
          {claimLabel(utxo, props.waitingFor, `Claim the released ${name}`)}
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
  waitingFor: string | null;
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
                      {claimLabel(p.utxo, props.waitingFor, "Claim")}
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
          {props.waitingFor === refOf(sale.utxo)
            ? "Close submitted, waiting for the chain…"
            : `Close the sale and take back ${amount(sale.remaining ?? 0n)} unsold ${name}`}
        </button>
      )}
    </>
  );
}

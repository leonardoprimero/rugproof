import { type FormEvent, useEffect, useState } from "react";
import {
  type LaunchpadProvider,
  type LaunchReport,
  type SaleReport,
  verifyLaunch,
} from "rugproof-off-chain";

import type { Launchpad } from "./config";
import { ada, amount, date, duration, percent, share, short, tokenName } from "./format";
import { errorMessage, Floors, FloorsList, nextRelease, PolicyIdInput } from "./common";

type State =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "done"; report: LaunchReport }
  | { status: "error"; message: string };

export function Verify(props: {
  provider: LaunchpadProvider;
  launchpad: Launchpad;
  policyId: string;
  onPolicyId: (policyId: string) => void;
  /** Check the given policy id as soon as the view opens ("Verify this token" after a launch). */
  checkOnOpen?: boolean;
}) {
  const [state, setState] = useState<State>({ status: "idle" });

  useEffect(() => {
    if (props.checkOnOpen && props.policyId.trim() !== "") void run();
    // Only on opening the view: later edits of the policy id wait for "Check token".
  }, []);

  async function check(event: FormEvent) {
    event.preventDefault();
    await run();
  }

  async function run() {
    setState({ status: "checking" });
    try {
      const report = await verifyLaunch(
        props.provider,
        props.launchpad.deployment,
        props.policyId.trim().toLowerCase(),
      );
      setState({ status: "done", report });
    } catch (err) {
      setState({ status: "error", message: errorMessage(err) });
    }
  }

  return (
    <section aria-labelledby="verify-title">
      <h2 id="verify-title">Is the team locked?</h2>
      <p>
        Paste a token's policy id to see whether its team can sell its share. No wallet needed.
      </p>
      <Floors launchpad={props.launchpad} />
      <form onSubmit={check} className="row">
        <label htmlFor="policy-id">Policy id</label>
        <PolicyIdInput id="policy-id" value={props.policyId} onChange={props.onPolicyId} />
        <button type="submit" disabled={state.status === "checking"}>
          {state.status === "checking" ? "Checking…" : "Check token"}
        </button>
      </form>
      <div aria-live="polite">
        {state.status === "checking" && <p>Reading the chain, one request at a time…</p>}
        {state.status === "error" && <p className="verdict bad">Could not check: {state.message}</p>}
        {state.status === "done" && <Report report={state.report} launchpad={props.launchpad} />}
      </div>
    </section>
  );
}

function Report({ report, launchpad }: { report: LaunchReport; launchpad: Launchpad }) {
  if (!report.launched) {
    return report.reason === "not-found" ? (
      <p className="verdict bad">
        No token has been created under this policy id on {launchpad.network}. If it was launched
        in the last few minutes, wait a minute for the chain and check again.
      </p>
    ) : (
      <p className="verdict bad">
        No. This token was not launched through rugproof, so nothing on the chain guarantees
        that its team's share is locked.
      </p>
    );
  }

  const { lock, supply } = report;
  const name = tokenName(report.assetName);
  const floor = report.floors.minLockedBps;
  // The lock is checked against the floor at launch; it then vests on its
  // schedule, so what is still locked now is below the floor by design.
  const atLaunch = (
    <li>
      Locked at launch: {amount(lock.locked)} {name} ({percent(lock.shareBps)} of the supply
      {lock.shareBps >= floor
        ? `, at or above the ${percent(floor)} floor`
        : `, below the ${percent(floor)} floor`}
      ).
    </li>
  );
  const started = report.now > lock.startTime;
  const stillNow = (
    <li>
      Still locked now: {amount(lock.stillLocked)} ({share(lock.stillLocked, supply)} of the
      supply)
      {started
        ? lock.stillLocked > 0n
          ? `, the rest has vested on schedule since ${date(lock.startTime)}.`
          : `: all of it has vested on schedule, from ${date(lock.startTime)} to ${date(lock.endTime)}.`
        : `: nothing has vested yet; release starts ${date(lock.startTime)}.`}
    </li>
  );
  return (
    <>
      {lock.stillLocked > 0n ? (
        <div className="verdict good" data-state="verdict">
          <p>
            Yes. The team's share was locked when the token was created and is released only
            gradually: what is still locked can't be sold until it vests, and the last of it
            unlocks on {date(lock.endTime)}.
            {report.freeAtLaunch === 0n && " The team received no free tokens at launch."}
          </p>
          <ul>
            {atLaunch}
            {stillNow}
          </ul>
        </div>
      ) : (
        <div className="verdict warn" data-state="verdict">
          <p>
            Not any more. The team's lock fully vested on {date(lock.endTime)}, so the team can now
            sell all of its share.
          </p>
          <ul>
            {atLaunch}
            {stillNow}
          </ul>
        </div>
      )}

      <FloorsList floors={report.floors} />

      <dl className="facts">
        <dt>Token</dt>
        <dd>
          {name}, {amount(supply)} in total, all created at launch. No more can ever be created.
        </dd>
        <dt>Free tokens the team received at launch</dt>
        <dd>
          {amount(report.freeAtLaunch)}
          {report.freeAtLaunch === 0n
            ? ": every token went to the lock or the public sale."
            : ` (${share(report.freeAtLaunch, supply)} of the supply)`}
        </dd>
        <dt>Locked at launch</dt>
        <dd>
          {amount(lock.locked)} ({percent(lock.shareBps)} of the supply; the floor applies here, at
          launch)
        </dd>
        <dt>Release schedule</dt>
        <dd>
          Gradually, from {date(lock.startTime)} to {date(lock.endTime)} (
          {duration(lock.endTime - lock.startTime)})
        </dd>
        <dt>Released so far</dt>
        <dd>
          {amount(lock.vested)} ({share(lock.vested, lock.locked)} of the lock)
        </dd>
        <dt>Still locked now</dt>
        <dd>
          {amount(lock.stillLocked)} ({share(lock.stillLocked, supply)} of the supply)
        </dd>
        <dt>Taken out of the lock</dt>
        <dd>{amount(lock.withdrawn)}</dd>
        <dt>Who receives the released tokens</dt>
        <dd>
          <code title={lock.beneficiary.hash}>{short(lock.beneficiary.hash)}</code> (
          {lock.beneficiary.kind === "key" ? "a wallet key" : "a script"})
        </dd>
        <dt>Launch transaction</dt>
        <dd>
          <code title={report.mintTxHash}>{short(report.mintTxHash)}</code>
        </dd>
      </dl>

      {report.sale === null ? (
        <>
          <h3>Public sale</h3>
          <p>None: the team locked the whole supply.</p>
        </>
      ) : (
        <SaleSection sale={report.sale} name={name} now={report.now} />
      )}

      <h3>Where the rest of the supply went at launch</h3>
      {report.distribution.length === 0 ? (
        <p>Nowhere else: the whole supply was locked.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Address</th>
              <th scope="col">Amount</th>
              <th scope="col">Share</th>
            </tr>
          </thead>
          <tbody>
            {report.distribution.map((h, i) => (
              <tr key={i}>
                <td>
                  <code title={h.address}>{short(h.address)}</code>
                  {report.sale?.address === h.address && " (the public sale)"}
                </td>
                <td>{amount(h.quantity)}</td>
                <td>{share(h.quantity, supply)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="note">
        Read from the chain at {date(report.now)}. The policy id is the proof: rugproof's launch
        rule only creates a token when its team's share is locked and every other token is put on
        public sale in the same transaction, and the policy id can be recomputed from that
        transaction. Rugproof checks the lock and the sale; it does not vouch for the project.
      </p>
    </>
  );
}

/** One sentence on where the sale stands, for a token holder. */
export function saleVerdict(sale: SaleReport, name: string, now: number): string {
  const price = ada(sale.price);
  if (sale.status === "ended") {
    return (
      `The team closed the sale (allowed only after ${date(sale.closeAfter)}, once its own lock ` +
      "had fully vested) and took back the unsold tokens."
    );
  }
  if (sale.status === "sold-out") {
    return (
      `Sold out: all ${amount(sale.forSale)} ${name} were bought at ${price} each, and the ADA ` +
      `is locked for the team, released over ${duration(sale.proceedsDuration)} from each purchase.`
    );
  }
  if (now < sale.saleStart) {
    return `The public sale opens on ${date(sale.saleStart)}; until then nobody, the team included, can buy.`;
  }
  if (sale.buyableNow === 0n) {
    return (
      `On sale at ${price} each: ${amount(sale.sold ?? 0n)} of ${amount(sale.forSale)} sold. ` +
      "Everything released so far is sold" +
      (sale.nextUnitAt === null ? "." : `; more is released from ${date(sale.nextUnitAt)}.`)
    );
  }
  return (
    `On sale at ${price} each: ${amount(sale.sold ?? 0n)} of ${amount(sale.forSale)} sold, and up ` +
    `to ${amount(sale.buyableNow ?? 0n)} can be bought in one purchase right now.`
  );
}

function SaleSection({ sale, name, now }: { sale: SaleReport; name: string; now: number }) {
  return (
    <>
      <h3>Public sale</h3>
      <p className={`verdict ${sale.status === "ended" ? "warn" : "good"}`}>
        {saleVerdict(sale, name, now)}
      </p>
      <dl className="facts">
        <dt>Price</dt>
        <dd>
          {ada(sale.price)} per {name}, the same for everyone, the team included
        </dd>
        <dt>For sale at launch</dt>
        <dd>
          {amount(sale.forSale)} (selling out raises {ada(sale.price * sale.forSale)})
        </dd>
        {sale.sold !== null && (
          <>
            <dt>Sold so far</dt>
            <dd>
              {amount(sale.sold)} ({share(sale.sold, sale.forSale)}), raising{" "}
              {ada(sale.raised ?? 0n)}
            </dd>
            <dt>Still for sale</dt>
            <dd>{amount(sale.remaining ?? 0n)}</dd>
          </>
        )}
        <dt>Opens</dt>
        <dd>{date(sale.saleStart)}</dd>
        <dt>Released gradually</dt>
        <dd>
          Over {duration(sale.saleRampMs)}, all of it by {date(sale.rampEnd)}
          {sale.released !== null && `; ${amount(sale.released)} released so far`}
        </dd>
        {sale.status === "live" && (
          <>
            <dt>Buyable now</dt>
            <dd>{amount(sale.buyableNow ?? 0n)} in one purchase</dd>
            <dt>Next release</dt>
            <dd>{nextRelease(sale, Date.now(), date)}</dd>
          </>
        )}
        <dt>Most one purchase can take</dt>
        <dd>
          {amount(sale.maxPerPurchase)} ({percent(sale.maxBuyBps)} of the sale)
        </dd>
        <dt>Where the ADA goes</dt>
        <dd>
          Locked for the team, released gradually over {duration(sale.proceedsDuration)} from each
          purchase
        </dd>
        <dt>Sale fee</dt>
        <dd>{percent(sale.feeBps)} of each purchase, paid on top to the launchpad</dd>
        <dt>Team may close the sale after</dt>
        <dd>{date(sale.closeAfter)} (and takes back what is unsold)</dd>
      </dl>

      <h4>Buyers</h4>
      {sale.status === "ended" ? (
        <p>The sale is closed; its purchases are not listed here.</p>
      ) : sale.purchases.length === 0 ? (
        <p>Nobody has bought yet.</p>
      ) : (
        <>
          <p>
            {sale.purchases.length} purchase{sale.purchases.length === 1 ? "" : "s"} by{" "}
            {sale.buyers.length} address{sale.buyers.length === 1 ? "" : "es"}. Anyone can buy,
            the team too, at the same price and pace; a few addresses holding most of the sale is a
            warning sign.
          </p>
          <table>
            <thead>
              <tr>
                <th scope="col">Buyer address</th>
                <th scope="col">Bought</th>
                <th scope="col">Share of the sale</th>
              </tr>
            </thead>
            <tbody>
              {sale.buyers.map((b) => (
                <tr key={b.address}>
                  <td>
                    <code title={b.address}>{short(b.address)}</code>
                  </td>
                  <td>{amount(b.quantity)}</td>
                  <td>{share(b.quantity, sale.forSale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

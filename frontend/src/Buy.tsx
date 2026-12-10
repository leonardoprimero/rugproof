import { type FormEvent, type ReactNode, useRef, useState } from "react";
import type { UTxO } from "@meshsdk/core";
import {
  type LaunchpadProvider,
  type LaunchReport,
  Launchpad as LaunchpadTx,
  type PurchaseQuote,
  type SaleReport,
  verifyLaunch,
} from "rugproof-off-chain";

import {
  errorMessage,
  nextRelease,
  PolicyIdInput,
  TxSteps,
  useChainWait,
  useTx,
  WaitNote,
  WalletPicker,
} from "./common";
import type { Launchpad } from "./config";
import { ada, amount, date, duration, parseUnits, percent, tokenName } from "./format";
import { quote, type QuoteInput, quoteInput, smallestPlainFee, smallestPlainLock } from "./quote";
import { usable, type Wallet } from "./wallet";

type Lookup =
  | { status: "idle" }
  | { status: "finding" }
  | {
      status: "found";
      report: Extract<LaunchReport, { launched: true }>;
      sale: SaleReport;
      /** What the quote needs from the chain, or why it could not be read. */
      quote: QuoteInput | string;
    }
  | { status: "none"; message: string };

/** A UTxO's reference, to tell whether the sale has moved on. */
const refOf = (utxo: UTxO | null) =>
  utxo === null ? null : `${utxo.input.txHash}#${utxo.input.outputIndex}`;

export function Buy(props: {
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
  const [units, setUnits] = useState("");
  // The purchase being built: what it buys, the sale UTxO it spends, what it pays.
  const pending = useRef<{ amount: bigint; spent: string | null; quote: PurchaseQuote } | null>(null);
  const [bought, setBought] = useState<{ amount: bigint; quote: PurchaseQuote } | null>(null);
  const chainWait = useChainWait<Lookup>();
  const tx = useTx(() => {
    const purchase = pending.current;
    if (purchase === null || lookup.status !== "found") return;
    setBought({ amount: purchase.amount, quote: purchase.quote });
    const policyId = lookup.report.policyId;
    // Read the sale again until it shows the purchase: its UTxO has moved on.
    void chainWait.start(
      () => load(policyId),
      (l) => l.status === "found" && refOf(l.sale.utxo) !== purchase.spent,
      setLookup,
    );
  });

  /** The token's report and sale, then (one request later) the protocol parameters for the quote. */
  async function load(policyId: string): Promise<Lookup> {
    // The verifier checks the token is a launch of this launchpad and
    // follows its sale from the launch, so a copy is never offered.
    const report = await verifyLaunch(provider, launchpad.deployment, policyId);
    if (!report.launched) {
      return {
        status: "none",
        message:
          report.reason === "not-found"
            ? `No token has been created under this policy id on ${launchpad.network}.`
            : "This token was not launched through rugproof: there is no rugproof sale to buy from.",
      };
    }
    if (report.sale === null) {
      return { status: "none", message: "This token has no public sale: its team locked the whole supply." };
    }
    let input: QuoteInput | string;
    try {
      const params = await provider.fetchProtocolParameters(Number.NaN); // NaN: the latest epoch
      input = quoteInput(report, report.sale, params.coinsPerUtxoSize);
    } catch (err) {
      input = `Could not read the network's parameters for an exact quote (${errorMessage(err)}); the exact amounts are shown before you sign.`;
    }
    return { status: "found", report, sale: report.sale, quote: input };
  }

  async function find(event?: FormEvent) {
    event?.preventDefault();
    chainWait.stop();
    if (!tx.busy) tx.reset();
    setBought(null);
    setLookup({ status: "finding" });
    try {
      setLookup(await load(props.policyId.trim().toLowerCase()));
    } catch (err) {
      setLookup({ status: "none", message: `Could not look it up: ${errorMessage(err)}` });
    }
  }

  async function refresh() {
    if (lookup.status !== "found") return;
    try {
      setLookup(await load(lookup.report.policyId));
    } catch (err) {
      setLookup({ status: "none", message: `Could not look it up: ${errorMessage(err)}` });
    }
  }

  async function buy(amountToBuy: bigint) {
    if (wallet === null || lookup.status !== "found") return;
    setBought(null);
    chainWait.stop();
    const name = tokenName(lookup.report.assetName);
    await tx.prepare(`the purchase of ${amount(amountToBuy)} ${name}`, async () => {
      const launchpadTx = new LaunchpadTx({
        provider,
        network: launchpad.network,
        wallet: wallet.api,
        settings: launchpad.settings,
        floors: launchpad.deployment.floors,
        saleHash: launchpad.deployment.saleHash,
        chain: provider,
      });
      // Finds the live sale again (it may have moved on since the lookup)
      // and refuses what the ramp has not released at the chain's time.
      const { built, quote: paid, sale } = await launchpadTx.buy(lookup.report.policyId, amountToBuy);
      pending.current = { amount: amountToBuy, spent: refOf(sale.utxo), quote: paid };
      return built;
    });
  }

  return (
    <section aria-labelledby="buy-title">
      <h2 id="buy-title">Buy from a public sale</h2>
      <p>
        Every token launched through rugproof puts what the team does not lock on public sale, at
        one price for everyone. The ADA you pay is locked for the team and released to it slowly.
      </p>
      <form onSubmit={find} className="row">
        <label htmlFor="buy-policy-id">Policy id</label>
        <PolicyIdInput id="buy-policy-id" value={props.policyId} onChange={props.onPolicyId} />
        <button type="submit" disabled={lookup.status === "finding"}>
          {lookup.status === "finding" ? "Looking…" : "Find the sale"}
        </button>
      </form>

      <div aria-live="polite">
        {lookup.status === "finding" && <p>Reading the chain, one request at a time…</p>}
        {lookup.status === "none" && <p className="verdict bad">{lookup.message}</p>}
        {lookup.status === "found" && (
          <SaleOffer
            report={lookup.report}
            sale={lookup.sale}
            quoteInput={lookup.quote}
            units={units}
            onUnits={setUnits}
            wallet={wallet}
            walletPicker={
              <WalletPicker
                launchpad={launchpad}
                provider={provider}
                wallet={props.wallet}
                onWallet={props.onWallet}
              />
            }
            tx={tx}
            builtQuote={pending.current?.quote ?? null}
            waiting={chainWait.pending}
            onBuy={buy}
            onRefresh={() => void refresh()}
          />
        )}
        {bought !== null && lookup.status === "found" && (
          <>
            <p className="verdict good" data-state="bought">
              Submitted: {amount(bought.amount)} {tokenName(lookup.report.assetName)}, paying{" "}
              {ada(bought.quote.proceeds)} locked for the team and {ada(bought.quote.fee)} to the
              launchpad
              {tx.state.status === "submitted" && `, plus a network fee of ${ada(tx.state.fee)}`}.
              They reach your wallet in a minute or two. Transaction:{" "}
              <code>{tx.state.status === "submitted" ? tx.state.txHash : ""}</code>
            </p>
            <WaitNote
              wait={chainWait.wait}
              onRefresh={() => void chainWait.refresh()}
              seen="The chain shows your purchase: the sale's numbers above are up to date."
            />
          </>
        )}
      </div>
    </section>
  );
}

function SaleOffer(props: {
  report: Extract<LaunchReport, { launched: true }>;
  sale: SaleReport;
  quoteInput: QuoteInput | string;
  units: string;
  onUnits: (units: string) => void;
  wallet: Wallet | null;
  walletPicker: ReactNode;
  tx: ReturnType<typeof useTx>;
  /** What the built purchase pays, while it is reviewed. */
  builtQuote: PurchaseQuote | null;
  /** A purchase was submitted and the chain does not show it yet. */
  waiting: boolean;
  onBuy: (amount: bigint) => void;
  onRefresh: () => void;
}) {
  const { sale, report, tx } = props;
  const name = tokenName(report.assetName);
  const now = report.now;
  const buyable = sale.buyableNow ?? 0n;
  const isTeam =
    props.wallet !== null &&
    sale.beneficiary.kind === "key" &&
    sale.beneficiary.hash === props.wallet.keyHash;

  let state: ReactNode = null;
  if (sale.status === "ended") {
    state = <p className="verdict warn">This sale is closed. Nothing is left to buy.</p>;
  } else if (sale.status === "sold-out") {
    state = <p className="verdict warn">This sale is sold out.</p>;
  } else if (now < sale.saleStart) {
    state = (
      <p className="verdict warn">
        The sale has not opened yet. It opens on {date(sale.saleStart)}, and the first tokens are
        released from {sale.nextUnitAt === null ? date(sale.saleStart) : date(sale.nextUnitAt)}.
      </p>
    );
  } else if (buyable === 0n) {
    state = (
      <p className="verdict warn">
        Nothing is released for sale right now: everything released so far is sold.
        {sale.nextUnitAt !== null &&
          (sale.nextUnitAt > Date.now()
            ? ` More is released from ${date(sale.nextUnitAt)}.`
            : " More has been released since: refresh to see it.")}
      </p>
    );
  }

  const wanted = parseUnits(props.units);
  const amountError =
    props.units === ""
      ? null
      : wanted === null || wanted <= 0n
        ? "Enter a whole number of tokens above 0."
        : wanted > buyable
          ? `At most ${amount(buyable)} can be bought in one purchase right now.`
          : null;
  const valid = wanted !== null && amountError === null ? wanted : null;

  return (
    <>
      <dl className="facts">
        <dt>Token</dt>
        <dd>
          {name} (verified: launched through rugproof, team share locked)
        </dd>
        <dt>Price</dt>
        <dd>
          {ada(sale.price)} per {name}
        </dd>
        <dt>Sold so far</dt>
        <dd>
          {sale.sold === null ? "Not known (the sale is closed)" : `${amount(sale.sold)} of ${amount(sale.forSale)}`}
        </dd>
        <dt>Released now</dt>
        <dd>
          {sale.released === null
            ? "—"
            : `${amount(sale.released)} of ${amount(sale.forSale)}, released gradually until ${date(sale.rampEnd)}`}
        </dd>
        <dt>Buyable now</dt>
        <dd>
          {amount(buyable)} in one purchase (at most {amount(sale.maxPerPurchase)},{" "}
          {percent(sale.maxBuyBps)} of the sale, per purchase)
        </dd>
        <dt>Next release</dt>
        <dd>{nextRelease(sale, Date.now(), date)}</dd>
      </dl>
      <p className="note">
        As of {date(now)} on chain.{" "}
        <button type="button" className="link" onClick={props.onRefresh}>
          Refresh
        </button>
      </p>
      {state}

      {sale.status === "live" && now >= sale.saleStart && (
        <>
          {props.walletPicker}
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              if (valid !== null) props.onBuy(valid);
            }}
          >
            <label htmlFor="buy-amount">How many {name}</label>
            <input
              id="buy-amount"
              value={props.units}
              onChange={(e) => {
                // Cap what can be typed at what is buyable now.
                const typed = parseUnits(e.target.value);
                props.onUnits(typed !== null && typed > buyable ? buyable.toString() : e.target.value);
              }}
              inputMode="numeric"
              disabled={buyable === 0n}
            />
            {amountError !== null && <p className="verdict bad">{amountError}</p>}
            {valid !== null && (
              <PurchaseQuoteView
                amount={valid}
                input={props.quoteInput}
                sale={sale}
                name={name}
              />
            )}
            {isTeam && (
              <p className="verdict warn" data-state="team-wallet">
                This wallet is the team's. Buying from it is allowed, but it pays itself and shows
                as a team purchase.
              </p>
            )}
            <button
              type="submit"
              disabled={
                props.wallet === null ||
                valid === null ||
                buyable === 0n ||
                tx.busy ||
                props.waiting
              }
            >
              {props.waiting ? "Purchase submitted, waiting for the chain…" : "Buy"}
            </button>
          </form>
        </>
      )}

      <TxSteps tx={tx} failed="Not bought">
        {tx.state.status === "review" && props.builtQuote !== null && (
          <BuiltQuote paid={props.builtQuote} fee={tx.state.built.fee} isTeam={isTeam} />
        )}
      </TxSteps>
    </>
  );
}

/** In the review: what the built transaction pays, and the team-wallet reminder. */
function BuiltQuote({ paid, fee, isTeam }: { paid: PurchaseQuote; fee: bigint; isTeam: boolean }) {
  return (
    <>
      <p>
        This transaction locks {ada(paid.proceeds)} for the team and pays {ada(paid.fee)} to the
        launchpad: {ada(paid.proceeds + paid.fee + fee)} leave your wallet in all, network fee
        included.
      </p>
      {isTeam && (
        <p>
          <strong>
            This wallet is the team's. Buying from it is allowed, but it pays itself and shows as a
            team purchase.
          </strong>
        </p>
      )}
    </>
  );
}

/**
 * What a purchase of `amount` pays, exactly as the transaction will (the
 * builder's own helpers), and why it is more than the price for small
 * purchases.
 */
function PurchaseQuoteView(props: {
  amount: bigint;
  input: QuoteInput | string;
  sale: SaleReport;
  name: string;
}) {
  const { sale, name, input } = props;
  if (typeof input === "string") return <p className="note">{input}</p>;
  const q = quote(input, props.amount);
  const lockRaised = q.proceeds > q.cost;
  const feeRaised = q.fee > q.rateFee;
  const cap = sale.maxPerPurchase;
  let why: ReactNode = null;
  if (lockRaised || feeRaised) {
    const plainLock = smallestPlainLock(input);
    const plainFee = smallestPlainFee(input);
    why = (
      <p className="note" data-state="min-ada">
        Why more than the price: every Cardano output must hold a minimum amount of ADA, so{" "}
        {lockRaised && feeRaised
          ? "both the ADA locked for the team and the fee are raised to it"
          : lockRaised
            ? "the ADA locked for the team is raised to it"
            : "the fee is raised to it"}
        .{" "}
        {lockRaised &&
          (plainLock <= cap
            ? `From ${amount(plainLock)} ${name} in one purchase, the ADA locked for the team is exactly the price.`
            : `The ADA locked for the team would be exactly the price only from ${amount(plainLock)} ${name}, more than one purchase may take (${amount(cap)}).`)}{" "}
        {feeRaised &&
          (plainFee <= cap
            ? `From ${amount(plainFee)} ${name} in one purchase, the fee is exactly ${percent(sale.feeBps)}.`
            : `The fee would be exactly ${percent(sale.feeBps)} only from ${amount(plainFee)} ${name}, more than one purchase may take (${amount(cap)}), so every purchase pays a fee of at least ${ada(quote(input, 1n).fee)}.`)}
      </p>
    );
  }
  return (
    <>
      <dl className="facts" data-state="quote">
        <dt>Price</dt>
        <dd>
          {ada(q.cost)} ({amount(props.amount)} × {ada(sale.price)})
        </dd>
        <dt>Locked for the team</dt>
        <dd>
          {ada(q.proceeds)}
          {lockRaised && ` (the price, raised to the minimum ADA an output holds)`}. Released to the
          team gradually over {duration(sale.proceedsDuration)} from your purchase; it cannot take it
          at once.
        </dd>
        <dt>Sale fee</dt>
        <dd>
          {ada(q.fee)} to the launchpad
          {feeRaised
            ? ` (${percent(sale.feeBps)} would be ${ada(q.rateFee)}, raised to the minimum ADA an output holds)`
            : ` (${percent(sale.feeBps)} of the price)`}
        </dd>
        <dt>Total</dt>
        <dd>
          {ada(q.proceeds + q.fee)}, plus the network fee, shown before you sign
        </dd>
      </dl>
      {why}
    </>
  );
}

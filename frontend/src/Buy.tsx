import { type FormEvent, type ReactNode, useState } from "react";
import {
  type LaunchpadProvider,
  type LaunchReport,
  Launchpad as LaunchpadTx,
  type SaleReport,
  saleFee,
  verifyLaunch,
} from "rugproof-off-chain";

import { errorMessage, WalletPicker } from "./common";
import type { Launchpad } from "./config";
import { ada, amount, date, duration, parseUnits, percent, tokenName } from "./format";
import type { Wallet } from "./wallet";

type Lookup =
  | { status: "idle" }
  | { status: "finding" }
  | {
      status: "found";
      report: Extract<LaunchReport, { launched: true }>;
      sale: SaleReport;
    }
  | { status: "none"; message: string };

type Bought =
  | { status: "idle" }
  | { status: "working"; step: string }
  | { status: "bought"; txHash: string; amount: bigint }
  | { status: "error"; message: string };

export function Buy(props: {
  provider: LaunchpadProvider;
  launchpad: Launchpad;
  wallet: Wallet | null;
  onWallet: (wallet: Wallet) => void;
  policyId: string;
  onPolicyId: (policyId: string) => void;
}) {
  const { provider, launchpad, wallet } = props;
  const [lookup, setLookup] = useState<Lookup>({ status: "idle" });
  const [units, setUnits] = useState("");
  const [bought, setBought] = useState<Bought>({ status: "idle" });

  async function find(event?: FormEvent) {
    event?.preventDefault();
    setLookup({ status: "finding" });
    try {
      // The verifier checks the token is a launch of this launchpad and
      // follows its sale from the launch, so a copy is never offered.
      const report = await verifyLaunch(
        provider,
        launchpad.deployment,
        props.policyId.trim().toLowerCase(),
      );
      if (!report.launched) {
        setLookup({
          status: "none",
          message:
            report.reason === "not-found"
              ? `No token has been created under this policy id on ${launchpad.network}.`
              : "This token was not launched through rugproof: there is no rugproof sale to buy from.",
        });
      } else if (report.sale === null) {
        setLookup({ status: "none", message: "This token has no public sale: its team locked the whole supply." });
      } else {
        setLookup({ status: "found", report, sale: report.sale });
      }
    } catch (err) {
      setLookup({ status: "none", message: `Could not look it up: ${errorMessage(err)}` });
    }
  }

  async function buy(amountToBuy: bigint) {
    if (wallet === null || lookup.status !== "found") return;
    try {
      setBought({ status: "working", step: "Building the transaction…" });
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
      const { built } = await launchpadTx.buy(lookup.report.policyId, amountToBuy);
      setBought({ status: "working", step: "Waiting for your wallet to sign…" });
      await built.sign();
      setBought({ status: "working", step: "Submitting…" });
      await built.submit();
      setBought({ status: "bought", txHash: built.txHash, amount: amountToBuy });
    } catch (err) {
      setBought({ status: "error", message: errorMessage(err) });
    }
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
        <input
          id="buy-policy-id"
          value={props.policyId}
          onChange={(e) => props.onPolicyId(e.target.value)}
          placeholder="56 characters, 0-9 and a-f"
          spellCheck={false}
          autoComplete="off"
          required
        />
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
            units={units}
            onUnits={setUnits}
            wallet={wallet}
            walletPicker={
              <WalletPicker launchpad={launchpad} wallet={wallet} onWallet={props.onWallet} />
            }
            bought={bought}
            onBuy={buy}
            onRefresh={() => void find()}
          />
        )}
      </div>
    </section>
  );
}

function SaleOffer(props: {
  report: Extract<LaunchReport, { launched: true }>;
  sale: SaleReport;
  units: string;
  onUnits: (units: string) => void;
  wallet: Wallet | null;
  walletPicker: ReactNode;
  bought: Bought;
  onBuy: (amount: bigint) => void;
  onRefresh: () => void;
}) {
  const { sale, report } = props;
  const name = tokenName(report.assetName);
  const now = report.now;
  const buyable = sale.buyableNow ?? 0n;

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
        {sale.nextUnitAt !== null && ` More is released from ${date(sale.nextUnitAt)}.`}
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
  const cost = wanted !== null && amountError === null ? wanted * sale.price : null;
  const fee = cost === null ? null : saleFee(cost, sale.feeBps);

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
        <dd>{sale.nextUnitAt === null ? "Everything is released" : date(sale.nextUnitAt)}</dd>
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
              if (wanted !== null && amountError === null) props.onBuy(wanted);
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
            {cost !== null && fee !== null && (
              <dl className="facts">
                <dt>Cost</dt>
                <dd>{ada(cost)}</dd>
                <dt>Sale fee</dt>
                <dd>
                  {ada(fee)} ({percent(sale.feeBps)}, to the launchpad)
                </dd>
                <dt>Total</dt>
                <dd>
                  {ada(cost + fee)}, plus the network fee. Small purchases lock and pay at least
                  the minimum a Cardano output holds (about 1 ADA each).
                </dd>
                <dt>Where your ADA goes</dt>
                <dd>
                  Locked for the team, released to it gradually over{" "}
                  {duration(sale.proceedsDuration)} from your purchase. The team cannot take it at
                  once.
                </dd>
              </dl>
            )}
            <button
              type="submit"
              disabled={
                props.wallet === null ||
                wanted === null ||
                amountError !== null ||
                buyable === 0n ||
                props.bought.status === "working"
              }
            >
              Buy
            </button>
          </form>
        </>
      )}

      {props.bought.status === "working" && <p>{props.bought.step}</p>}
      {props.bought.status === "error" && <p className="verdict bad">Not bought: {props.bought.message}</p>}
      {props.bought.status === "bought" && (
        <p className="verdict good">
          Submitted: {amount(props.bought.amount)} {name}. They reach your wallet in a minute or two.
          Transaction: <code>{props.bought.txHash}</code>
        </p>
      )}
    </>
  );
}

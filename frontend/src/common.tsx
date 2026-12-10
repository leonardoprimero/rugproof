import { type ClipboardEvent, type ReactNode, useEffect, useRef, useState } from "react";

import type { LaunchFloors, LaunchpadProvider } from "rugproof-off-chain";

import type { Launchpad } from "./config";
import { ada, duration, percent, short } from "./format";
import { connectWallet, installedWallets, type Wallet } from "./wallet";

/** A readable message for an error from the app, Mesh, or a CIP-30 wallet. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null && "info" in err) return String(err.info);
  return String(err);
}

/** The launchpad's guarantee, in one sentence. */
export function Floors({ launchpad }: { launchpad: Launchpad }) {
  const { minLockedBps, minVestingMs } = launchpad.deployment.floors;
  return (
    <p className="floors">
      Every token launched through rugproof locked at least {percent(minLockedBps)} of its
      supply for at least {duration(minVestingMs)}, in the transaction that created it, and put
      the rest on public sale.
    </p>
  );
}

/**
 * The launchpad's floors, in plain words. They are fixed forever and part of
 * every policy id: a token's guarantees are only as strong as these.
 */
export function FloorsList({ floors }: { floors: LaunchFloors }) {
  return (
    <details className="floors-list" open>
      <summary>This launchpad's rules, fixed forever when it was deployed</summary>
      <ul>
        <li>
          The team locks at least {percent(floors.minLockedBps)} of the supply, released gradually
          over at least {duration(floors.minVestingMs)}.
        </li>
        <li>Every other token goes to a public sale. The team gets none for free.</li>
        <li>Selling out raises at least {ada(BigInt(floors.minRaise))}.</li>
        <li>
          The sale opens at least {duration(floors.minSaleDelayMs)} after the launch, so everyone
          sees it before anyone can buy.
        </li>
        <li>One purchase takes at most {percent(floors.maxBuyBps)} of the sale.</li>
        <li>
          The sale is released gradually over {duration(floors.saleRampMs)}: nobody, the team
          included, can buy it all at once.
        </li>
        <li>
          The ADA buyers pay is locked for the team, released gradually over at least{" "}
          {duration(floors.minVestingMs)} from each purchase.
        </li>
      </ul>
    </details>
  );
}

/** The connected wallet: name, address, network and balance, and a way to disconnect. */
function ConnectedWallet(props: { launchpad: Launchpad; wallet: Wallet; onDisconnect: () => void }) {
  const { wallet, launchpad } = props;
  const network =
    wallet.onNetwork === "yes"
      ? launchpad.network
      : wallet.onNetwork === "unknown"
        ? `a test network (could not confirm it is ${launchpad.network})`
        : wallet.networkId === 1
          ? "mainnet"
          : `another test network, not ${launchpad.network}`;
  return (
    <div className="wallet" data-state={`wallet-${wallet.onNetwork}`}>
      <dl className="facts">
        <dt>Connected wallet</dt>
        <dd>{wallet.name}</dd>
        <dt>Address</dt>
        <dd>
          <code title={wallet.address}>{short(wallet.address)}</code>
        </dd>
        <dt>Network</dt>
        <dd>{network}</dd>
        <dt>Balance</dt>
        <dd>{wallet.lovelace === null ? "Not reported by the wallet" : ada(wallet.lovelace)}</dd>
      </dl>
      {wallet.onNetwork === "no" && (
        <p className="verdict bad">
          This wallet is not on {launchpad.network}, where this launchpad runs, so nothing can be
          signed with it here. Switch {wallet.name} to {launchpad.network}, then disconnect and
          connect again.
        </p>
      )}
      <button type="button" className="secondary" onClick={props.onDisconnect}>
        Disconnect
      </button>
    </div>
  );
}

/** Pick and connect a CIP-30 wallet, or show the connected one. */
export function WalletPicker(props: {
  launchpad: Launchpad;
  provider: LaunchpadProvider;
  wallet: Wallet | null;
  onWallet: (wallet: Wallet | null) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<string | null>(null);
  if (props.wallet !== null) {
    return (
      <ConnectedWallet
        launchpad={props.launchpad}
        wallet={props.wallet}
        onDisconnect={() => props.onWallet(null)}
      />
    );
  }
  const wallets = installedWallets();
  if (wallets.length === 0) {
    return (
      <div className="verdict warn">
        <p>
          No Cardano wallet found in this browser. Install one that supports{" "}
          {props.launchpad.network}, such as Eternl or Lace. A wallet installed while this page was
          open only shows up after a reload.
        </p>
        <button type="button" onClick={() => window.location.reload()}>
          Reload page
        </button>
      </div>
    );
  }
  return (
    <div className="wallet">
      <p>Connect a wallet on {props.launchpad.network}:</p>
      <div className="row">
        {wallets.map((w) => (
          <button
            key={w.id}
            type="button"
            disabled={connecting !== null}
            onClick={async () => {
              setError(null);
              setConnecting(w.id);
              try {
                props.onWallet(await connectWallet(w.id, props.launchpad.networkId, props.provider));
              } catch (err) {
                setError(errorMessage(err));
              } finally {
                setConnecting(null);
              }
            }}
          >
            {connecting === w.id ? `Connecting ${w.name}…` : `Connect ${w.name}`}
          </button>
        ))}
      </div>
      {error !== null && <p className="verdict bad">{error}</p>}
    </div>
  );
}

/**
 * The policy id in pasted text: the text itself when it is one, else the one
 * 56-hex-digit policy id it contains (alone, or as the start of an asset unit:
 * the policy id followed by up to 32 bytes of asset name, as in an explorer
 * URL). Text with none, or with several different ones, is kept as pasted,
 * trimmed.
 */
export function policyIdFromText(text: string): string {
  const trimmed = text.trim();
  const found = new Set<string>();
  for (const run of trimmed.match(/[0-9a-f]+/gi) ?? []) {
    if (run.length >= 56 && run.length <= 120) found.add(run.slice(0, 56).toLowerCase());
  }
  return found.size === 1 ? [...found][0]! : trimmed;
}

/**
 * A policy id field. Pasting replaces the whole field with the policy id in
 * the pasted text (`policyIdFromText`); × clears it.
 */
export function PolicyIdInput(props: { id: string; value: string; onChange: (value: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  function paste(event: ClipboardEvent<HTMLInputElement>) {
    const text = event.clipboardData.getData("text");
    if (text === "") return;
    event.preventDefault();
    props.onChange(policyIdFromText(text));
  }
  return (
    <span className="policy-input">
      <input
        ref={input}
        id={props.id}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        onPaste={paste}
        placeholder="56 characters, 0-9 and a-f"
        spellCheck={false}
        autoComplete="off"
        required
      />
      {props.value !== "" && (
        <button
          type="button"
          className="clear"
          aria-label="Clear the policy id"
          title="Clear"
          onClick={() => {
            props.onChange("");
            input.current?.focus();
          }}
        >
          ×
        </button>
      )}
    </span>
  );
}

/** What the app needs from a built, unsigned transaction. */
export type Signable = {
  txHash: string;
  /** The network fee, in lovelace. */
  fee: bigint;
  sign(): Promise<unknown>;
  submit(): Promise<unknown>;
};

/** Where a transaction stands: building, built and shown for review, signing, submitted. */
export type TxState =
  | { status: "idle" }
  | { status: "working"; step: string; fee?: bigint }
  | { status: "review"; what: string; built: Signable }
  | { status: "submitted"; what: string; txHash: string; fee: bigint }
  | { status: "error"; message: string };

/**
 * Build a transaction, show its network fee for review, then have the wallet
 * sign it and submit it. `onSubmitted` runs after a successful submission.
 */
export function useTx(onSubmitted?: (txHash: string) => void) {
  const [state, setState] = useState<TxState>({ status: "idle" });
  async function prepare(what: string, build: () => Promise<Signable>) {
    try {
      setState({ status: "working", step: "Building the transaction…" });
      setState({ status: "review", what, built: await build() });
    } catch (err) {
      setState({ status: "error", message: errorMessage(err) });
    }
  }
  async function signAndSubmit() {
    if (state.status !== "review") return;
    const { built, what } = state;
    try {
      setState({ status: "working", step: "Waiting for your wallet to sign…", fee: built.fee });
      await built.sign();
      setState({ status: "working", step: "Submitting…", fee: built.fee });
      await built.submit();
      setState({ status: "submitted", what, txHash: built.txHash, fee: built.fee });
      onSubmitted?.(built.txHash);
    } catch (err) {
      setState({ status: "error", message: errorMessage(err) });
    }
  }
  return {
    state,
    /** Building, reviewing or signing: nothing else should be built meanwhile. */
    busy: state.status === "working" || state.status === "review",
    prepare,
    signAndSubmit,
    reset: () => setState({ status: "idle" }),
  };
}

/**
 * The steps of a transaction before it is submitted: progress, the review
 * (its network fee, with what else it pays in `children`) with Sign and
 * Cancel, or what went wrong (`failed` names it: "Not bought").
 */
export function TxSteps(props: {
  tx: ReturnType<typeof useTx>;
  failed: string;
  children?: ReactNode;
}) {
  const { state } = props.tx;
  if (state.status === "working") {
    return (
      <p>
        {state.step}
        {state.fee !== undefined && ` Network fee: ${ada(state.fee)}.`}
      </p>
    );
  }
  if (state.status === "error") return <p className="verdict bad">{props.failed}: {state.message}</p>;
  if (state.status !== "review") return null;
  return (
    <div className="verdict warn review" data-state="review">
      <p>
        Ready to sign {state.what}. Network fee: <strong>{ada(state.built.fee)}</strong>, paid to
        Cardano from your wallet, on top of the amounts above. Nothing has been sent yet.
      </p>
      {props.children}
      <div className="row">
        <button type="button" onClick={() => void props.tx.signAndSubmit()}>
          Sign with your wallet
        </button>
        <button type="button" className="secondary" onClick={props.tx.reset}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Waiting for a submitted transaction to show up in what the app reads. */
export type ChainWait =
  | { status: "none" }
  | { status: "waiting" }
  | { status: "seen" }
  | { status: "timeout" }
  | { status: "checking" };

/** How often, and how long, the app reads the chain again after a submission. */
export const POLL_MS = 15_000;
export const POLL_MAX_MS = 180_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * After a submission, read the chain again with `load` every `POLL_MS`, one
 * read at a time, handing each result to `onData`, until `done` says it shows
 * the new state or `POLL_MAX_MS` has passed (then `refresh` reads once more
 * on request). Stops when the view closes.
 */
export function useChainWait<T>() {
  const [wait, setWait] = useState<ChainWait>({ status: "none" });
  const run = useRef(0);
  const last = useRef<
    { load: () => Promise<T>; done: (t: T) => boolean; onData: (t: T) => void } | undefined
  >(undefined);
  useEffect(
    () => () => {
      run.current += 1;
    },
    [],
  );

  async function readOnce(id: number): Promise<boolean> {
    const target = last.current;
    if (target === undefined) return false;
    try {
      const data = await target.load();
      if (run.current !== id) return false;
      target.onData(data);
      return target.done(data);
    } catch {
      return false;
    }
  }

  async function start(load: () => Promise<T>, done: (t: T) => boolean, onData: (t: T) => void) {
    const id = ++run.current;
    last.current = { load, done, onData };
    setWait({ status: "waiting" });
    const deadline = Date.now() + POLL_MAX_MS;
    for (;;) {
      await sleep(POLL_MS);
      if (run.current !== id) return;
      if (await readOnce(id)) {
        setWait({ status: "seen" });
        return;
      }
      if (run.current !== id) return;
      if (Date.now() >= deadline) {
        setWait({ status: "timeout" });
        return;
      }
    }
  }

  async function refresh() {
    const id = ++run.current;
    setWait({ status: "checking" });
    const seen = await readOnce(id);
    if (run.current === id) setWait({ status: seen ? "seen" : "timeout" });
  }

  return {
    wait,
    /** Still waiting for the chain (polling, or timed out with nothing new seen). */
    pending: wait.status === "waiting" || wait.status === "timeout" || wait.status === "checking",
    start,
    refresh,
    stop: () => {
      run.current += 1;
      setWait({ status: "none" });
    },
  };
}

/** What the app says while it waits for a submitted transaction to reach the chain. */
export function WaitNote(props: { wait: ChainWait; onRefresh: () => void; seen: string }) {
  const { wait } = props;
  if (wait.status === "waiting" || wait.status === "checking") {
    return (
      <p className="note" data-state="waiting">
        Waiting for the chain… The app reads it again every {POLL_MS / 1000} seconds, for up to{" "}
        {POLL_MAX_MS / 60_000} minutes.
      </p>
    );
  }
  if (wait.status === "timeout") {
    return (
      <p className="note" data-state="timeout">
        The chain does not show it yet. Transactions usually land within a few minutes.{" "}
        <button type="button" onClick={props.onRefresh}>
          Refresh
        </button>
      </p>
    );
  }
  if (wait.status === "seen") return <p className="note">{props.seen}</p>;
  return null;
}

/**
 * When the sale releases more units, for a holder: while units are buyable,
 * how often one more is released; otherwise the next release time, never one
 * already past at `now` (the reader's clock).
 */
export function nextRelease(sale: {
  nextUnitAt: number | null;
  buyableNow: bigint | null;
  forSale: bigint;
  saleRampMs: number;
}, now: number, dateOf: (ms: number) => string): string {
  if (sale.nextUnitAt === null) return "Everything is released";
  if ((sale.buyableNow ?? 0n) > 0n) return `More is released every ~${releaseInterval(sale)}`;
  if (sale.nextUnitAt <= now) return "Already released: refresh to see it";
  return dateOf(sale.nextUnitAt);
}

/** How often one more unit is released, in words: "3 seconds", "0.32 seconds (about 185 a minute)". */
export function releaseInterval(sale: { forSale: bigint; saleRampMs: number }): string {
  if (sale.forSale <= 0n) return "—";
  const ms = sale.saleRampMs / Number(sale.forSale);
  if (ms >= 1000) {
    const s = Math.round(ms / 1000);
    return s >= 120 ? duration(ms) : `${s} second${s === 1 ? "" : "s"}`;
  }
  const perMinute = Math.round(60_000 / ms);
  return `${Number((ms / 1000).toPrecision(2))} seconds (about ${perMinute.toLocaleString("en-US")} a minute)`;
}

/** A short note of which provider the app reads the chain through. */
export function ProviderNote({ name, network }: { name: string; network: string }) {
  return (
    <footer className="provider">
      Reading {network} through {name}. Requests go out one at a time.
    </footer>
  );
}

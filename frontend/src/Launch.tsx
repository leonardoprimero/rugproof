import { type FormEvent, useEffect, useState } from "react";
import {
  BPS_DENOMINATOR,
  decodeSettings,
  findSettingsUtxo,
  LAUNCH_TTL_MS,
  type LaunchParams,
  type LaunchpadProvider,
  Launchpad as LaunchpadTx,
  maxPurchase,
  type SaleTerms,
  saleTerms,
} from "rugproof-off-chain";

import { errorMessage, Floors, FloorsList, WalletPicker } from "./common";
import type { Launchpad } from "./config";
import { ada, amount, date, duration, parseAda, percent } from "./format";
import type { Wallet } from "./wallet";

const DAY_MS = 86_400_000;

type Fields = { name: string; supply: string; sharePercent: string; days: string; price: string };

type Plan = {
  tokenName: string;
  supply: bigint;
  locked: bigint;
  vestingMs: number;
  /** Lovelace per unit. */
  price: bigint;
  /** The sale it would open if launched now (times are estimates), or undefined without one. */
  sale: SaleTerms | undefined;
  /** When the lock would start and end if launched now (estimates). */
  lockStart: number;
  lockEnd: number;
};

/**
 * Check the form against the launchpad's floors, with the same rules and
 * messages as the off-chain builder (`saleTerms`); a plan, or what to fix.
 */
function plan(fields: Fields, launchpad: Launchpad, settings: LaunchParams | null): Plan | string {
  const { floors } = launchpad.deployment;
  const nameBytes = new TextEncoder().encode(fields.name).length;
  if (nameBytes === 0 || nameBytes > 32) return "The token name must be 1 to 32 bytes long.";
  if (!/^[1-9]\d*$/.test(fields.supply)) return "The supply must be a whole number above 0.";
  if (!/^\d+(\.\d{1,2})?$/.test(fields.sharePercent)) {
    return "The locked share must be a percentage with at most two decimals.";
  }
  const shareBps = Math.round(Number(fields.sharePercent) * 100);
  if (shareBps < floors.minLockedBps || shareBps > Number(BPS_DENOMINATOR)) {
    return `The locked share must be between ${percent(floors.minLockedBps)} and 100%.`;
  }
  const days = Number(fields.days);
  const vestingMs = Math.ceil(days * DAY_MS);
  if (!Number.isFinite(days) || vestingMs < floors.minVestingMs || !Number.isSafeInteger(vestingMs)) {
    return `The vesting must last at least ${duration(floors.minVestingMs)}.`;
  }
  const supply = BigInt(fields.supply);
  // Round the lock up, so it never falls below the share asked for.
  const locked = (supply * BigInt(shareBps) + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
  let price = 0n;
  if (locked < supply) {
    const parsed = parseAda(fields.price);
    if (parsed === null) {
      return "The sale price must be a positive amount of ADA per token, with at most six decimals.";
    }
    price = parsed;
  }
  // The launch is valid for a few minutes from now; the lock starts when
  // that window closes, and the sale opens the launchpad's delay later.
  const lockStart = Date.now() + LAUNCH_TTL_MS;
  const input = {
    tokenName: fields.name,
    supply,
    locked,
    vestingMs,
    price,
    beneficiary: { kind: "key" as const, hash: "" },
  };
  let sale: SaleTerms | undefined;
  try {
    sale = saleTerms(input, floors, lockStart, {
      saleFeeBps: settings?.saleFeeBps ?? 0,
      treasury: settings?.treasury ?? "",
    });
  } catch (err) {
    return errorMessage(err);
  }
  return { tokenName: fields.name, supply, locked, vestingMs, price, sale, lockStart, lockEnd: lockStart + vestingMs };
}

type Result =
  | { status: "idle" }
  | { status: "working"; step: string }
  | { status: "launched"; policyId: string; txHash: string }
  | { status: "error"; message: string };

export function Launch(props: {
  provider: LaunchpadProvider;
  launchpad: Launchpad;
  wallet: Wallet | null;
  onWallet: (wallet: Wallet) => void;
  onVerify: (policyId: string) => void;
}) {
  const { provider, launchpad, wallet } = props;
  const { floors } = launchpad.deployment;
  const [settings, setSettings] = useState<LaunchParams | string | null>(null);
  const [fields, setFields] = useState<Fields>({
    name: "",
    supply: "",
    sharePercent: String(floors.minLockedBps / 100),
    days: String(Math.ceil(floors.minVestingMs / DAY_MS)),
    price: "",
  });
  const [result, setResult] = useState<Result>({ status: "idle" });

  // The fees and the pause flag live in the launchpad's Settings UTxO.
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

  const loaded = settings !== null && typeof settings !== "string" ? settings : null;
  const checked = plan(fields, launchpad, loaded);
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
        floors,
        saleHash: launchpad.deployment.saleHash,
        chain: provider,
      });
      const { built, policyId } = await launchpadTx.launch({
        tokenName: checked.tokenName,
        supply: checked.supply,
        locked: checked.locked,
        vestingMs: checked.vestingMs,
        price: checked.price,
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
      {loaded !== null && (
        <p>
          Launch fee: {ada(loaded.launchFee)}, paid to the launchpad in the launch transaction.
          Sale fee: {percent(loaded.saleFeeBps)} of each purchase, paid by the buyer.
          {loaded.paused && (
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
        <label htmlFor="price">Sale price (ADA per token)</label>
        <input id="price" value={fields.price} onChange={set("price")} inputMode="decimal" placeholder="e.g. 0.01" />

        {typeof checked === "string" ? (
          fields.supply !== "" && <p className="verdict bad">{checked}</p>
        ) : (
          <LaunchPreview plan={checked} settings={settings} />
        )}
        <button
          type="submit"
          disabled={wallet === null || typeof checked === "string" || result.status === "working"}
        >
          Launch token
        </button>
      </form>

      <FloorsList floors={floors} />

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

/** What the launch would do, before the wallet signs it. Times are estimates. */
function LaunchPreview({ plan: p, settings }: { plan: Plan; settings: LaunchParams | string | null }) {
  const { sale } = p;
  return (
    <div className="preview">
      <p>
        {amount(p.locked)} of {amount(p.supply)} {p.tokenName} will be locked for your wallet and
        released gradually over {duration(p.vestingMs)}, from about {date(p.lockStart)} to{" "}
        {date(p.lockEnd)}.
        {sale === undefined
          ? " Nothing goes on sale: the whole supply is locked."
          : ` The other ${amount(sale.forSale)} go on public sale. You receive none of them for free.`}
      </p>
      {sale !== undefined && (
        <dl className="facts">
          <dt>Price</dt>
          <dd>
            {ada(sale.price)} per token; selling out raises {ada(sale.price * sale.forSale)}
          </dd>
          <dt>Sale opens</dt>
          <dd>About {date(sale.saleStart)}</dd>
          <dt>Released gradually</dt>
          <dd>
            Over {duration(sale.saleRampMs)}, all of it by about {date(sale.saleStart + sale.saleRampMs)}
          </dd>
          <dt>Most one purchase can take</dt>
          <dd>
            {amount(maxPurchase(sale))} ({percent(sale.maxBuyBps)} of the sale)
          </dd>
          <dt>Where the ADA goes</dt>
          <dd>
            Locked for your wallet, released gradually over {duration(sale.proceedsDuration)} from
            each purchase
          </dd>
          <dt>You may close the sale after</dt>
          <dd>About {date(sale.closeAfter)}, when your lock has fully vested</dd>
          <dt>Fees</dt>
          <dd>
            {settings === null
              ? "Reading the launchpad's settings…"
              : typeof settings === "string"
                ? "Unknown: the launchpad's settings could not be read (see above)"
                : `Launch fee ${ada(settings.launchFee)} now; sale fee ${percent(settings.saleFeeBps)} of each purchase, paid by the buyer`}
          </dd>
        </dl>
      )}
    </div>
  );
}

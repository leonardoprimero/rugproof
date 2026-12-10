import { useEffect, useState } from "react";

import { Buy } from "./Buy";
import { Claim } from "./Claim";
import { ProviderNote } from "./common";
import {
  type Config,
  DEMETER_KEY_VARIABLE,
  KEY_VARIABLE,
  KOIOS_KEY_VARIABLE,
  KOIOS_URL_VARIABLE,
  proxyAnswers,
} from "./config";
import { Launch } from "./Launch";
import { Verify } from "./Verify";
import type { Wallet } from "./wallet";

const VIEWS = { verify: "Verify", launch: "Launch", buy: "Buy", claim: "Claim" } as const;
type View = keyof typeof VIEWS;

/** What each view would have shown, for the not-deployed message. */
const NOTHING_TO = {
  verify: "no token to verify",
  launch: "no launchpad to launch through",
  buy: "no sale to buy from",
  claim: "nothing to claim",
} as const;

export function App({ config }: { config: Config }) {
  const [view, setView] = useState<View>("verify");
  const [policyId, setPolicyId] = useState("");
  // Set when another view hands a policy id to Verify, so Verify checks it on arrival.
  const [checkOnOpen, setCheckOnOpen] = useState(false);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  // Koios through the same-origin proxy: check once that this server runs it.
  const [proxy, setProxy] = useState<"checking" | "ok" | "missing">(
    config.viaProxy ? "checking" : "ok",
  );
  useEffect(() => {
    if (config.viaProxy) void proxyAnswers().then((ok) => setProxy(ok ? "ok" : "missing"));
  }, [config.viaProxy]);
  const { launchpad } = config;
  const provider = proxy === "ok" ? config.provider : null;

  return (
    <>
      <header>
        <h1>rugproof</h1>
        <p>Check whether the team behind a Cardano token can sell everything tomorrow.</p>
        <nav aria-label="Views">
          {(Object.keys(VIEWS) as View[]).map((v) => (
            <button
              key={v}
              type="button"
              aria-current={view === v ? "page" : undefined}
              onClick={() => {
                setCheckOnOpen(false);
                setView(v);
              }}
            >
              {VIEWS[v]}
            </button>
          ))}
        </nav>
      </header>
      <main>
        {proxy === "checking" && <p>Connecting to {config.network}…</p>}
        {proxy === "missing" && (
          <p className="verdict bad" data-state="needs-key">
            This copy of the app was built without a provider key and is not served by{" "}
            <code>just frontend</code>, whose server relays Koios, so it cannot read{" "}
            {config.network}. Build it with <code>{DEMETER_KEY_VARIABLE}</code> (a Demeter
            Blockfrost-compatible key), <code>{KEY_VARIABLE}</code> (a Blockfrost project id), or{" "}
            <code>{KOIOS_URL_VARIABLE}</code> and <code>{KOIOS_KEY_VARIABLE}</code> (a Koios URL and
            API key) set, or run <code>just frontend</code>.
          </p>
        )}
        {proxy === "ok" && config.provider === null && (
          <p className="verdict bad">
            This app cannot read {config.network}: {config.providerError}
          </p>
        )}
        {launchpad === null && (
          <p className="verdict warn" data-state="not-deployed">
            {config.staleDeployment
              ? `The rugproof launchpad on ${config.network} predates its public sale and is being redeployed, so there is ${NOTHING_TO[view]} here yet.`
              : `The rugproof launchpad is not deployed on ${config.network} yet, so there is ${NOTHING_TO[view]} here.`}
          </p>
        )}
        {provider !== null && launchpad !== null && (
          <>
            {view === "verify" && (
              <Verify
                provider={provider}
                launchpad={launchpad}
                policyId={policyId}
                onPolicyId={setPolicyId}
                checkOnOpen={checkOnOpen}
              />
            )}
            {view === "launch" && (
              <Launch
                provider={provider}
                launchpad={launchpad}
                wallet={wallet}
                onWallet={setWallet}
                onVerify={(id) => {
                  setPolicyId(id);
                  setCheckOnOpen(true);
                  setView("verify");
                }}
              />
            )}
            {view === "buy" && (
              <Buy
                provider={provider}
                launchpad={launchpad}
                wallet={wallet}
                onWallet={setWallet}
                policyId={policyId}
                onPolicyId={setPolicyId}
              />
            )}
            {view === "claim" && (
              <Claim
                provider={provider}
                launchpad={launchpad}
                wallet={wallet}
                onWallet={setWallet}
                policyId={policyId}
                onPolicyId={setPolicyId}
              />
            )}
          </>
        )}
      </main>
      {proxy !== "missing" && <ProviderNote name={config.providerName} network={config.network} />}
    </>
  );
}

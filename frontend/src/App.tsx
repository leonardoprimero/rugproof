import { useState } from "react";

import { Claim } from "./Claim";
import { type Config, DEMETER_KEY_VARIABLE, KEY_VARIABLE } from "./config";
import { Launch } from "./Launch";
import { Verify } from "./Verify";
import type { Wallet } from "./wallet";

const VIEWS = { verify: "Verify", launch: "Launch", claim: "Claim" } as const;
type View = keyof typeof VIEWS;

export function App({ config }: { config: Config }) {
  const [view, setView] = useState<View>("verify");
  const [policyId, setPolicyId] = useState("");
  // Set when another view hands a policy id to Verify, so Verify checks it on arrival.
  const [checkOnOpen, setCheckOnOpen] = useState(false);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const { provider, launchpad } = config;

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
        {provider === null && (
          <p className="verdict warn">
            This app needs a provider key for {config.network} to read the chain. Set{" "}
            <code>{KEY_VARIABLE}</code> to a Blockfrost project id, or{" "}
            <code>{DEMETER_KEY_VARIABLE}</code> to a Demeter Blockfrost API key (see the README),
            and run <code>just frontend</code> again.
          </p>
        )}
        {launchpad === null && (
          <p className="verdict warn">
            The rugproof launchpad is not deployed on {config.network} yet, so there are no tokens
            to verify, launch or claim here.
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
    </>
  );
}

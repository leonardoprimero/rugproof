import { useState } from "react";

import type { Launchpad } from "./config";
import { duration, percent } from "./format";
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
      supply for at least {duration(minVestingMs)}, in the transaction that created it.
    </p>
  );
}

/** Pick and connect a CIP-30 wallet, or show the connected one. */
export function WalletPicker(props: {
  launchpad: Launchpad;
  wallet: Wallet | null;
  onWallet: (wallet: Wallet) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  if (props.wallet !== null) {
    return <p className="wallet">Connected: {props.wallet.name}</p>;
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
            onClick={async () => {
              setError(null);
              try {
                props.onWallet(await connectWallet(w.id, props.launchpad.networkId));
              } catch (err) {
                setError(errorMessage(err));
              }
            }}
          >
            Connect {w.name}
          </button>
        ))}
      </div>
      {error !== null && <p className="verdict bad">{error}</p>}
    </div>
  );
}

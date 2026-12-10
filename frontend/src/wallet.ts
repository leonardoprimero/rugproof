import type { Cip30WalletApi } from "@meshsdk/core";

// CIP-30 browser wallets (Eternl, Lace, ...). Each injects itself under
// `window.cardano`; `enable()` asks the user for access and returns the API
// the off-chain library builds and signs transactions with.

type InjectedWallet = { name: string; enable(): Promise<Cip30WalletApi> };

/** `window.cardano`, which is absent when no wallet is installed. */
const injected = () =>
  (window as { cardano?: Record<string, InjectedWallet | undefined> }).cardano ?? {};

export type WalletChoice = { id: string; name: string };

export type Wallet = {
  name: string;
  api: Cip30WalletApi;
  /** Payment key hash of the wallet's change address: the beneficiary of its launches. */
  keyHash: string;
};

/** The CIP-30 wallets installed in this browser. */
export function installedWallets(): WalletChoice[] {
  return Object.entries(injected())
    .filter(([, w]) => typeof w?.enable === "function" && typeof w?.name === "string")
    .map(([id, w]) => ({ id, name: w!.name }));
}

/**
 * Connect to wallet `id` on the network with id `networkId`. Throws when the
 * user refuses, the wallet is on another network, or its address is not
 * controlled by a key.
 */
export async function connectWallet(id: string, networkId: number): Promise<Wallet> {
  const wallet = injected()[id];
  if (wallet === undefined) throw new Error("This wallet is no longer available.");
  const api = await wallet.enable();
  if ((await api.getNetworkId()) !== networkId) {
    throw new Error(
      `${wallet.name} is connected to another network. Switch it to ${
        networkId === 1 ? "mainnet" : "the test network"
      } and connect again.`,
    );
  }
  return { name: wallet.name, api, keyHash: paymentKeyHash(await api.getChangeAddress()) };
}

/**
 * The payment key hash in a Shelley address given as hex bytes (what CIP-30
 * returns): a header byte, then the 28-byte payment credential. The header's
 * high nibble is even when that credential is a key.
 */
function paymentKeyHash(addressHex: string): string {
  const type = parseInt(addressHex.slice(0, 1), 16);
  if (!(type <= 7 && type % 2 === 0)) {
    throw new Error("This wallet's address is not controlled by a key.");
  }
  return addressHex.slice(2, 58);
}

import type { Cip30WalletApi } from "@meshsdk/core";
import type { LaunchpadProvider } from "rugproof-off-chain";

// CIP-30 browser wallets (Eternl, Lace, ...). Each injects itself under
// `window.cardano`; `enable()` asks the user for access and returns the API
// the off-chain library builds and signs transactions with.

/** CIP-30 also gives the balance, as a CBOR value. */
type FullApi = Cip30WalletApi & { getBalance?(): Promise<string> };

type InjectedWallet = { name: string; enable(): Promise<FullApi> };

/** `window.cardano`, which is absent when no wallet is installed. */
const injected = () =>
  (window as { cardano?: Record<string, InjectedWallet | undefined> }).cardano ?? {};

export type WalletChoice = { id: string; name: string };

/**
 * Whether the wallet is on the launchpad's network: "yes" when a transaction
 * it holds funds from is on that network, "no" when its network id differs or
 * its funds come from transactions that network does not know, "unknown" when
 * nothing could tell (an empty wallet, or the check failed). CIP-30 only gives
 * a network id, 0 for every test network, so preprod and preview look alike
 * without this check.
 */
export type OnNetwork = "yes" | "no" | "unknown";

export type Wallet = {
  /** Its key under `window.cardano`, to connect it again. */
  id: string;
  name: string;
  api: Cip30WalletApi;
  /** Payment key hash of the wallet's change address: the beneficiary of its launches. */
  keyHash: string;
  /** The wallet's change address, in bech32. */
  address: string;
  /** CIP-30 network id: 1 for mainnet, 0 for any test network. */
  networkId: number;
  /** Its ADA balance in lovelace, as the wallet reports it, or null when unreadable. */
  lovelace: bigint | null;
  onNetwork: OnNetwork;
};

/** The wallet when it can be used on the launchpad's network, else null. */
export const usable = (wallet: Wallet | null): Wallet | null =>
  wallet !== null && wallet.onNetwork !== "no" ? wallet : null;

/** The CIP-30 wallets installed in this browser. */
export function installedWallets(): WalletChoice[] {
  return Object.entries(injected())
    .filter(([, w]) => typeof w?.enable === "function" && typeof w?.name === "string")
    .map(([id, w]) => ({ id, name: w!.name }));
}

/**
 * Connect to wallet `id`: enable its CIP-30 API again (so a wallet or account
 * switched in the extension since the last connect is picked up) and read its
 * address, balance and network now. `networkId` is the launchpad's; `chain`
 * reads the launchpad's network to confirm the wallet is on it. Throws when
 * the user refuses or the wallet's address is not controlled by a key.
 */
export async function connectWallet(
  id: string,
  networkId: number,
  chain: Pick<LaunchpadProvider, "get">,
): Promise<Wallet> {
  const wallet = injected()[id];
  if (wallet === undefined) throw new Error("This wallet is no longer available.");
  const api = await wallet.enable();
  const walletNetworkId = await api.getNetworkId();
  const addressHex = await api.getChangeAddress();
  let lovelace: bigint | null = null;
  try {
    if (api.getBalance !== undefined) lovelace = coinOf(await api.getBalance());
  } catch {
    lovelace = null;
  }
  return {
    id,
    name: wallet.name,
    api,
    keyHash: paymentKeyHash(addressHex),
    address: bech32Address(addressHex),
    networkId: walletNetworkId,
    lovelace,
    onNetwork: walletNetworkId !== networkId ? "no" : await onChain(api, chain),
  };
}

/**
 * Are the wallet's funds on the chain `chain` reads? Looks up the
 * transactions that created up to three of its UTxOs: one found means yes;
 * none of them found means the wallet is on another network.
 */
async function onChain(api: Cip30WalletApi, chain: Pick<LaunchpadProvider, "get">): Promise<OnNetwork> {
  let utxos: string[] | undefined;
  try {
    utxos = (await api.getUtxos()) ?? undefined;
  } catch {
    return "unknown";
  }
  // A TransactionUnspentOutput is [[tx hash (32 bytes), index], output].
  const hashes = [
    ...new Set(
      (utxos ?? [])
        .map((cbor) => /^82825820([0-9a-f]{64})/i.exec(cbor)?.[1]?.toLowerCase())
        .filter((h): h is string => h !== undefined),
    ),
  ].slice(0, 3);
  if (hashes.length === 0) return "unknown";
  let missing = 0;
  for (const hash of hashes) {
    try {
      await chain.get(`txs/${hash}/utxos`);
      return "yes";
    } catch (err) {
      if (isNotFound(err)) missing += 1;
    }
  }
  return missing === hashes.length ? "no" : "unknown";
}

/**
 * Mesh's Blockfrost provider (and the Koios reader) throw an unknown
 * transaction's 404 as JSON text: `{ data, headers, status }`, where `data`
 * is the body, which some Blockfrost-compatible hosts leave without a
 * `status_code`.
 */
function isNotFound(error: unknown): boolean {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  try {
    const parsed = JSON.parse(text) as { status?: number; data?: { status_code?: number } } | null;
    return parsed?.status === 404 || parsed?.data?.status_code === 404;
  } catch {
    return /\b404\b|not found/i.test(text);
  }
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

/**
 * The lovelace in a CBOR-encoded value (what CIP-30 `getBalance` returns):
 * either a coin, or [coin, multi-asset].
 */
function coinOf(cbor: string): bigint {
  let at = 0;
  const byte = () => parseInt(cbor.slice(at * 2, at * 2 + 2), 16);
  if (byte() >> 5 === 4) at += 1; // an array header: the coin comes first
  const head = byte();
  if (head >> 5 !== 0) throw new Error("Not a coin");
  const info = head & 0x1f;
  if (info < 24) return BigInt(info);
  const size = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
  if (size === undefined) throw new Error("Not a coin");
  return BigInt(`0x${cbor.slice(at * 2 + 2, at * 2 + 2 + size * 2)}`);
}

// Bech32 (BIP-173), for showing the wallet's address the way wallets do.
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i]!;
  }
  return chk;
}

/** A Shelley address given as hex bytes, in bech32 ("addr…" or "addr_test…"). */
export function bech32Address(addressHex: string): string {
  const bytes = addressHex.match(/../g)?.map((b) => parseInt(b, 16)) ?? [];
  const hrp = (bytes[0]! & 0x0f) === 1 ? "addr" : "addr_test";
  // Regroup the 8-bit bytes into 5-bit words.
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const expanded = [...hrp].map((c) => c.charCodeAt(0) >> 5);
  expanded.push(0, ...[...hrp].map((c) => c.charCodeAt(0) & 31));
  const mod = polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((w) => CHARSET[w]).join("")}`;
}

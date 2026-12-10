import { BlockfrostProvider } from "@meshsdk/core";
import {
  koiosProvider,
  type LaunchFloors,
  type LaunchpadDeployment,
  type LaunchpadProvider,
  type SettingsRef,
  settingsRefFor,
} from "rugproof-off-chain";

import file from "../launchpad.json";

// What the app runs against. The launchpad comes from ../launchpad.json, which
// is committed: the `network` and the `deployment` that the off-chain
// `settings-init` saves, or null until the launchpad is deployed there. The
// chain is read through Blockfrost or Demeter when a key is set at build time
// (never committed), and otherwise through Koios, whose public tier needs no
// key: `just frontend` serves the app with a same-origin proxy to Koios, so it
// needs no key at all.

/** The environment variable holding a Blockfrost project id. */
export const KEY_VARIABLE = "VITE_BLOCKFROST_PROJECT_ID";
/** The environment variable holding a Demeter Blockfrost API key, used instead. */
export const DEMETER_KEY_VARIABLE = "VITE_DEMETER_API_KEY";
/** Optional: another Koios API base URL, and a Koios API key. */
export const KOIOS_URL_VARIABLE = "VITE_KOIOS_URL";
export const KOIOS_KEY_VARIABLE = "VITE_KOIOS_API_KEY";

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

/**
 * Where the app reaches Koios by default: same-origin, through the proxy that
 * `vite preview` (`just frontend`) and `vite dev` run (see ../vite.config.ts),
 * because Koios's public endpoint sends no CORS headers to most origins.
 */
export const KOIOS_PROXY_PATH = "/koios";

/**
 * The bearer token sent through the proxy when no Koios key is set: Mesh's
 * KoiosProvider sends one to any custom URL, and the proxy drops this one so
 * Koios sees a keyless public-tier request. Keep it in step with
 * ../vite.config.ts.
 */
const KOIOS_PROXY_NO_KEY = "rugproof-koios-proxy-no-key";

export type Network = "preview" | "preprod" | "mainnet";

export type Launchpad = {
  network: Network;
  networkId: 0 | 1;
  deployment: LaunchpadDeployment;
  /** The Settings NFT and address every launch reads. */
  settings: SettingsRef;
};

export type Config = {
  network: Network;
  /**
   * Reads the chain (the verifier's Blockfrost paths included) and submits
   * transactions. One object for the whole app, so its requests go out one at
   * a time. Null only when the configured provider cannot be built.
   */
  provider: LaunchpadProvider | null;
  /** Which provider the app reads the chain through, in a few words. */
  providerName: string;
  /**
   * Set when the provider is Koios through the same-origin proxy, which only
   * `just frontend` (vite preview) and vite dev serve: a static host has none,
   * so the app checks it answers before using it.
   */
  viaProxy: boolean;
  /** Why the provider could not be built, when `provider` is null. */
  providerError: string | null;
  /** Null until this build's launchpad is deployed on `network`. */
  launchpad: Launchpad | null;
  /**
   * Set when ../launchpad.json holds a deployment this build cannot use: one
   * made before the public sale and its floors.
   */
  staleDeployment: boolean;
};

const FLOOR_KEYS: (keyof LaunchFloors)[] = [
  "minLockedBps",
  "minVestingMs",
  "minRaise",
  "minSaleDelayMs",
  "maxBuyBps",
  "saleRampMs",
];

/** Is `value` a deployment of this build's shape (with the sale and every floor)? */
function isDeployment(value: unknown): value is LaunchpadDeployment {
  const d = value as Partial<LaunchpadDeployment> | null;
  return (
    typeof d === "object" &&
    d !== null &&
    typeof d.saleHash === "string" &&
    typeof d.settings === "object" &&
    d.settings !== null &&
    typeof d.floors === "object" &&
    d.floors !== null &&
    FLOOR_KEYS.every((key) => typeof d.floors![key] === "number")
  );
}

function chooseProvider(network: Network): {
  provider: LaunchpadProvider | null;
  providerName: string;
  providerError: string | null;
  viaProxy: boolean;
} {
  const projectId = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  const demeterKey = (import.meta.env.VITE_DEMETER_API_KEY ?? "").trim();
  // A Blockfrost project id names its network ("preprod…"); a Demeter key
  // does not, so its URL is built for the launchpad's network.
  if (projectId !== "") {
    return {
      provider: new BlockfrostProvider(projectId),
      providerName: "Blockfrost",
      providerError: null,
      viaProxy: false,
    };
  }
  if (demeterKey !== "") {
    return {
      provider: new BlockfrostProvider(demeterUrl(network, demeterKey)),
      providerName: "Demeter (Blockfrost-compatible API)",
      providerError: null,
      viaProxy: false,
    };
  }
  const customUrl = (import.meta.env.VITE_KOIOS_URL ?? "").trim();
  const apiKey = (import.meta.env.VITE_KOIOS_API_KEY ?? "").trim() || undefined;
  const viaProxy = customUrl === "";
  const baseUrl = viaProxy ? `${window.location.origin}${KOIOS_PROXY_PATH}` : customUrl;
  const name =
    `Koios ${network} (${apiKey === undefined ? "public tier, no key" : "with an API key"}` +
    `${viaProxy ? ", through this server" : ""})`;
  try {
    return {
      provider: koiosProvider({ baseUrl, apiKey: apiKey ?? (viaProxy ? KOIOS_PROXY_NO_KEY : undefined) }),
      providerName: name,
      providerError: null,
      viaProxy,
    };
  } catch (err) {
    return {
      provider: null,
      providerName: name,
      providerError: err instanceof Error ? err.message : String(err),
      viaProxy,
    };
  }
}

/**
 * Does the same-origin Koios proxy answer? Only `just frontend` (vite
 * preview) and vite dev run it; a static host answers 404 or its index page.
 * One request, made once at startup.
 */
export async function proxyAnswers(): Promise<boolean> {
  try {
    const response = await fetch(`${KOIOS_PROXY_PATH}/tip`, { headers: { accept: "application/json" } });
    if (!response.ok) return false;
    const tip = (await response.json()) as unknown;
    return Array.isArray(tip) && tip.length > 0;
  } catch {
    return false;
  }
}

export function loadConfig(): Config {
  const network = file.network as Network;
  const networkId = network === "mainnet" ? 1 : 0;
  const raw = (file as { deployment: unknown }).deployment;
  const deployment = isDeployment(raw) ? raw : null;
  return {
    network,
    ...chooseProvider(network),
    launchpad:
      deployment === null
        ? null
        : {
            network,
            networkId,
            deployment,
            settings: settingsRefFor(deployment.settings, networkId),
          },
    staleDeployment: raw !== null && deployment === null,
  };
}

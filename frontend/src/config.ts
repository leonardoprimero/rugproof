import { BlockfrostProvider } from "@meshsdk/core";
import {
  type LaunchpadDeployment,
  type SettingsRef,
  settingsRefFor,
} from "rugproof-off-chain";

import file from "../launchpad.json";

// What the app runs against. The launchpad comes from ../launchpad.json, which
// is committed: the `network` and the `deployment` that the off-chain
// `settings-init` saves, or null until the launchpad is deployed there. The
// provider key comes from the environment at build time and is never
// committed.

/** The environment variable holding the Blockfrost project id. */
export const KEY_VARIABLE = "VITE_BLOCKFROST_PROJECT_ID";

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
  /** Null when the key is not set. */
  provider: BlockfrostProvider | null;
  /** Null until the launchpad is deployed on `network`. */
  launchpad: Launchpad | null;
};

export function loadConfig(): Config {
  const network = file.network as Network;
  const networkId = network === "mainnet" ? 1 : 0;
  const projectId = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  const deployment = file.deployment as LaunchpadDeployment | null;
  return {
    network,
    // A Blockfrost project id names its network ("preprod…").
    provider: projectId === "" ? null : new BlockfrostProvider(projectId),
    launchpad:
      deployment === null
        ? null
        : {
            network,
            networkId,
            deployment,
            settings: settingsRefFor(deployment.settings, networkId),
          },
  };
}

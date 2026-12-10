import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  serializeAddressObj,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  addressToData,
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import { constrIndex, hasBundledBlueprint, type PlutusJson, saleValidator } from "./core.js";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// The launchpad's Settings instance, driven through @contracts-library/meshjs
// (beta). It holds `LaunchSettings { params: LaunchParams }` (see
// ../on-chain/lib/launch_settings.ak): the pause flag, the launch fee, the
// treasury the fees go to, and the fee on every purchase from a public sale. The `launch` policy reads it as a reference input.
// Changing it takes two transactions: `propose` writes the new value as
// pending, and `apply` makes it current once `applyDelay` ms have passed since
// the proposal's validity window closed. The library gives each transaction as
// Mesh `TxBuilder` parts; this module builds them, the same way ./contract.ts
// builds the launch transactions.
//
// This module has no Node-only dependencies, so a browser frontend can use it.

/**
 * Where the contracts read the chain and send transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both. Give a MeshWallet
 * the same provider object: its UTxO reads are cached for 10 s, and a submit
 * clears that cache.
 */
export type LaunchpadProvider = IFetcher & ISubmitter;

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * Lovelace on the Settings UTxO. Propose and apply keep the UTxO's value, so it
 * must cover the min-ada of the datum with a pending proposal: two
 * `LaunchSettings` values, each with a base address, need about 2.1 ADA.
 */
export const SETTINGS_LOVELACE = 2_500_000n;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: Pick<IFetcher, "get">): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay. Persist it
 * (see `saveDeployment` in ./node.ts); every launch policy is bound to it.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/**
 * The Settings instance the `launch` policy reads: the settings NFT (policy id
 * + hex token name) and the address of the UTxO holding it.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

/** The launchpad settings: `LaunchParams` on chain. */
export type LaunchParams = {
  /** While true, no token can be launched. */
  paused: boolean;
  /** Lovelace every launch pays to `treasury`. */
  launchFee: bigint;
  /** Bech32 address the launch fee and the sale fees go to. */
  treasury: string;
  /**
   * Fee on every purchase from a public sale, in basis points of its cost.
   * Copied into each sale's datum at launch, so a change only affects later
   * launches.
   */
  saleFeeBps: number;
};

/** Throws unless `saleFeeBps` is a whole number of basis points in `[0, 10_000]`. */
export function assertValidSaleFee(saleFeeBps: number): void {
  if (!(Number.isSafeInteger(saleFeeBps) && saleFeeBps >= 0 && saleFeeBps <= 10_000)) {
    throw new Error(
      `Invalid sale fee: need a whole number of basis points from 0 to 10000, got ${saleFeeBps}`,
    );
  }
}

/**
 * Throws when `treasury` is not a Shelley address or its payment credential
 * is the `sale` script (`saleHash`): every purchase's fee output would then be
 * a second output at the sale script, which the `sale` validator rejects, so
 * no sale could sell until closed. The `launch` policy refuses to launch
 * against such a treasury.
 */
export function assertValidTreasury(treasury: string, saleHash: string): void {
  let scriptHash: string;
  try {
    scriptHash = deserializeAddress(treasury).scriptHash;
  } catch {
    throw new Error(`Invalid treasury: not a Shelley address, got "${treasury}"`);
  }
  if (scriptHash === saleHash) {
    throw new Error(
      `Invalid treasury: ${treasury} is at the sale script (${saleHash}). Every purchase's fee ` +
        "would then be a second sale-script output, which the sale validator rejects, and the " +
        "launch policy refuses it. Use an address the sale script does not control.",
    );
  }
}

/** The current value and any pending proposal. */
export type SettingsState = {
  current: LaunchParams;
  pending: { value: LaunchParams; applyAfter: number } | null;
};

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `LaunchSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address the `launch` policy reads. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/**
 * `LaunchSettings { params: LaunchParams { pause_protocol, launch_fee,
 * treasury, sale_fee_bps } }` as Plutus data: `Constr 0 [Constr 0 [Bool, Int,
 * Address, Int]]`, where `False` is `Constr 0 []` and `True` is `Constr 1 []`.
 */
export function launchSettingsData(params: LaunchParams): Data {
  return mConStr0([
    mConStr0([
      params.paused ? mConStr1([]) : mConStr0([]),
      params.launchFee,
      addressToData(params.treasury),
      params.saleFeeBps,
    ]),
  ]);
}

function decodeLaunchParams(value: PlutusJson | undefined, networkId: number): LaunchParams {
  const params = value?.fields?.[0];
  const fields = params?.fields ?? [];
  const [flag, fee, treasury, saleFee] = fields;
  const paused = constrIndex(flag);
  if (
    constrIndex(value) !== 0 ||
    constrIndex(params) !== 0 ||
    fields.length !== 4 ||
    (paused !== 0 && paused !== 1) ||
    fee?.int === undefined ||
    constrIndex(treasury) !== 0 ||
    saleFee?.int === undefined
  ) {
    throw new Error("Settings value is not a LaunchSettings record");
  }
  const saleFeeBps = BigInt(saleFee.int);
  if (saleFeeBps > BigInt(Number.MAX_SAFE_INTEGER) || saleFeeBps < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Settings value is not a LaunchSettings record: sale fee out of range");
  }
  return {
    paused: paused === 1,
    launchFee: BigInt(fee.int),
    treasury: serializeAddressObj(treasury as never, networkId),
    saleFeeBps: Number(saleFeeBps),
  };
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/**
 * Decode the Settings UTxO's inline datum. `networkId` is the network of the
 * treasury address, which the on-chain value does not carry.
 */
export function decodeSettings(
  datumCbor: string,
  networkId: number,
): { state: SettingsState; datum: SettingsDatum } {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const value = decodeLaunchParams(current, networkId);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? {
          value: decodeLaunchParams(nextValue, networkId),
          applyAfter: Number(nextApplyValue.int),
        }
      : null;
  return {
    state: { current: value, pending },
    datum: {
      current: launchSettingsData(value),
      next: pending ? launchSettingsData(pending.value) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The payment key hash behind a change address. */
function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give the wallet the same provider object (see `LaunchpadProvider`).
   */
  provider: LaunchpadProvider;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts). Its slot clock turns the propose/apply
   * validity ranges into slots, and the local evaluator runs the scripts on it.
   */
  network: NetworkInput;
};

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the settings
 * NFT and locks it with the launch fee, the treasury, the sale fee and
 * `pause_protocol = false`. Throws for a sale fee `assertValidSaleFee` refuses,
 * and for a treasury at the sale script (`assertValidTreasury`; `saleHash`
 * defaults to this build's sale validator, checked whenever a blueprint is
 * bundled). Returns the built, UNSIGNED transaction (`await built.sign()` then
 * `await built.submit()`) and the deployment to persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & {
    launchFee: bigint;
    treasury: string;
    saleFeeBps: number;
    applyDelay?: number;
    /** The `sale` validator hash the treasury must not be at. */
    saleHash?: string;
  },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  assertValidSaleFee(input.saleFeeBps);
  const saleHash = input.saleHash ?? (hasBundledBlueprint() ? saleValidator().hash : undefined);
  if (saleHash !== undefined) assertValidTreasury(input.treasury, saleHash);
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };

  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: {
      current: launchSettingsData({
        paused: false,
        launchFee: input.launchFee,
        treasury: input.treasury,
        saleFeeBps: input.saleFeeBps,
      }),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
    minUtxoLovelace: SETTINGS_LOVELACE,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly networkId: number;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.networkId = networkConfig(input.network).networkId;
    this.ref = settingsRefFor(input.deployment, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. ` +
          "Launch it first (`just settings-init`).",
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!, this.networkId) };
  }

  /** The current value and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes the current value with
   * `pause_protocol = paused`, valid from `now` (default: the chain's). Returns
   * the built, UNSIGNED transaction and the earliest time (POSIX ms) it can be
   * applied.
   */
  async proposePaused(
    paused: boolean,
    now?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, state, datum } = await this.fetch();
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs: PROPOSE_TTL_MS,
    };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: launchSettingsData({ ...state.current, paused }),
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}

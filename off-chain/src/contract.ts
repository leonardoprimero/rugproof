import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  minCoin,
  mint,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  spend,
  stringToHex,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  claimParts,
  type Credential,
  lockParts,
  type ScriptAuthorizer,
  type VestingDatum,
  vestingDatumToData,
} from "@contracts-library/meshjs";

import {
  BPS_DENOMINATOR,
  type ChainReader,
  decodeCredential,
  decodeInt,
  getBundledValidator,
  LANGUAGE_VERSION,
  type PlutusJson,
  saleValidator,
  VESTING_HASH,
} from "./core.js";
import {
  BUY_TTL_MS,
  buyParts,
  closeParts,
  decodeSaleDatum,
  findMintedSale,
  findSaleUtxo,
  isProceedsLockDatum,
  type MintedSale,
  proceedsAddress,
  type PurchaseQuote,
  type PurchaseSchedule,
  type SaleDatum,
  saleAddress,
  saleDatumToData,
} from "./sale.js";
import {
  assertValidTreasury,
  chainTime,
  decodeSettings,
  findSettingsUtxo,
  type LaunchpadProvider,
  type SettingsDeployment,
  type SettingsRef,
} from "./settings.js";

// Core, framework-agnostic bindings for the rugproof `launch` minting policy
// and the public sale it opens. A token can only be minted if, in the same
// transaction, the team's share is locked in the contracts-library linear
// vesting contract for at least the launchpad's floors, the rest of the supply
// goes to one `sale` UTxO, and the launch fee is paid (see
// ../../spec/launch.md and ../../spec/sale.md).
//
// This module has no Node-only dependencies (no `fs`), so it is safe to import
// in a browser frontend as well as a backend. The on-chain blueprint is bundled
// in at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so consumers never supply the validator. The
// vesting and Settings validators ship precompiled in
// @contracts-library/meshjs.

export {
  BPS_DENOMINATOR,
  type Blueprint,
  bundledBlueprint,
  findValidator,
  getBundledValidator,
  hasBundledBlueprint,
  LANGUAGE_VERSION,
  saleValidator,
  VESTING_HASH,
} from "./core.js";

/**
 * How long a launch transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission. The lock's vesting starts
 * when this window closes.
 */
export const LAUNCH_TTL_MS = 180_000;

/**
 * The anti-rug floors of a launchpad: every token it launches locks at least
 * `minLockedBps` of its supply for at least `minVestingMs`, and puts the rest
 * up for sale at a price raising at least `minRaise` if it sells out, opening
 * at least `minSaleDelayMs` after the launch, in purchases of at most
 * `maxBuyBps` of the sale, released linearly over `saleRampMs` from the
 * opening. They are parameters of the `launch` policy, so they are part of
 * every policy id.
 */
export type LaunchFloors = {
  /** Minimum share of the supply that must be locked, in basis points. */
  minLockedBps: number;
  /** Minimum vesting duration of the team lock and of every proceeds lock, in ms. */
  minVestingMs: number;
  /** Minimum lovelace a sale raises if it sells out (`price * for_sale`). */
  minRaise: number;
  /** Minimum time between a launch's validity upper bound and its sale's opening, in ms. */
  minSaleDelayMs: number;
  /** Largest purchase per transaction, in basis points of the units for sale (1..10_000). */
  maxBuyBps: number;
  /**
   * The sale is released linearly over this many ms from its opening: at any
   * time at most the elapsed share of it can have been sold in total.
   */
  saleRampMs: number;
};

/**
 * Throws unless the floors guarantee something and can be met, as the
 * `launch` policy requires: a whole share in `(0, 10_000]` bps, and whole,
 * positive minimum vesting (ms), minimum raise (lovelace), sale delay (ms)
 * and release ramp (ms), and a whole purchase cap in `[1, 10_000]` bps. The
 * policy rejects every launch of a launchpad with other floors.
 */
export function assertValidFloors(floors: LaunchFloors): void {
  const { minLockedBps, minVestingMs, minRaise, minSaleDelayMs, maxBuyBps, saleRampMs } = floors;
  const bps = Number(BPS_DENOMINATOR);
  const whole = [minLockedBps, minVestingMs, minRaise, minSaleDelayMs, maxBuyBps, saleRampMs].every(
    (n) => Number.isSafeInteger(n),
  );
  if (
    !(
      whole &&
      minLockedBps > 0 &&
      minLockedBps <= bps &&
      minVestingMs > 0 &&
      minRaise > 0 &&
      minSaleDelayMs > 0 &&
      maxBuyBps >= 1 &&
      maxBuyBps <= bps &&
      saleRampMs > 0
    )
  ) {
    throw new Error(
      `Invalid floors: need whole numbers with 0 < minLockedBps <= ${bps}, minVestingMs > 0, ` +
        `minRaise > 0, minSaleDelayMs > 0, 1 <= maxBuyBps <= ${bps} and saleRampMs > 0; got ` +
        `${minLockedBps} bps, ${minVestingMs} ms, ${minRaise} lovelace, ${minSaleDelayMs} ms, ` +
        `${maxBuyBps} bps and ${saleRampMs} ms`,
    );
  }
}

/**
 * The weakest floors a launchpad on a public network should have. The
 * `launch` policy accepts any positive value, but a 1 ms vesting, ramp or
 * delay, or a 1 lovelace raise, makes its guarantees meaningless; the floors
 * are immutable and part of every policy id, so a weak deployment cannot be
 * fixed later. Devnet tests use shorter floors on purpose.
 */
export const MIN_PUBLIC_FLOORS = {
  /** One day. */
  minVestingMs: 86_400_000,
  /** One day. */
  saleRampMs: 86_400_000,
  /** Five minutes. */
  minSaleDelayMs: 300_000,
  /** 100 ADA. */
  minRaise: 100_000_000,
} as const;

/**
 * The floors below `MIN_PUBLIC_FLOORS`, each with what it is and what it
 * should be at least, in plain words. Empty when none is.
 */
export function weakFloors(floors: LaunchFloors): string[] {
  const weak: string[] = [];
  const check = (key: keyof typeof MIN_PUBLIC_FLOORS, what: string, unit: string) => {
    if (floors[key] < MIN_PUBLIC_FLOORS[key]) {
      weak.push(`${what} is ${floors[key]} ${unit}, below ${MIN_PUBLIC_FLOORS[key]} ${unit}`);
    }
  };
  check("minVestingMs", "min_vesting_ms", "ms");
  check("saleRampMs", "sale_ramp_ms", "ms");
  check("minSaleDelayMs", "min_sale_delay_ms", "ms");
  check("minRaise", "min_raise", "lovelace");
  return weak;
}

/**
 * Throws for floors `weakFloors` finds weak when deploying to a public
 * network (`network` "preprod" or "mainnet", not a local devnet), unless
 * `allowWeak`. A devnet, or preview, takes any valid floors.
 */
export function assertDeployableFloors(
  floors: LaunchFloors,
  target: { network: string; devnet: boolean },
  allowWeak = false,
): void {
  if (allowWeak || target.devnet || !(target.network === "preprod" || target.network === "mainnet")) {
    return;
  }
  const weak = weakFloors(floors);
  if (weak.length > 0) {
    throw new Error(
      `Refusing to deploy weak floors on ${target.network}: ${weak.join("; ")}. The floors are ` +
        "immutable and part of every policy id, so a launchpad deployed with them guarantees " +
        "almost nothing. Raise them, or pass --allow-weak-floors to deploy anyway.",
    );
  }
}

/**
 * A launchpad: the Settings instance its policies read, its floors, and the
 * hash of the `sale` validator its launches open their sales at. Everything
 * needed to derive a launch policy id besides the one-shot UTxO. Persist it
 * (see `saveDeployment` in ./node.ts).
 */
export type LaunchpadDeployment = {
  settings: SettingsDeployment;
  floors: LaunchFloors;
  /**
   * Script hash of the `sale` validator applied to `VESTING_HASH` (see
   * `saleValidator`), as the deployment's launches are parameterised with it.
   * Anyone can recompute it from the published blueprint.
   */
  saleHash: string;
};

/** A reference to a UTxO. */
export type OutRef = { txHash: string; outputIndex: number };

/**
 * The parameters of the `launch` validator, in the order it takes them. The
 * one place the list is written down: `launchPolicy` applies them by these
 * names, and a unit test checks them against the bundled blueprint.
 */
export const LAUNCH_PARAMETERS = [
  "settings_policy",
  "settings_token_name",
  "vesting_hash",
  "sale_hash",
  "min_locked_bps",
  "min_vesting_ms",
  "min_raise",
  "min_sale_delay_ms",
  "max_buy_bps",
  "sale_ramp_ms",
  "utxo_ref",
] as const;

/**
 * The `launch` policy of the launchpad (`settings`, `floors`, `saleHash`)
 * bound to the one-shot UTxO `utxoRef`, and its policy id. Pure: a verifier
 * recomputes a token's policy id with it from the launch transaction's
 * inputs. `saleHash` defaults to this build's `sale` validator.
 */
export function launchPolicy(
  settings: Pick<SettingsRef, "policyId" | "tokenName">,
  floors: LaunchFloors,
  utxoRef: OutRef,
  saleHash: string = saleValidator().hash,
): { script: PlutusScript; policyId: string } {
  const params: Record<(typeof LAUNCH_PARAMETERS)[number], Data> = {
    settings_policy: settings.policyId,
    settings_token_name: settings.tokenName,
    vesting_hash: VESTING_HASH,
    sale_hash: saleHash,
    min_locked_bps: BigInt(floors.minLockedBps),
    min_vesting_ms: BigInt(floors.minVestingMs),
    min_raise: BigInt(floors.minRaise),
    min_sale_delay_ms: BigInt(floors.minSaleDelayMs),
    max_buy_bps: BigInt(floors.maxBuyBps),
    sale_ramp_ms: BigInt(floors.saleRampMs),
    utxo_ref: mConStr0([utxoRef.txHash, utxoRef.outputIndex]),
  };
  const code = applyParamsToScript(
    getBundledValidator(),
    LAUNCH_PARAMETERS.map((name) => params[name]),
  );
  return {
    script: { code, version: LANGUAGE_VERSION },
    policyId: resolveScriptHash(code, LANGUAGE_VERSION),
  };
}

/**
 * Throws unless `saleHash` is this build's `sale` validator: a launch opens
 * its sale at the bundled validator's address, which the policy only accepts
 * when its `sale_hash` parameter is that hash.
 */
export function assertBundledSale(saleHash: string): void {
  const bundled = saleValidator().hash;
  if (saleHash !== bundled) {
    throw new Error(
      `The deployment's sale validator (${saleHash}) is not this build's (${bundled}). ` +
        "Use the off-chain build the launchpad was deployed with, or deploy a new one.",
    );
  }
}

/** What a launcher chooses for a new token. */
export type LaunchInput = {
  /** Asset name, as text (UTF-8). */
  tokenName: string;
  /** The whole supply, minted once. */
  supply: bigint;
  /** How much of the supply to lock in vesting. The rest goes to the public sale. */
  locked: bigint;
  /** How long the lock vests for, in ms, from the end of the validity range. */
  vestingMs: number;
  /**
   * Who claims the lock as it vests. It is also the lock's `locker`, the only
   * one who can recover what is left unclaimed once vesting has ended, and the
   * sale's beneficiary: it claims the proceeds as they vest and closes the sale.
   */
  beneficiary: Credential;
  /**
   * Sale price, in lovelace per unit of the token. Must be positive unless the
   * lock takes the whole supply (then there is no sale), and selling out must
   * raise at least the launchpad's `minRaise`: `price * (supply - locked) >=
   * minRaise`.
   */
  price: bigint;
  /**
   * How long after the end of the launch's validity range the sale opens, in
   * ms. At least the launchpad's `minSaleDelayMs`, which is the default.
   */
  saleDelayMs?: number;
  /**
   * How long every purchase's proceeds vest, in ms, from the purchase. At
   * least the launchpad's `minVestingMs`; by default the lock's `vestingMs`.
   */
  proceedsDuration?: number;
  /**
   * When the beneficiary may close the sale and take back the unsold units
   * (POSIX ms). No earlier than the lock's end, which is the default.
   */
  closeAfter?: number;
};

export type LaunchTokenParams = LaunchInput & {
  /** The launchpad's Settings instance. */
  settings: SettingsRef;
  floors: LaunchFloors;
  /** The UTxO the launch spends, which makes the policy one-shot. */
  seed: UTxO;
  /** The Settings UTxO, read as a reference input. */
  settingsUtxo: UTxO;
  /**
   * The launch fee, the treasury it goes to, and the sale fee, as the
   * Settings UTxO holds them. The sale copies the treasury and its fee.
   */
  launchFee: bigint;
  treasury: string;
  saleFeeBps: number;
  /** Upper bound of the validity range (POSIX ms); vesting starts there. */
  validUntil: number;
  /** Network id of the script addresses: 0 for test networks, 1 for mainnet. */
  networkId: number;
};

/** The sale terms a launch would open, before its policy id is known. */
export type SaleTerms = Omit<SaleDatum, "policyId" | "assetName">;

/**
 * The terms of the sale a launch opens with `rest = supply - locked` units
 * (see `LaunchInput` for the defaults), or undefined when the lock takes the
 * whole supply. Throws, before anything is built, for terms the `launch`
 * policy would reject: no positive price, a raise below `minRaise`, a sale too
 * small for one unit per purchase at `maxBuyBps`, an opening sooner than
 * `minSaleDelayMs` after `validUntil`, a proceeds duration below
 * `minVestingMs`, or a close before the lock's end.
 */
export function saleTerms(
  input: LaunchInput,
  floors: LaunchFloors,
  validUntil: number,
  settings: { saleFeeBps: number; treasury: string },
): SaleTerms | undefined {
  const rest = input.supply - input.locked;
  if (rest <= 0n) return undefined;
  if (input.price <= 0n) {
    throw new Error(`The sale needs a positive price in lovelace per unit, got ${input.price}`);
  }
  const raise = input.price * rest;
  if (raise < BigInt(floors.minRaise)) {
    throw new Error(
      `Selling out the ${rest} units on sale at ${input.price} lovelace each raises ${raise} lovelace, ` +
        `below the launchpad's minimum raise of ${floors.minRaise} lovelace. Raise the price or the units on sale.`,
    );
  }
  if (rest * BigInt(floors.maxBuyBps) < BPS_DENOMINATOR) {
    throw new Error(
      `The launchpad caps a purchase at ${floors.maxBuyBps} bps of the sale; ${rest} units on sale ` +
        "leave less than one unit per purchase. Put more units on sale.",
    );
  }
  const saleDelayMs = input.saleDelayMs ?? floors.minSaleDelayMs;
  if (!(Number.isSafeInteger(saleDelayMs) && saleDelayMs >= floors.minSaleDelayMs)) {
    throw new Error(
      `The sale must open at least ${floors.minSaleDelayMs} ms after the launch, got ${saleDelayMs} ms`,
    );
  }
  const proceedsDuration = input.proceedsDuration ?? input.vestingMs;
  if (
    !(
      Number.isSafeInteger(proceedsDuration) &&
      proceedsDuration >= floors.minVestingMs &&
      proceedsDuration > 0
    )
  ) {
    throw new Error(
      `The proceeds must vest for at least ${floors.minVestingMs} ms, got ${proceedsDuration} ms`,
    );
  }
  const endTime = validUntil + input.vestingMs;
  const closeAfter = input.closeAfter ?? endTime;
  if (!(Number.isSafeInteger(closeAfter) && closeAfter >= endTime)) {
    throw new Error(
      `The sale may close no earlier than the lock's end (${new Date(endTime).toISOString()}), ` +
        `got ${closeAfter}`,
    );
  }
  return {
    price: input.price,
    forSale: rest,
    maxBuyBps: floors.maxBuyBps,
    saleRampMs: floors.saleRampMs,
    saleStart: validUntil + saleDelayMs,
    beneficiary: input.beneficiary,
    proceedsDuration,
    closeAfter,
    feeBps: settings.saleFeeBps,
    treasury: settings.treasury,
  };
}

/**
 * The parts of a launch transaction: spend the seed, mint the supply under the
 * seed's `launch` policy, lock `locked` of it at the vesting script, put the
 * rest (if any) up for sale at the `sale` script (see `saleTerms`), pay the
 * fee tagged with the policy id, and read the Settings UTxO. The validity
 * range ends at `validUntil`, where the vesting schedule starts, so the policy
 * sees a schedule that cannot have started before the launch; the sale opens
 * `saleDelayMs` later. No token goes to the payer. Throws for floors
 * `assertValidFloors` refuses, a treasury at the sale script
 * (`assertValidTreasury`), a lock outside `(0, supply]`, or sale terms
 * `saleTerms` refuses.
 */
export function launchTokenParts(p: LaunchTokenParams): {
  parts: PartEntry[];
  policyId: string;
} {
  assertValidFloors(p.floors);
  assertValidTreasury(p.treasury, saleValidator().hash);
  if (!(p.locked > 0n && p.locked <= p.supply)) {
    throw new Error(`Lock between 1 and the supply (${p.supply}), got ${p.locked}`);
  }
  const rest = p.supply - p.locked;
  const terms = saleTerms(p, p.floors, p.validUntil, p);
  const { script, policyId } = launchPolicy(p.settings, p.floors, p.seed.input);
  const assetName = stringToHex(p.tokenName);
  const endTime = p.validUntil + p.vestingMs;
  const sale: SaleDatum | undefined = terms && { policyId, assetName, ...terms };
  const parts = [
    spend.pubKey({ utxo: p.seed, label: "seed" }),
    mint.plutus({
      script,
      redeemer: { data: mConStr0([]) },
      assets: { [assetName]: p.supply },
      label: "launch",
    }),
    // The lock holds the token only; the builder adds the min-ada it needs.
    lockParts({
      datum: {
        beneficiary: p.beneficiary,
        locker: p.beneficiary,
        vesting: [{ policyId, assetName, total: p.locked }],
        startTime: p.validUntil,
        endTime,
        recoveryTime: endTime + 1,
      },
      networkId: p.networkId,
      minUtxoLovelace: 0n,
    }),
    // The sale holds the rest of the supply; the builder adds its min-ada.
    sale !== undefined &&
      output({
        address: saleAddress(p.networkId),
        value: [{ unit: policyId + assetName, quantity: rest.toString() }],
        datum: { type: "inline", data: saleDatumToData(sale) },
        label: "sale",
      }),
    output({
      address: p.treasury,
      value: { lovelace: p.launchFee },
      datum: { type: "inline", data: policyId },
      label: "fee",
    }),
    referenceInput({ utxo: p.settingsUtxo, label: "settings" }),
    validity({ until: p.validUntil, label: "validity" }),
  ];
  return { parts, policyId };
}

/** Decode a vesting UTxO's inline datum (the inverse of `vestingDatumToData`). */
export function decodeVestingDatum(datumCbor: string): VestingDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [beneficiary, locker, vesting, start, end, recovery] = json.fields ?? [];
  if (vesting?.list === undefined) throw new Error("Not a vesting datum");
  return {
    beneficiary: decodeCredential(beneficiary),
    locker: decodeCredential(locker),
    vesting: vesting.list.map((asset) => {
      const [policyId, assetName, total] = asset.fields ?? [];
      if (policyId?.bytes === undefined || assetName?.bytes === undefined) {
        throw new Error("Not a vesting datum");
      }
      return {
        policyId: policyId.bytes,
        assetName: assetName.bytes,
        total: decodeInt(total, "vesting datum"),
      };
    }),
    startTime: Number(decodeInt(start, "vesting datum")),
    endTime: Number(decodeInt(end, "vesting datum")),
    recoveryTime: Number(decodeInt(recovery, "vesting datum")),
  };
}

/**
 * The parts of a claim of what `lockUtxo` has vested by `validFrom`, with the
 * library's `claimParts`: a team lock of tokens or a sale's ada proceeds lock.
 * The remainder stays locked under the same datum, at the same address. A
 * remainder of tokens gets its min-ada from the builder (no lovelace given); a
 * remainder of ada must itself cover the min-UTxO, so the library raises it to
 * that floor, which the vesting contract allows. The vested part goes to the
 * payer, who must be the beneficiary.
 */
export function claimLockParts(p: {
  lockUtxo: UTxO;
  validFrom: number;
  coinsPerUtxoSize: number;
  authorizer?: ScriptAuthorizer;
}): PartEntry[] {
  const datum = decodeVestingDatum(p.lockUtxo.output.plutusData!);
  const adaOnly = datum.vesting.every((a) => a.policyId === "" && a.assetName === "");
  const minUtxoLovelace = adaOnly
    ? minCoin(
        output({
          address: p.lockUtxo.output.address,
          value: [],
          datum: { type: "inline", data: vestingDatumToData(datum) },
        }),
        { coinsPerUtxoSize: p.coinsPerUtxoSize },
      )
    : 0n;
  return claimParts({
    vestingUtxo: p.lockUtxo,
    datum,
    validFrom: p.validFrom,
    minUtxoLovelace,
    authorizer: p.authorizer,
  });
}

/** A vesting datum, or undefined for a UTxO with none or another shape. */
export function tryVestingDatum(utxo: UTxO): VestingDatum | undefined {
  if (utxo.output.plutusData === undefined) return undefined;
  try {
    return decodeVestingDatum(utxo.output.plutusData);
  } catch {
    return undefined;
  }
}

export type LaunchpadInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: LaunchpadProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  /** The launchpad's Settings instance. */
  settings: SettingsRef;
  floors: LaunchFloors;
  /**
   * The deployment's `sale` validator hash. When given, it must be this
   * build's (`assertBundledSale`); launches always use this build's.
   */
  saleHash?: string;
  /**
   * Where a sale is looked up by policy id (Blockfrost paths
   * `assets/policy/{id}`, `assets/{unit}/history`, `txs/{hash}/utxos`). The
   * provider by default.
   */
  chain?: ChainReader;
};

/** A live sale: its UTxO, its decoded terms, and how it was opened. */
export type SaleState = { utxo: UTxO; datum: SaleDatum; minted?: MintedSale };

/**
 * Launch tokens through a launchpad, claim their vested locks, and buy from,
 * claim the proceeds of, and close their sales.
 */
export class Launchpad {
  private readonly input: LaunchpadInput;
  readonly networkId: number;
  private readonly builder: TxBuilder;

  constructor(input: LaunchpadInput) {
    if (input.saleHash !== undefined) assertBundledSale(input.saleHash);
    this.input = input;
    this.networkId = networkConfig(input.network).networkId;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /**
   * Build a launch transaction (see `launchTokenParts`), valid until `now`
   * (default: the chain's) plus `LAUNCH_TTL_MS`. The seed is one of the
   * wallet's UTxOs; the fees and treasury are read from the Settings UTxO.
   * Returns the built, UNSIGNED transaction (`await built.sign()` then
   * `await built.submit()`) and the new token's policy id. The build fails
   * script evaluation when the policy rejects the launch.
   */
  launch = async (
    input: LaunchInput,
    now?: number,
  ): Promise<{ built: BuiltTx; policyId: string }> => {
    const validUntil = (now ?? (await chainTime(this.input.provider))) + LAUNCH_TTL_MS;
    const settingsUtxo = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.input.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    const { current } = decodeSettings(settingsUtxo.output.plutusData!, this.networkId).state;
    const { utxos } = await this.builder.readPayer(this.input.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");

    const { parts, policyId } = launchTokenParts({
      ...input,
      settings: this.input.settings,
      floors: this.input.floors,
      seed: toMeshUtxo(seed),
      settingsUtxo,
      launchFee: current.launchFee,
      treasury: current.treasury,
      saleFeeBps: current.saleFeeBps,
      validUntil,
      networkId: this.networkId,
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, policyId };
  };

  /**
   * The vesting UTxO produced by transaction `txHash` (a launch, a claim that
   * left a remainder, or a purchase's proceeds lock), or undefined if it has
   * none. Any stake credential.
   */
  getLockUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.input.provider.fetchUTxOs(txHash);
    return utxos.find((u) => isVestingAddress(u.output.address));
  };

  /**
   * Build the transaction that claims what `lockUtxo` has vested by `now`
   * (default: the chain's), with the library's `claimParts`: a team lock of
   * tokens or a sale's ada proceeds lock. The remainder stays locked under the
   * same datum, at the same address. The wallet must be the beneficiary.
   * Returns the built, UNSIGNED transaction.
   */
  claim = async (lockUtxo: UTxO, now?: number): Promise<BuiltTx> => {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { coinsPerUtxoSize } = (await this.builder.chain()).params;
    const parts = claimLockParts({ lockUtxo, validFrom, coinsPerUtxoSize });
    return this.builder.build(parts, { payer: this.input.wallet });
  };

  /**
   * The genuine live sale of `policyId` (see `findSaleUtxo`), or undefined
   * when the token opened no sale or it is sold out or closed. This does not
   * check that the token is a launch of this launchpad: `verifyLaunch` does.
   */
  findSale = async (policyId: string): Promise<SaleState | undefined> => {
    const found = await findSaleUtxo(
      this.input.chain ?? this.input.provider,
      policyId,
      this.networkId,
      this.input.saleHash,
    );
    return found && { utxo: found.utxo, datum: found.minted.datum, minted: found.minted };
  };

  /**
   * The sale UTxO produced by transaction `txHash` (a launch or a purchase),
   * or undefined if it has none.
   */
  getSaleUtxo = async (txHash: string): Promise<SaleState | undefined> => {
    const saleHash = saleValidator().hash;
    const utxos = await this.input.provider.fetchUTxOs(txHash);
    const utxo = utxos.find(
      (u) => scriptHashOf(u.output.address) === saleHash && u.output.plutusData !== undefined,
    );
    return utxo && { utxo, datum: decodeSaleDatum(utxo.output.plutusData!, this.networkId) };
  };

  /** A sale given by policy id (its genuine live sale) or by its UTxO. */
  private saleOf = async (target: string | UTxO): Promise<SaleState> => {
    if (typeof target !== "string") {
      if (target.output.plutusData === undefined) throw new Error("Not a sale UTxO: no datum");
      return { utxo: target, datum: decodeSaleDatum(target.output.plutusData, this.networkId) };
    }
    const sale = await this.findSale(target);
    if (sale === undefined) {
      throw new Error(`No live sale for policy ${target}: none was opened, or it is sold out or closed.`);
    }
    return sale;
  };

  /**
   * Build a purchase of `amount` units from a sale, given by the token's
   * policy id or by the sale UTxO itself (see `buyParts`), valid from `now`
   * (default: the chain's) for `ttlMs` (default `BUY_TTL_MS`). The wallet pays
   * the proceeds lock, the fee and the transaction fee, and receives the
   * units. Throws before the sale opens, naming the opening time, for an
   * amount above the per-purchase cap, and for one beyond what the release
   * ramp has let out and is unsold at `now` (naming when the next unit is
   * released; see `releasedNow`). Returns the built, UNSIGNED
   * transaction, what it pays, when its proceeds vest, and the sale it
   * spends. Check the token with `verifyLaunch` before buying.
   */
  buy = async (
    target: string | UTxO,
    amount: bigint,
    options: { now?: number; ttlMs?: number } = {},
  ): Promise<{
    built: BuiltTx;
    quote: PurchaseQuote;
    schedule: PurchaseSchedule;
    sale: SaleState;
  }> => {
    const sale = await this.saleOf(target);
    const now = options.now ?? (await chainTime(this.input.provider));
    if (now < sale.datum.saleStart) {
      throw new Error(
        `The sale opens at ${new Date(sale.datum.saleStart).toISOString()} ` +
          `(it is ${new Date(now).toISOString()} on chain). Buy at or after the opening time.`,
      );
    }
    const { params } = await this.builder.chain();
    const { parts, quote, schedule } = buyParts({
      saleUtxo: sale.utxo,
      sale: sale.datum,
      amount,
      coinsPerUtxoSize: params.coinsPerUtxoSize,
      network: this.input.network,
      validFrom: now,
      validUntil: now + (options.ttlMs ?? BUY_TTL_MS),
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, quote, schedule, sale };
  };

  /**
   * The sale `policyId`'s mint transaction opened (see `findMintedSale`),
   * whether or not it is still live, or undefined when it opened none.
   */
  getMintedSale = async (policyId: string): Promise<MintedSale | undefined> =>
    findMintedSale(
      this.input.chain ?? this.input.provider,
      policyId,
      this.networkId,
      this.input.saleHash,
    );

  /**
   * The proceeds locks of a sale still at the vesting script: ada only, for
   * its beneficiary, vesting over its proceeds duration, at the vesting
   * address with the stake credential of the sale's `address`. Claim each with
   * `claim`. Another sale with the same beneficiary and proceeds duration
   * locks at the same address under the same shape; tell them apart by the
   * transaction that created each lock if that matters.
   */
  getProceedsLocks = async (sale: { address: string; datum: SaleDatum }): Promise<UTxO[]> => {
    const utxos = await this.input.provider.fetchAddressUTxOs(proceedsAddress(sale.address));
    return utxos.filter((u) => {
      const datum = tryVestingDatum(u);
      return datum !== undefined && isProceedsLockDatum(datum, sale.datum);
    });
  };

  /**
   * Build the transaction that closes a sale (see `closeParts`), given by
   * policy id or by its UTxO, valid from `now` (default: the chain's). The
   * wallet must be the beneficiary; it receives the unsold tokens and the
   * sale's ada. Throws at or before `closeAfter`, when the validator would
   * reject it. Returns the built, UNSIGNED transaction.
   */
  close = async (
    target: string | UTxO,
    now?: number,
    authorizer?: ScriptAuthorizer,
  ): Promise<{ built: BuiltTx; sale: SaleState }> => {
    const sale = await this.saleOf(target);
    const validFrom = now ?? (await chainTime(this.input.provider));
    if (validFrom <= sale.datum.closeAfter) {
      throw new Error(
        `The sale can only be closed after ${new Date(sale.datum.closeAfter).toISOString()}.`,
      );
    }
    const parts = closeParts({ saleUtxo: sale.utxo, sale: sale.datum, validFrom, authorizer });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, sale };
  };
}

/** The payment script hash of a bech32 address, or "" for a key address. */
function scriptHashOf(address: string): string {
  if (!address.startsWith("addr")) return "";
  try {
    return deserializeAddress(address).scriptHash;
  } catch {
    return "";
  }
}

/** Is `address` at the contracts-library vesting script, with any stake credential? */
export function isVestingAddress(address: string): boolean {
  return scriptHashOf(address) === VESTING_HASH;
}

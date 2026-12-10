import {
  type Asset,
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  mConStr1,
  minCoin,
  output,
  type NetworkInput,
  type PartEntry,
  scriptAddress,
  serializeAddressObj,
  serializePlutusScript,
  slotAt,
  spend,
  timeAt,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  addressToData,
  authorizationParts,
  type Credential,
  credentialToData,
  type ScriptAuthorizer,
  type VestingDatum,
  vestingDatumToData,
} from "@contracts-library/meshjs";

import {
  BPS_DENOMINATOR,
  type ChainReader,
  type ChainTxUtxos,
  constrIndex,
  decodeCredential,
  decodeInt,
  decodeSafeInt,
  findMintTx,
  type PlutusJson,
  plutusKey,
  quantityOf,
  saleValidator,
  VESTING_HASH,
} from "./core.js";

// Off-chain bindings for the rugproof `sale` validator (../../spec/sale.md):
// the part of a launched token's supply that the team does not lock is sold
// from one script UTxO at a fixed price, and the ada every buyer pays is locked
// in the contracts-library linear vesting contract for the team.
//
// Everything here is pure (no provider), so a frontend or a test can build the
// transaction parts and evaluate them offline. `Launchpad` in ./contract.ts
// wires them to a provider and a wallet.

/** The immutable terms of a sale: `SaleDatum` on chain. */
export type SaleDatum = {
  /** Policy id of the token on sale. */
  policyId: string;
  /** Asset name of the token on sale, hex. */
  assetName: string;
  /** Lovelace per unit of the token. */
  price: bigint;
  /** Units put up for sale at launch: the supply less the team lock. */
  forSale: bigint;
  /** Largest purchase per transaction, in basis points of `forSale`. */
  maxBuyBps: number;
  /**
   * The sale is released linearly over this many ms from `saleStart`: at any
   * time at most the elapsed share of `forSale` can have been sold in total.
   */
  saleRampMs: number;
  /** No purchase before this time (POSIX ms). */
  saleStart: number;
  /** Receives the proceeds (through vesting) and may close the sale. */
  beneficiary: Credential;
  /** Every purchase's proceeds vest over exactly this many ms, from the purchase. */
  proceedsDuration: number;
  /** The sale may be closed only after this time (POSIX ms). */
  closeAfter: number;
  /** Fee on every purchase, in basis points of its cost, paid on top. */
  feeBps: number;
  /** Bech32 address the purchase fee goes to. */
  treasury: string;
};

/**
 * The fields of the on-chain `SaleDatum` (`Constr 0`), in order. The one
 * place the layout is written down: `saleDatumToData` and `decodeSaleDatum`
 * encode and decode by these names, and a unit test checks them against the
 * bundled blueprint.
 */
export const SALE_DATUM_FIELDS = [
  "policy_id",
  "asset_name",
  "price",
  "for_sale",
  "max_buy_bps",
  "sale_ramp_ms",
  "sale_start",
  "beneficiary",
  "proceeds_duration",
  "close_after",
  "fee_bps",
  "treasury",
] as const;

type SaleDatumField = (typeof SALE_DATUM_FIELDS)[number];

/** `SaleDatum` as Plutus data: `Constr 0` of `SALE_DATUM_FIELDS`. */
export function saleDatumToData(d: SaleDatum): Data {
  const fields: Record<SaleDatumField, Data> = {
    policy_id: d.policyId,
    asset_name: d.assetName,
    price: d.price,
    for_sale: d.forSale,
    max_buy_bps: d.maxBuyBps,
    sale_ramp_ms: d.saleRampMs,
    sale_start: d.saleStart,
    beneficiary: credentialToData(d.beneficiary),
    proceeds_duration: d.proceedsDuration,
    close_after: d.closeAfter,
    fee_bps: d.feeBps,
    treasury: addressToData(d.treasury),
  };
  return mConStr0(SALE_DATUM_FIELDS.map((name) => fields[name]));
}

/**
 * Decode a sale UTxO's inline datum (the inverse of `saleDatumToData`).
 * `networkId` is the network of the treasury address, which the on-chain
 * value does not carry. Throws for data of another shape, including the
 * datum of an earlier sale validator with other fields.
 */
export function decodeSaleDatum(datumCbor: string, networkId: number): SaleDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const list = json.fields ?? [];
  if (constrIndex(json) !== 0 || list.length !== SALE_DATUM_FIELDS.length) {
    throw new Error("Not a sale datum");
  }
  const f = Object.fromEntries(SALE_DATUM_FIELDS.map((name, i) => [name, list[i]])) as Record<
    SaleDatumField,
    PlutusJson | undefined
  >;
  if (
    f.policy_id?.bytes === undefined ||
    f.asset_name?.bytes === undefined ||
    constrIndex(f.treasury) !== 0
  ) {
    throw new Error("Not a sale datum");
  }
  return {
    policyId: f.policy_id.bytes,
    assetName: f.asset_name.bytes,
    price: decodeInt(f.price, "sale datum"),
    forSale: decodeInt(f.for_sale, "sale datum"),
    maxBuyBps: decodeSafeInt(f.max_buy_bps, "sale datum"),
    saleRampMs: decodeSafeInt(f.sale_ramp_ms, "sale datum"),
    saleStart: decodeSafeInt(f.sale_start, "sale datum"),
    beneficiary: decodeCredential(f.beneficiary),
    proceedsDuration: decodeSafeInt(f.proceeds_duration, "sale datum"),
    closeAfter: decodeSafeInt(f.close_after, "sale datum"),
    feeBps: decodeSafeInt(f.fee_bps, "sale datum"),
    treasury: serializeAddressObj(f.treasury as never, networkId),
  };
}

/**
 * The sale datum a launch writes: the token, the price, the units for sale,
 * the launchpad's purchase cap and release ramp, the opening time, the team lock's
 * beneficiary, how long every purchase's proceeds vest, when the sale may be
 * closed, and the launchpad's sale fee and treasury from Settings.
 */
export function openSaleDatum(p: {
  policyId: string;
  assetName: string;
  price: bigint;
  /** The supply less the team lock. */
  forSale: bigint;
  /** The launchpad's `maxBuyBps`. */
  maxBuyBps: number;
  /** The launchpad's `saleRampMs`. */
  saleRampMs: number;
  /** Opening time (POSIX ms). */
  saleStart: number;
  /** The team lock's beneficiary. */
  beneficiary: Credential;
  /** Proceeds vesting duration (ms), from each purchase. */
  proceedsDuration: number;
  /** Close time (POSIX ms), no earlier than the team lock's end. */
  closeAfter: number;
  /** Settings `sale_fee_bps` and `treasury`. */
  saleFeeBps: number;
  treasury: string;
}): SaleDatum {
  return {
    policyId: p.policyId,
    assetName: p.assetName,
    price: p.price,
    forSale: p.forSale,
    maxBuyBps: p.maxBuyBps,
    saleRampMs: p.saleRampMs,
    saleStart: p.saleStart,
    beneficiary: p.beneficiary,
    proceedsDuration: p.proceedsDuration,
    closeAfter: p.closeAfter,
    feeBps: p.saleFeeBps,
    treasury: p.treasury,
  };
}

/** The sale datum of a UTxO, or undefined when it holds none or another shape. */
export function trySaleDatum(utxo: UTxO, networkId: number): SaleDatum | undefined {
  if (utxo.output.plutusData === undefined) return undefined;
  try {
    return decodeSaleDatum(utxo.output.plutusData, networkId);
  } catch {
    return undefined;
  }
}

/** The `Buy { amount }` redeemer: `Constr 0 [amount]`. */
export function buyRedeemer(amount: bigint): Data {
  return mConStr0([amount]);
}

/** The `Close` redeemer: `Constr 1 []`. */
export function closeRedeemer(): Data {
  return mConStr1([]);
}

/** The asset unit (policy id + asset name) of the token a sale sells. */
export function saleUnit(sale: Pick<SaleDatum, "policyId" | "assetName">): string {
  return sale.policyId + sale.assetName;
}

/** Network id of a Shelley bech32 address. */
function networkIdOf(address: string): number {
  return address.startsWith("addr_test") ? 0 : 1;
}

/** The stake credential of a bech32 address, or undefined for none. */
export function stakeCredentialOf(address: string): Credential | undefined {
  const { stakeCredentialHash, stakeScriptCredentialHash } = deserializeAddress(address);
  if (stakeScriptCredentialHash) return { kind: "script", hash: stakeScriptCredentialHash };
  if (stakeCredentialHash) return { kind: "key", hash: stakeCredentialHash };
  return undefined;
}

/**
 * The address of the `sale` script on network `networkId` (0 for test
 * networks, 1 for mainnet), with no stake credential unless one is given.
 */
export function saleAddress(networkId: number, stake?: Credential): string {
  return serializePlutusScript(
    saleValidator().script,
    stake?.hash,
    networkId,
    stake?.kind === "script",
  ).address;
}

/**
 * Where the proceeds of a purchase from the sale at `saleAddr` must be locked:
 * the contracts-library vesting script, with the sale UTxO's stake credential
 * (the `sale` validator requires that exact address).
 */
export function proceedsAddress(saleAddr: string): string {
  const stake = stakeCredentialOf(saleAddr);
  return serializeAddressObj(
    scriptAddress(VESTING_HASH, stake?.hash, stake?.kind === "script"),
    networkIdOf(saleAddr),
  );
}

/** The cost of `amount` units at the sale's price, in lovelace. */
export function purchaseCost(sale: Pick<SaleDatum, "price">, amount: bigint): bigint {
  return amount * sale.price;
}

/**
 * The launchpad's fee on a purchase that costs `cost`: `cost * feeBps /
 * 10_000`, rounded up, as the `sale` validator requires.
 */
export function saleFee(cost: bigint, feeBps: number): bigint {
  const product = cost * BigInt(feeBps);
  return (product + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
}

/**
 * The most units one purchase may take: `max_buy_bps` of the units put up for
 * sale, rounded down (the `sale` validator checks `amount * 10_000 <=
 * for_sale * max_buy_bps`).
 */
export function maxPurchase(sale: Pick<SaleDatum, "forSale" | "maxBuyBps">): bigint {
  return (sale.forSale * BigInt(sale.maxBuyBps)) / BPS_DENOMINATOR;
}

/** How much of a sale the release ramp has let out at a time, and what is buyable then. */
export type ReleaseState = {
  /**
   * Units the ramp has released by then, sold or not: `floor(forSale * (now -
   * saleStart) / saleRampMs)`, between 0 and `forSale`.
   */
  released: bigint;
  /** Units sold since the launch: `forSale - remaining`. */
  sold: bigint;
  /**
   * The most one purchase may take then: what is released and not sold,
   * capped per purchase (`maxPurchase`) and by what is left. 0 before the
   * opening and while the ramp has released nothing new.
   */
  buyableNow: bigint;
  /**
   * When the next unit beyond those released and sold is released (POSIX
   * ms): the first time a purchase's lower bound lets one more unit be sold.
   * Null once the whole sale is released or sold.
   */
  nextUnitAt: number | null;
};

/**
 * The release ramp of a sale with `remaining` units left, at `nowMs` (POSIX
 * ms): the same arithmetic the `sale` validator checks, `sold_after *
 * sale_ramp_ms <= for_sale * (now_from - sale_start)`, in BigInt so it
 * cannot round or overflow. Pass a purchase's lower bound as the ledger shows
 * it to the script (the POSIX time of its first valid slot) to get exactly
 * what that purchase may take.
 */
export function releasedNow(
  sale: Pick<SaleDatum, "forSale" | "maxBuyBps" | "saleRampMs" | "saleStart">,
  remaining: bigint,
  nowMs: number,
): ReleaseState {
  const { forSale } = sale;
  const ramp = BigInt(sale.saleRampMs);
  const start = BigInt(sale.saleStart);
  const elapsed = BigInt(Math.floor(nowMs)) - start;
  let released = 0n;
  if (elapsed > 0n && ramp > 0n) {
    released = (forSale * elapsed) / ramp;
    if (released > forSale) released = forSale;
  }
  const sold = forSale - remaining;
  let buyableNow = released - sold;
  const cap = maxPurchase(sale);
  if (buyableNow > cap) buyableNow = cap;
  if (buyableNow > remaining) buyableNow = remaining;
  if (buyableNow < 0n) buyableNow = 0n;
  // The next unit: one more than what is released or sold, whichever is more.
  // It is released once forSale * (t - start) >= n * ramp.
  const next = (released > sold ? released : sold) + 1n;
  const nextUnitAt =
    next > forSale || forSale <= 0n || ramp <= 0n
      ? null
      : Number(start + (next * ramp + forSale - 1n) / forSale);
  return { released, sold, buyableNow, nextUnitAt };
}

/**
 * The vesting datum a purchase locks `total` lovelace under: ada only, for the
 * sale's beneficiary, who is also the locker (nobody else can ever recover
 * it), vesting over exactly the sale's proceeds duration from `startTime` (the
 * purchase's validity upper bound), recoverable only after it ends.
 */
export function proceedsLockDatum(
  sale: Pick<SaleDatum, "beneficiary" | "proceedsDuration">,
  total: bigint,
  startTime: number,
): VestingDatum {
  const endTime = startTime + sale.proceedsDuration;
  return {
    beneficiary: sale.beneficiary,
    locker: sale.beneficiary,
    vesting: [{ policyId: "", assetName: "", total }],
    startTime,
    endTime,
    recoveryTime: endTime + 1,
  };
}

/**
 * Is `datum` a proceeds lock of `sale` (any total, any start): ada only, for
 * its beneficiary, locked by it, over exactly its proceeds duration?
 */
export function isProceedsLockDatum(datum: VestingDatum, sale: SaleDatum): boolean {
  const [asset] = datum.vesting;
  const same = (a: Credential, b: Credential) => a.kind === b.kind && a.hash === b.hash;
  return (
    datum.vesting.length === 1 &&
    asset!.policyId === "" &&
    asset!.assetName === "" &&
    same(datum.beneficiary, sale.beneficiary) &&
    same(datum.locker, sale.beneficiary) &&
    datum.endTime - datum.startTime === sale.proceedsDuration &&
    datum.recoveryTime > datum.endTime
  );
}

/** The proceeds lock output holding exactly `total` lovelace. */
function proceedsOutput(sale: SaleDatum, saleAddr: string, total: bigint, startTime: number) {
  return output({
    address: proceedsAddress(saleAddr),
    value: [{ unit: "lovelace", quantity: total.toString() }],
    datum: {
      type: "inline",
      data: vestingDatumToData(proceedsLockDatum(sale, total, startTime)),
    },
    label: "proceeds",
  });
}

/**
 * The lovelace a purchase that costs `cost` locks: `cost`, or the proceeds
 * lock's min-UTxO when that is higher. The lock holds exactly this much and
 * its datum schedules all of it, so none of it is free at the first claim.
 * `startTime` is the lock's start (it sizes the datum).
 */
export function proceedsTotal(
  sale: SaleDatum,
  saleAddr: string,
  cost: bigint,
  coinsPerUtxoSize: number,
  startTime: number,
): bigint {
  // The datum carries the total, so raising it can grow the output: repeat
  // until the total covers the min-UTxO of the output that carries it.
  let total = cost;
  for (;;) {
    const needed = minCoin(proceedsOutput(sale, saleAddr, total, startTime), {
      coinsPerUtxoSize,
    });
    if (needed <= total) return total;
    total = needed;
  }
}

/** The fee output: lovelace to the treasury, tagged with the token's policy id. */
function feeOutput(sale: SaleDatum, lovelace: bigint) {
  return output({
    address: sale.treasury,
    value: [{ unit: "lovelace", quantity: lovelace.toString() }],
    datum: { type: "inline", data: sale.policyId },
    label: "fee",
  });
}

/**
 * The fee output's lovelace for a purchase that costs `cost`: the fee, or the
 * output's min-UTxO when that is higher. Zero when the sale charges no fee
 * (then no fee output is made).
 */
export function feeTotal(sale: SaleDatum, cost: bigint, coinsPerUtxoSize: number): bigint {
  const fee = saleFee(cost, sale.feeBps);
  if (sale.feeBps === 0) return 0n;
  const needed = minCoin(feeOutput(sale, fee), { coinsPerUtxoSize });
  return fee > needed ? fee : needed;
}

/**
 * The widest validity range a purchase may have, in ms (one day): the `sale`
 * validator requires the proceeds lock to start no later than this long after
 * the purchase's lower bound, and the builder starts it at the upper bound.
 */
export const MAX_BUY_VALIDITY_MS = 86_400_000;

/**
 * How long a purchase stays valid by default: a few minutes, enough for block
 * production and submission. Its proceeds start vesting when this window
 * closes.
 */
export const BUY_TTL_MS = 180_000;

export type BuyParams = {
  /** The sale UTxO being bought from, with its inline datum. */
  saleUtxo: UTxO;
  /** Its datum, decoded (`decodeSaleDatum`). */
  sale: SaleDatum;
  /** Units to buy. */
  amount: bigint;
  /** The protocol parameter the min-UTxO of the proceeds and fee outputs is computed with. */
  coinsPerUtxoSize: number;
  /**
   * The network the transaction is built for. Its slot clock turns the
   * validity bounds into slots, and the upper-bound slot back into the POSIX
   * time the ledger shows the script, where the proceeds start vesting.
   */
  network: NetworkInput;
  /**
   * POSIX ms the purchase is valid from: no earlier than the sale's opening
   * (`saleStart`), and no later than the chain's current time, or the node
   * rejects the transaction. Rounded up to a slot. The release ramp is
   * checked at that slot's POSIX time, as the ledger shows it to the script:
   * the chain's current slot time releases the most.
   */
  validFrom: number;
  /**
   * POSIX ms the purchase is valid until (default `validFrom + BUY_TTL_MS`),
   * at most `MAX_BUY_VALIDITY_MS` after `validFrom`. Rounded down to a slot.
   */
  validUntil?: number;
};

/** What a purchase pays, in lovelace. */
export type PurchaseQuote = {
  /** `amount * price`. */
  cost: bigint;
  /** Locked for the team: `cost`, raised to the lock's min-UTxO. */
  proceeds: bigint;
  /** To the treasury: the fee rounded up, raised to the output's min-UTxO (0 without a fee). */
  fee: bigint;
};

/** When a purchase is valid, and when its proceeds vest. */
export type PurchaseSchedule = {
  /** First slot the purchase is valid in, and its POSIX ms (the script's lower bound). */
  invalidBefore: number;
  validFrom: number;
  /** First slot it is no longer valid in, and its POSIX ms (the script's upper bound). */
  invalidHereafter: number;
  validUntil: number;
  /** The proceeds lock's schedule: from the upper bound, for the sale's proceeds duration. */
  startTime: number;
  endTime: number;
};

/** The quantity of `unit` a UTxO holds. */
function held(utxo: UTxO, unit: string): bigint {
  return utxo.output.amount
    .filter((a) => a.unit === unit)
    .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
}

const iso = (time: number) => new Date(time).toISOString();

/**
 * The validity range of a purchase and the schedule of its proceeds: the
 * lower bound at the first slot at or after `validFrom`, the upper bound at
 * the last slot at or before `validUntil`, and the proceeds vesting from the
 * POSIX time of the upper-bound slot (what the ledger shows the script) for
 * the sale's proceeds duration. Throws before the sale opens, for an empty
 * range, or for one wider than a day.
 */
export function purchaseSchedule(
  sale: Pick<SaleDatum, "saleStart" | "proceedsDuration">,
  network: NetworkInput,
  validFrom: number,
  validUntil = validFrom + BUY_TTL_MS,
): PurchaseSchedule {
  if (validFrom < sale.saleStart) {
    throw new Error(
      `The sale opens at ${iso(sale.saleStart)}; a purchase valid from ${iso(validFrom)} ` +
        "would be rejected. Buy at or after the opening time.",
    );
  }
  const invalidBefore = slotAt(network, validFrom, "up");
  const invalidHereafter = slotAt(network, validUntil, "down");
  const from = timeAt(network, invalidBefore);
  const until = timeAt(network, invalidHereafter);
  if (invalidHereafter <= invalidBefore) {
    throw new Error(
      `A purchase needs a validity range of at least a slot, got ${iso(validFrom)} to ${iso(validUntil)}`,
    );
  }
  if (until - from > MAX_BUY_VALIDITY_MS) {
    throw new Error(
      `A purchase may be valid for at most ${MAX_BUY_VALIDITY_MS} ms, got ${until - from} ms`,
    );
  }
  return {
    invalidBefore,
    validFrom: from,
    invalidHereafter,
    validUntil: until,
    startTime: until,
    endTime: until + sale.proceedsDuration,
  };
}

/**
 * Throws unless the `sale` validator would let one purchase take `amount` of
 * the `remaining` units in a transaction valid over `schedule`: a positive
 * price, a positive amount no larger than what is left, no larger than the
 * per-purchase cap (`maxPurchase`), and within what the release ramp has let
 * out and is not sold yet at the schedule's lower bound (`releasedNow`, at
 * the POSIX time of the first valid slot, as the ledger shows it to the
 * script). The schedule's own rules (opening time, one day at most) are
 * `purchaseSchedule`'s. Every amount rule of the builder lives here.
 */
export function assertPurchase(
  sale: SaleDatum,
  remaining: bigint,
  amount: bigint,
  schedule: Pick<PurchaseSchedule, "validFrom">,
): void {
  if (sale.price <= 0n) throw new Error("The sale has no positive price");
  if (amount <= 0n) throw new Error(`Buy a positive amount, got ${amount}`);
  if (amount > remaining) {
    throw new Error(`The sale has ${remaining} units left; cannot buy ${amount}`);
  }
  const cap = maxPurchase(sale);
  if (amount > cap) {
    throw new Error(
      `One purchase may take at most ${cap} units (${sale.maxBuyBps} bps of the ${sale.forSale} ` +
        `put up for sale); cannot buy ${amount}`,
    );
  }
  const ramp = releasedNow(sale, remaining, schedule.validFrom);
  if (amount > ramp.buyableNow) {
    const next =
      ramp.nextUnitAt === null ? "" : ` The next unit is released at ${iso(ramp.nextUnitAt)}.`;
    throw new Error(
      ramp.buyableNow === 0n
        ? `Nothing is released for sale yet at ${iso(schedule.validFrom)}: the sale releases its ` +
            `${sale.forSale} units gradually over ${sale.saleRampMs} ms from its opening, and ` +
            `${ramp.sold} are sold.${next}`
        : `Only ${ramp.buyableNow} units are released and unsold at ${iso(schedule.validFrom)}; ` +
            `cannot buy ${amount}.${next}`,
    );
  }
}

/**
 * The parts of a purchase of `amount` units (labels "sale", "continuation",
 * "proceeds", "fee", "validity"): spend the sale UTxO with `Buy { amount }`;
 * put it back at the same address with the same datum, its lovelace and every
 * token but the units bought; lock the proceeds at the vesting script with
 * the sale's stake credential, vesting from the purchase's upper bound for the
 * sale's proceeds duration; pay the fee to the treasury tagged with the policy
 * id; set the validity range (`purchaseSchedule`). The units bought go to the
 * payer's change. Throws for an amount the sale cannot serve, above the
 * per-purchase cap, beyond what the release ramp has let out and is unsold at
 * the lower bound (naming when the next unit is released), or before the sale
 * opens.
 *
 * The rules are checked against `sale`; the continuation copies the datum of
 * `saleUtxo` byte for byte.
 */
export function buyParts(p: BuyParams): {
  parts: PartEntry[];
  quote: PurchaseQuote;
  schedule: PurchaseSchedule;
} {
  const { saleUtxo, sale, amount } = p;
  const datumCbor = saleUtxo.output.plutusData;
  if (datumCbor === undefined) throw new Error("The sale UTxO has no inline datum");
  const unit = saleUnit(sale);
  const schedule = purchaseSchedule(sale, p.network, p.validFrom, p.validUntil);
  assertPurchase(sale, held(saleUtxo, unit), amount, schedule);

  const saleAddr = saleUtxo.output.address;
  const cost = purchaseCost(sale, amount);
  const quote: PurchaseQuote = {
    cost,
    proceeds: proceedsTotal(sale, saleAddr, cost, p.coinsPerUtxoSize, schedule.startTime),
    fee: feeTotal(sale, cost, p.coinsPerUtxoSize),
  };

  // The continuation: the same value less the units bought (no entry once the
  // sale is sold out), the same address, the same datum bytes.
  const continuation: Asset[] = saleUtxo.output.amount
    .map((a) =>
      a.unit === unit ? { unit, quantity: (BigInt(a.quantity) - amount).toString() } : a,
    )
    .filter((a) => a.unit === "lovelace" || BigInt(a.quantity) > 0n);

  const parts: PartEntry[] = [
    spend.plutus({
      utxo: saleUtxo,
      script: saleValidator().script,
      redeemer: { data: buyRedeemer(amount) },
      label: "sale",
    }),
    output({
      address: saleAddr,
      value: continuation,
      datum: { type: "inline", data: { type: "CBOR", content: datumCbor } },
      label: "continuation",
    }),
    proceedsOutput(sale, saleAddr, quote.proceeds, schedule.startTime),
    sale.feeBps > 0 && feeOutput(sale, quote.fee),
    // Slots, not times: the proceeds schedule above is the upper-bound slot's
    // time, so the bounds must be exactly these slots.
    validity({
      invalidBefore: schedule.invalidBefore,
      invalidHereafter: schedule.invalidHereafter,
      label: "validity",
    }),
  ];
  return { parts, quote, schedule };
}

export type CloseParams = {
  /** The sale UTxO being closed. */
  saleUtxo: UTxO;
  /** Its datum, decoded. */
  sale: SaleDatum;
  /**
   * POSIX ms the transaction is valid from. The `sale` validator accepts
   * `Close` only when this is after `closeAfter`.
   */
  validFrom: number;
  /** Required only when the beneficiary is a script credential (withdraw-0). */
  authorizer?: ScriptAuthorizer;
};

/**
 * The parts of a close: spend the sale UTxO with `Close`, authorised by the
 * beneficiary, valid from `validFrom`. The unsold tokens and the sale's ada go
 * to the payer's change. Builds whatever `validFrom` is; the validator rejects
 * it at or before `closeAfter` (see `Launchpad.close`, which refuses early).
 */
export function closeParts(p: CloseParams): PartEntry[] {
  return [
    spend.plutus({
      utxo: p.saleUtxo,
      script: saleValidator().script,
      redeemer: { data: closeRedeemer() },
      label: "sale",
    }),
    authorizationParts(p.sale.beneficiary, p.authorizer),
    validity({ from: p.validFrom, label: "validity" }),
  ];
}

/** The sale a token's mint transaction opened. */
export type MintedSale = {
  /** Unit (policy id + asset name) of the token on sale. */
  unit: string;
  mintTxHash: string;
  /** The sale output's index in the mint transaction. */
  outputIndex: number;
  /** The sale's full address (payment and stake credential). */
  address: string;
  /** The sale's datum as the mint transaction wrote it (CBOR) and decoded. */
  datumCbor: string;
  datum: SaleDatum;
  /** Units put up for sale at launch. */
  forSale: bigint;
};

/**
 * The sale output of a mint transaction (`mint`, as `findMintTx` returns
 * it): the output at the `sale` script (`saleHash`) that holds the token
 * under an inline sale datum, or undefined when the mint opened none. Pure: no
 * chain read. The treasury address is decoded for `networkId`, by default the
 * sale output's own network.
 */
export function mintedSaleIn(
  mint: { unit: string; mintTxHash: string; tx: ChainTxUtxos },
  saleHash: string,
  networkId?: number,
): MintedSale | undefined {
  for (const [index, out] of mint.tx.outputs.entries()) {
    if (out.inline_datum === null || !out.address.startsWith("addr")) continue;
    if (deserializeAddress(out.address).scriptHash !== saleHash) continue;
    const forSale = quantityOf(out.amount, mint.unit);
    if (forSale === 0n) continue;
    let datum: SaleDatum;
    try {
      datum = decodeSaleDatum(out.inline_datum, networkId ?? networkIdOf(out.address));
    } catch {
      continue;
    }
    return {
      unit: mint.unit,
      mintTxHash: mint.mintTxHash,
      outputIndex: out.output_index ?? index,
      address: out.address,
      datumCbor: out.inline_datum,
      datum,
      forSale,
    };
  }
  return undefined;
}

/**
 * The sale output of `policyId`'s mint transaction: the output at the `sale`
 * script (`saleHash`, the bundled one by default) that holds the token under
 * an inline sale datum. Undefined when the policy has no single mint or the
 * mint opened no sale. It does not check that the policy is a `launch`
 * policy: run `verifyLaunch` for that.
 */
export async function findMintedSale(
  chain: ChainReader,
  policyId: string,
  networkId: number,
  saleHash: string = saleValidator().hash,
): Promise<MintedSale | undefined> {
  const mint = await findMintTx(chain, policyId);
  if (!mint.found) return undefined;
  return mintedSaleIn(mint, saleHash, networkId);
}

/**
 * Does `utxo` carry the same inline datum as `datumCbor`? Compared as data,
 * not bytes: the validator compares data, so another encoding of the same
 * value is the same sale.
 */
export function sameDatum(utxo: UTxO, datumCbor: string): boolean {
  const own = utxo.output.plutusData;
  if (own === undefined) return false;
  try {
    return plutusKey(deserializeDatum(own)) === plutusKey(deserializeDatum(datumCbor));
  } catch {
    return false;
  }
}

/** How many purchases back `findSaleUtxos` follows a sale by default. */
export const MAX_SALE_HOPS = 1_000;

/** A redeemer of a transaction, as Blockfrost's `txs/{hash}/redeemers` lists it. */
export type ChainTxRedeemer = {
  tx_index: number;
  purpose: string;
  script_hash: string;
  redeemer_data_hash: string;
};

/**
 * How many units transaction `txHash` bought from the sale, or undefined when
 * it spent its one sale-script input with anything but `Buy`. Reads the
 * transaction's redeemers (`txs/{hash}/redeemers`) and the redeemer's data
 * (`scripts/datum/{redeemer_data_hash}/cbor`, which Blockfrost and Yaci Store
 * serve for redeemer data too). A purchase spends exactly one UTxO at the
 * sale script, so it has exactly one spend redeemer for `saleHash`, and its
 * data is `Constr 0 [amount]` with a positive amount: the units the
 * validator let it take. Throws when the indexer serves neither (it cannot
 * confirm the step), rather than guess.
 */
export async function boughtWith(
  chain: ChainReader,
  txHash: string,
  saleHash: string,
): Promise<bigint | undefined> {
  const read = async <T>(path: string): Promise<T> => {
    try {
      return await chain.get(path);
    } catch (error) {
      throw new Error(
        `Cannot tell how transaction ${txHash} spent the sale: the indexer did not serve ${path} ` +
          `(${error instanceof Error ? error.message : String(error).slice(0, 200)})`,
      );
    }
  };
  const redeemers = await read<ChainTxRedeemer[]>(`txs/${txHash}/redeemers`);
  const sale = redeemers.filter((r) => r.purpose === "spend" && r.script_hash === saleHash);
  if (sale.length !== 1) {
    if (sale.length === 0) {
      throw new Error(
        `The indexer lists no sale redeemer for transaction ${txHash}, which spends a sale UTxO`,
      );
    }
    return undefined;
  }
  const { cbor } = await read<{ cbor: string }>(
    `scripts/datum/${sale[0]!.redeemer_data_hash}/cbor`,
  );
  const data = deserializeDatum<PlutusJson>(cbor);
  const [amount] = data.fields ?? [];
  if (
    constrIndex(data) === 0 &&
    data.fields?.length === 1 &&
    amount?.int !== undefined &&
    BigInt(amount.int) > 0n
  ) {
    return BigInt(amount.int);
  }
  return undefined;
}

/**
 * Did transaction `txHash` spend its one sale-script input with `Buy`? See
 * `boughtWith`.
 */
export async function spentWithBuy(
  chain: ChainReader,
  txHash: string,
  saleHash: string,
): Promise<boolean> {
  return (await boughtWith(chain, txHash, saleHash)) !== undefined;
}

/** One purchase from a sale, as the chain recorded it. */
export type SalePurchase = {
  /** The purchase transaction. */
  txHash: string;
  /** Units bought: the `Buy { amount }` the sale validator checked. */
  amount: bigint;
  /**
   * Who received the token in the transaction, outside the sale: each
   * address with what its outputs hold of the token less what its spent
   * inputs held (so units a buyer already held and moved do not count),
   * largest first. Usually one entry, the buyer, with `amount`.
   */
  recipients: Holding[];
};

/** Where a quantity of a token went. */
export type Holding = { address: string; quantity: bigint };

/**
 * The purchases that lead from the sale output of the mint transaction to
 * `utxo`, oldest first, or undefined when `utxo` does not descend from it
 * through purchases only. Walks back from `utxo` one transaction at a time
 * (`txs/{hash}/utxos`), at most `maxHops` times; each transaction must spend
 * exactly one UTxO at the sale's address, with the sale's datum, and spend it
 * with `Buy` (`boughtWith`). A purchase leaves exactly one continuation at the
 * sale script, so that is the UTxO the walk came from. A `Close` ends the
 * sale: whatever its transaction puts back at the sale address, even with the
 * same datum and the same tokens, is not the sale the launch opened. Reads
 * the chain one request at a time.
 */
export async function followSale(
  chain: ChainReader,
  utxo: UTxO,
  minted: MintedSale,
  maxHops = MAX_SALE_HOPS,
): Promise<SalePurchase[] | undefined> {
  const datum = plutusKey(deserializeDatum(minted.datumCbor));
  const saleHash = deserializeAddress(minted.address).scriptHash;
  const purchases: SalePurchase[] = [];
  let ref = utxo.input;
  for (let hop = 0; hop <= maxHops; hop++) {
    if (ref.txHash === minted.mintTxHash) {
      return ref.outputIndex === minted.outputIndex ? purchases.reverse() : undefined;
    }
    const tx: ChainTxUtxos = await chain.get(`txs/${ref.txHash}/utxos`);
    const spent = tx.inputs.filter(
      (i) => !i.collateral && !i.reference && i.address === minted.address,
    );
    if (spent.length !== 1) return undefined;
    const [previous] = spent;
    if (
      previous!.inline_datum !== undefined &&
      (previous!.inline_datum === null ||
        plutusKey(deserializeDatum(previous!.inline_datum)) !== datum)
    ) {
      return undefined;
    }
    const amount = await boughtWith(chain, ref.txHash, saleHash);
    if (amount === undefined) return undefined;
    purchases.push({ txHash: ref.txHash, amount, recipients: receivedIn(tx, minted) });
    ref = { txHash: previous!.tx_hash, outputIndex: previous!.output_index };
  }
  return undefined;
}

/**
 * Who received the sale's token in transaction `tx`, outside the sale: per
 * address, its outputs' units less its spent inputs' units (when the indexer
 * lists what inputs held), positive only, largest first.
 */
function receivedIn(tx: ChainTxUtxos, minted: MintedSale): Holding[] {
  const net = new Map<string, bigint>();
  const add = (address: string, quantity: bigint) =>
    net.set(address, (net.get(address) ?? 0n) + quantity);
  for (const o of tx.outputs) add(o.address, quantityOf(o.amount, minted.unit));
  for (const i of tx.inputs) {
    if (i.collateral || i.reference || i.address === undefined || i.amount === undefined) continue;
    add(i.address, -quantityOf(i.amount, minted.unit));
  }
  return [...net.entries()]
    .filter(([address, quantity]) => address !== minted.address && quantity > 0n)
    .map(([address, quantity]) => ({ address, quantity }))
    .sort((a, b) => (b.quantity > a.quantity ? 1 : b.quantity < a.quantity ? -1 : 0));
}

/**
 * Does `utxo` descend from the sale output of the mint transaction, through
 * purchases only? See `followSale`.
 */
export async function descendsFromMint(
  chain: ChainReader,
  utxo: UTxO,
  minted: MintedSale,
  maxHops = MAX_SALE_HOPS,
): Promise<boolean> {
  return (await followSale(chain, utxo, minted, maxHops)) !== undefined;
}

/** Candidates for the genuine sale: same address and datum, most units first. */
function candidatesIn(utxos: UTxO[], minted: MintedSale): UTxO[] {
  return utxos
    .filter((u) => u.output.address === minted.address && sameDatum(u, minted.datumCbor))
    .sort((a, b) => {
      const diff = held(b, minted.unit) - held(a, minted.unit);
      return diff > 0n ? 1 : diff < 0n ? -1 : 0;
    });
}

/**
 * The live UTxOs of the genuine sale `minted`: at its exact address, holding
 * the token, with the datum its mint transaction created, and descending from
 * the mint's sale output through purchases (`descendsFromMint`). Anyone can
 * make a copy with the same datum at the same address; it only sells the
 * tokens put into it, and its proceeds still lock for the real team, but it is
 * not the sale the launch opened. There is at most one genuine live UTxO.
 * Candidates are tried holding the most units first; the search stops at the
 * genuine one.
 */
export async function findSaleUtxos(
  chain: ChainReader,
  minted: MintedSale,
  maxHops = MAX_SALE_HOPS,
): Promise<UTxO[]> {
  const utxos = await chain.fetchAddressUTxOs(minted.address, minted.unit);
  for (const candidate of candidatesIn(utxos, minted)) {
    if (await descendsFromMint(chain, candidate, minted, maxHops)) return [candidate];
  }
  return [];
}

/**
 * Where the genuine sale `minted` stands now: "live" with units left (its
 * UTxO and every purchase so far), "sold-out" (its last continuation, holding
 * no unit, and every purchase), or "ended" when no UTxO at its address
 * descends from the mint through purchases: the beneficiary closed it (or
 * the indexer has not caught up). A sold-out sale is looked for among all
 * the UTxOs at the sale address, since it no longer holds the token. Reads the
 * chain one request at a time.
 */
export async function traceSale(
  chain: ChainReader,
  minted: MintedSale,
  maxHops = MAX_SALE_HOPS,
): Promise<
  | { status: "live" | "sold-out"; utxo: UTxO; purchases: SalePurchase[] }
  | { status: "ended" }
> {
  const live = await chain.fetchAddressUTxOs(minted.address, minted.unit);
  for (const candidate of candidatesIn(live, minted)) {
    const purchases = await followSale(chain, candidate, minted, maxHops);
    if (purchases !== undefined) return { status: "live", utxo: candidate, purchases };
  }
  const all = await chain.fetchAddressUTxOs(minted.address);
  const empty = candidatesIn(all, minted).filter((u) => held(u, minted.unit) === 0n);
  for (const candidate of empty) {
    const purchases = await followSale(chain, candidate, minted, maxHops);
    if (purchases !== undefined) return { status: "sold-out", utxo: candidate, purchases };
  }
  return { status: "ended" };
}

/**
 * The genuine live sale of `policyId`: the UTxO that descends, purchase by
 * purchase, from the sale output its mint transaction created, at the same
 * address with the same datum. Undefined when the token opened no sale, or the
 * sale is sold out or closed.
 */
export async function findSaleUtxo(
  chain: ChainReader,
  policyId: string,
  networkId: number,
  saleHash?: string,
): Promise<{ utxo: UTxO; minted: MintedSale } | undefined> {
  const minted = await findMintedSale(chain, policyId, networkId, saleHash);
  if (minted === undefined) return undefined;
  const [utxo] = await findSaleUtxos(chain, minted);
  return utxo === undefined ? undefined : { utxo, minted };
}

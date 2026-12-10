import {
  type Asset,
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  mConStr1,
  minCoin,
  output,
  type PartEntry,
  scriptAddress,
  serializeAddressObj,
  serializePlutusScript,
  spend,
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
  /** Receives the proceeds (through vesting) and may close the sale. */
  beneficiary: Credential;
  /** The proceeds of every purchase vest linearly over this window (POSIX ms). */
  proceedsStart: number;
  proceedsEnd: number;
  /** Fee on every purchase, in basis points of its cost, paid on top. */
  feeBps: number;
  /** Bech32 address the purchase fee goes to. */
  treasury: string;
};

/**
 * `SaleDatum` as Plutus data: `Constr 0 [policy_id, asset_name, price,
 * beneficiary, proceeds_start, proceeds_end, fee_bps, treasury]`.
 */
export function saleDatumToData(d: SaleDatum): Data {
  return mConStr0([
    d.policyId,
    d.assetName,
    d.price,
    credentialToData(d.beneficiary),
    d.proceedsStart,
    d.proceedsEnd,
    d.feeBps,
    addressToData(d.treasury),
  ]);
}

/**
 * Decode a sale UTxO's inline datum (the inverse of `saleDatumToData`).
 * `networkId` is the network of the treasury address, which the on-chain
 * value does not carry.
 */
export function decodeSaleDatum(datumCbor: string, networkId: number): SaleDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const fields = json.fields ?? [];
  const [policyId, assetName, price, beneficiary, start, end, feeBps, treasury] = fields;
  if (
    constrIndex(json) !== 0 ||
    fields.length !== 8 ||
    policyId?.bytes === undefined ||
    assetName?.bytes === undefined ||
    constrIndex(treasury) !== 0
  ) {
    throw new Error("Not a sale datum");
  }
  return {
    policyId: policyId.bytes,
    assetName: assetName.bytes,
    price: decodeInt(price, "sale datum"),
    beneficiary: decodeCredential(beneficiary),
    proceedsStart: decodeSafeInt(start, "sale datum"),
    proceedsEnd: decodeSafeInt(end, "sale datum"),
    feeBps: decodeSafeInt(feeBps, "sale datum"),
    treasury: serializeAddressObj(treasury as never, networkId),
  };
}

/**
 * The sale datum a launch writes: the token, the price, the team lock's
 * beneficiary, the team lock's schedule for the proceeds (so they vest exactly
 * as long as the team's share, and no earlier than the launch), and the
 * launchpad's sale fee and treasury from Settings.
 */
export function openSaleDatum(p: {
  policyId: string;
  assetName: string;
  price: bigint;
  /** The team lock's beneficiary. */
  beneficiary: Credential;
  /** The team lock's schedule (POSIX ms). */
  startTime: number;
  endTime: number;
  /** Settings `sale_fee_bps` and `treasury`. */
  saleFeeBps: number;
  treasury: string;
}): SaleDatum {
  return {
    policyId: p.policyId,
    assetName: p.assetName,
    price: p.price,
    beneficiary: p.beneficiary,
    proceedsStart: p.startTime,
    proceedsEnd: p.endTime,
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
 * The vesting datum a purchase locks `total` lovelace under: ada only, for the
 * sale's beneficiary, who is also the locker (nobody else can ever recover
 * it), on the sale's proceeds schedule, recoverable only after it ends.
 */
export function proceedsLockDatum(sale: SaleDatum, total: bigint): VestingDatum {
  return {
    beneficiary: sale.beneficiary,
    locker: sale.beneficiary,
    vesting: [{ policyId: "", assetName: "", total }],
    startTime: sale.proceedsStart,
    endTime: sale.proceedsEnd,
    recoveryTime: sale.proceedsEnd + 1,
  };
}

/** Is `datum` a proceeds lock of `sale` (any total)? */
export function isProceedsLockDatum(datum: VestingDatum, sale: SaleDatum): boolean {
  const [asset] = datum.vesting;
  const same = (a: Credential, b: Credential) => a.kind === b.kind && a.hash === b.hash;
  return (
    datum.vesting.length === 1 &&
    asset!.policyId === "" &&
    asset!.assetName === "" &&
    same(datum.beneficiary, sale.beneficiary) &&
    same(datum.locker, sale.beneficiary) &&
    datum.startTime === sale.proceedsStart &&
    datum.endTime === sale.proceedsEnd &&
    datum.recoveryTime > datum.endTime
  );
}

/** The proceeds lock output holding exactly `total` lovelace. */
function proceedsOutput(sale: SaleDatum, saleAddr: string, total: bigint) {
  return output({
    address: proceedsAddress(saleAddr),
    value: [{ unit: "lovelace", quantity: total.toString() }],
    datum: { type: "inline", data: vestingDatumToData(proceedsLockDatum(sale, total)) },
    label: "proceeds",
  });
}

/**
 * The lovelace a purchase that costs `cost` locks: `cost`, or the proceeds
 * lock's min-UTxO when that is higher. The lock holds exactly this much and
 * its datum schedules all of it, so none of it is free at the first claim.
 */
export function proceedsTotal(
  sale: SaleDatum,
  saleAddr: string,
  cost: bigint,
  coinsPerUtxoSize: number,
): bigint {
  // The datum carries the total, so raising it can grow the output: repeat
  // until the total covers the min-UTxO of the output that carries it.
  let total = cost;
  for (;;) {
    const needed = minCoin(proceedsOutput(sale, saleAddr, total), { coinsPerUtxoSize });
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

export type BuyParams = {
  /** The sale UTxO being bought from, with its inline datum. */
  saleUtxo: UTxO;
  /** Its datum, decoded (`decodeSaleDatum`). */
  sale: SaleDatum;
  /** Units to buy. */
  amount: bigint;
  /** The protocol parameter the min-UTxO of the proceeds and fee outputs is computed with. */
  coinsPerUtxoSize: number;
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

/** The quantity of `unit` a UTxO holds. */
function held(utxo: UTxO, unit: string): bigint {
  return utxo.output.amount
    .filter((a) => a.unit === unit)
    .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
}

/**
 * The parts of a purchase of `amount` units (labels "sale", "continuation",
 * "proceeds", "fee"): spend the sale UTxO with `Buy { amount }`; put it back
 * at the same address with the same datum, its lovelace and every token but
 * the units bought; lock the proceeds at the vesting script with the sale's
 * stake credential; pay the fee to the treasury tagged with the policy id.
 * The units bought go to the payer's change. Throws for an amount the sale
 * cannot serve.
 */
export function buyParts(p: BuyParams): { parts: PartEntry[]; quote: PurchaseQuote } {
  const { saleUtxo, sale, amount } = p;
  const datumCbor = saleUtxo.output.plutusData;
  if (datumCbor === undefined) throw new Error("The sale UTxO has no inline datum");
  const unit = saleUnit(sale);
  const remaining = held(saleUtxo, unit);
  if (sale.price <= 0n) throw new Error("The sale has no positive price");
  if (amount <= 0n) throw new Error(`Buy a positive amount, got ${amount}`);
  if (amount > remaining) {
    throw new Error(`The sale has ${remaining} units left; cannot buy ${amount}`);
  }

  const saleAddr = saleUtxo.output.address;
  const cost = purchaseCost(sale, amount);
  const quote: PurchaseQuote = {
    cost,
    proceeds: proceedsTotal(sale, saleAddr, cost, p.coinsPerUtxoSize),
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
    proceedsOutput(sale, saleAddr, quote.proceeds),
    sale.feeBps > 0 && feeOutput(sale, quote.fee),
  ];
  return { parts, quote };
}

export type CloseParams = {
  /** The sale UTxO being closed. */
  saleUtxo: UTxO;
  /** Its datum, decoded. */
  sale: SaleDatum;
  /**
   * POSIX ms the transaction is valid from. The `sale` validator accepts
   * `Close` only when this is after `proceedsEnd`.
   */
  validFrom: number;
  /** Required only when the beneficiary is a script credential (withdraw-0). */
  authorizer?: ScriptAuthorizer;
};

/**
 * The parts of a close: spend the sale UTxO with `Close`, authorised by the
 * beneficiary, valid from `validFrom`. The unsold tokens and the sale's ada go
 * to the payer's change. Builds whatever `validFrom` is; the validator rejects
 * it at or before `proceedsEnd` (see `Launchpad.close`, which refuses early).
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
    validity({ from: p.validFrom }),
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
  for (const [index, out] of mint.tx.outputs.entries()) {
    if (out.inline_datum === null || !out.address.startsWith("addr")) continue;
    if (deserializeAddress(out.address).scriptHash !== saleHash) continue;
    const forSale = out.amount
      .filter((a) => a.unit === mint.unit)
      .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
    if (forSale === 0n) continue;
    let datum: SaleDatum;
    try {
      datum = decodeSaleDatum(out.inline_datum, networkId);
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

/**
 * Does `utxo` descend from the sale output of the mint transaction, through
 * transactions that each spend exactly one UTxO at the sale's address with
 * the sale's datum (a purchase spends one sale UTxO and leaves one
 * continuation there)? Walks back from `utxo` one transaction at a time
 * (`txs/{hash}/utxos`), at most `maxHops` times.
 */
export async function descendsFromMint(
  chain: ChainReader,
  utxo: UTxO,
  minted: MintedSale,
  maxHops = MAX_SALE_HOPS,
): Promise<boolean> {
  const datum = plutusKey(deserializeDatum(minted.datumCbor));
  let ref = utxo.input;
  for (let hop = 0; hop <= maxHops; hop++) {
    if (ref.txHash === minted.mintTxHash) return ref.outputIndex === minted.outputIndex;
    const tx: ChainTxUtxos = await chain.get(`txs/${ref.txHash}/utxos`);
    const spent = tx.inputs.filter(
      (i) => !i.collateral && !i.reference && i.address === minted.address,
    );
    if (spent.length !== 1) return false;
    const [previous] = spent;
    if (
      previous!.inline_datum !== undefined &&
      (previous!.inline_datum === null ||
        plutusKey(deserializeDatum(previous!.inline_datum)) !== datum)
    ) {
      return false;
    }
    ref = { txHash: previous!.tx_hash, outputIndex: previous!.output_index };
  }
  return false;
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
  const candidates = utxos
    .filter((u) => u.output.address === minted.address && sameDatum(u, minted.datumCbor))
    .sort((a, b) => {
      const diff = held(b, minted.unit) - held(a, minted.unit);
      return diff > 0n ? 1 : diff < 0n ? -1 : 0;
    });
  for (const candidate of candidates) {
    if (await descendsFromMint(chain, candidate, minted, maxHops)) return [candidate];
  }
  return [];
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

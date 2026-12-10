import {
  BUY_TTL_MS,
  feeTotal,
  type LaunchReport,
  proceedsTotal,
  type SaleDatum,
  type SaleReport,
  saleFee,
} from "rugproof-off-chain";

// What a purchase pays, computed with the off-chain builder's own helpers
// (`proceedsTotal`, `feeTotal`), so the quote is what the transaction pays.

type Report = Extract<LaunchReport, { launched: true }>;

/** The sale's terms (its datum), as the report gives them. */
export function saleDatumOf(report: Report, sale: SaleReport): SaleDatum {
  return {
    policyId: report.policyId,
    assetName: report.assetName,
    price: sale.price,
    forSale: sale.forSale,
    maxBuyBps: sale.maxBuyBps,
    saleRampMs: sale.saleRampMs,
    saleStart: sale.saleStart,
    beneficiary: sale.beneficiary,
    proceedsDuration: sale.proceedsDuration,
    closeAfter: sale.closeAfter,
    feeBps: sale.feeBps,
    treasury: sale.treasury,
  };
}

export type Quote = {
  /** `amount * price`. */
  cost: bigint;
  /** Locked for the team: `cost`, or the lock output's minimum ADA when that is more. */
  proceeds: bigint;
  /** The fee rate applied to `cost`, rounded up. */
  rateFee: bigint;
  /** Paid to the launchpad: `rateFee`, or the fee output's minimum ADA when that is more (0 without a fee). */
  fee: bigint;
};

/** Everything a quote needs besides the amount. */
export type QuoteInput = {
  sale: SaleDatum;
  /** The sale UTxO's address (the lock's stake credential comes from it). */
  saleAddress: string;
  /** The protocol parameter the minimum ADA of an output is computed with. */
  coinsPerUtxoSize: number;
  /**
   * When the lock would start: a purchase built now starts it at its upper
   * bound, `BUY_TTL_MS` later. Any time of this era encodes the same size,
   * so the minimum ADA does not depend on it.
   */
  startTime: number;
};

export const quoteInput = (report: Report, sale: SaleReport, coinsPerUtxoSize: number): QuoteInput => ({
  sale: saleDatumOf(report, sale),
  saleAddress: sale.address,
  coinsPerUtxoSize,
  startTime: report.now + BUY_TTL_MS,
});

export function quote(input: QuoteInput, amount: bigint): Quote {
  const { sale } = input;
  const cost = amount * sale.price;
  return {
    cost,
    proceeds: proceedsTotal(sale, input.saleAddress, cost, input.coinsPerUtxoSize, input.startTime),
    rateFee: saleFee(cost, sale.feeBps),
    fee: feeTotal(sale, cost, input.coinsPerUtxoSize),
  };
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * The smallest number of units whose lock holds exactly the price: below it,
 * the lock's minimum ADA is more than the cost. Each step raises the amount to
 * what the minimum at the current amount needs; the minimum never shrinks as
 * the lock grows, so the first amount that needs no raise is the smallest.
 */
export function smallestPlainLock(input: QuoteInput): bigint {
  const { price } = input.sale;
  let amount = 1n;
  for (;;) {
    const q = quote(input, amount);
    if (q.proceeds <= q.cost) return amount;
    amount = ceilDiv(q.proceeds, price);
  }
}

/**
 * The smallest number of units whose fee output holds exactly the fee rate:
 * below it, the output's minimum ADA is more than the fee. 1 without a fee.
 */
export function smallestPlainFee(input: QuoteInput): bigint {
  const { price, feeBps } = input.sale;
  if (feeBps === 0) return 1n;
  let amount = 1n;
  for (;;) {
    const q = quote(input, amount);
    if (q.fee <= q.rateFee) return amount;
    // ceil(cost * bps / 10_000) >= fee  <=>  cost >= floor((fee - 1) * 10_000 / bps) + 1
    const minCost = ((q.fee - 1n) * 10_000n) / BigInt(feeBps) + 1n;
    amount = ceilDiv(minCost, price);
  }
}

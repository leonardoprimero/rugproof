import {
  type BuiltOutput,
  type BuiltTx,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  deserializeAddress,
  minCoin,
  output,
  type PartEntry,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeData,
  stringToHex,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { vestingDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  claimLockParts,
  decodeVestingDatum,
  hasBundledBlueprint,
  saleValidator,
  VESTING_HASH,
} from "./contract.js";
import type { ChainReader } from "./core.js";
import {
  buyParts,
  buyRedeemer,
  closeParts,
  closeRedeemer,
  decodeSaleDatum,
  descendsFromMint,
  findMintedSale,
  findSaleUtxo,
  proceedsAddress,
  proceedsLockDatum,
  proceedsTotal,
  type SaleDatum,
  saleAddress,
  saleDatumToData,
  saleFee,
} from "./sale.js";

// The sale's off-chain rules, checked two ways: the data and amounts the
// builders produce, and (once the on-chain component is built) the real `sale`
// validator run by Mesh's local evaluator against made-up UTxOs. No wallet or
// network is needed.
const bundled = hasBundledBlueprint();

const TX_HASH = "00".repeat(32);
const POLICY = "cc".repeat(28);
const NAME = stringToHex("RUG");
const UNIT = POLICY + NAME;
const TEAM_KEY = "aa".repeat(28);
const TREASURY_KEY = "bb".repeat(28);
const BUYER_KEY = "dd".repeat(28);
const STAKE_KEY = "ee".repeat(28);
const TREASURY = serializeAddressObj(pubKeyAddress(TREASURY_KEY), 0);
const BUYER = serializeAddressObj(pubKeyAddress(BUYER_KEY), 0);
const START = 1_800_000_000_000;
const END = START + 600_000;
const COINS_PER_UTXO_SIZE = DEFAULT_PROTOCOL_PARAMETERS.coinsPerUtxoSize;

const SALE: SaleDatum = {
  policyId: POLICY,
  assetName: NAME,
  price: 1_500n,
  beneficiary: { kind: "key", hash: TEAM_KEY },
  proceedsStart: START,
  proceedsEnd: END,
  feeBps: 100,
  treasury: TREASURY,
};

function saleDatumCbor(sale: SaleDatum = SALE): string {
  return serializeData(saleDatumToData(sale), "Mesh");
}

/** The sale UTxO: 800,000 units and 2 ADA under `sale`, at `address`. */
function saleUtxo(address = SALE_ADDRESS(), sale: SaleDatum = SALE): UTxO {
  return {
    input: { txHash: "11".repeat(32), outputIndex: 1 },
    output: {
      address,
      amount: [
        { unit: "lovelace", quantity: "2000000" },
        { unit: UNIT, quantity: "800000" },
      ],
      plutusData: saleDatumCbor(sale),
    },
  };
}

function SALE_ADDRESS(): string {
  return saleAddress(0);
}

function buyerUtxo(index: number, lovelace = "1000000000"): UTxO {
  return {
    input: { txHash: TX_HASH, outputIndex: index },
    output: { address: BUYER, amount: [{ unit: "lovelace", quantity: lovelace }] },
  };
}

function offlineBuilder(): TxBuilder {
  return new TxBuilder({
    network: "preview",
    params: DEFAULT_PROTOCOL_PARAMETERS,
    costModels: [
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ],
  });
}

/** Build `parts` offline with the buyer paying; the local evaluator runs every script. */
function build(parts: PartEntry[]): Promise<BuiltTx> {
  return offlineBuilder().build(parts, {
    payer: { changeAddress: BUYER, utxos: [buyerUtxo(0), buyerUtxo(1), buyerUtxo(2, "5000000")] },
  });
}

/** The CBOR of an output's inline datum. */
function inlineDatum(datum: BuiltOutput["datum"]): string {
  if (datum?.type !== "inline") throw new Error("no inline datum");
  return datum.data.content;
}

/** The parts with the one labelled `label` replaced (or dropped, with no replacement). */
function replacePart(parts: PartEntry[], label: string, replacement?: PartEntry): PartEntry[] {
  return parts.map((p) =>
    p && typeof p === "object" && "label" in p && p.label === label ? replacement : p,
  );
}

describe("Sale datum and redeemers", () => {
  it("encodes SaleDatum as the on-chain type", () => {
    // Constr 0 [policy, name, 1500, Key(aa..), start, end, 100, Address { Key(bb..), None }]
    expect(saleDatumCbor()).toBe(
      "d8799f" +
        `581c${POLICY}` + // policy_id
        `43${NAME}` + // asset_name
        "1905dc" + // price: 1_500
        `d8799f581c${TEAM_KEY}ff` + // beneficiary: VerificationKey
        "1b000001a3185c5000" + // proceeds_start
        "1b000001a3186577c0" + // proceeds_end
        "1864" + // fee_bps: 100
        `d8799fd8799f581c${TREASURY_KEY}ffd87a80ff` + // treasury
        "ff",
    );
  });

  it.each<[string, SaleDatum]>([
    ["a key beneficiary and an enterprise treasury", SALE],
    [
      "a script beneficiary and a base treasury",
      {
        ...SALE,
        beneficiary: { kind: "script", hash: "12".repeat(28) },
        treasury: serializeAddressObj(pubKeyAddress(TREASURY_KEY, STAKE_KEY), 0),
        feeBps: 0,
        price: 10n ** 15n,
      },
    ],
  ])("round-trips %s", (_, sale) => {
    expect(decodeSaleDatum(saleDatumCbor(sale), 0)).toEqual(sale);
  });

  it("refuses data of another shape", () => {
    const vesting = serializeData(vestingDatumToData(proceedsLockDatum(SALE, 1n)), "Mesh");
    expect(() => decodeSaleDatum(vesting, 0)).toThrow(/sale datum/);
  });

  it("encodes Buy { amount } as Constr 0 [amount] and Close as Constr 1 []", () => {
    expect(serializeData(buyRedeemer(1_000n), "Mesh")).toBe("d8799f1903e8ff");
    expect(serializeData(closeRedeemer(), "Mesh")).toBe("d87a80");
  });
});

describe("Sale amounts", () => {
  it("rounds the fee up, in the protocol's favour", () => {
    expect(saleFee(1_500_000n, 100)).toBe(15_000n); // exact
    expect(saleFee(150n, 100)).toBe(2n); // 1.5 -> 2
    expect(saleFee(1n, 1)).toBe(1n); // 0.0001 -> 1
    expect(saleFee(10_000n, 1)).toBe(1n); // exact
    expect(saleFee(10_001n, 1)).toBe(2n);
    expect(saleFee(1_500_000n, 0)).toBe(0n);
    expect(saleFee(1_500_000n, 10_000)).toBe(1_500_000n);
  });

  it("locks the cost when it covers the lock's min-UTxO", () => {
    expect(proceedsTotal(SALE, SALE_ADDRESS(), 50_000_000n, COINS_PER_UTXO_SIZE)).toBe(50_000_000n);
  });

  it("raises a small cost to the lock's min-UTxO, the datum's total included", () => {
    const total = proceedsTotal(SALE, SALE_ADDRESS(), 1_500n, COINS_PER_UTXO_SIZE);
    expect(total).toBeGreaterThan(1_500n);
    const lock = output({
      address: proceedsAddress(SALE_ADDRESS()),
      value: [{ unit: "lovelace", quantity: total.toString() }],
      datum: { type: "inline", data: vestingDatumToData(proceedsLockDatum(SALE, total)) },
    });
    expect(minCoin(lock, { coinsPerUtxoSize: COINS_PER_UTXO_SIZE })).toBeLessThanOrEqual(total);
  });

  it("schedules the proceeds on the sale's window, for its beneficiary, recoverable by nobody else", () => {
    expect(proceedsLockDatum(SALE, 7n)).toEqual({
      beneficiary: SALE.beneficiary,
      locker: SALE.beneficiary,
      vesting: [{ policyId: "", assetName: "", total: 7n }],
      startTime: START,
      endTime: END,
      recoveryTime: END + 1,
    });
  });
});

describe.runIf(bundled)("Sale script", () => {
  it("is the sale validator applied to the library vesting hash", () => {
    expect(saleValidator().hash).toMatch(/^[0-9a-f]{56}$/);
    expect(deserializeAddress(saleAddress(0)).scriptHash).toBe(saleValidator().hash);
    // The unparameterised validator has another hash: the parameter is applied.
    expect(saleValidator().hash).not.toBe("a85640f9e58eeda93d23dfa08c1384a1dc721ed1bb3615d6e1f4e265");
  });

  it("locks the proceeds at the vesting script with the sale's stake credential", () => {
    expect(proceedsAddress(saleAddress(0))).toBe(
      serializeAddressObj(scriptAddress(VESTING_HASH), 0),
    );
    const staked = saleAddress(0, { kind: "key", hash: STAKE_KEY });
    expect(deserializeAddress(proceedsAddress(staked))).toMatchObject({
      scriptHash: VESTING_HASH,
      stakeCredentialHash: STAKE_KEY,
    });
    const scriptStaked = saleAddress(0, { kind: "script", hash: STAKE_KEY });
    expect(deserializeAddress(proceedsAddress(scriptStaked))).toMatchObject({
      scriptHash: VESTING_HASH,
      stakeScriptCredentialHash: STAKE_KEY,
    });
  });
});

describe.runIf(bundled)("Buy transaction (offline evaluation)", () => {
  const coinsPerUtxoSize = COINS_PER_UTXO_SIZE;

  it("continues the sale, locks the exact proceeds and pays the tagged fee", async () => {
    // 300,000 units at 1,500 lovelace: 450 ADA, fee 1% = 4.5 ADA, both above
    // their outputs' min-UTxO.
    const { parts, quote } = buyParts({
      saleUtxo: saleUtxo(),
      sale: SALE,
      amount: 300_000n,
      coinsPerUtxoSize,
    });
    expect(quote).toEqual({ cost: 450_000_000n, proceeds: 450_000_000n, fee: 4_500_000n });
    const built = await build(parts);
    expect(built.redeemers).toHaveLength(1);

    const continuation = built.outputs.find((o) => o.address === SALE_ADDRESS());
    expect(continuation?.value).toEqual({ lovelace: 2_000_000n, [UNIT]: 500_000n });
    expect(inlineDatum(continuation?.datum)).toBe(saleDatumCbor());

    const lock = built.outputs.find((o) => o.address === proceedsAddress(SALE_ADDRESS()));
    expect(lock?.value).toEqual({ lovelace: 450_000_000n });
    expect(decodeVestingDatum(inlineDatum(lock?.datum))).toEqual(
      proceedsLockDatum(SALE, 450_000_000n),
    );

    const fee = built.outputs.find((o) => o.address === TREASURY);
    expect(fee?.value).toEqual({ lovelace: 4_500_000n });
    expect(inlineDatum(fee?.datum)).toBe(`581c${POLICY}`);

    // The units bought go to the buyer's change.
    const bought = built.outputs
      .filter((o) => o.address === BUYER)
      .reduce((sum, o) => sum + (o.value[UNIT] ?? 0n), 0n);
    expect(bought).toBe(300_000n);
  });

  it("raises a small purchase's proceeds and fee to their min-UTxO", async () => {
    // One unit: 1,500 lovelace, fee 15 lovelace; both outputs need ~1 ADA.
    const { parts, quote } = buyParts({ saleUtxo: saleUtxo(), sale: SALE, amount: 1n, coinsPerUtxoSize });
    expect(quote.proceeds).toBeGreaterThan(1_500n);
    expect(quote.fee).toBeGreaterThan(15n);
    const built = await build(parts);

    const lock = built.outputs.find((o) => o.address === proceedsAddress(SALE_ADDRESS()));
    expect(lock?.value).toEqual({ lovelace: quote.proceeds });
    // The datum schedules every lovelace the lock holds.
    expect(decodeVestingDatum(inlineDatum(lock?.datum)).vesting[0]!.total).toBe(quote.proceeds);
    expect(built.outputs.find((o) => o.address === TREASURY)?.value.lovelace).toBe(quote.fee);
  });

  it("makes no fee output for a sale without a fee", async () => {
    const free = { ...SALE, feeBps: 0 };
    const { parts, quote } = buyParts({
      saleUtxo: saleUtxo(SALE_ADDRESS(), free),
      sale: free,
      amount: 20_000n,
      coinsPerUtxoSize,
    });
    expect(quote.fee).toBe(0n);
    const built = await build(parts);
    expect(built.outputs.find((o) => o.address === TREASURY)).toBeUndefined();
  });

  it("sells out: the continuation keeps the ada and no token entry", async () => {
    const { parts } = buyParts({ saleUtxo: saleUtxo(), sale: SALE, amount: 800_000n, coinsPerUtxoSize });
    const built = await build(parts);
    expect(built.outputs.find((o) => o.address === SALE_ADDRESS())?.value).toEqual({
      lovelace: 2_000_000n,
    });
  });

  it("keeps a staked sale's stake credential on the continuation and the proceeds", async () => {
    const staked = saleAddress(0, { kind: "key", hash: STAKE_KEY });
    const { parts } = buyParts({
      saleUtxo: saleUtxo(staked),
      sale: SALE,
      amount: 20_000n,
      coinsPerUtxoSize,
    });
    const built = await build(parts);
    expect(built.outputs.some((o) => o.address === staked)).toBe(true);
    const lock = built.outputs.find((o) => o.address === proceedsAddress(staked));
    expect(lock).toBeDefined();
    expect(deserializeAddress(lock!.address).stakeCredentialHash).toBe(STAKE_KEY);
  });

  it("is rejected by the validator when a staked sale's proceeds lose its stake credential", async () => {
    const staked = saleAddress(0, { kind: "key", hash: STAKE_KEY });
    const { parts, quote } = buyParts({
      saleUtxo: saleUtxo(staked),
      sale: SALE,
      amount: 300_000n,
      coinsPerUtxoSize,
    });
    const unstaked = replacePart(
      parts,
      "proceeds",
      output({
        address: proceedsAddress(SALE_ADDRESS()),
        value: [{ unit: "lovelace", quantity: quote.proceeds.toString() }],
        datum: { type: "inline", data: vestingDatumToData(proceedsLockDatum(SALE, quote.proceeds)) },
      }),
    );
    await expect(build(parts)).resolves.toBeDefined();
    await expect(build(unstaked)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });

  it.each([0n, -1n, 800_001n])("refuses to buy %s units", (amount) => {
    expect(() => buyParts({ saleUtxo: saleUtxo(), sale: SALE, amount, coinsPerUtxoSize })).toThrow();
  });

  // The same purchase with one rule broken: the validator rejects each.
  const tampered: [string, (parts: PartEntry[], quote: { cost: bigint; fee: bigint }) => PartEntry[]][] = [
    [
      "the proceeds lock schedules less than the cost",
      (parts, { cost }) =>
        replacePart(
          parts,
          "proceeds",
          output({
            address: proceedsAddress(SALE_ADDRESS()),
            value: [{ unit: "lovelace", quantity: (cost - 1n).toString() }],
            datum: { type: "inline", data: vestingDatumToData(proceedsLockDatum(SALE, cost - 1n)) },
          }),
        ),
    ],
    [
      "the proceeds lock vests sooner",
      (parts, { cost }) =>
        replacePart(
          parts,
          "proceeds",
          output({
            address: proceedsAddress(SALE_ADDRESS()),
            value: [{ unit: "lovelace", quantity: cost.toString() }],
            datum: {
              type: "inline",
              data: vestingDatumToData({ ...proceedsLockDatum(SALE, cost), endTime: END - 1 }),
            },
          }),
        ),
    ],
    ["the fee is missing", (parts) => replacePart(parts, "fee")],
    [
      "the fee is one lovelace short",
      (parts, { fee }) =>
        replacePart(
          parts,
          "fee",
          output({
            address: TREASURY,
            value: [{ unit: "lovelace", quantity: (fee - 1n).toString() }],
            datum: { type: "inline", data: POLICY },
          }),
        ),
    ],
    [
      "the fee is not tagged with the policy id",
      (parts, { fee }) =>
        replacePart(
          parts,
          "fee",
          output({ address: TREASURY, value: [{ unit: "lovelace", quantity: fee.toString() }] }),
        ),
    ],
    [
      "the continuation's datum changes the price",
      (parts) =>
        replacePart(
          parts,
          "continuation",
          output({
            address: SALE_ADDRESS(),
            value: [
              { unit: "lovelace", quantity: "2000000" },
              { unit: UNIT, quantity: "500000" },
            ],
            datum: { type: "inline", data: saleDatumToData({ ...SALE, price: 1n }) },
          }),
        ),
    ],
    [
      "the continuation keeps more units than were sold",
      (parts) =>
        replacePart(
          parts,
          "continuation",
          output({
            address: SALE_ADDRESS(),
            value: [
              { unit: "lovelace", quantity: "2000000" },
              { unit: UNIT, quantity: "500001" },
            ],
            datum: { type: "inline", data: saleDatumToData(SALE) },
          }),
        ),
    ],
  ];

  it.each(tampered)("is rejected by the validator when %s", async (_, tamper) => {
    // A purchase big enough that the fee is above its min-UTxO: 300,000 units,
    // 450 ADA, fee 4.5 ADA.
    const { parts, quote } = buyParts({
      saleUtxo: saleUtxo(),
      sale: SALE,
      amount: 300_000n,
      coinsPerUtxoSize,
    });
    // The untampered purchase is accepted...
    await expect(build(parts)).resolves.toBeDefined();
    // ...and the tampered one is not.
    await expect(build(tamper(parts, quote))).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });
});

describe.runIf(bundled)("Close transaction (offline evaluation)", () => {
  const TEAM = serializeAddressObj(pubKeyAddress(TEAM_KEY), 0);

  function buildClose(validFrom: number) {
    return offlineBuilder().build(closeParts({ saleUtxo: saleUtxo(), sale: SALE, validFrom }), {
      payer: { changeAddress: TEAM, utxos: [{ ...buyerUtxo(0), output: { ...buyerUtxo(0).output, address: TEAM } }] },
    });
  }

  it("is accepted after the proceeds have vested, signed by the beneficiary", async () => {
    const built = await buildClose(END + 1);
    expect(built.redeemers).toHaveLength(1);
    // The unsold units go back to the payer, the beneficiary.
    expect(built.outputs.find((o) => o.address === TEAM)?.value[UNIT]).toBe(800_000n);
  });

  it("is rejected by the validator before the proceeds have fully vested", async () => {
    await expect(buildClose(END)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
    await expect(buildClose(START)).rejects.toMatchObject({ code: "EVALUATION_FAILED" });
  });
});

describe.runIf(bundled)("Claiming proceeds (offline evaluation)", () => {
  const TEAM = serializeAddressObj(pubKeyAddress(TEAM_KEY), 0);
  const TOTAL = 450_000_000n;
  const lockUtxo: UTxO = {
    input: { txHash: "99".repeat(32), outputIndex: 1 },
    output: {
      address: proceedsAddress(SALE_ADDRESS()),
      amount: [{ unit: "lovelace", quantity: TOTAL.toString() }],
      plutusData: serializeData(vestingDatumToData(proceedsLockDatum(SALE, TOTAL)), "Mesh"),
    },
  };

  function buildClaim(validFrom: number) {
    return offlineBuilder().build(
      claimLockParts({ lockUtxo, validFrom, coinsPerUtxoSize: COINS_PER_UTXO_SIZE }),
      { payer: { changeAddress: TEAM, utxos: [{ ...buyerUtxo(0), output: { ...buyerUtxo(0).output, address: TEAM } }] } },
    );
  }

  it("releases the vested ada and keeps the rest locked under the same datum", async () => {
    // Halfway through the schedule: half has vested.
    const built = await buildClaim(START + 300_000);
    const rest = built.outputs.find((o) => o.address === lockUtxo.output.address);
    expect(rest?.value).toEqual({ lovelace: TOTAL / 2n });
    expect(inlineDatum(rest?.datum)).toBe(lockUtxo.output.plutusData);
  });

  it("raises a remainder below the min-UTxO to it", async () => {
    // A millisecond before the end, 750 lovelace remain: the output needs more.
    const built = await buildClaim(END - 1);
    const rest = built.outputs.find((o) => o.address === lockUtxo.output.address);
    expect(rest?.value.lovelace).toBeGreaterThan(750n);
    expect(inlineDatum(rest?.datum)).toBe(lockUtxo.output.plutusData);
  });

  it("leaves nothing locked once the schedule has ended", async () => {
    const built = await buildClaim(END);
    expect(built.outputs.find((o) => o.address === lockUtxo.output.address)).toBeUndefined();
  });
});

describe.runIf(bundled)("Finding the genuine sale", () => {
  const MINT_TX = "22".repeat(32);
  const BUY_1 = "33".repeat(32);
  const BUY_2 = "44".repeat(32);
  const COPY_TX = "55".repeat(32);
  const LAUNCHER = serializeAddressObj(pubKeyAddress("ab".repeat(28)), 0);

  function at(txHash: string, outputIndex: number, units: string, sale = SALE): UTxO {
    const u = saleUtxo(SALE_ADDRESS(), sale);
    u.input = { txHash, outputIndex };
    u.output.amount = [
      { unit: "lovelace", quantity: "2000000" },
      { unit: UNIT, quantity: units },
    ];
    return u;
  }

  /** A Blockfrost input entry spending `utxo`. */
  function spending(utxo: UTxO) {
    return {
      tx_hash: utxo.input.txHash,
      output_index: utxo.input.outputIndex,
      address: utxo.output.address,
      inline_datum: utxo.output.plutusData ?? null,
      collateral: false,
      reference: false,
    };
  }

  /**
   * A chain where POLICY minted 1,000,000 RUG in MINT_TX, opening a sale of
   * 800,000 (output 1) with SALE. Two purchases followed: BUY_1 spent the
   * mint's sale output, BUY_2 spent BUY_1's continuation and left 600,000. At
   * the sale address now: that continuation, a copy with the same datum and
   * more units made by COPY_TX (which spent no sale UTxO), and a UTxO with
   * another price.
   */
  function fakeChain(mintSaleOutput: { address: string; datum: string | null }) {
    const opened = at(MINT_TX, 1, "800000");
    const afterBuy1 = at(BUY_1, 0, "700000");
    const genuine = at(BUY_2, 0, "600000");
    const copy = at(COPY_TX, 0, "750000");
    const otherPrice = at(COPY_TX, 1, "790000", { ...SALE, price: 1n });
    const buyer = { tx_hash: "66".repeat(32), output_index: 0, address: BUYER, collateral: false, reference: false };
    const collateral = { ...spending(afterBuy1), tx_hash: "77".repeat(32), collateral: true };
    const responses: Record<string, unknown> = {
      [`assets/policy/${POLICY}`]: [{ asset: UNIT, quantity: "1000000" }],
      [`assets/${UNIT}/history`]: [{ tx_hash: MINT_TX, action: "minted" }],
      [`txs/${MINT_TX}/utxos`]: {
        inputs: [{ tx_hash: TX_HASH, output_index: 0, address: LAUNCHER }],
        outputs: [
          { address: LAUNCHER, amount: [{ unit: "lovelace", quantity: "5000000" }], inline_datum: null, output_index: 0 },
          {
            address: mintSaleOutput.address,
            amount: opened.output.amount,
            inline_datum: mintSaleOutput.datum,
            output_index: 1,
          },
        ],
      },
      [`txs/${BUY_1}/utxos`]: { inputs: [buyer, spending(opened)], outputs: [] },
      [`txs/${BUY_2}/utxos`]: { inputs: [collateral, spending(afterBuy1), buyer], outputs: [] },
      [`txs/${COPY_TX}/utxos`]: { inputs: [buyer], outputs: [] },
    };
    const chain: ChainReader = {
      get: async (path: string) => {
        if (path in responses) return responses[path];
        if (path.startsWith("assets/policy/")) return [];
        throw new Error(`404: ${path}`);
      },
      fetchAddressUTxOs: async (address: string, asset?: string) =>
        address === SALE_ADDRESS() && asset === UNIT ? [otherPrice, copy, genuine] : [],
    };
    return { chain, genuine, copy };
  }

  it("is the UTxO that descends from the mint's sale output, not a copy with the same datum", async () => {
    const { chain, genuine, copy } = fakeChain({ address: SALE_ADDRESS(), datum: saleDatumCbor() });
    const minted = await findMintedSale(chain, POLICY, 0);
    expect(minted).toMatchObject({
      unit: UNIT,
      mintTxHash: MINT_TX,
      outputIndex: 1,
      address: SALE_ADDRESS(),
      datum: SALE,
      forSale: 800_000n,
    });
    expect(await descendsFromMint(chain, copy, minted!)).toBe(false);
    expect(await descendsFromMint(chain, genuine, minted!)).toBe(true);
    const found = await findSaleUtxo(chain, POLICY, 0);
    expect(found?.utxo).toBe(genuine);
  });

  it("gives up past the hop limit", async () => {
    const { chain, genuine } = fakeChain({ address: SALE_ADDRESS(), datum: saleDatumCbor() });
    const minted = (await findMintedSale(chain, POLICY, 0))!;
    expect(await descendsFromMint(chain, genuine, minted, 1)).toBe(false);
    expect(await descendsFromMint(chain, genuine, minted, 2)).toBe(true);
  });

  it("finds no sale when the mint opened none at the sale script", async () => {
    const { chain } = fakeChain({ address: BUYER, datum: saleDatumCbor() });
    expect(await findMintedSale(chain, POLICY, 0)).toBeUndefined();
    expect(await findSaleUtxo(chain, POLICY, 0)).toBeUndefined();
  });

  it("finds no sale for a policy with no token", async () => {
    const { chain } = fakeChain({ address: SALE_ADDRESS(), datum: saleDatumCbor() });
    expect(await findSaleUtxo(chain, "ef".repeat(28), 0)).toBeUndefined();
  });
});

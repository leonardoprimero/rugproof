import { KoiosProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { findMintTx, isNotFound } from "./core.js";
import {
  KOIOS_PREPROD_URL,
  koiosChainReader,
  koiosProvider,
  notFoundError,
  parseAssetListText,
} from "./koios.js";

// The Koios facade answers the Blockfrost paths the library reads. These
// tests serve it Koios responses recorded from https://preprod.koios.rest
// (trimmed to the fields read) for the deployed demo launch, and assert the
// answers equal what Blockfrost (Demeter's Blockfrost-compatible preprod API)
// answered for the same path.

const BASE = "https://koios.test/api/v1";
const POLICY = "59974a2a203161a3907f2cc8be7d922318c8d52026f98aacdcc07829";
const NAME = "52554750524f4f46"; // "RUGPROOF"
const UNIT = POLICY + NAME;
const MINT_TX = "43f64b3f7039e37731852b127faf163d1165c27af35d9add01b95fda31ef8525";
const SETTINGS_TX = "86aa6d880ec0097dbdac5f3f1483c277916fb62d1013437f8efe632332b400f4";
const TEAM = "addr_test1qrs9z8eqkw7tc4wr0mhcmuju3ms82vur0zdhetf7m57qyguful2yc8sq79mddpjpprmqx59jwwg7j4nw3e7vcpq4yeqqcke77v";
const VESTING = "addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq";
const SETTINGS = "addr_test1wqxanxpgepuw80tk8au9epdpuk0jr5spqhuvl5ha2gw3wpgnduw0l";
const SETTINGS_DATUM =
  "d8799fd8799fd8799fd879801a017d7840d8799fd8799f581ce0511f20b3bcbc55c37eef8df25c8ee0753383789b7cad3edd3c0223ffd8799fd8799fd8799f581c89e7d44c1e00f176d6864108f60350b27391e9566e8e7ccc04152640ffffffffffffd87a80d87a80ff";
const LOCK_DATUM =
  "d8799fd8799f581ce0511f20b3bcbc55c37eef8df25c8ee0753383789b7cad3edd3c0223ffd8799f581ce0511f20b3bcbc55c37eef8df25c8ee0753383789b7cad3edd3c0223ff9fd8799f581c59974a2a203161a3907f2cc8be7d922318c8d52026f98aacdcc078294852554750524f4f461a0003d090ffff1b000001a260a3eb081b000001a5ff9c9b081b000001a5ff9c9b09ff";
const LOCK_DATUM_HASH = "f52ebc359be6cab4b8a474a74c4e5bae13abd377b49eac3bd8bec6195a7bc188";
const FEE_DATUM = "581c" + POLICY;
const FEE_DATUM_HASH = "b9ad38ea655c7db48c6f9930f23e5ef1139f901884f737326b667565ea4e7c2a";
const MINT_REDEEMER_HASH = "923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec";
const UNUSED_POLICY = "00".repeat(28);
const UNKNOWN_HASH = "00".repeat(32);

const io = (
  txHash: string,
  index: number,
  address: string,
  value: string,
  rest: Record<string, unknown> = {},
) => ({
  value,
  tx_hash: txHash,
  tx_index: index,
  asset_list: [],
  datum_hash: null,
  inline_datum: null,
  payment_addr: { bech32: address },
  reference_script: null,
  ...rest,
});

const token = (quantity: string) => ({
  decimals: 0,
  quantity,
  policy_id: POLICY,
  asset_name: NAME,
  fingerprint: "asset1mwfgv5cyk6ecs7gdllzh7a2hllqh2xwfe2uned",
});

/** POST tx_info for the demo launch (Koios lists outputs out of order). */
const MINT_TX_INFO = {
  tx_hash: MINT_TX,
  collateral_inputs: [io(SETTINGS_TX, 1, TEAM, "9997185627")],
  collateral_output: io(MINT_TX, 3, TEAM, "9996690768", { asset_list: "[]" }),
  reference_inputs: [
    io(SETTINGS_TX, 0, SETTINGS, "2500000", {
      asset_list: [
        {
          decimals: 0,
          quantity: "1",
          policy_id: "0dd99828c878e3bd763f785c85a1e59f21d20105f8cfd2fd521d1705",
          asset_name: "73657474696e6773",
        },
      ],
      datum_hash: "14dfe80630a743ee26ce033d267b41f25c749d8c8b93cc894b007cd69a49aaa3",
      inline_datum: { bytes: SETTINGS_DATUM, value: {} },
    }),
  ],
  inputs: [io(SETTINGS_TX, 1, TEAM, "9997185627")],
  outputs: [
    io(MINT_TX, 1, TEAM, "25000000", {
      datum_hash: FEE_DATUM_HASH,
      inline_datum: { bytes: FEE_DATUM, value: { bytes: POLICY } },
    }),
    io(MINT_TX, 2, TEAM, "9970123101", { asset_list: [token("750000")] }),
    io(MINT_TX, 0, VESTING, "1732620", {
      asset_list: [token("250000")],
      datum_hash: LOCK_DATUM_HASH,
      inline_datum: { bytes: LOCK_DATUM, value: {} },
    }),
  ],
  assets_minted: [token("1000000")],
  plutus_contracts: [
    {
      size: 2580,
      input: {
        datum: null,
        redeemer: {
          fee: "21581",
          unit: { mem: "262189", steps: "89489357" },
          datum: { hash: MINT_REDEEMER_HASH, value: { fields: [], constructor: 0 } },
          purpose: "mint",
        },
      },
      address: null,
      script_hash: POLICY,
      spends_input: null,
      valid_contract: true,
    },
  ],
};

/** What Blockfrost answers for `txs/{MINT_TX}/utxos` (`consumed_by_tx` left out). */
const BLOCKFROST_MINT_UTXOS = {
  hash: MINT_TX,
  inputs: [
    {
      address: SETTINGS,
      amount: [
        { unit: "lovelace", quantity: "2500000" },
        { unit: "0dd99828c878e3bd763f785c85a1e59f21d20105f8cfd2fd521d170573657474696e6773", quantity: "1" },
      ],
      tx_hash: SETTINGS_TX,
      output_index: 0,
      data_hash: "14dfe80630a743ee26ce033d267b41f25c749d8c8b93cc894b007cd69a49aaa3",
      inline_datum: SETTINGS_DATUM,
      reference_script_hash: null,
      collateral: false,
      reference: true,
    },
    {
      address: TEAM,
      amount: [{ unit: "lovelace", quantity: "9997185627" }],
      tx_hash: SETTINGS_TX,
      output_index: 1,
      data_hash: null,
      inline_datum: null,
      reference_script_hash: null,
      collateral: false,
      reference: false,
    },
    {
      address: TEAM,
      amount: [{ unit: "lovelace", quantity: "9997185627" }],
      tx_hash: SETTINGS_TX,
      output_index: 1,
      data_hash: null,
      inline_datum: null,
      reference_script_hash: null,
      collateral: true,
      reference: false,
    },
  ],
  outputs: [
    {
      address: VESTING,
      amount: [
        { unit: "lovelace", quantity: "1732620" },
        { unit: UNIT, quantity: "250000" },
      ],
      output_index: 0,
      data_hash: LOCK_DATUM_HASH,
      inline_datum: LOCK_DATUM,
      collateral: false,
      reference_script_hash: null,
    },
    {
      address: TEAM,
      amount: [{ unit: "lovelace", quantity: "25000000" }],
      output_index: 1,
      data_hash: FEE_DATUM_HASH,
      inline_datum: FEE_DATUM,
      collateral: false,
      reference_script_hash: null,
    },
    {
      address: TEAM,
      amount: [
        { unit: "lovelace", quantity: "9970123101" },
        { unit: UNIT, quantity: "750000" },
      ],
      output_index: 2,
      data_hash: null,
      inline_datum: null,
      collateral: false,
      reference_script_hash: null,
    },
    {
      address: TEAM,
      amount: [{ unit: "lovelace", quantity: "9996690768" }],
      output_index: 3,
      data_hash: null,
      inline_datum: null,
      collateral: true,
      reference_script_hash: null,
    },
  ],
};

/** What Blockfrost answers for `txs/{MINT_TX}/redeemers`. */
const BLOCKFROST_MINT_REDEEMERS = [
  {
    tx_index: 0,
    purpose: "mint",
    script_hash: POLICY,
    redeemer_data_hash: MINT_REDEEMER_HASH,
    datum_hash: MINT_REDEEMER_HASH,
    unit_mem: "262189",
    unit_steps: "89489357",
    fee: "21581",
  },
];

// A vesting claim on preprod (af42d43b...): its spend redeemer's data never
// appeared as a datum, so Koios's datum_info does not know it.
const CLAIM_TX = "af42d43b23d326fa498fcf597affdd8d942e72d08d828d3f7317bbbe5b7485d7";
const CLAIM_SOURCE = "a187b86688025432c844ee95895e956e7e1ccb8e85c994c00a27406e5fe27d43";
const CLAIM_REDEEMER_HASH = "12b307424d45d1814b2a1b200e5bd26358fb6336be62e255c7d8402b2a799a9b";
const CLAIM_REDEEMER_CBOR =
  "d8799fd8799f581c455946880a253667533dc60d3be9816b27050182d8fba73d727776c5ffff";
const CLAIM_TX_INFO = {
  tx_hash: CLAIM_TX,
  inputs: [io(CLAIM_SOURCE, 3, TEAM, "5000000"), io(CLAIM_SOURCE, 0, VESTING, "3000000")],
  outputs: [],
  collateral_inputs: [],
  // The ledger's Haskell `show` of the multi-asset, as Koios serves it.
  collateral_output: io(CLAIM_TX, 4, TEAM, "2231313", {
    asset_list:
      '[(PolicyID {policyID = ScriptHash "28e2a1936c7be1c9aee0de18bcd65671f60db520d72f59e590cfd0bf"},[("54494445",9900)]),(PolicyID {policyID = ScriptHash "555246407afa34993351b8fd6d339c80fcb5df31ebe982a7e9370ffa"},[("43414d5033",1)])]',
  }),
  reference_inputs: [],
  assets_minted: [],
  plutus_contracts: [
    {
      script_hash: "8f8a46fa67fc1c224e3ac5f23ee6d85261726d920f4d32a26d3ecba3",
      spends_input: { tx_hash: CLAIM_SOURCE, tx_index: 0 },
      input: {
        redeemer: {
          fee: "82825",
          unit: { mem: "989167", steps: "357142678" },
          datum: {
            hash: CLAIM_REDEEMER_HASH,
            value: {
              fields: [
                {
                  fields: [{ bytes: "455946880a253667533dc60d3be9816b27050182d8fba73d727776c5" }],
                  constructor: 0,
                },
              ],
              constructor: 0,
            },
          },
          purpose: "spend",
        },
      },
    },
  ],
};

/** GET tip, and Blockfrost's `blocks/latest` fields for the same block. */
const TIP = {
  hash: "cfeb3248473c9b5c56cb7b49aeb3b7f69e7cb168abc1c2bd1a74c9c75a39e1a3",
  epoch_no: 330,
  era: "Conway",
  abs_slot: 141247967,
  epoch_slot: 329567,
  block_height: 5513765,
  block_no: 5513765,
  block_time: 1796931167,
};
const BLOCKFROST_LATEST = {
  time: 1796931167,
  height: 5513765,
  hash: "cfeb3248473c9b5c56cb7b49aeb3b7f69e7cb168abc1c2bd1a74c9c75a39e1a3",
  slot: 141247967,
  epoch: 330,
  epoch_slot: 329567,
};

/** GET genesis (alonzogenesis dropped), and Blockfrost's `genesis`. */
const GENESIS = {
  networkmagic: "1",
  networkid: "Testnet",
  activeslotcoeff: "0.05",
  updatequorum: "5",
  maxlovelacesupply: "45000000000000000",
  epochlength: "432000",
  systemstart: 1654041600,
  slotsperkesperiod: "129600",
  slotlength: "1",
  maxkesrevolutions: "62",
  securityparam: "2160",
};
const BLOCKFROST_GENESIS = {
  active_slots_coefficient: 0.05,
  update_quorum: 5,
  max_lovelace_supply: "45000000000000000",
  network_magic: 1,
  epoch_length: 432000,
  system_start: 1654041600,
  slots_per_kes_period: 129600,
  slot_length: 1,
  max_kes_evolutions: 62,
  security_param: 2160,
};

/** POST address_utxos (extended) at the vesting script, filtered to the demo token. */
const LOCK_UTXO = {
  tx_hash: MINT_TX,
  tx_index: 0,
  address: VESTING,
  value: "1732620",
  stake_address: null,
  payment_cred: "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1",
  datum_hash: LOCK_DATUM_HASH,
  inline_datum: { bytes: LOCK_DATUM, value: {} },
  reference_script: null,
  asset_list: [token("250000")],
  is_spent: false,
};

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown };

/**
 * A fake Koios: `routes` maps an endpoint name to its answer (a value served
 * as JSON with status 200, or a function of the call returning a Response).
 * Any other endpoint answers 404 like a server without it.
 */
function fakeKoios(routes: Record<string, unknown | ((call: Call) => Response | unknown)>) {
  const calls: Call[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight--;
    const endpoint = url.slice(BASE.length + 1).split("?")[0]!;
    if (!(endpoint in routes)) return new Response("not here", { status: 404 });
    const route = routes[endpoint];
    const answer = typeof route === "function" ? route(call) : route;
    return answer instanceof Response ? answer : Response.json(answer);
  }) as typeof globalThis.fetch;
  const reader = koiosChainReader({ baseUrl: BASE, fetch, retryDelayMs: 0 });
  return { reader, calls, maxInFlight: () => maxInFlight };
}

/** What a rejected promise threw. */
async function thrown(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("koiosChainReader: assets/policy/{policy_id}", () => {
  it("lists the policy's assets as Blockfrost does", async () => {
    const { reader, calls } = fakeKoios({
      policy_asset_list: [
        { asset_name: NAME, fingerprint: "asset1mw…", total_supply: "1000000", decimals: 0 },
      ],
    });
    expect(await reader.get(`assets/policy/${POLICY}`)).toEqual([
      { asset: UNIT, quantity: "1000000" },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe(
      `${BASE}/policy_asset_list?_asset_policy=${POLICY}&offset=0&limit=1000`,
    );
  });

  it("throws Blockfrost's 404 for a policy with no token, so findMintTx says not-found", async () => {
    const { reader } = fakeKoios({ policy_asset_list: [] });
    const error = await thrown(reader.get(`assets/policy/${UNUSED_POLICY}`));
    expect(isNotFound(error)).toBe(true);
    expect(error).toBe(notFoundError());
    expect(await findMintTx(reader, UNUSED_POLICY)).toEqual({
      found: false,
      reason: "not-found",
    });
  });

  it("reads every page of a large policy", async () => {
    const page = (offset: number, size: number) =>
      Array.from({ length: size }, (_, i) => ({
        asset_name: (offset + i).toString(16).padStart(4, "0"),
        total_supply: "1",
      }));
    const { reader, calls } = fakeKoios({
      policy_asset_list: (call: Call) =>
        call.url.includes("offset=0&") ? page(0, 1000) : page(1000, 2),
    });
    const assets = (await reader.get(`assets/policy/${POLICY}`)) as unknown[];
    expect(assets).toHaveLength(1002);
    expect(calls.map((c) => new URL(c.url).searchParams.get("offset"))).toEqual(["0", "1000"]);
  });
});

describe("koiosChainReader: assets/{unit}/history", () => {
  it("lists mints and burns oldest first, as Blockfrost does", async () => {
    const { reader, calls } = fakeKoios({
      asset_history: [
        {
          policy_id: POLICY,
          asset_name: NAME,
          minting_txs: [
            { tx_hash: "bb".repeat(32), metadata: [], quantity: "-400", block_time: 1796920000 },
            { tx_hash: MINT_TX, metadata: [], quantity: "1000000", block_time: 1796917552 },
          ],
        },
      ],
    });
    expect(await reader.get(`assets/${UNIT}/history`)).toEqual([
      { tx_hash: MINT_TX, action: "minted", amount: "1000000" },
      { tx_hash: "bb".repeat(32), action: "burned", amount: "400" },
    ]);
    expect(calls[0]!.url).toBe(`${BASE}/asset_history?_asset_policy=${POLICY}&_asset_name=${NAME}`);
  });

  it("throws Blockfrost's 404 for an unknown asset", async () => {
    const { reader } = fakeKoios({ asset_history: [] });
    expect(isNotFound(await thrown(reader.get(`assets/${UNUSED_POLICY}/history`)))).toBe(true);
  });
});

describe("koiosChainReader: txs/{hash}/utxos and txs/{hash}/redeemers", () => {
  it("answers Blockfrost's utxos for the demo launch", async () => {
    const { reader, calls } = fakeKoios({ tx_info: [MINT_TX_INFO] });
    const utxos = (await reader.get(`txs/${MINT_TX}/utxos`)) as typeof BLOCKFROST_MINT_UTXOS;
    // Blockfrost's input order is its own; compare inputs as a set.
    const key = (i: { tx_hash: string; output_index: number; collateral: boolean; reference: boolean }) =>
      `${i.tx_hash}#${i.output_index}/${i.collateral}/${i.reference}`;
    const byKey = (list: typeof utxos.inputs) => [...list].sort((a, b) => key(a).localeCompare(key(b)));
    expect(byKey(utxos.inputs)).toEqual(byKey(BLOCKFROST_MINT_UTXOS.inputs));
    expect(utxos.outputs).toEqual(BLOCKFROST_MINT_UTXOS.outputs);
    expect(utxos.hash).toBe(MINT_TX);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.body).toEqual({
      _tx_hashes: [MINT_TX],
      _inputs: true,
      _assets: true,
      _scripts: true,
      _bytecode: true,
    });
  });

  it("answers Blockfrost's redeemers from the same tx_info request", async () => {
    const { reader, calls } = fakeKoios({ tx_info: [MINT_TX_INFO] });
    await reader.get(`txs/${MINT_TX}/utxos`);
    expect(await reader.get(`txs/${MINT_TX}/redeemers`)).toEqual(BLOCKFROST_MINT_REDEEMERS);
    expect(calls).toHaveLength(1);
  });

  it("indexes a spend redeemer by the input's place among the sorted inputs", async () => {
    const { reader } = fakeKoios({ tx_info: [CLAIM_TX_INFO] });
    // Koios lists the inputs #3, #0; the redeemer spends #0, the first sorted.
    expect(await reader.get(`txs/${CLAIM_TX}/redeemers`)).toEqual([
      {
        tx_index: 0,
        purpose: "spend",
        script_hash: "8f8a46fa67fc1c224e3ac5f23ee6d85261726d920f4d32a26d3ecba3",
        redeemer_data_hash: CLAIM_REDEEMER_HASH,
        datum_hash: CLAIM_REDEEMER_HASH,
        unit_mem: "989167",
        unit_steps: "357142678",
        fee: "82825",
      },
    ]);
  });

  it("reads the collateral return's assets from Koios's text form", async () => {
    const { reader } = fakeKoios({ tx_info: [CLAIM_TX_INFO] });
    const utxos = (await reader.get(`txs/${CLAIM_TX}/utxos`)) as typeof BLOCKFROST_MINT_UTXOS;
    expect(utxos.outputs).toEqual([
      {
        address: TEAM,
        amount: [
          { unit: "lovelace", quantity: "2231313" },
          { unit: "28e2a1936c7be1c9aee0de18bcd65671f60db520d72f59e590cfd0bf54494445", quantity: "9900" },
          { unit: "555246407afa34993351b8fd6d339c80fcb5df31ebe982a7e9370ffa43414d5033", quantity: "1" },
        ],
        output_index: 4,
        data_hash: null,
        inline_datum: null,
        collateral: true,
        reference_script_hash: null,
      },
    ]);
  });

  it("re-encodes an inline datum Koios served without bytes, only when it hashes right", async () => {
    const withoutBytes = (hash: string) => ({
      ...MINT_TX_INFO,
      outputs: [
        io(MINT_TX, 1, TEAM, "25000000", {
          datum_hash: hash,
          inline_datum: { bytes: null, value: { bytes: POLICY } },
        }),
      ],
    });
    const good = fakeKoios({ tx_info: [withoutBytes(FEE_DATUM_HASH)] });
    const utxos = (await good.reader.get(`txs/${MINT_TX}/utxos`)) as typeof BLOCKFROST_MINT_UTXOS;
    expect(utxos.outputs[0]!.inline_datum).toBe(FEE_DATUM);

    const bad = fakeKoios({ tx_info: [withoutBytes(UNKNOWN_HASH)] });
    expect(String(await thrown(bad.reader.get(`txs/${MINT_TX}/utxos`)))).toMatch(
      /inline datum without its bytes/,
    );
  });

  it("throws Blockfrost's 404 for an unknown transaction, and asks again later", async () => {
    const { reader, calls } = fakeKoios({ tx_info: [] });
    expect(isNotFound(await thrown(reader.get(`txs/${UNKNOWN_HASH}/utxos`)))).toBe(true);
    expect(isNotFound(await thrown(reader.get(`txs/${UNKNOWN_HASH}/redeemers`)))).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe("parseAssetListText", () => {
  it("reads JSON text and the ledger's show form", () => {
    expect(parseAssetListText("[]")).toEqual([]);
    expect(
      parseAssetListText(
        '[(PolicyID {policyID = ScriptHash "' + POLICY + '"},[("",5),("' + NAME + '",7)])]',
      ),
    ).toEqual([
      { policy_id: POLICY, asset_name: "", quantity: "5" },
      { policy_id: POLICY, asset_name: NAME, quantity: "7" },
    ]);
  });

  it("refuses text it cannot read whole", () => {
    expect(() => parseAssetListText("[(PolicyID {policyID = oops})]")).toThrow(/cannot parse/);
    expect(() =>
      parseAssetListText(
        '[(PolicyID {policyID = ScriptHash "' + POLICY + '"},[("' + NAME + '",7)]),garbage]',
      ),
    ).toThrow(/cannot parse/);
  });
});

describe("koiosChainReader: scripts/datum/{hash}/cbor", () => {
  it("answers a datum's bytes from datum_info", async () => {
    const { reader, calls } = fakeKoios({
      datum_info: [
        { datum_hash: MINT_REDEEMER_HASH, creation_tx_hash: "93".repeat(32), value: {}, bytes: "d87980" },
      ],
    });
    expect(await reader.get(`scripts/datum/${MINT_REDEEMER_HASH}/cbor`)).toEqual({
      cbor: "d87980",
    });
    expect(calls[0]!.body).toEqual({ _datum_hashes: [MINT_REDEEMER_HASH] });
  });

  it("answers redeemer data datum_info does not know from the transaction read before", async () => {
    const { reader } = fakeKoios({ tx_info: [CLAIM_TX_INFO], datum_info: [] });
    await reader.get(`txs/${CLAIM_TX}/redeemers`);
    expect(await reader.get(`scripts/datum/${CLAIM_REDEEMER_HASH}/cbor`)).toEqual({
      cbor: CLAIM_REDEEMER_CBOR,
    });
  });

  it("does not answer redeemer data whose re-encoding hashes differently", async () => {
    const forged = structuredClone(CLAIM_TX_INFO);
    forged.plutus_contracts[0]!.input.redeemer.datum.hash = UNKNOWN_HASH;
    const { reader } = fakeKoios({ tx_info: [forged], datum_info: [] });
    await reader.get(`txs/${CLAIM_TX}/redeemers`);
    expect(isNotFound(await thrown(reader.get(`scripts/datum/${UNKNOWN_HASH}/cbor`)))).toBe(true);
  });

  it("throws Blockfrost's 404 for an unknown hash", async () => {
    const { reader } = fakeKoios({ datum_info: [] });
    expect(isNotFound(await thrown(reader.get(`scripts/datum/${UNKNOWN_HASH}/cbor`)))).toBe(true);
  });
});

describe("koiosChainReader: blocks/latest and genesis", () => {
  it("answers Blockfrost's latest block from tip", async () => {
    const { reader } = fakeKoios({ tip: [TIP] });
    expect(await reader.get("blocks/latest")).toEqual(BLOCKFROST_LATEST);
  });

  it("answers Blockfrost's genesis", async () => {
    const { reader } = fakeKoios({ genesis: [GENESIS] });
    expect(await reader.get("genesis")).toEqual(BLOCKFROST_GENESIS);
  });
});

describe("koiosChainReader: fetchAddressUTxOs", () => {
  it("returns Mesh UTxOs holding the unit, asking Koios to filter by it", async () => {
    const spent = { ...LOCK_UTXO, tx_index: 7, is_spent: true };
    const other = { ...LOCK_UTXO, tx_index: 8, asset_list: [] };
    const { reader, calls } = fakeKoios({ address_utxos: [LOCK_UTXO, spent, other] });
    expect(await reader.fetchAddressUTxOs(VESTING, UNIT)).toEqual([
      {
        input: { txHash: MINT_TX, outputIndex: 0 },
        output: {
          address: VESTING,
          amount: [
            { unit: "lovelace", quantity: "1732620" },
            { unit: UNIT, quantity: "250000" },
          ],
          dataHash: LOCK_DATUM_HASH,
          plutusData: LOCK_DATUM,
          scriptRef: undefined,
          scriptHash: undefined,
        },
      },
    ]);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/v1/address_utxos");
    expect(url.searchParams.get("asset_list")).toBe(
      `cs.[{"policy_id":"${POLICY}","asset_name":"${NAME}"}]`,
    );
    expect(calls[0]!.body).toEqual({ _addresses: [VESTING], _extended: true });
  });

  it("returns every UTxO at the address without a unit", async () => {
    const { reader, calls } = fakeKoios({
      address_utxos: [LOCK_UTXO, { ...LOCK_UTXO, tx_index: 8, asset_list: [] }],
    });
    expect(await reader.fetchAddressUTxOs(VESTING)).toHaveLength(2);
    expect(new URL(calls[0]!.url).searchParams.has("asset_list")).toBe(false);
  });

  it("throws when Koios fails, rather than answering no UTxOs", async () => {
    const { reader } = fakeKoios({
      address_utxos: () => new Response("boom", { status: 500 }),
    });
    await expect(reader.fetchAddressUTxOs(VESTING, UNIT)).rejects.toThrow(/HTTP 500/);
  });
});

describe("koiosChainReader: transport", () => {
  it("throws for a path it has no mapping for, naming it", async () => {
    const { reader, calls } = fakeKoios({});
    await expect(reader.get("epochs/latest/parameters")).rejects.toThrow(
      'no Koios mapping for the Blockfrost path "epochs/latest/parameters"',
    );
    await expect(reader.get(`assets/${UNIT}/transactions`)).rejects.toThrow(/no Koios mapping/);
    expect(calls).toHaveLength(0);
  });

  it("never turns a Koios error into not-found", async () => {
    // A Koios without the endpoint answers 404 too: that is an error, not an unused policy.
    const missing = fakeKoios({});
    const error = await thrown(missing.reader.get(`assets/policy/${POLICY}`));
    expect(error).toBeInstanceOf(Error);
    expect(isNotFound(error)).toBe(false);
    await expect(findMintTx(missing.reader, POLICY)).rejects.toThrow(/HTTP 404/);
  });

  it("retries a request Koios rate-limits", async () => {
    let attempts = 0;
    const { reader, calls } = fakeKoios({
      tip: () => (++attempts < 3 ? new Response("slow down", { status: 429 }) : Response.json([TIP])),
    });
    expect(await reader.get("blocks/latest")).toEqual(BLOCKFROST_LATEST);
    expect(calls).toHaveLength(3);
  });

  it("gives up after its retries", async () => {
    const { reader, calls } = fakeKoios({ tip: () => new Response("slow down", { status: 429 }) });
    await expect(reader.get("blocks/latest")).rejects.toThrow(/HTTP 429/);
    expect(calls).toHaveLength(4);
  });

  it("sends one request at a time", async () => {
    const { reader, calls, maxInFlight } = fakeKoios({
      tip: [TIP],
      genesis: [GENESIS],
      policy_asset_list: [{ asset_name: NAME, total_supply: "1" }],
    });
    await Promise.all([
      reader.get("blocks/latest"),
      reader.get("genesis"),
      reader.get(`assets/policy/${POLICY}`),
      reader.get("blocks/latest"),
    ]);
    expect(calls).toHaveLength(4);
    expect(maxInFlight()).toBe(1);
  });

  it("sends the key as a bearer token only when one is given", async () => {
    const seen: (string | undefined)[] = [];
    const fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string>).authorization);
      return Response.json([TIP]);
    }) as typeof globalThis.fetch;
    await koiosChainReader({ baseUrl: BASE, fetch, apiKey: "k3y" }).get("blocks/latest");
    await koiosChainReader({ baseUrl: BASE, fetch, apiKey: "  " }).get("blocks/latest");
    await koiosChainReader({ baseUrl: BASE, fetch }).get("blocks/latest");
    expect(seen).toEqual(["Bearer k3y", undefined, undefined]);
  });

  it("defaults to the public preprod endpoint", async () => {
    const urls: string[] = [];
    const fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return Response.json([TIP]);
    }) as typeof globalThis.fetch;
    await koiosChainReader({ fetch }).get("/blocks/latest");
    expect(urls).toEqual([`${KOIOS_PREPROD_URL}/tip`]);
  });
});

describe("koiosProvider", () => {
  it("is Mesh's KoiosProvider answering the library's Blockfrost paths", async () => {
    const fetch = (async () => Response.json([TIP])) as typeof globalThis.fetch;
    const provider = koiosProvider({ fetch });
    expect(provider).toBeInstanceOf(KoiosProvider);
    expect(await provider.get("blocks/latest")).toEqual(BLOCKFROST_LATEST);
  });

  it("refuses a custom URL without a key, which Mesh would send a bad bearer header to", () => {
    expect(() => koiosProvider({ baseUrl: BASE })).toThrow(/needs an API key/);
    expect(koiosProvider({ baseUrl: BASE, apiKey: "k3y" })).toBeInstanceOf(KoiosProvider);
  });
});

import { core, KoiosProvider, resolveDataHash, type Asset, type UTxO } from "@meshsdk/core";

import type { ChainReader } from "./core.js";

// Koios as a ChainReader. The verifier and the sale finder ask the chain
// Blockfrost API paths (see ./core.ts, ./sale.ts, ./verify.ts, ./settings.ts).
// Blockfrost is shutting down, and Koios has a keyless public tier, so this
// facade answers those same paths from the Koios API v1 in the Blockfrost
// response shape the library reads:
//
//   Blockfrost path                  Koios endpoint
//   assets/policy/{policy_id}        GET  policy_asset_list
//   assets/{unit}/history            GET  asset_history
//   txs/{hash}/utxos                 POST tx_info (inputs, scripts, bytecode)
//   txs/{hash}/redeemers             POST tx_info (same response, cached)
//   scripts/datum/{hash}/cbor        POST datum_info, else redeemer data seen in tx_info
//   blocks/latest                    GET  tip
//   genesis                          GET  genesis
//   fetchAddressUTxOs(addr, unit?)   POST address_utxos (extended, filtered by asset)
//
// Where Blockfrost answers 404 (a policy, asset, transaction or datum it does
// not know), the facade throws what Mesh's BlockfrostProvider throws for a
// 404, so `isNotFound` in ./core.ts treats both alike. Any other failure,
// including Koios answering 404 for an endpoint it does not serve, is an
// Error, never "not found". Requests go out one at a time.

/** The public Koios API for preprod. It works without a key (public tier). */
export const KOIOS_PREPROD_URL = "https://preprod.koios.rest/api/v1";

export type KoiosOptions = {
  /** Koios API v1 base URL. Defaults to the public preprod endpoint. */
  baseUrl?: string;
  /** Koios API key (a bearer token). Blank or absent: the keyless public tier. */
  apiKey?: string;
  /** Retries of a request Koios answers 429 or 503 (default 3). */
  retries?: number;
  /** First retry delay in ms when Koios sends no Retry-After; doubles each time (default 1000). */
  retryDelayMs?: number;
  /** The fetch implementation (default: the global fetch). */
  fetch?: typeof fetch;
};

/** Koios returns at most this many rows per response. */
const PAGE_SIZE = 1000;

/** How many transactions the facade remembers (they never change once on chain). */
const TX_CACHE_SIZE = 200;

// The parts of the Koios responses the facade reads.

type KoiosAsset = { policy_id: string; asset_name: string | null; quantity: string };

type KoiosScript = { hash: string; type: string; bytes: string | null } | null;

type KoiosInlineDatum = { bytes: string | null; value: unknown } | null;

/** A transaction input or output in `tx_info`. */
type KoiosTxIo = {
  payment_addr: { bech32: string };
  value: string;
  tx_hash: string;
  tx_index: number;
  /** Koios serves `collateral_output.asset_list` as JSON text. */
  asset_list: KoiosAsset[] | string | null;
  datum_hash: string | null;
  inline_datum: KoiosInlineDatum;
  reference_script: KoiosScript;
};

type KoiosRedeemer = {
  purpose: string;
  fee: string | number;
  unit: { steps: string | number; mem: string | number };
  datum: { hash: string; value: unknown };
};

type KoiosContract = {
  script_hash: string;
  spends_input: { tx_hash: string; tx_index: number } | null;
  input: { redeemer: KoiosRedeemer | null } | null;
};

type KoiosTx = {
  tx_hash: string;
  inputs: KoiosTxIo[] | null;
  outputs: KoiosTxIo[] | null;
  collateral_inputs: KoiosTxIo[] | null;
  collateral_output: KoiosTxIo | null;
  reference_inputs: KoiosTxIo[] | null;
  assets_minted: KoiosAsset[] | null;
  plutus_contracts: KoiosContract[] | null;
};

/** A UTxO in `address_utxos` with `_extended`. */
type KoiosUtxo = {
  tx_hash: string;
  tx_index: number;
  address: string;
  value: string;
  datum_hash: string | null;
  inline_datum: KoiosInlineDatum;
  reference_script: KoiosScript;
  asset_list: KoiosAsset[] | string | null;
  is_spent?: boolean;
};

// The Blockfrost shapes the facade answers with (only what it can fill in;
// `consumed_by_tx` on outputs is not served by tx_info and is left out).

type BlockfrostAmount = { unit: string; quantity: string };

type BlockfrostTxInput = {
  address: string;
  amount: BlockfrostAmount[];
  tx_hash: string;
  output_index: number;
  data_hash: string | null;
  inline_datum: string | null;
  reference_script_hash: string | null;
  collateral: boolean;
  reference: boolean;
};

type BlockfrostTxOutput = {
  address: string;
  amount: BlockfrostAmount[];
  output_index: number;
  data_hash: string | null;
  inline_datum: string | null;
  collateral: boolean;
  reference_script_hash: string | null;
};

type BlockfrostRedeemer = {
  tx_index: number;
  purpose: string;
  script_hash: string;
  redeemer_data_hash: string;
  datum_hash: string;
  unit_mem: string;
  unit_steps: string;
  fee: string;
};

/** What Mesh's BlockfrostProvider throws for a Blockfrost 404, which `isNotFound` recognises. */
export function notFoundError(): string {
  return JSON.stringify({
    data: {
      status_code: 404,
      error: "Not Found",
      message: "The requested component has not been found.",
    },
    headers: {},
    status: 404,
  });
}

/** Blockfrost paths the facade answers, in the order they are matched. */
const ROUTES = {
  policyAssets: /^assets\/policy\/([0-9a-f]{56})$/,
  assetHistory: /^assets\/([0-9a-f]{56})([0-9a-f]{0,64})\/history$/,
  txUtxos: /^txs\/([0-9a-f]{64})\/utxos$/,
  txRedeemers: /^txs\/([0-9a-f]{64})\/redeemers$/,
  datumCbor: /^scripts\/datum\/([0-9a-f]{64})\/cbor$/,
  latestBlock: /^blocks\/latest$/,
  genesis: /^genesis$/,
};

/** Redeemer purposes in the ledger's order, to sort redeemers like a transaction does. */
const PURPOSES = ["spend", "mint", "cert", "reward", "vote", "propose"];

/**
 * A ChainReader backed by Koios API v1: `get` answers the Blockfrost paths
 * this library reads (see the table at the top of this file) and throws for
 * any other, naming it; `fetchAddressUTxOs` returns Mesh UTxOs and, unlike
 * Mesh's KoiosProvider, throws when Koios fails instead of answering [].
 */
export function koiosChainReader(options: KoiosOptions = {}): ChainReader {
  const baseUrl = (options.baseUrl?.trim() || KOIOS_PREPROD_URL).replace(/\/+$/, "");
  const apiKey = options.apiKey?.trim() || undefined;
  const retries = options.retries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 1000;
  const doFetch: typeof fetch =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  // One request at a time: each waits for the previous one (and its retries).
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  const request = (endpoint: string, body?: unknown, query = ""): Promise<unknown> =>
    serial(async () => {
      const headers: Record<string, string> = { accept: "application/json" };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (apiKey !== undefined) headers.authorization = `Bearer ${apiKey}`;
      for (let attempt = 0; ; attempt++) {
        const response = await doFetch(`${baseUrl}/${endpoint}${query}`, {
          method: body === undefined ? "GET" : "POST",
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (response.ok) return response.json();
        if ((response.status === 429 || response.status === 503) && attempt < retries) {
          const after = Number(response.headers.get("retry-after"));
          const delay =
            Number.isFinite(after) && after > 0 ? after * 1000 : retryDelayMs * 2 ** attempt;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        const text = await response.text().catch(() => "");
        throw new Error(
          `Koios ${endpoint} answered HTTP ${response.status}: ${text.slice(0, 200)}`,
        );
      }
    });

  /** Every row of a list endpoint, a page at a time. */
  const requestAll = async <T>(endpoint: string, body?: unknown, filter = ""): Promise<T[]> => {
    const rows: T[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const query = `?${filter}${filter ? "&" : ""}offset=${offset}&limit=${PAGE_SIZE}`;
      const page = await request(endpoint, body, query);
      if (!Array.isArray(page)) {
        throw new Error(`Koios ${endpoint} did not answer a list`);
      }
      rows.push(...(page as T[]));
      if (page.length < PAGE_SIZE) return rows;
    }
  };

  // Transactions never change once on chain: `txs/{hash}/utxos` and
  // `txs/{hash}/redeemers` share one `tx_info` request.
  const txCache = new Map<string, Promise<KoiosTx | undefined>>();
  // Redeemer data seen in `tx_info`, by hash, for `scripts/datum/{hash}/cbor`.
  const redeemerData = new Map<string, unknown>();

  const txInfo = (hash: string): Promise<KoiosTx | undefined> => {
    const cached = txCache.get(hash);
    if (cached !== undefined) return cached;
    const pending = (async () => {
      const rows = (await request("tx_info", {
        _tx_hashes: [hash],
        _inputs: true,
        _assets: true,
        _scripts: true,
        _bytecode: true,
      })) as KoiosTx[];
      const tx = Array.isArray(rows) ? rows.find((row) => row.tx_hash === hash) : undefined;
      for (const contract of tx?.plutus_contracts ?? []) {
        const datum = contract.input?.redeemer?.datum;
        if (datum?.hash !== undefined) redeemerData.set(datum.hash, datum.value);
      }
      return tx;
    })();
    txCache.set(hash, pending);
    if (txCache.size > TX_CACHE_SIZE) txCache.delete(txCache.keys().next().value!);
    // Forget failures and transactions Koios does not know yet.
    pending.then(
      (tx) => {
        if (tx === undefined) txCache.delete(hash);
      },
      () => txCache.delete(hash),
    );
    return pending;
  };

  const requireTx = async (hash: string): Promise<KoiosTx> => {
    const tx = await txInfo(hash);
    if (tx === undefined) throw notFoundError();
    return tx;
  };

  const get = async (rawPath: string): Promise<unknown> => {
    const path = rawPath.replace(/^\/+/, "");
    let match: RegExpMatchArray | null;

    if ((match = path.match(ROUTES.policyAssets))) {
      const policyId = match[1]!;
      const assets = await requestAll<{ asset_name: string | null; total_supply: string }>(
        "policy_asset_list",
        undefined,
        `_asset_policy=${policyId}`,
      );
      if (assets.length === 0) throw notFoundError();
      return assets.map((a) => ({
        asset: policyId + (a.asset_name ?? ""),
        quantity: String(a.total_supply),
      }));
    }

    if ((match = path.match(ROUTES.assetHistory))) {
      const [, policyId, assetName] = match;
      const rows = (await request(
        "asset_history",
        undefined,
        `?_asset_policy=${policyId}&_asset_name=${assetName}`,
      )) as { minting_txs: { tx_hash: string; quantity: string; block_time: number }[] | null }[];
      const txs = (Array.isArray(rows) ? rows : []).flatMap((row) => row.minting_txs ?? []);
      if (txs.length === 0) throw notFoundError();
      // Blockfrost lists the oldest first; Koios the newest first.
      return txs
        .reverse()
        .sort((a, b) => a.block_time - b.block_time)
        .map((t) => {
          const quantity = BigInt(t.quantity);
          return {
            tx_hash: t.tx_hash,
            action: quantity < 0n ? "burned" : "minted",
            amount: (quantity < 0n ? -quantity : quantity).toString(),
          };
        });
    }

    if ((match = path.match(ROUTES.txUtxos))) {
      const tx = await requireTx(match[1]!);
      return { hash: tx.tx_hash, ...txUtxos(tx) };
    }

    if ((match = path.match(ROUTES.txRedeemers))) {
      return txRedeemers(await requireTx(match[1]!));
    }

    if ((match = path.match(ROUTES.datumCbor))) {
      const hash = match[1]!;
      const rows = (await request("datum_info", { _datum_hashes: [hash] })) as {
        datum_hash: string;
        bytes: string | null;
        value: unknown;
      }[];
      const row = Array.isArray(rows) ? rows.find((r) => r.datum_hash === hash) : undefined;
      // Redeemer data is not a datum: Koios's datum_info only knows it when the
      // same data was also a datum somewhere. Else use the redeemer data seen
      // in tx_info (`txs/{hash}/redeemers` reads it first).
      const cbor =
        row?.bytes ??
        dataCbor(row?.value, hash) ??
        (redeemerData.has(hash) ? dataCbor(redeemerData.get(hash), hash) : undefined);
      if (cbor === undefined) throw notFoundError();
      return { cbor };
    }

    if (ROUTES.latestBlock.test(path)) {
      const [tip] = (await request("tip")) as {
        hash: string;
        epoch_no: number;
        abs_slot: number;
        epoch_slot: number;
        block_height?: number;
        block_no?: number;
        block_time: number;
      }[];
      if (tip === undefined) throw new Error("Koios tip answered no block");
      return {
        time: tip.block_time,
        height: tip.block_height ?? tip.block_no ?? null,
        hash: tip.hash,
        slot: tip.abs_slot,
        epoch: tip.epoch_no,
        epoch_slot: tip.epoch_slot,
      };
    }

    if (ROUTES.genesis.test(path)) {
      const [g] = (await request("genesis")) as Record<string, string | number>[];
      if (g === undefined) throw new Error("Koios genesis answered nothing");
      return {
        active_slots_coefficient: Number(g.activeslotcoeff),
        update_quorum: Number(g.updatequorum),
        max_lovelace_supply: String(g.maxlovelacesupply),
        network_magic: Number(g.networkmagic),
        epoch_length: Number(g.epochlength),
        system_start: Number(g.systemstart),
        slots_per_kes_period: Number(g.slotsperkesperiod),
        slot_length: Number(g.slotlength),
        max_kes_evolutions: Number(g.maxkesrevolutions),
        security_param: Number(g.securityparam),
      };
    }

    throw new Error(
      `koiosChainReader: no Koios mapping for the Blockfrost path "${rawPath}"`,
    );
  };

  const fetchAddressUTxOs = async (address: string, asset?: string): Promise<UTxO[]> => {
    const unit = asset === undefined || asset === "" || asset === "lovelace" ? undefined : asset;
    // PostgREST containment filter, so Koios sends only the UTxOs holding `unit`.
    const filter =
      unit === undefined
        ? ""
        : `asset_list=cs.${encodeURIComponent(
            JSON.stringify([{ policy_id: unit.slice(0, 56), asset_name: unit.slice(56) }]),
          )}`;
    const rows = await requestAll<KoiosUtxo>(
      "address_utxos",
      { _addresses: [address], _extended: true },
      filter,
    );
    return rows
      .filter((u) => u.is_spent !== true)
      .map(toMeshUtxo)
      .filter((u) => unit === undefined || u.output.amount.some((a) => a.unit === unit));
  };

  return { get, fetchAddressUTxOs };
}

/**
 * Koios serves `collateral_output.asset_list` as text: "[]" when empty, else
 * the ledger's Haskell `show` of the multi-asset, e.g.
 * `[(PolicyID {policyID = ScriptHash "<hex>"},[("<name hex>",9900)])]`.
 * Anything else is refused rather than guessed.
 */
export function parseAssetListText(text: string): KoiosAsset[] {
  const trimmed = text.trim();
  if (trimmed.startsWith("[{") || trimmed === "[]") return JSON.parse(trimmed) as KoiosAsset[];
  const policy = /\(PolicyID \{policyID = ScriptHash "([0-9a-f]{56})"\},\[((?:\("[0-9a-f]*",\d+\),?)*)\]\)/g;
  const assets: KoiosAsset[] = [];
  let rest = trimmed.slice(1, -1);
  for (const match of trimmed.matchAll(policy)) {
    for (const [, name, quantity] of match[2]!.matchAll(/\("([0-9a-f]*)",(\d+)\)/g)) {
      assets.push({ policy_id: match[1]!, asset_name: name!, quantity: quantity! });
    }
    rest = rest.replace(match[0], "");
  }
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]") || rest.replace(/,/g, "").trim() !== "") {
    throw new Error(`Koios served an asset list this reader cannot parse: ${text.slice(0, 120)}`);
  }
  return assets;
}

/** A Koios asset list (a list, text of one, or null) as Blockfrost amounts, lovelace first. */
function amountOf(lovelace: string, assets: KoiosAsset[] | string | null): BlockfrostAmount[] {
  const list: KoiosAsset[] =
    typeof assets === "string" ? parseAssetListText(assets) : (assets ?? []);
  return [
    { unit: "lovelace", quantity: String(lovelace) },
    ...list.map((a) => ({
      unit: a.policy_id + (a.asset_name ?? ""),
      quantity: String(a.quantity),
    })),
  ];
}

/**
 * Plutus data in Koios's JSON (the detailed schema) as CBOR, only when it
 * hashes to `hash`: JSON numbers past 2^53 lose precision, and a different
 * encoding would not be the bytes on chain.
 */
function dataCbor(value: unknown, hash: string): string | undefined {
  if (value === undefined || value === null || typeof value !== "object") return undefined;
  try {
    const cbor = core.fromJsonToPlutusData(value as object).toCbor().toString();
    return resolveDataHash(cbor, "CBOR") === hash ? cbor : undefined;
  } catch {
    return undefined;
  }
}

/** An inline datum's CBOR: Koios's bytes, else its JSON re-encoded when that hashes to `hash`. */
function inlineDatumCbor(datum: KoiosInlineDatum, hash: string | null): string | null {
  if (datum === null) return null;
  if (datum.bytes) return datum.bytes;
  const cbor = hash === null ? undefined : dataCbor(datum.value, hash);
  if (cbor === undefined) {
    throw new Error("Koios served an inline datum without its bytes");
  }
  return cbor;
}

function toInput(io: KoiosTxIo, kind: { collateral: boolean; reference: boolean }): BlockfrostTxInput {
  return {
    address: io.payment_addr.bech32,
    amount: amountOf(io.value, io.asset_list),
    tx_hash: io.tx_hash,
    output_index: io.tx_index,
    data_hash: io.datum_hash,
    inline_datum: inlineDatumCbor(io.inline_datum, io.datum_hash),
    reference_script_hash: io.reference_script?.hash ?? null,
    ...kind,
  };
}

function toOutput(io: KoiosTxIo, collateral: boolean): BlockfrostTxOutput {
  return {
    address: io.payment_addr.bech32,
    amount: amountOf(io.value, io.asset_list),
    output_index: io.tx_index,
    data_hash: io.datum_hash,
    inline_datum: inlineDatumCbor(io.inline_datum, io.datum_hash),
    collateral,
    reference_script_hash: io.reference_script?.hash ?? null,
  };
}

/**
 * Blockfrost's `txs/{hash}/utxos`: spent inputs, then collateral inputs
 * (`collateral: true`), then reference inputs (`reference: true`); outputs in
 * index order, then the collateral return (`collateral: true`).
 */
function txUtxos(tx: KoiosTx): { inputs: BlockfrostTxInput[]; outputs: BlockfrostTxOutput[] } {
  const plain = { collateral: false, reference: false };
  return {
    inputs: [
      ...(tx.inputs ?? []).map((io) => toInput(io, plain)),
      ...(tx.collateral_inputs ?? []).map((io) => toInput(io, { ...plain, collateral: true })),
      ...(tx.reference_inputs ?? []).map((io) => toInput(io, { ...plain, reference: true })),
    ],
    outputs: [
      ...[...(tx.outputs ?? [])]
        .sort((a, b) => a.tx_index - b.tx_index)
        .map((io) => toOutput(io, false)),
      ...(tx.collateral_output ? [toOutput(tx.collateral_output, true)] : []),
    ],
  };
}

const compareHex = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Blockfrost's `txs/{hash}/redeemers`. `tx_index` is the redeemer's index:
 * for a spend, the input's position among the sorted inputs; for a mint, the
 * policy's position among the sorted minted policies; for other purposes
 * (Koios does not say what they point at) its position among that purpose's
 * redeemers in Koios's order.
 */
function txRedeemers(tx: KoiosTx): BlockfrostRedeemer[] {
  const inputs = [...(tx.inputs ?? [])]
    .sort((a, b) => compareHex(a.tx_hash, b.tx_hash) || a.tx_index - b.tx_index)
    .map((i) => `${i.tx_hash}#${i.tx_index}`);
  const policies = [...new Set((tx.assets_minted ?? []).map((a) => a.policy_id))].sort(compareHex);
  const seen = new Map<string, number>();
  return (tx.plutus_contracts ?? [])
    .flatMap((contract) => {
      const redeemer = contract.input?.redeemer;
      if (!redeemer) return [];
      const ordinal = seen.get(redeemer.purpose) ?? 0;
      seen.set(redeemer.purpose, ordinal + 1);
      let index = ordinal;
      if (redeemer.purpose === "spend" && contract.spends_input) {
        index = inputs.indexOf(`${contract.spends_input.tx_hash}#${contract.spends_input.tx_index}`);
      } else if (redeemer.purpose === "mint") {
        index = policies.indexOf(contract.script_hash);
      }
      return [
        {
          tx_index: index,
          purpose: redeemer.purpose,
          script_hash: contract.script_hash,
          redeemer_data_hash: redeemer.datum.hash,
          datum_hash: redeemer.datum.hash,
          unit_mem: String(redeemer.unit.mem),
          unit_steps: String(redeemer.unit.steps),
          fee: String(redeemer.fee),
        },
      ];
    })
    .sort(
      (a, b) =>
        PURPOSES.indexOf(a.purpose) - PURPOSES.indexOf(b.purpose) || a.tx_index - b.tx_index,
    );
}

/** A Koios reference script as Mesh's `scriptRef` CBOR, as Mesh's KoiosProvider builds it. */
function scriptRefOf(script: KoiosScript): string | undefined {
  if (!script?.bytes) return undefined;
  if (script.type.startsWith("plutus")) {
    const code = core.normalizePlutusScript(script.bytes, "DoubleCBOR");
    const version = script.type.replace("plutus", "") as "V1" | "V2" | "V3";
    return core.toScriptRef({ code, version }).toCbor().toString();
  }
  return core
    .toScriptRef(core.fromNativeScript(core.deserializeNativeScript(script.bytes)))
    .toCbor()
    .toString();
}

function toMeshUtxo(u: KoiosUtxo): UTxO {
  return {
    input: { txHash: u.tx_hash, outputIndex: u.tx_index },
    output: {
      address: u.address,
      amount: amountOf(u.value, u.asset_list) as Asset[],
      dataHash: u.datum_hash ?? undefined,
      plutusData: inlineDatumCbor(u.inline_datum, u.datum_hash) ?? undefined,
      scriptRef: scriptRefOf(u.reference_script),
      scriptHash: u.reference_script?.hash ?? undefined,
    },
  };
}

/**
 * Mesh's KoiosProvider (fetcher, submitter, evaluator) for building and
 * submitting transactions, whose `get` and `fetchAddressUTxOs` are those of
 * `koiosChainReader` with the same options: `get` answers the Blockfrost
 * paths this library reads (`chainTime` reads `blocks/latest`), and a failed
 * UTxO read throws instead of answering []. Other reads (protocol
 * parameters, evaluation, submission) are Mesh's own Koios requests.
 *
 * Mesh sends `Authorization: Bearer <key>` on every request to a custom URL,
 * and Koios refuses an empty or made-up bearer token, so without a key the
 * base URL must be a public one (`https://<network>.koios.rest/api/v<n>`).
 */
export function koiosProvider(options: KoiosOptions = {}): KoiosProvider {
  const baseUrl = (options.baseUrl?.trim() || KOIOS_PREPROD_URL).replace(/\/+$/, "");
  const apiKey = options.apiKey?.trim() || undefined;
  const publicUrl = baseUrl.match(/^https:\/\/(api|preview|preprod|guild)\.koios\.rest\/api\/v(\d+)$/);
  let provider: KoiosProvider;
  if (publicUrl) {
    const [, network, version] = publicUrl;
    // Mesh adds the bearer header only when the token is a string.
    provider = new KoiosProvider(
      network as "api" | "preview" | "preprod" | "guild",
      apiKey as string,
      Number(version),
    );
  } else if (apiKey !== undefined) {
    // Mesh 2.0.1 types this form as `(baseUrl)`, but sends its second
    // argument as the bearer token.
    const WithKey = KoiosProvider as unknown as new (url: string, key: string) => KoiosProvider;
    provider = new WithKey(baseUrl, apiKey);
  } else {
    throw new Error(
      `A Koios URL other than https://<network>.koios.rest/api/v<n> needs an API key (got ${baseUrl})`,
    );
  }
  const reader = koiosChainReader({ ...options, baseUrl, apiKey });
  provider.get = reader.get;
  provider.fetchAddressUTxOs = reader.fetchAddressUTxOs;
  return provider;
}

// Which requests the chain proxy forwards: exactly those the web app makes
// through Mesh's BlockfrostProvider (@meshsdk/provider 1.9.2). Everything else
// is refused, so the site's key cannot be used to reach the rest of the API.

/** Requests under this path go to the proxy; what follows it is the API path. */
export const PROXY_PREFIX = "/chain/";

/** The protocol's largest transaction, in bytes (maxTxSize on preprod). */
export const MAX_TX_BYTES = 16_384;

/**
 * Evaluation sends JSON: the transaction as hex (twice its size) and the
 * UTxOs it spends, as addresses and values. 64 KiB leaves room for about a
 * hundred of those beside the largest transaction.
 */
export const MAX_EVALUATE_BYTES = 65_536;

type Rule = {
  /** A name for logs, which never record a request's own path. */
  name: string;
  method: "GET" | "POST";
  path: RegExp;
  /** The only query string allowed, if any: Mesh pages through UTxOs with ?page=N. */
  query?: RegExp;
  /** POST only: the body's media type and its largest size in bytes. */
  body?: { type: string; maxBytes: number };
};

/** A preprod address: bech32 under the addr_test prefix (the charset has no 1, b, i or o). */
const ADDRESS = "addr_test1[02-9ac-hj-np-z]{50,200}";
/** A policy id followed by an asset name of up to 32 bytes. */
const ASSET = "[0-9a-f]{56,120}";
const TX_HASH = "[0-9a-f]{64}";
const SCRIPT_HASH = "[0-9a-f]{56}";
const PAGE = /^\?page=[1-9][0-9]{0,3}$/;

const RULES: Rule[] = [
  // fetchAddressUTxOs(address, asset?), page by page.
  { name: "address-utxos", method: "GET", path: new RegExp(`^addresses/${ADDRESS}/utxos(/${ASSET})?$`), query: PAGE },
  // fetchTxInfo and fetchUTxOs.
  { name: "tx", method: "GET", path: new RegExp(`^txs/${TX_HASH}(/utxos)?$`) },
  // fetchLatestBlock: the chain tip.
  { name: "latest-block", method: "GET", path: /^blocks\/latest$/ },
  // fetchProtocolParameters and fetchCostModels.
  { name: "parameters", method: "GET", path: /^epochs\/(latest|[0-9]{1,6})\/parameters$/ },
  // A UTxO's reference script: its type, then its CBOR (Plutus) or JSON (native).
  { name: "script", method: "GET", path: new RegExp(`^scripts/${SCRIPT_HASH}(/cbor|/json)?$`) },
  // submitTx: the signed transaction as raw bytes.
  { name: "submit", method: "POST", path: /^tx\/submit$/, body: { type: "application/cbor", maxBytes: MAX_TX_BYTES } },
  // evaluateTx: script budgets for a transaction before it is signed.
  {
    name: "evaluate",
    method: "POST",
    path: /^utils\/txs\/evaluate\/utxos$/,
    body: { type: "application/json", maxBytes: MAX_EVALUATE_BYTES },
  },
];

export type Route =
  | {
      forward: true;
      name: string;
      /** The API path and query to forward, without a leading slash. */
      path: string;
      body?: { type: string; maxBytes: number };
    }
  | { forward: false; status: 404 }
  | { forward: false; status: 405; allow: string };

/**
 * What to do with a request, from its method, path and query string alone.
 * A path the app never asks for is 404; a known path with another method is
 * 405. `pathname` and `search` are as `URL` gives them: already normalised,
 * with `search` empty or starting with "?".
 */
export function route(method: string, pathname: string, search: string): Route {
  if (!pathname.startsWith(PROXY_PREFIX)) return { forward: false, status: 404 };
  const path = pathname.slice(PROXY_PREFIX.length);
  const known = RULES.filter((rule) => rule.path.test(path));
  if (known.length === 0) return { forward: false, status: 404 };
  const rule = known.find((r) => r.method === method);
  if (!rule) return { forward: false, status: 405, allow: [...new Set(known.map((r) => r.method))].join(", ") };
  if (search !== "" && !rule.query?.test(search)) return { forward: false, status: 404 };
  return { forward: true, name: rule.name, path: path + search, body: rule.body };
}

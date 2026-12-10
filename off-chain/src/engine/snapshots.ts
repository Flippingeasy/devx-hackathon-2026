import type { Credential } from "@contracts-library/meshjs";

import { paymentCredentialOf } from "./data.js";
import { credentialKey, type SnapshotFile } from "./rewards.js";

// Balance snapshots read from the chain (spec/campaign-engine.md, "Off-chain
// loop", step 1). The operator runs `snapshot` on a schedule; each run reads
// every holder of the asset and appends one snapshot, the chain's time and each
// address's balance, to a snapshots file, which `allocate` turns into rewards.
//
// The period rule: a file's epoch runs from its first snapshot to its latest.
// Each snapshot's balances count from its time until the next snapshot, so the
// latest one closes the period and nothing is assumed about time not observed.
// Take a snapshot when the epoch starts, on a schedule while it runs, and one
// when it ends; then start a new file for the next epoch.
//
// The provider is passed in: every Mesh provider has `get(url)` against its
// own API. Otherwise pure, and safe in a browser.

/** What holder lists are read through: a Mesh provider's `get`. */
export type JsonGetter = { get(url: string): Promise<unknown> };

/**
 * The two shapes of holder list: Blockfrost's `assets/{unit}/addresses` (also
 * Demeter's, and any Blockfrost-compatible indexer's) and Koios's
 * `asset_addresses`.
 */
export type HolderSource = "blockfrost" | "koios";

/** One address holding the asset. */
export type AssetHolder = { address: string; quantity: bigint };

/** A native asset: policy id and asset name, in hex. */
export type NativeAsset = { policyId: string; assetName: string };

/** Rows per page: Blockfrost's largest `count`, Koios's largest `limit`. */
export const PAGE_SIZE: Record<HolderSource, number> = { blockfrost: 100, koios: 1000 };

/** Pages read at most for one list. */
export const MAX_PAGES = 10_000;

/** HTTP statuses that mean an API does not serve a list, rather than that it failed. */
const NOT_SERVED = new Set([404, 405, 501]);

/** The asset as `snapshot --asset` takes it: POLICY.NAME, the name in hex. */
export function assetText(asset: NativeAsset): string {
  return `${asset.policyId}.${asset.assetName}`;
}

function describe(source: HolderSource): string {
  return source === "blockfrost" ? "assets/{unit}/addresses" : "asset_addresses";
}

/** The URL of page `page` (from 0) of the asset's holders. */
export function holderPageUrl(source: HolderSource, asset: NativeAsset, page: number): string {
  const size = PAGE_SIZE[source];
  return source === "blockfrost"
    ? `assets/${asset.policyId}${asset.assetName}/addresses?count=${size}&page=${page + 1}`
    : `asset_addresses?_asset_policy=${asset.policyId}&_asset_name=${asset.assetName}` +
        `&order=payment_address.asc&limit=${size}&offset=${page * size}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * The HTTP status of an error a Mesh provider threw, when it carries one. The
 * providers throw the response as a JSON string: `{ data, headers, status }`.
 */
export function httpStatus(error: unknown): number | undefined {
  let value: unknown = error;
  if (typeof error === "string") {
    try {
      value = JSON.parse(error);
    } catch {
      return undefined;
    }
  }
  if (!isObject(value)) return undefined;
  const response = isObject(value.response) ? value.response : undefined;
  const status = value.status ?? value.status_code ?? response?.status;
  return typeof status === "number" ? status : undefined;
}

/** A readable message for whatever a provider threw. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  const status = httpStatus(error);
  const text = typeof error === "string" ? error : JSON.stringify(error);
  return status === undefined ? text.slice(0, 300) : `HTTP ${status}: ${text.slice(0, 300)}`;
}

/** Read one page of holder rows, checking every field. */
export function parseHolderRows(source: HolderSource, body: unknown, where: string): AssetHolder[] {
  if (!Array.isArray(body)) throw new Error(`${where}: expected a list of holders`);
  return body.map((row: unknown, i) => {
    const address = isObject(row) ? (source === "blockfrost" ? row.address : row.payment_address) : undefined;
    const quantity = isObject(row) ? row.quantity : undefined;
    if (typeof address !== "string" || address === "") {
      throw new Error(`${where}, row ${i}: no address`);
    }
    const amount =
      typeof quantity === "string" && /^\d+$/.test(quantity)
        ? BigInt(quantity)
        : typeof quantity === "number" && Number.isSafeInteger(quantity) && quantity >= 0
          ? BigInt(quantity)
          : undefined;
    if (amount === undefined) throw new Error(`${where}, row ${i}: no whole quantity`);
    return { address, quantity: amount };
  });
}

/**
 * One row per address, quantities added up (an indexer may list an address
 * once per output), empty holdings dropped, ordered by address.
 */
export function mergeHolders(rows: AssetHolder[]): AssetHolder[] {
  const totals = new Map<string, bigint>();
  for (const { address, quantity } of rows) totals.set(address, (totals.get(address) ?? 0n) + quantity);
  return [...totals]
    .filter(([, quantity]) => quantity > 0n)
    .map(([address, quantity]) => ({ address, quantity }))
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
}

/**
 * Every holder of `asset`, read page by page from one source until a page
 * comes back short. Any error is thrown, never read as "no holders": a
 * snapshot that silently came back empty would zero everyone's balance.
 */
export async function fetchHolders(
  provider: JsonGetter,
  asset: NativeAsset,
  source: HolderSource,
): Promise<AssetHolder[]> {
  const rows: AssetHolder[] = [];
  let previousFirst: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = parseHolderRows(
      source,
      await provider.get(holderPageUrl(source, asset, page)),
      `${describe(source)}, page ${page + 1}`,
    );
    if (page > 0 && batch.length > 0 && batch[0]!.address === previousFirst) {
      throw new Error(`${describe(source)} returned the same page twice: the provider does not page it`);
    }
    previousFirst = batch[0]?.address;
    rows.push(...batch);
    if (batch.length < PAGE_SIZE[source]) return mergeHolders(rows);
  }
  throw new Error(`${describe(source)}: more than ${MAX_PAGES} pages of holders`);
}

/**
 * Every holder of `asset` from the first of `sources` that serves holder
 * lists. A source that answers 404, 405 or 501 is taken not to serve them, and
 * the next is tried; any other failure is thrown.
 */
export async function fetchHoldersFrom(
  provider: JsonGetter,
  asset: NativeAsset,
  sources: HolderSource[],
): Promise<{ holders: AssetHolder[]; source: HolderSource }> {
  const refused: string[] = [];
  for (const source of sources) {
    try {
      return { holders: await fetchHolders(provider, asset, source), source };
    } catch (error) {
      const status = httpStatus(error);
      if (status === undefined || !NOT_SERVED.has(status)) {
        throw new Error(`Reading the holders (${describe(source)}) failed: ${messageOf(error)}`);
      }
      refused.push(`${describe(source)} answered HTTP ${status}`);
    }
  }
  throw new Error(
    sources.length === 1
      ? `The provider does not know ${assetText(asset)} (${refused[0]}): check the policy id and the hex name`
      : `No holder list for ${assetText(asset)}: ${refused.join(", ")}. The indexer serves neither ` +
          "Blockfrost's nor Koios's holder list, or the asset was never minted there",
  );
}

/**
 * Split holders into those that can be rewarded and those that cannot: a
 * Byron address has no payment credential a script can see, so it can never
 * be a beneficiary.
 */
export function splitRewardable(holders: AssetHolder[]): { rewardable: AssetHolder[]; skipped: AssetHolder[] } {
  const rewardable: AssetHolder[] = [];
  const skipped: AssetHolder[] = [];
  for (const holder of holders) {
    try {
      paymentCredentialOf(holder.address);
      rewardable.push(holder);
    } catch {
      skipped.push(holder);
    }
  }
  return { rewardable, skipped };
}

/** One run of `snapshot`: what it read, and when. */
export type SnapshotEntry = {
  /** POSIX ms: the chain's time when the holders were read. */
  time: number;
  /** The asset, as `assetText` writes it. */
  asset: string;
  network: string;
  holders: AssetHolder[];
  /** Credentials to add to the file's exclusions. */
  exclude?: Credential[];
};

/**
 * `file` (or a new file, when null) with one more snapshot. The asset and the
 * network must be the file's, and the time later than its latest snapshot.
 * The period becomes the first snapshot to this one, and the exclusions the
 * union of the file's and the entry's.
 */
export function appendSnapshot(file: SnapshotFile | null, entry: SnapshotEntry): SnapshotFile {
  if (file?.asset !== undefined && file.asset !== entry.asset) {
    throw new Error(`The file holds snapshots of ${file.asset}, not ${entry.asset}: use another --out`);
  }
  if (file?.network !== undefined && file.network !== entry.network) {
    throw new Error(`The file holds snapshots taken on ${file.network}, not ${entry.network}: use another --out`);
  }
  const earlier = file?.snapshots ?? [];
  const latest = earlier[earlier.length - 1];
  if (latest !== undefined && entry.time <= latest.time) {
    throw new Error(
      `The chain's time ${new Date(entry.time).toISOString()} is not after the file's latest snapshot ` +
        `(${new Date(latest.time).toISOString()}): wait for the next block`,
    );
  }
  const snapshots = [
    ...earlier,
    { time: entry.time, balances: entry.holders.map((h) => ({ address: h.address, balance: h.quantity })) },
  ];
  const exclude = new Map<string, Credential>();
  for (const c of [...(file?.exclude ?? []), ...(entry.exclude ?? [])]) {
    exclude.set(credentialKey(c), { kind: c.kind, hash: c.hash.toLowerCase() });
  }
  return {
    asset: entry.asset,
    network: entry.network,
    start: snapshots[0]!.time,
    end: entry.time,
    ...(file?.budget !== undefined && { budget: file.budget }),
    exclude: [...exclude.values()],
    snapshots,
  };
}

/** The snapshots file as JSON, balances as decimal strings. */
export function snapshotFileToJson(file: SnapshotFile): string {
  const ordered = {
    ...(file.asset !== undefined && { asset: file.asset }),
    ...(file.network !== undefined && { network: file.network }),
    start: file.start,
    end: file.end,
    ...(file.budget !== undefined && { budget: file.budget }),
    exclude: file.exclude,
    snapshots: file.snapshots,
  };
  return JSON.stringify(ordered, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value), 2);
}

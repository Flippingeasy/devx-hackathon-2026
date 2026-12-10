import { describe, expect, it } from "vitest";

import { addressToBech32 } from "./data.js";
import { allocate, snapshotsFromJson } from "./rewards.js";
import {
  appendSnapshot,
  type AssetHolder,
  fetchHolders,
  fetchHoldersFrom,
  holderPageUrl,
  httpStatus,
  type JsonGetter,
  mergeHolders,
  PAGE_SIZE,
  parseHolderRows,
  snapshotFileToJson,
  splitRewardable,
} from "./snapshots.js";

// Offline: the provider is a stub that serves holder lists the way Blockfrost
// and Koios page them, and fails the way Mesh's providers fail (they throw the
// HTTP response as a JSON string).

const ASSET = { policyId: "ab".repeat(28), assetName: "44454d4f2d4c50" }; // "DEMO-LP"
const ASSET_TEXT = `${ASSET.policyId}.${ASSET.assetName}`;
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

/** A distinct enterprise address per number. */
const address = (n: number) =>
  addressToBech32({ payment: { kind: "key", hash: n.toString(16).padStart(56, "0") }, stake: null }, 0);
const holders = (n: number): AssetHolder[] =>
  Array.from({ length: n }, (_, i) => ({ address: address(i + 1), quantity: BigInt(i + 1) }));

/** What Mesh's providers throw for an HTTP error. */
const httpError = (status: number) => JSON.stringify({ data: { error: "x" }, headers: {}, status });

/**
 * A provider serving `rows` as Blockfrost (`count`, `page`) or Koios
 * (`limit`, `offset`) would, recording every URL it was asked for.
 */
function stub(rows: AssetHolder[], serves: Partial<Record<"blockfrost" | "koios", number>> = { blockfrost: 200, koios: 200 }) {
  const asked: string[] = [];
  const provider: JsonGetter = {
    async get(url: string) {
      asked.push(url);
      const query = new URLSearchParams(url.split("?")[1]);
      if (url.startsWith("assets/")) {
        if (serves.blockfrost !== 200) throw httpError(serves.blockfrost ?? 404);
        const count = Number(query.get("count"));
        const page = Number(query.get("page"));
        return rows
          .slice((page - 1) * count, page * count)
          .map((r) => ({ address: r.address, quantity: r.quantity.toString() }));
      }
      if (url.startsWith("asset_addresses")) {
        if (serves.koios !== 200) throw httpError(serves.koios ?? 404);
        const limit = Number(query.get("limit"));
        const offset = Number(query.get("offset"));
        return rows
          .slice(offset, offset + limit)
          .map((r) => ({ payment_address: r.address, stake_address: null, quantity: r.quantity.toString() }));
      }
      throw httpError(404);
    },
  };
  return { provider, asked };
}

describe("reading holders", () => {
  it("asks each API for its own page shape", () => {
    expect(holderPageUrl("blockfrost", ASSET, 0)).toBe(
      `assets/${ASSET.policyId}${ASSET.assetName}/addresses?count=100&page=1`,
    );
    expect(holderPageUrl("koios", ASSET, 2)).toBe(
      `asset_addresses?_asset_policy=${ASSET.policyId}&_asset_name=${ASSET.assetName}` +
        "&order=payment_address.asc&limit=1000&offset=2000",
    );
  });

  it("reads both row shapes and refuses malformed rows", () => {
    expect(parseHolderRows("blockfrost", [{ address: "addr_x", quantity: "5" }], "p")).toEqual([
      { address: "addr_x", quantity: 5n },
    ]);
    expect(
      parseHolderRows("koios", [{ payment_address: "addr_y", stake_address: "stake_y", quantity: "18446744073709551615" }], "p"),
    ).toEqual([{ address: "addr_y", quantity: 2n ** 64n - 1n }]);
    expect(() => parseHolderRows("blockfrost", { rows: [] }, "p")).toThrow(/list of holders/);
    expect(() => parseHolderRows("koios", [{ address: "addr_x", quantity: "1" }], "p")).toThrow(/no address/);
    expect(() => parseHolderRows("blockfrost", [{ address: "addr_x", quantity: "-1" }], "p")).toThrow(/quantity/);
  });

  it.each(["blockfrost", "koios"] as const)("pages through every %s holder", async (source) => {
    const all = holders(PAGE_SIZE[source] * 2 + 7);
    const { provider, asked } = stub(all);
    const read = await fetchHolders(provider, ASSET, source);
    expect(read).toEqual(mergeHolders(all));
    expect(asked).toHaveLength(3);
  });

  it("stops after an empty page when the holders fill whole pages", async () => {
    const { provider, asked } = stub(holders(PAGE_SIZE.blockfrost));
    expect(await fetchHolders(provider, ASSET, "blockfrost")).toHaveLength(PAGE_SIZE.blockfrost);
    expect(asked).toHaveLength(2);
  });

  it("merges an address listed twice and drops empty holdings", () => {
    expect(
      mergeHolders([
        { address: address(2), quantity: 5n },
        { address: address(1), quantity: 1n },
        { address: address(2), quantity: 7n },
        { address: address(3), quantity: 0n },
      ]),
    ).toEqual(
      [
        { address: address(1), quantity: 1n },
        { address: address(2), quantity: 12n },
      ].sort((a, b) => (a.address < b.address ? -1 : 1)),
    );
  });

  it("refuses a provider that ignores paging", async () => {
    const page = holders(PAGE_SIZE.blockfrost).map((r) => ({ address: r.address, quantity: "1" }));
    const provider: JsonGetter = { get: async () => page };
    await expect(fetchHolders(provider, ASSET, "blockfrost")).rejects.toThrow(/same page twice/);
  });

  it("uses the first source a devnet indexer serves", async () => {
    const all = holders(3);
    const koiosOnly = stub(all, { blockfrost: 404, koios: 200 });
    expect(await fetchHoldersFrom(koiosOnly.provider, ASSET, ["blockfrost", "koios"])).toEqual({
      holders: mergeHolders(all),
      source: "koios",
    });
    const neither = stub(all, { blockfrost: 404, koios: 404 });
    await expect(fetchHoldersFrom(neither.provider, ASSET, ["blockfrost", "koios"])).rejects.toThrow(
      /neither Blockfrost's nor Koios's holder list/,
    );
  });

  it("never reads a failure as no holders", async () => {
    // An asset Blockfrost does not know.
    await expect(fetchHoldersFrom(stub([], { blockfrost: 404 }).provider, ASSET, ["blockfrost"])).rejects.toThrow(
      /does not know/,
    );
    // A server error, on any page.
    await expect(fetchHoldersFrom(stub([], { koios: 500 }).provider, ASSET, ["koios"])).rejects.toThrow(/HTTP 500/);
    let calls = 0;
    const flaky: JsonGetter = {
      async get() {
        calls += 1;
        if (calls === 2) throw httpError(503);
        return holders(PAGE_SIZE.koios).map((r) => ({ payment_address: r.address, quantity: "1" }));
      },
    };
    await expect(fetchHoldersFrom(flaky, ASSET, ["koios"])).rejects.toThrow(/HTTP 503/);
  });

  it("reads the status of what Mesh's providers throw", () => {
    expect(httpStatus(httpError(404))).toBe(404);
    expect(httpStatus({ response: { status: 429 } })).toBe(429);
    expect(httpStatus(new Error("offline"))).toBeUndefined();
    expect(httpStatus("not json")).toBeUndefined();
  });

  it("skips addresses that can never be rewarded", () => {
    const byron = "Ae2tdPwUPEZFRbyhz3cpfC2CumGzNkFBN2L42rcUc2yjQpEkxDbkPodpMAi";
    const { rewardable, skipped } = splitRewardable([
      { address: address(1), quantity: 1n },
      { address: byron, quantity: 2n },
    ]);
    expect(rewardable).toEqual([{ address: address(1), quantity: 1n }]);
    expect(skipped).toEqual([{ address: byron, quantity: 2n }]);
  });
});

describe("snapshots files", () => {
  const POOL = { kind: "script", hash: "c3".repeat(28) } as const;
  const entry = (time: number, rows: AssetHolder[]) => ({ time, asset: ASSET_TEXT, network: "preprod", holders: rows });

  it("starts a file, then appends; the period runs from the first snapshot to the latest", () => {
    const first = appendSnapshot(null, { ...entry(T0, holders(2)), exclude: [POOL] });
    expect(first).toEqual({
      asset: ASSET_TEXT,
      network: "preprod",
      start: T0,
      end: T0,
      exclude: [POOL],
      snapshots: [{ time: T0, balances: holders(2).map((h) => ({ address: h.address, balance: h.quantity })) }],
    });
    const second = appendSnapshot(first, { ...entry(T0 + HOUR, holders(3)), exclude: [POOL, { kind: "key", hash: "0A".repeat(28) }] });
    expect(second.start).toBe(T0);
    expect(second.end).toBe(T0 + HOUR);
    expect(second.snapshots.map((s) => s.time)).toEqual([T0, T0 + HOUR]);
    expect(second.exclude).toEqual([POOL, { kind: "key", hash: "0a".repeat(28) }]);
  });

  it("refuses a snapshot that is not later, or of another asset or network", () => {
    const file = appendSnapshot(null, entry(T0, holders(1)));
    expect(() => appendSnapshot(file, entry(T0, holders(1)))).toThrow(/not after/);
    expect(() => appendSnapshot(file, { ...entry(T0 + 1, holders(1)), asset: `${"cd".repeat(28)}.00` })).toThrow(
      /snapshots of/,
    );
    expect(() => appendSnapshot(file, { ...entry(T0 + 1, holders(1)), network: "preview" })).toThrow(/taken on/);
  });

  it("survives JSON and feeds allocate, which counts each balance until the next snapshot", () => {
    // A holds 300 for the first hour; then A 300 and B 100 for the second;
    // the latest snapshot (anything at all) only closes the period.
    let file = appendSnapshot(null, { ...entry(T0, [{ address: address(1), quantity: 300n }]), exclude: [POOL] });
    file = appendSnapshot(file, entry(T0 + HOUR, [
      { address: address(1), quantity: 300n },
      { address: address(2), quantity: 100n },
    ]));
    file = appendSnapshot(file, entry(T0 + 2 * HOUR, [{ address: address(2), quantity: 1_000_000n }]));
    const read = snapshotsFromJson(snapshotFileToJson(file));
    expect(read).toEqual(file);

    const { allocations } = allocate({ budget: 700n, ...read });
    // Weights 600 and 100 (balance × hours): 600 and 100 of 700.
    expect(allocations.map((a) => [a.address, a.amount])).toEqual([
      [address(1), 600n],
      [address(2), 100n],
    ]);
  });

  it("derives the period of a file that records none", () => {
    const text = JSON.stringify({
      snapshots: [
        { time: T0 + HOUR, balances: [{ address: address(1), balance: "1" }] },
        { time: T0, balances: [{ address: address(1), balance: "1" }] },
      ],
    });
    expect(snapshotsFromJson(text)).toMatchObject({ start: T0, end: T0 + HOUR });
    expect(() => snapshotsFromJson(JSON.stringify({ snapshots: [] }))).toThrow(/no snapshots/);
  });
});

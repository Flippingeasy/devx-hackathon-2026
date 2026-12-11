import { buildEpoch, epochToJson } from "devx-hackathon-2026-off-chain";
import { describe, expect, it } from "vitest";

import { EpochFileError, parseEpochFile } from "./epochs";
import { OWNER, OWNER_KEY, TERMS_HASH } from "./testing";

const KEY = "a1".repeat(28);

describe("epoch files", () => {
  it("reads what the off-chain library writes", () => {
    const epoch = buildEpoch({
      campaign: "c1".repeat(28),
      epoch: 3,
      allocations: [
        { beneficiary: { kind: "key", hash: KEY }, amount: 250n },
        { beneficiary: { kind: "key", hash: OWNER_KEY }, address: OWNER, amount: 750n },
      ],
    });
    const file = parseEpochFile(epochToJson(epoch), "epoch-3.json");
    expect(file.source).toBe("epoch-3.json");
    expect(file.epoch).toBe(3);
    expect(file.total).toBe(1000n);
    expect(file.shards[0].leaves.map((l) => [l.index, l.beneficiary.hash, l.amount])).toEqual([
      [0, KEY, 250n],
      [1, OWNER_KEY, 750n],
    ]);
    expect(file.shards[0].root).toBe(epoch.shards[0].root);
    expect(file.terms).toBeUndefined();
  });

  it("reads the terms hash an epoch file records", () => {
    const epoch = buildEpoch({
      campaign: "c1".repeat(28),
      epoch: 0,
      terms: TERMS_HASH.toUpperCase(),
      allocations: [{ beneficiary: { kind: "key", hash: KEY }, amount: 5n }],
    });
    expect(parseEpochFile(epochToJson(epoch), "e.json").terms).toBe(TERMS_HASH);
    const text = epochToJson(epoch).replace(TERMS_HASH, "abc");
    expect(() => parseEpochFile(text, "e.json")).toThrow(/terms/);
  });

  it("names the file and the place of a mistake", () => {
    expect(() => parseEpochFile("{", "broken.json")).toThrow(/broken.json: not JSON/);
    expect(() => parseEpochFile(JSON.stringify({ campaign: "c1", epoch: 0, total: "1" }), "x.json")).toThrow(
      EpochFileError,
    );
    expect(() =>
      parseEpochFile(
        JSON.stringify({ campaign: "c1".repeat(28), epoch: 0, total: "1", shards: [{ shard: 0, root: "00", total: "x" }] }),
        "x.json",
      ),
    ).toThrow(/shards\[0\]\.total/);
  });
});

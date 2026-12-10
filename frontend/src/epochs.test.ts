import { describe, expect, it } from "vitest";

import { EpochFileError, parseEpochFile } from "./epochs";
import { OWNER, OWNER_KEY } from "./testing";

const HASH32 = "ab".repeat(32);
const KEY = "a1".repeat(28);

const canonical = {
  campaign: "c1".repeat(28),
  epoch: 3,
  shards: [
    {
      shard: 0,
      root: HASH32,
      total: "1000",
      leaves: [
        {
          index: 0,
          beneficiary: { kind: "key", hash: KEY },
          amount: "250",
          proof: [{ hash: HASH32, sum: "750", left: false }],
        },
      ],
    },
  ],
};

describe("epoch files", () => {
  it("reads the canonical format", () => {
    const file = parseEpochFile(canonical, "epoch-3.json");
    expect(file.epoch).toBe(3);
    expect(file.shards[0].total).toBe(1000n);
    expect(file.shards[0].leaves[0]).toEqual({
      index: 0,
      beneficiary: { kind: "key", hash: KEY },
      amount: 250n,
      proof: [{ hash: HASH32, sum: 750n, left: false }],
    });
  });

  it("reads what the off-chain library writes, extra fields included", () => {
    const written = {
      ...canonical,
      total: "1000",
      period: { start: 1, end: 2 },
      balanceDays: "12.5",
      shards: [{ ...canonical.shards[0], leaves: [{ ...canonical.shards[0].leaves[0], address: OWNER }] }],
    };
    const file = parseEpochFile(JSON.parse(JSON.stringify(written)), "written.json");
    expect(file.shards[0].leaves[0].beneficiary).toEqual({ kind: "key", hash: KEY });
    expect(file.shards[0].leaves[0].amount).toBe(250n);
  });

  it("takes amounts as numbers, a single shard at the top, and bare or address beneficiaries", () => {
    const file = parseEpochFile(
      {
        campaign: "C1".repeat(28),
        epoch: 0,
        root: HASH32,
        total: 3,
        leaves: [
          { index: 0, beneficiary: KEY, amount: 1 },
          { index: 1, beneficiary: OWNER, amount: 2, proof: [] },
          { index: 2, beneficiary: { type: "script", hash: KEY }, amount: 0 },
        ],
      },
      "single.json",
    );
    expect(file.campaign).toBe("c1".repeat(28));
    expect(file.shards).toHaveLength(1);
    expect(file.shards[0].leaves.map((l) => l.beneficiary)).toEqual([
      { kind: "key", hash: KEY },
      { kind: "key", hash: OWNER_KEY },
      { kind: "script", hash: KEY },
    ]);
  });

  it("names the place of a mistake", () => {
    const bad = structuredClone(canonical);
    bad.shards[0].leaves[0].amount = "-5";
    expect(() => parseEpochFile(bad, "x")).toThrow(/shards\[0\]\.leaves\[0\]\.amount/);
    expect(() => parseEpochFile({ ...canonical, campaign: "c1" }, "x")).toThrow(EpochFileError);
    expect(() => parseEpochFile({ ...canonical, shards: [canonical.shards[0], canonical.shards[0]] }, "x")).toThrow(
      /twice/,
    );
  });

  it("refuses amounts of 2^64 and more", () => {
    const big = structuredClone(canonical);
    big.shards[0].total = (1n << 64n).toString();
    expect(() => parseEpochFile(big, "x")).toThrow(/2\^64/);
  });
});

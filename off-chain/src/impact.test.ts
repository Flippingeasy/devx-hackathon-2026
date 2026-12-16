import { describe, expect, it } from "vitest";

import type { Epoch, SnapshotFile } from "./engine/rewards.js";
import { formatImpact, type ImpactInput, measureImpact, mergeSnapshots, rewardsOf } from "./impact.js";

const DAY = 86_400_000;
const hash = (c: string) => c.repeat(56);
const [a, b, c, pool] = [hash("a"), hash("b"), hash("c"), hash("d")];

/** A snapshots file from `[day, { hash: balance }]` rows. */
function file(rows: [number, Record<string, number>][], extra: Partial<SnapshotFile> = {}): SnapshotFile {
  return {
    asset: "aa.bb",
    network: "preprod",
    start: rows[0]![0] * DAY,
    end: rows[rows.length - 1]![0] * DAY,
    exclude: [],
    snapshots: rows.map(([day, balances]) => ({
      time: day * DAY,
      balances: Object.entries(balances).map(([h, n]) => ({
        credential: { kind: "key" as const, hash: h },
        balance: BigInt(n),
      })),
    })),
    ...extra,
  };
}

/** Days 0-10 before, 10-20 the campaign, then after. */
const rows: [number, Record<string, number>][] = [
  [0, { [a]: 1000, [b]: 500 }],
  [10, { [a]: 1400, [b]: 200, [c]: 800 }],
  [20, { [a]: 1400, [b]: 200 }],
  [27, { [a]: 1100, [b]: 200 }],
  [50, { [a]: 1100, [b]: 200, [c]: 50 }],
];
const measure = (extra: Partial<ImpactInput> = {}, from = rows) =>
  measureImpact({ series: mergeSnapshots([file(from)]), start: 10 * DAY, end: 20 * DAY, ...extra });

describe("measureImpact", () => {
  it("splits the change into who came, added, withdrew and stayed", () => {
    const impact = measure();
    expect(impact.averageBefore).toBe(1500n);
    expect(impact.averageDuring).toBe(2400n);
    expect(impact.change).toEqual({
      net: 900n,
      came: 800n,
      added: 400n,
      withdrew: 300n,
      stayed: 1200n,
      extraWeight: 900n * 10n * BigInt(DAY),
    });
    expect(impact.growth).toBe(600n);
    expect(impact.holders).toBe(3);
    expect(impact.top1).toBe(583n);
    expect(impact.top10).toBe(1000n);
    expect(impact.partial).toBe(false);
  });

  it("weighs balances by how long they were held, with periods of different lengths", () => {
    // Before: 100 for 2 days. During (10 days): 100 for 5 days, then 300.
    const impact = measureImpact({
      series: mergeSnapshots([file([[8, { [a]: 100 }], [15, { [a]: 300 }], [20, { [a]: 300 }]])]),
      start: 10 * DAY,
      end: 20 * DAY,
    });
    expect(impact.averageBefore).toBe(100n);
    expect(impact.averageDuring).toBe(200n);
    expect(impact.change!.net).toBe(100n);
    expect(impact.longestGap).toBe(7 * DAY);
  });

  it("says the baseline is unknown, not zero, when nothing was observed before", () => {
    const impact = measure({}, rows.slice(1));
    expect(impact.before).toBeUndefined();
    expect(impact.averageBefore).toBeUndefined();
    expect(impact.change).toBeUndefined();
    expect(impact.growth).toBeUndefined();
    const text = formatImpact(impact, { rewards: 100n }).join("\n");
    expect(text).toContain("unknown, no snapshot from before the campaign");
    expect(text).toMatch(/per extra unit for a day: +unknown without a baseline/);
  });

  it("takes zero as the baseline of a launch, and refuses one with earlier deposits", () => {
    const impact = measure({ launch: true }, rows.slice(1));
    expect(impact.averageBefore).toBe(0n);
    expect(impact.change!.net).toBe(2400n);
    expect(impact.change!.came).toBe(2400n);
    expect(impact.growth).toBeUndefined();
    expect(() => measure({ launch: true })).toThrow(/deposits before the campaign/);
  });

  it("measures what stayed from the last snapshot before the end", () => {
    // c leaves the moment rewards stop: the day-20 snapshot must not be the closing one.
    const impact = measure({ retention: [0, 7, 30, 90] });
    expect(impact.atEnd).toEqual({ time: 10 * DAY, total: 2400n });
    expect(impact.retention[0]).toEqual({ days: 0, result: { total: 1600n, kept: 666n, riseKept: 111n } });
    // Deposits fell below the baseline: more than the whole rise was lost.
    expect(impact.retention[1]).toEqual({ days: 7, result: { total: 1300n, kept: 541n, riseKept: -222n } });
    // c is back with 50 of its 800: only that much of it was kept.
    expect(impact.retention[2]).toEqual({ days: 30, result: { total: 1350n, kept: 562n, riseKept: -166n } });
    expect(impact.retention[3]).toEqual({ days: 90 });
    expect(formatImpact(impact).join("\n")).toMatch(/after 90 days: +not observed yet/);
  });

  it("does not credit new money as money that stayed", () => {
    const impact = measure({ retention: [7] }, [...rows.slice(0, 2), [27, { [hash("e")]: 5000 }]]);
    expect(impact.retention[0]!.result).toMatchObject({ total: 5000n, kept: 0n });
  });

  it("stops at the latest snapshot while a campaign runs, and says so", () => {
    const impact = measure({ retention: [7] }, [...rows.slice(0, 2), [14, { [a]: 1400 }]]);
    expect(impact.during).toEqual({ from: 10 * DAY, to: 14 * DAY });
    expect(impact.partial).toBe(true);
    expect(impact.atEnd).toBeUndefined();
    expect(impact.retention).toEqual([{ days: 7 }]);
    expect(formatImpact(impact).join("\n")).toContain("cover only part of the campaign");
  });

  it("compares with another asset only over the same time", () => {
    const other = (from: number) => mergeSnapshots([file([[from, { [a]: 100 }], [10, { [a]: 110 }], [20, {}]], { asset: "cc.dd" })]);
    expect(measure({ compare: other(0) }).compareGrowth).toBe(100n);
    const late = measure({ compare: other(5) });
    expect(late.compareGrowth).toBeUndefined();
    expect(formatImpact(late, {}, true).join("\n")).toContain("do not cover the same time");
    expect(formatImpact(measure({ compare: other(0) }), {}, true).join("\n")).toContain("a difference of 50.0 points in this");
  });

  it("refuses a campaign no snapshots cover", () => {
    expect(() => measure({ start: 60 * DAY, end: 70 * DAY })).toThrow(/span any of the campaign/);
    expect(() => measure({ end: 10 * DAY })).toThrow(/end after it starts/);
    expect(() => measureImpact({ series: { points: [] }, start: 0, end: 1 })).toThrow(/no snapshots/);
  });
});

describe("mergeSnapshots", () => {
  it("joins files that share a snapshot and refuses two that disagree", () => {
    const joined = mergeSnapshots([file(rows.slice(1)), file(rows.slice(0, 2))]);
    expect(joined).toEqual(mergeSnapshots([file(rows)]));
    expect(() => mergeSnapshots([file(rows), file([[10, { [a]: 1 }]])])).toThrow(/Two different snapshots/);
  });

  it("leaves out whoever any file excludes, so a new exclusion is not a withdrawal", () => {
    const before = file([[0, { [a]: 1000, [pool]: 9000 }]]);
    const during = file([[10, { [a]: 1000 }], [20, { [a]: 1000 }]], { exclude: [{ kind: "key", hash: pool }] });
    const impact = measureImpact({ series: mergeSnapshots([before, during]), start: 10 * DAY, end: 20 * DAY });
    expect(impact.averageBefore).toBe(1000n);
    expect(impact.change!.net).toBe(0n);
  });

  it("refuses files of different assets or networks", () => {
    expect(() => mergeSnapshots([file(rows), file(rows, { asset: "cc.dd" })])).toThrow(/differ in asset/);
    expect(() => mergeSnapshots([file(rows), file(rows, { network: "mainnet" })])).toThrow(/differ in network/);
  });
});

describe("cost", () => {
  const epoch = (n: number, from: number, to: number, total: bigint): Epoch => ({
    campaign: hash("1"),
    epoch: n,
    total,
    shards: [],
    period: { start: from * DAY, end: to * DAY },
  });

  it("adds up epochs once each, and only those inside the campaign", () => {
    const two = [epoch(0, 10, 15, 60n), epoch(1, 15, 20, 40n)];
    expect(rewardsOf(two, 10 * DAY, 20 * DAY)).toBe(100n);
    expect(() => rewardsOf([two[0]!, two[0]!], 10 * DAY, 20 * DAY)).toThrow(/twice/);
    expect(() => rewardsOf(two, 10 * DAY, 18 * DAY)).toThrow(/not inside/);
    expect(() => rewardsOf([two[0]!, { ...two[1]!, campaign: hash("2") }], 10 * DAY, 20 * DAY)).toThrow(/different campaigns/);
  });

  it("prices all deposits and the extra ones, adding bounties only to ada rewards", () => {
    // 9,000 units over 24,000 balance-days, 9,000 of them extra.
    const ada = formatImpact(measure(), { rewards: 8000n, rewardIsAda: true, bounties: 1000n }).join("\n");
    expect(ada).toMatch(/per unit deposited for a day: +0\.375000 lovelace/);
    expect(ada).toMatch(/per extra unit for a day: +1\.000000 lovelace/);
    const token = formatImpact(measure(), { rewards: 9000n, bounties: 1000n }).join("\n");
    expect(token).toMatch(/per extra unit for a day: +1\.000000 reward units/);
    expect(token).not.toContain("rewards + bounties");
  });

  it("gives no price for extra deposits when there were none", () => {
    const fell = measure({}, [[0, { [a]: 100 }], [10, { [a]: 50 }], [20, {}]]);
    expect(fell.change!.net).toBe(-50n);
    expect(formatImpact(fell, { rewards: 10n }).join("\n")).toContain("none, deposits did not rise");
  });

  it("never claims the campaign caused the change, and says when bounties are missing", () => {
    const text = formatImpact(measure(), { rewards: 1n }).join("\n");
    expect(text).toContain("not that the campaign caused it");
    expect(text).toContain("bounties: not given, so not counted");
  });
});

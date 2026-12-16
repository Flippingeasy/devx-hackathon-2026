import { describe, expect, it } from "vitest";

import { auditEpoch, checkSchedule, snapshotsMatchTerms } from "./audit.js";
import { addressToBech32, type Credential } from "./data.js";
import { allocate, buildEpoch, type Epoch, epochFromJson, epochToJson, type SnapshotFile, verifyEpoch } from "./rewards.js";
import { appendSnapshot } from "./snapshots.js";
import { type Terms, termsHash, termsToJson } from "./terms.js";

// Offline: a watcher holding the terms file and the snapshots recomputes an
// epoch and catches any leaf that departs from the terms, even in an epoch
// whose roots match its leaves.

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const ASSET = `${"ab".repeat(28)}.44454d4f2d4c50`;
const POOL: Credential = { kind: "script", hash: "c3".repeat(28) };

const key = (n: number): Credential => ({ kind: "key", hash: n.toString(16).padStart(56, "0") });
const address = (c: Credential) => addressToBech32({ payment: c, stake: null }, 0);

const TERMS: Terms = { version: 1, name: "DEMO-LP holders", asset: ASSET, exclude: [POOL], weight: "balance-time" };
const TEXT = termsToJson(TERMS);
const COMMITTED = termsHash(TEXT);

/** Two hours of snapshots: five holders and the pool, which never qualifies. */
function snapshots(asset = ASSET, exclude: Credential[] = [POOL]): SnapshotFile {
  const holders = (shift: bigint) => [
    ...[1, 2, 3, 4, 5].map((n) => ({ address: address(key(n)), quantity: BigInt(n) * 100n + shift })),
    { address: address(POOL), quantity: 1_000_000n },
  ];
  let file = appendSnapshot(null, { time: T0, asset, network: "preprod", holders: holders(0n), exclude });
  file = appendSnapshot(file, { time: T0 + HOUR, asset, network: "preprod", holders: holders(50n) });
  return appendSnapshot(file, { time: T0 + 2 * HOUR, asset, network: "preprod", holders: holders(0n) });
}

/** The epoch an honest operator posts: allocated from the snapshots, 1,000,000 units, 2 leaves a shard. */
function honestEpoch(file = snapshots()): Epoch {
  const { allocations } = allocate({ budget: 1_000_000n, ...file });
  return buildEpoch({
    campaign: "0f".repeat(28),
    epoch: 3,
    allocations,
    terms: COMMITTED,
    period: { start: file.start, end: file.end },
    maxLeaves: 2,
  });
}

describe("auditing an epoch against the campaign's terms", () => {
  it("passes an epoch that follows the terms", () => {
    const epoch = honestEpoch();
    const audit = auditEpoch({ epoch, committed: COMMITTED, termsText: TEXT, snapshots: snapshots() });
    expect(audit).toMatchObject({ ok: true, inputProblems: [], problems: [], shards: [] });
    // The pool held most of the asset but is excluded: five beneficiaries.
    expect(audit.expected).toHaveLength(5);
    expect(audit.expected.some((a) => a.beneficiary.hash === POOL.hash)).toBe(false);
  });

  it("catches one leaf's amount changed in the published file", () => {
    const epoch = epochFromJson(epochToJson(honestEpoch()));
    epoch.shards[1]!.leaves[0]!.amount += 1n;
    const audit = auditEpoch({ epoch, committed: COMMITTED, termsText: TEXT, snapshots: snapshots() });
    expect(audit.ok).toBe(false);
    expect(audit.inputProblems).toEqual([]);
    expect(audit.shards).toEqual([1]);
    expect(audit.problems.join("\n")).toMatch(/shard 1, leaf 0 pays \d+ to key:0+3; the terms give \d+/);
    // The integrity check sees it too: that root no longer matches its leaves.
    expect(verifyEpoch(epoch).ok).toBe(false);
  });

  it("catches rewards moved between holders in an epoch whose roots all match", () => {
    // The operator rebuilds the trees after moving 100 units from holder 5 to
    // holder 1: every root matches its leaves, and only the terms show it.
    const file = snapshots();
    const { allocations } = allocate({ budget: 1_000_000n, ...file });
    const moved = allocations.map((a) =>
      a.beneficiary.hash === key(1).hash
        ? { ...a, amount: a.amount + 100n }
        : a.beneficiary.hash === key(5).hash
          ? { ...a, amount: a.amount - 100n }
          : a,
    );
    const epoch = buildEpoch({ campaign: "0f".repeat(28), epoch: 3, allocations: moved, terms: COMMITTED, maxLeaves: 2 });
    expect(verifyEpoch(epoch).ok).toBe(true);
    const audit = auditEpoch({ epoch, committed: COMMITTED, termsText: TEXT, snapshots: file });
    expect(audit.ok).toBe(false);
    expect(audit.problems).toHaveLength(2);
    expect(audit.shards).toEqual([0, 2]);
  });

  it("catches a beneficiary added or left out", () => {
    const file = snapshots();
    const { allocations } = allocate({ budget: 1_000_000n, ...file });
    const [first, ...rest] = allocations;
    const stranger = { beneficiary: key(9), amount: first!.amount };
    const epoch = buildEpoch({ campaign: "0f".repeat(28), epoch: 3, allocations: [stranger, ...rest], terms: COMMITTED });
    const audit = auditEpoch({ epoch, committed: COMMITTED, termsText: TEXT, snapshots: file });
    expect(audit.problems.join("\n")).toMatch(/whom the terms give nothing/);
    expect(audit.problems.join("\n")).toMatch(/no leaf pays key:0+1/);
  });

  it("gives no verdict on inputs that do not fit together", () => {
    const epoch = honestEpoch();
    // Terms other than the ones the campaign commits to.
    const other = termsToJson({ ...TERMS, exclude: [] });
    const wrongTerms = auditEpoch({ epoch, committed: COMMITTED, termsText: other, snapshots: snapshots() });
    expect(wrongTerms.ok).toBe(false);
    expect(wrongTerms.inputProblems.join("\n")).toMatch(/hashes to .* but the campaign commits to/);
    // The committed text, reformatted: it parses the same but is not the published file.
    const reformatted = auditEpoch({ epoch, committed: COMMITTED, termsText: TEXT.trimEnd(), snapshots: snapshots() });
    expect(reformatted.inputProblems).toHaveLength(1);
    // Snapshots of another asset, or with other exclusions.
    const otherAsset = auditEpoch({
      epoch,
      committed: COMMITTED,
      termsText: TEXT,
      snapshots: snapshots(`${"cd".repeat(28)}.00`),
    });
    expect(otherAsset.inputProblems.join("\n")).toMatch(/snapshots are of/);
    const noExclusion = auditEpoch({ epoch, committed: COMMITTED, termsText: TEXT, snapshots: snapshots(ASSET, []) });
    expect(noExclusion.inputProblems.join("\n")).toMatch(/the terms exclude script:c3/);
  });

  it("flags an epoch file that names other terms", () => {
    const epoch = { ...honestEpoch(), terms: "11".repeat(32) };
    const audit = auditEpoch({ epoch, committed: COMMITTED, termsText: TEXT, snapshots: snapshots() });
    expect(audit.ok).toBe(false);
    expect(audit.problems).toEqual([`the epoch file names terms ${"11".repeat(32)}; the campaign commits to ${COMMITTED}`]);
  });

  it("checks a snapshots file against the terms", () => {
    expect(snapshotsMatchTerms(snapshots(), TERMS)).toEqual([]);
    expect(snapshotsMatchTerms({ ...snapshots(), asset: undefined } as SnapshotFile, TERMS)).toEqual([
      "the snapshots file does not record its asset",
    ]);
    expect(snapshotsMatchTerms(snapshots(ASSET, [POOL, key(7)]), TERMS)).toEqual([
      `the snapshots file excludes key:${key(7).hash}, which the terms do not`,
    ]);
  });

  it("applies the terms' minimum reward", () => {
    // Weights 1:2:3:4:5 and a little more: the first holder's share is near 70,000.
    const text = (minReward: bigint) => termsToJson({ ...TERMS, version: 2, minReward });
    const second = text(100_000n);
    const committed = termsHash(second);
    const file = snapshots();
    const post = (minReward: bigint): Epoch =>
      buildEpoch({
        campaign: "0f".repeat(28),
        epoch: 3,
        allocations: allocate({ budget: 1_000_000n, ...file, minReward }).allocations,
        terms: committed,
        period: { start: file.start, end: file.end },
      });
    const good = auditEpoch({ epoch: post(100_000n), committed, termsText: second, snapshots: file });
    expect(good).toMatchObject({ ok: true, problems: [] });
    expect(good.expected).toHaveLength(4);
    // An operator who leaves the minimum out pays a holder the terms give nothing.
    const ignored = auditEpoch({ epoch: post(0n), committed, termsText: second, snapshots: file });
    expect(ignored.ok).toBe(false);
    expect(ignored.problems.join("\n")).toMatch(/whom the terms give nothing/);
    expect(ignored.shards).toEqual([0]);

    // Nobody reaches the minimum: the epoch should not exist, so all of it is wrong.
    const high = text(900_000n);
    const none = auditEpoch({
      epoch: { ...honestEpoch(), terms: termsHash(high) },
      committed: termsHash(high),
      termsText: high,
      snapshots: file,
    });
    expect(none.ok).toBe(false);
    expect(none.problems[0]).toMatch(/nobody reaches the minimum reward of 900000/);
    expect(none.shards).toEqual([0, 1, 2]);
  });

  it("flags an epoch posted faster than the terms' epoch length", () => {
    const length = 24 * HOUR;
    const opened = (...hours: number[]) => hours.map((h, epoch) => ({ epoch, claimableAt: T0 + h * HOUR }));
    const check = (epoch: number, at: { epoch: number; claimableAt: number }[], period?: { start: number; end: number }) =>
      checkSchedule({ epoch: { epoch, ...(period && { period }) }, length, opened: at });
    // The first epoch has nothing to be measured against.
    expect(check(0, opened(0))).toEqual([]);
    expect(check(1, opened(0, 24))).toEqual([]);
    // A job that starts a little early is on schedule; an epoch half a day early is not.
    expect(check(1, opened(0, 22))).toEqual([]);
    expect(check(1, opened(0, 12)).join()).toMatch(/epoch 1 was posted 12.00 h after epoch 0; .* make that 24.00 h/);
    // One posted late does not count against the next one on time; a burst does count.
    expect(check(2, opened(0, 40, 48))).toEqual([]);
    expect(check(3, opened(0, 24, 25, 26))).toHaveLength(1);
    // Only the epochs on chain are known: the rate runs from the earliest of them.
    expect(check(3, [{ epoch: 1, claimableAt: T0 }, { epoch: 3, claimableAt: T0 + 48 * HOUR }])).toEqual([]);
    // The period the file covers must last an epoch as well.
    expect(check(0, [], { start: T0, end: T0 + 24 * HOUR })).toEqual([]);
    expect(check(0, [], { start: T0, end: T0 + 2 * HOUR }).join()).toMatch(/covers 2.00 h; the terms' epochs last 24.00 h/);
  });
});

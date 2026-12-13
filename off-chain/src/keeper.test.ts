import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { BuiltTx } from "@meshsdk/core";
import { afterEach, describe, expect, it } from "vitest";

import { countClaimed, emptyBitmap, isClaimed, setClaimed } from "./engine/bits.js";
import type { ShardClaims, ShardUtxo } from "./engine/builders.js";
import { buildEpoch, claimItem, type Epoch, epochToJson } from "./engine/rewards.js";
import {
  type Claimed,
  describeRound,
  epochFiles,
  epochWork,
  type KeeperEngine,
  keeperRound,
  MIN_PAUSE,
  pauseAfter,
  type RoundReport,
} from "./keeper.js";

// Offline: the keeper's decisions are pure, and its rounds run here against
// shards held in memory. The claim transaction itself, and a round against a
// real chain, are covered on the devnet (./engine.integration.test.ts).

const cred = (n: number) => ({ kind: "key", hash: n.toString(16).padStart(2, "0").repeat(28) }) as const;
const CAMPAIGN = "c1".repeat(28);
const OTHER = "d2".repeat(28);
const OPENS = 1_800_000_000_000;
const HOUR = 3_600_000;

/** An epoch of `n` rewards (1, 2, 3… ada), `maxLeaves` to a shard. */
function epochOf(n: number, options: { campaign?: string; epoch?: number; maxLeaves?: number } = {}): Epoch {
  return buildEpoch({
    campaign: options.campaign ?? CAMPAIGN,
    epoch: options.epoch ?? 0,
    ...(options.maxLeaves !== undefined && { maxLeaves: options.maxLeaves }),
    allocations: Array.from({ length: n }, (_, i) => ({
      beneficiary: cred(i + 1),
      amount: BigInt(i + 1) * 1_000_000n,
    })),
  });
}

/** A shard of `epoch` as it sits on chain: nothing claimed, claims open at OPENS. */
function onChain(epoch: Epoch, shard: number, change: Partial<ShardUtxo["datum"]> = {}): ShardUtxo {
  const published = epoch.shards[shard]!;
  return {
    utxo: { txHash: "00".repeat(32), outputIndex: shard },
    datum: {
      campaign: epoch.campaign,
      epoch: epoch.epoch,
      shard,
      root: published.root,
      total: published.total,
      remaining: published.total,
      leaves: published.leaves.length,
      claimed: emptyBitmap(published.leaves.length),
      claimableAt: OPENS,
      claimDeadline: OPENS + 24 * HOUR,
      ...change,
    },
  } as unknown as ShardUtxo;
}

const indices = (claims: ShardClaims[]) => claims.map((c) => c.items.map((i) => i.index));
const settled = (path: string) => ({ path, open: [], waiting: [], mismatched: [], absent: [], errors: [] });

describe("epochWork", () => {
  const epoch = epochOf(5, { maxLeaves: 3 }); // shards of 3 and 2 leaves

  it("opens every unpaid leaf once the window has closed, in shard order", () => {
    const work = epochWork(epoch, [onChain(epoch, 1), onChain(epoch, 0)], OPENS);
    expect(work.open.map((c) => c.shard.datum.shard)).toEqual([0, 1]);
    expect(work.open[0]!.items).toEqual(epoch.shards[0]!.leaves.map(claimItem));
    expect(indices(work.open)).toEqual([[0, 1, 2], [0, 1]]);
    expect(work).toMatchObject({ waiting: [], mismatched: [], absent: [] });
  });

  it("waits for a shard that is still inside its window", () => {
    const later = onChain(epoch, 1, { claimableAt: OPENS + HOUR });
    const work = epochWork(epoch, [onChain(epoch, 0), later], OPENS + HOUR - 1);
    expect(indices(work.open)).toEqual([[0, 1, 2]]);
    expect(work.waiting).toEqual([{ shard: 1, claimableAt: OPENS + HOUR, leaves: 2 }]);
    expect(epochWork(epoch, [onChain(epoch, 0), later], OPENS + HOUR).waiting).toEqual([]);
  });

  it("skips the leaves that are paid, and a shard with none left", () => {
    const partly = onChain(epoch, 0, { claimed: setClaimed(emptyBitmap(3), 1) });
    const paid = onChain(epoch, 1, { claimed: setClaimed(setClaimed(emptyBitmap(2), 0), 1) });
    const work = epochWork(epoch, [partly, paid], OPENS);
    expect(indices(work.open)).toEqual([[0, 2]]);
    expect(work).toMatchObject({ waiting: [], mismatched: [], absent: [] });
  });

  it("leaves alone a shard whose root on chain is not the file's", () => {
    const other = onChain(epoch, 0, { root: "ab".repeat(32) });
    const work = epochWork(epoch, [other, onChain(epoch, 1)], OPENS);
    expect(work.mismatched).toEqual([0]);
    expect(work.open.map((c) => c.shard.datum.shard)).toEqual([1]);
  });

  it("names the shards that are not on chain, and ignores other epochs and campaigns", () => {
    const next = epochOf(5, { epoch: 1, maxLeaves: 3 });
    const elsewhere = epochOf(5, { campaign: OTHER, maxLeaves: 3 });
    const work = epochWork(epoch, [onChain(next, 0), onChain(elsewhere, 0), onChain(epoch, 1)], OPENS);
    expect(work.absent).toEqual([0]);
    expect(work.open.map((c) => c.shard.datum.shard)).toEqual([1]);
    expect(epochWork(epoch, [], OPENS)).toEqual({ open: [], waiting: [], mismatched: [], absent: [0, 1] });
  });
});

/**
 * Shards in memory, with an engine and a submit over them. A submitted claim
 * must spend its shard's current UTxO and pay leaves that are still unpaid, as
 * on chain; it then replaces the shard, unless the chain is `frozen`.
 */
function chainOf(shards: ShardUtxo[]) {
  const state = {
    shards,
    now: OPENS,
    reads: 0,
    submitted: [] as number[][],
    /** Claims the node turns away. */
    refuse: (_shard: ShardUtxo["datum"]): boolean => false,
    /** Campaigns whose shards cannot be read. */
    unreadable: (_campaign: string): boolean => false,
    frozen: false,
  };
  let spends = 0;
  /** Pay `indices` of a shard, as any claim would: it becomes a new UTxO. */
  const pay = (at: number, indices: number[]) => {
    const current = state.shards[at]!;
    let claimed = current.datum.claimed;
    for (const index of indices) {
      if (isClaimed(claimed, index)) throw new Error(`leaf ${index} is already claimed`);
      claimed = setClaimed(claimed, index);
    }
    if (state.frozen) return;
    const txHash = (++spends).toString(16).padStart(64, "0");
    state.shards[at] = { utxo: { ...current.utxo, txHash }, datum: { ...current.datum, claimed } } as ShardUtxo;
  };
  const find = (d: Pick<ShardUtxo["datum"], "campaign" | "epoch" | "shard">) =>
    state.shards.findIndex(
      (s) => s.datum.campaign === d.campaign && s.datum.epoch === d.epoch && s.datum.shard === d.shard,
    );
  const engine: KeeperEngine = {
    now: async () => state.now,
    shards: async (campaign) => {
      state.reads += 1;
      if (state.unreadable(campaign)) throw new Error("the indexer did not answer");
      return state.shards.filter((s) => s.datum.campaign === campaign);
    },
    // A built claim, reduced to what it claims.
    claim: async (claims) => ({ claims }) as unknown as BuiltTx,
  };
  const submit = async (built: BuiltTx): Promise<string> => {
    const { claims } = built as unknown as { claims: ShardClaims[] };
    for (const { shard, items } of claims) {
      if (state.refuse(shard.datum)) throw new Error("the node refused it");
      const at = find(shard.datum);
      if (at < 0 || state.shards[at]!.utxo.txHash !== shard.utxo.txHash) throw new Error("input already spent");
      pay(
        at,
        items.map((i) => i.index),
      );
      state.submitted.push(items.map((i) => i.index));
    }
    return `tx-${state.submitted.length}`;
  };
  /** Someone else claims `indices` of a shard, outside the keeper. */
  const rival = (epoch: Epoch, shard: number, indices: number[]) =>
    pay(find({ campaign: epoch.campaign, epoch: epoch.epoch, shard }), indices);
  const unpaid = () =>
    state.shards.reduce((n, s) => n + s.datum.leaves - countClaimed(s.datum.claimed, s.datum.leaves), 0);
  return { state, engine, submit, unpaid, rival };
}

describe("keeperRound", () => {
  it("pays every open leaf for every beneficiary, a batch at a time", async () => {
    const epoch = epochOf(5);
    const chain = chainOf([onChain(epoch, 0)]);
    const seen: Claimed[] = [];
    const files = [{ path: "epoch-0.json", epoch }];
    const report = await keeperRound(files, { ...chain, batch: 2, onClaim: (c) => seen.push(c) });
    expect(chain.state.submitted).toEqual([[0, 1], [2, 3], [4]]);
    expect(chain.unpaid()).toBe(0);
    const claim = { path: "epoch-0.json", campaign: CAMPAIGN, epoch: 0, shard: 0 };
    expect(report.claims).toEqual([
      { ...claim, leaves: 2, txHash: "tx-1" },
      { ...claim, leaves: 2, txHash: "tx-2" },
      { ...claim, leaves: 1, txHash: "tx-3" },
    ]);
    expect(seen).toEqual(report.claims);
    expect(report.files).toEqual([settled("epoch-0.json")]);
    // Nothing is left for a second round.
    expect(await keeperRound(files, { ...chain, batch: 2 })).toEqual({ claims: [], files: [settled("epoch-0.json")] });
  });

  it("pays a shard in the round after its window closes, and not before", async () => {
    const epoch = epochOf(4, { maxLeaves: 2 });
    const chain = chainOf([onChain(epoch, 0), onChain(epoch, 1, { claimableAt: OPENS + HOUR })]);
    const files = [{ path: "epoch-0.json", epoch }];
    const first = await keeperRound(files, { ...chain, batch: 16 });
    expect(first.claims.map((c) => c.shard)).toEqual([0]);
    expect(first.files[0]!.waiting).toEqual([{ shard: 1, claimableAt: OPENS + HOUR, leaves: 2 }]);
    expect(chain.unpaid()).toBe(2);

    chain.state.now = OPENS + HOUR;
    const second = await keeperRound(files, { ...chain, batch: 16 });
    expect(second.claims.map((c) => c.shard)).toEqual([1]);
    expect(second.files).toEqual([settled("epoch-0.json")]);
    expect(chain.unpaid()).toBe(0);
  });

  it("serves every file of every campaign, and reads a campaign once when nothing changes", async () => {
    const first = epochOf(2);
    const second = epochOf(2, { epoch: 1 });
    const theirs = epochOf(3, { campaign: OTHER });
    const chain = chainOf([
      onChain(first, 0, { claimableAt: OPENS + HOUR }),
      onChain(second, 0, { claimableAt: OPENS + HOUR }),
      onChain(theirs, 0),
    ]);
    const report = await keeperRound(
      [
        { path: "epoch-0.json", epoch: first },
        { path: "epoch-1.json", epoch: second },
        { path: "theirs.json", epoch: theirs },
      ],
      { ...chain, batch: 16 },
    );
    expect(report.claims.map((c) => [c.path, c.campaign, c.leaves])).toEqual([["theirs.json", OTHER, 3]]);
    expect(report.files.map((f) => f.waiting.length)).toEqual([1, 1, 0]);
    // One read for the two files of the first campaign; one before and one after the other's claim.
    expect(chain.state.reads).toBe(3);
  });

  it("goes on with the other files when a claim fails, and picks it up next round", async () => {
    const ours = epochOf(2);
    const theirs = epochOf(3, { campaign: OTHER });
    const chain = chainOf([onChain(ours, 0), onChain(theirs, 0)]);
    const files = [
      { path: "ours.json", epoch: ours },
      { path: "theirs.json", epoch: theirs },
    ];
    chain.state.refuse = (shard) => shard.campaign === CAMPAIGN;
    const first = await keeperRound(files, { ...chain, batch: 16 });
    expect(first.files).toEqual([
      { ...settled("ours.json"), open: [{ shard: 0, leaves: 2 }], errors: ["shard 0: the node refused it"] },
      settled("theirs.json"),
    ]);
    expect(first.claims.map((c) => c.path)).toEqual(["theirs.json"]);
    expect(chain.unpaid()).toBe(2);

    chain.state.refuse = () => false;
    const second = await keeperRound(files, { ...chain, batch: 16 });
    expect(second.claims.map((c) => c.path)).toEqual(["ours.json"]);
    expect(chain.unpaid()).toBe(0);
  });

  it("goes on with the other shards of a file when one shard's claim fails", async () => {
    const epoch = epochOf(6, { maxLeaves: 2 }); // three shards of two leaves
    const chain = chainOf([onChain(epoch, 0), onChain(epoch, 1), onChain(epoch, 2, { claimableAt: OPENS + HOUR })]);
    chain.state.refuse = (shard) => shard.shard === 0;
    const report = await keeperRound([{ path: "epoch-0.json", epoch }], { ...chain, batch: 1 });
    // Shard 0 is tried once and left; shard 1 is paid leaf by leaf; shard 2 is still known to be waiting.
    expect(report.claims.map((c) => [c.shard, c.leaves])).toEqual([
      [1, 1],
      [1, 1],
    ]);
    expect(report.files).toEqual([
      {
        ...settled("epoch-0.json"),
        open: [{ shard: 0, leaves: 2 }],
        waiting: [{ shard: 2, claimableAt: OPENS + HOUR, leaves: 2 }],
        errors: ["shard 0: the node refused it"],
      },
    ]);
    expect(pauseAfter(report, OPENS + HOUR - 30_000, HOUR)).toBe(30_000);
  });

  it("reads the campaign again after a claim that failed, before its next file", async () => {
    const first = epochOf(2);
    const second = epochOf(2, { epoch: 1 });
    const chain = chainOf([onChain(first, 0), onChain(second, 0)]);
    // While the keeper's claim on epoch 0 is refused, someone else pays all of epoch 1.
    chain.state.refuse = (shard) => {
      if (shard.epoch !== 0) return false;
      chain.rival(second, 0, [0, 1]);
      return true;
    };
    const report = await keeperRound(
      [
        { path: "epoch-0.json", epoch: first },
        { path: "epoch-1.json", epoch: second },
      ],
      { ...chain, batch: 16 },
    );
    expect(report.claims).toEqual([]);
    expect(report.files[0]!.errors).toEqual(["shard 0: the node refused it"]);
    // Epoch 1 is seen as it now is: paid, with nothing to try and nothing failed.
    expect(report.files[1]).toEqual(settled("epoch-1.json"));
  });

  it("reports a campaign it cannot read, and serves the others", async () => {
    const ours = epochOf(2);
    const theirs = epochOf(3, { campaign: OTHER });
    const chain = chainOf([onChain(ours, 0), onChain(theirs, 0)]);
    chain.state.unreadable = (campaign) => campaign === CAMPAIGN;
    const report = await keeperRound(
      [
        { path: "ours.json", epoch: ours },
        { path: "theirs.json", epoch: theirs },
      ],
      { ...chain, batch: 16 },
    );
    expect(report.files).toEqual([
      { ...settled("ours.json"), errors: ["the indexer did not answer"] },
      settled("theirs.json"),
    ]);
    expect(report.claims.map((c) => c.path)).toEqual(["theirs.json"]);
  });

  it("claims nothing from a shard whose root is not the file's", async () => {
    const epoch = epochOf(3);
    const chain = chainOf([onChain(epoch, 0, { root: "ab".repeat(32) })]);
    const report = await keeperRound([{ path: "epoch-0.json", epoch }], { ...chain, batch: 16 });
    expect(chain.state.submitted).toEqual([]);
    expect(report.files).toEqual([{ ...settled("epoch-0.json"), mismatched: [0] }]);
  });

  it("only reports in a dry run", async () => {
    const epoch = epochOf(5, { maxLeaves: 3 });
    const chain = chainOf([onChain(epoch, 0), onChain(epoch, 1, { claimableAt: OPENS + HOUR })]);
    const report = await keeperRound([{ path: "epoch-0.json", epoch }], { ...chain, batch: 2, dryRun: true });
    expect(chain.state.submitted).toEqual([]);
    expect(chain.unpaid()).toBe(5);
    expect(report).toEqual({
      claims: [],
      files: [
        {
          ...settled("epoch-0.json"),
          open: [{ shard: 0, leaves: 3 }],
          waiting: [{ shard: 1, claimableAt: OPENS + HOUR, leaves: 2 }],
        },
      ],
    });
  });

  it("ends the round even if the chain never shows a claim", async () => {
    const epoch = epochOf(5);
    const chain = chainOf([onChain(epoch, 0)]);
    chain.state.frozen = true;
    const report = await keeperRound([{ path: "epoch-0.json", epoch }], { ...chain, batch: 2 });
    // Three batches would pay five leaves; the round stops there and says what it still sees.
    expect(report.claims).toHaveLength(3);
    expect(report.files[0]!.open).toEqual([{ shard: 0, leaves: 5 }]);
  });

  it("reads nothing when there are no files, and refuses a batch of no leaves", async () => {
    const chain = chainOf([]);
    chain.engine.now = async () => {
      throw new Error("the chain was read");
    };
    expect(await keeperRound([], { ...chain, batch: 16 })).toEqual({ claims: [], files: [] });
    await expect(keeperRound([], { ...chain, batch: 0 })).rejects.toThrow(/at least one leaf/);
  });
});

describe("describeRound and pauseAfter", () => {
  const report: RoundReport = {
    claims: [],
    files: [
      settled("paid.json"),
      {
        path: "epoch-1.json",
        open: [{ shard: 0, leaves: 4 }],
        waiting: [
          { shard: 1, claimableAt: OPENS + HOUR, leaves: 2 },
          { shard: 2, claimableAt: OPENS + 2 * HOUR, leaves: 1 },
        ],
        mismatched: [3],
        absent: [4, 5],
        errors: [],
      },
      { ...settled("epoch-2.json"), errors: ["shard 0: the node refused it", "the indexer did not answer"] },
    ],
  };

  it("says what a round left, and nothing about a file that is paid in full", () => {
    expect(describeRound(report)).toEqual([
      "epoch-1.json: shard 0: 4 leaf(s) to claim",
      `epoch-1.json: shard 1: 2 leaf(s), claims open at ${new Date(OPENS + HOUR).toISOString()}`,
      `epoch-1.json: shard 2: 1 leaf(s), claims open at ${new Date(OPENS + 2 * HOUR).toISOString()}`,
      "epoch-1.json: shard 3: the root on chain is not this file's, so nothing is claimed",
      "epoch-1.json: shard 4, 5: not on chain",
      "epoch-2.json: failed: shard 0: the node refused it",
      "epoch-2.json: failed: the indexer did not answer",
    ]);
    expect(describeRound({ claims: [], files: [settled("paid.json")] })).toEqual([]);
  });

  it("pauses for the interval, or until the next shard opens when that is sooner", () => {
    const every = 5 * 60_000;
    // The next opening is an hour away: a full interval.
    expect(pauseAfter(report, OPENS, every)).toBe(every);
    // It is two minutes away: wake then.
    expect(pauseAfter(report, OPENS + HOUR - 120_000, every)).toBe(120_000);
    // It is due, and the chain has yet to reach it: look again shortly.
    expect(pauseAfter(report, OPENS + HOUR - 1, every)).toBe(MIN_PAUSE);
    expect(pauseAfter(report, OPENS + HOUR + 60_000, every)).toBe(MIN_PAUSE);
    // A shorter interval than the shortest pause is kept.
    expect(pauseAfter(report, OPENS + HOUR, 2_000)).toBe(2_000);
    // Nothing is waiting: a full interval.
    expect(pauseAfter({ claims: [], files: [settled("paid.json")] }, OPENS, every)).toBe(every);
  });
});

describe("epochFiles", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), "keeper-"));
    made.push(dir);
    return dir;
  };
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };

  it("finds the epoch files under a folder, by campaign and epoch", () => {
    const dir = folder();
    const second = put(join(dir, CAMPAIGN, "epoch-1.json"), epochToJson(epochOf(2, { epoch: 1 })));
    const first = put(join(dir, CAMPAIGN, "epoch-0.json"), epochToJson(epochOf(2)));
    const published = put(join(dir, "site", "d2d2d2d2d2d2-epoch-0.json"), epochToJson(epochOf(2, { campaign: OTHER })));
    put(join(dir, "site", "index.json"), "[]");
    put(join(dir, "notes.txt"), "not an epoch file");
    const { files, problems } = epochFiles([dir]);
    expect(files.map((f) => f.path)).toEqual([first, second, published]);
    expect(files.map((f) => [f.epoch.campaign, f.epoch.epoch])).toEqual([
      [CAMPAIGN, 0],
      [CAMPAIGN, 1],
      [OTHER, 0],
    ]);
    expect(problems).toEqual([]);
  });

  it("takes a file by its path whatever its name, and each file once", () => {
    const dir = folder();
    const named = put(join(dir, "rewards.json"), epochToJson(epochOf(2)));
    const inside = put(join(dir, "epochs", "epoch-3.json"), epochToJson(epochOf(2, { epoch: 3 })));
    const { files, problems } = epochFiles([named, join(dir, "epochs"), inside]);
    expect(files.map((f) => f.path)).toEqual([named, inside]);
    expect(problems).toEqual([]);
  });

  it("reads past a folder it cannot open", () => {
    const dir = folder();
    const locked = join(dir, "a");
    put(join(locked, "epoch-0.json"), epochToJson(epochOf(2)));
    const good = put(join(dir, "b", "epoch-1.json"), epochToJson(epochOf(2, { epoch: 1 })));
    chmodSync(locked, 0o000);
    try {
      const { files, problems } = epochFiles([dir]);
      // A superuser opens any folder, so there the point cannot be made.
      if (process.getuid?.() === 0) return;
      expect(files.map((f) => f.path)).toEqual([good]);
      expect(problems.map((p) => p.path)).toEqual([locked]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it("reports what it cannot read and returns the rest", () => {
    const dir = folder();
    const good = put(join(dir, "epoch-0.json"), epochToJson(epochOf(2)));
    const broken = put(join(dir, "epoch-1.json"), "{ not json");
    const missing = join(dir, "nowhere");
    const { files, problems } = epochFiles([dir, missing]);
    expect(files.map((f) => f.path)).toEqual([good]);
    expect(problems.map((p) => p.path).sort()).toEqual([broken, missing].sort());
    expect(problems.every((p) => p.problem.length > 0)).toBe(true);
  });
});

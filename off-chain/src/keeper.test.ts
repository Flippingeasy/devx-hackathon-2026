import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { BuiltTx } from "@meshsdk/core";
import { afterEach, describe, expect, it } from "vitest";

import { countClaimed, emptyBitmap, isClaimed, setClaimed } from "./engine/bits.js";
import { type ClaimEarnings, shardBounty } from "./engine/bounty.js";
import type { ShardClaims, ShardUtxo } from "./engine/builders.js";
import { buildEpoch, claimItem, type Epoch, epochToJson } from "./engine/rewards.js";
import {
  type Claimed,
  describeEarnings,
  describeRound,
  epochFiles,
  epochWork,
  type KeeperEngine,
  keeperRound,
  type LostRace,
  MIN_PAUSE,
  pauseAfter,
  roundEarnings,
  roundFailed,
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

describe("keeperRound with bounties", () => {
  const ADA = 1_000_000n;
  const FEE = 2n * ADA;
  /** A shard that pays `bounty` per batch of `batch` leaves. */
  const paying = (epoch: Epoch, shard: number, batch: number, bounty = 10n * ADA, minLeaf = 1n) =>
    onChain(epoch, shard, {
      bounty,
      bountyBatch: batch,
      minLeaf,
      bountyLeft: shardBounty(bounty, batch, epoch.shards[shard]!.leaves.length),
    });
  /** A chain whose claims cost a fee of 2 ada and 1 ada a leaf, and earn the shard's bounty for a batch. */
  function payingChain(shards: ShardUtxo[]) {
    const chain = chainOf(shards);
    const built: number[] = [];
    const engine: KeeperEngine = {
      ...chain.engine,
      claim: async (claims) => {
        built.push(claims[0]!.items.length);
        return { claims, txHash: `${built.length}`.padStart(64, "e") } as unknown as BuiltTx;
      },
      earnings: (_, claims): ClaimEarnings => {
        const { shard, items } = claims[0]!;
        const d = shard.datum;
        const finishes = countClaimed(d.claimed, d.leaves) + items.length === d.leaves;
        const counted = items.filter((i) => i.amount >= (d.minLeaf ?? 1n)).length;
        const bounty = counted >= (finishes ? 1 : d.bountyBatch) ? (d.bounty ?? 0n) : 0n;
        const vestingAda = BigInt(items.length) * ADA;
        return { bounty, fee: FEE, vestingAda, net: bounty - FEE - vestingAda };
      },
    };
    return { ...chain, engine, built };
  }
  /** Random numbers given in advance; the last one repeats. */
  const dealt = (...numbers: number[]) => () => (numbers.length > 1 ? numbers.shift()! : numbers[0]!);
  const file = (epoch: Epoch) => [{ path: "epoch-0.json", epoch }];

  it("claims the bounty's batch, never more, and reports what each transaction and the round earned", async () => {
    const epoch = epochOf(7);
    const chain = payingChain([paying(epoch, 0, 3)]);
    // A larger batch earns no second bounty, so the keeper keeps to three.
    const report = await keeperRound(file(epoch), { ...chain, batch: 5, random: () => 0 });
    expect(chain.state.submitted).toEqual([[0, 1, 2], [3, 4, 5], [6]]);
    expect(report.claims.map((c) => c.earnings!.net)).toEqual([5n * ADA, 5n * ADA, 7n * ADA]);
    expect(roundEarnings(report)).toEqual({ bounty: 30n * ADA, fee: 6n * ADA, vestingAda: 7n * ADA, net: 17n * ADA });
    expect(describeEarnings(report.claims[0]!.earnings!)).toBe("net 5 ada (bounty 10, fee 2, vesting outputs 3)");
    expect(roundFailed(report)).toBe(false);
    expect(chain.unpaid()).toBe(0);
  });

  it("tries shards in a random order, those with a full batch first", async () => {
    // Shards of 4, 4, 4 and 1 leaves.
    const epoch = epochOf(13, { maxLeaves: 4 });
    const order = async (random: () => number) => {
      const chain = payingChain(epoch.shards.map((_, i) => paying(epoch, i, 4)));
      const report = await keeperRound(file(epoch), { ...chain, random });
      return report.claims.map((c) => c.shard);
    };
    expect(await order(() => 0)).toEqual([0, 1, 2, 3]);
    expect(await order(() => 0.999)).toEqual([2, 1, 0, 3]);
    expect(await order(dealt(0.5, 0, 0))).toEqual([1, 0, 2, 3]);
    // A random source that returns 1 does not break the choice.
    expect(await order(() => 1)).toEqual([2, 1, 0, 3]);
  });

  it("pays leaves below the minimum beside a full batch, and keeps one that counts for the finish", async () => {
    // Leaves of 1 to 9 ada; those below 4 ada do not count. Batches of 2.
    const epoch = epochOf(9);
    const chain = payingChain([paying(epoch, 0, 2, 20n * ADA, 4n * ADA)]);
    const report = await keeperRound(file(epoch), { ...chain, batch: 3, random: () => 0 });
    // Each full batch takes a small leaf along, and every claim earns its bounty.
    expect(chain.state.submitted).toEqual([[0, 3, 4], [1, 5, 6], [2, 7, 8]]);
    expect(report.claims.every((c) => c.earnings!.bounty === 20n * ADA)).toBe(true);

    // One leaf that counts and eight that do not: it waits for the claim that finishes the shard.
    const dusty = payingChain([paying(epoch, 0, 2, 20n * ADA, 9n * ADA)]);
    const rounds = await keeperRound(file(epoch), { ...dusty, batch: 4, random: () => 0, minNet: "any" });
    expect(dusty.state.submitted).toEqual([[0, 1, 2, 3], [4, 5, 6, 7], [8]]);
    expect(rounds.claims.map((c) => c.earnings!.bounty)).toEqual([0n, 0n, 20n * ADA]);
    expect(dusty.unpaid()).toBe(0);
  });

  it("leaves small leaves out when they do not fit, or cost more than the bounty leaves", async () => {
    const epoch = epochOf(9);
    const start = () => payingChain([paying(epoch, 0, 2, 20n * ADA, 4n * ADA)]);
    // No transaction holds more than three leaves here.
    const tight = start();
    const engine: KeeperEngine = {
      ...tight.engine,
      claim: async (claims) => {
        if (claims[0]!.items.length > 3) throw Object.assign(new Error("too large"), { code: "TX_TOO_LARGE" });
        return tight.engine.claim(claims);
      },
    };
    await keeperRound(file(epoch), { ...tight, engine, random: () => 0 });
    expect(tight.state.submitted).toEqual([[0, 3, 4], [1, 5, 6], [2, 7, 8]]);
    // A batch of two nets 20 - 2 - 2 = 16 ada, and less with a small leaf beside it.
    const strict = start();
    const report = await keeperRound(file(epoch), { ...strict, random: () => 0, minNet: 16n * ADA });
    expect(strict.state.submitted).toEqual([[3, 4], [5, 6], [7, 8]]);
    expect(report.files[0]!.skipped).toEqual([{ shard: 0, leaves: 3, net: -5n * ADA, minNet: 16n * ADA }]);
    // A batch that is too large with no small leaf in it is an error, as ever.
    const full = payingChain([paying(epoch, 0, 4)]);
    const refused = await keeperRound(file(epoch), {
      ...full,
      engine: { ...full.engine, claim: async () => Promise.reject(Object.assign(new Error("too large"), { code: "TX_TOO_LARGE" })) },
    });
    expect(refused.files[0]!.errors).toEqual(["shard 0: too large"]);
  });

  it("skips a claim that nets less than the minimum, reports it, and pays the rest", async () => {
    const epoch = epochOf(7, { maxLeaves: 4 }); // shards of 4 and 3 leaves, batches of 4
    const run = async (minNet?: bigint | "any") => {
      const chain = payingChain([paying(epoch, 0, 4), paying(epoch, 1, 4)]);
      const report = await keeperRound(file(epoch), { ...chain, random: () => 0, ...(minNet !== undefined && { minNet }) });
      return { chain, report };
    };
    // Four leaves net 10 - 2 - 4 = 4 ada, the last three 5 ada.
    const { report, chain } = await run(5n * ADA);
    expect(report.claims.map((c) => c.shard)).toEqual([1]);
    expect(report.files[0]!.skipped).toEqual([{ shard: 0, leaves: 4, net: 4n * ADA, minNet: 5n * ADA }]);
    expect(report.files[0]!.open).toEqual([{ shard: 0, leaves: 4 }]);
    expect(describeRound(report)).toEqual([
      "epoch-0.json: shard 0: 4 leaf(s) left: a claim of 4 would net 4 ada, below the minimum of 5",
    ]);
    // Skipped once, not built again and again; and not a failure.
    expect(chain.built).toEqual([4, 3]);
    expect(roundFailed(report)).toBe(false);
    expect((await run(4n * ADA)).report.claims).toHaveLength(2);
  });

  it("by default loses no money on a bounty campaign, and pays a campaign without one regardless", async () => {
    const dear = epochOf(4);
    const free = epochOf(4, { campaign: OTHER });
    // A bounty of 5 ada for four leaves that cost 6, and no bounty at all.
    const run = async (minNet?: bigint | "any") => {
      const chain = payingChain([paying(dear, 0, 4, 5n * ADA), onChain(free, 0)]);
      const files = [{ path: "dear.json", epoch: dear }, { path: "free.json", epoch: free }];
      return keeperRound(files, { ...chain, random: () => 0, ...(minNet !== undefined && { minNet }) });
    };
    const normal = await run();
    expect(normal.claims.map((c) => [c.path, c.earnings!.net])).toEqual([["free.json", -6n * ADA]]);
    expect(normal.files[0]!.skipped).toEqual([{ shard: 0, leaves: 4, net: -1n * ADA, minNet: 0n }]);
    // "any" pays both, the one with a bounty first; a minimum applies to both.
    expect((await run("any")).claims.map((c) => c.path)).toEqual(["dear.json", "free.json"]);
    expect((await run(-1n * ADA)).claims.map((c) => c.path)).toEqual(["dear.json"]);
  });

  it("rereads a shard another operator spent first, and carries on with it", async () => {
    const epoch = epochOf(6);
    const chain = payingChain([paying(epoch, 0, 2)]);
    const races: LostRace[] = [];
    let raced = false;
    const report = await keeperRound(file(epoch), {
      ...chain,
      random: () => 0,
      submit: async (built) => {
        if (!raced) {
          raced = true;
          chain.rival(epoch, 0, [0, 1]);
        }
        return chain.submit(built);
      },
      onLost: (l) => races.push(l),
    });
    // The rival took the first batch; the other two are ours.
    expect(chain.state.submitted).toEqual([[2, 3], [4, 5]]);
    expect(report.lost).toEqual([{ path: "epoch-0.json", campaign: CAMPAIGN, epoch: 0, shard: 0, leaves: 2 }]);
    expect(races).toEqual(report.lost);
    expect(report.files).toEqual([settled("epoch-0.json")]);
    expect(describeRound(report)).toEqual([]);
    expect(roundFailed(report)).toBe(false);
  });

  it("waits for the chain to show a shard the node already calls spent", async () => {
    const epoch = epochOf(4, { maxLeaves: 2 });
    // What a node says when an input is gone, and when every input is.
    const spent = [
      new Error("submit failed", { cause: { BadInputsUTxO: [`${"00".repeat(32)}#0`] } }),
      new Error("submit failed", { cause: { error: ["All inputs are spent. Transaction has probably already been included"] } }),
    ];
    const lagging = (says = 0) => {
      const chain = payingChain([paying(epoch, 0, 2), paying(epoch, 1, 2)]);
      let first = true;
      const submit = async (built: BuiltTx) => {
        const { shard } = (built as unknown as { claims: ShardClaims[] }).claims[0]!;
        if (shard.datum.shard === 0 && first) {
          first = false;
          throw spent[says];
        }
        return chain.submit(built);
      };
      return { ...chain, submit };
    };
    // The other shard is paid meanwhile; then the indexer catches up, and the rival's claim shows.
    const chain = lagging();
    let pauses = 0;
    const pause = async () => {
      expect(chain.state.submitted).toHaveLength(1);
      if (++pauses === 3) chain.rival(epoch, 0, [0]);
    };
    const report = await keeperRound(file(epoch), { ...chain, random: () => 0, pause });
    expect(pauses).toBe(3);
    expect(report.claims.map((c) => [c.shard, c.leaves])).toEqual([[1, 2], [0, 1]]);
    expect(report.files[0]).toMatchObject({ open: [], errors: [] });

    // Without a pause, or when the chain never catches up, the shard is left for the next round.
    for (const [says, options] of [{}, { pause: async () => {} }].entries()) {
      const left = await keeperRound(file(epoch), { ...lagging(says), random: () => 0, ...options });
      expect(left.lost).toHaveLength(1);
      expect(left.files[0]).toMatchObject({ open: [{ shard: 0, leaves: 2 }], errors: [] });
      expect(roundFailed(left)).toBe(false);
    }
  });

  it("counts a claim that landed although its submission failed", async () => {
    const epoch = epochOf(2);
    const chain = payingChain([paying(epoch, 0, 2)]);
    const report = await keeperRound(file(epoch), {
      ...chain,
      submit: async (built) => {
        await chain.submit(built);
        const at = chain.state.shards[0]!;
        chain.state.shards[0] = { ...at, utxo: { ...at.utxo, txHash: built.txHash } };
        throw new Error("the connection dropped");
      },
    });
    expect(report.claims).toMatchObject([{ shard: 0, leaves: 2, earnings: { net: 6n * ADA } }]);
    expect(report.lost).toBeUndefined();
    expect(report.files[0]!.errors).toEqual([]);
  });

  it("calls a refusal that is no race an error, and ends when every race is lost", async () => {
    const epoch = epochOf(3);
    const refused = payingChain([paying(epoch, 0, 3)]);
    refused.state.refuse = () => true;
    const report = await keeperRound(file(epoch), { ...refused, random: () => 0 });
    expect(report.lost).toBeUndefined();
    expect(report.files[0]!.errors).toEqual(["shard 0: the node refused it"]);
    expect(roundFailed(report)).toBe(true);

    // A shard that is a new output at every read, so that each claim is too late.
    const chain = payingChain([paying(epoch, 0, 3)]);
    let moves = 0;
    const always = await keeperRound(file(epoch), {
      ...chain,
      random: () => 0,
      submit: async () => {
        const at = chain.state.shards[0]!;
        chain.state.shards[0] = { ...at, utxo: { ...at.utxo, txHash: `${++moves}`.padStart(64, "a") } };
        throw new Error("input already spent");
      },
    });
    expect(always.lost).toHaveLength(3);
    expect(always.claims).toEqual([]);
  });

  it("cannot hold claims to a minimum when the engine does not say what they earn", async () => {
    const epoch = epochOf(2);
    const chain = chainOf([onChain(epoch, 0)]);
    const report = await keeperRound(file(epoch), { ...chain, minNet: 0n });
    expect(report.claims).toEqual([]);
    expect(report.files[0]!.errors.join()).toMatch(/does not say what a claim earns/);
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

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { BuiltTx } from "@meshsdk/core";

import { isClaimed } from "./engine/bits.js";
import { type ClaimEarnings, counts, formatAda, pickLeaves } from "./engine/bounty.js";
import type { ShardClaims, ShardUtxo } from "./engine/builders.js";
import type { ClaimItem } from "./engine/data.js";
import { claimItem, type Epoch, epochFromJson } from "./engine/rewards.js";

// The keeper: it submits the claims nobody has submitted yet, so rewards reach
// their beneficiaries' vesting positions without anyone asking for them. A
// claim needs no signature from its beneficiary and can pay nothing but that
// beneficiary's vesting UTxO, so whoever runs a keeper decides nothing. It
// pays each transaction's fee, and the minimum ada of a vesting output whose
// reward does not cover it (a token reward, or a small ada one), which the
// beneficiary gets on withdrawing in full. Anyone holding the published epoch
// files can run one.
//
// A campaign may pay a bounty for each full batch (spec/operator-bounty.md), so
// several operators may run keepers over the same files. A claim that would net
// less than the operator's minimum is then skipped, shards are tried in a
// random order so that operators seldom pick the same one, and a shard that
// someone else spent first is a lost race: it is read again and the round goes
// on. Campaigns without a bounty are paid in order, whatever it costs.
//
// `epochWork` says how one epoch file stands against the chain, `keeperRound`
// claims everything that is open across a set of files, and `epochFiles` finds
// the files. The command line (`keeper` in ./cli.ts) repeats rounds on a
// timer. Node-only (it reads files), so it is not part of the library entry.

/** An epoch file as read: where it is, and what it publishes. */
export type EpochFile = { path: string; epoch: Epoch };

/** How one published epoch stands against the chain at a point in time. */
export type EpochWork = {
  /** The leaves that can be claimed now, by live shard, in shard order. */
  open: ShardClaims[];
  /** Shards with unpaid leaves that are still inside their challenge window. */
  waiting: { shard: number; claimableAt: number; leaves: number }[];
  /** Shards whose root on chain is not the file's: none of their leaves is claimed. */
  mismatched: number[];
  /** Shards of the file with no UTxO on chain: vetoed, reclaimed, or not posted. */
  absent: number[];
};

/**
 * What `epoch` calls for, given its campaign's live shards and the chain's
 * time (POSIX ms). Shards of other epochs or campaigns in `live` are ignored.
 */
export function epochWork(epoch: Epoch, live: ShardUtxo[], now: number): EpochWork {
  const campaign = epoch.campaign.toLowerCase();
  const onChain = new Map(
    live
      .filter((s) => s.datum.campaign.toLowerCase() === campaign && s.datum.epoch === epoch.epoch)
      .map((s) => [s.datum.shard, s]),
  );
  const work: EpochWork = { open: [], waiting: [], mismatched: [], absent: [] };
  for (const published of [...epoch.shards].sort((a, b) => a.shard - b.shard)) {
    const shard = onChain.get(published.shard);
    if (shard === undefined) {
      work.absent.push(published.shard);
    } else if (shard.datum.root !== published.root) {
      work.mismatched.push(published.shard);
    } else {
      const unpaid = published.leaves.filter((leaf) => !isClaimed(shard.datum.claimed, leaf.index));
      if (unpaid.length === 0) continue;
      if (now < shard.datum.claimableAt) {
        work.waiting.push({ shard: published.shard, claimableAt: shard.datum.claimableAt, leaves: unpaid.length });
      } else {
        work.open.push({ shard, items: unpaid.map(claimItem) });
      }
    }
  }
  return work;
}

/** What a round needs of the engine: the chain's time, a campaign's live shards, and a claim. */
export type KeeperEngine = {
  now(): Promise<number>;
  shards(campaign: string): Promise<ShardUtxo[]>;
  claim(claims: ShardClaims[]): Promise<BuiltTx>;
  /** What a built claim leaves its submitter with. Needed to hold claims to a minimum. */
  earnings?(built: BuiltTx, claims: ShardClaims[]): ClaimEarnings;
};

/** One claim transaction a round submitted. */
export type Claimed = {
  path: string;
  campaign: string;
  epoch: number;
  shard: number;
  leaves: number;
  txHash: string;
  /** Read off the transaction; absent when the engine does not say. */
  earnings?: ClaimEarnings;
};

/** A claim not submitted, because it would net less than the minimum. */
export type Skipped = { shard: number; leaves: number; net: bigint; minNet: bigint };

/** A claim that failed because someone else spent the shard first. */
export type LostRace = { path: string; campaign: string; epoch: number; shard: number; leaves: number };

/** Where one epoch file stood when a round left it. */
export type FileReport = {
  path: string;
  /** Leaves that were open and not claimed, by shard: all of them in a dry run. */
  open: { shard: number; leaves: number }[];
  waiting: EpochWork["waiting"];
  mismatched: number[];
  absent: number[];
  /** What went wrong: a claim that failed, with its shard, or a read of the chain. */
  errors: string[];
  /** Claims left alone for earning too little, when there are any. Their leaves are in `open`. */
  skipped?: Skipped[];
};

/** What one round did, and what it left. */
export type RoundReport = {
  /** One entry per transaction submitted, in order. */
  claims: Claimed[];
  /** One entry per epoch file, in the order given. */
  files: FileReport[];
  /** Races lost to other operators, in order, when there are any. They cost nothing. */
  lost?: LostRace[];
};

/** Leaves per transaction when neither the options nor a bounty say otherwise. */
export const DEFAULT_BATCH = 16;

/** Room above a bounty's batch for leaves that do not count towards it. */
export const SPARE_LEAVES = 4;

/**
 * Most leaves the next claim on a shard should pay, when the caller sets no
 * limit of its own. See `pickLeaves` for which ones.
 */
export function roomFor(d: ShardUtxo["datum"], open: { amount: bigint }[]): number {
  if (!(d.bounty > 0n)) return DEFAULT_BATCH;
  return open.every((leaf) => counts(d, leaf)) ? d.bountyBatch : Math.max(DEFAULT_BATCH, d.bountyBatch + SPARE_LEAVES);
}

export type KeeperOptions = {
  engine: KeeperEngine;
  /**
   * Sign and submit a claim, and return its hash once the engine's address
   * shows the result: the next read must see the shard as the claim left it.
   */
  submit: (built: BuiltTx, claims: ShardClaims[]) => Promise<string>;
  /**
   * Most leaves in one transaction. By default `DEFAULT_BATCH`, or with a
   * bounty its batch, and `SPARE_LEAVES` more while the shard has leaves below
   * the campaign's minimum, which earn nothing alone. A claim never pays more
   * leaves that count than the bounty asks for: the rest earn the next one.
   */
  batch?: number;
  /**
   * The least a claim must net, in lovelace; one that nets less is skipped and
   * reported. By default a claim on a campaign with a bounty must not lose
   * money (0), and a campaign without one is paid whatever it costs. `"any"`
   * pays every campaign whatever it costs.
   */
  minNet?: bigint | "any";
  /** Read and report only: nothing is built or submitted. */
  dryRun?: boolean;
  /** Called after each claim, before the next is built. */
  onClaim?: (claim: Claimed) => void;
  /** Called after each race lost. */
  onLost?: (lost: LostRace) => void;
  /** Picks among shards that pay a bounty: a number in [0, 1), `Math.random` by default. */
  random?: () => number;
  /**
   * Waits a little. Used when a race is lost but the chain reads as if the
   * shard were still there, before it is read again. Without it, such a shard
   * is left for the next round.
   */
  pause?: () => Promise<void>;
};

/** How often a round waits for the chain to show a shard that someone else spent. */
const REREADS = 10;

/** Everything an error says, with what caused it: node errors are often plain objects. */
export function errorText(err: unknown): string {
  const seen = new Set<unknown>();
  const parts: string[] = [];
  for (let e = err; e !== undefined && e !== null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    if (e instanceof Error) parts.push(e.message);
    else if (typeof e === "object") {
      try {
        parts.push(JSON.stringify(e));
      } catch {
        parts.push(String(e));
      }
    } else parts.push(String(e));
  }
  return [...new Set(parts)].join(": ");
}

/** Was a claim refused for being larger than one transaction can be? */
function tooLarge(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "TX_TOO_LARGE" || code === "EXUNITS_EXCEEDED";
}

/**
 * Does the node's refusal say that this input does not exist, or no longer?
 * When all of a transaction's inputs are spent, the node says just that and
 * names none. That is the usual answer to a lost race: a claim that earns a
 * bounty pays for itself, so the shard is its only input.
 */
function saysSpent(err: unknown, utxo: { txHash: string }): boolean {
  const text = errorText(err);
  if (/all inputs are spent/i.test(text)) return true;
  return (
    text.toLowerCase().includes(utxo.txHash.toLowerCase()) &&
    /BadInputsUTxO|already (been )?spent|unknown ?(UTxO|output|transaction input)|UTXO_NOT_FOUND/i.test(text)
  );
}

const refOf = (shard: ShardUtxo) => `${shard.utxo.txHash}#${shard.utxo.outputIndex}`;
const NO_WORK: EpochWork = { open: [], waiting: [], mismatched: [], absent: [] };

/**
 * One round: claim every open leaf of every file, one shard per transaction.
 * Shards that pay a bounty go first, in a random order, those with a full
 * batch before those with only their last leaves to pay; the rest follow in
 * the order given. A shard
 * whose claim is refused is reported and left for the next round; one that
 * someone else spent first is read again and stays in the running. Either way
 * the other shards and files go on.
 */
export async function keeperRound(files: EpochFile[], options: KeeperOptions): Promise<RoundReport> {
  const { engine, submit, batch, minNet, dryRun = false, onClaim, onLost, random = Math.random, pause } = options;
  if (batch !== undefined && (!Number.isInteger(batch) || batch < 1)) {
    throw new Error("A batch holds at least one leaf");
  }
  const report: RoundReport = { claims: [], files: [] };
  if (files.length === 0) return report;
  const now = await engine.now();
  // One read of a campaign serves all its epoch files, until a claim changes it.
  const live = new Map<string, ShardUtxo[]>();
  const shardsOf = async (campaign: string): Promise<ShardUtxo[]> => {
    let shards = live.get(campaign);
    if (shards === undefined) {
      shards = await engine.shards(campaign);
      live.set(campaign, shards);
    }
    return shards;
  };

  const mostOf = ({ shard, items }: ShardClaims): number => batch ?? roomFor(shard.datum, items);
  /** What a claim of `picked` is worth trying for: 2 a full batch, 1 the bounty for the last leaves, 0 nothing. */
  const rank = ({ shard, items }: ShardClaims, picked: ClaimItem[]): number => {
    const d = shard.datum;
    if (!(d.bounty > 0n)) return 0;
    const counted = picked.filter((leaf) => counts(d, leaf)).length;
    if (counted >= d.bountyBatch) return 2;
    return picked.length === items.length && counted > 0 ? 1 : 0;
  };

  /** One file as the round goes on. */
  type State = {
    path: string;
    epoch: Epoch;
    campaign: string;
    work: EpochWork;
    /** The chain has changed since `work` was made. */
    stale: boolean;
    /** Transactions the file may still take, and races it may still lose. */
    left: number;
    races: number;
    /** Shards not tried again in this round: their claim failed, or earns too little. */
    aside: Set<number>;
    errors: string[];
    skipped: Skipped[];
  };
  const states = files.map(
    ({ path, epoch }): State => ({
      path,
      epoch,
      campaign: epoch.campaign.toLowerCase(),
      work: NO_WORK,
      stale: true,
      left: 0,
      races: epoch.shards.reduce((n, s) => n + s.leaves.length, 0),
      aside: new Set(),
      errors: [],
      skipped: [],
    }),
  );
  const look = async (s: State): Promise<void> => {
    s.stale = false;
    try {
      s.work = epochWork(s.epoch, await shardsOf(s.campaign), now);
    } catch (err) {
      // The campaign's shards could not be read: nothing is known of this file.
      s.work = NO_WORK;
      s.errors.push(errorText(err));
    }
  };
  const changed = (campaign: string): void => {
    live.delete(campaign);
    for (const s of states) if (s.campaign === campaign) s.stale = true;
  };

  for (const s of states) {
    await look(s);
    // No more transactions than the file's open leaves could fill: were the
    // chain to go on showing a claimed leaf as open, the round would still end.
    if (!dryRun) {
      s.left = s.work.open.reduce((n, c) => {
        const { datum } = c.shard;
        // Leaves that do not count may take claims of their own.
        const even = !(datum.bounty > 0n) || c.items.every((leaf) => counts(datum, leaf));
        const most = datum.bounty > 0n ? Math.min(mostOf(c), datum.bountyBatch) : mostOf(c);
        return n + (even ? Math.ceil(c.items.length / most) : c.items.length);
      }, 0);
    }
  }

  // Outputs that a node says are spent, though the chain still reads as if not.
  const gone = new Set<string>();
  const lost: LostRace[] = [];
  type Candidate = { state: State; claims: ShardClaims; rank: number };
  const candidates = (): Candidate[] =>
    states.flatMap((state) =>
      state.left <= 0
        ? []
        : state.work.open
            .filter((c) => !state.aside.has(c.shard.datum.shard))
            .map((claims) => ({
              state,
              claims,
              rank: rank(claims, pickLeaves(claims.shard.datum, claims.items, mostOf(claims))),
            })),
    );
  const choose = (from: Candidate[]): Candidate => {
    const paying = from.filter((c) => c.claims.shard.datum.bounty > 0n);
    if (paying.length === 0) return from[0]!;
    const best = Math.max(...paying.map((c) => c.rank));
    const pool = paying.filter((c) => c.rank === best);
    return pool[Math.min(Math.floor(random() * pool.length), pool.length - 1)]!;
  };

  const attempt = async ({ state, claims }: Candidate): Promise<void> => {
    const { shard } = claims;
    const { path, campaign, epoch } = state;
    const d = shard.datum;
    const what = { path, campaign, epoch: epoch.epoch, shard: d.shard, leaves: 0 };
    let built: BuiltTx | undefined;
    let earnings: ClaimEarnings | undefined;
    const done = (txHash: string): void => {
      const claimed: Claimed = { ...what, txHash, ...(earnings && { earnings }) };
      state.left -= 1;
      report.claims.push(claimed);
      onClaim?.(claimed);
    };
    try {
      const least = minNet ?? (d.bounty > 0n ? 0n : "any");
      let some: ShardClaims[];
      let most = mostOf(claims);
      for (;;) {
        const items = pickLeaves(d, claims.items, most);
        some = [{ shard, items }];
        what.leaves = items.length;
        const small = d.bounty > 0n && items.length > 1 && items.some((leaf) => !counts(d, leaf));
        try {
          built = await engine.claim(some);
        } catch (err) {
          // The small leaves came along for the room there was: take fewer.
          if (!small || !tooLarge(err)) throw err;
          most = items.length - 1;
          continue;
        }
        earnings = engine.earnings?.(built, some);
        if (least === "any") break;
        if (earnings === undefined) throw new Error("The engine does not say what a claim earns, so no minimum can be kept");
        if (earnings.net >= least) break;
        if (small && rank(claims, items) === 2 && items.length > d.bountyBatch) {
          // Or they cost more than the bounty leaves: a full batch alone.
          most = d.bountyBatch;
          continue;
        }
        state.aside.add(what.shard);
        state.skipped.push({ shard: what.shard, leaves: items.length, net: earnings.net, minNet: least });
        return;
      }
      done(await submit(built, some));
      // The claim spent the shard's UTxO: read the campaign again.
      changed(campaign);
    } catch (err) {
      // Refused, or someone else was first: the chain says which.
      changed(campaign);
      let current: ShardUtxo[] | undefined;
      try {
        current = await shardsOf(campaign);
      } catch {
        // Not read: every file of the campaign says so when it looks again.
      }
      const after = current?.find((s) => s.datum.epoch === epoch.epoch && s.datum.shard === what.shard);
      const moved = current !== undefined && (after === undefined || refOf(after) !== refOf(shard));
      if (moved && built?.txHash !== undefined && after?.utxo.txHash === built.txHash) {
        // Ours landed, though the answer was an error.
        done(built.txHash);
      } else if (moved || saysSpent(err, shard.utxo)) {
        if (!moved) gone.add(refOf(shard));
        lost.push(what);
        onLost?.(what);
        state.races -= 1;
        if (state.races <= 0) state.aside.add(what.shard);
      } else {
        state.aside.add(what.shard);
        state.errors.push(`shard ${what.shard}: ${errorText(err)}`);
      }
    }
  };

  let rereads = pause === undefined ? 0 : REREADS;
  for (;;) {
    for (const s of states) if (s.stale) await look(s);
    const all = candidates();
    if (all.length === 0) break;
    const ready = all.filter((c) => !gone.has(refOf(c.claims.shard)));
    if (ready.length > 0) {
      await attempt(choose(ready));
    } else {
      // Only shards the chain has yet to catch up on are left.
      if (rereads <= 0) break;
      rereads -= 1;
      await pause!();
      for (const c of all) changed(c.state.campaign);
    }
  }

  if (lost.length > 0) report.lost = lost;
  report.files = states.map((s) => ({
    path: s.path,
    open: s.work.open.map((c) => ({ shard: c.shard.datum.shard, leaves: c.items.length })),
    waiting: s.work.waiting,
    mismatched: s.work.mismatched,
    absent: s.work.absent,
    errors: s.errors,
    ...(s.skipped.length > 0 && { skipped: s.skipped }),
  }));
  return report;
}

/** What a round's claims earned together; undefined when none of them says. */
export function roundEarnings(report: RoundReport): ClaimEarnings | undefined {
  const all = report.claims.flatMap((c) => (c.earnings === undefined ? [] : [c.earnings]));
  if (all.length === 0) return undefined;
  return all.reduce((acc, e) => ({
    bounty: acc.bounty + e.bounty,
    fee: acc.fee + e.fee,
    vestingAda: acc.vestingAda + e.vestingAda,
    net: acc.net + e.net,
  }));
}

/** Earnings in a line: "net 5.31 ada (bounty 28.3, fee 1.6, vesting outputs 21.39)". */
export function describeEarnings(e: ClaimEarnings): string {
  return (
    `net ${formatAda(e.net)} ada (bounty ${formatAda(e.bounty)}, fee ${formatAda(e.fee)}, ` +
    `vesting outputs ${formatAda(e.vestingAda)})`
  );
}

/**
 * Did the round leave something undone that it answers for: a claim that
 * failed, a root that is not the file's, or a leaf left open for no other
 * reason than earning too little or a race?
 */
export function roundFailed(report: RoundReport): boolean {
  return report.files.some((f) => {
    const excused = new Set([
      ...(f.skipped ?? []).map((s) => s.shard),
      ...(report.lost ?? []).filter((l) => l.path === f.path).map((l) => l.shard),
    ]);
    return f.errors.length > 0 || f.mismatched.length > 0 || f.open.some((o) => !excused.has(o.shard));
  });
}

/** What a round left, one line per finding; nothing for a file that is paid in full. */
export function describeRound(report: RoundReport): string[] {
  const lines: string[] = [];
  for (const file of report.files) {
    const say = (text: string) => lines.push(`${file.path}: ${text}`);
    const skipped = new Map((file.skipped ?? []).map((s) => [s.shard, s]));
    for (const error of file.errors) say(`failed: ${error}`);
    for (const o of file.open) {
      const s = skipped.get(o.shard);
      say(
        s === undefined
          ? `shard ${o.shard}: ${o.leaves} leaf(s) to claim`
          : `shard ${o.shard}: ${o.leaves} leaf(s) left: a claim of ${s.leaves} would net ${formatAda(s.net)} ada, ` +
              `below the minimum of ${formatAda(s.minNet)}`,
      );
    }
    for (const w of file.waiting) {
      say(`shard ${w.shard}: ${w.leaves} leaf(s), claims open at ${new Date(w.claimableAt).toISOString()}`);
    }
    if (file.mismatched.length > 0) {
      say(`shard ${file.mismatched.join(", ")}: the root on chain is not this file's, so nothing is claimed`);
    }
    if (file.absent.length > 0) say(`shard ${file.absent.join(", ")}: not on chain`);
  }
  return lines;
}

/** The shortest pause between rounds, unless `every` is shorter still. */
export const MIN_PAUSE = 10_000;

/**
 * How long to pause after a round that ended at `now` (the clock's time, POSIX
 * ms): `every`, or less when a shard the round saw waiting opens sooner.
 */
export function pauseAfter(report: RoundReport, now: number, every: number): number {
  const opens = report.files.flatMap((f) => f.waiting.map((w) => w.claimableAt));
  if (opens.length === 0) return every;
  return Math.min(every, Math.max(MIN_PAUSE, Math.min(...opens) - now));
}

/** `epoch-3.json` as `epoch-post` writes it, or the same with a prefix, as a published copy may have. */
const EPOCH_FILE_NAME = /epoch-\d+\.json$/;

/**
 * The epoch files at `paths`: each path is a file, or a folder searched all
 * the way down for files named like epoch files. A path, folder or file that
 * cannot be read is listed in `problems`, and the rest are returned, by
 * campaign and epoch.
 */
export function epochFiles(paths: string[]): { files: EpochFile[]; problems: { path: string; problem: string }[] } {
  const found = new Set<string>();
  const problems: { path: string; problem: string }[] = [];
  const fail = (path: string, err: unknown) =>
    problems.push({ path, problem: err instanceof Error ? err.message : String(err) });
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      fail(dir, err);
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && EPOCH_FILE_NAME.test(entry.name)) found.add(path);
    }
  };
  for (const path of paths) {
    let folder;
    try {
      folder = statSync(path).isDirectory();
    } catch (err) {
      fail(path, err);
      continue;
    }
    if (folder) walk(path);
    else found.add(path);
  }
  const files: EpochFile[] = [];
  for (const path of found) {
    try {
      files.push({ path, epoch: epochFromJson(readFileSync(path, "utf-8")) });
    } catch (err) {
      fail(path, err);
    }
  }
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  files.sort(
    (a, b) => order(a.epoch.campaign, b.epoch.campaign) || a.epoch.epoch - b.epoch.epoch || order(a.path, b.path),
  );
  return { files, problems };
}

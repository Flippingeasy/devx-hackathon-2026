import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { BuiltTx } from "@meshsdk/core";

import { isClaimed } from "./engine/bits.js";
import type { ShardClaims, ShardUtxo } from "./engine/builders.js";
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
};

/** One claim transaction a round submitted. */
export type Claimed = {
  path: string;
  campaign: string;
  epoch: number;
  shard: number;
  leaves: number;
  txHash: string;
};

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
};

/** What one round did, and what it left. */
export type RoundReport = {
  /** One entry per transaction submitted, in order. */
  claims: Claimed[];
  /** One entry per epoch file, in the order given. */
  files: FileReport[];
};

export type KeeperOptions = {
  engine: KeeperEngine;
  /**
   * Sign and submit a claim, and return its hash once the engine's address
   * shows the result: the next read must see the shard as the claim left it.
   */
  submit: (built: BuiltTx) => Promise<string>;
  /** Most leaves in one transaction. */
  batch: number;
  /** Read and report only: nothing is built or submitted. */
  dryRun?: boolean;
  /** Called after each claim, before the next is built. */
  onClaim?: (claim: Claimed) => void;
};

/**
 * One round: claim every open leaf of every file, at most `batch` leaves of
 * one shard per transaction. A shard whose claim fails (it is refused, or
 * someone else spent the shard first) is reported and left for the next
 * round, which reads the chain again; the other shards and files go on.
 */
export async function keeperRound(files: EpochFile[], options: KeeperOptions): Promise<RoundReport> {
  const { engine, submit, batch, dryRun = false, onClaim } = options;
  if (!Number.isInteger(batch) || batch < 1) throw new Error("A batch holds at least one leaf");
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

  const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
  for (const { path, epoch } of files) {
    const campaign = epoch.campaign.toLowerCase();
    const errors: string[] = [];
    // Shards whose claim failed in this round: not tried again until the next.
    const failed = new Set<number>();
    let work: EpochWork = { open: [], waiting: [], mismatched: [], absent: [] };
    try {
      work = epochWork(epoch, await shardsOf(campaign), now);
      // No more transactions than the file's leaves could fill: were the chain
      // to go on showing a claimed leaf as open, the round would still end.
      let left = dryRun ? 0 : epoch.shards.reduce((n, s) => n + Math.ceil(s.leaves.length / batch), 0);
      for (; left > 0; left -= 1) {
        const next = work.open.find((c) => !failed.has(c.shard.datum.shard));
        if (next === undefined) break;
        const shard = next.shard.datum.shard;
        const some = next.items.slice(0, batch);
        try {
          const txHash = await submit(await engine.claim([{ shard: next.shard, items: some }]));
          const claimed = { path, campaign, epoch: epoch.epoch, shard, leaves: some.length, txHash };
          report.claims.push(claimed);
          onClaim?.(claimed);
        } catch (err) {
          failed.add(shard);
          errors.push(`shard ${shard}: ${message(err)}`);
        }
        // The claim spent the shard's UTxO, or something else did: read the campaign again.
        live.delete(campaign);
        work = epochWork(epoch, await shardsOf(campaign), now);
      }
    } catch (err) {
      // The campaign's shards could not be read: nothing is known of this file.
      work = { open: [], waiting: [], mismatched: [], absent: [] };
      errors.push(message(err));
    }
    report.files.push({
      path,
      open: work.open.map((c) => ({ shard: c.shard.datum.shard, leaves: c.items.length })),
      waiting: work.waiting,
      mismatched: work.mismatched,
      absent: work.absent,
      errors,
    });
  }
  return report;
}

/** What a round left, one line per finding; nothing for a file that is paid in full. */
export function describeRound(report: RoundReport): string[] {
  const lines: string[] = [];
  for (const file of report.files) {
    const say = (text: string) => lines.push(`${file.path}: ${text}`);
    for (const error of file.errors) say(`failed: ${error}`);
    for (const o of file.open) say(`shard ${o.shard}: ${o.leaves} leaf(s) to claim`);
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

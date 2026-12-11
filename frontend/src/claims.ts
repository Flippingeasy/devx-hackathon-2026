// Matching epoch files against the shards on chain: does a file's shard match
// the root posted for it, what is the state of each leaf a beneficiary owns,
// and which leaves go into the next claim transaction. The Merkle tree, proof
// check and bitmap are the off-chain library's.

import { buildTree, type ClaimItem, isClaimed, verify } from "devx-hackathon-2026-off-chain";

import type { CampaignView, ShardView } from "./engine-state";
import type { EpochFile, EpochLeaf, EpochShard } from "./epochs";
import { type Credential, sameCredential } from "./plutus";

/** Most leaves one claim transaction holds: with the engine script by reference, and without. */
export const MAX_CLAIMS_WITH_REFERENCE = 16;
export const MAX_CLAIMS_INLINE = 8;

export function shardKey(campaign: string, epoch: number, shard: number): string {
  return `${campaign}:${epoch}:${shard}`;
}

export function indexShards(shards: ShardView[]): Map<string, ShardView> {
  return new Map(shards.map((s) => [shardKey(s.datum.campaign, s.datum.epoch, s.datum.shard), s]));
}

export type ShardCheck =
  /** No shard on chain for it: not posted yet, vetoed, or reclaimed after the deadline. */
  | { status: "missing" }
  /** The root or total on chain differ from the file's. */
  | { status: "mismatch"; onChain: ShardView }
  /** The file holds every leaf, and they hash to the root and total on chain. */
  | { status: "verified"; onChain: ShardView }
  /** The file holds every leaf, but they do not hash to the root on chain. */
  | { status: "corrupt"; onChain: ShardView }
  /** The root matches, but the file holds only some leaves; each is checked by its proof. */
  | { status: "partial"; onChain: ShardView };

export function checkShard(file: EpochFile, shard: EpochShard, onChain: Map<string, ShardView>): ShardCheck {
  const found = onChain.get(shardKey(file.campaign, file.epoch, shard.shard));
  if (!found) return { status: "missing" };
  if (found.datum.root !== shard.root || found.datum.total !== shard.total) {
    return { status: "mismatch", onChain: found };
  }
  const ordered = [...shard.leaves].sort((a, b) => a.index - b.index);
  const complete =
    ordered.length === found.datum.leaves && ordered.every((leaf, position) => leaf.index === position);
  if (!complete) return { status: "partial", onChain: found };
  try {
    const tree = buildTree(ordered);
    return tree.root === found.datum.root && tree.total === found.datum.total
      ? { status: "verified", onChain: found }
      : { status: "corrupt", onChain: found };
  } catch {
    return { status: "corrupt", onChain: found };
  }
}

export type LeafStatus =
  | "claimable"
  | "claimed"
  | "challenge"
  | "expired"
  | "missing"
  | "mismatch"
  | "invalid"
  | "zero";

export type LeafRow = {
  /** campaign:epoch:shard:index, unique across files. */
  key: string;
  campaign: string;
  epoch: number;
  shard: number;
  leaf: EpochLeaf;
  status: LeafStatus;
  onChain: ShardView | null;
};

/** Is the leaf's bit set? */
function claimed(shard: ShardView, index: number): boolean {
  return isClaimed(shard.datum.claimed, index);
}

/**
 * An epoch file names the terms it was computed under; a campaign commits to
 * its terms on chain. When both are known and differ, the file was not made
 * under this campaign's terms. Null otherwise.
 */
export function termsMismatch(
  file: EpochFile,
  campaigns: CampaignView[],
): { file: string; campaign: string } | null {
  const onChain = campaigns.find((c) => c.id === file.campaign)?.datum?.terms;
  if (file.terms === undefined || onChain === undefined || file.terms === onChain.toLowerCase()) return null;
  return { file: file.terms, campaign: onChain.toLowerCase() };
}

function leafStatus(leaf: EpochLeaf, check: ShardCheck, now: number): LeafStatus {
  if (check.status === "missing") return "missing";
  if (check.status === "mismatch") return "mismatch";
  const d = check.onChain.datum;
  if (leaf.index >= d.leaves || !verify(d.root, d.total, leaf, leaf.proof)) return "invalid";
  if (claimed(check.onChain, leaf.index)) return "claimed";
  if (leaf.amount === 0n) return "zero";
  if (now < d.claimableAt) return "challenge";
  if (now >= d.claimDeadline) return "expired";
  return "claimable";
}

/**
 * The leaves of `beneficiaries` across the files, each once, with their state
 * at `now`. `check` may supply shard checks computed earlier.
 */
export function leafRows(
  files: EpochFile[],
  onChain: Map<string, ShardView>,
  beneficiaries: Credential[],
  now: number,
  check: (file: EpochFile, shard: EpochShard) => ShardCheck = (file, shard) => checkShard(file, shard, onChain),
): LeafRow[] {
  const rows = new Map<string, LeafRow>();
  for (const file of files) {
    for (const shard of file.shards) {
      const mine = shard.leaves.filter((leaf) => beneficiaries.some((b) => sameCredential(b, leaf.beneficiary)));
      if (mine.length === 0) continue;
      const shardCheck = check(file, shard);
      for (const leaf of mine) {
        const key = `${shardKey(file.campaign, file.epoch, shard.shard)}:${leaf.index}`;
        if (rows.has(key)) continue;
        rows.set(key, {
          key,
          campaign: file.campaign,
          epoch: file.epoch,
          shard: shard.shard,
          leaf,
          status: leafStatus(leaf, shardCheck, now),
          onChain: shardCheck.status === "missing" ? null : shardCheck.onChain,
        });
      }
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      a.campaign.localeCompare(b.campaign) || b.epoch - a.epoch || a.shard - b.shard || a.leaf.index - b.leaf.index,
  );
}

/** One claim transaction: the leaves of one shard, in index order. */
export type ClaimBatch = {
  shard: ShardView;
  items: ClaimItem[];
  /** The rows these items come from. */
  keys: string[];
};

/**
 * The next claim transaction for `rows`, read against the shards on chain now:
 * up to `max` leaves of the first shard that still has unclaimed ones. Rows
 * whose shard is gone or whose leaf is already claimed are returned in `done`.
 */
export function nextBatch(
  rows: LeafRow[],
  onChain: Map<string, ShardView>,
  max: number,
): { batch: ClaimBatch | null; done: string[] } {
  const done: string[] = [];
  const byShard = new Map<string, { shard: ShardView; rows: LeafRow[] }>();
  for (const row of rows) {
    const shard = onChain.get(shardKey(row.campaign, row.epoch, row.shard));
    if (!shard || row.leaf.index >= shard.datum.leaves || claimed(shard, row.leaf.index)) {
      done.push(row.key);
      continue;
    }
    const key = `${shard.utxo.input.txHash}#${shard.utxo.input.outputIndex}`;
    const group = byShard.get(key) ?? { shard, rows: [] };
    group.rows.push(row);
    byShard.set(key, group);
  }
  const first = byShard.values().next().value;
  if (!first) return { batch: null, done };
  const chosen = [...first.rows].sort((a, b) => a.leaf.index - b.leaf.index).slice(0, Math.max(1, max));
  return {
    batch: {
      shard: first.shard,
      items: chosen.map((row) => ({
        index: row.leaf.index,
        beneficiary: row.leaf.beneficiary,
        amount: row.leaf.amount,
        proof: row.leaf.proof,
      })),
      keys: chosen.map((row) => row.key),
    },
    done,
  };
}

/** How many transactions `rows` take, at most `max` leaves each and one shard per transaction. */
export function batchCount(rows: LeafRow[], max: number): number {
  const perShard = new Map<string, number>();
  for (const row of rows) {
    const key = shardKey(row.campaign, row.epoch, row.shard);
    perShard.set(key, (perShard.get(key) ?? 0) + 1);
  }
  return [...perShard.values()].reduce((sum, n) => sum + Math.ceil(n / Math.max(1, max)), 0);
}

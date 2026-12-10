// Matching epoch files against the shards on chain: does a file's shard match
// the root posted for it, and what is the state of each leaf a beneficiary owns.

import { isClaimed } from "./bits";
import type { ShardClaim } from "./engine";
import type { ShardView } from "./engine-state";
import type { EpochFile, EpochLeaf, EpochShard } from "./epochs";
import { rootOf, verifyLeaf } from "./merkle";
import { type Credential, sameCredential } from "./plutus";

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
    const root = rootOf(ordered);
    return root.hash === found.datum.root && root.sum === found.datum.total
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

function leafStatus(leaf: EpochLeaf, check: ShardCheck, now: number): LeafStatus {
  if (check.status === "missing") return "missing";
  if (check.status === "mismatch") return "mismatch";
  const d = check.onChain.datum;
  if (leaf.index >= d.leaves || !verifyLeaf({ hash: d.root, sum: d.total }, leaf, leaf.proof)) return "invalid";
  if (isClaimed(d.claimed, leaf.index)) return "claimed";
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

/** Group claimable rows by shard, leaves in index order, for one claim transaction. */
export function claimRequest(rows: LeafRow[]): ShardClaim[] {
  const byShard = new Map<string, ShardClaim>();
  for (const row of rows) {
    if (row.status !== "claimable" || !row.onChain) continue;
    const key = `${row.onChain.utxo.input.txHash}#${row.onChain.utxo.input.outputIndex}`;
    const group = byShard.get(key) ?? { utxo: row.onChain.utxo, datum: row.onChain.datum, items: [] };
    group.items.push({
      index: row.leaf.index,
      beneficiary: row.leaf.beneficiary,
      amount: row.leaf.amount,
      proof: row.leaf.proof,
    });
    byShard.set(key, group);
  }
  for (const group of byShard.values()) group.items.sort((a, b) => a.index - b.index);
  return [...byShard.values()];
}

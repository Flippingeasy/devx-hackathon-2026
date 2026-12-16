import { parseFixed } from "./cli-args.js";
import { formatAda, shardBounty } from "./engine/bounty.js";
import type { CampaignUtxo, ShardUtxo } from "./engine/builders.js";
import { decimal, type Epoch } from "./engine/rewards.js";
import type { Terms } from "./engine/terms.js";

// What `report` prints for a campaign: spend against qualifying balance-days
// (spec/campaign-engine.md, "Off-chain loop", step 6). Every amount is a
// tracked one, read from datums and epoch files, never from an output's value:
// with an ada reward an output also holds its min-ada as a deposit, which is
// not budget, allocation or reward.

/** One epoch of a campaign. */
export type EpochSummary = {
  epoch: number;
  /** What the epoch committed: its file's total, else the total of its shards still on chain. */
  allocated: bigint;
  /** Paid out of the shards still on chain: Σ (total − remaining). */
  claimed: bigint;
  /** Still unclaimed in the shards on chain: Σ remaining. */
  remaining: bigint;
  /** Shards the epoch file lists that are no longer on chain: vetoed or reclaimed. */
  closedShards: number;
  /** Qualifying balance-days, when the epoch file records them. */
  balanceDays?: string;
};

export type CampaignSummary = {
  id: string;
  /** Whether the campaign UTxO is still on chain. */
  open: boolean;
  /** The reward asset: "lovelace", POLICY.NAME, or "units" when nothing on chain says. */
  reward: string;
  /**
   * The hash of the terms the campaign commits to: from its datum while it is
   * open, else as its epoch files record it.
   */
  terms?: string;
  /** The campaign's unallocated budget, while it is open. */
  unallocated?: bigint;
  nextEpoch?: number;
  claimDeadline?: number;
  /** The campaign's bounty, when it pays one, in lovelace. */
  bounty?: {
    amount: bigint;
    batch: number;
    /** The smallest leaf that counts, in reward units. */
    minLeaf: bigint;
    /** Not yet given to a shard, while the campaign is open. */
    unallocated?: bigint;
    /** Still held by the shards on chain. */
    left: bigint;
    /** Earned by claims on the shards on chain. */
    earned: bigint;
  };
  epochs: EpochSummary[];
  allocated: bigint;
  claimed: bigint;
  remaining: bigint;
  /** Σ qualifying balance-days over the epoch files that record them, in thousandths. */
  balanceDaysMilli: bigint;
};

/** Sum the tracked amounts of a campaign, its live shards and its epoch files. */
export function summarizeCampaign(
  id: string,
  campaign: CampaignUtxo | undefined,
  live: ShardUtxo[],
  epochs: Epoch[],
): CampaignSummary {
  const datum = campaign?.datum ?? live[0]?.datum;
  const reward =
    datum === undefined
      ? "units"
      : datum.rewardPolicy === ""
        ? "lovelace"
        : `${datum.rewardPolicy}.${datum.rewardName}`;
  const numbers = [...new Set([...epochs.map((e) => e.epoch), ...live.map((s) => s.datum.epoch)])].sort(
    (a, b) => a - b,
  );
  const summaries = numbers.map((n): EpochSummary => {
    const file = epochs.find((e) => e.epoch === n);
    const shards = live.filter((s) => s.datum.epoch === n);
    const liveTotal = shards.reduce((acc, s) => acc + s.datum.total, 0n);
    const remaining = shards.reduce((acc, s) => acc + s.datum.remaining, 0n);
    return {
      epoch: n,
      allocated: file?.total ?? liveTotal,
      claimed: liveTotal - remaining,
      remaining,
      closedShards: file ? Math.max(file.shards.length - shards.length, 0) : 0,
      ...(file?.balanceDays !== undefined && { balanceDays: file.balanceDays }),
    };
  });
  const sum = (pick: (e: EpochSummary) => bigint) => summaries.reduce((acc, e) => acc + pick(e), 0n);
  const left = live.reduce((acc, s) => acc + s.datum.bountyLeft, 0n);
  const given = live.reduce((acc, s) => acc + shardBounty(s.datum.bounty, s.datum.bountyBatch, s.datum.leaves), 0n);
  const terms = campaign?.datum.terms ?? epochs.find((e) => e.terms !== undefined)?.terms;
  return {
    id,
    open: campaign !== undefined,
    reward,
    ...(terms !== undefined && { terms }),
    ...(campaign && {
      unallocated: campaign.datum.budget,
      nextEpoch: campaign.datum.nextEpoch,
      claimDeadline: campaign.datum.claimDeadline,
    }),
    ...(datum !== undefined &&
      datum.bounty > 0n && {
        bounty: {
          amount: datum.bounty,
          batch: datum.bountyBatch,
          minLeaf: datum.minLeaf,
          ...(campaign && { unallocated: campaign.datum.bountyBudget }),
          left,
          earned: given - left,
        },
      }),
    epochs: summaries,
    allocated: sum((e) => e.allocated),
    claimed: sum((e) => e.claimed),
    remaining: sum((e) => e.remaining),
    balanceDaysMilli: summaries.reduce(
      (acc, e) => acc + (e.balanceDays === undefined ? 0n : parseFixed(e.balanceDays)),
      0n,
    ),
  };
}

/** How terms read in a line: what qualifies, the least that is paid, and what never qualifies. */
export function describeTerms(terms: Terms): string {
  const excluded = terms.exclude.length === 0 ? "" : `, ${terms.exclude.length} credential(s) excluded`;
  const cadence =
    terms.epoch !== undefined || terms.snapshots !== undefined
      ? ` (epochs of ${terms.epoch ?? "?"}, snapshots every ${terms.snapshots ?? "?"})`
      : "";
  const minimum = terms.version === 2 ? `, no reward below ${terms.minReward}` : "";
  return `"${terms.name}": pro-rata to balance × time of ${terms.asset}${minimum}${excluded}${cadence}`;
}

/**
 * The summary as the lines `report` prints; with `terms`, the terms file whose
 * hash the caller has checked against `s.terms`.
 */
export function formatCampaignSummary(s: CampaignSummary, terms?: Terms): string[] {
  const lines = [`Campaign ${s.id}${s.open ? "" : " (closed)"}`, `  reward:          ${s.reward}`];
  if (s.terms !== undefined) lines.push(`  terms:           ${s.terms}`);
  if (terms !== undefined) lines.push(`                   ${describeTerms(terms)}`);
  if (s.unallocated !== undefined) lines.push(`  unallocated:     ${s.unallocated}`);
  if (s.bounty !== undefined) {
    const b = s.bounty;
    const least = b.minLeaf > 1n ? ` of at least ${b.minLeaf}` : "";
    lines.push(`  bounty:          ${formatAda(b.amount)} ada for every ${b.batch} leaves${least} of a shard, or its last ones`);
    if (b.unallocated !== undefined) lines.push(`  bounty budget:   ${formatAda(b.unallocated)} ada not yet given to a shard`);
    lines.push(`  bounties:        ${formatAda(b.earned)} ada earned, ${formatAda(b.left)} ada left (shards still on chain)`);
  }
  if (s.nextEpoch !== undefined) lines.push(`  next epoch:      ${s.nextEpoch}`);
  if (s.claimDeadline !== undefined) {
    lines.push(`  claim deadline:  ${new Date(s.claimDeadline).toISOString()}`);
  }
  for (const e of s.epochs) {
    lines.push(
      `  epoch ${e.epoch}: allocated ${e.allocated}, claimed ${e.claimed}, remaining ${e.remaining}` +
        (e.closedShards > 0 ? ` (${e.closedShards} shard(s) vetoed or reclaimed)` : "") +
        (e.balanceDays !== undefined ? `, ${e.balanceDays} balance-days` : ""),
    );
  }
  lines.push(`  allocated:       ${s.allocated}`);
  lines.push(`  claimed:         ${s.claimed} (from shards still on chain)`);
  lines.push(`  remaining:       ${s.remaining}`);
  if (s.balanceDaysMilli > 0n) {
    lines.push(`  balance-days:    ${decimal(s.balanceDaysMilli, 1000n)}`);
    lines.push(`  per balance-day: ${decimal(s.allocated * 1000n, s.balanceDaysMilli)}`);
  }
  return lines;
}

import type { Utxo } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { CampaignUtxo, ShardUtxo } from "./engine/builders.js";
import type { CampaignDatum, ShardDatum } from "./engine/data.js";
import { buildEpoch } from "./engine/rewards.js";
import type { Terms } from "./engine/terms.js";
import { formatCampaignSummary, summarizeCampaign } from "./report.js";

// Offline: `report` sums tracked amounts. With an ada reward every engine
// output also holds its min-ada as a deposit; none of it may show up as
// budget, allocation, claim or remainder.

const ID = "0f".repeat(28);
const DEPOSIT = 1_400_000n;
const OWNER = { payment: { kind: "key", hash: "0a".repeat(28) }, stake: null } as const;
const ADA = 1_000_000n;

const utxo = (lovelace: bigint, n: number): Utxo =>
  ({ txHash: n.toString(16).padStart(64, "0"), outputIndex: 0, address: "addr_test1", value: { lovelace } }) as Utxo;

const campaignDatum: CampaignDatum = {
  id: ID,
  owner: OWNER,
  operator: OWNER.payment,
  rewardPolicy: "",
  rewardName: "",
  terms: "7e".repeat(32),
  budget: 80n * ADA,
  window: 60_000,
  vestDuration: 60_000,
  recoveryGrace: 60_000,
  claimDeadline: 1_800_000_000_000,
  nextEpoch: 1,
  bounty: 0n,
  bountyBatch: 1,
  bountyBudget: 0n,
  minLeaf: 1n,
};
const campaign: CampaignUtxo = { utxo: utxo(campaignDatum.budget + DEPOSIT, 1), datum: campaignDatum };

// Epoch 0: five rewards over two shards (2+3+4 and 5+6 ADA); 300 balance-days.
const epoch = buildEpoch({
  campaign: ID,
  epoch: 0,
  maxLeaves: 3,
  balanceDays: "300.000",
  allocations: [2n, 3n, 4n, 5n, 6n].map((amount, i) => ({
    beneficiary: { kind: "key" as const, hash: (i + 1).toString(16).padStart(56, "0") },
    amount: amount * ADA,
  })),
});

// Shard 0 is on chain with 2 + 3 ADA claimed; shard 1 was vetoed.
const shard0: ShardDatum = {
  campaign: ID,
  epoch: 0,
  shard: 0,
  root: epoch.shards[0]!.root,
  total: 9n * ADA,
  remaining: 4n * ADA,
  leaves: 3,
  claimed: "c0",
  claimableAt: 1_700_000_000_000,
  claimDeadline: campaignDatum.claimDeadline,
  owner: OWNER,
  rewardPolicy: "",
  rewardName: "",
  vestStart: 1_700_000_000_000,
  vestEnd: 1_700_000_060_000,
  recoveryTime: 1_700_000_120_000,
  bounty: 0n,
  bountyBatch: 1,
  bountyLeft: 0n,
  minLeaf: 1n,
};
const live: ShardUtxo[] = [{ utxo: utxo(shard0.remaining + DEPOSIT, 2), datum: shard0 }];

describe("report", () => {
  it("reports tracked amounts, not the lovelace outputs hold", () => {
    const summary = summarizeCampaign(ID, campaign, live, [epoch]);
    expect(summary).toMatchObject({
      open: true,
      reward: "lovelace",
      unallocated: 80n * ADA,
      allocated: 20n * ADA,
      claimed: 5n * ADA,
      remaining: 4n * ADA,
      balanceDaysMilli: 300_000n,
    });
    expect(summary.epochs).toEqual([
      { epoch: 0, allocated: 20n * ADA, claimed: 5n * ADA, remaining: 4n * ADA, closedShards: 1, balanceDays: "300.000" },
    ]);
    const lines = formatCampaignSummary(summary);
    expect(lines).toContain("  unallocated:     80000000");
    expect(lines).toContain(
      "  epoch 0: allocated 20000000, claimed 5000000, remaining 4000000 (1 shard(s) vetoed or reclaimed), 300.000 balance-days",
    );
    expect(lines).toContain("  per balance-day: 66666.666");
  });

  it("shows the terms the campaign commits to, and the terms themselves when given", () => {
    const summary = summarizeCampaign(ID, campaign, live, [epoch]);
    expect(summary.terms).toBe("7e".repeat(32));
    expect(formatCampaignSummary(summary)).toContain(`  terms:           ${"7e".repeat(32)}`);
    const terms: Terms = {
      version: 1,
      name: "DEMO-LP holders",
      asset: `${"ab".repeat(28)}.44454d4f2d4c50`,
      exclude: [{ kind: "script", hash: "c3".repeat(28) }],
      weight: "balance-time",
      epoch: "1d",
      snapshots: "1h",
    };
    expect(formatCampaignSummary(summary, terms)).toContain(
      `                   "DEMO-LP holders": pro-rata to balance × time of ${terms.asset}, ` +
        "1 credential(s) excluded (epochs of 1d, snapshots every 1h)",
    );
    // A closed campaign's terms come from its epoch files.
    expect(summarizeCampaign(ID, undefined, [], [{ ...epoch, terms: "8e".repeat(32) }]).terms).toBe("8e".repeat(32));
  });

  it("reports a closed campaign from its shards and epoch files", () => {
    const summary = summarizeCampaign(ID, undefined, live, [epoch]);
    expect(summary).toMatchObject({ open: false, reward: "lovelace", remaining: 4n * ADA });
    expect(summary.unallocated).toBeUndefined();
    expect(formatCampaignSummary(summary)[0]).toBe(`Campaign ${ID} (closed)`);
    expect(summarizeCampaign(ID, undefined, [], []).reward).toBe("units");
  });

  it("shows a campaign's bounty when it pays one, and nothing of it when it does not", () => {
    expect(summarizeCampaign(ID, campaign, live, [epoch]).bounty).toBeUndefined();
    expect(formatCampaignSummary(summarizeCampaign(ID, campaign, live, [epoch])).join()).not.toMatch(/bount/);
    const bounty = { bounty: 7n * ADA, bountyBatch: 2 };
    // Three leaves offer two bounties; one was earned.
    const summary = summarizeCampaign(
      ID,
      { ...campaign, datum: { ...campaignDatum, ...bounty, bountyBudget: 30n * ADA } },
      [{ ...live[0]!, datum: { ...shard0, ...bounty, bountyLeft: 7n * ADA } }],
      [epoch],
    );
    expect(summary.bounty).toEqual({ amount: 7n * ADA, batch: 2, minLeaf: 1n, unallocated: 30n * ADA, left: 7n * ADA, earned: 7n * ADA });
    const lines = formatCampaignSummary(summary);
    expect(lines).toContain("  bounty:          7 ada for every 2 leaves of a shard, or its last ones");
    const least = { ...summary, bounty: { ...summary.bounty!, minLeaf: 2n * ADA } };
    expect(formatCampaignSummary(least)).toContain(
      "  bounty:          7 ada for every 2 leaves of at least 2000000 of a shard, or its last ones",
    );
    expect(lines).toContain("  bounty budget:   30 ada not yet given to a shard");
    expect(lines).toContain("  bounties:        7 ada earned, 7 ada left (shards still on chain)");
  });
});

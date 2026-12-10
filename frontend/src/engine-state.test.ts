import { describe, expect, it } from "vitest";

import { decodeEngineDatum, type ShardDatum } from "./datum";
import { feeOn, groupEngineUtxos, shardPhase } from "./engine-state";
import {
  campaignCbor,
  CAMPAIGN_ID,
  ENGINE_HASH,
  NFT_UNIT,
  REWARD_UNIT,
  SHARD_UNIT,
  shardCbor,
  utxo,
} from "./testing";

const tx = (n: number) => n.toString(16).padStart(64, "0");

describe("grouping the engine address", () => {
  it("keeps genuine campaigns and shards, and reconciles them", () => {
    const snapshot = groupEngineUtxos(
      [
        utxo(tx(1), 0, { lovelace: 2_000_000n, [NFT_UNIT]: 1n, [REWARD_UNIT]: 700n }, campaignCbor({ budget: 700n })),
        utxo(tx(2), 1, { lovelace: 2_000_000n, [SHARD_UNIT]: 1n, [REWARD_UNIT]: 1008n }, shardCbor({ epoch: 0 })),
        utxo(
          tx(3),
          1,
          { lovelace: 2_000_000n, [SHARD_UNIT]: 1n, [REWARD_UNIT]: 300n },
          shardCbor({ epoch: 1, total: 500n, remaining: 300n, leaves: 9, claimed: "8080" }),
        ),
      ],
      ENGINE_HASH,
    );
    expect(snapshot.ignored).toBe(0);
    expect(snapshot.campaigns).toHaveLength(1);
    const [campaign] = snapshot.campaigns;
    expect(campaign.id).toBe(CAMPAIGN_ID);
    expect(campaign.shards.map((s) => s.datum.epoch)).toEqual([1, 0]);
    expect(campaign.ledger).toEqual({
      unallocated: 700n,
      allocated: 1508n,
      claimed: 200n,
      inShards: 1308n,
      funded: 2208n,
      owed: 2008n,
      held: 2008n,
    });
    expect([campaign.claimedLeaves, campaign.totalLeaves]).toEqual([2, 14]);
  });

  it("ignores UTxOs without their engine token, or without an engine datum", () => {
    const snapshot = groupEngineUtxos(
      [
        utxo(tx(1), 0, { lovelace: 2_000_000n, [REWARD_UNIT]: 700n }, campaignCbor()),
        utxo(tx(2), 0, { lovelace: 2_000_000n, [REWARD_UNIT]: 1008n }, shardCbor()),
        utxo(tx(3), 0, { lovelace: 2_000_000n }, "d87980"),
        utxo(tx(4), 0, { lovelace: 2_000_000n }),
      ],
      ENGINE_HASH,
    );
    expect(snapshot.campaigns).toHaveLength(0);
    expect(snapshot.ignored).toBe(4);
  });

  it("shows a closed campaign through its remaining shards", () => {
    const snapshot = groupEngineUtxos(
      [utxo(tx(2), 1, { lovelace: 2_000_000n, [SHARD_UNIT]: 1n, [REWARD_UNIT]: 1008n }, shardCbor())],
      ENGINE_HASH,
    );
    const [campaign] = snapshot.campaigns;
    expect(campaign.datum).toBeNull();
    expect(campaign.ledger.unallocated).toBe(0n);
    expect(campaign.ledger.owed).toBe(1008n);
  });
});

describe("shard phases and fees", () => {
  const shard = (decodeEngineDatum(shardCbor({ claimableAt: 1000, claimDeadline: 2000 })) as { datum: ShardDatum })
    .datum;

  it("moves from the challenge window to open to past the deadline", () => {
    expect(shardPhase(shard, 999)).toBe("challenge");
    expect(shardPhase(shard, 1000)).toBe("open");
    expect(shardPhase(shard, 2000)).toBe("expired");
  });

  it("rounds the fee down, as the validator does", () => {
    expect(feeOn(1_000_000n, 50n)).toBe(5_000n);
    expect(feeOn(199n, 50n)).toBe(0n);
  });
});

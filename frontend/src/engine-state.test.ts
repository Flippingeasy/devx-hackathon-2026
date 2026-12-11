import { describe, expect, it } from "vitest";

import { groupEngineUtxos, shardPhase } from "./engine-state";
import {
  campaignCbor,
  CAMPAIGN_ID,
  ENGINE_HASH,
  NFT_UNIT,
  REWARD_UNIT,
  SHARD_UNIT,
  shardCbor,
  shardDatum,
  TERMS_HASH,
  utxo,
} from "./testing";

const tx = (n: number) => n.toString(16).padStart(64, "0");

describe("grouping the engine address", () => {
  it("keeps genuine campaigns and shards, and reconciles a token reward", () => {
    const snapshot = groupEngineUtxos(
      [
        utxo(tx(1), 0, { lovelace: 2_000_000n, [NFT_UNIT]: 1n, [REWARD_UNIT]: 700n }, campaignCbor({ budget: 700n })),
        utxo(tx(2), 1, { lovelace: 2_000_000n, [SHARD_UNIT]: 1n, [REWARD_UNIT]: 1008n }, shardCbor({ epoch: 0 })),
        utxo(
          tx(3),
          1,
          { lovelace: 1_500_000n, [SHARD_UNIT]: 1n, [REWARD_UNIT]: 300n },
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
      covered: true,
      // A token reward: every lovelace in the UTxOs is deposit.
      deposit: 5_500_000n,
    });
    expect([campaign.claimedLeaves, campaign.totalLeaves]).toEqual([2, 14]);
  });

  it("counts an ada reward's min-ada as a deposit, apart from the tracked amounts", () => {
    const ada = { rewardPolicy: "", rewardName: "" };
    const snapshot = groupEngineUtxos(
      [
        utxo(tx(1), 0, { lovelace: 51_200_000n, [NFT_UNIT]: 1n }, campaignCbor({ ...ada, budget: 50_000_000n })),
        utxo(
          tx(2),
          1,
          { lovelace: 11_300_000n, [SHARD_UNIT]: 1n },
          shardCbor({ ...ada, total: 10_000_000n, remaining: 10_000_000n }),
        ),
      ],
      ENGINE_HASH,
    );
    const { ledger } = snapshot.campaigns[0];
    expect(ledger.owed).toBe(60_000_000n);
    expect(ledger.held).toBe(62_500_000n);
    expect(ledger.covered).toBe(true);
    expect(ledger.deposit).toBe(2_500_000n);
  });

  it("flags UTxOs that hold less than their datums track", () => {
    const snapshot = groupEngineUtxos(
      [utxo(tx(2), 1, { lovelace: 2_000_000n, [SHARD_UNIT]: 1n, [REWARD_UNIT]: 1000n }, shardCbor())],
      ENGINE_HASH,
    );
    expect(snapshot.campaigns[0].ledger.covered).toBe(false);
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
    expect(snapshot.referenceScript).toBe(false);
  });

  it("tells the engine's reference script apart from other UTxOs without a datum", () => {
    const utxos = [utxo(tx(5), 0, { lovelace: 20_000_000n }), utxo(tx(6), 0, { lovelace: 2_000_000n })];
    const named = groupEngineUtxos(utxos, ENGINE_HASH, { txHash: tx(5).toUpperCase(), outputIndex: 0 });
    expect(named.referenceScript).toBe(true);
    expect(named.ignored).toBe(1);
    // Another output of the same transaction is not the reference script.
    const other = groupEngineUtxos(utxos, ENGINE_HASH, { txHash: tx(5), outputIndex: 1 });
    expect(other.referenceScript).toBe(false);
    expect(other.ignored).toBe(2);
  });

  it("reads the terms hash a campaign commits to", () => {
    const snapshot = groupEngineUtxos(
      [utxo(tx(1), 0, { lovelace: 2_000_000n, [NFT_UNIT]: 1n, [REWARD_UNIT]: 700n }, campaignCbor({ budget: 700n }))],
      ENGINE_HASH,
    );
    expect(snapshot.campaigns[0].datum?.terms).toBe(TERMS_HASH);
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

describe("shard phases", () => {
  it("moves from the challenge window to open to past the deadline", () => {
    const shard = shardDatum({ claimableAt: 1000, claimDeadline: 2000 });
    expect(shardPhase(shard, 999)).toBe("challenge");
    expect(shardPhase(shard, 1000)).toBe("open");
    expect(shardPhase(shard, 2000)).toBe("expired");
  });
});

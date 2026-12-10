import { describe, expect, it } from "vitest";

import { checkShard, claimRequest, indexShards, leafRows } from "./claims";
import { decodeEngineDatum, type ShardDatum } from "./datum";
import type { ShardView } from "./engine-state";
import type { EpochFile } from "./epochs";
import { type Leaf, proofOf, rootOf } from "./merkle";
import type { Credential } from "./plutus";
import { CAMPAIGN_ID, REWARD_UNIT, SHARD_UNIT, shardCbor, utxo } from "./testing";

const alice: Credential = { kind: "key", hash: "a1".repeat(28) };
const bob: Credential = { kind: "key", hash: "b2".repeat(28) };
const leaves: Leaf[] = [
  { index: 0, beneficiary: alice, amount: 300n },
  { index: 1, beneficiary: bob, amount: 200n },
  { index: 2, beneficiary: alice, amount: 500n },
  { index: 3, beneficiary: bob, amount: 7n },
  { index: 4, beneficiary: alice, amount: 1n },
];
const root = rootOf(leaves);

function file(only?: (leaf: Leaf) => boolean, rootHash = root.hash): EpochFile {
  return {
    source: "/epochs/test.json",
    campaign: CAMPAIGN_ID,
    epoch: 0,
    shards: [
      {
        shard: 0,
        root: rootHash,
        total: root.sum,
        leaves: leaves
          .map((leaf, i) => ({ ...leaf, proof: proofOf(leaves, i) }))
          .filter((leaf) => (only ? only(leaf) : true)),
      },
    ],
  };
}

function onChain(claimed = "00", times = { claimableAt: 1000, claimDeadline: 5000 }) {
  const datum = (
    decodeEngineDatum(
      shardCbor({ root: root.hash, total: root.sum, remaining: root.sum, leaves: 5, claimed, ...times }),
    ) as { datum: ShardDatum }
  ).datum;
  const view: ShardView = {
    utxo: utxo("ab".repeat(32), 1, { lovelace: 2_000_000n, [SHARD_UNIT]: 1n, [REWARD_UNIT]: root.sum }),
    datum,
    held: root.sum,
    claimedLeaves: 0,
  };
  return indexShards([view]);
}

describe("checking a file against the chain", () => {
  it("verifies a whole shard against its root", () => {
    expect(checkShard(file(), file().shards[0], onChain()).status).toBe("verified");
  });

  it("checks a partial file by its proofs only", () => {
    const partial = file((leaf) => leaf.beneficiary === alice);
    expect(checkShard(partial, partial.shards[0], onChain()).status).toBe("partial");
  });

  it("flags a root that differs and a shard that is not on chain", () => {
    const other = file(undefined, "11".repeat(32));
    expect(checkShard(other, other.shards[0], onChain()).status).toBe("mismatch");
    expect(checkShard(file(), file().shards[0], new Map()).status).toBe("missing");
  });

  it("flags leaves that do not hash to the root", () => {
    const tampered = file();
    tampered.shards[0].leaves[1] = { ...tampered.shards[0].leaves[1], amount: 201n };
    expect(checkShard(tampered, tampered.shards[0], onChain()).status).toBe("corrupt");
  });
});

describe("a beneficiary's leaves", () => {
  it("reads claimed bits and the claim window", () => {
    // Leaf 2 is claimed: byte 0, mask 0x80 >> 2.
    const rows = leafRows([file()], onChain("20"), [alice], 2000);
    expect(rows.map((r) => [r.leaf.index, r.status])).toEqual([
      [0, "claimable"],
      [2, "claimed"],
      [4, "claimable"],
    ]);
    expect(leafRows([file()], onChain(), [alice], 999)[0].status).toBe("challenge");
    expect(leafRows([file()], onChain(), [alice], 5000)[0].status).toBe("expired");
    expect(leafRows([file()], new Map(), [alice], 2000)[0].status).toBe("missing");
  });

  it("marks a leaf whose proof fails", () => {
    const broken = file();
    broken.shards[0].leaves[0] = { ...broken.shards[0].leaves[0], proof: [] };
    const rows = leafRows([broken], onChain(), [alice], 2000);
    expect(rows.find((r) => r.leaf.index === 0)?.status).toBe("invalid");
  });

  it("lists a leaf once across files", () => {
    expect(leafRows([file(), { ...file(), source: "other.json" }], onChain(), [bob], 2000)).toHaveLength(2);
  });

  it("groups claimable leaves by shard, in index order", () => {
    const rows = leafRows([file()], onChain(), [alice, bob], 2000).reverse();
    const [group] = claimRequest(rows);
    expect(group.items.map((i) => i.index)).toEqual([0, 1, 2, 3, 4]);
    expect(group.items[2]).toMatchObject({ beneficiary: alice, amount: 500n });
  });
});

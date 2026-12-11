import { buildTree, type Credential, type MerkleLeaf } from "devx-hackathon-2026-off-chain";
import { describe, expect, it } from "vitest";

import { batchCount, checkShard, indexShards, leafRows, nextBatch, termsMismatch } from "./claims";
import { groupEngineUtxos, type ShardView } from "./engine-state";
import type { EpochFile } from "./epochs";
import {
  CAMPAIGN_ID,
  campaignCbor,
  ENGINE_HASH,
  NFT_UNIT,
  REWARD_UNIT,
  SHARD_UNIT,
  shardDatum,
  TERMS_HASH,
  utxo,
} from "./testing";

const alice: Credential = { kind: "key", hash: "a1".repeat(28) };
const bob: Credential = { kind: "key", hash: "b2".repeat(28) };
const leaves: MerkleLeaf[] = [
  { index: 0, beneficiary: alice, amount: 300n },
  { index: 1, beneficiary: bob, amount: 200n },
  { index: 2, beneficiary: alice, amount: 500n },
  { index: 3, beneficiary: bob, amount: 7n },
  { index: 4, beneficiary: alice, amount: 1n },
];
const tree = buildTree(leaves);

function file(only?: (leaf: MerkleLeaf) => boolean, root = tree.root): EpochFile {
  return {
    source: "/epochs/test.json",
    campaign: "c1".repeat(28),
    epoch: 0,
    total: tree.total,
    shards: [
      {
        shard: 0,
        root,
        total: tree.total,
        leaves: leaves
          .map((leaf, i) => ({ ...leaf, proof: tree.proofs[i] }))
          .filter((leaf) => (only ? only(leaf) : true)),
      },
    ],
  };
}

function onChain(claimed = "00", times = { claimableAt: 1000, claimDeadline: 5000 }) {
  const view: ShardView = {
    utxo: utxo("ab".repeat(32), 1, { lovelace: 2_000_000n, [SHARD_UNIT]: 1n, [REWARD_UNIT]: tree.total }),
    datum: shardDatum({ root: tree.root, total: tree.total, leaves: 5, claimed, ...times }),
    held: tree.total,
    lovelace: 2_000_000n,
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

  it("marks a leaf whose proof fails, or whose index is outside the shard", () => {
    const broken = file();
    broken.shards[0].leaves[0] = { ...broken.shards[0].leaves[0], proof: [] };
    broken.shards[0].leaves[2] = { ...broken.shards[0].leaves[2], index: 9 };
    const rows = leafRows([broken], onChain(), [alice], 2000);
    expect(rows.find((r) => r.leaf.index === 0)?.status).toBe("invalid");
    expect(rows.find((r) => r.leaf.index === 9)?.status).toBe("invalid");
  });

  it("lists a leaf once across files", () => {
    expect(leafRows([file(), { ...file(), source: "other.json" }], onChain(), [bob], 2000)).toHaveLength(2);
  });
});

describe("claim batches", () => {
  const rows = leafRows([file()], onChain(), [alice, bob], 2000);

  it("takes at most `max` leaves of one shard, in index order", () => {
    const { batch, done } = nextBatch([...rows].reverse(), onChain(), 3);
    expect(done).toEqual([]);
    expect(batch?.items.map((i) => i.index)).toEqual([0, 1, 2]);
    expect(batch?.items[2]).toMatchObject({ beneficiary: alice, amount: 500n });
    expect(batch?.keys).toHaveLength(3);
  });

  it("skips leaves claimed meanwhile, and stops when none is left", () => {
    // Leaves 0, 1 and 2 were claimed by the previous transaction.
    const { batch, done } = nextBatch(rows, onChain("e0"), 3);
    expect(done).toHaveLength(3);
    expect(batch?.items.map((i) => i.index)).toEqual([3, 4]);
    expect(nextBatch(rows, onChain("f8"), 3).batch).toBeNull();
    expect(nextBatch(rows, new Map(), 3).done).toHaveLength(5);
  });

  it("counts one transaction per `max` leaves of each shard", () => {
    expect(batchCount(rows, 16)).toBe(1);
    expect(batchCount(rows, 2)).toBe(3);
  });
});

describe("an epoch file's terms", () => {
  const { campaigns } = groupEngineUtxos(
    [utxo("ab".repeat(32), 0, { lovelace: 2_000_000n, [NFT_UNIT]: 1n, [REWARD_UNIT]: 700n }, campaignCbor({ budget: 700n }))],
    ENGINE_HASH,
  );
  const epoch = (terms?: string): EpochFile => ({ ...file(), campaign: CAMPAIGN_ID, ...(terms ? { terms } : {}) });

  it("are flagged when they differ from the campaign's", () => {
    expect(termsMismatch(epoch("11".repeat(32)), campaigns)).toEqual({ file: "11".repeat(32), campaign: TERMS_HASH });
  });

  it("pass when they match, are not stated, or the campaign is not on chain", () => {
    expect(termsMismatch(epoch(TERMS_HASH), campaigns)).toBeNull();
    expect(termsMismatch(epoch(), campaigns)).toBeNull();
    expect(termsMismatch(epoch("11".repeat(32)), [])).toBeNull();
  });
});

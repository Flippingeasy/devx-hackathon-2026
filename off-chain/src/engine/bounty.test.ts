import { describe, expect, it } from "vitest";

import { bountyTaken, formatAda, gainPerExtraLeaf, pickLeaves, roundUpBounty, shardBounty } from "./bounty.js";

// Offline: the arithmetic of bounties, with the cases the validator's own
// tests use. The transactions are in ./builders.test.ts.

describe("bounties", () => {
  it("gives a shard one bounty per full or partial batch, as shard_bounty does", () => {
    expect(shardBounty(8n, 2, 1)).toBe(8n);
    expect(shardBounty(8n, 2, 2)).toBe(8n);
    expect(shardBounty(8n, 2, 3)).toBe(16n);
    expect(shardBounty(8n, 1, 3)).toBe(24n);
    expect(shardBounty(8n, 16, 2048)).toBe(1_024n);
    expect(shardBounty(8n, 5_000, 2048)).toBe(8n);
    expect(shardBounty(0n, 16, 2048)).toBe(0n);
  });

  it("pays for a full batch or the last leaves, once, and only what the shard holds", () => {
    const shard = { bounty: 8n, bountyBatch: 4, bountyLeft: 16n };
    expect(bountyTaken(shard, 3, 10n)).toBe(0n);
    expect(bountyTaken(shard, 4, 10n)).toBe(8n);
    expect(bountyTaken(shard, 1, 0n)).toBe(8n);
    expect(bountyTaken(shard, 5, 0n)).toBe(8n);
    // The last leaves earn nothing when none of them counts.
    expect(bountyTaken(shard, 0, 0n)).toBe(0n);
    expect(bountyTaken({ ...shard, bountyLeft: 7n }, 4, 10n)).toBe(0n);
    expect(bountyTaken({ bounty: 0n, bountyBatch: 1, bountyLeft: 0n }, 1, 0n)).toBe(0n);
  });

  it("never offers fewer bounties than any order of claims can earn", () => {
    for (let leaves = 1; leaves <= 40; leaves++) {
      for (const batch of [1, 2, 3, 7, 16]) {
        // Full batches for as long as there is one, then the rest: the most claims that can qualify.
        let shard = { bounty: 1n, bountyBatch: batch, bountyLeft: shardBounty(1n, batch, leaves) };
        let left = leaves;
        while (left > 0) {
          const count = Math.min(batch, left);
          left -= count;
          const taken = bountyTaken(shard, count, BigInt(left));
          expect(taken).toBe(1n);
          shard = { ...shard, bountyLeft: shard.bountyLeft - taken };
        }
        expect(shard.bountyLeft).toBe(0n);
      }
    }
  });

  it("picks a full batch of leaves that count, with smaller ones beside it, and keeps one for the end", () => {
    const shard = { bounty: 8n, bountyBatch: 3, minLeaf: 10n };
    const open = (...amounts: number[]) => amounts.map((amount, index) => ({ index, amount: BigInt(amount) }));
    const picked = (amounts: number[], most: number, d = shard) => pickLeaves(d, open(...amounts), most).map((l) => l.index);
    // Without a bounty, simply the first ones, whatever they are worth.
    expect(picked([1, 20, 1, 20], 3, { ...shard, bounty: 0n })).toEqual([0, 1, 2]);
    // All count: one batch, and no more than one, since one claim earns one bounty.
    expect(picked([20, 20, 20, 20], 3)).toEqual([0, 1, 2]);
    expect(picked([20, 20, 20, 20], 9)).toEqual([0, 1, 2]);
    // Small leaves use the room left, in the shard's order.
    expect(picked([1, 20, 20, 2, 20, 20, 3], 5)).toEqual([0, 1, 2, 3, 4]);
    expect(picked([1, 20, 20, 2, 20, 20, 3], 3)).toEqual([1, 2, 4]);
    // No full batch left: everything at once when it fits.
    expect(picked([20, 1, 1, 20], 4)).toEqual([0, 1, 2, 3]);
    // When it does not, the small ones first, and one that counts stays for the finish.
    expect(picked([20, 1, 1, 1, 1], 3)).toEqual([1, 2, 3]);
    expect(picked([20, 1, 1, 20], 3)).toEqual([0, 1, 2]);
    expect(picked([20, 20], 1)).toEqual([0]);
    expect(picked([1, 1, 1], 2)).toEqual([0, 1]);
  });

  it("finishes every shard with a bounty when a leaf that counts is left for it", () => {
    for (let big = 1; big <= 9; big++) {
      for (let small = 0; small <= 9; small++) {
        for (const most of [1, 2, 4, 6]) {
          const shard = { bounty: 1n, bountyBatch: 4, minLeaf: 10n, bountyLeft: shardBounty(1n, 4, big + small) };
          let open = Array.from({ length: big + small }, (_, index) => ({ index, amount: index % 2 === 0 ? 1n : 10n }));
          open.forEach((leaf, i) => (leaf.amount = i < small ? 1n : 10n));
          let earned = 0n;
          let claims = 0;
          while (open.length > 0) {
            const items = pickLeaves(shard, open, most);
            expect(items.length).toBeGreaterThan(0);
            expect(items.length).toBeLessThanOrEqual(most);
            open = open.filter((leaf) => !items.includes(leaf));
            const counted = items.filter((leaf) => leaf.amount >= 10n).length;
            earned += bountyTaken(shard, counted, BigInt(open.length));
            claims += 1;
          }
          expect(claims).toBeLessThanOrEqual(big + small);
          // As many bounties as the leaves that count allow, when a batch fits in a claim; else the last one.
          expect(earned).toBe(most >= 4 ? BigInt(Math.ceil(big / 4)) : 1n);
        }
      }
    }
  });

  it("rounds a required bounty up to 0.1 ada", () => {
    expect(roundUpBounty(6_600_000n)).toBe(6_600_000n);
    expect(roundUpBounty(6_600_001n)).toBe(6_700_000n);
  });

  it("bounds what an extra leaf can bring its owner", () => {
    // 33.8 ada for 16 leaves at a fee of 1.8: 2 ada a leaf.
    expect(gainPerExtraLeaf(33_800_000n, 16, 1_800_000n)).toBe(2_000_000n);
    expect(gainPerExtraLeaf(0n, 16, 1_800_000n)).toBe(0n);
  });

  it("writes lovelace as ada", () => {
    expect(formatAda(5_500_000n)).toBe("5.5");
    expect(formatAda(-394_211n)).toBe("-0.394211");
    expect(formatAda(7_000_000n)).toBe("7");
    expect(formatAda(0n)).toBe("0");
  });
});

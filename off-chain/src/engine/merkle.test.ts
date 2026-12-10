import { describe, expect, it } from "vitest";

import {
  buildTree,
  credentialBytes,
  foldProof,
  leafHash,
  type MerkleLeaf,
  verify,
} from "./merkle.js";

// The same leaves as `sample()` in on-chain/lib/engine/merkle.ak. Its test
// `ts_vector_matches` asserts the root below, so the two trees agree byte for
// byte.
const alice = { kind: "key", hash: "a1".repeat(28) } as const;
const bob = { kind: "key", hash: "b2".repeat(28) } as const;
const carol = { kind: "script", hash: "c3".repeat(28) } as const;

const SAMPLE: MerkleLeaf[] = [
  { index: 0, beneficiary: alice, amount: 300n },
  { index: 1, beneficiary: bob, amount: 200n },
  { index: 2, beneficiary: carol, amount: 500n },
  { index: 3, beneficiary: alice, amount: 7n },
  { index: 4, beneficiary: bob, amount: 1n },
];

const SAMPLE_ROOT = "681b0bcb2d9dca56b7bb4e0c7e7cec9508534df3465506476fc499b095b8114c";

/** Every leaf verifies, and the total is the sum of the amounts. */
function allVerify(leaves: MerkleLeaf[]): boolean {
  const { root, total, proofs } = buildTree(leaves);
  const expected = leaves.reduce((acc, leaf) => acc + leaf.amount, 0n);
  return total === expected && leaves.every((leaf, i) => verify(root, total, leaf, proofs[i]!));
}

describe("Merkle sum tree", () => {
  it("matches the Aiken test vector", () => {
    const { root, total } = buildTree(SAMPLE);
    expect(root).toBe(SAMPLE_ROOT);
    expect(total).toBe(1008n);
  });

  it("encodes credentials as 29 tagged bytes", () => {
    expect(credentialBytes(alice)).toBe("00" + "a1".repeat(28));
    expect(credentialBytes(carol)).toBe("01" + "c3".repeat(28));
    expect(credentialBytes(alice)).not.toBe(credentialBytes({ kind: "script", hash: alice.hash }));
    expect(() => credentialBytes({ kind: "key", hash: "a1".repeat(27) })).toThrow(/28 bytes/);
  });

  it("makes a one-leaf tree its own leaf with an empty proof", () => {
    const tree = buildTree([{ index: 0, beneficiary: alice, amount: 42n }]);
    expect(tree.root).toBe(leafHash(0, alice, 42n));
    expect(tree.total).toBe(42n);
    expect(tree.proofs).toEqual([[]]);
  });

  it("verifies every leaf of an odd and an even tree", () => {
    expect(allVerify(SAMPLE)).toBe(true);
    expect(allVerify(SAMPLE.slice(0, 4))).toBe(true);
  });

  it("verifies every leaf of trees of every size up to 33", () => {
    for (let n = 1; n <= 33; n++) {
      const leaves = Array.from({ length: n }, (_, i) => ({
        index: i,
        beneficiary: i % 2 === 0 ? alice : carol,
        amount: BigInt(i * 1_000 + 1),
      }));
      expect(allVerify(leaves), `size ${n}`).toBe(true);
    }
  });

  it("carries the odd last node up unchanged", () => {
    const { proofs } = buildTree(SAMPLE);
    // Leaf 4 has no sibling until the top: one step, the root of leaves 0..3.
    expect(proofs[4]).toHaveLength(1);
    expect(proofs[4]![0]!.left).toBe(true);
    expect(proofs[4]![0]!.sum).toBe(1007n);
  });

  it("rejects forged claims", () => {
    const { root, total, proofs } = buildTree(SAMPLE);
    const leaf0 = SAMPLE[0]!;
    expect(verify(root, total, { ...leaf0, amount: 301n }, proofs[0]!)).toBe(false);
    expect(verify(root, total, { ...leaf0, beneficiary: bob }, proofs[0]!)).toBe(false);
    expect(verify(root, total, { ...leaf0, index: 1 }, proofs[0]!)).toBe(false);
    expect(verify(root, total, leaf0, proofs[1]!)).toBe(false);
    expect(verify(root, total + 1n, leaf0, proofs[0]!)).toBe(false);
  });

  it("rejects a lowered sibling sum that makes room for a bigger leaf", () => {
    const { root, total, proofs } = buildTree(SAMPLE);
    const [first, ...rest] = proofs[0]!;
    const forged = [{ ...first!, sum: first!.sum - 100n }, ...rest];
    expect(verify(root, total, { ...SAMPLE[0]!, amount: 400n }, forged)).toBe(false);
  });

  it("refuses what the validator refuses", () => {
    const { proofs } = buildTree(SAMPLE);
    const [first, ...rest] = proofs[0]!;
    const leaf = leafHash(0, alice, 300n);
    expect(() => foldProof(leaf, 300n, [{ ...first!, sum: -1n }, ...rest])).toThrow(/u64/);
    expect(() => foldProof(leaf, 300n, [{ ...first!, hash: first!.hash.slice(2) }, ...rest])).toThrow(
      /32 bytes/,
    );
    expect(() => leafHash(0, alice, 2n ** 64n)).toThrow(/u64/);
    expect(() => leafHash(0, alice, -1n)).toThrow(/u64/);
    expect(() => leafHash(2 ** 32, alice, 1n)).toThrow(/u32/);
  });

  it("requires leaves in increasing index order", () => {
    expect(() => buildTree([])).toThrow(/at least one leaf/);
    expect(() => buildTree([SAMPLE[1]!, SAMPLE[0]!])).toThrow(/increasing index order/);
  });

  it("refuses a total that does not fit in a u64", () => {
    const big = 2n ** 63n;
    expect(() =>
      buildTree([
        { index: 0, beneficiary: alice, amount: big },
        { index: 1, beneficiary: bob, amount: big },
      ]),
    ).toThrow(/u64/);
  });
});

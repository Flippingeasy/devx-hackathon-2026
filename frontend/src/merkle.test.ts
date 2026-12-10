import { describe, expect, it } from "vitest";

import { credentialBytes, foldProof, type Leaf, leafHash, proofOf, rootOf, verifyLeaf } from "./merkle";
import type { Credential } from "./plutus";

const alice: Credential = { kind: "key", hash: "a1".repeat(28) };
const bob: Credential = { kind: "key", hash: "b2".repeat(28) };
const carol: Credential = { kind: "script", hash: "c3".repeat(28) };

// The sample of on-chain/lib/engine/merkle.ak's tests.
const sample: Leaf[] = [
  { index: 0, beneficiary: alice, amount: 300n },
  { index: 1, beneficiary: bob, amount: 200n },
  { index: 2, beneficiary: carol, amount: 500n },
  { index: 3, beneficiary: alice, amount: 7n },
  { index: 4, beneficiary: bob, amount: 1n },
];

// Traced from the Aiken code (leaf_hash, root_of, proof_of) over that sample.
const VECTORS = {
  leaf0: "0d2501b5f134b9d72bbce5bbfa48859c81c7367c28132e00df8fa9fbcc660518",
  leaf2: "434a68902394465f01762f11410ea7b05b10ead1132291dfe424d24f5fe8d1c9",
  root: "681b0bcb2d9dca56b7bb4e0c7e7cec9508534df3465506476fc499b095b8114c",
  total: 1008n,
  proof3: [
    { hash: "434a68902394465f01762f11410ea7b05b10ead1132291dfe424d24f5fe8d1c9", sum: 500n, left: true },
    { hash: "52c1d36150ed10a59001480114554c07ded6b484a95595f0870bf149f5c1fc9f", sum: 500n, left: true },
    { hash: "5b57eeb059b2a00c8562499c168f0b5e44d681de34117b759f7e5cb15d601a2d", sum: 1n, left: false },
  ],
  proof4: [{ hash: "3c39bd6668217afc66cb6a1bf575b0faa3434253785f63d6f13e9713f42e7629", sum: 1007n, left: true }],
};

describe("Merkle sum tree", () => {
  it("matches the on-chain leaf hashes", () => {
    expect(leafHash(sample[0])).toBe(VECTORS.leaf0);
    expect(leafHash(sample[2])).toBe(VECTORS.leaf2);
  });

  it("matches the on-chain root and proofs", () => {
    expect(rootOf(sample)).toEqual({ hash: VECTORS.root, sum: VECTORS.total });
    expect(proofOf(sample, 3)).toEqual(VECTORS.proof3);
    expect(proofOf(sample, 4)).toEqual(VECTORS.proof4);
  });

  it("encodes credentials in 29 bytes, key and script apart", () => {
    expect(credentialBytes(alice)).toHaveLength(29);
    expect(credentialBytes(carol)[0]).toBe(1);
    expect(credentialBytes({ kind: "script", hash: alice.hash })).not.toEqual(credentialBytes(alice));
  });

  it("has a one-leaf tree whose root is its leaf", () => {
    const leaf = { index: 0, beneficiary: alice, amount: 42n };
    expect(rootOf([leaf])).toEqual({ hash: leafHash(leaf), sum: 42n });
    expect(verifyLeaf(rootOf([leaf]), leaf, [])).toBe(true);
  });

  it("verifies every leaf of trees of 1 to 33 leaves", () => {
    for (let n = 1; n <= 33; n++) {
      const leaves = Array.from({ length: n }, (_, i) => ({
        index: i,
        beneficiary: i % 2 === 0 ? alice : carol,
        amount: BigInt(i * 1000 + 1),
      }));
      const root = rootOf(leaves);
      expect(root.sum).toBe(leaves.reduce((s, l) => s + l.amount, 0n));
      leaves.forEach((leaf, i) => expect(verifyLeaf(root, leaf, proofOf(leaves, i))).toBe(true));
    }
  });

  it("rejects a changed amount, beneficiary or index, and another leaf's proof", () => {
    const root = rootOf(sample);
    const proof = proofOf(sample, 0);
    expect(verifyLeaf(root, { ...sample[0], amount: 301n }, proof)).toBe(false);
    expect(verifyLeaf(root, { ...sample[0], beneficiary: bob }, proof)).toBe(false);
    expect(verifyLeaf(root, { ...sample[0], index: 1 }, proof)).toBe(false);
    expect(verifyLeaf(root, sample[0], proofOf(sample, 1))).toBe(false);
  });

  it("rejects a lowered sibling sum, a negative sum and a short hash", () => {
    const root = rootOf(sample);
    const [first, ...rest] = proofOf(sample, 0);
    expect(verifyLeaf(root, { ...sample[0], amount: 400n }, [{ ...first, sum: first.sum - 100n }, ...rest])).toBe(false);
    expect(verifyLeaf(root, sample[0], [{ ...first, sum: -1n }, ...rest])).toBe(false);
    expect(verifyLeaf(root, sample[0], [{ ...first, hash: first.hash.slice(2) }, ...rest])).toBe(false);
  });

  it("refuses amounts that do not fit in 8 bytes", () => {
    expect(() => leafHash({ index: 0, beneficiary: alice, amount: 1n << 64n })).toThrow();
    expect(() => leafHash({ index: 0, beneficiary: alice, amount: -1n })).toThrow();
  });

  it("folds a proof to the root and total", () => {
    const top = foldProof({ hash: leafHash(sample[3]), sum: 7n }, VECTORS.proof3);
    expect(top).toEqual({ hash: VECTORS.root, sum: VECTORS.total });
  });
});

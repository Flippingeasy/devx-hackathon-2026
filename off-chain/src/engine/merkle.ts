import { core } from "@meshsdk/core";
import type { Credential } from "@contracts-library/meshjs";

// The Merkle sum tree the engine commits each shard to, byte for byte the same
// as `on-chain/lib/engine/merkle.ak` (see spec/campaign-engine.md, "Merkle sum
// tree"). Every node binds both children's hashes *and* sums, so a root commits
// to the total of its leaves:
//
//   leaf = blake2b_256(#00 ‖ u32(index) ‖ cred(beneficiary) ‖ u64(amount))
//   node = blake2b_256(#01 ‖ left_hash ‖ u64(left_sum) ‖ right_hash ‖ u64(right_sum))
//
// Integers are fixed-width and big-endian; `cred` is `#00 ‖ key_hash` or
// `#01 ‖ script_hash`. Adjacent pairs are hashed into the next level and an odd
// node at the end of a level is carried up unchanged. Hashes are lower-case hex.
//
// Pure and framework-agnostic: safe to use in a browser as well as in Node.

/** Largest leaf index: indices are encoded as u32. */
export const MAX_INDEX = 2 ** 32 - 1;

/** Largest amount or sum: amounts and sums are encoded as u64. */
export const MAX_U64 = 2n ** 64n - 1n;

/** One leaf: a reward of `amount` for `beneficiary`, at position `index`. */
export type MerkleLeaf = {
  index: number;
  beneficiary: Credential;
  amount: bigint;
};

/**
 * One step of a proof: the sibling's hash and sum, and whether the sibling
 * sits on the left. Mirrors `ProofStep` in `on-chain/lib/engine/types.ak`.
 */
export type ProofStep = {
  hash: string;
  sum: bigint;
  left: boolean;
};

/** A node of the tree, or the root commitment: a hash and the sum under it. */
export type SumNode = {
  hash: string;
  sum: bigint;
};

/** A built tree: the root commitment and one proof per leaf, in leaf order. */
export type MerkleTree = {
  root: string;
  total: bigint;
  proofs: ProofStep[][];
};

const HEX = /^[0-9a-f]*$/;

/** Lower-case `hex`, checked to be whole bytes, `bytes` long when given. */
function hexBytes(hex: string, what: string, bytes?: number): string {
  const lower = hex.toLowerCase();
  if (!HEX.test(lower) || lower.length % 2 !== 0) {
    throw new Error(`${what} is not hex: ${hex}`);
  }
  if (bytes !== undefined && lower.length !== bytes * 2) {
    throw new Error(`${what} must be ${bytes} bytes, got ${lower.length / 2}`);
  }
  return lower;
}

/** blake2b over the bytes of `hex`, `bytes` long, as hex. */
export function blake2b(hex: string, bytes: number): string {
  return core.blake2b.hash(core.HexBlob(hex), bytes);
}

/** `n` as a 4-byte big-endian integer. Fails outside 0..2^32-1, as on chain. */
export function u32be(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_INDEX) {
    throw new Error(`${n} does not fit in a u32`);
  }
  return n.toString(16).padStart(8, "0");
}

/** `n` as an 8-byte big-endian integer. Fails outside 0..2^64-1, as on chain. */
export function u64be(n: bigint): string {
  if (n < 0n || n > MAX_U64) throw new Error(`${n} does not fit in a u64`);
  return n.toString(16).padStart(16, "0");
}

/** 29 bytes: `#00 ‖ key_hash` or `#01 ‖ script_hash`. */
export function credentialBytes(credential: Credential): string {
  const hash = hexBytes(credential.hash, "credential hash", 28);
  return (credential.kind === "key" ? "00" : "01") + hash;
}

/** Hash of one leaf (42 bytes of input). */
export function leafHash(index: number, beneficiary: Credential, amount: bigint): string {
  return blake2b("00" + u32be(index) + credentialBytes(beneficiary) + u64be(amount), 32);
}

/** Hash of an inner node from its two children (81 bytes of input). */
export function nodeHash(
  leftHash: string,
  leftSum: bigint,
  rightHash: string,
  rightSum: bigint,
): string {
  return blake2b(
    "01" +
      hexBytes(leftHash, "left hash", 32) +
      u64be(leftSum) +
      hexBytes(rightHash, "right hash", 32) +
      u64be(rightSum),
    32,
  );
}

/**
 * Fold a proof from `(hash, sum)` up to the root commitment, as the validator
 * does. Throws, like the validator fails, on a sibling hash that is not 32
 * bytes or a sibling sum outside 0..2^64-1.
 */
export function foldProof(hash: string, sum: bigint, proof: ProofStep[]): SumNode {
  let node: SumNode = { hash, sum };
  for (const step of proof) {
    hexBytes(step.hash, "sibling hash", 32);
    u64be(step.sum);
    node = step.left
      ? { hash: nodeHash(step.hash, step.sum, node.hash, node.sum), sum: step.sum + node.sum }
      : { hash: nodeHash(node.hash, node.sum, step.hash, step.sum), sum: node.sum + step.sum };
  }
  return node;
}

/** Does `leaf` sit under the commitment `(root, total)`? Never throws. */
export function verify(
  root: string,
  total: bigint,
  leaf: MerkleLeaf,
  proof: ProofStep[],
): boolean {
  try {
    const top = foldProof(leafHash(leaf.index, leaf.beneficiary, leaf.amount), leaf.amount, proof);
    return top.hash === root.toLowerCase() && top.sum === total;
  } catch {
    return false;
  }
}

/** Hash adjacent pairs; an odd node at the end is carried up unchanged. */
function nextLevel(level: SumNode[]): SumNode[] {
  const next: SumNode[] = [];
  for (let i = 0; i < level.length; i += 2) {
    const left = level[i]!;
    const right = level[i + 1];
    next.push(
      right === undefined
        ? left
        : { hash: nodeHash(left.hash, left.sum, right.hash, right.sum), sum: left.sum + right.sum },
    );
  }
  return next;
}

/**
 * Build the tree over `leaves`, which must be listed in strictly increasing
 * index order (an epoch file numbers them 0..n-1). Returns the root commitment
 * `(root, total)` and the proof of every leaf, in the order given. A one-leaf
 * tree has the leaf as its root and an empty proof.
 */
export function buildTree(leaves: MerkleLeaf[]): MerkleTree {
  if (leaves.length === 0) throw new Error("A Merkle tree needs at least one leaf");
  leaves.forEach((leaf, i) => {
    if (i > 0 && leaf.index <= leaves[i - 1]!.index) {
      throw new Error(`Leaves must be in strictly increasing index order (at position ${i})`);
    }
  });

  // Every level from the leaves up to the root.
  const levels: SumNode[][] = [
    leaves.map((leaf) => ({
      hash: leafHash(leaf.index, leaf.beneficiary, leaf.amount),
      sum: leaf.amount,
    })),
  ];
  while (levels[levels.length - 1]!.length > 1) {
    levels.push(nextLevel(levels[levels.length - 1]!));
  }
  const top = levels[levels.length - 1]![0]!;
  // Each sum is written as a u64 inside its parent, so the total must fit too.
  u64be(top.sum);

  // A leaf's proof: at each level below the root, its sibling, when it has one.
  const proofs = leaves.map((_, i) => {
    const proof: ProofStep[] = [];
    let position = i;
    for (const level of levels.slice(0, -1)) {
      const sibling = position % 2 === 0 ? position + 1 : position - 1;
      const node = level[sibling];
      if (node !== undefined) {
        proof.push({ hash: node.hash, sum: node.sum, left: position % 2 === 1 });
      }
      position = Math.floor(position / 2);
    }
    return proof;
  });

  return { root: top.hash, total: top.sum, proofs };
}

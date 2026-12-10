// The engine's Merkle sum tree, byte for byte as in on-chain/lib/engine/merkle.ak
// and spec/campaign-engine.md. All integers are fixed-width big-endian.
//
//   leaf = blake2b_256(#00 ‖ u32(index) ‖ cred(beneficiary) ‖ u64(amount))
//   node = blake2b_256(#01 ‖ left_hash ‖ u64(left_sum) ‖ right_hash ‖ u64(right_sum))
//
// The app uses it to check an epoch file against the roots on chain before a
// claim is built: each of your leaves must verify, and a file holding a whole
// shard must hash to that shard's root and total.

import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

import type { Credential } from "./plutus";

export type ProofStep = {
  /** The sibling's hash, 32 bytes hex. */
  hash: string;
  /** The sibling's sum. */
  sum: bigint;
  /** Whether the sibling sits on the left. */
  left: boolean;
};

export type Leaf = { index: number; beneficiary: Credential; amount: bigint };

export type Commitment = { hash: string; sum: bigint };

const U64_LIMIT = 1n << 64n;

function u32(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`leaf index ${value} does not fit in 4 bytes`);
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function u64(value: bigint): Uint8Array {
  if (value < 0n || value >= U64_LIMIT) throw new RangeError(`${value} does not fit in 8 bytes`);
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value);
  return out;
}

function hash32(hex: string): Uint8Array {
  const bytes = hexToBytes(hex);
  if (bytes.length !== 32) throw new RangeError("a Merkle hash must be 32 bytes");
  return bytes;
}

function blake2b256(...parts: Uint8Array[]): string {
  const input = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    input.set(part, offset);
    offset += part.length;
  }
  return bytesToHex(blake2b(input, { dkLen: 32 }));
}

/** 29 bytes: #00 ‖ key hash, or #01 ‖ script hash. */
export function credentialBytes(credential: Credential): Uint8Array {
  const hash = hexToBytes(credential.hash);
  if (hash.length !== 28) throw new RangeError("a credential hash must be 28 bytes");
  return Uint8Array.of(credential.kind === "key" ? 0 : 1, ...hash);
}

export function leafHash(leaf: Leaf): string {
  return blake2b256(
    Uint8Array.of(0),
    u32(leaf.index),
    credentialBytes(leaf.beneficiary),
    u64(leaf.amount),
  );
}

export function nodeHash(left: Commitment, right: Commitment): string {
  return blake2b256(
    Uint8Array.of(1),
    hash32(left.hash),
    u64(left.sum),
    hash32(right.hash),
    u64(right.sum),
  );
}

/** Fold a proof from a leaf up to the commitment it implies. */
export function foldProof(start: Commitment, proof: ProofStep[]): Commitment {
  return proof.reduce<Commitment>((acc, step) => {
    const sibling = { hash: step.hash, sum: step.sum };
    const [left, right] = step.left ? [sibling, acc] : [acc, sibling];
    return { hash: nodeHash(left, right), sum: left.sum + right.sum };
  }, start);
}

/** Does the leaf sit under the commitment (root, total)? Never throws. */
export function verifyLeaf(root: Commitment, leaf: Leaf, proof: ProofStep[]): boolean {
  try {
    const top = foldProof({ hash: leafHash(leaf), sum: leaf.amount }, proof);
    return top.hash === root.hash.toLowerCase() && top.sum === root.sum;
  } catch {
    return false;
  }
}

function nextLevel(level: Commitment[]): Commitment[] {
  const next: Commitment[] = [];
  for (let i = 0; i + 1 < level.length; i += 2) {
    next.push({ hash: nodeHash(level[i], level[i + 1]), sum: level[i].sum + level[i + 1].sum });
  }
  // An odd node at the end of a level is carried up unchanged.
  if (level.length % 2 === 1) next.push(level[level.length - 1]);
  return next;
}

/** The root commitment of leaves listed in index order. */
export function rootOf(leaves: Leaf[]): Commitment {
  if (leaves.length === 0) throw new RangeError("a tree needs at least one leaf");
  let level = leaves.map((leaf) => ({ hash: leafHash(leaf), sum: leaf.amount }));
  while (level.length > 1) level = nextLevel(level);
  return level[0];
}

/** The proof for the leaf at `position` of `leaves`. */
export function proofOf(leaves: Leaf[], position: number): ProofStep[] {
  const proof: ProofStep[] = [];
  let level = leaves.map((leaf) => ({ hash: leafHash(leaf), sum: leaf.amount }));
  let at = position;
  while (level.length > 1) {
    const sibling = at % 2 === 0 ? at + 1 : at - 1;
    if (sibling < level.length) {
      proof.push({ hash: level[sibling].hash, sum: level[sibling].sum, left: at % 2 === 1 });
    }
    level = nextLevel(level);
    at = Math.floor(at / 2);
  }
  return proof;
}

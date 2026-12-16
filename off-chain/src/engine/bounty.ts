import type { BuiltTx } from "@meshsdk/core";

import type { ShardClaims } from "./builders.js";
import type { ClaimItem, ShardDatum } from "./data.js";

// The arithmetic of bounties (spec/operator-bounty.md): what a shard is given
// for them, what a claim earns, and what its submitter is left with. The
// builders use it, and `quoteClaim` there prices a whole batch.
//
// Pure, and safe in a browser.

/** What an operator should net per full batch, after everything it pays: 5 ada. */
export const TARGET_NET = 5_000_000n;

/** A required bounty is rounded up to a multiple of this: 0.1 ada. */
export const BOUNTY_STEP = 100_000n;

/**
 * The lovelace a shard of `leaves` leaves gets for bounties: one bounty per
 * full or partial batch, the most its claims can ever earn. The same
 * arithmetic as the validator's `shard_bounty`.
 */
export function shardBounty(bounty: bigint, batch: number, leaves: number): bigint {
  return bounty * BigInt(Math.ceil(leaves / batch));
}

/** Does a leaf count towards a bounty? Smaller ones are paid all the same. */
export function counts(d: Pick<ShardDatum, "minLeaf">, leaf: { amount: bigint }): boolean {
  return leaf.amount >= d.minLeaf;
}

/**
 * The bounty a claim earns from a shard it leaves with `remaining`, when
 * `counted` of its leaves are worth `minLeaf` or more: those fill a batch, or
 * the claim finishes the shard and at least one of them counts. Judged per
 * shard, as the validator's `bounty_taken` does; a shard that cannot cover a
 * bounty gives none.
 */
export function bountyTaken(
  d: Pick<ShardDatum, "bounty" | "bountyBatch" | "bountyLeft">,
  counted: number,
  remaining: bigint,
): bigint {
  const needed = remaining === 0n ? 1 : d.bountyBatch;
  return counted >= needed && d.bountyLeft >= d.bounty ? d.bounty : 0n;
}

/**
 * Which of a shard's `open` leaves the next claim should pay, at most `most`
 * of them.
 *
 * Without a bounty, the first ones. With one, a claim earns a single bounty
 * however much it pays, so it takes one full batch of leaves that count and
 * fills the room left with leaves that do not, which earn nothing alone. Once
 * no full batch is left, the bounty is for the claim that finishes the shard:
 * until everything fits in one, the small leaves go first, and one that counts
 * is kept for the end.
 */
export function pickLeaves<L extends Pick<ClaimItem, "index" | "amount">>(
  d: Pick<ShardDatum, "bounty" | "bountyBatch" | "minLeaf">,
  open: L[],
  most: number,
): L[] {
  if (!(d.bounty > 0n)) return open.slice(0, most);
  const big = open.filter((leaf) => counts(d, leaf));
  const small = open.filter((leaf) => !counts(d, leaf));
  if (open.length <= most && big.length <= d.bountyBatch) return open;
  let picked: L[];
  if (big.length >= d.bountyBatch && most >= d.bountyBatch) {
    picked = [...big.slice(0, d.bountyBatch), ...small.slice(0, most - d.bountyBatch)];
  } else {
    const first = small.slice(0, most);
    picked = [...first, ...big.slice(0, Math.max(0, Math.min(most - first.length, big.length - 1)))];
  }
  return picked.sort((a, b) => a.index - b.index);
}

/** What a claim transaction leaves its submitter with, in lovelace. */
export type ClaimEarnings = {
  /** Taken out of the shards. */
  bounty: bigint;
  /** The transaction fee. */
  fee: bigint;
  /** Ada the submitter put into vesting outputs, which their beneficiaries keep. */
  vestingAda: bigint;
  /** bounty − fee − vestingAda: the change in the submitter's balance. */
  net: bigint;
};

/** Read a built claim's earnings off its inputs and outputs. */
export function claimEarnings(built: Pick<BuiltTx, "fee" | "outputs">, claims: ShardClaims[]): ClaimEarnings {
  const lovelaceOf = (label: string): bigint => {
    const out = built.outputs.find((o) => o.label === label);
    if (out === undefined) throw new Error(`No output labelled "${label}": not a claim of these shards`);
    return out.value.lovelace ?? 0n;
  };
  let bounty = 0n;
  let vestingAda = 0n;
  claims.forEach(({ shard, items }, g) => {
    const ada = shard.datum.rewardPolicy === "";
    const paid = ada ? items.reduce((acc, i) => acc + i.amount, 0n) : 0n;
    bounty += (shard.utxo.value.lovelace ?? 0n) - paid - lovelaceOf(`continuation-${g}`);
    vestingAda += items.reduce((acc, _, k) => acc + lovelaceOf(`vesting-${g}-${k}`), 0n) - paid;
  });
  return { bounty, fee: built.fee, vestingAda, net: bounty - built.fee - vestingAda };
}

/**
 * The most that one more leaf can bring whoever splits a position, in
 * lovelace, over time: its share of a bounty less its share of the fee. Part
 * of it is the minimum ada of the vesting output, which any recipient keeps;
 * the rest is what an operator nets, if the splitter also wins the race for
 * the claim. See spec/operator-bounty.md, "Splitting".
 */
export function gainPerExtraLeaf(bounty: bigint, batch: number, fee: bigint): bigint {
  return bounty > fee ? (bounty - fee) / BigInt(batch) : 0n;
}

/** Round up to a multiple of `BOUNTY_STEP`. */
export function roundUpBounty(lovelace: bigint): bigint {
  return ((lovelace + BOUNTY_STEP - 1n) / BOUNTY_STEP) * BOUNTY_STEP;
}

/** Lovelace as ada, for people: "5.5", "-0.394211". */
export function formatAda(lovelace: bigint): string {
  const size = lovelace < 0n ? -lovelace : lovelace;
  const frac = (size % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${lovelace < 0n ? "-" : ""}${size / 1_000_000n}${frac === "" ? "" : `.${frac}`}`;
}

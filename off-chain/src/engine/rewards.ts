import type { Credential } from "@contracts-library/meshjs";

import { type CampaignDatum, type ClaimItem, paymentCredentialOf, type ShardSpec } from "./data.js";
import { buildTree, MAX_U64, type ProofStep, verify } from "./merkle.js";

// The operator's side of an epoch (spec/campaign-engine.md, "Off-chain loop"):
//
//   1. allocate: split the epoch budget strictly pro-rata to balance × time
//      over a list of balance snapshots;
//   2. buildEpoch: number the rewards into shards of at most 2,048 leaves and
//      build each shard's Merkle sum tree;
//   3. publish the epoch file (`epochToJson`): every leaf with its proof, so
//      anyone can claim, and anyone can check it;
//   4. verifyEpoch: what a watcher runs: recompute every root from the file.
//
// Pure: no Node-only dependencies.

/** Most leaves in one shard (a 256-byte claimed bitmap on chain). */
export const MAX_LEAVES = 2048;

/** Most shards one epoch may create. */
export const MAX_SHARDS = 16;

const MS_PER_DAY = 86_400_000n;

/** One position in a snapshot: an address or credential and its balance. */
export type Holding = {
  /** The holder's address; its payment credential is the beneficiary. */
  address?: string;
  /** The beneficiary directly, when there is no address. */
  credential?: Credential;
  balance: bigint;
};

/** The balances at one instant. They hold until the next snapshot. */
export type Snapshot = {
  /** POSIX ms. */
  time: number;
  balances: Holding[];
};

/** One beneficiary's reward. */
export type Allocation = {
  beneficiary: Credential;
  /** An address of the beneficiary, when one is known (for display and claiming). */
  address?: string;
  amount: bigint;
};

export type AllocateInput = {
  /** What the epoch pays out in total. */
  budget: bigint;
  /** The epoch: only time in [start, end) counts. POSIX ms. */
  start: number;
  end: number;
  snapshots: Snapshot[];
  /** Credentials that do not qualify (for example the pool script holding liquidity). */
  exclude?: Credential[];
  /** The smallest reward to pay (the terms' `minReward`); 0, the default, for no minimum. */
  minReward?: bigint;
};

export type AllocationResult = {
  /**
   * One per beneficiary with a reward, ordered by credential. Amounts add up to
   * the budget, or there are none, when nobody reaches the minimum reward.
   */
  allocations: Allocation[];
  /** Holders who qualify but whose share is below the minimum reward. */
  belowMinimum: number;
  /** Σ balance × ms over every qualifying position. */
  totalWeight: bigint;
  /** The same, in balance-days, as a decimal string. */
  balanceDays: string;
};

/** A stable sort key: kind, then hash. */
export function credentialKey(c: Credential): string {
  return `${c.kind === "key" ? 0 : 1}:${c.hash.toLowerCase()}`;
}

/** `num / den` as a decimal string with `digits` decimals, rounded down. */
export function decimal(num: bigint, den: bigint, digits = 3): string {
  const scale = 10n ** BigInt(digits);
  const scaled = (num * scale) / den;
  const whole = scaled / scale;
  const frac = (scaled % scale).toString().padStart(digits, "0");
  return digits > 0 ? `${whole}.${frac}` : `${whole}`;
}

/** Balance × ms expressed in balance-days. */
export function toBalanceDays(weight: bigint): string {
  return decimal(weight, MS_PER_DAY);
}

/**
 * Split `budget` strictly pro-rata to balance × time. Each snapshot's balances
 * hold from its time until the next snapshot's (the last until `end`); only
 * the part inside [start, end) counts, and time before the first snapshot
 * counts for nothing. Positions are grouped by beneficiary credential, so
 * splitting a position across wallets changes nothing in the rewards but
 * rounding. (It can still gain the minimum ada and the bounties that come with
 * more leaves: see spec/operator-bounty.md.)
 *
 * Each reward is floor(budget × weight / total weight). The rounding remainder
 * (fewer units than beneficiaries) goes one unit each to the largest
 * positions, ties broken by credential, so the result is deterministic.
 *
 * With `minReward`, everyone whose floor is below it is dropped at once and the
 * whole budget is split again among the rest, until nobody is below. Holders of
 * equal weight are always dropped or kept together, whatever their
 * credentials. If nobody is left, there are no allocations: the epoch is not
 * posted, and its budget stays in the campaign.
 */
export function allocate(input: AllocateInput): AllocationResult {
  const { budget, start, end } = input;
  const minReward = input.minReward ?? 0n;
  if (budget <= 0n) throw new Error("The budget must be positive");
  if (minReward < 0n) throw new Error("The minimum reward cannot be negative");
  if (!(Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start)) {
    throw new Error("The epoch must end after it starts (POSIX ms)");
  }
  const snapshots = [...input.snapshots].sort((a, b) => a.time - b.time);
  snapshots.forEach((s, i) => {
    if (i > 0 && s.time === snapshots[i - 1]!.time) {
      throw new Error(`Two snapshots at the same time (${s.time})`);
    }
  });
  const excluded = new Set((input.exclude ?? []).map(credentialKey));

  const positions = new Map<string, { beneficiary: Credential; address?: string; weight: bigint }>();
  snapshots.forEach((snapshot, i) => {
    const from = Math.max(snapshot.time, start);
    const to = Math.min(snapshots[i + 1]?.time ?? end, end);
    if (to <= from) return;
    const ms = BigInt(to - from);
    for (const holding of snapshot.balances) {
      if (holding.balance < 0n) throw new Error("A balance cannot be negative");
      if (holding.balance === 0n) continue;
      const beneficiary = holding.credential ?? beneficiaryOf(holding);
      const key = credentialKey(beneficiary);
      if (excluded.has(key)) continue;
      const position = positions.get(key) ?? {
        beneficiary: { kind: beneficiary.kind, hash: beneficiary.hash.toLowerCase() },
        weight: 0n,
      };
      position.address ??= holding.address;
      position.weight += holding.balance * ms;
      positions.set(key, position);
    }
  });

  const totalWeight = [...positions.values()].reduce((acc, p) => acc + p.weight, 0n);
  if (totalWeight === 0n) throw new Error("No qualifying positions in the epoch");

  // Largest positions first, ties by credential: they take the remainder.
  let ranked = [...positions.values()].sort(
    (a, b) =>
      (a.weight > b.weight ? -1 : a.weight < b.weight ? 1 : 0) ||
      (credentialKey(a.beneficiary) < credentialKey(b.beneficiary) ? -1 : 1),
  );
  // Drop whoever falls below the minimum, and split again, until it is stable.
  const qualifying = ranked.length;
  let shared = totalWeight;
  while (ranked.length > 0) {
    const kept = ranked.filter((p) => (budget * p.weight) / shared >= minReward);
    if (kept.length === ranked.length) break;
    ranked = kept;
    shared = kept.reduce((acc, p) => acc + p.weight, 0n);
  }
  const belowMinimum = qualifying - ranked.length;
  if (ranked.length === 0) {
    return { allocations: [], belowMinimum, totalWeight, balanceDays: toBalanceDays(totalWeight) };
  }
  const amounts = ranked.map((p) => (budget * p.weight) / shared);
  let remainder = budget - amounts.reduce((acc, a) => acc + a, 0n);
  for (let i = 0; remainder > 0n; i++, remainder--) amounts[i] = amounts[i]! + 1n;

  const allocations = ranked
    .map((p, i) => ({
      beneficiary: p.beneficiary,
      ...(p.address !== undefined && { address: p.address }),
      amount: amounts[i]!,
    }))
    .filter((a) => a.amount > 0n)
    .sort((a, b) => (credentialKey(a.beneficiary) < credentialKey(b.beneficiary) ? -1 : 1));

  return { allocations, belowMinimum, totalWeight, balanceDays: toBalanceDays(totalWeight) };
}

function beneficiaryOf(holding: Holding): Credential {
  if (holding.address === undefined) {
    throw new Error("A holding needs an address or a credential");
  }
  return paymentCredentialOf(holding.address);
}

// ---------------------------------------------------------------------------
// Epoch files
// ---------------------------------------------------------------------------

/** One leaf of a shard, with its proof. */
export type EpochLeaf = {
  index: number;
  beneficiary: Credential;
  address?: string;
  amount: bigint;
  proof: ProofStep[];
};

/** One shard: what is posted on chain (root, total, leaf count) and its leaves. */
export type EpochShard = {
  shard: number;
  root: string;
  total: bigint;
  leaves: EpochLeaf[];
};

/** What an operator publishes for one epoch. */
export type Epoch = {
  /** Campaign id, hex. */
  campaign: string;
  epoch: number;
  /** The hash of the terms the campaign commits to (its datum's `terms`), when recorded. */
  terms?: string;
  /** Σ shard totals. */
  total: bigint;
  shards: EpochShard[];
  /** The allocation's period and qualifying balance-days, when it came from snapshots. */
  period?: { start: number; end: number };
  balanceDays?: string;
};

/**
 * Number the allocations into shards of at most `maxLeaves` leaves (indices
 * 0..n-1 in each shard, in the order given) and build each shard's tree.
 */
export function buildEpoch(input: {
  campaign: string;
  epoch: number;
  allocations: Allocation[];
  /** The campaign's terms hash, recorded in the file. */
  terms?: string;
  period?: { start: number; end: number };
  balanceDays?: string;
  maxLeaves?: number;
}): Epoch {
  const maxLeaves = input.maxLeaves ?? MAX_LEAVES;
  if (!Number.isInteger(maxLeaves) || maxLeaves < 1 || maxLeaves > MAX_LEAVES) {
    throw new Error(`A shard holds 1..${MAX_LEAVES} leaves`);
  }
  const rewards = input.allocations.filter((a) => a.amount > 0n);
  if (rewards.length === 0) throw new Error("Nothing to allocate");

  const shards: EpochShard[] = [];
  for (let from = 0; from < rewards.length; from += maxLeaves) {
    const chunk = rewards.slice(from, from + maxLeaves);
    const leaves = chunk.map((a, index) => ({ index, beneficiary: a.beneficiary, amount: a.amount }));
    const tree = buildTree(leaves);
    shards.push({
      shard: shards.length,
      root: tree.root,
      total: tree.total,
      leaves: chunk.map((a, index) => ({
        index,
        beneficiary: a.beneficiary,
        ...(a.address !== undefined && { address: a.address }),
        amount: a.amount,
        proof: tree.proofs[index]!,
      })),
    });
  }
  if (shards.length > MAX_SHARDS) {
    throw new Error(
      `${rewards.length} rewards need ${shards.length} shards; an epoch holds at most ${MAX_SHARDS}`,
    );
  }
  return {
    campaign: input.campaign,
    epoch: input.epoch,
    ...(input.terms !== undefined && { terms: input.terms.toLowerCase() }),
    total: shards.reduce((acc, s) => acc + s.total, 0n),
    shards,
    ...(input.period && { period: input.period }),
    ...(input.balanceDays !== undefined && { balanceDays: input.balanceDays }),
  };
}

/** What `PostEpoch` posts for this epoch, shard by shard. */
export function shardSpecs(epoch: Epoch): ShardSpec[] {
  return epoch.shards.map((s) => ({ root: s.root, total: s.total, leaves: s.leaves.length }));
}

/** A claim of one leaf, ready for the `Claim` redeemer. */
export function claimItem(leaf: EpochLeaf): ClaimItem {
  return { index: leaf.index, beneficiary: leaf.beneficiary, amount: leaf.amount, proof: leaf.proof };
}

/**
 * How many shards an epoch has beyond what its leaves need: they fit in
 * ceil(leaves / 2,048). Without a bounty extra shards are harmless. With one,
 * each offers bounties of its own, so an operator could add shards to earn
 * more (spec/operator-bounty.md, "Trust").
 */
export function extraShards(leaves: number[]): number {
  return leaves.length - Math.ceil(leaves.reduce((acc, n) => acc + n, 0) / MAX_LEAVES);
}

/** The result of checking an epoch file. */
export type EpochCheck = {
  ok: boolean;
  problems: string[];
  /** Per shard: the root and total recomputed from the leaves. */
  shards: { shard: number; root: string | null; total: bigint; leaves: number; ok: boolean }[];
};

/**
 * Recompute every shard's root and total from its leaves, and check every
 * proof and every rule the validator applies at post and claim time. Never
 * throws: problems are listed.
 */
export function verifyEpoch(epoch: Epoch): EpochCheck {
  const problems: string[] = [];
  if (!/^[0-9a-f]{56}$/.test(epoch.campaign)) problems.push("campaign id is not 28 bytes of hex");
  if (epoch.shards.length < 1 || epoch.shards.length > MAX_SHARDS) {
    problems.push(`an epoch has 1..${MAX_SHARDS} shards, this one ${epoch.shards.length}`);
  }
  const shards = epoch.shards.map((s, i) => {
    const before = problems.length;
    const where = `shard ${s.shard}`;
    if (s.shard !== i) problems.push(`${where} is listed at position ${i}`);
    if (s.leaves.length < 1 || s.leaves.length > MAX_LEAVES) {
      problems.push(`${where} has ${s.leaves.length} leaves (1..${MAX_LEAVES})`);
    }
    s.leaves.forEach((leaf, j) => {
      if (leaf.index !== j) problems.push(`${where}: leaf ${j} has index ${leaf.index}`);
      if (leaf.amount <= 0n || leaf.amount > MAX_U64) {
        problems.push(`${where}: leaf ${j} has amount ${leaf.amount}`);
      }
    });
    let root: string | null = null;
    let total = 0n;
    try {
      const tree = buildTree(s.leaves);
      root = tree.root;
      total = tree.total;
      if (root !== s.root.toLowerCase()) problems.push(`${where}: root ${s.root} != recomputed ${root}`);
      if (total !== s.total) problems.push(`${where}: total ${s.total} != recomputed ${total}`);
      s.leaves.forEach((leaf, j) => {
        if (!verify(s.root, s.total, leaf, leaf.proof)) {
          problems.push(`${where}: the proof of leaf ${j} does not verify`);
        }
      });
    } catch (err) {
      problems.push(`${where}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { shard: s.shard, root, total, leaves: s.leaves.length, ok: problems.length === before };
  });
  const sum = epoch.shards.reduce((acc, s) => acc + s.total, 0n);
  if (sum !== epoch.total) problems.push(`epoch total ${epoch.total} != Σ shard totals ${sum}`);
  return { ok: problems.length === 0, problems, shards };
}

/**
 * Check an epoch's leaves against the campaign's own rules, as its operator
 * must before posting and a watcher after: no leaf below the minimum, and with
 * a bounty no more shards than the leaves need, and none but the last with
 * less than a full batch. `shards` are those at fault, all of them when the
 * split is.
 */
export function checkAgainstCampaign(
  epoch: Epoch,
  campaign: Pick<CampaignDatum, "bounty" | "bountyBatch" | "minLeaf">,
): { problems: string[]; shards: number[] } {
  const { bounty, bountyBatch, minLeaf } = campaign;
  const problems: string[] = [];
  const wrong = new Set<number>();
  for (const s of epoch.shards) {
    const small = s.leaves.filter((leaf) => leaf.amount < minLeaf).length;
    if (small > 0) {
      problems.push(`shard ${s.shard}: ${small} leaf(s) below the campaign's minimum of ${minLeaf}`);
      wrong.add(s.shard);
    }
  }
  if (bounty > 0n) {
    const extra = extraShards(epoch.shards.map((s) => s.leaves.length));
    if (extra > 0) {
      problems.push(
        `${epoch.shards.length} shards, ${extra} more than the leaves need: each offers bounties of its own`,
      );
      for (const s of epoch.shards) wrong.add(s.shard);
    }
    for (const s of epoch.shards.slice(0, -1)) {
      if (s.leaves.length < bountyBatch) {
        problems.push(`shard ${s.shard} has ${s.leaves.length} leaves, fewer than the bounty's batch of ${bountyBatch}`);
        wrong.add(s.shard);
      }
    }
  }
  return { problems, shards: [...wrong].sort((a, b) => a - b) };
}

// ---------------------------------------------------------------------------
// JSON (amounts as decimal strings)
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function asObject(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${what}: expected an object`);
  }
  return value as Json;
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what}: expected a list`);
  return value;
}

/** A whole number written as a decimal string (or a JSON number). */
export function asBigInt(value: unknown, what: string): bigint {
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "bigint") return value;
  throw new Error(`${what}: expected a whole number`);
}

function asNumber(value: unknown, what: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  throw new Error(`${what}: expected a whole number`);
}

function asHex(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^([0-9a-fA-F]{2})*$/.test(value)) {
    throw new Error(`${what}: expected hex`);
  }
  return value.toLowerCase();
}

export function asCredential(value: unknown, what: string): Credential {
  const c = asObject(value, what);
  if (c.kind !== "key" && c.kind !== "script") throw new Error(`${what}.kind: key or script`);
  const hash = asHex(c.hash, `${what}.hash`);
  if (hash.length !== 56) throw new Error(`${what}.hash: expected 28 bytes`);
  return { kind: c.kind, hash };
}

/** The epoch as JSON, amounts as strings. */
export function epochToJson(epoch: Epoch): string {
  return JSON.stringify(
    epoch,
    (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}

/** Read an epoch file. Throws on a malformed file; `verifyEpoch` checks its contents. */
export function epochFromJson(text: string): Epoch {
  const json = asObject(JSON.parse(text), "epoch file");
  const period = json.period === undefined ? undefined : asObject(json.period, "period");
  if (json.terms !== undefined && !/^[0-9a-fA-F]{64}$/.test(String(json.terms))) {
    throw new Error("terms: expected the 32-byte hash of the campaign's terms, in hex");
  }
  return {
    campaign: asHex(json.campaign, "campaign"),
    epoch: asNumber(json.epoch, "epoch"),
    ...(json.terms !== undefined && { terms: String(json.terms).toLowerCase() }),
    total: asBigInt(json.total, "total"),
    shards: asArray(json.shards, "shards").map((value, i) => {
      const s = asObject(value, `shards[${i}]`);
      return {
        shard: asNumber(s.shard, `shards[${i}].shard`),
        root: asHex(s.root, `shards[${i}].root`),
        total: asBigInt(s.total, `shards[${i}].total`),
        leaves: asArray(s.leaves, `shards[${i}].leaves`).map((leafValue, j) => {
          const where = `shards[${i}].leaves[${j}]`;
          const leaf = asObject(leafValue, where);
          return {
            index: asNumber(leaf.index, `${where}.index`),
            beneficiary: asCredential(leaf.beneficiary, `${where}.beneficiary`),
            ...(typeof leaf.address === "string" && { address: leaf.address }),
            amount: asBigInt(leaf.amount, `${where}.amount`),
            proof: asArray(leaf.proof, `${where}.proof`).map((stepValue, k) => {
              const step = asObject(stepValue, `${where}.proof[${k}]`);
              if (typeof step.left !== "boolean") throw new Error(`${where}.proof[${k}].left: boolean`);
              return {
                hash: asHex(step.hash, `${where}.proof[${k}].hash`),
                sum: asBigInt(step.sum, `${where}.proof[${k}].sum`),
                left: step.left,
              };
            }),
          };
        }),
      };
    }),
    ...(period && {
      period: { start: asNumber(period.start, "period.start"), end: asNumber(period.end, "period.end") },
    }),
    ...(typeof json.balanceDays === "string" && { balanceDays: json.balanceDays }),
  };
}

/** Allocations as JSON, the input of `epoch-post`. */
export function allocationsToJson(result: AllocationResult & { period?: { start: number; end: number } }): string {
  return JSON.stringify(
    {
      ...(result.period && { period: result.period }),
      balanceDays: result.balanceDays,
      allocations: result.allocations,
    },
    (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}

/**
 * Read allocations: either `{ allocations: [...] }` (what `allocationsToJson`
 * writes, with optional `period` and `balanceDays`) or a bare list. Each entry
 * names its beneficiary by `beneficiary` (a credential) or by `address`.
 */
export function allocationsFromJson(text: string): {
  allocations: Allocation[];
  period?: { start: number; end: number };
  balanceDays?: string;
} {
  const parsed: unknown = JSON.parse(text);
  const json: Json = Array.isArray(parsed) ? { allocations: parsed } : asObject(parsed, "allocations file");
  const allocations = asArray(json.allocations, "allocations").map((value, i) => {
    const entry = asObject(value, `allocations[${i}]`);
    const address = typeof entry.address === "string" ? entry.address : undefined;
    const beneficiary =
      entry.beneficiary !== undefined
        ? asCredential(entry.beneficiary, `allocations[${i}].beneficiary`)
        : address !== undefined
          ? paymentCredentialOf(address)
          : (() => {
              throw new Error(`allocations[${i}]: needs a beneficiary or an address`);
            })();
    return {
      beneficiary,
      ...(address !== undefined && { address }),
      amount: asBigInt(entry.amount, `allocations[${i}].amount`),
    };
  });
  const period = json.period === undefined ? undefined : asObject(json.period, "period");
  return {
    allocations,
    ...(period && {
      period: { start: asNumber(period.start, "period.start"), end: asNumber(period.end, "period.end") },
    }),
    ...(typeof json.balanceDays === "string" && { balanceDays: json.balanceDays }),
  };
}

/**
 * A snapshots file: the input of `allocate`, which the `snapshot` command
 * writes (see ./snapshots.ts). The epoch is [start, end); each snapshot's
 * balances hold until the next snapshot.
 */
export type SnapshotFile = {
  /** The asset the balances are of, as POLICY.NAME (hex), when recorded. */
  asset?: string;
  /** The network the balances were read on, when recorded. */
  network?: string;
  start: number;
  end: number;
  budget?: bigint;
  /** Credentials that do not qualify, such as a pool script. */
  exclude: Credential[];
  /** Ordered by time. */
  snapshots: Snapshot[];
};

/**
 * Read balance snapshots: `{ asset?, network?, start?, end?, budget?,
 * exclude?, snapshots: [{ time, balances }] }`. Without `start` and `end`, the
 * epoch runs from the first snapshot to the last.
 */
export function snapshotsFromJson(text: string): SnapshotFile {
  const json = asObject(JSON.parse(text), "snapshots file");
  const snapshots = asArray(json.snapshots, "snapshots")
    .map((value, i) => {
      const s = asObject(value, `snapshots[${i}]`);
      return {
        time: asNumber(s.time, `snapshots[${i}].time`),
        balances: asArray(s.balances, `snapshots[${i}].balances`).map((h, j) => {
          const where = `snapshots[${i}].balances[${j}]`;
          const holding = asObject(h, where);
          return {
            ...(typeof holding.address === "string" && { address: holding.address }),
            ...(holding.credential !== undefined && {
              credential: asCredential(holding.credential, `${where}.credential`),
            }),
            balance: asBigInt(holding.balance, `${where}.balance`),
          };
        }),
      };
    })
    .sort((a, b) => a.time - b.time);
  const first = snapshots[0]?.time;
  const last = snapshots[snapshots.length - 1]?.time;
  if ((json.start === undefined || json.end === undefined) && first === undefined) {
    throw new Error("snapshots file: no snapshots, and no start and end");
  }
  return {
    ...(typeof json.asset === "string" && { asset: json.asset }),
    ...(typeof json.network === "string" && { network: json.network }),
    start: json.start === undefined ? first! : asNumber(json.start, "start"),
    end: json.end === undefined ? last! : asNumber(json.end, "end"),
    ...(json.budget !== undefined && { budget: asBigInt(json.budget, "budget") }),
    exclude:
      json.exclude === undefined
        ? []
        : asArray(json.exclude, "exclude").map((c, i) => asCredential(c, `exclude[${i}]`)),
    snapshots,
  };
}

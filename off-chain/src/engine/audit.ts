import type { Credential } from "@contracts-library/meshjs";

import { type Allocation, allocate, credentialKey, type Epoch, type SnapshotFile } from "./rewards.js";
import { minRewardOf, type Terms, termsFromJson, termsHash } from "./terms.js";

// Holding an epoch to the campaign's terms. A root can be checked against its
// published leaves (`verifyEpoch` in ./rewards.ts), but only the terms say
// what the leaves should be. Given the terms file the campaign commits to on
// chain and the snapshots the epoch was computed from, `auditEpoch` recomputes
// the allocation and compares it with the epoch file, leaf by leaf.
//
// Pure, and safe in a browser.

const iso = (ms: number) => new Date(ms).toISOString();
const credentialText = (c: Credential) => `${c.kind}:${c.hash}`;

/** Where a snapshots file departs from the terms: its asset or its exclusions. Empty when it fits. */
export function snapshotsMatchTerms(file: SnapshotFile, terms: Terms): string[] {
  const problems: string[] = [];
  if (file.asset === undefined) {
    problems.push("the snapshots file does not record its asset");
  } else if (file.asset.toLowerCase() !== terms.asset) {
    problems.push(`the snapshots are of ${file.asset}; the terms reward holders of ${terms.asset}`);
  }
  const have = new Map(file.exclude.map((c) => [credentialKey(c), c]));
  const want = new Map(terms.exclude.map((c) => [credentialKey(c), c]));
  const extra = [...have].filter(([k]) => !want.has(k)).map(([, c]) => credentialText(c));
  const missing = [...want].filter(([k]) => !have.has(k)).map(([, c]) => credentialText(c));
  if (extra.length > 0) problems.push(`the snapshots file excludes ${extra.join(", ")}, which the terms do not`);
  if (missing.length > 0) problems.push(`the terms exclude ${missing.join(", ")}, which the snapshots file does not`);
  return problems;
}

/** The verdict on one epoch. */
export type EpochAudit = {
  /** Nothing is wrong, with the inputs or with the epoch. */
  ok: boolean;
  /**
   * The inputs do not fit together: a terms file that is not the one the
   * campaign commits to, or snapshots of another asset. No verdict on the
   * epoch can follow from them.
   */
  inputProblems: string[];
  /** Where the epoch departs from what the terms give. */
  problems: string[];
  /** Shards holding at least one leaf that departs from the terms. */
  shards: number[];
  /** The allocation the terms give, from the snapshots. */
  expected: Allocation[];
};

/** Most leaf differences listed one by one; the rest are counted. */
const LISTED = 10;

/**
 * Recompute an epoch from `snapshots` under the terms the campaign commits to
 * (`committed`, the datum's hash) and compare it with the epoch file. The
 * terms are given as the text that was fetched, so its hash is checked
 * exactly. The epoch's budget is the epoch file's total. Terms with a minimum
 * reward are applied as the operator must: whoever falls below it is owed
 * nothing, and an epoch in which nobody reaches it should not exist.
 */
export function auditEpoch(input: {
  epoch: Epoch;
  committed: string;
  termsText: string;
  snapshots: SnapshotFile;
}): EpochAudit {
  const { epoch, snapshots } = input;
  const committed = input.committed.toLowerCase();
  const inputProblems: string[] = [];
  const hash = termsHash(input.termsText);
  if (hash !== committed) {
    inputProblems.push(`the terms file hashes to ${hash}, but the campaign commits to ${committed}`);
  }
  let terms: Terms | undefined;
  try {
    terms = termsFromJson(input.termsText);
  } catch (err) {
    inputProblems.push(err instanceof Error ? err.message : String(err));
  }
  if (terms !== undefined) inputProblems.push(...snapshotsMatchTerms(snapshots, terms));
  if (terms === undefined || inputProblems.length > 0) {
    return { ok: false, inputProblems, problems: [], shards: [], expected: [] };
  }

  const problems: string[] = [];
  if (epoch.terms !== undefined && epoch.terms !== committed) {
    problems.push(`the epoch file names terms ${epoch.terms}; the campaign commits to ${committed}`);
  }
  if (epoch.period !== undefined && (epoch.period.start !== snapshots.start || epoch.period.end !== snapshots.end)) {
    problems.push(
      `the epoch was allocated over ${iso(epoch.period.start)} to ${iso(epoch.period.end)}; ` +
        `the snapshots cover ${iso(snapshots.start)} to ${iso(snapshots.end)}`,
    );
  }
  let expected: Allocation[];
  try {
    expected = allocate({
      budget: epoch.total,
      start: snapshots.start,
      end: snapshots.end,
      snapshots: snapshots.snapshots,
      exclude: terms.exclude,
      minReward: minRewardOf(terms),
    }).allocations;
  } catch (err) {
    problems.push(`the snapshots give no allocation: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, inputProblems, problems, shards: [], expected: [] };
  }

  if (expected.length === 0) {
    problems.push(
      `nobody reaches the minimum reward of ${minRewardOf(terms)}, so the terms give no reward in this epoch`,
    );
  }

  // Every leaf against what the terms give its beneficiary.
  const owed = new Map(expected.map((a) => [credentialKey(a.beneficiary), a]));
  const paid = new Set<string>();
  const differences: string[] = [];
  const shards = new Set<number>();
  for (const shard of epoch.shards) {
    for (const leaf of shard.leaves) {
      const key = credentialKey(leaf.beneficiary);
      const where = `shard ${shard.shard}, leaf ${leaf.index}`;
      const due = owed.get(key);
      if (paid.has(key)) {
        differences.push(`${where} pays ${credentialText(leaf.beneficiary)} a second time`);
      } else if (due === undefined) {
        differences.push(`${where} pays ${leaf.amount} to ${credentialText(leaf.beneficiary)}, whom the terms give nothing`);
      } else if (due.amount !== leaf.amount) {
        differences.push(`${where} pays ${leaf.amount} to ${credentialText(leaf.beneficiary)}; the terms give ${due.amount}`);
      } else {
        paid.add(key);
        continue;
      }
      paid.add(key);
      shards.add(shard.shard);
    }
  }
  for (const [key, due] of owed) {
    if (!paid.has(key)) differences.push(`no leaf pays ${credentialText(due.beneficiary)} the ${due.amount} the terms give`);
  }
  problems.push(...differences.slice(0, LISTED));
  if (differences.length > LISTED) problems.push(`and ${differences.length - LISTED} more differences`);

  return {
    ok: problems.length === 0,
    inputProblems,
    problems,
    shards: [...shards].sort((a, b) => a - b),
    expected,
  };
}

/** How much shorter than the terms' epoch length is still on schedule: clocks drift, and jobs start late. */
const SCHEDULE_SLACK = 0.1;

/**
 * Was this epoch posted faster than the terms' epoch length allows? Every epoch
 * may end in a short shard that earns a bounty, so posting many small epochs
 * earns more of them.
 *
 * `opened` gives when claims open for each epoch with shards on chain, which
 * is when it was posted plus the campaign's window, the same for all. The
 * epoch is measured from the earliest of them, so one posted late does not
 * count against the next one posted on time. The period the file was allocated
 * over, when it names one, must last an epoch too. Returns what is wrong.
 */
export function checkSchedule(input: {
  epoch: Pick<Epoch, "epoch" | "period">;
  /** The terms' epoch length, in ms. */
  length: number;
  opened: { epoch: number; claimableAt: number }[];
}): string[] {
  const { epoch, length, opened } = input;
  const problems: string[] = [];
  const least = length * (1 - SCHEDULE_SLACK);
  const hours = (ms: number) => ms < 3_600_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 3_600_000).toFixed(2)} h`;
  const own = opened.find((o) => o.epoch === epoch.epoch);
  const first = opened
    .filter((o) => o.epoch < epoch.epoch)
    .reduce<{ epoch: number; claimableAt: number } | undefined>(
      (a, o) => (a === undefined || o.epoch < a.epoch ? o : a),
      undefined,
    );
  if (own !== undefined && first !== undefined) {
    const epochs = epoch.epoch - first.epoch;
    const took = own.claimableAt - first.claimableAt;
    if (took < epochs * least) {
      problems.push(
        `epoch ${epoch.epoch} was posted ${hours(took)} after epoch ${first.epoch}; ` +
          `the terms' epochs of ${hours(length)} make that ${hours(epochs * length)}`,
      );
    }
  }
  if (epoch.period !== undefined && epoch.period.end - epoch.period.start < least) {
    problems.push(
      `the file covers ${hours(epoch.period.end - epoch.period.start)}; the terms' epochs last ${hours(length)}`,
    );
  }
  return problems;
}

import type { Credential } from "@contracts-library/meshjs";

import { formatAda } from "./engine/bounty.js";
import { paymentCredentialOf } from "./engine/data.js";
import { credentialKey, decimal, type Epoch, type SnapshotFile } from "./engine/rewards.js";

// What `campaign-impact` reports: how deposits moved before, during and after a
// campaign, what the extra ones cost, and how much stayed
// (spec/campaign-impact.md). `report` says what a campaign paid for; this says
// what changed while it ran. It does not prove the campaign caused the change.
//
// Balances hold from one snapshot to the next, and nothing is assumed about
// time outside the first and the latest one. What was not observed is reported
// as unknown (undefined), never as zero.
//
// Pure: no Node-only dependencies.

const DAY = 86_400_000;

/** The qualifying balances of one asset over time, one total per credential. */
export type Series = {
  asset?: string;
  points: { time: number; balances: Map<string, bigint> }[];
};

function sameBalances(a: Map<string, bigint>, b: Map<string, bigint>): boolean {
  return a.size === b.size && [...a].every(([key, balance]) => b.get(key) === balance);
}

/**
 * Several snapshots files of one asset as one series. Whoever any of the files
 * excludes is left out throughout, so that a change of exclusions cannot look
 * like a deposit. A snapshot may be in two files (the one that closes an epoch
 * may open the next), but the two must agree.
 */
export function mergeSnapshots(files: SnapshotFile[]): Series {
  if (files.length === 0) throw new Error("No snapshots files");
  for (const field of ["asset", "network"] as const) {
    const values = new Set(files.map((f) => f[field]));
    if (values.size > 1) {
      throw new Error(`The snapshots files differ in ${field}: ${[...values].map((v) => v ?? "none given").join(", ")}`);
    }
  }
  const excluded = new Set(files.flatMap((f) => f.exclude.map((c: Credential) => credentialKey(c))));
  const points = new Map<number, Map<string, bigint>>();
  for (const file of files) {
    for (const snapshot of file.snapshots) {
      const balances = new Map<string, bigint>();
      for (const holding of snapshot.balances) {
        if (holding.balance < 0n) throw new Error("A balance cannot be negative");
        if (holding.credential === undefined && holding.address === undefined) {
          throw new Error("A holding needs an address or a credential");
        }
        const key = credentialKey(holding.credential ?? paymentCredentialOf(holding.address!));
        if (holding.balance === 0n || excluded.has(key)) continue;
        balances.set(key, (balances.get(key) ?? 0n) + holding.balance);
      }
      const known = points.get(snapshot.time);
      if (known !== undefined && !sameBalances(known, balances)) {
        throw new Error(`Two different snapshots at ${new Date(snapshot.time).toISOString()}`);
      }
      points.set(snapshot.time, balances);
    }
  }
  const asset = files[0]!.asset;
  return {
    ...(asset !== undefined && { asset }),
    points: [...points].map(([time, balances]) => ({ time, balances })).sort((a, b) => a.time - b.time),
  };
}

const sum = (values: Iterable<bigint>): bigint => [...values].reduce((acc, v) => acc + v, 0n);

/** Σ balance × ms per credential over [from, to). */
function weights(series: Series, from: number, to: number): Map<string, bigint> {
  const out = new Map<string, bigint>();
  series.points.forEach((point, i) => {
    const a = Math.max(point.time, from);
    const b = Math.min(series.points[i + 1]?.time ?? to, to);
    if (b <= a) return;
    for (const [key, balance] of point.balances) out.set(key, (out.get(key) ?? 0n) + balance * BigInt(b - a));
  });
  return out;
}

/** The longest time between two snapshots that overlaps [from, to). */
function longestGap(series: Series, from: number, to: number): number {
  let longest = 0;
  for (let i = 1; i < series.points.length; i++) {
    const [a, b] = [series.points[i - 1]!.time, series.points[i]!.time];
    if (a < to && b > from) longest = Math.max(longest, b - a);
  }
  return longest;
}

export type Period = { from: number; to: number };

export type ImpactInput = {
  series: Series;
  /** When rewards started and stopped counting. POSIX ms. */
  start: number;
  end: number;
  /** Nothing could be deposited before `start`: the level before is a known zero. */
  launch?: boolean;
  /** A similar asset that had no campaign, over the same time. */
  compare?: Series;
  /** Days after `end` at which to look at what stayed. */
  retention?: number[];
};

export type Impact = {
  /** The part of the campaign the snapshots cover. */
  during: Period;
  /** Whether that is only part of it, so that costs for the whole would mislead. */
  partial: boolean;
  /** The time before it that the baseline averages; undefined when none was observed. */
  before?: Period;
  launch: boolean;
  longestGap: number;
  /** Average balance over each period, rounded down. */
  averageBefore?: bigint;
  averageDuring: bigint;
  /**
   * How the average moved, by wallet: came + added − withdrew. Undefined
   * without a baseline.
   */
  change?: {
    net: bigint;
    /** From wallets that held nothing in the baseline. */
    came: bigint;
    /** More held by wallets that were there. */
    added: bigint;
    /** Less held by wallets that were there. */
    withdrew: bigint;
    /** Held by the same wallets before and during: paid for, but not extra. */
    stayed: bigint;
    /** Net change × the period, in balance × ms. */
    extraWeight: bigint;
  };
  /** Balance × ms over the campaign. */
  weight: bigint;
  holders: number;
  /** Change of the average in thousandths of the baseline; undefined when there is none, or it is zero. */
  growth?: bigint;
  /** The same for the asset compared with, over the same periods. */
  compareGrowth?: bigint;
  /** Share of the campaign's balance-time of its largest 1 and 10 wallets, in thousandths. */
  top1: bigint;
  top10: bigint;
  /** The level when the campaign ended: its last snapshot before `end`. Undefined while it runs. */
  atEnd?: { time: number; total: bigint };
  retention: {
    days: number;
    /** Undefined when no snapshot reaches that far. */
    result?: {
      total: bigint;
      /** Of what each wallet held at the end, the part it still holds, in thousandths. */
      kept?: bigint;
      /** Of the rise over the baseline at the end, the part still there, in thousandths. */
      riseKept?: bigint;
    };
  }[];
};

/** The average level change between two periods, in thousandths of the first. */
function growthOf(series: Series, before: Period, during: Period): bigint | undefined {
  const base = sum(weights(series, before.from, before.to).values()) * BigInt(during.to - during.from);
  const now = sum(weights(series, during.from, during.to).values()) * BigInt(before.to - before.from);
  return base === 0n ? undefined : ((now - base) * 1000n) / base;
}

export function measureImpact(input: ImpactInput): Impact {
  const { series, start, end, launch = false } = input;
  if (!(Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start)) {
    throw new Error("The campaign must end after it starts (POSIX ms)");
  }
  const first = series.points[0]?.time;
  const last = series.points[series.points.length - 1]?.time;
  if (first === undefined || last === undefined) throw new Error("The snapshots files hold no snapshots");
  const during = { from: Math.max(start, first), to: Math.min(end, last) };
  if (during.to <= during.from) throw new Error("No two snapshots span any of the campaign");
  if (launch && series.points.some((p) => p.time < start && p.balances.size > 0)) {
    throw new Error("There were deposits before the campaign, so it did not start with the launch");
  }

  const held = weights(series, during.from, during.to);
  const weight = sum(held.values());
  const span = BigInt(during.to - during.from);
  const before = !launch && first < start ? { from: first, to: start } : undefined;

  let change: Impact["change"];
  let averageBefore: bigint | undefined;
  if (launch || before !== undefined) {
    const base = before === undefined ? new Map<string, bigint>() : weights(series, before.from, before.to);
    const baseSpan = before === undefined ? 1n : BigInt(before.to - before.from);
    averageBefore = sum(base.values()) / baseSpan;
    // Both averages over one denominator, so that the parts add up exactly.
    let [came, added, withdrew, stayed] = [0n, 0n, 0n, 0n];
    for (const key of new Set([...base.keys(), ...held.keys()])) {
      const was = (base.get(key) ?? 0n) * span;
      const is = (held.get(key) ?? 0n) * baseSpan;
      if (was === 0n) came += is;
      else if (is >= was) added += is - was;
      else withdrew += was - is;
      stayed += is < was ? is : was;
    }
    const net = came + added - withdrew;
    const scale = span * baseSpan;
    change = {
      net: net / scale,
      came: came / scale,
      added: added / scale,
      withdrew: withdrew / scale,
      stayed: stayed / scale,
      extraWeight: net / baseSpan,
    };
  }

  const ranked = [...held.values()].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  const share = (n: number) => (weight === 0n ? 0n : (sum(ranked.slice(0, n)) * 1000n) / weight);

  // The last snapshot before the end: one taken at the end already shows who
  // left the moment rewards stopped.
  const closing = last < end ? undefined : series.points.filter((p) => p.time < end).at(-1);
  const closingTotal = closing && sum(closing.balances.values());
  const retention = (input.retention ?? []).map((days): Impact["retention"][number] => {
    const at = end + days * DAY;
    const point = series.points.filter((p) => p.time <= at).at(-1);
    if (closing === undefined || closingTotal === undefined || point === undefined || last < at) return { days };
    const total = sum(point.balances.values());
    const kept = sum(
      [...closing.balances].map(([key, was]) => {
        const is = point.balances.get(key) ?? 0n;
        return is < was ? is : was;
      }),
    );
    const rise = averageBefore === undefined ? 0n : closingTotal - averageBefore;
    return {
      days,
      result: {
        total,
        ...(closingTotal > 0n && { kept: (kept * 1000n) / closingTotal }),
        ...(rise > 0n && { riseKept: ((total - averageBefore!) * 1000n) / rise }),
      },
    };
  });

  const growth = before && growthOf(series, before, during);
  // Only over the very same periods: otherwise the two say different things.
  const other = input.compare;
  const covered =
    other !== undefined &&
    before !== undefined &&
    other.points.length > 0 &&
    other.points[0]!.time <= before.from &&
    other.points[other.points.length - 1]!.time >= during.to;
  const compareGrowth = covered ? growthOf(other, before, during) : undefined;

  return {
    during,
    partial: during.from > start || during.to < end,
    ...(before && { before }),
    launch,
    longestGap: longestGap(series, during.from, during.to),
    ...(averageBefore !== undefined && { averageBefore }),
    averageDuring: weight / span,
    ...(change && { change }),
    weight,
    holders: held.size,
    ...(growth !== undefined && { growth }),
    ...(compareGrowth !== undefined && { compareGrowth }),
    top1: share(1),
    top10: share(10),
    ...(closing && { atEnd: { time: closing.time, total: closingTotal! } }),
    retention,
  };
}

/** What the campaign spent. Rewards and bounties add up only when both are ada. */
export type ImpactCost = { rewards?: bigint; rewardIsAda?: boolean; bounties?: bigint };

/** The rewards epoch files commit to, each epoch counted once, for epochs inside the campaign. */
export function rewardsOf(epochs: Epoch[], start: number, end: number): bigint {
  const seen = new Set<number>();
  let total = 0n;
  for (const epoch of epochs) {
    if (epoch.campaign !== epochs[0]!.campaign) throw new Error("The epoch files are of different campaigns");
    if (seen.has(epoch.epoch)) throw new Error(`Epoch ${epoch.epoch} is given twice`);
    seen.add(epoch.epoch);
    if (epoch.period === undefined) throw new Error(`Epoch ${epoch.epoch} does not record its period`);
    if (epoch.period.start < start || epoch.period.end > end) {
      throw new Error(`Epoch ${epoch.epoch} is not inside the campaign's start and end`);
    }
    total += epoch.total;
  }
  return total;
}

function percent(thousandths: bigint): string {
  const sign = thousandths < 0n ? "-" : "";
  return `${sign}${decimal(thousandths < 0n ? -thousandths : thousandths, 10n, 1)}%`;
}

const signed = (n: bigint): string => (n > 0n ? `+${n}` : `${n}`);
const date = (time: number): string => new Date(time).toISOString();
const days = (ms: number): string => decimal(BigInt(ms), BigInt(DAY), 1);

/** The lines `campaign-impact` prints. */
export function formatImpact(impact: Impact, cost: ImpactCost = {}, compared = false): string[] {
  const { during, before, change } = impact;
  const lines = [
    `Campaign:          ${date(during.from)} to ${date(during.to)} (${days(during.to - during.from)} days observed)`,
    `  longest gap:     ${decimal(BigInt(impact.longestGap), 3_600_000n, 1)} hours between snapshots`,
    impact.launch
      ? "Before:            nothing could be deposited (launch)"
      : before === undefined
        ? "Before:            unknown, no snapshot from before the campaign"
        : `Before:            ${date(before.from)} to ${date(before.to)} (${days(before.to - before.from)} days)`,
    "",
    "Average deposits",
    `  before:          ${impact.averageBefore ?? "unknown"}`,
    `  during:          ${impact.averageDuring}, ${impact.holders} wallet(s)`,
  ];
  if (change === undefined) {
    lines.push("  change:          unknown without a baseline");
  } else {
    lines.push(
      `  change:          ${signed(change.net)}${impact.growth === undefined ? "" : ` (${percent(impact.growth)})`}`,
      `    new wallets:   ${signed(change.came)}`,
      `    added:         ${signed(change.added)} by wallets already there`,
      `    withdrawn:     ${signed(-change.withdrew)} by wallets already there`,
      `  already there:   ${change.stayed}, rewarded but not extra`,
    );
  }
  if (compared) {
    lines.push(
      impact.compareGrowth === undefined || impact.growth === undefined
        ? "  compared with:   unknown, the other asset's snapshots do not cover the same time"
        : `  compared with:   ${percent(impact.compareGrowth)} for the other asset, a difference of ` +
            `${decimal(absolute(impact.growth - impact.compareGrowth), 10n, 1)} points ` +
            `${impact.growth >= impact.compareGrowth ? "in this campaign's favour" : "against this campaign"}`,
    );
  }
  lines.push(`  concentration:   ${percent(impact.top1)} with the largest wallet, ${percent(impact.top10)} with the largest 10`);

  lines.push("", "Cost");
  if (impact.partial) lines.push("  the snapshots cover only part of the campaign: give the costs of that part");
  const amounts: [string, bigint | undefined, boolean][] =
    cost.rewardIsAda && cost.rewards !== undefined && cost.bounties !== undefined
      ? [["rewards + bounties", cost.rewards + cost.bounties, true]]
      : [
          ["rewards", cost.rewards, cost.rewardIsAda ?? false],
          ["bounties", cost.bounties, true],
        ];
  for (const [what, amount, isAda] of amounts) {
    if (amount === undefined) {
      lines.push(`  ${what}: not given, so not counted`);
      continue;
    }
    const unit = isAda ? "lovelace" : "reward units";
    lines.push(`  ${what}: ${isAda ? `${formatAda(amount)} ada` : `${amount} reward units`}`);
    if (impact.weight > 0n) {
      lines.push(`    per unit deposited for a day:  ${perDay(amount, impact.weight)} ${unit}`);
    }
    lines.push(
      change === undefined
        ? "    per extra unit for a day:      unknown without a baseline"
        : change.extraWeight <= 0n
          ? "    per extra unit for a day:      none, deposits did not rise"
          : `    per extra unit for a day:      ${perDay(amount, change.extraWeight)} ${unit}`,
    );
  }

  if (impact.retention.length > 0) {
    lines.push("", "After rewards stopped");
    if (impact.atEnd === undefined) lines.push("  the snapshots do not reach the end of the campaign");
    else lines.push(`  at the end:      ${impact.atEnd.total} (${date(impact.atEnd.time)})`);
    for (const { days: n, result } of impact.retention) {
      const parts = result && [
        `${result.total} deposited`,
        ...(result.kept === undefined ? [] : [`${percent(result.kept)} of the closing balances kept by the same wallets`]),
        ...(result.riseKept === undefined ? [] : [`${percent(result.riseKept)} of the rise left`]),
      ];
      lines.push(`  after ${`${n} days:`.padEnd(11)}${parts?.join(", ") ?? "not observed yet"}`);
    }
  }
  lines.push("", "This shows what changed while the campaign ran, not that the campaign caused it.");
  return lines;
}

const absolute = (n: bigint): bigint => (n < 0n ? -n : n);

/** `amount` per unit of balance held for one day. */
function perDay(amount: bigint, weight: bigint): string {
  return decimal(amount * BigInt(DAY), weight, 6);
}

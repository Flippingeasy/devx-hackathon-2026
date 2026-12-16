import type { Credential } from "@contracts-library/meshjs";

import type { AssetHolder, SnapshotEntry } from "../engine/snapshots.js";

// Where a campaign's qualifying balances come from (spec/fluid-adapter.md). A
// token that only ever sits in its owner's wallet needs nothing but a holder
// list. A token that also backs loans, or a product that records deposits some
// other way, needs a reader that knows whose each position is. Each such
// reader is a `PositionSource`; everything after it sees only the report.
//
// Every unit a source sees ends up in exactly one of three places: credited to
// an address, excluded for a stated reason, or unresolved. Nothing is dropped.

/** Units that earn nothing, and why. */
export type Uncredited = {
  /** The output holding them (`txHash#index`), or the address when they are held directly. */
  where: string;
  amount: bigint;
  /** A short code, to group by. */
  reason: string;
  /** The same for people to read. */
  detail: string;
};

/** What a source read at one point in time. */
export type PositionReport = {
  /** One row per address. */
  credited: AssetHolder[];
  /** Left out by rule: the terms' exclusions, or debt taken off. */
  excluded: Uncredited[];
  /** Whose these are could not be established. */
  unresolved: Uncredited[];
  /** Everything the source read; the three lists add up to it. */
  total: bigint;
};

/** Reads who holds how much of one asset, now. */
export interface PositionSource {
  /** What is read and how, for logs. */
  readonly name: string;
  /** The asset the amounts are counted in, as `assetText` writes it. */
  readonly asset: string;
  read(): Promise<PositionReport>;
}

export function sumOf(rows: { amount: bigint }[]): bigint {
  return rows.reduce((acc, r) => acc + r.amount, 0n);
}

/** Throw unless the report's three lists add up to its total, with one row per address. */
export function checkReport(report: PositionReport): void {
  const credited = report.credited.reduce((acc, h) => acc + h.quantity, 0n);
  const counted = credited + sumOf(report.excluded) + sumOf(report.unresolved);
  if (counted !== report.total) {
    throw new Error(`The report accounts for ${counted} of ${report.total} units`);
  }
  const negative =
    report.credited.some((h) => h.quantity < 0n) ||
    [...report.excluded, ...report.unresolved].some((r) => r.amount < 0n);
  if (negative) throw new Error("The report holds a negative amount");
  if (new Set(report.credited.map((h) => h.address)).size !== report.credited.length) {
    throw new Error("The report credits an address twice");
  }
}

/**
 * The report as one entry for `appendSnapshot`.
 *
 * A snapshots file has no place for unresolved units, and leaving them out
 * raises everyone else's share. So this throws when more than `tolerance` of
 * them are unresolved: by default, any at all. Anyone can send a few units to
 * an unknown script, so a campaign that must not be stalled by dust sets a
 * small tolerance, and publishes it with the report.
 */
export function toSnapshotEntry(
  report: PositionReport,
  at: { time: number; asset: string; network: string; exclude?: Credential[]; tolerance?: bigint },
): SnapshotEntry {
  checkReport(report);
  const unresolved = sumOf(report.unresolved);
  if (unresolved > (at.tolerance ?? 0n)) {
    const listed = report.unresolved.slice(0, 5).map((u) => `${u.amount} at ${u.where} (${u.detail})`);
    const more = report.unresolved.length - listed.length;
    throw new Error(
      `${unresolved} of ${report.total} units have no established owner: ${listed.join("; ")}` +
        (more > 0 ? `; and ${more} more` : ""),
    );
  }
  return {
    time: at.time,
    asset: at.asset,
    network: at.network,
    holders: report.credited,
    ...(at.exclude !== undefined && { exclude: at.exclude }),
  };
}

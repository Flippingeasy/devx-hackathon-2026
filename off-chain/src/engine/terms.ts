import type { Credential } from "@contracts-library/meshjs";

import { blake2b, MAX_U64 } from "./merkle.js";

// A campaign's terms: which positions qualify and how an epoch's budget is
// split among them. The campaign commits to them at creation: its datum's
// `terms` is the blake2b-256 hash of the published terms file, and it never
// changes. Anyone holding the file and the snapshots can then recompute an
// epoch's rewards and hold the operator to the rule.
//
// The hash is over the file's bytes exactly as published, so a file is
// checked by hashing what was fetched, never a re-serialisation of it.
// `termsToJson` writes the canonical text: fixed key order, two-space indent,
// a trailing newline, exclusions sorted and lower-case.
//
// Version 2 adds a minimum reward. Version 1 files read, write and hash exactly
// as they always did.
//
// Pure, and safe in a browser.

type CommonTerms = {
  /** What the campaign rewards, for people to read. */
  name: string;
  /** The qualifying asset, "POLICY.NAME" with both parts hex. */
  asset: string;
  /** Credentials that never qualify (a pool script, say). */
  exclude: Credential[];
  /** How an epoch's budget is split: pro-rata to balance × time. */
  weight: "balance-time";
  /** Nominal epoch length and snapshot cadence, e.g. "1d" and "1h". Informational. */
  epoch?: string;
  snapshots?: string;
};

export type Terms = CommonTerms &
  (
    | { version: 1 }
    | {
        version: 2;
        /**
         * The smallest reward an epoch pays, in the reward asset's smallest
         * unit, at least 1. Holders whose share is below it get nothing, and
         * the budget is split again among the rest.
         */
        minReward: bigint;
      }
  );

/** The smallest reward the terms allow: 0 when they set none. */
export function minRewardOf(terms: Terms): bigint {
  return terms.version === 2 ? terms.minReward : 0n;
}

/**
 * The `min_leaf` a campaign under these terms must record on chain: their
 * minimum reward, or 1, the engine's own minimum, when they set none. The two
 * are one rule, so a campaign where they differ is misconfigured.
 */
export function minLeafOf(terms: Terms): bigint {
  const least = minRewardOf(terms);
  return least > 1n ? least : 1n;
}

/** The units a duration may be written in, in ms. */
export const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** How long the terms say an epoch lasts, in ms; undefined when they do not say. */
export function epochLengthOf(terms: Terms): number | undefined {
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(terms.epoch ?? "");
  return match === null ? undefined : Number(match[1]) * UNIT_MS[(match[2] ?? "ms") as keyof typeof UNIT_MS];
}

const KEYS = ["version", "name", "asset", "exclude", "weight", "epoch", "snapshots"];
const KEYS_2 = [...KEYS, "minReward"];
const ASSET = /^[0-9a-f]{56}\.(?:[0-9a-f]{2}){0,32}$/;
const DURATION = /^\d+(?:ms|s|m|h|d)?$/;

function fail(message: string): never {
  throw new Error(`Terms: ${message}`);
}

function credentialOf(value: unknown, where: string): Credential {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${where} is not a credential`);
  const c = value as Record<string, unknown>;
  if (Object.keys(c).some((k) => k !== "kind" && k !== "hash")) fail(`${where} has fields other than kind and hash`);
  if (c.kind !== "key" && c.kind !== "script") fail(`${where}.kind must be "key" or "script"`);
  if (typeof c.hash !== "string" || !/^[0-9a-fA-F]{56}$/.test(c.hash)) fail(`${where}.hash must be 28 bytes of hex`);
  return { kind: c.kind, hash: c.hash.toLowerCase() };
}

/** Key credentials before script ones, each by hash: the canonical order of `exclude`. */
function byCredential(a: Credential, b: Credential): number {
  const key = (c: Credential) => `${c.kind === "key" ? 0 : 1}:${c.hash}`;
  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
}

/** A minimum reward: a bigint, or as the file writes it, a decimal string with no leading zero. */
function minRewardFrom(value: unknown): bigint {
  const amount = typeof value === "string" && /^[1-9]\d*$/.test(value) ? BigInt(value) : value;
  if (typeof amount !== "bigint" || amount < 1n || amount > MAX_U64) {
    fail('version 2 needs minReward, a whole number of at least 1 written as a string, such as "1500000"');
  }
  return amount;
}

/** Check every field of parsed JSON and normalise it: lower-case hex, exclusions sorted and unique. */
function checkTerms(value: unknown): Terms {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("not a JSON object");
  const t = value as Record<string, unknown>;
  if (t.version !== 1 && t.version !== 2) {
    fail(`unknown version ${JSON.stringify(t.version)}; this reads versions 1 and 2`);
  }
  const known = t.version === 1 ? KEYS : KEYS_2;
  const unknown = Object.keys(t).filter((k) => !known.includes(k));
  if (unknown.length > 0) fail(`unknown field ${unknown.map((k) => `"${k}"`).join(", ")}`);
  if (typeof t.name !== "string" || t.name.trim() === "") fail("name must be a non-empty string");
  if (typeof t.asset !== "string" || !ASSET.test(t.asset.toLowerCase())) {
    fail('asset must be "POLICY.NAME", a 28-byte policy id and a name of up to 32 bytes, both hex');
  }
  if (!Array.isArray(t.exclude)) fail("exclude must be a list of credentials");
  if (t.weight !== "balance-time") fail(`unknown weight ${JSON.stringify(t.weight)}; this reads "balance-time"`);
  for (const field of ["epoch", "snapshots"] as const) {
    const v = t[field];
    if (v !== undefined && (typeof v !== "string" || !DURATION.test(v))) {
      fail(`${field} must be a duration such as "1d" or "1h"`);
    }
  }
  const exclude = new Map<string, Credential>();
  t.exclude.forEach((c, i) => {
    const credential = credentialOf(c, `exclude[${i}]`);
    exclude.set(`${credential.kind}:${credential.hash}`, credential);
  });
  return {
    ...(t.version === 1 ? { version: 1 } : { version: 2, minReward: minRewardFrom(t.minReward) }),
    name: t.name,
    asset: t.asset.toLowerCase(),
    exclude: [...exclude.values()].sort(byCredential),
    weight: "balance-time",
    ...(typeof t.epoch === "string" && { epoch: t.epoch }),
    ...(typeof t.snapshots === "string" && { snapshots: t.snapshots }),
  };
}

/** The canonical text of `terms`: fixed key order, two-space indent, trailing newline. */
export function termsToJson(terms: Terms): string {
  const t = checkTerms(terms);
  const canonical = {
    version: t.version,
    name: t.name,
    asset: t.asset,
    exclude: t.exclude.map((c) => ({ kind: c.kind, hash: c.hash })),
    weight: t.weight,
    ...(t.version === 2 && { minReward: t.minReward.toString() }),
    ...(t.epoch !== undefined && { epoch: t.epoch }),
    ...(t.snapshots !== undefined && { snapshots: t.snapshots }),
  };
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

/** Read a terms file, checking every field. Refuses unknown versions, weights and fields. */
export function termsFromJson(text: string): Terms {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    fail(`not JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  return checkTerms(parsed);
}

/** blake2b-256 of `text`'s UTF-8 bytes exactly as given: 64 hex chars. */
export function termsHash(text: string): string {
  const hex = Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, "0")).join("");
  return blake2b(hex, 32);
}

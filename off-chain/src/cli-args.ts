import { type Credential, paymentCredentialOf } from "./engine/data.js";
import type { RewardAsset } from "./engine/builders.js";
import { assetText } from "./engine/snapshots.js";
import { type Terms, UNIT_MS } from "./engine/terms.js";

// Parsers for the CLI's arguments (./cli.ts). Kept apart from the CLI so they
// can be tested without running it.

/** A duration: ms, or a number with ms|s|m|h|d (90s, 1h, 30d). */
export function parseDuration(text: string): number {
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(text.trim());
  if (!match) throw new Error(`Not a duration: ${text} (e.g. 90s, 1h, 30d)`);
  return Number(match[1]) * UNIT_MS[(match[2] ?? "ms") as keyof typeof UNIT_MS];
}

/** A point in time: POSIX ms, an ISO date, or +DURATION from `now`. */
export function parseWhen(text: string, now: number): number {
  const trimmed = text.trim();
  if (trimmed.startsWith("+")) return now + parseDuration(trimmed.slice(1));
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const time = Date.parse(trimmed);
  if (!Number.isFinite(time)) throw new Error(`Not a time: ${text}`);
  return time;
}

/** A credential: an address (its payment credential), key:HASH, script:HASH or a bare key hash. */
export function parseCredential(text: string): Credential {
  const trimmed = text.trim();
  if (trimmed.startsWith("addr")) return paymentCredentialOf(trimmed);
  const match = /^(?:(key|script):)?([0-9a-fA-F]{56})$/.exec(trimmed);
  if (!match) throw new Error(`Not a credential: ${text} (an address, key:HASH or script:HASH)`);
  return { kind: (match[1] as "key" | "script" | undefined) ?? "key", hash: match[2]!.toLowerCase() };
}

/** A reward asset: lovelace (or ada), or POLICY.NAME (or POLICYNAME) in hex. */
export function parseReward(text: string): RewardAsset {
  const trimmed = text.trim().toLowerCase();
  if (trimmed === "lovelace" || trimmed === "ada") return { policyId: "", assetName: "" };
  const match = /^([0-9a-f]{56})\.?([0-9a-f]*)$/.exec(trimmed);
  if (!match || match[2]!.length % 2 !== 0) {
    throw new Error(`Not a reward asset: ${text} (lovelace, or POLICY.NAME in hex)`);
  }
  return { policyId: match[1]!, assetName: match[2]! };
}

/** A native asset, as for a reward but never ada: POLICY.NAME (or POLICYNAME) in hex. */
export function parseAsset(text: string): RewardAsset {
  let asset: RewardAsset;
  try {
    asset = parseReward(text);
  } catch {
    throw new Error(`Not an asset: ${text} (POLICY.NAME, both in hex)`);
  }
  if (asset.policyId === "") throw new Error("Not a native asset: give POLICY.NAME in hex, not ada");
  return asset;
}

/** A recipient: ADDR=QTY, the quantity a positive whole number. */
export function parseRecipient(text: string): { address: string; quantity: bigint } {
  const at = text.lastIndexOf("=");
  const address = text.slice(0, Math.max(at, 0)).trim();
  const quantity = text.slice(at + 1).trim();
  if (at < 0 || !address.startsWith("addr") || !/^\d+$/.test(quantity) || BigInt(quantity) === 0n) {
    throw new Error(`Not a recipient: ${text} (ADDR=QTY, a bech32 address and a positive quantity)`);
  }
  return { address, quantity: BigInt(quantity) };
}

/** An asset name (hex) as text, when it is printable UTF-8. */
export function readableAssetName(hex: string): string | undefined {
  if (hex === "") return undefined;
  try {
    const bytes = new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16)));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return /^[\p{L}\p{N}\p{P}\p{S} ]+$/u.test(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Campaign terms from command-line options: `--asset POLICY.NAME` (hex),
 * `--name TEXT` (default "Holders of <asset name>"), `--exclude CRED`
 * (repeatable), `--epoch DUR` and `--snapshots DUR` (informational), and
 * `--min-reward N`, which makes them version 2.
 */
export function termsFromOptions(options: {
  asset: string;
  name?: string;
  exclude?: string[];
  epoch?: string;
  snapshots?: string;
  minReward?: string;
}): Terms {
  const asset = parseAsset(options.asset);
  // A typo fails here, before anything is published.
  if (options.epoch !== undefined) parseDuration(options.epoch);
  if (options.snapshots !== undefined) parseDuration(options.snapshots);
  const minReward = options.minReward === undefined ? undefined : parseAmount(options.minReward, "--min-reward");
  if (minReward === 0n) throw new Error("--min-reward must be at least 1; leave it out for no minimum");
  const name = options.name ?? `Holders of ${readableAssetName(asset.assetName) ?? assetText(asset)}`;
  return {
    ...(minReward === undefined ? { version: 1 } : { version: 2, minReward }),
    name,
    asset: assetText(asset),
    exclude: (options.exclude ?? []).map(parseCredential),
    weight: "balance-time",
    ...(options.epoch !== undefined && { epoch: options.epoch }),
    ...(options.snapshots !== undefined && { snapshots: options.snapshots }),
  };
}

/** A whole, non-negative number. */
export function parseAmount(text: string | undefined, what: string): bigint {
  if (text === undefined || !/^\d+$/.test(text.trim())) throw new Error(`${what} must be a whole number`);
  return BigInt(text.trim());
}

/** The least a claim must net: lovelace, negative to accept a loss, or "any" to pay whatever it costs. */
export function parseMinNet(text: string): bigint | "any" {
  const trimmed = text.trim();
  if (trimmed === "any") return "any";
  if (!/^-?\d+$/.test(trimmed)) throw new Error('--min-net must be a whole number of lovelace, or "any"');
  return BigInt(trimmed);
}

/** A whole, non-negative number that fits a JS number (an index or a count). */
export function parseIndex(text: string | undefined, what: string): number {
  const n = parseAmount(text, what);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${what} is too large`);
  return Number(n);
}

/** A decimal string such as "12.5" in units of 10^-digits: ("12.5", 3) → 12500n. */
export function parseFixed(text: string, digits = 3): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) throw new Error(`Not a decimal number: ${text}`);
  const frac = (match[2] ?? "").slice(0, digits).padEnd(digits, "0");
  return BigInt(match[1]!) * 10n ** BigInt(digits) + BigInt(frac || "0");
}

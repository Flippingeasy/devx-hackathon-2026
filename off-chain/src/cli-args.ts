import { type Credential, paymentCredentialOf } from "./engine/data.js";
import type { RewardAsset } from "./engine/builders.js";

// Parsers for the CLI's arguments (./cli.ts). Kept apart from the CLI so they
// can be tested without running it.

const UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** A duration: ms, or a number with ms|s|m|h|d (90s, 1h, 30d). */
export function parseDuration(text: string): number {
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(text.trim());
  if (!match) throw new Error(`Not a duration: ${text} (e.g. 90s, 1h, 30d)`);
  return Number(match[1]) * UNITS[match[2] ?? "ms"]!;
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

/** A whole, non-negative number. */
export function parseAmount(text: string | undefined, what: string): bigint {
  if (text === undefined || !/^\d+$/.test(text.trim())) throw new Error(`${what} must be a whole number`);
  return BigInt(text.trim());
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

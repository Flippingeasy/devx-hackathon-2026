// Formatting and parsing of amounts, assets, hashes, times and durations.

export const LOVELACE_PER_ADA = 1_000_000n;

/** ada is the asset with an empty policy id and an empty name. */
export function isAda(policyId: string, assetName: string): boolean {
  return policyId === "" && assetName === "";
}

/** The Mesh unit of an asset: "lovelace", or policy id followed by the hex name. */
export function assetUnit(policyId: string, assetName: string): string {
  return isAda(policyId, assetName) ? "lovelace" : policyId + assetName;
}

export function groupDigits(value: bigint): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return negative ? `-${grouped}` : grouped;
}

/** Lovelace as ada, with up to six decimals and no trailing zeros. */
export function formatAda(lovelace: bigint): string {
  const negative = lovelace < 0n;
  const abs = negative ? -lovelace : lovelace;
  const whole = abs / LOVELACE_PER_ADA;
  const fraction = abs % LOVELACE_PER_ADA;
  const decimals =
    fraction === 0n ? "" : `.${fraction.toString().padStart(6, "0").replace(/0+$/, "")}`;
  return `${negative ? "-" : ""}${groupDigits(whole)}${decimals}`;
}

/** Hex bytes as text, when they are printable UTF-8; otherwise null. */
export function hexToText(hex: string): string | null {
  if (hex === "" || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return /^[\p{L}\p{N}\p{P}\p{S} ]+$/u.test(text) ? text : null;
  } catch {
    return null;
  }
}

export function textToHex(text: string): string {
  return Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function shortHex(hex: string, keep = 8): string {
  return hex.length <= keep * 2 + 1 ? hex : `${hex.slice(0, keep)}…${hex.slice(-keep)}`;
}

export function shortAddress(address: string): string {
  return address.length <= 26 ? address : `${address.slice(0, 14)}…${address.slice(-8)}`;
}

/** A short name for an asset: "ADA", its printable name, or a shortened hex name. */
export function assetLabel(policyId: string, assetName: string): string {
  if (isAda(policyId, assetName)) return "ADA";
  return hexToText(assetName) ?? (assetName ? shortHex(assetName, 6) : shortHex(policyId, 6));
}

/** An amount as its number and its unit, so the number can be shown large. */
export function amountParts(quantity: bigint, policyId: string, assetName: string): { value: string; unit: string } {
  return isAda(policyId, assetName)
    ? { value: formatAda(quantity), unit: "ADA" }
    : { value: groupDigits(quantity), unit: assetLabel(policyId, assetName) };
}

export function formatAmount(quantity: bigint, policyId: string, assetName: string): string {
  const { value, unit } = amountParts(quantity, policyId, assetName);
  return `${value} ${unit}`;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A duration in ms as its two largest units, e.g. "2 d 4 h" or "45 min". */
export function formatDuration(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < MINUTE) return `${Math.round(abs / SECOND)} s`;
  const days = Math.floor(abs / DAY);
  const hours = Math.floor((abs % DAY) / HOUR);
  const minutes = Math.floor((abs % HOUR) / MINUTE);
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  return `${minutes} min`;
}

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function formatDate(ms: number): string {
  return DATE_FORMAT.format(ms);
}

const CLOCK_FORMAT = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

/** The time of day, such as "14:05". */
export function formatClock(ms: number): string {
  return CLOCK_FORMAT.format(ms);
}

/** "in 2 h 5 min", "3 d ago" or "now", relative to `now`. */
export function formatRelative(ms: number, now: number): string {
  const delta = ms - now;
  if (Math.abs(delta) < 30 * SECOND) return "now";
  return delta > 0 ? `in ${formatDuration(delta)}` : `${formatDuration(delta)} ago`;
}

/** "12.5" ada as lovelace; null for anything that is not a positive amount with ≤ 6 decimals. */
export function parseAda(text: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text.trim().replace(/[,_ ]/g, ""));
  if (!match) return null;
  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] ?? "").padEnd(6, "0") || "0");
  return whole * LOVELACE_PER_ADA + fraction;
}

/** A whole number of token units; null for anything else. */
export function parseWhole(text: string): bigint | null {
  const cleaned = text.trim().replace(/[,_ ]/g, "");
  return /^\d+$/.test(cleaned) ? BigInt(cleaned) : null;
}

export const DURATION_UNITS = { minutes: MINUTE, hours: HOUR, days: DAY } as const;
export type DurationUnit = keyof typeof DURATION_UNITS;

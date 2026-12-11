// A campaign's terms: which holders qualify for its rewards and how each
// epoch's budget is split. The campaign's datum holds only their hash; the
// terms file itself is published beside the app, at public/terms/<hash>.json,
// and shown only when its bytes hash to that value. The off-chain library
// writes, reads and hashes terms; this module fetches and checks them, and
// turns the Create page's form into terms.

import {
  type Credential,
  paymentCredentialOf,
  type Terms,
  termsFromJson,
  termsHash,
  termsToJson,
} from "devx-hackathon-2026-off-chain";

export type { Terms };

/** Where a campaign's terms file is published, relative to the app. */
export function termsPath(hash: string): string {
  return `/terms/${hash.toLowerCase()}.json`;
}

export type TermsLookup =
  /** The file hashes to the campaign's value; these are its terms. */
  | { status: "verified"; terms: Terms }
  /** No file for this hash is published here. */
  | { status: "missing" }
  /** A file is published under this hash, but its bytes hash to something else. */
  | { status: "mismatch" }
  /** The file hashes right but is not terms this app can read. */
  | { status: "unreadable"; reason: string }
  /** The file could not be fetched. */
  | { status: "unreachable"; reason: string };

/**
 * Bytes as text, keeping a leading byte-order mark, so that hashing the text's
 * UTF-8 bytes hashes exactly the bytes that were published.
 */
export function textOf(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** Check a terms file's text against the hash a campaign commits to. */
export function checkTerms(text: string, hash: string): TermsLookup {
  if (termsHash(text) !== hash.toLowerCase()) return { status: "mismatch" };
  try {
    return { status: "verified", terms: termsFromJson(text) };
  } catch (error) {
    return { status: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The terms published here for `hash`. A server that answers a missing file
 * with the app's own page (as the dev server and many hosts do) counts as not
 * publishing it; asking for JSON only keeps the dev server from doing that.
 */
export async function lookupTerms(hash: string, fetcher: typeof fetch = fetch): Promise<TermsLookup> {
  let response: Response;
  try {
    response = await fetcher(termsPath(hash), { headers: { Accept: "application/json" }, cache: "no-store" });
  } catch {
    return { status: "unreachable", reason: "the request failed" };
  }
  const html = (response.headers.get("content-type") ?? "").includes("text/html");
  if (response.status === 404 || (response.ok && html)) return { status: "missing" };
  if (!response.ok) return { status: "unreachable", reason: `the server answered ${response.status}` };
  return checkTerms(textOf(new Uint8Array(await response.arrayBuffer())), hash);
}

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** A terms duration such as "1d" or "90m" in ms (no unit means ms), or null when it is not one. */
export function durationOf(text: string): number | null {
  const match = /^(\d+)(ms|s|m|h|d)?$/.exec(text.trim());
  return match ? Number(match[1]) * UNIT_MS[match[2] ?? "ms"] : null;
}

/** The qualifying asset "POLICY.NAME" as its policy id and hex name. */
export function assetOf(terms: Terms): { policyId: string; assetName: string } {
  const [policyId, assetName = ""] = terms.asset.split(".");
  return { policyId, assetName };
}

/** A credential: an address (its payment credential), key:HASH, script:HASH or a bare key hash. */
export function parseCredential(text: string): Credential {
  const trimmed = text.trim();
  if (/^addr(_test)?1/.test(trimmed)) return paymentCredentialOf(trimmed);
  const match = /^(?:(key|script):)?([0-9a-fA-F]{56})$/.exec(trimmed);
  if (!match) throw new Error(`“${trimmed}” is not an address, key:HASH or script:HASH`);
  return { kind: match[1] === "script" ? "script" : "key", hash: match[2].toLowerCase() };
}

/** Terms as the Create page's form states them; durations as terms write them ("1d"), or blank. */
export type TermsForm = {
  name: string;
  policyId: string;
  assetName: string;
  /** One credential per line. */
  exclude: string;
  epoch: string;
  snapshots: string;
};

/** Terms with the canonical text the campaign commits to, and that text's hash. */
export type CanonicalTerms = { terms: Terms; text: string; hash: string };

export function canonicalTerms(terms: Terms): CanonicalTerms {
  const text = termsToJson(terms);
  return { terms: termsFromJson(text), text, hash: termsHash(text) };
}

/** The terms a form states, or what is wrong with it. */
export function termsFromForm(form: TermsForm): { terms: CanonicalTerms } | { error: string } {
  const name = form.name.trim();
  const policyId = form.policyId.trim().toLowerCase();
  const assetName = form.assetName.trim().toLowerCase();
  if (!name) return { error: "Give the terms a name." };
  if (!/^[0-9a-f]{56}$/.test(policyId)) return { error: "The qualifying asset's policy id is 28 bytes of hex." };
  if (!/^([0-9a-f]{2}){0,32}$/.test(assetName)) return { error: "The qualifying asset's name is hex, at most 32 bytes." };
  const exclude: Credential[] = [];
  for (const line of form.exclude.split("\n")) {
    if (!line.trim()) continue;
    try {
      exclude.push(parseCredential(line));
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  const epoch = form.epoch.trim();
  const snapshots = form.snapshots.trim();
  if (epoch && durationOf(epoch) === null) return { error: "The epoch length is a whole number with a unit, such as 1d." };
  if (snapshots && durationOf(snapshots) === null) {
    return { error: "The snapshot cadence is a whole number with a unit, such as 1h." };
  }
  const terms: Terms = {
    version: 1,
    name,
    asset: `${policyId}.${assetName}`,
    exclude,
    weight: "balance-time",
    ...(epoch ? { epoch } : {}),
    ...(snapshots ? { snapshots } : {}),
  };
  try {
    return { terms: canonicalTerms(terms) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** A terms file's text read as terms, put in canonical form; `canonical` says whether it already was. */
export function termsFromFile(text: string): { terms: CanonicalTerms; canonical: boolean } | { error: string } {
  try {
    const terms = canonicalTerms(termsFromJson(text));
    return { terms, canonical: terms.text === text };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

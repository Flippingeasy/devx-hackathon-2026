import { type Terms, termsHash, termsToJson } from "devx-hackathon-2026-off-chain";
import { describe, expect, it } from "vitest";

import {
  checkTerms,
  durationOf,
  lookupTerms,
  parseCredential,
  termsFromFile,
  termsFromForm,
  termsPath,
  textOf,
} from "./terms";
import { OWNER, OWNER_KEY } from "./testing";

const POLICY = "ab".repeat(28);
const POOL = "cd".repeat(28);

const terms: Terms = {
  version: 1,
  name: "DEMO-LP holders",
  asset: `${POLICY}.4c50`,
  exclude: [{ kind: "script", hash: POOL }],
  weight: "balance-time",
  epoch: "1d",
  snapshots: "1h",
};
const text = termsToJson(terms);
const hash = termsHash(text);

/** A fetch that answers every request with `response`, and remembers what was asked. */
function serving(response: () => Response) {
  const asked: { url: string; accept: string | null }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(url), accept: new Headers(init?.headers).get("accept") });
    return response();
  }) as typeof fetch;
  return { fetcher, asked };
}

const json = (body: BodyInit) => () => new Response(body, { headers: { "content-type": "application/json" } });

describe("a campaign's published terms", () => {
  it("are shown when the file hashes to the campaign's value", async () => {
    const { fetcher, asked } = serving(json(text));
    const found = await lookupTerms(hash.toUpperCase(), fetcher);
    expect(found).toEqual({ status: "verified", terms });
    expect(asked).toEqual([{ url: termsPath(hash), accept: "application/json" }]);
    expect(termsPath(hash)).toBe(`/terms/${hash}.json`);
  });

  it("are refused when the file published under the hash hashes to something else", async () => {
    const edited = text.replace("DEMO-LP holders", "Other holders");
    expect(await lookupTerms(hash, serving(json(edited)).fetcher)).toEqual({ status: "mismatch" });
    // Re-formatting the same terms changes the bytes, so it is refused too.
    expect(checkTerms(JSON.stringify(terms), hash).status).toBe("mismatch");
  });

  it("are not published when the server has no such file, or answers with the app's page", async () => {
    expect(await lookupTerms(hash, serving(() => new Response("missing", { status: 404 })).fetcher)).toEqual({
      status: "missing",
    });
    const page = () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
    expect(await lookupTerms(hash, serving(page).fetcher)).toEqual({ status: "missing" });
  });

  it("say when they cannot be fetched", async () => {
    const failing = (async () => {
      throw new TypeError("network down");
    }) as typeof fetch;
    expect((await lookupTerms(hash, failing)).status).toBe("unreachable");
    expect((await lookupTerms(hash, serving(() => new Response("", { status: 500 })).fetcher)).status).toBe(
      "unreachable",
    );
  });

  it("are hashed over the bytes as published, a byte-order mark included", async () => {
    const bytes = new TextEncoder().encode(`﻿${text}`);
    expect(textOf(bytes)).toBe(`﻿${text}`);
    const markedHash = termsHash(`﻿${text}`);
    expect(markedHash).not.toBe(hash);
    // The bytes match the hash, but a marked file is not JSON this app can read.
    expect((await lookupTerms(markedHash, serving(json(bytes)).fetcher)).status).toBe("unreadable");
  });
});

describe("stating terms", () => {
  const form = {
    name: " DEMO-LP holders ",
    policyId: POLICY.toUpperCase(),
    assetName: "4C50",
    exclude: `script:${POOL}\n\n`,
    epoch: "1d",
    snapshots: "1h",
  };

  it("gives the canonical text and its hash", () => {
    const result = termsFromForm(form);
    expect("terms" in result && result.terms).toEqual({ terms, text, hash });
  });

  it("leaves out the durations when they are blank", () => {
    const result = termsFromForm({ ...form, epoch: " ", snapshots: "" });
    expect("terms" in result && result.terms.terms.epoch).toBeUndefined();
    expect("terms" in result && result.terms.text.includes("snapshots")).toBe(false);
  });

  it("says what is wrong", () => {
    expect(termsFromForm({ ...form, name: "" })).toEqual({ error: "Give the terms a name." });
    expect("error" in termsFromForm({ ...form, policyId: "ab" })).toBe(true);
    expect("error" in termsFromForm({ ...form, assetName: "4c5" })).toBe(true);
    expect("error" in termsFromForm({ ...form, epoch: "a day" })).toBe(true);
    expect("error" in termsFromForm({ ...form, exclude: "nobody" })).toBe(true);
  });

  it("puts a loaded file in canonical form", () => {
    expect(termsFromFile(text)).toEqual({ terms: { terms, text, hash }, canonical: true });
    const loose = termsFromFile(JSON.stringify(terms));
    expect("terms" in loose && loose.canonical).toBe(false);
    expect("terms" in loose && loose.terms.hash).toBe(hash);
    expect("error" in termsFromFile("{}")).toBe(true);
  });
});

describe("terms helpers", () => {
  it("read durations as the terms write them", () => {
    expect(durationOf("1d")).toBe(86_400_000);
    expect(durationOf("90m")).toBe(5_400_000);
    expect(durationOf("250")).toBe(250);
    expect(durationOf("1.5h")).toBeNull();
  });

  it("read credentials as an address, key:HASH, script:HASH or a bare key hash", () => {
    expect(parseCredential(OWNER)).toEqual({ kind: "key", hash: OWNER_KEY });
    expect(parseCredential(`script:${POOL.toUpperCase()}`)).toEqual({ kind: "script", hash: POOL });
    expect(parseCredential(`key:${POOL}`)).toEqual({ kind: "key", hash: POOL });
    expect(parseCredential(POOL)).toEqual({ kind: "key", hash: POOL });
    expect(() => parseCredential("pool")).toThrow();
  });
});

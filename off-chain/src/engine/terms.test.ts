import { describe, expect, it } from "vitest";

import { type Terms, termsFromJson, termsHash, termsToJson } from "./terms.js";

// Offline: the terms format and its hash are pure.

const POOL = { kind: "script", hash: "c3".repeat(28) } as const;
const WHALE = { kind: "key", hash: "0a".repeat(28) } as const;

const TERMS: Terms = {
  version: 1,
  name: "DEMO-LP holders",
  asset: `${"ab".repeat(28)}.44454d4f2d4c50`,
  exclude: [POOL, WHALE],
  weight: "balance-time",
  epoch: "1d",
  snapshots: "1h",
};

describe("campaign terms", () => {
  it("writes canonical text: fixed key order, two-space indent, trailing newline", () => {
    expect(termsToJson(TERMS)).toBe(
      [
        "{",
        '  "version": 1,',
        '  "name": "DEMO-LP holders",',
        `  "asset": "${"ab".repeat(28)}.44454d4f2d4c50",`,
        '  "exclude": [',
        "    {",
        '      "kind": "key",',
        `      "hash": "${"0a".repeat(28)}"`,
        "    },",
        "    {",
        '      "kind": "script",',
        `      "hash": "${"c3".repeat(28)}"`,
        "    }",
        "  ],",
        '  "weight": "balance-time",',
        '  "epoch": "1d",',
        '  "snapshots": "1h"',
        "}",
        "",
      ].join("\n"),
    );
  });

  it("is the same text however the terms were given", () => {
    const shuffled = {
      snapshots: "1h",
      weight: "balance-time",
      exclude: [{ hash: "C3".repeat(28), kind: "script" }, WHALE, WHALE],
      asset: `${"AB".repeat(28)}.44454D4F2D4C50`,
      epoch: "1d",
      name: "DEMO-LP holders",
      version: 1,
    } as unknown as Terms;
    expect(termsToJson(shuffled)).toBe(termsToJson(TERMS));
    const bare: Terms = { version: 1, name: "x", asset: `${"ab".repeat(28)}.`, exclude: [], weight: "balance-time" };
    expect(termsToJson(bare)).not.toMatch(/epoch|snapshots/);
  });

  it("reads back what it writes", () => {
    expect(termsFromJson(termsToJson(TERMS))).toEqual({ ...TERMS, exclude: [WHALE, POOL] });
    expect(termsToJson(termsFromJson(termsToJson(TERMS)))).toBe(termsToJson(TERMS));
  });

  it("hashes the bytes exactly as published", () => {
    // blake2b-256 known answers.
    expect(termsHash("")).toBe("0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8");
    expect(termsHash("abc")).toBe("bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319");
    // UTF-8, not UTF-16 or Latin-1: "é" is the two bytes c3 a9.
    expect(termsHash("é")).toBe("75a277d82cae96881cd1c0639531ca0f7be39ca18a353a1680fdc6d979bdc291");
    // Any change to the bytes, even one that parses the same, changes the hash.
    const text = termsToJson(TERMS);
    expect(termsHash(text)).toMatch(/^[0-9a-f]{64}$/);
    expect(termsHash(text.trimEnd())).not.toBe(termsHash(text));
    expect(termsFromJson(text.trimEnd())).toEqual(termsFromJson(text));
  });

  it("refuses unknown versions, weights and fields, and malformed values", () => {
    const text = (change: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(termsToJson(TERMS)), ...change });
    expect(() => termsFromJson(text({ version: 2 }))).toThrow(/unknown version/);
    expect(() => termsFromJson(text({ weight: "balance" }))).toThrow(/unknown weight/);
    expect(() => termsFromJson(text({ excludes: [] }))).toThrow(/unknown field "excludes"/);
    expect(() => termsFromJson(text({ name: "" }))).toThrow(/name/);
    expect(() => termsFromJson(text({ asset: "lovelace" }))).toThrow(/POLICY.NAME/);
    expect(() => termsFromJson(text({ asset: `${"ab".repeat(28)}.abc` }))).toThrow(/POLICY.NAME/);
    expect(() => termsFromJson(text({ exclude: [{ kind: "key", hash: "0a" }] }))).toThrow(/28 bytes/);
    expect(() => termsFromJson(text({ exclude: [{ kind: "pool", hash: "0a".repeat(28) }] }))).toThrow(/kind/);
    expect(() => termsFromJson(text({ epoch: "one day" }))).toThrow(/duration/);
    expect(() => termsFromJson("not json")).toThrow(/not JSON/);
    expect(() => termsToJson({ ...TERMS, weight: "time" as "balance-time" })).toThrow(/unknown weight/);
  });
});

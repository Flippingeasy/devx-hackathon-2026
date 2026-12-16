import { describe, expect, it } from "vitest";

import { epochLengthOf, minLeafOf, minRewardOf, type Terms, termsFromJson, termsHash, termsToJson } from "./terms.js";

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

  it("adds a minimum reward as version 2, and leaves version 1 as it was", () => {
    // The hash of the version 1 text above, from before version 2 existed.
    expect(termsHash(termsToJson(TERMS))).toBe("90a2b4122f9b2f8ab64133c4a065f281e10dc4333ac15121e1c59491770f4545");
    expect(minRewardOf(TERMS)).toBe(0n);

    const second: Terms = { ...TERMS, version: 2, minReward: 1_500_000n };
    const text = termsToJson(second);
    expect(text).toBe(
      termsToJson(TERMS)
        .replace('"version": 1', '"version": 2')
        .replace('"weight": "balance-time",', '"weight": "balance-time",\n  "minReward": "1500000",'),
    );
    expect(termsFromJson(text)).toEqual({ ...second, exclude: [WHALE, POOL] });
    expect(termsToJson(termsFromJson(text))).toBe(text);
    expect(minRewardOf(termsFromJson(text))).toBe(1_500_000n);
    // What the campaign records on chain: the same minimum, or the engine's own of 1.
    expect(minLeafOf(second)).toBe(1_500_000n);
    expect(minLeafOf(TERMS)).toBe(1n);
    expect(epochLengthOf(second)).toBe(86_400_000);
    expect(epochLengthOf({ ...TERMS, epoch: "90s" })).toBe(90_000);
    expect(epochLengthOf({ version: 1, name: "x", asset: TERMS.asset, exclude: [], weight: "balance-time" })).toBeUndefined();

    // Version 2 needs the field, as a string that can be written one way only; version 1 has none.
    const changed = (change: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(text), ...change });
    for (const minReward of [undefined, "0", "01", "-1", "1.5", "", 1_500_000, null, (2n ** 64n).toString()]) {
      expect(() => termsFromJson(changed({ minReward }))).toThrow(/minReward/);
    }
    expect(termsFromJson(changed({ minReward: (2n ** 64n - 1n).toString() }))).toMatchObject({ version: 2 });
    expect(() => termsFromJson(changed({ version: 1 }))).toThrow(/unknown field "minReward"/);
  });

  it("refuses unknown versions, weights and fields, and malformed values", () => {
    const text = (change: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(termsToJson(TERMS)), ...change });
    expect(() => termsFromJson(text({ version: 3 }))).toThrow(/unknown version/);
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

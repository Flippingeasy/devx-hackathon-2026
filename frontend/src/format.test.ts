import { describe, expect, it } from "vitest";

import {
  assetLabel,
  formatAda,
  formatAmount,
  formatDuration,
  hexToText,
  parseAda,
  parseWhole,
  textToHex,
} from "./format";

describe("formatting", () => {
  it("shows lovelace as ada", () => {
    expect(formatAda(0n)).toBe("0");
    expect(formatAda(1_500_000n)).toBe("1.5");
    expect(formatAda(1_234_567_000_001n)).toBe("1,234,567.000001");
    expect(formatAmount(2_000_000n, "", "")).toBe("2 ADA");
  });

  it("names tokens by their printable name", () => {
    expect(assetLabel("ab".repeat(28), textToHex("MIN"))).toBe("MIN");
    expect(hexToText("00ff")).toBeNull();
    expect(formatAmount(1_000_000n, "ab".repeat(28), textToHex("MIN"))).toBe("1,000,000 MIN");
  });

  it("shows durations in their two largest units", () => {
    expect(formatDuration(45_000)).toBe("45 s");
    expect(formatDuration(60 * 60_000)).toBe("1 h");
    expect(formatDuration(90 * 60_000)).toBe("1 h 30 min");
    expect(formatDuration(30 * 86_400_000)).toBe("30 d");
    expect(formatDuration(2 * 86_400_000 + 4 * 3_600_000 + 60_000)).toBe("2 d 4 h");
  });
});

describe("parsing amounts", () => {
  it("reads ada with up to six decimals", () => {
    expect(parseAda("12.5")).toBe(12_500_000n);
    expect(parseAda("1,000")).toBe(1_000_000_000n);
    expect(parseAda("0.000001")).toBe(1n);
    expect(parseAda("0.0000001")).toBeNull();
    expect(parseAda("-1")).toBeNull();
    expect(parseAda("abc")).toBeNull();
  });

  it("reads whole token amounts", () => {
    expect(parseWhole("1_000_000")).toBe(1_000_000n);
    expect(parseWhole("1.5")).toBeNull();
  });
});

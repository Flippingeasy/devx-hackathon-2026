import { vestingScriptAddress } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  parseAmount,
  parseAsset,
  parseCredential,
  parseDuration,
  parseFixed,
  parseIndex,
  parseRecipient,
  parseReward,
  parseWhen,
} from "./cli-args.js";
import { VESTING_HASH } from "./engine/script.js";

describe("CLI arguments", () => {
  it("reads durations", () => {
    expect(parseDuration("1500")).toBe(1500);
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(parseDuration("30d")).toBe(2_592_000_000);
    expect(() => parseDuration("1.5h")).toThrow(/duration/);
  });

  it("reads times", () => {
    expect(parseWhen("+1h", 1_000)).toBe(3_601_000);
    expect(parseWhen("1800000000000", 0)).toBe(1_800_000_000_000);
    expect(parseWhen("2027-01-01T00:00:00Z", 0)).toBe(Date.UTC(2027, 0, 1));
    expect(() => parseWhen("soon", 0)).toThrow(/time/);
  });

  it("reads credentials", () => {
    expect(parseCredential("ab".repeat(28))).toEqual({ kind: "key", hash: "ab".repeat(28) });
    expect(parseCredential(`script:${"CD".repeat(28)}`)).toEqual({ kind: "script", hash: "cd".repeat(28) });
    expect(parseCredential(vestingScriptAddress(0))).toEqual({ kind: "script", hash: VESTING_HASH });
    expect(() => parseCredential("ab")).toThrow(/credential/);
  });

  it("reads reward assets", () => {
    expect(parseReward("lovelace")).toEqual({ policyId: "", assetName: "" });
    expect(parseReward(`${"ab".repeat(28)}.524557`)).toEqual({ policyId: "ab".repeat(28), assetName: "524557" });
    expect(parseReward(`${"ab".repeat(28)}524557`)).toEqual({ policyId: "ab".repeat(28), assetName: "524557" });
    expect(parseReward("ab".repeat(28))).toEqual({ policyId: "ab".repeat(28), assetName: "" });
    expect(() => parseReward(`${"ab".repeat(28)}.5`)).toThrow(/reward asset/);
  });

  it("reads native assets as rewards are read, but never ada", () => {
    expect(parseAsset(`${"ab".repeat(28)}.44454D4F`)).toEqual({ policyId: "ab".repeat(28), assetName: "44454d4f" });
    expect(() => parseAsset("lovelace")).toThrow(/native asset/);
    expect(() => parseAsset(`${"ab".repeat(28)}.DEMO`)).toThrow(/Not an asset/);
  });

  it("reads recipients", () => {
    const address = vestingScriptAddress(0);
    expect(parseRecipient(`${address}=1000`)).toEqual({ address, quantity: 1000n });
    expect(() => parseRecipient(address)).toThrow(/ADDR=QTY/);
    expect(() => parseRecipient(`${address}=0`)).toThrow(/positive/);
    expect(() => parseRecipient(`${address}=1.5`)).toThrow(/ADDR=QTY/);
    expect(() => parseRecipient("alice=5")).toThrow(/bech32/);
  });

  it("reads numbers", () => {
    expect(parseAmount("18446744073709551615", "x")).toBe(2n ** 64n - 1n);
    expect(() => parseAmount("-1", "amount")).toThrow(/amount must be a whole number/);
    expect(parseIndex("7", "i")).toBe(7);
    expect(parseFixed("12.5")).toBe(12_500n);
    expect(parseFixed("3")).toBe(3_000n);
    expect(parseFixed("0.0015")).toBe(1n);
  });
});

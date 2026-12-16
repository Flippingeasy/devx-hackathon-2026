import { vestingScriptAddress } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  parseAmount,
  parseAsset,
  parseCredential,
  parseDuration,
  parseFixed,
  parseIndex,
  parseMinNet,
  parseRecipient,
  parseReward,
  parseWhen,
  readableAssetName,
  termsFromOptions,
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

  it("builds campaign terms from options", () => {
    const asset = `${"ab".repeat(28)}.44454D4F2D4C50`;
    expect(termsFromOptions({ asset })).toEqual({
      version: 1,
      name: "Holders of DEMO-LP",
      asset: asset.toLowerCase(),
      exclude: [],
      weight: "balance-time",
    });
    const pool = `script:${"c3".repeat(28)}`;
    expect(
      termsFromOptions({ asset, name: "LP providers", exclude: [pool], epoch: "1d", snapshots: "1h" }),
    ).toMatchObject({ name: "LP providers", exclude: [{ kind: "script", hash: "c3".repeat(28) }], epoch: "1d", snapshots: "1h" });
    expect(() => termsFromOptions({ asset: "lovelace" })).toThrow(/native asset/);
    expect(() => termsFromOptions({ asset, epoch: "a day" })).toThrow(/duration/);
    // A binary asset name reads as hex.
    expect(termsFromOptions({ asset: `${"ab".repeat(28)}.00ff` }).name).toBe(`Holders of ${"ab".repeat(28)}.00ff`);
  });

  it("makes terms with a minimum reward version 2", () => {
    const asset = `${"ab".repeat(28)}.44454d4f2d4c50`;
    expect(termsFromOptions({ asset, minReward: "1500000" })).toMatchObject({ version: 2, minReward: 1_500_000n });
    expect(termsFromOptions({ asset })).not.toHaveProperty("minReward");
    expect(() => termsFromOptions({ asset, minReward: "0" })).toThrow(/at least 1/);
    expect(() => termsFromOptions({ asset, minReward: "1.5" })).toThrow(/--min-reward/);
  });

  it("reads the least a claim must net", () => {
    expect(parseMinNet("any")).toBe("any");
    expect(parseMinNet("5000000")).toBe(5_000_000n);
    expect(parseMinNet("-200000")).toBe(-200_000n);
    expect(() => parseMinNet("5 ada")).toThrow(/lovelace/);
    expect(() => parseMinNet("1.5")).toThrow(/lovelace/);
  });

  it("reads asset names as text only when they are text", () => {
    expect(readableAssetName("44454d4f2d4c50")).toBe("DEMO-LP");
    expect(readableAssetName("c3a9")).toBe("é");
    expect(readableAssetName("00ff")).toBeUndefined();
    expect(readableAssetName("")).toBeUndefined();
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

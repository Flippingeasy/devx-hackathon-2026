import { describe, expect, it } from "vitest";

import { blake2b } from "./merkle.js";
import {
  assetUnit,
  campaignId,
  engineScript,
  hasBundledBlueprint,
  nftName,
  shardTokenName,
  VESTING_HASH,
} from "./script.js";

// Offline: parameterising the engine and deriving ids is pure.
const SETTINGS = { settingsPolicy: "5e".repeat(28), settingsTokenName: "73657474696e6773" };
const bundled = hasBundledBlueprint();

describe("engine script", () => {
  it("binds claims to the library's linear vesting script", () => {
    expect(VESTING_HASH).toBe("22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1");
  });

  it.runIf(bundled)("derives one hash for the policy and the address", () => {
    const engine = engineScript(SETTINGS, 0);
    expect(engine.hash).toMatch(/^[0-9a-f]{56}$/);
    // An enterprise script address on a test network.
    expect(engine.address.startsWith("addr_test1w")).toBe(true);
    expect(engine.params.vestingHash).toBe(VESTING_HASH);
    expect(engineScript(SETTINGS, 1).address.startsWith("addr1w")).toBe(true);
    expect(engineScript(SETTINGS, 1).hash).toBe(engine.hash);
  });

  it.runIf(bundled)("binds the script to its Settings instance", () => {
    const a = engineScript(SETTINGS, 0);
    const b = engineScript({ ...SETTINGS, settingsPolicy: "5f".repeat(28) }, 0);
    const c = engineScript({ ...SETTINGS, vestingHash: "00".repeat(28) }, 0);
    expect(new Set([a.hash, b.hash, c.hash]).size).toBe(3);
  });

  it("derives the campaign id from the seed: blake2b_224(tx_id ‖ u16be(index))", () => {
    const txHash = "ab".repeat(32);
    const id = campaignId({ txHash, outputIndex: 1 });
    expect(id).toMatch(/^[0-9a-f]{56}$/);
    expect(id).toBe(blake2b(txHash + "0001", 28));
    expect(campaignId({ txHash, outputIndex: 256 })).toBe(blake2b(txHash + "0100", 28));
    expect(campaignId({ txHash: txHash.toUpperCase(), outputIndex: 1 })).toBe(id);
    expect(() => campaignId({ txHash, outputIndex: 65536 })).toThrow(/u16/);
  });

  it("hashes with blake2b (known answers)", () => {
    expect(blake2b("", 28)).toBe("836cc68931c2e4e3e838602eca1902591d216837bafddfe6f0c8cb07");
    expect(blake2b("00", 32)).toBe("03170a2e7597b7b7e3d84c05391d139a62b157e78786d8c082f29dcf4c111314");
  });

  it("names the tokens #00 ‖ id and #01 ‖ id", () => {
    const id = "cd".repeat(28);
    expect(nftName(id)).toBe("00" + id);
    expect(shardTokenName(id)).toBe("01" + id);
    expect(assetUnit("", "")).toBe("lovelace");
    expect(assetUnit("ab".repeat(28), "01")).toBe("ab".repeat(28) + "01");
  });
});

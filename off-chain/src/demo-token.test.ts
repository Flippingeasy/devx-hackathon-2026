import { DEFAULT_PROTOCOL_PARAMETERS, resolveNativeScriptHash, TxBuilder, type Utxo } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { buildDemoToken, demoTokenPolicy } from "./demo-token.js";
import { addressToBech32 } from "./engine/data.js";

// Offline: the transaction is built from protocol parameters and a made-up
// wallet UTxO, and inspected; nothing is signed or submitted.
const KEY = "0a".repeat(28);
const enterprise = (byte: string) =>
  addressToBech32({ payment: { kind: "key", hash: byte.repeat(28) }, stake: null }, 0);
const WALLET = enterprise("0a");
const ALICE = enterprise("a1");
const BOB = enterprise("b2");

const builder = new TxBuilder({ network: "preprod", params: DEFAULT_PROTOCOL_PARAMETERS });
const payer = {
  changeAddress: WALLET,
  utxos: [{ txHash: "01".repeat(32), outputIndex: 0, address: WALLET, value: { lovelace: 100_000_000n } } as Utxo],
};
const build = (name: string, recipients: { address: string; quantity: bigint }[]) =>
  buildDemoToken({ builder, payer, keyHash: KEY, name, recipients });

describe("demo token", () => {
  it("uses a policy only the wallet's key can sign for", () => {
    const { script, policyId } = demoTokenPolicy(KEY);
    expect(script).toEqual({ type: "sig", keyHash: KEY });
    expect(policyId).toBe(resolveNativeScriptHash(script));
    expect(demoTokenPolicy("0b".repeat(28)).policyId).not.toBe(policyId);
    expect(() => demoTokenPolicy("0a")).toThrow(/key hash/);
  });

  it("mints the total and pays each recipient in one transaction", async () => {
    const { built, policyId, assetName, minted } = await build("DEMO-LP", [
      { address: ALICE, quantity: 1_000n },
      { address: BOB, quantity: 250n },
      { address: ALICE, quantity: 5n },
    ]);
    expect(assetName).toBe("44454d4f2d4c50"); // "DEMO-LP" in UTF-8
    expect(minted).toBe(1_255n);
    const unit = policyId + assetName;
    // One output per recipient, entries for one address merged; none to the change.
    expect(built.outputs.filter((o) => o.value[unit] !== undefined).map((o) => [o.address, o.value[unit]])).toEqual([
      [ALICE, 1_005n],
      [BOB, 250n],
    ]);
    // The policy runs as a native script naming the wallet's key, which signs.
    expect(built.signers.nativeScripts).toHaveLength(1);
    expect(built.signers.keyHashes).toContain(KEY);
  });

  it("refuses bad names and quantities", async () => {
    await expect(build("", [{ address: ALICE, quantity: 1n }])).rejects.toThrow(/1 to 32 bytes/);
    await expect(build("x".repeat(33), [{ address: ALICE, quantity: 1n }])).rejects.toThrow(/1 to 32 bytes/);
    await expect(build("DEMO", [])).rejects.toThrow(/at least one recipient/);
    await expect(build("DEMO", [{ address: ALICE, quantity: 0n }])).rejects.toThrow(/positive/);
    await expect(build("DEMO", [{ address: ALICE, quantity: 2n ** 63n }])).rejects.toThrow(/at most/);
  });
});

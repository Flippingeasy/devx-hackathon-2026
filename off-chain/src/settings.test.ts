import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import type { EngineParams } from "./engine/data.js";
import { protocolSettingsToData } from "./engine/data.js";
import { decodeSettings, type SettingsDeployment, settingsRefFor } from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

const PARAMS: EngineParams = {
  paused: false,
  feeBps: 50,
  feeAddress: { payment: { kind: "key", hash: "fe".repeat(28) }, stake: null },
  guardian: { kind: "key", hash: "9a".repeat(28) },
  minWindow: 60_000,
};

const datumCbor = (current: Parameters<typeof settingsDatumToData>[0]) =>
  serializeData(settingsDatumToData(current), "Mesh");

describe("ProtocolSettings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(settingsRefFor(DEPLOYMENT, 0).policyId);
  });

  it("round-trips the engine parameters and a pending proposal through the datum", () => {
    const next = { ...PARAMS, paused: true, feeBps: 75 };
    const { state, datum } = decodeSettings(
      datumCbor({
        current: protocolSettingsToData(PARAMS),
        next: protocolSettingsToData(next),
        nextApply: 1_700_000_000_000,
      }),
    );
    expect(state).toEqual({ params: PARAMS, pending: { params: next, applyAfter: 1_700_000_000_000 } });
    // The datum re-encodes to the same bytes, so a proposal keeps `current` intact.
    expect(serializeData(settingsDatumToData(datum), "Mesh")).toBe(
      datumCbor({
        current: protocolSettingsToData(PARAMS),
        next: protocolSettingsToData(next),
        nextApply: 1_700_000_000_000,
      }),
    );
  });

  it("decodes a datum with no pending proposal", () => {
    const cbor = datumCbor({ current: protocolSettingsToData(PARAMS), next: null, nextApply: null });
    expect(decodeSettings(cbor).state).toEqual({ params: PARAMS, pending: null });
  });

  it("rejects a value that is not a ProtocolSettings record", () => {
    const cbor = datumCbor({ current: mConStr0([5]), next: null, nextApply: null });
    expect(() => decodeSettings(cbor)).toThrow(/EngineParams/);
  });
});

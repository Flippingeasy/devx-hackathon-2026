import { addressToData, credentialToData, vestingDatumToData } from "@contracts-library/meshjs";
import { mConStr0, mConStr1, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { decodeEngineDatum, decodeSettingsDatum, decodeVestingDatum } from "./datum";
import { addressToBech32, DatumError } from "./plutus";
import { CAMPAIGN_ID, campaignCbor, OWNER, OWNER_KEY, shardCbor, TOKEN_NAME, TOKEN_POLICY } from "./testing";

describe("engine datums", () => {
  it("decodes a campaign (constructor 0)", () => {
    const decoded = decodeEngineDatum(campaignCbor({ budget: 2n ** 62n, nextEpoch: 3 }));
    expect(decoded.kind).toBe("campaign");
    if (decoded.kind !== "campaign") return;
    const d = decoded.datum;
    expect(d.id).toBe(CAMPAIGN_ID);
    expect(addressToBech32(d.owner)).toBe(OWNER);
    expect(d.operator).toEqual({ kind: "key", hash: OWNER_KEY });
    expect([d.rewardPolicy, d.rewardName]).toEqual([TOKEN_POLICY, TOKEN_NAME]);
    expect(d.budget).toBe(2n ** 62n);
    expect(d.window).toBe(3_600_000);
    expect(d.nextEpoch).toBe(3);
  });

  it("decodes a shard (constructor 1)", () => {
    const decoded = decodeEngineDatum(shardCbor({ epoch: 2, shard: 1, total: 900n, remaining: 400n, claimed: "60" }));
    expect(decoded.kind).toBe("shard");
    if (decoded.kind !== "shard") return;
    const d = decoded.datum;
    expect([d.campaign, d.epoch, d.shard]).toEqual([CAMPAIGN_ID, 2, 1]);
    expect([d.total, d.remaining, d.leaves, d.claimed]).toEqual([900n, 400n, 5, "60"]);
    expect(d.vestStart).toBe(d.claimableAt);
    expect(d.recoveryTime).toBeGreaterThan(d.vestEnd);
  });

  it("rejects other shapes", () => {
    expect(() => decodeEngineDatum(serializeData(mConStr0([])))).toThrow(DatumError);
    expect(() => decodeEngineDatum(serializeData(mConStr0([mConStr0([CAMPAIGN_ID])])))).toThrow(DatumError);
    expect(() => decodeEngineDatum(campaignCbor({ id: "c1" }))).toThrow(/28 bytes/);
    expect(() => decodeEngineDatum(serializeData(mConStr1([mConStr0([]), 1])))).toThrow(DatumError);
    expect(() => decodeEngineDatum("not cbor")).toThrow(DatumError);
  });
});

describe("settings datum", () => {
  const params = (paused: boolean, feeBps: number, minWindow: number) =>
    mConStr0([
      mConStr0([
        paused ? mConStr1([]) : mConStr0([]),
        feeBps,
        addressToData(OWNER),
        credentialToData({ kind: "script", hash: "dd".repeat(28) }),
        minWindow,
      ]),
    ]);

  it("decodes the engine parameters and a pending change", () => {
    const cbor = serializeData(
      mConStr0([params(false, 50, 600_000), mConStr0([params(true, 75, 900_000)]), mConStr0([1_900_000_000_000])]),
    );
    const state = decodeSettingsDatum(cbor);
    expect(state.current.paused).toBe(false);
    expect(state.current.feeBps).toBe(50n);
    expect(state.current.minWindow).toBe(600_000);
    expect(state.current.guardian).toEqual({ kind: "script", hash: "dd".repeat(28) });
    expect(state.pending?.params.paused).toBe(true);
    expect(state.pending?.applyAfter).toBe(1_900_000_000_000);
  });

  it("decodes no pending change", () => {
    const state = decodeSettingsDatum(serializeData(mConStr0([params(true, 0, 1), mConStr1([]), mConStr1([])])));
    expect(state.current.paused).toBe(true);
    expect(state.pending).toBeNull();
  });
});

describe("vesting datum", () => {
  it("decodes what the library encodes", () => {
    const datum = {
      beneficiary: { kind: "key" as const, hash: OWNER_KEY },
      locker: { kind: "key" as const, hash: "ee".repeat(28) },
      vesting: [{ policyId: TOKEN_POLICY, assetName: TOKEN_NAME, total: 250n }],
      startTime: 1_800_000_000_000,
      endTime: 1_802_592_000_000,
      recoveryTime: 1_805_184_000_000,
    };
    expect(decodeVestingDatum(serializeData(vestingDatumToData(datum)))).toEqual(datum);
  });

  it("decodes an ada bundle", () => {
    const datum = {
      beneficiary: { kind: "script" as const, hash: "aa".repeat(28) },
      locker: { kind: "key" as const, hash: "ee".repeat(28) },
      vesting: [{ policyId: "", assetName: "", total: 5_000_000n }],
      startTime: 1,
      endTime: 2,
      recoveryTime: 3,
    };
    expect(decodeVestingDatum(serializeData(vestingDatumToData(datum)))).toEqual(datum);
  });
});

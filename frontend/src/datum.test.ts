import { vestingDatumToData } from "@contracts-library/meshjs";
import { mConStr0, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { decodeVestingDatum } from "./datum";
import { DatumError } from "./plutus";
import { OWNER_KEY, TOKEN_NAME, TOKEN_POLICY } from "./testing";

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

  it("decodes an ada bundle and a script beneficiary", () => {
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

  it("rejects other shapes", () => {
    expect(() => decodeVestingDatum(serializeData(mConStr0([])))).toThrow(DatumError);
    expect(() => decodeVestingDatum("not cbor")).toThrow(DatumError);
  });
});

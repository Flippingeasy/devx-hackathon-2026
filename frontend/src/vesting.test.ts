import type { VestingDatum } from "@contracts-library/meshjs";
import { deserializeAddress } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { REWARD_UNIT, TOKEN_NAME, TOKEN_POLICY, utxo } from "./testing";
import { progressAt, scheduleAt, VESTING_ADDRESS } from "./vesting";

const key = { kind: "key" as const, hash: "a1".repeat(28) };

function position(vesting: VestingDatum["vesting"], amount: Record<string, bigint>) {
  const datum: VestingDatum = {
    beneficiary: key,
    locker: key,
    vesting,
    startTime: 1_000,
    endTime: 2_000,
    recoveryTime: 3_000,
  };
  return { datum, utxo: utxo("cd".repeat(32), 0, amount, undefined, VESTING_ADDRESS) };
}

describe("vesting", () => {
  it("uses the library's vesting script, as the engine does", () => {
    expect(deserializeAddress(VESTING_ADDRESS).scriptHash).toBe(
      "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1",
    );
  });

  it("vests a token linearly and pays out what has vested", () => {
    const p = position([{ policyId: TOKEN_POLICY, assetName: TOKEN_NAME, total: 1000n }], {
      lovelace: 2_000_000n,
      [REWARD_UNIT]: 1000n,
    });
    expect(scheduleAt(p, 500)[0]).toMatchObject({ vested: 0n, withdrawable: 0n, unvested: 1000n });
    expect(scheduleAt(p, 1_250)[0]).toMatchObject({ vested: 250n, withdrawable: 250n, withdrawn: 0n });
    expect(scheduleAt(p, 2_000)[0]).toMatchObject({ vested: 1000n, withdrawable: 1000n, unvested: 0n });
    expect(progressAt(p.datum, 1_500)).toBe(0.5);
  });

  it("counts what was already withdrawn", () => {
    const p = position([{ policyId: TOKEN_POLICY, assetName: TOKEN_NAME, total: 1000n }], {
      lovelace: 1_500_000n,
      [REWARD_UNIT]: 600n,
    });
    expect(scheduleAt(p, 1_500)[0]).toMatchObject({ vested: 500n, withdrawn: 400n, withdrawable: 100n, locked: 600n });
  });

  it("keeps the minimum ada in an ada position until it is fully vested", () => {
    const p = position([{ policyId: "", assetName: "", total: 4_000_000n }], { lovelace: 4_000_000n });
    // 3.6 ada vested, 0.4 still vesting, but the continuing output keeps 1.5 ada.
    expect(scheduleAt(p, 1_900)[0]).toMatchObject({ vested: 3_600_000n, withdrawable: 2_500_000n });
    expect(scheduleAt(p, 2_000)[0].withdrawable).toBe(4_000_000n);
  });
});

import { type VestingDatum, vestingDatumToData } from "@contracts-library/meshjs";
import { deserializeAddress, serializeData } from "@meshsdk/core";
import { VESTING_MIN_LOVELACE } from "devx-hackathon-2026-off-chain";
import { describe, expect, it } from "vitest";

import { REWARD_UNIT, TOKEN_NAME, TOKEN_POLICY, utxo } from "./testing";
import {
  positionAt,
  progressAt,
  VESTING_ADDRESS,
  type VestingUtxo,
  vestingUtxosFor,
  withdrawalParams,
  withdrawnOf,
} from "./vesting";

const me = { kind: "key" as const, hash: "a1".repeat(28) };
const someoneElse = { kind: "key" as const, hash: "b2".repeat(28) };
/** Preprod's price of a byte of output, which sizes an output's minimum ada. */
const PARAMS = { coinsPerUtxoSize: 4310 };

function datum(vesting: VestingDatum["vesting"], beneficiary = me, endTime = 2_000, startTime = 1_000): VestingDatum {
  return { beneficiary, locker: someoneElse, vesting, startTime, endTime, recoveryTime: endTime + 1_000 };
}

function vestingUtxo(d: VestingDatum, amount: Record<string, bigint>, index = 0): VestingUtxo {
  return {
    utxo: utxo("cd".repeat(32), index, amount, serializeData(vestingDatumToData(d)), VESTING_ADDRESS),
    datum: d,
  };
}

const token = (total: bigint) => [{ policyId: TOKEN_POLICY, assetName: TOKEN_NAME, total }];
const ada = (total: bigint) => [{ policyId: "", assetName: "", total }];

describe("vesting positions", () => {
  it("live at the library's vesting script, as the engine pays it", () => {
    expect(deserializeAddress(VESTING_ADDRESS).scriptHash).toBe(
      "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1",
    );
  });

  it("are the beneficiary's own, soonest to finish first", () => {
    const later = vestingUtxo(datum(token(10n)), { lovelace: 2_000_000n, [REWARD_UNIT]: 10n }, 0);
    const sooner = vestingUtxo(datum(token(10n), me, 1_500), { lovelace: 2_000_000n, [REWARD_UNIT]: 10n }, 1);
    const theirs = vestingUtxo(datum(token(10n), someoneElse), { lovelace: 2_000_000n, [REWARD_UNIT]: 10n }, 2);
    const found = vestingUtxosFor(
      [
        later.utxo,
        theirs.utxo,
        sooner.utxo,
        utxo("ef".repeat(32), 0, { lovelace: 2_000_000n }, "d87980", VESTING_ADDRESS),
        utxo("ef".repeat(32), 1, { lovelace: 2_000_000n }, undefined, VESTING_ADDRESS),
      ],
      [me],
    );
    expect(found.map((v) => v.utxo.input.outputIndex)).toEqual([1, 0]);
  });

  it("vest a token linearly, with what was withdrawn before", () => {
    const fresh = vestingUtxo(datum(token(1000n)), { lovelace: 2_000_000n, [REWARD_UNIT]: 1000n });
    expect(positionAt(fresh, 500).assets[0]).toMatchObject({ vested: 0n, withdrawable: 0n, locked: 1000n });
    expect(positionAt(fresh, 1_250).assets[0]).toMatchObject({ vested: 250n, withdrawable: 250n, locked: 750n });
    expect(positionAt(fresh, 2_000).assets[0]).toMatchObject({ vested: 1000n, withdrawable: 1000n, locked: 0n });

    const drawn = vestingUtxo(datum(token(1000n)), { lovelace: 1_700_000n, [REWARD_UNIT]: 600n });
    const halfway = positionAt(drawn, 1_500).assets[0];
    expect(halfway).toMatchObject({ vested: 500n, held: 600n, withdrawable: 100n });
    expect(withdrawnOf(halfway)).toBe(400n);
    expect(progressAt(drawn.datum, 1_500)).toBe(0.5);
  });

  it("keep the continuing output's own minimum ada, which its datum takes above 1.5 ADA", () => {
    // A claim's schedule, with real POSIX times: 30 days from December 2026.
    const start = 1_796_000_000_000;
    const end = start + 30 * 86_400_000;
    const halfway = start + 15 * 86_400_000;
    const position = positionAt(
      vestingUtxo(datum(token(1000n), me, end, start), { lovelace: 2_000_000n, [REWARD_UNIT]: 1000n }),
      halfway,
      PARAMS,
    );
    expect(position.minLovelace).toBeGreaterThan(VESTING_MIN_LOVELACE);
    const params = withdrawalParams(position, halfway);
    expect(params.minUtxoLovelace).toBe(position.minLovelace);
    expect(params.vestingUtxo.input).toEqual({ txHash: "cd".repeat(32), outputIndex: 0 });
  });

  it("leave nothing behind once fully vested", () => {
    const position = positionAt(vestingUtxo(datum(ada(4_000_000n)), { lovelace: 4_000_000n }), 2_000, PARAMS);
    expect(position.fullyVested).toBe(true);
    expect(position.minLovelace).toBe(0n);
    expect(position.assets[0].withdrawable).toBe(4_000_000n);
    expect(withdrawalParams(position, 2_000).minUtxoLovelace).toBeUndefined();
  });

  it("keep an ada position's minimum ada while anything still vests", () => {
    const position = positionAt(vestingUtxo(datum(ada(4_000_000n)), { lovelace: 4_000_000n }), 1_900, PARAMS);
    // 3.6 ada vested and 0.4 still vesting, but the continuing output keeps its minimum ada.
    expect(position.assets[0].vested).toBe(3_600_000n);
    expect(position.assets[0].withdrawable).toBe(4_000_000n - position.minLovelace);
  });
});

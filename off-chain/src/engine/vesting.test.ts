import {
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  toMeshUtxo,
  TxBuilder,
  type Utxo,
} from "@meshsdk/core";
import {
  claimParts,
  type VestingDatum,
  vestingDatumToData,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { addressToBech32, fromCbor, toCbor, vestingDatumFromCbor, vestingDatumFromData } from "./data.js";
import { readVestingPosition, VESTING_MIN_LOVELACE, vestingAmounts } from "./vesting.js";

// Offline: reading a vesting position and its arithmetic are pure; the last
// test withdraws through the library's own claim, with the vesting validator
// run on the transaction.

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const KEY = { kind: "key", hash: "0a".repeat(28) } as const;
const LOCKER = { kind: "key", hash: "0b".repeat(28) } as const;
const TOKEN = { policyId: "ab".repeat(28), assetName: "524557" };
const UNIT = TOKEN.policyId + TOKEN.assetName;

/** 1,000 tokens vesting over two hours around NOW. */
const DATUM: VestingDatum = {
  beneficiary: KEY,
  locker: LOCKER,
  vesting: [{ ...TOKEN, total: 1_000n }],
  startTime: NOW - HOUR,
  endTime: NOW + HOUR,
  recoveryTime: NOW + 25 * HOUR,
};

const position = (value: Utxo["value"], datum = DATUM): Utxo =>
  ({
    txHash: "11".repeat(32),
    outputIndex: 0,
    address: vestingScriptAddress(0),
    value,
    datum: { type: "inline", data: { type: "CBOR", content: toCbor(vestingDatumToData(datum)) } },
  }) as Utxo;

describe("vesting positions", () => {
  it("reads the library's vesting datum back", () => {
    const ada: VestingDatum = { ...DATUM, beneficiary: { kind: "script", hash: "c3".repeat(28) }, vesting: [{ policyId: "", assetName: "", total: 2n ** 64n - 1n }] };
    for (const datum of [DATUM, ada]) {
      expect(vestingDatumFromCbor(toCbor(vestingDatumToData(datum)))).toEqual(datum);
      expect(vestingDatumFromData(fromCbor(toCbor(vestingDatumToData(datum))))).toEqual(datum);
    }
    expect(() => vestingDatumFromData({ constructor: 0, fields: [] })).toThrow(/VestingDatum/);
  });

  it("splits a position into vested, locked and withdrawable over time", () => {
    const at = (now: number, held = 1_000n) => vestingAmounts(DATUM, { lovelace: 1_200_000n, [UNIT]: held }, now)[0]!;
    expect(at(NOW - 2 * HOUR)).toMatchObject({ vested: 0n, locked: 1_000n, withdrawable: 0n });
    expect(at(NOW)).toMatchObject({ total: 1_000n, vested: 500n, locked: 500n, held: 1_000n, withdrawable: 500n });
    // After 300 were withdrawn, three quarters of the way through.
    expect(at(NOW + HOUR / 2, 700n)).toMatchObject({ vested: 750n, locked: 250n, held: 700n, withdrawable: 450n });
    expect(at(NOW + 2 * HOUR, 250n)).toMatchObject({ vested: 1_000n, locked: 0n, withdrawable: 250n });
  });

  it("keeps an ada position's min-ada behind while anything is locked", () => {
    const ada: VestingDatum = { ...DATUM, vesting: [{ policyId: "", assetName: "", total: 2_000_000n }] };
    // Half vested: 1 ADA locked, but the continuing output keeps 1.5 ADA.
    expect(vestingAmounts(ada, { lovelace: 2_000_000n }, NOW)[0]).toMatchObject({
      vested: 1_000_000n,
      locked: 1_000_000n,
      withdrawable: 2_000_000n - VESTING_MIN_LOVELACE,
    });
    // Fully vested: nothing continues, everything held goes.
    expect(vestingAmounts(ada, { lovelace: 2_000_000n }, NOW + HOUR)[0]).toMatchObject({ withdrawable: 2_000_000n });
  });

  it("reads a vesting UTxO as a position", () => {
    const read = readVestingPosition(position({ lovelace: 1_200_000n, [UNIT]: 1_000n }), NOW);
    expect(read.datum).toEqual(DATUM);
    expect(read.fullyVested).toBe(false);
    expect(read.minLovelace).toBe(VESTING_MIN_LOVELACE);
    expect(read.assets).toEqual([
      { ...TOKEN, total: 1_000n, vested: 500n, locked: 500n, held: 1_000n, withdrawable: 500n },
    ]);
    const ended = readVestingPosition(position({ lovelace: 1_200_000n, [UNIT]: 1_000n }), NOW + HOUR);
    expect(ended).toMatchObject({ fullyVested: true, minLovelace: 0n });
    // With protocol parameters, the continuing output's real min-ada, which
    // its datum takes above the library's default.
    const exact = readVestingPosition(position({ lovelace: 1_200_000n, [UNIT]: 1_000n }), NOW, DEFAULT_PROTOCOL_PARAMETERS);
    expect(exact.minLovelace).toBeGreaterThan(VESTING_MIN_LOVELACE);
  });

  it("withdraws exactly what it says through the library's claim", async () => {
    const vestingUtxo = position({ lovelace: 1_200_000n, [UNIT]: 1_000n });
    const wallet = addressToBech32({ payment: KEY, stake: null }, 0);
    const builder = new TxBuilder({
      network: "preprod",
      params: DEFAULT_PROTOCOL_PARAMETERS,
      costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST],
    });
    const payer = {
      changeAddress: wallet,
      utxos: [{ txHash: "22".repeat(32), outputIndex: 0, address: wallet, value: { lovelace: 50_000_000n } } as Utxo],
    };
    const read = readVestingPosition(vestingUtxo, NOW, DEFAULT_PROTOCOL_PARAMETERS);
    const { withdrawable, locked } = read.assets[0]!;
    const claimOf = (minUtxoLovelace?: bigint) =>
      claimParts({
        vestingUtxo: toMeshUtxo(read.utxo),
        datum: read.datum,
        validFrom: NOW,
        ...(minUtxoLovelace !== undefined && { minUtxoLovelace }),
      });
    // With the library's default min-ada the continuing output is too small.
    await expect(builder.build(claimOf(), { payer })).rejects.toThrow(/lovelace, less than/);

    const built = await builder.build(claimOf(read.minLovelace), { payer });
    // The vesting validator ran and accepted: what stays is what was locked,
    // and the rest reached the wallet.
    const kept = built.outputs.filter((o) => o.address === vestingScriptAddress(0));
    expect(kept.map((o) => [o.value[UNIT], o.value.lovelace])).toEqual([[locked, read.minLovelace]]);
    const received = built.outputs.filter((o) => o.address === wallet).reduce((acc, o) => acc + (o.value[UNIT] ?? 0n), 0n);
    expect(received).toBe(withdrawable);
    expect(built.redeemers.map((r) => r.tag)).toEqual(["SPEND"]);
  });
});

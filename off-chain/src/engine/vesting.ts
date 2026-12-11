import { minCoin, output, type Protocol, toUtxo, type Utxo, type UtxoInput } from "@meshsdk/core";
import {
  requiredRemainder,
  type VestingDatum,
  vestedQuantity,
  vestingDatumToData,
} from "@contracts-library/meshjs";

import { vestingDatumFromCbor } from "./data.js";
import { assetUnit } from "./script.js";

// A claim pays each reward into a contracts-library linear-vesting UTxO: the
// beneficiary withdraws what has vested so far, as often as it likes, and the
// rest stays locked under the same datum until the schedule ends. This is the
// arithmetic of such a position at a point in time, as the vesting contract
// computes it, for showing a beneficiary what it holds and what it can take.
// The withdrawal itself is the library's `claimParts`; pass it the position's
// `minLovelace` as `minUtxoLovelace`, since its default (1.5 ADA) is less than
// a continuing output with its datum needs.
//
// Pure, and safe in a browser.

/** The library's `claimParts` default for the continuing output's lovelace. */
export const VESTING_MIN_LOVELACE = 1_500_000n;

/** One asset of a vesting position, at one point in time. */
export type VestingAmounts = {
  policyId: string;
  assetName: string;
  /** The schedule's total for this asset. */
  total: bigint;
  /** Vested so far: total × elapsed ÷ duration, rounded down, as the contract computes it. */
  vested: bigint;
  /** Still locked: what must stay in the position now, total − vested. */
  locked: bigint;
  /** In the position now (less than the total after earlier withdrawals). */
  held: bigint;
  /**
   * What a withdrawal now takes: everything held beyond what stays. For ada,
   * a partial withdrawal leaves at least the continuing output's min-ada.
   */
  withdrawable: bigint;
};

/** A vesting UTxO, its datum, and its amounts at a point in time. */
export type VestingPosition = {
  utxo: Utxo;
  datum: VestingDatum;
  /** One entry per asset of the schedule, in its order. */
  assets: VestingAmounts[];
  /** The schedule has ended: a withdrawal takes everything and leaves no output. */
  fullyVested: boolean;
  /**
   * Lovelace a partial withdrawal leaves on the continuing output: its
   * min-ada, or the library's default when no protocol parameters were given.
   * Zero when nothing stays locked. Pass it to `claimParts` as `minUtxoLovelace`.
   */
  minLovelace: bigint;
};

/**
 * The amounts of each scheduled asset at `now`, given what the position holds
 * (quantities by unit, lovelace as "lovelace") and the lovelace a continuing
 * output keeps.
 */
export function vestingAmounts(
  datum: VestingDatum,
  held: Record<string, bigint>,
  now: number,
  minLovelace = VESTING_MIN_LOVELACE,
): VestingAmounts[] {
  if (!(datum.startTime < datum.endTime)) throw new Error("The vesting schedule ends before it starts");
  const amounts = datum.vesting.map((asset) => {
    const vested = vestedQuantity(asset.total, datum.startTime, datum.endTime, now);
    const unit = assetUnit(asset.policyId, asset.assetName);
    return { asset, unit, vested, locked: asset.total - vested, held: held[unit] ?? 0n };
  });
  // While anything stays locked a continuing output remains, and it keeps at
  // least its min-ada.
  const continues = amounts.some((a) => a.locked > 0n);
  return amounts.map(({ asset, unit, vested, locked, held: inPosition }) => {
    const keep = unit === "lovelace" && continues && locked < minLovelace ? minLovelace : locked;
    return {
      policyId: asset.policyId,
      assetName: asset.assetName,
      total: asset.total,
      vested,
      locked,
      held: inPosition,
      withdrawable: inPosition > keep ? inPosition - keep : 0n,
    };
  });
}

/**
 * The min-ada of the output a partial withdrawal at `now` leaves: at the
 * position's address, with its datum and the tokens that stay locked, as
 * `claimParts` writes it. Zero when nothing stays locked.
 */
export function continuationMinLovelace(
  utxo: Utxo,
  datum: VestingDatum,
  now: number,
  params: Pick<Protocol, "coinsPerUtxoSize">,
): bigint {
  const remainder = requiredRemainder(datum, now);
  if (remainder.length === 0) return 0n;
  const tokens = Object.fromEntries(
    remainder.filter((a) => a.policyId !== "").map((a) => [a.policyId + a.assetName, a.total]),
  );
  return minCoin(
    output({ address: utxo.address, value: tokens, datum: { type: "inline", data: vestingDatumToData(datum) } }),
    params,
  );
}

/**
 * Read a vesting UTxO (inline datum) and its amounts at `now`. With the
 * protocol parameters, what stays on the continuing output is its exact
 * min-ada; without them, the library's default.
 */
export function readVestingPosition(
  input: UtxoInput,
  now: number,
  params?: Pick<Protocol, "coinsPerUtxoSize">,
): VestingPosition {
  const utxo = toUtxo(input);
  if (utxo.datum?.type !== "inline") {
    throw new Error(`${utxo.txHash}#${utxo.outputIndex} holds no inline datum`);
  }
  const datum = vestingDatumFromCbor(utxo.datum.data.content);
  const fullyVested = now >= datum.endTime;
  const minLovelace = fullyVested
    ? 0n
    : params === undefined
      ? VESTING_MIN_LOVELACE
      : continuationMinLovelace(utxo, datum, now, params);
  return {
    utxo,
    datum,
    assets: vestingAmounts(datum, { ...utxo.value }, now, minLovelace),
    fullyVested,
    minLovelace,
  };
}

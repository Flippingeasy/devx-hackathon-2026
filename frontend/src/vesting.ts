// Vesting positions at the ContractsLibrary linear vesting address, and the
// withdrawal of their vested part with the library's `claimParts`. Every claim
// from a campaign lands here as one position, with the claimant as beneficiary.

import {
  claimParts,
  slotStart,
  type VestingDatum,
  vestedQuantity,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import { type BrowserWallet, type BuiltTx, TxBuilder, type UTxO } from "@meshsdk/core";

import { type ChainProvider, chainTime, NETWORK, NETWORK_ID } from "./chain";
import { decodeVestingDatum } from "./datum";
import { assetUnit, isAda } from "./format";
import { type Credential, sameCredential } from "./plutus";
import { quantityOf } from "./engine-state";

/** The library's vesting script address: no stake credential, as the engine pays it. */
export const VESTING_ADDRESS = vestingScriptAddress(NETWORK_ID);

/**
 * The ada a continuing vesting output keeps at least, as `claimParts` builds it
 * (its default `minUtxoLovelace`).
 */
export const MIN_UTXO_LOVELACE = 1_500_000n;

export type VestingPosition = { utxo: UTxO; datum: VestingDatum };

export type AssetSchedule = {
  policyId: string;
  assetName: string;
  /** Vested over the whole schedule. */
  total: bigint;
  /** Vested by now. */
  vested: bigint;
  /** Not vested yet. */
  unvested: bigint;
  /** Held by the UTxO now. */
  locked: bigint;
  /** Withdrawn so far. */
  withdrawn: bigint;
  /** What a withdrawal now would pay out. */
  withdrawable: bigint;
};

/** Share of the schedule elapsed at `now`, from 0 to 1. */
export function progressAt(datum: VestingDatum, now: number): number {
  if (now <= datum.startTime) return 0;
  if (now >= datum.endTime) return 1;
  return (now - datum.startTime) / (datum.endTime - datum.startTime);
}

/**
 * Each asset's amounts at `now`. A withdrawal leaves `total − vested` behind,
 * with ada floored to MIN_UTXO_LOVELACE while anything is still locked, as
 * `claimParts` does; the rest of what the UTxO holds is paid out.
 */
export function scheduleAt(position: VestingPosition, now: number): AssetSchedule[] {
  const { datum, utxo } = position;
  const stillLocked = datum.vesting.some(
    (a) => a.total - vestedQuantity(a.total, datum.startTime, datum.endTime, now) > 0n,
  );
  return datum.vesting.map((asset) => {
    const vested = vestedQuantity(asset.total, datum.startTime, datum.endTime, now);
    const unvested = asset.total - vested;
    const locked = quantityOf(utxo, assetUnit(asset.policyId, asset.assetName));
    let keep = unvested;
    if (isAda(asset.policyId, asset.assetName) && stillLocked && keep < MIN_UTXO_LOVELACE) {
      keep = MIN_UTXO_LOVELACE;
    }
    const withdrawn = asset.total > locked ? asset.total - locked : 0n;
    const withdrawable = locked > keep ? locked - keep : 0n;
    return { ...asset, vested, unvested, locked, withdrawn, withdrawable };
  });
}

/** Positions at the vesting address whose beneficiary is one of `beneficiaries`. */
export async function loadVestingPositions(
  provider: ChainProvider,
  beneficiaries: Credential[],
): Promise<VestingPosition[]> {
  if (beneficiaries.length === 0) return [];
  const utxos = await provider.fetchAddressUTxOs(VESTING_ADDRESS);
  const positions: VestingPosition[] = [];
  for (const utxo of utxos) {
    if (!utxo.output.plutusData) continue;
    let datum: VestingDatum;
    try {
      datum = decodeVestingDatum(utxo.output.plutusData);
    } catch {
      continue; // someone else's malformed lock
    }
    if (beneficiaries.some((b) => sameCredential(b, datum.beneficiary))) positions.push({ utxo, datum });
  }
  // Soonest to finish vesting first.
  return positions.sort((a, b) => a.datum.endTime - b.datum.endTime);
}

/**
 * Build the withdrawal of a position's vested part, valid from the chain's
 * current slot. The beneficiary's key must sign (the wallet does); what is
 * withdrawn goes to the wallet's change address.
 */
export async function buildWithdrawal(
  provider: ChainProvider,
  wallet: BrowserWallet,
  position: VestingPosition,
): Promise<BuiltTx> {
  if (position.datum.beneficiary.kind !== "key") {
    throw new Error("This position belongs to a script; withdraw it through that script.");
  }
  const builder = new TxBuilder({ network: NETWORK, provider });
  const validFrom = slotStart(builder, await chainTime(provider));
  return builder.build(
    claimParts({ vestingUtxo: position.utxo, datum: position.datum, validFrom }),
    { payer: wallet },
  );
}

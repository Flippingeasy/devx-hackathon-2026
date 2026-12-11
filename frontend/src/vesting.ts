// Vesting positions at the ContractsLibrary linear vesting address, and the
// withdrawal of their vested part with the library's `claimParts`. Every claim
// from a campaign lands here as one position, with the claimant as beneficiary.
// The off-chain library decodes positions and does their arithmetic.

import { claimParts, type ClaimParams, type VestingDatum, vestingScriptAddress } from "@contracts-library/meshjs";
import { type BrowserWallet, type BuiltTx, type Protocol, toMeshUtxo, TxBuilder, type UTxO } from "@meshsdk/core";
import {
  readVestingPosition,
  type VestingAmounts,
  vestingDatumFromCbor,
  type VestingPosition,
} from "devx-hackathon-2026-off-chain";

import { type ChainProvider, chainTime, NETWORK, NETWORK_ID } from "./chain";
import { type Credential, sameCredential } from "./plutus";

export type { VestingAmounts, VestingPosition };

/** The library's vesting script address: no stake credential, as the engine pays it. */
export const VESTING_ADDRESS = vestingScriptAddress(NETWORK_ID);

/** What sizes a continuing vesting output's minimum ada. */
export type MinAdaParams = Pick<Protocol, "coinsPerUtxoSize">;

/** A vesting UTxO and its datum. What it can pay out depends on the time: see `positionAt`. */
export type VestingUtxo = { utxo: UTxO; datum: VestingDatum };

/** Share of the schedule elapsed at `now`, from 0 to 1. */
export function progressAt(datum: VestingDatum, now: number): number {
  if (now <= datum.startTime) return 0;
  if (now >= datum.endTime) return 1;
  return (now - datum.startTime) / (datum.endTime - datum.startTime);
}

/** Withdrawn so far: what the schedule granted less what the position still holds. */
export function withdrawnOf(amounts: VestingAmounts): bigint {
  return amounts.total > amounts.held ? amounts.total - amounts.held : 0n;
}

/**
 * The UTxOs among `utxos` that are vesting positions of one of `beneficiaries`,
 * soonest to finish vesting first. Others' positions, and outputs that are not
 * positions with a readable schedule, are passed over.
 */
export function vestingUtxosFor(utxos: UTxO[], beneficiaries: Credential[]): VestingUtxo[] {
  const mine: VestingUtxo[] = [];
  for (const utxo of utxos) {
    if (!utxo.output.plutusData) continue;
    let datum: VestingDatum;
    try {
      datum = vestingDatumFromCbor(utxo.output.plutusData);
    } catch {
      continue;
    }
    if (datum.startTime >= datum.endTime) continue;
    if (beneficiaries.some((b) => sameCredential(b, datum.beneficiary))) mine.push({ utxo, datum });
  }
  return mine.sort((a, b) => a.datum.endTime - b.datum.endTime);
}

/** The vesting positions of `beneficiaries`. */
export async function loadVestingPositions(
  provider: ChainProvider,
  beneficiaries: Credential[],
): Promise<VestingUtxo[]> {
  if (beneficiaries.length === 0) return [];
  return vestingUtxosFor(await provider.fetchAddressUTxOs(VESTING_ADDRESS), beneficiaries);
}

/** The protocol parameters that size a continuing output's minimum ada. */
export async function loadMinAdaParams(provider: ChainProvider): Promise<MinAdaParams> {
  return (await new TxBuilder({ network: NETWORK, provider }).chain()).params;
}

/**
 * A position's amounts at `now`. With the protocol parameters, what a partial
 * withdrawal leaves on the continuing output is its exact minimum ada;
 * without them, the library's default.
 */
export function positionAt(vesting: VestingUtxo, now: number, params?: MinAdaParams): VestingPosition {
  return readVestingPosition(vesting.utxo, now, params);
}

/**
 * The `claimParts` input that withdraws what has vested from `validFrom`. The
 * continuing output keeps the position's own minimum ada: the library's
 * default, 1.5 ADA, is less than an output carrying the vesting datum needs.
 */
export function withdrawalParams(position: VestingPosition, validFrom: number): ClaimParams {
  return {
    vestingUtxo: toMeshUtxo(position.utxo),
    datum: position.datum,
    validFrom,
    ...(position.minLovelace > 0n ? { minUtxoLovelace: position.minLovelace } : {}),
  };
}

/**
 * Build the withdrawal of a position's vested part, valid from the chain's
 * time. The beneficiary's key must sign (the wallet does); what is withdrawn
 * goes to the wallet's change address.
 */
export async function buildWithdrawal(
  provider: ChainProvider,
  wallet: BrowserWallet,
  vesting: VestingUtxo,
): Promise<BuiltTx> {
  if (vesting.datum.beneficiary.kind !== "key") {
    throw new Error("This position belongs to a script; withdraw it through that script.");
  }
  const builder = new TxBuilder({ network: NETWORK, provider });
  const [now, { params }] = await Promise.all([chainTime(provider), builder.chain()]);
  // Measured at `now`; the builder starts the validity at or after it, when
  // more has vested and less stays locked, so the minimum ada still suffices.
  const position = readVestingPosition(vesting.utxo, now, params);
  return builder.build(claimParts(withdrawalParams(position, now)), { payer: wallet });
}

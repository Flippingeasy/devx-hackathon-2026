// Campaigns and shards as they stand on chain, read from the engine address.
// Datums are decoded by the off-chain library.
//
// Anyone can send a UTxO with any datum to a script address, so a UTxO only
// counts when it holds its engine token: a campaign UTxO the campaign NFT
// (#00 ‖ id) and a shard UTxO its shard token (#01 ‖ campaign id), both under
// the engine policy. The engine mints those only in its own transactions. The
// engine's reference script also sits at its address, without a datum.

import type { UTxO } from "@meshsdk/core";
import {
  type CampaignDatum,
  countClaimed,
  decodeSettings,
  engineDatumFromCbor,
  findSettingsUtxo,
  type OutRef,
  type PlutusAddress,
  type SettingsState,
  type ShardDatum,
} from "devx-hackathon-2026-off-chain";

import type { ChainProvider } from "./chain";
import type { Deployment, SettingsRef } from "./deployment";
import { assetUnit, isAda } from "./format";

export type ShardView = {
  utxo: UTxO;
  datum: ShardDatum;
  /** Reward asset the UTxO holds. */
  held: bigint;
  /** Lovelace the UTxO holds. */
  lovelace: bigint;
  claimedLeaves: number;
};

/** Amounts in the reward asset, from the datums and values at the engine address now. */
export type CampaignLedger = {
  /** Unallocated budget in the campaign UTxO (0 once closed). */
  unallocated: bigint;
  /** Committed to the epochs still on chain: the sum of their totals. */
  allocated: bigint;
  /** Paid out of those epochs into vesting. */
  claimed: bigint;
  /** Still unclaimed in those epochs. */
  inShards: bigint;
  /** unallocated + allocated. */
  funded: bigint;
  /** What the datums track as still held: unallocated + inShards. */
  owed: bigint;
  /** Reward asset the UTxOs hold. */
  held: bigint;
  /** The UTxOs hold at least what their datums track. */
  covered: boolean;
  /**
   * Lovelace locked with the UTxOs to meet the ledger's minimum. For an ada
   * reward it is what they hold beyond the tracked amounts; it returns to the
   * funder at close, veto or reclaim.
   */
  deposit: bigint;
};

export type CampaignView = {
  id: string;
  /** Null once the campaign is closed: its NFT is burned, its shards may remain. */
  utxo: UTxO | null;
  datum: CampaignDatum | null;
  rewardPolicy: string;
  rewardName: string;
  owner: PlutusAddress;
  claimDeadline: number;
  shards: ShardView[];
  ledger: CampaignLedger;
  claimedLeaves: number;
  totalLeaves: number;
};

export type EngineSnapshot = {
  campaigns: CampaignView[];
  /** UTxOs at the engine address that are not genuine campaign or shard UTxOs, nor the reference script. */
  ignored: number;
  /** Whether the engine's reference script, as the deployment names it, is at the engine address. */
  referenceScript: boolean;
};

export function quantityOf(utxo: UTxO, unit: string): bigint {
  return utxo.output.amount
    .filter((asset) => asset.unit === unit)
    .reduce((sum, asset) => sum + BigInt(asset.quantity), 0n);
}

export type ShardPhase = "challenge" | "open" | "expired";

/** Before claimable_at the epoch can be vetoed; after the deadline it can be reclaimed. */
export function shardPhase(shard: ShardDatum, now: number): ShardPhase {
  if (now < shard.claimableAt) return "challenge";
  return now < shard.claimDeadline ? "open" : "expired";
}

export function ledgerOf(
  campaign: { budget: bigint; held: bigint; lovelace: bigint } | null,
  shards: ShardView[],
  ada: boolean,
): CampaignLedger {
  const unallocated = campaign?.budget ?? 0n;
  const allocated = shards.reduce((sum, s) => sum + s.datum.total, 0n);
  const inShards = shards.reduce((sum, s) => sum + s.datum.remaining, 0n);
  const owed = unallocated + inShards;
  const held = (campaign?.held ?? 0n) + shards.reduce((sum, s) => sum + s.held, 0n);
  const lovelace = (campaign?.lovelace ?? 0n) + shards.reduce((sum, s) => sum + s.lovelace, 0n);
  return {
    unallocated,
    allocated,
    claimed: allocated - inShards,
    inShards,
    funded: unallocated + allocated,
    owed,
    held,
    covered: held >= owed,
    deposit: ada ? (held > owed ? held - owed : 0n) : lovelace,
  };
}

/** Group the UTxOs at the engine address into campaigns. Pure. */
export function groupEngineUtxos(
  utxos: UTxO[],
  scriptHash: string,
  referenceScript: OutRef | null = null,
): EngineSnapshot {
  const campaigns = new Map<string, { utxo: UTxO; datum: CampaignDatum }>();
  const shards = new Map<string, ShardView[]>();
  let ignored = 0;
  let sawReference = false;

  for (const utxo of utxos) {
    if (
      referenceScript &&
      utxo.input.txHash.toLowerCase() === referenceScript.txHash.toLowerCase() &&
      utxo.input.outputIndex === referenceScript.outputIndex
    ) {
      sawReference = true;
      continue;
    }
    try {
      const cbor = utxo.output.plutusData;
      if (!cbor) throw new Error("no inline datum");
      const decoded = engineDatumFromCbor(cbor);
      if (decoded.type === "Campaign") {
        const datum = decoded.campaign;
        if (quantityOf(utxo, `${scriptHash}00${datum.id}`) !== 1n || campaigns.has(datum.id)) {
          throw new Error("not a genuine campaign");
        }
        campaigns.set(datum.id, { utxo, datum });
      } else {
        const datum = decoded.shard;
        if (quantityOf(utxo, `${scriptHash}01${datum.campaign}`) !== 1n) throw new Error("not a genuine shard");
        const view: ShardView = {
          utxo,
          datum,
          held: quantityOf(utxo, assetUnit(datum.rewardPolicy, datum.rewardName)),
          lovelace: quantityOf(utxo, "lovelace"),
          claimedLeaves: countClaimed(datum.claimed, datum.leaves),
        };
        shards.set(datum.campaign, [...(shards.get(datum.campaign) ?? []), view]);
      }
    } catch {
      ignored++;
    }
  }

  const ids = new Set([...campaigns.keys(), ...shards.keys()]);
  const views: CampaignView[] = [...ids].map((id) => {
    const campaign = campaigns.get(id) ?? null;
    const own = (shards.get(id) ?? []).sort(
      (a, b) => b.datum.epoch - a.datum.epoch || a.datum.shard - b.datum.shard,
    );
    // A closed campaign is described by its shards, which copy its asset, owner and deadline.
    const source = campaign?.datum ?? own[0].datum;
    const ada = isAda(source.rewardPolicy, source.rewardName);
    const held = campaign
      ? quantityOf(campaign.utxo, assetUnit(campaign.datum.rewardPolicy, campaign.datum.rewardName))
      : 0n;
    return {
      id,
      utxo: campaign?.utxo ?? null,
      datum: campaign?.datum ?? null,
      rewardPolicy: source.rewardPolicy,
      rewardName: source.rewardName,
      owner: source.owner,
      claimDeadline: source.claimDeadline,
      shards: own,
      ledger: ledgerOf(
        campaign
          ? { budget: campaign.datum.budget, held, lovelace: quantityOf(campaign.utxo, "lovelace") }
          : null,
        own,
        ada,
      ),
      claimedLeaves: own.reduce((n, s) => n + s.claimedLeaves, 0),
      totalLeaves: own.reduce((n, s) => n + s.datum.leaves, 0),
    };
  });

  // Open campaigns first, then the latest deadline first.
  views.sort(
    (a, b) => Number(b.utxo !== null) - Number(a.utxo !== null) || b.claimDeadline - a.claimDeadline,
  );
  return { campaigns: views, ignored, referenceScript: sawReference };
}

export async function loadEngine(provider: ChainProvider, deployment: Deployment): Promise<EngineSnapshot> {
  const utxos = await provider.fetchAddressUTxOs(deployment.engine.address);
  return groupEngineUtxos(utxos, deployment.engine.scriptHash, deployment.engine.referenceScript);
}

export type SettingsSnapshot = { utxo: UTxO; state: SettingsState };

/** The Settings UTxO (the one holding the settings NFT) and the engine parameters it holds. */
export async function loadSettings(provider: ChainProvider, ref: SettingsRef): Promise<SettingsSnapshot | null> {
  const utxo = await findSettingsUtxo(provider, ref);
  if (!utxo?.output.plutusData) return null;
  return { utxo, state: decodeSettings(utxo.output.plutusData).state };
}

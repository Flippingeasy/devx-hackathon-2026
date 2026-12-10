// Campaigns and shards as they stand on chain, read from the engine address.
//
// Anyone can send a UTxO with any datum to a script address, so a UTxO only
// counts when it holds its engine token: a campaign UTxO the campaign NFT
// (#00 ‖ id) and a shard UTxO its shard token (#01 ‖ campaign id), both under
// the engine policy. The engine mints those only in its own transactions.

import type { UTxO } from "@meshsdk/core";

import { countClaimed } from "./bits";
import type { ChainProvider } from "./chain";
import {
  type CampaignDatum,
  decodeEngineDatum,
  decodeSettingsDatum,
  type SettingsState,
  type ShardDatum,
} from "./datum";
import type { Deployment, SettingsRef } from "./deployment";
import { assetUnit } from "./format";
import type { PlutusAddress } from "./plutus";

export type ShardView = {
  utxo: UTxO;
  datum: ShardDatum;
  /** Reward asset the UTxO holds. */
  held: bigint;
  claimedLeaves: number;
};

/** Amounts in the reward asset, from the UTxOs at the engine address now. */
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
  /** What the datums say the UTxOs must hold: unallocated + inShards. */
  owed: bigint;
  /** What the UTxOs actually hold. */
  held: bigint;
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
  /** UTxOs at the engine address that are not genuine campaign or shard UTxOs. */
  ignored: number;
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

export function ledgerOf(campaign: { budget: bigint; held: bigint } | null, shards: ShardView[]): CampaignLedger {
  const unallocated = campaign?.budget ?? 0n;
  const allocated = shards.reduce((sum, s) => sum + s.datum.total, 0n);
  const inShards = shards.reduce((sum, s) => sum + s.datum.remaining, 0n);
  const held = (campaign?.held ?? 0n) + shards.reduce((sum, s) => sum + s.held, 0n);
  return {
    unallocated,
    allocated,
    claimed: allocated - inShards,
    inShards,
    funded: unallocated + allocated,
    owed: unallocated + inShards,
    held,
  };
}

/** Group the UTxOs at the engine address into campaigns. Pure. */
export function groupEngineUtxos(utxos: UTxO[], scriptHash: string): EngineSnapshot {
  const campaigns = new Map<string, { utxo: UTxO; datum: CampaignDatum }>();
  const shards = new Map<string, ShardView[]>();
  let ignored = 0;

  for (const utxo of utxos) {
    const cbor = utxo.output.plutusData;
    let decoded;
    try {
      if (!cbor) throw new Error("no inline datum");
      decoded = decodeEngineDatum(cbor);
    } catch {
      ignored++;
      continue;
    }
    if (decoded.kind === "campaign") {
      const { datum } = decoded;
      const genuine = quantityOf(utxo, `${scriptHash}00${datum.id}`) === 1n;
      if (!genuine || campaigns.has(datum.id)) {
        ignored++;
        continue;
      }
      campaigns.set(datum.id, { utxo, datum });
    } else {
      const { datum } = decoded;
      if (quantityOf(utxo, `${scriptHash}01${datum.campaign}`) !== 1n) {
        ignored++;
        continue;
      }
      const view: ShardView = {
        utxo,
        datum,
        held: quantityOf(utxo, assetUnit(datum.rewardPolicy, datum.rewardName)),
        claimedLeaves: countClaimed(datum.claimed, datum.leaves),
      };
      shards.set(datum.campaign, [...(shards.get(datum.campaign) ?? []), view]);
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
      ledger: ledgerOf(campaign ? { budget: campaign.datum.budget, held } : null, own),
      claimedLeaves: own.reduce((n, s) => n + s.claimedLeaves, 0),
      totalLeaves: own.reduce((n, s) => n + s.datum.leaves, 0),
    };
  });

  // Open campaigns first, then the latest deadline first.
  views.sort(
    (a, b) => Number(b.utxo !== null) - Number(a.utxo !== null) || b.claimDeadline - a.claimDeadline,
  );
  return { campaigns: views, ignored };
}

export async function loadEngine(provider: ChainProvider, deployment: Deployment): Promise<EngineSnapshot> {
  const utxos = await provider.fetchAddressUTxOs(deployment.engine.address);
  return groupEngineUtxos(utxos, deployment.engine.scriptHash);
}

export type SettingsSnapshot = { utxo: UTxO; state: SettingsState };

/** The Settings UTxO (the one holding the settings NFT) and its engine parameters. */
export async function loadSettings(provider: ChainProvider, ref: SettingsRef): Promise<SettingsSnapshot | null> {
  const utxos = await provider.fetchAddressUTxOs(ref.address, ref.policyId + ref.tokenName);
  const utxo = utxos.find((u) => u.output.plutusData !== undefined);
  if (!utxo?.output.plutusData) return null;
  return { utxo, state: decodeSettingsDatum(utxo.output.plutusData) };
}

/** The fee on a deposit, as the engine computes it: amount × fee_bps / 10000, rounded down. */
export function feeOn(amount: bigint, feeBps: bigint): bigint {
  return (amount * feeBps) / 10_000n;
}

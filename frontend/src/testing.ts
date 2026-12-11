// Fixtures for the unit tests: engine datums encoded with the off-chain
// library's own encoders, as its builders write them, and UTxOs holding them.
// Only the tests import this file.

import type { UTxO } from "@meshsdk/core";
import {
  addressFromBech32,
  type CampaignDatum,
  emptyBitmap,
  engineDatumToData,
  type ShardDatum,
  toCbor,
} from "devx-hackathon-2026-off-chain";

export const OWNER =
  "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";
export const OWNER_KEY = "9493315cd92eb5d8c4304e67b7e16ae36d61d34502694657811a2c8e";
/** Any preprod script address serves as the engine's in the tests. */
export const ENGINE_ADDRESS = "addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq";
export const ENGINE_HASH = "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1";
export const CAMPAIGN_ID = "c1".repeat(28);
export const TOKEN_POLICY = "ab".repeat(28);
export const TOKEN_NAME = "4d494e"; // "MIN"
/** Any 32 bytes serve as a campaign's terms hash in the tests. */
export const TERMS_HASH = "7e".repeat(32);

const DAY = 86_400_000;

export function campaignDatum(f: Partial<CampaignDatum> = {}): CampaignDatum {
  return {
    id: CAMPAIGN_ID,
    owner: addressFromBech32(OWNER),
    operator: { kind: "key", hash: OWNER_KEY },
    rewardPolicy: TOKEN_POLICY,
    rewardName: TOKEN_NAME,
    terms: TERMS_HASH,
    budget: 1_000_000n,
    window: 3_600_000,
    vestDuration: 30 * DAY,
    recoveryGrace: 30 * DAY,
    claimDeadline: 2_000_000_000_000,
    nextEpoch: 1,
    ...f,
  };
}

export function shardDatum(f: Partial<ShardDatum> = {}): ShardDatum {
  const claimableAt = f.claimableAt ?? 1_800_000_000_000;
  const leaves = f.leaves ?? 5;
  const vestEnd = claimableAt + 30 * DAY;
  return {
    campaign: CAMPAIGN_ID,
    epoch: 0,
    shard: 0,
    root: "00".repeat(32),
    total: 1008n,
    remaining: f.total ?? 1008n,
    leaves,
    claimed: emptyBitmap(leaves),
    claimableAt,
    claimDeadline: 2_000_000_000_000,
    owner: addressFromBech32(OWNER),
    rewardPolicy: TOKEN_POLICY,
    rewardName: TOKEN_NAME,
    vestStart: claimableAt,
    vestEnd,
    recoveryTime: vestEnd + 30 * DAY,
    ...f,
  };
}

export function campaignCbor(f: Partial<CampaignDatum> = {}): string {
  return toCbor(engineDatumToData({ type: "Campaign", campaign: campaignDatum(f) }));
}

export function shardCbor(f: Partial<ShardDatum> = {}): string {
  return toCbor(engineDatumToData({ type: "Shard", shard: shardDatum(f) }));
}

export function utxo(
  txHash: string,
  outputIndex: number,
  amount: Record<string, bigint>,
  plutusData?: string,
  address = ENGINE_ADDRESS,
): UTxO {
  return {
    input: { txHash, outputIndex },
    output: {
      address,
      amount: Object.entries(amount).map(([unit, quantity]) => ({ unit, quantity: quantity.toString() })),
      plutusData,
    },
  };
}

export const REWARD_UNIT = TOKEN_POLICY + TOKEN_NAME;
export const NFT_UNIT = `${ENGINE_HASH}00${CAMPAIGN_ID}`;
export const SHARD_UNIT = `${ENGINE_HASH}01${CAMPAIGN_ID}`;

// Fixtures for the unit tests: engine datums encoded the way the validator
// expects them, and UTxOs holding them. Only the tests import this file.

import { addressToData, credentialToData } from "@contracts-library/meshjs";
import { mConStr0, mConStr1, serializeData, type UTxO } from "@meshsdk/core";

import type { Credential } from "./plutus";

export const OWNER =
  "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";
export const OWNER_KEY = "9493315cd92eb5d8c4304e67b7e16ae36d61d34502694657811a2c8e";
/** Any preprod script address serves as the engine's in the tests. */
export const ENGINE_ADDRESS = "addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq";
export const ENGINE_HASH = "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1";
export const CAMPAIGN_ID = "c1".repeat(28);
export const TOKEN_POLICY = "ab".repeat(28);
export const TOKEN_NAME = "4d494e"; // "MIN"

export type CampaignFields = {
  id?: string;
  operator?: Credential;
  budget?: bigint;
  window?: number;
  vestDuration?: number;
  recoveryGrace?: number;
  claimDeadline?: number;
  nextEpoch?: number;
};

export function campaignCbor(f: CampaignFields = {}): string {
  return serializeData(
    mConStr0([
      mConStr0([
        f.id ?? CAMPAIGN_ID,
        addressToData(OWNER),
        credentialToData(f.operator ?? { kind: "key", hash: OWNER_KEY }),
        TOKEN_POLICY,
        TOKEN_NAME,
        f.budget ?? 1_000_000n,
        f.window ?? 3_600_000,
        f.vestDuration ?? 30 * 86_400_000,
        f.recoveryGrace ?? 30 * 86_400_000,
        f.claimDeadline ?? 2_000_000_000_000,
        f.nextEpoch ?? 1,
      ]),
    ]),
  );
}

export type ShardFields = {
  campaign?: string;
  epoch?: number;
  shard?: number;
  root?: string;
  total?: bigint;
  remaining?: bigint;
  leaves?: number;
  claimed?: string;
  claimableAt?: number;
  claimDeadline?: number;
};

export function shardCbor(f: ShardFields = {}): string {
  const claimableAt = f.claimableAt ?? 1_800_000_000_000;
  const vestEnd = claimableAt + 30 * 86_400_000;
  const leaves = f.leaves ?? 5;
  return serializeData(
    mConStr1([
      mConStr0([
        f.campaign ?? CAMPAIGN_ID,
        f.epoch ?? 0,
        f.shard ?? 0,
        f.root ?? "00".repeat(32),
        f.total ?? 1008n,
        f.remaining ?? f.total ?? 1008n,
        leaves,
        f.claimed ?? "00".repeat(Math.ceil(leaves / 8)),
        claimableAt,
        f.claimDeadline ?? 2_000_000_000_000,
        addressToData(OWNER),
        TOKEN_POLICY,
        TOKEN_NAME,
        claimableAt,
        vestEnd,
        vestEnd + 30 * 86_400_000,
      ]),
    ]),
  );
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

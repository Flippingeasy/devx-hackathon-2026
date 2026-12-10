// Decoders for the datums the app reads, matching on-chain/lib/engine/types.ak
// and the ContractsLibrary vesting and Settings types. Constructor indices
// follow declaration order: EngineDatum is Campaign = 0, Shard = 1, and every
// record is `Constr 0 [fields]`.

import type { VestedAsset, VestingDatum } from "@contracts-library/meshjs";
import { deserializeDatum } from "@meshsdk/core";

import {
  address,
  bool,
  bytes,
  constr,
  credential,
  type Credential,
  DatumError,
  int,
  list,
  option,
  type PlutusAddress,
  type PlutusJson,
  record,
  safeInt,
} from "./plutus";

export type CampaignDatum = {
  /** 28 bytes, hex. */
  id: string;
  owner: PlutusAddress;
  operator: Credential;
  rewardPolicy: string;
  rewardName: string;
  /** Unallocated budget held by the campaign UTxO. */
  budget: bigint;
  /** Challenge window per epoch, ms. */
  window: number;
  vestDuration: number;
  recoveryGrace: number;
  /** POSIX ms. */
  claimDeadline: number;
  nextEpoch: number;
};

export type ShardDatum = {
  campaign: string;
  epoch: number;
  shard: number;
  /** 32-byte Merkle sum root, hex. */
  root: string;
  total: bigint;
  remaining: bigint;
  /** Number of leaf indices. */
  leaves: number;
  /** Claimed-leaf bitmap, hex. */
  claimed: string;
  claimableAt: number;
  claimDeadline: number;
  owner: PlutusAddress;
  rewardPolicy: string;
  rewardName: string;
  vestStart: number;
  vestEnd: number;
  recoveryTime: number;
};

export type EngineDatum =
  | { kind: "campaign"; datum: CampaignDatum }
  | { kind: "shard"; datum: ShardDatum };

export type EngineParams = {
  paused: boolean;
  feeBps: bigint;
  feeAddress: PlutusAddress;
  guardian: Credential;
  /** Shortest challenge window a campaign may use, ms. */
  minWindow: number;
};

export type SettingsState = {
  current: EngineParams;
  pending: { params: EngineParams; applyAfter: number } | null;
};

function parse(cbor: string): PlutusJson {
  try {
    return deserializeDatum<PlutusJson>(cbor);
  } catch {
    throw new DatumError("the datum is not valid Plutus data");
  }
}

/** A policy id is empty (ada) or 28 bytes; an asset name at most 32 bytes. */
function rewardAsset(policy: PlutusJson | undefined, name: PlutusJson | undefined, what: string) {
  const rewardPolicy = bytes(policy, `${what}.reward_policy`);
  const rewardName = bytes(name, `${what}.reward_name`);
  if (rewardPolicy.length !== 0 && rewardPolicy.length !== 56) {
    throw new DatumError(`${what}.reward_policy: expected 0 or 28 bytes`);
  }
  if (rewardName.length > 64) throw new DatumError(`${what}.reward_name: longer than 32 bytes`);
  if (rewardPolicy === "" && rewardName !== "") {
    throw new DatumError(`${what}: an asset name without a policy`);
  }
  return { rewardPolicy, rewardName };
}

function campaignDatum(value: PlutusJson | undefined): CampaignDatum {
  const f = record(value, "CampaignDatum", 11);
  return {
    id: bytes(f[0], "id", 28),
    owner: address(f[1], "owner"),
    operator: credential(f[2], "operator"),
    ...rewardAsset(f[3], f[4], "CampaignDatum"),
    budget: int(f[5], "budget"),
    window: safeInt(f[6], "window"),
    vestDuration: safeInt(f[7], "vest_duration"),
    recoveryGrace: safeInt(f[8], "recovery_grace"),
    claimDeadline: safeInt(f[9], "claim_deadline"),
    nextEpoch: safeInt(f[10], "next_epoch"),
  };
}

function shardDatum(value: PlutusJson | undefined): ShardDatum {
  const f = record(value, "ShardDatum", 16);
  const { rewardPolicy, rewardName } = rewardAsset(f[11], f[12], "ShardDatum");
  return {
    campaign: bytes(f[0], "campaign", 28),
    epoch: safeInt(f[1], "epoch"),
    shard: safeInt(f[2], "shard"),
    root: bytes(f[3], "root", 32),
    total: int(f[4], "total"),
    remaining: int(f[5], "remaining"),
    leaves: safeInt(f[6], "leaves"),
    claimed: bytes(f[7], "claimed"),
    claimableAt: safeInt(f[8], "claimable_at"),
    claimDeadline: safeInt(f[9], "claim_deadline"),
    owner: address(f[10], "owner"),
    rewardPolicy,
    rewardName,
    vestStart: safeInt(f[13], "vest_start"),
    vestEnd: safeInt(f[14], "vest_end"),
    recoveryTime: safeInt(f[15], "recovery_time"),
  };
}

/** `EngineDatum`: `Campaign(CampaignDatum)` = Constr 0, `Shard(ShardDatum)` = Constr 1. */
export function decodeEngineDatum(cbor: string): EngineDatum {
  const { index, fields } = constr(parse(cbor), "EngineDatum", 1);
  if (index === 0) return { kind: "campaign", datum: campaignDatum(fields[0]) };
  if (index === 1) return { kind: "shard", datum: shardDatum(fields[0]) };
  throw new DatumError(`EngineDatum: unknown constructor ${index}`);
}

/** `ProtocolSettings { params: EngineParams }`, the value Settings holds. */
function engineParams(value: PlutusJson | undefined): EngineParams {
  const [params] = record(value, "ProtocolSettings", 1);
  const f = record(params, "EngineParams", 5);
  return {
    paused: bool(f[0], "paused"),
    feeBps: int(f[1], "fee_bps"),
    feeAddress: address(f[2], "fee_address"),
    guardian: credential(f[3], "guardian"),
    minWindow: safeInt(f[4], "min_window"),
  };
}

/** The Settings UTxO's datum: `Constr 0 [current, Option<next>, Option<next_apply>]`. */
export function decodeSettingsDatum(cbor: string): SettingsState {
  const [current, next, nextApply] = record(parse(cbor), "SettingsDatum", 3);
  const pendingParams = option(next, "next", (inner) => engineParams(inner));
  const applyAfter = option(nextApply, "next_apply", safeInt);
  return {
    current: engineParams(current),
    pending:
      pendingParams !== null && applyAfter !== null
        ? { params: pendingParams, applyAfter }
        : null,
  };
}

function vestedAsset(value: PlutusJson | undefined, what: string): VestedAsset {
  const [policy, name, total] = record(value, what, 3);
  const { rewardPolicy, rewardName } = rewardAsset(policy, name, what);
  return { policyId: rewardPolicy, assetName: rewardName, total: int(total, `${what}.total`) };
}

/**
 * ContractsLibrary `VestingDatum`:
 * `Constr 0 [beneficiary, locker, [VestedAsset], start_time, end_time, recovery_time]`.
 */
export function decodeVestingDatum(cbor: string): VestingDatum {
  const f = record(parse(cbor), "VestingDatum", 6);
  return {
    beneficiary: credential(f[0], "beneficiary"),
    locker: credential(f[1], "locker"),
    vesting: list(f[2], "vesting").map((asset, i) => vestedAsset(asset, `vesting[${i}]`)),
    startTime: safeInt(f[3], "start_time"),
    endTime: safeInt(f[4], "end_time"),
    recoveryTime: safeInt(f[5], "recovery_time"),
  };
}

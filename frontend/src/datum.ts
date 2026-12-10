// The ContractsLibrary vesting datum, which every claim's vesting output
// carries. The engine's own datums (campaign, shard, Settings) are decoded by
// the off-chain library: `engineDatumFromCbor` and `decodeSettings`.

import type { VestedAsset, VestingDatum } from "@contracts-library/meshjs";
import { deserializeDatum } from "@meshsdk/core";

import { bytes, credential, DatumError, int, list, type PlutusJson, record, safeInt } from "./plutus";

function parse(cbor: string): PlutusJson {
  try {
    return deserializeDatum<PlutusJson>(cbor);
  } catch {
    throw new DatumError("the datum is not valid Plutus data");
  }
}

/** A policy id is empty (ada) or 28 bytes; an asset name at most 32 bytes. */
function vestedAsset(value: PlutusJson | undefined, what: string): VestedAsset {
  const [policy, name, total] = record(value, what, 3);
  const policyId = bytes(policy, `${what}.policy`);
  const assetName = bytes(name, `${what}.name`);
  if (policyId.length !== 0 && policyId.length !== 56) throw new DatumError(`${what}.policy: expected 0 or 28 bytes`);
  if (assetName.length > 64) throw new DatumError(`${what}.name: longer than 32 bytes`);
  if (policyId === "" && assetName !== "") throw new DatumError(`${what}: an asset name without a policy`);
  return { policyId, assetName, total: int(total, `${what}.total`) };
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

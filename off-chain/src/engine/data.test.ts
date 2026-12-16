import { addressToData, vestingScriptAddress } from "@contracts-library/meshjs";
import { core, MeshWallet } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "../blueprint.generated.js";
import {
  addressFromBech32,
  addressToBech32,
  type CampaignDatum,
  claimVestingDatumToData,
  type EngineDatum,
  engineDatumFromCbor,
  engineDatumFromData,
  engineDatumToData,
  feeTagToData,
  type EngineParams,
  fromCbor,
  type MintAction,
  mintActionFromData,
  mintActionToData,
  type PlutusAddress,
  plutusAddressFromData,
  plutusAddressToData,
  type PlutusJson,
  protocolSettingsFromData,
  protocolSettingsToData,
  type ShardDatum,
  type SpendAction,
  spendActionFromData,
  spendActionToData,
  credentialOk,
  isPointerAddress,
  outRefFromData,
  tagToData,
  toCbor,
} from "./data.js";

// Offline: Plutus Data encoding is pure. Every value is built, serialized to
// CBOR, read back and parsed, and must come back the same. Where the bundled
// blueprint describes a type, the encoding is also checked against it, so a
// constructor index or a field order that drifts from the Aiken types fails.

const KEY = { kind: "key", hash: "a1".repeat(28) } as const;
const SCRIPT = { kind: "script", hash: "c3".repeat(28) } as const;
const U64_MAX = 2n ** 64n - 1n;

const ADDRESSES: PlutusAddress[] = [
  { payment: KEY, stake: null },
  { payment: SCRIPT, stake: { kind: "inline", credential: KEY } },
  { payment: KEY, stake: { kind: "inline", credential: SCRIPT } },
  { payment: KEY, stake: { kind: "pointer", slot: 1n, txIndex: 2n, certIndex: 3n } },
];

const CAMPAIGN: CampaignDatum = {
  id: "0f".repeat(28),
  owner: ADDRESSES[2]!,
  operator: SCRIPT,
  rewardPolicy: "ab".repeat(28),
  rewardName: "524557",
  terms: "7e".repeat(32),
  budget: U64_MAX,
  window: 3_600_000,
  vestDuration: 86_400_000,
  recoveryGrace: 604_800_000,
  claimDeadline: 1_900_000_000_000,
  nextEpoch: 7,
  bounty: 27_500_000n,
  bountyBatch: 16,
  bountyBudget: U64_MAX,
  minLeaf: 2_000_000n,
};

const SHARD: ShardDatum = {
  campaign: CAMPAIGN.id,
  epoch: 3,
  shard: 15,
  root: "42".repeat(32),
  total: 1_000_000n,
  remaining: 999_000n,
  leaves: 2048,
  claimed: "80" + "00".repeat(255),
  claimableAt: 1_800_000_000_000,
  claimDeadline: CAMPAIGN.claimDeadline,
  owner: ADDRESSES[0]!,
  rewardPolicy: "",
  rewardName: "",
  vestStart: 1_800_000_000_000,
  vestEnd: 1_800_086_400_000,
  recoveryTime: 1_800_691_200_000,
  bounty: CAMPAIGN.bounty,
  bountyBatch: CAMPAIGN.bountyBatch,
  bountyLeft: 3_520_000_000n,
  minLeaf: CAMPAIGN.minLeaf,
};

const PROOF = [
  { hash: "11".repeat(32), sum: 5n, left: true },
  { hash: "22".repeat(32), sum: U64_MAX, left: false },
];

const SPEND_ACTIONS: SpendAction[] = [
  {
    type: "PostEpoch",
    contIx: 0,
    shards: [
      { root: "42".repeat(32), total: 10n, leaves: 1 },
      { root: "43".repeat(32), total: U64_MAX, leaves: 2048 },
    ],
  },
  { type: "TopUp", contIx: 0, amount: 123_456_789n, feeIx: 1, bountyAmount: 0n },
  { type: "TopUp", contIx: 1, amount: 0n, feeIx: 0, bountyAmount: 987_654_321n },
  { type: "Close", outIx: 1 },
  {
    type: "Claim",
    contIx: 2,
    claims: [
      { index: 0, beneficiary: KEY, amount: 1n, proof: [] },
      { index: 2047, beneficiary: SCRIPT, amount: 300n, proof: PROOF },
    ],
  },
  { type: "Veto", outIx: 0 },
  { type: "Reclaim", outIx: 3 },
];

const MINT_ACTIONS: MintAction[] = [
  { type: "CreateCampaign", seed: { txHash: "9e".repeat(32), outputIndex: 65535 }, outIx: 0, feeIx: 1 },
  { type: "MintShards" },
  { type: "BurnTokens" },
];

const PARAMS: EngineParams = {
  paused: true,
  feeBps: 25,
  feeAddress: ADDRESSES[1]!,
  guardian: KEY,
  minWindow: 60_000,
};

/** Serialize to CBOR and read back. */
const roundTrip = (data: Parameters<typeof toCbor>[0]): PlutusJson => fromCbor(toCbor(data));

// --- A minimal CIP-57 schema check against the bundled blueprint ----------

type Schema = {
  $ref?: string;
  anyOf?: { index: number; fields: Schema[] }[];
  dataType?: string;
  items?: Schema;
  index?: number;
  fields?: Schema[];
};

const definitions = (bundledBlueprint?.definitions ?? {}) as Record<string, Schema>;

function resolve(schema: Schema): Schema {
  if (schema.$ref === undefined) return schema;
  const key = schema.$ref.replace("#/definitions/", "").replaceAll("~1", "/").replaceAll("~0", "~");
  const target = definitions[key];
  if (target === undefined) throw new Error(`No definition ${key}`);
  return resolve(target);
}

/** Throws where `value` does not fit `schema`. */
function conforms(schema: Schema, value: unknown, path = "$"): void {
  const s = resolve(schema);
  const v = value as Record<string, unknown>;
  const constructorOf = () => {
    const index = v.constructor;
    if (typeof index !== "number" && typeof index !== "bigint") throw new Error(`${path}: not a constructor`);
    return Number(index);
  };
  if (s.anyOf !== undefined) {
    const index = constructorOf();
    const variant = s.anyOf.find((alt) => alt.index === index);
    if (variant === undefined) throw new Error(`${path}: no constructor ${index}`);
    const fields = v.fields as unknown[];
    if (fields.length !== variant.fields.length) throw new Error(`${path}: ${fields.length} fields`);
    variant.fields.forEach((f, i) => conforms(f, fields[i], `${path}.${i}`));
  } else if (s.dataType === "constructor") {
    if (constructorOf() !== s.index) throw new Error(`${path}: constructor ${constructorOf()}`);
    (s.fields ?? []).forEach((f, i) => conforms(f, (v.fields as unknown[])[i], `${path}.${i}`));
  } else if (s.dataType === "integer") {
    if (typeof v.int !== "bigint" && typeof v.int !== "number") throw new Error(`${path}: not an int`);
  } else if (s.dataType === "bytes") {
    if (typeof v.bytes !== "string") throw new Error(`${path}: not bytes`);
  } else if (s.dataType === "list") {
    if (!Array.isArray(v.list)) throw new Error(`${path}: not a list`);
    v.list.forEach((item, i) => conforms(s.items!, item, `${path}[${i}]`));
  }
  // No dataType and no anyOf: `Data`, anything goes.
}

const ref = (name: string): Schema => ({ $ref: `#/definitions/${name.replaceAll("/", "~1")}` });
const hasBlueprint = bundledBlueprint !== null && "engine/types/SpendAction" in definitions;

describe("engine Plutus Data", () => {
  it.each([
    { type: "Campaign", campaign: CAMPAIGN },
    { type: "Shard", shard: SHARD },
  ] satisfies EngineDatum[])("round-trips EngineDatum.$type", (datum) => {
    expect(engineDatumFromData(roundTrip(engineDatumToData(datum)))).toEqual(datum);
    expect(engineDatumFromCbor(toCbor(engineDatumToData(datum)))).toEqual(datum);
  });

  it.each(SPEND_ACTIONS)("round-trips SpendAction.$type", (action) => {
    expect(spendActionFromData(roundTrip(spendActionToData(action)))).toEqual(action);
  });

  it.each(MINT_ACTIONS)("round-trips MintAction.$type", (action) => {
    expect(mintActionFromData(roundTrip(mintActionToData(action)))).toEqual(action);
  });

  it("round-trips the Settings value", () => {
    expect(protocolSettingsFromData(roundTrip(protocolSettingsToData(PARAMS)))).toEqual(PARAMS);
    const unpaused = { ...PARAMS, paused: false };
    expect(protocolSettingsFromData(roundTrip(protocolSettingsToData(unpaused)))).toEqual(unpaused);
  });

  it.each(ADDRESSES)("round-trips an address (%#)", (address) => {
    expect(plutusAddressFromData(roundTrip(plutusAddressToData(address)))).toEqual(address);
  });

  it("uses the declaration-order constructor indices", () => {
    const indexOf = (json: PlutusJson) => Number((json as { constructor: bigint }).constructor);
    expect(SPEND_ACTIONS.map((a) => indexOf(roundTrip(spendActionToData(a))))).toEqual([0, 1, 1, 2, 3, 4, 5]);
    expect(MINT_ACTIONS.map((a) => indexOf(roundTrip(mintActionToData(a))))).toEqual([0, 1, 2]);
    expect(indexOf(roundTrip(engineDatumToData({ type: "Campaign", campaign: CAMPAIGN })))).toBe(0);
    expect(indexOf(roundTrip(engineDatumToData({ type: "Shard", shard: SHARD })))).toBe(1);
    // Bool: False = Constr 0, True = Constr 1; the record wraps it as Constr 0 [Bool, ...].
    const params = roundTrip(protocolSettingsToData(PARAMS)) as { fields: { fields: PlutusJson[] }[] };
    expect(indexOf(params.fields[0]!.fields[0]!)).toBe(1);
  });

  it.runIf(hasBlueprint)("matches the blueprint's types", () => {
    for (const action of SPEND_ACTIONS) {
      conforms(ref("engine/types/SpendAction"), roundTrip(spendActionToData(action)));
    }
    for (const action of MINT_ACTIONS) {
      conforms(ref("engine/types/MintAction"), roundTrip(mintActionToData(action)));
    }
    conforms(ref("engine/types/EngineDatum"), roundTrip(engineDatumToData({ type: "Campaign", campaign: CAMPAIGN })));
    conforms(ref("engine/types/EngineDatum"), roundTrip(engineDatumToData({ type: "Shard", shard: SHARD })));
    for (const address of ADDRESSES) {
      conforms(ref("cardano/address/Address"), roundTrip(plutusAddressToData(address)));
    }
    // And a wrong constructor index is caught.
    expect(() => conforms(ref("engine/types/MintAction"), roundTrip(spendActionToData({ type: "Veto", outIx: 0 })))).toThrow();
  });

  it("tags a payment with the output reference it answers for", () => {
    const ref = { txHash: "9e".repeat(32), outputIndex: 3 };
    // OutputReference as Plutus data: Constr 0 [tx id bytes, index].
    expect(roundTrip(tagToData(ref))).toEqual({ constructor: 0n, fields: [{ bytes: ref.txHash }, { int: 3n }] });
    expect(outRefFromData(roundTrip(tagToData(ref)))).toEqual(ref);
  });

  it("checks credentials and addresses as creation does", async () => {
    expect(credentialOk(KEY)).toBe(true);
    expect(credentialOk({ kind: "key", hash: "a1a1" })).toBe(false);
    expect(isPointerAddress(vestingScriptAddress(0))).toBe(false);
    const pointer = core.PointerAddress.fromCredentials(
      0,
      { type: core.CredentialType.KeyHash, hash: core.Hash28ByteBase16(KEY.hash) },
      { slot: 1n as never, txIndex: core.TxIndex(2), certIndex: core.CertIndex(3) },
    )
      .toAddress()
      .toBech32();
    expect(isPointerAddress(pointer)).toBe(true);
  });

  it("encodes addresses as the contracts library does", async () => {
    // A base address (payment key + stake key) from a throwaway wallet.
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
    await wallet.init();
    for (const bech32 of [vestingScriptAddress(0), await wallet.getChangeAddress()]) {
      const ours = toCbor(plutusAddressToData(addressFromBech32(bech32)));
      expect(ours).toBe(toCbor(addressToData(bech32)));
      expect(addressToBech32(addressFromBech32(bech32), 0)).toBe(bech32);
    }
  });

  it("builds the exact vesting datum of a claim", () => {
    const item = { beneficiary: SCRIPT, amount: 77n };
    const json = roundTrip(claimVestingDatumToData(SHARD, item)) as {
      constructor: bigint;
      fields: PlutusJson[];
    };
    // VestingDatum { beneficiary, locker, vesting: [VestedAsset], start, end, recovery }
    expect(Number(json.constructor)).toBe(0);
    expect(json.fields).toHaveLength(6);
    expect(json.fields[1]).toEqual({ constructor: 0n, fields: [{ bytes: KEY.hash }] });
    expect(json.fields[2]).toEqual({
      list: [{ constructor: 0n, fields: [{ bytes: "" }, { bytes: "" }, { int: 77n }] }],
    });
    expect(json.fields.slice(3)).toEqual([
      { int: BigInt(SHARD.vestStart) },
      { int: BigInt(SHARD.vestEnd) },
      { int: BigInt(SHARD.recoveryTime) },
    ]);
  });

  it("refuses data of the wrong shape", () => {
    const shard = roundTrip(engineDatumToData({ type: "Shard", shard: SHARD }));
    expect(() => engineDatumFromData({ constructor: 2, fields: [] })).toThrow(/Campaign or Shard/);
    expect(() => engineDatumFromData({ constructor: 0, fields: [(shard as { fields: PlutusJson[] }).fields[0]!] })).toThrow(
      /CampaignDatum/,
    );
    // A time that a JS number cannot hold exactly is refused, not rounded.
    const unsafe = { ...CAMPAIGN, claimDeadline: 2 ** 53 } as CampaignDatum;
    expect(() => engineDatumFromCbor(toCbor(engineDatumToData({ type: "Campaign", campaign: unsafe })))).toThrow(
      /safe integer/,
    );
  });

  it("encodes the fee tag as the validator pins it", () => {
    // The CBOR in spec/campaign-engine.md, "Fee tag": engine e0…, output 7 of an all-zero transaction id.
    const tag = feeTagToData("e0".repeat(28), { txHash: "00".repeat(32), outputIndex: 7 });
    expect(toCbor(tag)).toBe(`d8799f581c${"e0".repeat(28)}d8799f5820${"00".repeat(32)}07ffff`);
  });
});

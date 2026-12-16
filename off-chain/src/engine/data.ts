import {
  core,
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr,
  mConStr0,
  mConStr1,
  serializeData,
} from "@meshsdk/core";
import {
  type Credential,
  credentialToData,
  type VestingDatum,
  vestingDatumToData,
} from "@contracts-library/meshjs";

import type { ProofStep } from "./merkle.js";

// Plutus Data for every type in `on-chain/lib/engine/types.ak`, both ways:
// `xToData` builds Mesh `Data` (serialize it with `serializeData(d, "Mesh")`),
// and `xFromData` reads the JSON form `deserializeDatum` returns. Constructor
// indices follow declaration order, as Aiken lays them out:
//
//   EngineDatum  Campaign = 0, Shard = 1, each wrapping its record (Constr 0)
//   SpendAction  PostEpoch 0, TopUp 1, Close 2, Claim 3, Veto 4, Reclaim 5
//   MintAction   CreateCampaign 0, MintShards 1, BurnTokens 2
//   Bool         False = Constr 0 [], True = Constr 1 []
//   Option       Some = Constr 0 [x], None = Constr 1 []
//   Credential   VerificationKey = Constr 0 [hash], Script = Constr 1 [hash]
//   Address      Constr 0 [payment, Option<StakeCredential>]
//
// Quantities (budgets, amounts, sums) are `bigint`. Times in POSIX ms,
// durations and indices are `number`: reading one that is not a safe integer
// throws rather than lose precision, so a datum rebuilt from a parsed one is
// always the same value.

export type { Credential };

/** A reference to a transaction output. */
export type OutRef = { txHash: string; outputIndex: number };

/** A stake credential: inline, or a (legacy) pointer. */
export type StakeCredential =
  | { kind: "inline"; credential: Credential }
  | { kind: "pointer"; slot: bigint; txIndex: bigint; certIndex: bigint };

/** An address as a Plutus script sees it: no network id. */
export type PlutusAddress = {
  payment: Credential;
  stake: StakeCredential | null;
};

/** `EngineParams`, the value of the Settings instance (inside `ProtocolSettings`). */
export type EngineParams = {
  /** Blocks create, top-up and post; never claims, vetoes, reclaims or closing. */
  paused: boolean;
  /** Fee on every deposit, in basis points. */
  feeBps: number;
  feeAddress: PlutusAddress;
  /** May veto any pending epoch. */
  guardian: Credential;
  /** Shortest challenge window a campaign may use, in ms. */
  minWindow: number;
};

export type CampaignDatum = {
  /** 28 bytes, hex. */
  id: string;
  owner: PlutusAddress;
  operator: Credential;
  rewardPolicy: string;
  rewardName: string;
  /** blake2b-256 of the campaign's published terms (see ./terms.ts): 32 bytes, hex. */
  terms: string;
  /** Unallocated budget held by the campaign UTxO. */
  budget: bigint;
  /** Challenge window per epoch, in ms. */
  window: number;
  vestDuration: number;
  recoveryGrace: number;
  /** POSIX ms. */
  claimDeadline: number;
  nextEpoch: number;
  /** Lovelace one qualifying claim may take; 0 turns bounties off. Fixed at creation. */
  bounty: bigint;
  /** Leaves of at least `minLeaf` a claim must pay in one shard to qualify, unless it finishes the shard. At least 1. */
  bountyBatch: number;
  /** Lovelace held for bounties and not yet given to a shard. Never charged the fee. */
  bountyBudget: bigint;
  /** The smallest leaf that counts towards a bounty, in reward units. At least 1. Fixed at creation. */
  minLeaf: bigint;
};

export type ShardDatum = {
  campaign: string;
  epoch: number;
  shard: number;
  /** 32-byte Merkle sum root, hex. */
  root: string;
  total: bigint;
  remaining: bigint;
  leaves: number;
  /** ceil(leaves / 8) bytes, hex; bit i is byte i / 8, mask 0x80 >> (i % 8). */
  claimed: string;
  claimableAt: number;
  claimDeadline: number;
  owner: PlutusAddress;
  rewardPolicy: string;
  rewardName: string;
  vestStart: number;
  vestEnd: number;
  recoveryTime: number;
  /** Copied from the campaign. */
  bounty: bigint;
  /** Copied from the campaign. */
  bountyBatch: number;
  /** Lovelace this shard still holds for bounties. */
  bountyLeft: bigint;
  /** Copied from the campaign. */
  minLeaf: bigint;
};

export type EngineDatum =
  | { type: "Campaign"; campaign: CampaignDatum }
  | { type: "Shard"; shard: ShardDatum };

export type ShardSpec = { root: string; total: bigint; leaves: number };

export type ClaimItem = {
  index: number;
  beneficiary: Credential;
  amount: bigint;
  proof: ProofStep[];
};

export type SpendAction =
  | { type: "PostEpoch"; contIx: number; shards: ShardSpec[] }
  /** `amount` goes to the reward budget, `bountyAmount` lovelace to the bounty budget. */
  | { type: "TopUp"; contIx: number; amount: bigint; feeIx: number; bountyAmount: bigint }
  | { type: "Close"; outIx: number }
  | { type: "Claim"; contIx: number; claims: ClaimItem[] }
  | { type: "Veto"; outIx: number }
  | { type: "Reclaim"; outIx: number };

export type MintAction =
  | { type: "CreateCampaign"; seed: OutRef; outIx: number; feeIx: number }
  | { type: "MintShards" }
  | { type: "BurnTokens" };

// ---------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------

export function boolToData(value: boolean): Data {
  return mConStr(value ? 1 : 0, []);
}

export function optionToData<T>(value: T | null, wrap: (v: T) => Data): Data {
  return value === null ? mConStr1([]) : mConStr0([wrap(value)]);
}

export function outRefToData(ref: OutRef): Data {
  return mConStr0([ref.txHash, ref.outputIndex]);
}

/**
 * The tag a refund or a closing payout carries as its inline datum: the output
 * reference of the shard or campaign input it answers for, so no output can be
 * counted twice.
 */
export function tagToData(ref: OutRef): Data {
  return outRefToData(ref);
}

/**
 * The tag a fee output carries, `FeeTag { engine, payer }`: the engine's
 * script hash, and the input the deposit answers for (the seed at creation,
 * the campaign at a top-up). The hash is there because two deployments of the
 * engine can name the same input in one transaction.
 */
export function feeTagToData(engine: string, payer: OutRef): Data {
  return mConStr0([engine, outRefToData(payer)]);
}

export { credentialToData };

export function stakeCredentialToData(stake: StakeCredential): Data {
  return stake.kind === "inline"
    ? mConStr0([credentialToData(stake.credential)])
    : mConStr1([stake.slot, stake.txIndex, stake.certIndex]);
}

export function plutusAddressToData(address: PlutusAddress): Data {
  return mConStr0([
    credentialToData(address.payment),
    optionToData(address.stake, stakeCredentialToData),
  ]);
}

export function engineParamsToData(p: EngineParams): Data {
  return mConStr0([
    boolToData(p.paused),
    p.feeBps,
    plutusAddressToData(p.feeAddress),
    credentialToData(p.guardian),
    p.minWindow,
  ]);
}

/** The Settings `current` value: `ProtocolSettings { params }`, a `Constr 0 [_]`. */
export function protocolSettingsToData(params: EngineParams): Data {
  return mConStr0([engineParamsToData(params)]);
}

export function campaignDatumToData(c: CampaignDatum): Data {
  return mConStr0([
    c.id,
    plutusAddressToData(c.owner),
    credentialToData(c.operator),
    c.rewardPolicy,
    c.rewardName,
    c.terms,
    c.budget,
    c.window,
    c.vestDuration,
    c.recoveryGrace,
    c.claimDeadline,
    c.nextEpoch,
    c.bounty,
    c.bountyBatch,
    c.bountyBudget,
    c.minLeaf,
  ]);
}

export function shardDatumToData(s: ShardDatum): Data {
  return mConStr0([
    s.campaign,
    s.epoch,
    s.shard,
    s.root,
    s.total,
    s.remaining,
    s.leaves,
    s.claimed,
    s.claimableAt,
    s.claimDeadline,
    plutusAddressToData(s.owner),
    s.rewardPolicy,
    s.rewardName,
    s.vestStart,
    s.vestEnd,
    s.recoveryTime,
    s.bounty,
    s.bountyBatch,
    s.bountyLeft,
    s.minLeaf,
  ]);
}

export function engineDatumToData(d: EngineDatum): Data {
  return d.type === "Campaign"
    ? mConStr0([campaignDatumToData(d.campaign)])
    : mConStr1([shardDatumToData(d.shard)]);
}

export function shardSpecToData(s: ShardSpec): Data {
  return mConStr0([s.root, s.total, s.leaves]);
}

export function proofStepToData(step: ProofStep): Data {
  return mConStr0([step.hash, step.sum, boolToData(step.left)]);
}

export function claimItemToData(item: ClaimItem): Data {
  return mConStr0([
    item.index,
    credentialToData(item.beneficiary),
    item.amount,
    item.proof.map(proofStepToData),
  ]);
}

export function spendActionToData(a: SpendAction): Data {
  switch (a.type) {
    case "PostEpoch":
      return mConStr(0, [a.contIx, a.shards.map(shardSpecToData)]);
    case "TopUp":
      return mConStr(1, [a.contIx, a.amount, a.feeIx, a.bountyAmount]);
    case "Close":
      return mConStr(2, [a.outIx]);
    case "Claim":
      return mConStr(3, [a.contIx, a.claims.map(claimItemToData)]);
    case "Veto":
      return mConStr(4, [a.outIx]);
    case "Reclaim":
      return mConStr(5, [a.outIx]);
  }
}

export function mintActionToData(a: MintAction): Data {
  switch (a.type) {
    case "CreateCampaign":
      return mConStr(0, [outRefToData(a.seed), a.outIx, a.feeIx]);
    case "MintShards":
      return mConStr(1, []);
    case "BurnTokens":
      return mConStr(2, []);
  }
}

/** `Data` as CBOR hex, the form an inline datum is stored in. */
export function toCbor(data: Data): string {
  return serializeData(data, "Mesh");
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Plutus data in the JSON form `deserializeDatum` returns. */
export type PlutusJson =
  | { constructor: number | bigint; fields: PlutusJson[] }
  | { int: number | bigint }
  | { bytes: string }
  | { list: PlutusJson[] }
  | { map: { k: PlutusJson; v: PlutusJson }[] };

/** Read CBOR hex into the JSON form the parsers take. */
export function fromCbor(cbor: string): PlutusJson {
  return deserializeDatum<PlutusJson>(cbor);
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}

/**
 * The constructor index and fields of a constructor value. Every JS object
 * inherits a `constructor` property, so its type is checked, not its presence.
 */
function constrOf(value: unknown, what: string): { index: number; fields: unknown[] } {
  const index = isObject(value) ? value.constructor : undefined;
  if (
    (typeof index !== "number" && typeof index !== "bigint") ||
    !Array.isArray((value as JsonObject).fields)
  ) {
    throw new Error(`${what}: expected a constructor`);
  }
  return { index: Number(index), fields: (value as JsonObject).fields as unknown[] };
}

/** The fields of constructor `index`, checked to number `arity`. */
function fieldsOf(value: unknown, index: number, arity: number, what: string): unknown[] {
  const c = constrOf(value, what);
  if (c.index !== index || c.fields.length !== arity) {
    throw new Error(
      `${what}: expected constructor ${index} with ${arity} fields, ` +
        `got constructor ${c.index} with ${c.fields.length}`,
    );
  }
  return c.fields;
}

function intOf(value: unknown, what: string): bigint {
  const int = isObject(value) ? value.int : undefined;
  if (typeof int === "bigint") return int;
  if (typeof int === "number" && Number.isSafeInteger(int)) return BigInt(int);
  throw new Error(`${what}: expected an integer`);
}

/** An integer that must fit a JS number exactly (times, durations, indices). */
function numberOf(value: unknown, what: string): number {
  const int = intOf(value, what);
  if (int > BigInt(Number.MAX_SAFE_INTEGER) || int < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${what}: ${int} is not a safe integer`);
  }
  return Number(int);
}

function bytesOf(value: unknown, what: string, length?: number): string {
  const bytes = isObject(value) ? value.bytes : undefined;
  if (typeof bytes !== "string") throw new Error(`${what}: expected bytes`);
  if (length !== undefined && bytes.length !== length * 2) {
    throw new Error(`${what}: expected ${length} bytes, got ${bytes.length / 2}`);
  }
  return bytes.toLowerCase();
}

function listOf(value: unknown, what: string): unknown[] {
  const list = isObject(value) ? value.list : undefined;
  if (!Array.isArray(list)) throw new Error(`${what}: expected a list`);
  return list;
}

export function boolFromData(value: unknown, what = "Bool"): boolean {
  const { index, fields } = constrOf(value, what);
  if ((index !== 0 && index !== 1) || fields.length !== 0) {
    throw new Error(`${what}: expected a Bool`);
  }
  return index === 1;
}

export function optionFromData<T>(
  value: unknown,
  read: (v: unknown) => T,
  what = "Option",
): T | null {
  const { index, fields } = constrOf(value, what);
  if (index === 0 && fields.length === 1) return read(fields[0]);
  if (index === 1 && fields.length === 0) return null;
  throw new Error(`${what}: expected Some or None`);
}

export function outRefFromData(value: unknown, what = "OutputReference"): OutRef {
  const [txHash, outputIndex] = fieldsOf(value, 0, 2, what);
  return {
    txHash: bytesOf(txHash, `${what}.transaction_id`, 32),
    outputIndex: numberOf(outputIndex, `${what}.output_index`),
  };
}

export function credentialFromData(value: unknown, what = "Credential"): Credential {
  const { index, fields } = constrOf(value, what);
  if ((index !== 0 && index !== 1) || fields.length !== 1) {
    throw new Error(`${what}: expected VerificationKey or Script`);
  }
  return { kind: index === 0 ? "key" : "script", hash: bytesOf(fields[0], what, 28) };
}

export function stakeCredentialFromData(value: unknown, what = "StakeCredential"): StakeCredential {
  const { index, fields } = constrOf(value, what);
  if (index === 0 && fields.length === 1) {
    return { kind: "inline", credential: credentialFromData(fields[0], what) };
  }
  if (index === 1 && fields.length === 3) {
    return {
      kind: "pointer",
      slot: intOf(fields[0], `${what}.slot`),
      txIndex: intOf(fields[1], `${what}.transaction_index`),
      certIndex: intOf(fields[2], `${what}.certificate_index`),
    };
  }
  throw new Error(`${what}: expected Inline or Pointer`);
}

export function plutusAddressFromData(value: unknown, what = "Address"): PlutusAddress {
  const [payment, stake] = fieldsOf(value, 0, 2, what);
  return {
    payment: credentialFromData(payment, `${what}.payment_credential`),
    stake: optionFromData(
      stake,
      (v) => stakeCredentialFromData(v, `${what}.stake_credential`),
      `${what}.stake_credential`,
    ),
  };
}

export function engineParamsFromData(value: unknown, what = "EngineParams"): EngineParams {
  const [paused, feeBps, feeAddress, guardian, minWindow] = fieldsOf(value, 0, 5, what);
  return {
    paused: boolFromData(paused, `${what}.paused`),
    feeBps: numberOf(feeBps, `${what}.fee_bps`),
    feeAddress: plutusAddressFromData(feeAddress, `${what}.fee_address`),
    guardian: credentialFromData(guardian, `${what}.guardian`),
    minWindow: numberOf(minWindow, `${what}.min_window`),
  };
}

/** Read the Settings `current` (or `next`) value: `ProtocolSettings { params }`. */
export function protocolSettingsFromData(value: unknown): EngineParams {
  const [params] = fieldsOf(value, 0, 1, "ProtocolSettings");
  return engineParamsFromData(params);
}

export function campaignDatumFromData(value: unknown, what = "CampaignDatum"): CampaignDatum {
  const f = fieldsOf(value, 0, 16, what);
  return {
    id: bytesOf(f[0], `${what}.id`, 28),
    owner: plutusAddressFromData(f[1], `${what}.owner`),
    operator: credentialFromData(f[2], `${what}.operator`),
    rewardPolicy: bytesOf(f[3], `${what}.reward_policy`),
    rewardName: bytesOf(f[4], `${what}.reward_name`),
    terms: bytesOf(f[5], `${what}.terms`, 32),
    budget: intOf(f[6], `${what}.budget`),
    window: numberOf(f[7], `${what}.window`),
    vestDuration: numberOf(f[8], `${what}.vest_duration`),
    recoveryGrace: numberOf(f[9], `${what}.recovery_grace`),
    claimDeadline: numberOf(f[10], `${what}.claim_deadline`),
    nextEpoch: numberOf(f[11], `${what}.next_epoch`),
    bounty: intOf(f[12], `${what}.bounty`),
    bountyBatch: numberOf(f[13], `${what}.bounty_batch`),
    bountyBudget: intOf(f[14], `${what}.bounty_budget`),
    minLeaf: intOf(f[15], `${what}.min_leaf`),
  };
}

export function shardDatumFromData(value: unknown, what = "ShardDatum"): ShardDatum {
  const f = fieldsOf(value, 0, 20, what);
  return {
    campaign: bytesOf(f[0], `${what}.campaign`),
    epoch: numberOf(f[1], `${what}.epoch`),
    shard: numberOf(f[2], `${what}.shard`),
    root: bytesOf(f[3], `${what}.root`),
    total: intOf(f[4], `${what}.total`),
    remaining: intOf(f[5], `${what}.remaining`),
    leaves: numberOf(f[6], `${what}.leaves`),
    claimed: bytesOf(f[7], `${what}.claimed`),
    claimableAt: numberOf(f[8], `${what}.claimable_at`),
    claimDeadline: numberOf(f[9], `${what}.claim_deadline`),
    owner: plutusAddressFromData(f[10], `${what}.owner`),
    rewardPolicy: bytesOf(f[11], `${what}.reward_policy`),
    rewardName: bytesOf(f[12], `${what}.reward_name`),
    vestStart: numberOf(f[13], `${what}.vest_start`),
    vestEnd: numberOf(f[14], `${what}.vest_end`),
    recoveryTime: numberOf(f[15], `${what}.recovery_time`),
    bounty: intOf(f[16], `${what}.bounty`),
    bountyBatch: numberOf(f[17], `${what}.bounty_batch`),
    bountyLeft: intOf(f[18], `${what}.bounty_left`),
    minLeaf: intOf(f[19], `${what}.min_leaf`),
  };
}

export function engineDatumFromData(value: unknown): EngineDatum {
  const { index, fields } = constrOf(value, "EngineDatum");
  if (index === 0 && fields.length === 1) {
    return { type: "Campaign", campaign: campaignDatumFromData(fields[0]) };
  }
  if (index === 1 && fields.length === 1) {
    return { type: "Shard", shard: shardDatumFromData(fields[0]) };
  }
  throw new Error("EngineDatum: expected Campaign or Shard");
}

/** Read an engine UTxO's inline datum. */
export function engineDatumFromCbor(cbor: string): EngineDatum {
  return engineDatumFromData(fromCbor(cbor));
}

export function shardSpecFromData(value: unknown, what = "ShardSpec"): ShardSpec {
  const [root, total, leaves] = fieldsOf(value, 0, 3, what);
  return {
    root: bytesOf(root, `${what}.root`),
    total: intOf(total, `${what}.total`),
    leaves: numberOf(leaves, `${what}.leaves`),
  };
}

export function proofStepFromData(value: unknown, what = "ProofStep"): ProofStep {
  const [hash, sum, left] = fieldsOf(value, 0, 3, what);
  return {
    hash: bytesOf(hash, `${what}.hash`),
    sum: intOf(sum, `${what}.sum`),
    left: boolFromData(left, `${what}.left`),
  };
}

export function claimItemFromData(value: unknown, what = "ClaimItem"): ClaimItem {
  const [index, beneficiary, amount, proof] = fieldsOf(value, 0, 4, what);
  return {
    index: numberOf(index, `${what}.index`),
    beneficiary: credentialFromData(beneficiary, `${what}.beneficiary`),
    amount: intOf(amount, `${what}.amount`),
    proof: listOf(proof, `${what}.proof`).map((s) => proofStepFromData(s)),
  };
}

export function spendActionFromData(value: unknown): SpendAction {
  const { index, fields } = constrOf(value, "SpendAction");
  const what = "SpendAction";
  switch (index) {
    case 0: {
      const [contIx, shards] = fieldsOf(value, 0, 2, `${what}.PostEpoch`);
      return {
        type: "PostEpoch",
        contIx: numberOf(contIx, "PostEpoch.cont_ix"),
        shards: listOf(shards, "PostEpoch.shards").map((s) => shardSpecFromData(s)),
      };
    }
    case 1: {
      const [contIx, amount, feeIx, bountyAmount] = fieldsOf(value, 1, 4, `${what}.TopUp`);
      return {
        type: "TopUp",
        contIx: numberOf(contIx, "TopUp.cont_ix"),
        amount: intOf(amount, "TopUp.amount"),
        feeIx: numberOf(feeIx, "TopUp.fee_ix"),
        bountyAmount: intOf(bountyAmount, "TopUp.bounty_amount"),
      };
    }
    case 2:
      return { type: "Close", outIx: numberOf(fieldsOf(value, 2, 1, `${what}.Close`)[0], "Close.out_ix") };
    case 3: {
      const [contIx, claims] = fieldsOf(value, 3, 2, `${what}.Claim`);
      return {
        type: "Claim",
        contIx: numberOf(contIx, "Claim.cont_ix"),
        claims: listOf(claims, "Claim.claims").map((c) => claimItemFromData(c)),
      };
    }
    case 4:
      return { type: "Veto", outIx: numberOf(fieldsOf(value, 4, 1, `${what}.Veto`)[0], "Veto.out_ix") };
    case 5:
      return {
        type: "Reclaim",
        outIx: numberOf(fieldsOf(value, 5, 1, `${what}.Reclaim`)[0], "Reclaim.out_ix"),
      };
    default:
      throw new Error(`${what}: unknown constructor ${index} (${fields.length} fields)`);
  }
}

export function mintActionFromData(value: unknown): MintAction {
  const { index } = constrOf(value, "MintAction");
  switch (index) {
    case 0: {
      const [seed, outIx, feeIx] = fieldsOf(value, 0, 3, "MintAction.CreateCampaign");
      return {
        type: "CreateCampaign",
        seed: outRefFromData(seed, "CreateCampaign.seed"),
        outIx: numberOf(outIx, "CreateCampaign.out_ix"),
        feeIx: numberOf(feeIx, "CreateCampaign.fee_ix"),
      };
    }
    case 1:
      fieldsOf(value, 1, 0, "MintAction.MintShards");
      return { type: "MintShards" };
    case 2:
      fieldsOf(value, 2, 0, "MintAction.BurnTokens");
      return { type: "BurnTokens" };
    default:
      throw new Error(`MintAction: unknown constructor ${index}`);
  }
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

/** The Plutus view of a bech32 address (payment and inline stake credential). */
export function addressFromBech32(bech32: string): PlutusAddress {
  const { pubKeyHash, scriptHash, stakeCredentialHash, stakeScriptCredentialHash } =
    deserializeAddress(bech32);
  if (!pubKeyHash && !scriptHash) {
    throw new Error(`Cannot read the payment credential of ${bech32}`);
  }
  const payment: Credential = scriptHash
    ? { kind: "script", hash: scriptHash }
    : { kind: "key", hash: pubKeyHash };
  const stake: StakeCredential | null = stakeScriptCredentialHash
    ? { kind: "inline", credential: { kind: "script", hash: stakeScriptCredentialHash } }
    : stakeCredentialHash
      ? { kind: "inline", credential: { kind: "key", hash: stakeCredentialHash } }
      : null;
  return { payment, stake };
}

/** The bech32 address of a Plutus address on network `networkId` (0 = test). */
export function addressToBech32(address: PlutusAddress, networkId: number): string {
  return core.serializePlutusAddressToBech32(toCbor(plutusAddressToData(address)), networkId);
}

/** The payment credential of a bech32 address. */
export function paymentCredentialOf(bech32: string): Credential {
  return addressFromBech32(bech32).payment;
}

/** Same credential? Hashes compare case-insensitively. */
export function sameCredential(a: Credential, b: Credential): boolean {
  return a.kind === b.kind && a.hash.toLowerCase() === b.hash.toLowerCase();
}

/** A key or script credential whose hash is 28 bytes of hex, as the engine requires of roles. */
export function credentialOk(c: Credential): boolean {
  return (c.kind === "key" || c.kind === "script") && /^[0-9a-fA-F]{56}$/.test(c.hash);
}

/**
 * Is this a pointer address? Its stake part is a chain pointer that the
 * Plutus view here drops, and the engine refuses one as a campaign's owner.
 */
export function isPointerAddress(bech32: string): boolean {
  const type = core.Address.fromString(bech32)?.getType();
  return type === core.AddressType.PointerKey || type === core.AddressType.PointerScript;
}

// ---------------------------------------------------------------------------
// The vesting output of a claim
// ---------------------------------------------------------------------------

/**
 * The exact `VestingDatum` the engine requires on a claim's vesting output:
 * the beneficiary, the funder's payment credential as locker, one vested asset
 * (the reward, `amount` of it) and the shard's schedule.
 */
export function claimVestingDatum(
  shard: ShardDatum,
  item: { beneficiary: Credential; amount: bigint },
): VestingDatum {
  return {
    beneficiary: item.beneficiary,
    locker: shard.owner.payment,
    vesting: [{ policyId: shard.rewardPolicy, assetName: shard.rewardName, total: item.amount }],
    startTime: shard.vestStart,
    endTime: shard.vestEnd,
    recoveryTime: shard.recoveryTime,
  };
}

/** The claim's vesting datum as Plutus data (the library's encoding). */
export function claimVestingDatumToData(
  shard: ShardDatum,
  item: { beneficiary: Credential; amount: bigint },
): Data {
  return vestingDatumToData(claimVestingDatum(shard, item));
}

/**
 * Read a linear-vesting datum, the contracts library's `VestingDatum`:
 * `Constr 0 [beneficiary, locker, [Constr 0 [policy, name, total]], start, end, recovery]`.
 * The inverse of the library's `vestingDatumToData`, which has no reader.
 */
export function vestingDatumFromData(value: unknown, what = "VestingDatum"): VestingDatum {
  const [beneficiary, locker, vesting, start, end, recovery] = fieldsOf(value, 0, 6, what);
  return {
    beneficiary: credentialFromData(beneficiary, `${what}.beneficiary`),
    locker: credentialFromData(locker, `${what}.locker`),
    vesting: listOf(vesting, `${what}.vesting`).map((asset, i) => {
      const [policy, name, total] = fieldsOf(asset, 0, 3, `${what}.vesting[${i}]`);
      return {
        policyId: bytesOf(policy, `${what}.vesting[${i}].policy`),
        assetName: bytesOf(name, `${what}.vesting[${i}].name`),
        total: intOf(total, `${what}.vesting[${i}].total`),
      };
    }),
    startTime: numberOf(start, `${what}.start_time`),
    endTime: numberOf(end, `${what}.end_time`),
    recoveryTime: numberOf(recovery, `${what}.recovery_time`),
  };
}

/** Read a vesting UTxO's inline datum. */
export function vestingDatumFromCbor(cbor: string): VestingDatum {
  return vestingDatumFromData(fromCbor(cbor));
}

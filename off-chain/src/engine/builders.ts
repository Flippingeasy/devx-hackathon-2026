import {
  type BuiltTx,
  type InputRef,
  minCoin,
  mint,
  output,
  type OutputDatumInput,
  type OutputPart,
  type PartEntry,
  type Payer,
  type PlutusScriptInput,
  type Protocol,
  referenceInput,
  spend,
  toUtxo,
  type TxBuilder,
  type Utxo,
  type UtxoInput,
  validity,
} from "@meshsdk/core";
import { authorizationParts, type ScriptAuthorizer } from "@contracts-library/meshjs";

import { emptyBitmap, isClaimed, setClaimed } from "./bits.js";
import { bountyTaken, claimEarnings, counts, formatAda, roundUpBounty, shardBounty, TARGET_NET } from "./bounty.js";
import {
  addressFromBech32,
  addressToBech32,
  type CampaignDatum,
  type ClaimItem,
  claimVestingDatumToData,
  type Credential,
  credentialOk,
  type EngineParams,
  engineDatumFromCbor,
  engineDatumToData,
  feeTagToData,
  isPointerAddress,
  mintActionToData,
  type OutRef,
  paymentCredentialOf,
  type PlutusAddress,
  type ShardDatum,
  type ShardSpec,
  spendActionToData,
  tagToData,
  toCbor,
} from "./data.js";
import { buildTree, MAX_U64, verify } from "./merkle.js";
import { MAX_LEAVES, MAX_SHARDS } from "./rewards.js";
import { assetUnit, campaignId, type EngineScript, nftName, shardTokenName } from "./script.js";

// Transaction builders for every engine action (spec/campaign-engine.md,
// "Transactions"). Each takes a `BuildContext` and the UTxOs it acts on, and
// returns the built, UNSIGNED transaction: `await built.sign()` then
// `await built.submit()` (the payer signs), or hand `built.tx` to your own
// signer. They read nothing from the chain themselves beyond what the builder
// looks up, so they work the same on a provider, a devnet or offline.
//
// What the validator checks, these builders get right by construction:
// - Outputs are positional. Each redeemer names its outputs by label, so its
//   index is the output's final position; a claim's vesting outputs follow its
//   shard's continuation in claim order, and the build is checked for that.
// - Time. `claimable_at` is the POSIX ms of the upper validity bound plus the
//   window. The bound is set at a slot start, which converts to a slot and
//   back exactly, so the datum and the script see the same number.
// - Value. Continuations keep everything they held, less what leaves; every
//   output holds at least its min-ada, which the payer (the relayer, for a
//   claim) adds where the reward alone does not cover it.
// - Bounties. A claim that qualifies takes its bounty out of the shard, and it
//   reaches the payer as ordinary change (./bounty.ts has the arithmetic).
// - References. Settings is read as a reference input, and the engine script
//   is used from a reference output when one is given.

/** What every build needs. */
export type BuildContext = {
  /** Builds on the engine's network; reads protocol parameters through its provider. */
  builder: TxBuilder;
  engine: EngineScript;
  /** Pays the fee and any min-ada, gets the change, and signs as the wallet. */
  payer: Payer;
  /** An output holding the engine script as its reference script (see `deployReferenceScript`). */
  referenceScript?: InputRef;
};

/** The Settings UTxO and the `EngineParams` it holds now. */
export type SettingsUtxo = { utxo: UtxoInput; params: EngineParams };

/** A campaign UTxO and its datum. */
export type CampaignUtxo = { utxo: Utxo; datum: CampaignDatum };

/** A shard UTxO and its datum. */
export type ShardUtxo = { utxo: Utxo; datum: ShardDatum };

/** The reward asset: policy id and asset name in hex; `""`, `""` is ada. */
export type RewardAsset = { policyId: string; assetName: string };

const DAY_MS = 86_400_000;
/** The longest challenge window the engine allows, in ms: 90 days. */
export const MAX_WINDOW = 90 * DAY_MS;
/**
 * The longest vesting, the longest recovery grace, and the latest claim
 * deadline after creation, each in ms: 3,650 days.
 */
export const MAX_SPAN = 3_650 * DAY_MS;

/** Default validity window of transactions that need an upper bound. */
export const DEFAULT_TTL_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// Reading engine UTxOs
// ---------------------------------------------------------------------------

function inlineDatum(utxo: Utxo): string {
  if (utxo.datum?.type !== "inline") {
    throw new Error(`${utxo.txHash}#${utxo.outputIndex} holds no inline datum`);
  }
  return utxo.datum.data.content;
}

function atEngine(utxo: Utxo, engine: EngineScript): void {
  const { payment } = addressFromBech32(utxo.address);
  if (payment.kind !== "script" || payment.hash !== engine.hash) {
    throw new Error(`${utxo.txHash}#${utxo.outputIndex} is not at the engine script`);
  }
}

/** Read a campaign UTxO: at the engine, with a `Campaign` datum, holding its NFT. */
export function readCampaign(input: UtxoInput, engine: EngineScript): CampaignUtxo {
  const utxo = toUtxo(input);
  atEngine(utxo, engine);
  const datum = engineDatumFromCbor(inlineDatum(utxo));
  if (datum.type !== "Campaign") throw new Error("Not a campaign UTxO");
  if (utxo.value[engine.hash + nftName(datum.campaign.id)] !== 1n) {
    throw new Error("The campaign UTxO does not hold its NFT");
  }
  return { utxo, datum: datum.campaign };
}

/** Read a shard UTxO: at the engine, with a `Shard` datum, holding its shard token. */
export function readShard(input: UtxoInput, engine: EngineScript): ShardUtxo {
  const utxo = toUtxo(input);
  atEngine(utxo, engine);
  const datum = engineDatumFromCbor(inlineDatum(utxo));
  if (datum.type !== "Shard") throw new Error("Not a shard UTxO");
  if (utxo.value[engine.hash + shardTokenName(datum.shard.campaign)] !== 1n) {
    throw new Error("The shard UTxO does not hold its shard token");
  }
  return { utxo, datum: datum.shard };
}

/** A shard already read (`readShard`), or a UTxO to read as one. */
export function asShard(input: ShardUtxo | UtxoInput, engine: EngineScript): ShardUtxo {
  const isRead = typeof input === "object" && input !== null && "utxo" in input && "datum" in input;
  return isRead ? (input as ShardUtxo) : readShard(input as UtxoInput, engine);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Value = Record<string, bigint>;

/** `value` with `delta` of `unit` added (or taken, when negative). */
function adjust(value: Value, unit: string, delta: bigint): Value {
  const next = { ...value, [unit]: (value[unit] ?? 0n) + delta };
  if (next[unit]! < 0n) throw new Error(`Not enough ${unit}: short by ${-next[unit]!}`);
  if (next[unit] === 0n && unit !== "lovelace") delete next[unit];
  return next;
}

/**
 * An output that holds at least its min-ada: the lovelace given, raised if
 * short.
 *
 * With `deposit`, the min-ada is added on top of the lovelace given instead.
 * Engine outputs that track an ada amount are made this way: the tracked
 * amount can then be paid out in full without the output falling below the
 * ledger's minimum, so no later payer (a claimant, say) ever has to top it up.
 * The validator keeps the deposit locked until the output is closed, vetoed or
 * reclaimed. Bounty money counts as tracked ada, so with a token reward the
 * two forms differ only when there are bounties.
 */
function payTo(
  params: Pick<Protocol, "coinsPerUtxoSize">,
  o: { address: string; value: Value; datum?: OutputDatumInput; label: string; deposit?: boolean },
): OutputPart {
  const { deposit = false, value, ...rest } = o;
  const { lovelace = 0n, ...tokens } = value;
  const coin = (min: bigint) => (deposit ? lovelace + min : lovelace > min ? lovelace : min);
  const measure = (held: Value) =>
    minCoin(output({ address: o.address, value: held, ...(o.datum && { datum: o.datum }) }), params);
  // Measured twice: the lovelace takes more bytes once it is set, which can
  // raise the minimum a little.
  const first = coin(measure(tokens));
  const settled = coin(measure({ ...tokens, lovelace: first }));
  return output({ ...rest, value: { ...tokens, lovelace: settled > first ? settled : first } });
}

function inline(data: Parameters<typeof engineDatumToData>[0]): OutputDatumInput {
  return { type: "inline", data: engineDatumToData(data) };
}

/** The engine script for a spend or mint part: from the reference output when there is one. */
function engineScriptInput(ctx: BuildContext): PlutusScriptInput {
  return ctx.referenceScript !== undefined
    ? { reference: ctx.referenceScript, scriptHash: ctx.engine.hash, version: "V3" }
    : ctx.engine.script;
}

function authorize(credential: Credential, authorizer: ScriptAuthorizer | undefined): PartEntry[] {
  return authorizationParts(credential, authorizer);
}

/** The start of the slot holding `time`: an upper bound there is seen by scripts exactly. */
export function slotStart(builder: TxBuilder, time: number): number {
  return builder.timeAt(builder.slotAt(time));
}

function rewardUnit(reward: { rewardPolicy: string; rewardName: string }): string {
  return assetUnit(reward.rewardPolicy, reward.rewardName);
}

function ownerAddress(ctx: BuildContext, owner: PlutusAddress): string {
  return addressToBech32(owner, ctx.builder.network.networkId);
}

async function protocolParams(ctx: BuildContext): Promise<Pick<Protocol, "coinsPerUtxoSize">> {
  return (await ctx.builder.chain()).params;
}

/** Fail the build early, with the reason, where the validator would. */
function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

/** What an engine output tracks: `amount` of the reward and `bounty` lovelace, with its token. */
function tracked(token: string, unit: string, amount: bigint, bounty: bigint): Value {
  return adjust(adjust({ [token]: 1n }, unit, amount), "lovelace", bounty);
}

/** The highest rate the engine ever charges, whatever Settings says: 10%. */
export const MAX_FEE_BPS = 1000;

/**
 * The fee on a deposit: amount × rate / 10000, rounded up, at the Settings
 * rate capped at `MAX_FEE_BPS`. The same arithmetic as the validator's
 * `fee_paid`: any deposit that owes a fraction of a unit pays one unit.
 */
export function depositFee(amount: bigint, params: EngineParams): bigint {
  const bps = BigInt(Math.min(params.feeBps, MAX_FEE_BPS));
  if (bps <= 0n) return 0n;
  return (amount * bps + 9999n) / 10000n;
}

/** Check that the outputs a redeemer points at sit where it says. */
function expectOutputs(built: BuiltTx, labels: string[], from: number): void {
  labels.forEach((label, k) => {
    if (built.outputs[from + k]?.label !== label) {
      throw new Error(`Output ${from + k} should be "${label}"; the outputs are out of order`);
    }
  });
}

/** Index of the output made by the part labelled `label`. */
function indexOf(built: BuiltTx, label: string): number {
  const ix = built.outputs.findIndex((o) => o.label === label);
  if (ix < 0) throw new Error(`No output labelled "${label}"`);
  return ix;
}

// ---------------------------------------------------------------------------
// Reference script
// ---------------------------------------------------------------------------

/**
 * Build the transaction that publishes the engine script as a reference
 * script, so later transactions do not carry its bytes. By default it sits at
 * the engine's own address without a datum: the engine refuses to spend any
 * output without a datum, so it can never be spent, and its min-ada is locked
 * for good. Give `address` to keep it elsewhere.
 */
export async function deployReferenceScript(
  ctx: BuildContext,
  options: { address?: string } = {},
): Promise<{ built: BuiltTx; outRef: OutRef }> {
  const built = await ctx.builder.build(
    output({
      address: options.address ?? ctx.engine.address,
      value: {},
      scriptRef: ctx.engine.script,
      label: "reference",
    }),
    { payer: ctx.payer },
  );
  return { built, outRef: { txHash: built.txHash, outputIndex: indexOf(built, "reference") } };
}

// ---------------------------------------------------------------------------
// Create campaign
// ---------------------------------------------------------------------------

export type CreateCampaignArgs = {
  settings: SettingsUtxo;
  /** The funder's address (bech32): it authorizes, and refunds are paid to it exactly. */
  owner: string;
  /** Posts epoch roots. */
  operator: Credential;
  reward: RewardAsset;
  /**
   * blake2b-256 of the campaign's published terms file (`termsHash` in
   * ./terms.ts), 64 hex chars. The campaign commits to it for good.
   */
  terms: string;
  budget: bigint;
  /** Challenge window per epoch, in ms (at least Settings' `min_window`). */
  window: number;
  /** Length of each claim's vesting, in ms. */
  vestDuration: number;
  /**
   * In ms: once both a claim's vesting and the claim deadline have passed, and
   * then this much, the funder may recover what a claimant never withdrew.
   */
  recoveryGrace: number;
  /** POSIX ms; after it, unclaimed shard funds can be returned to the funder. */
  claimDeadline: number;
  /** The chain's time (POSIX ms); the transaction is valid until `now + ttlMs`. */
  now: number;
  ttlMs?: number;
  /** The UTxO the campaign id derives from; one of the payer's by default. */
  seed?: UtxoInput;
  /**
   * The smallest reward the campaign's terms allow (`minRewardOf`), in the
   * reward asset's smallest unit; 0, the default, for none. It is recorded on
   * chain as `min_leaf`, so that leaves the terms rule out earn no bounty.
   * The engine cannot read the terms: give it the same minimum they do.
   */
  minReward?: bigint;
  /** A bounty for whoever submits the claims; none by default. */
  bounty?: BountyOptions;
};

/** A campaign's bounty, as its funder sets it at creation. */
export type BountyOptions = {
  /** Lovelace one qualifying claim may take. Fixed for good. */
  amount: bigint;
  /**
   * Leaves of one shard, worth the minimum reward or more, that a claim must
   * pay to qualify, unless it finishes the shard. Fixed for good.
   */
  batch: number;
  /** Lovelace set aside for bounties now; `topUp` adds more. Not charged the fee. */
  budget: bigint;
  /** Accept a bounty that nets an operator less than `TARGET_NET` per full batch. */
  allowLow?: boolean;
};

/**
 * Build the transaction that creates a campaign: it spends the seed, mints the
 * campaign NFT, locks `budget` of the reward asset with the campaign datum
 * (plus the output's min-ada as a deposit), and pays the fee on the budget to
 * the Settings fee address. A bounty budget is locked beside the budget and
 * pays no fee.
 *
 * With a bounty, a full batch is built and run first (`quoteClaim`): a batch
 * that fits in no transaction is refused, and so is a bounty too low to leave
 * an operator `TARGET_NET`, unless `allowLow` is set.
 */
export async function createCampaign(
  ctx: BuildContext,
  args: CreateCampaignArgs,
): Promise<{ built: BuiltTx; campaignId: string }> {
  const params = args.settings.params;
  const { policyId, assetName } = args.reward;
  check(!params.paused, "The protocol is paused: no new campaigns");
  check(args.budget > 0n, "The budget must be positive");
  check(
    Number.isSafeInteger(args.window) && args.window > 0 && args.window >= params.minWindow,
    `The window must be positive and at least ${params.minWindow} ms: an epoch with no window could never be vetoed`,
  );
  check(args.window <= MAX_WINDOW, "The window can be at most 90 days");
  check(args.vestDuration > 0, "The vesting duration must be positive");
  check(args.vestDuration <= MAX_SPAN, "The vesting duration can be at most 3,650 days");
  check(args.recoveryGrace > 0, "The recovery grace must be positive");
  check(args.recoveryGrace <= MAX_SPAN, "The recovery grace can be at most 3,650 days");
  const minReward = args.minReward ?? 0n;
  check(minReward >= 0n && minReward <= MAX_U64, "The minimum reward must fit in 64 bits, and cannot be negative");
  check(policyId !== ctx.engine.hash, "The reward cannot be an engine token");
  check(policyId !== "" || assetName === "", "Ada has an empty asset name");
  check(/^[0-9a-fA-F]{64}$/.test(args.terms), "The terms hash must be 32 bytes of hex (see termsHash)");
  // Refunds and payouts go to the owner's exact address, and only the operator
  // can post: a malformed one would lock the funds for good.
  check(credentialOk(args.operator), "The operator must be a key or script credential of 28 bytes");
  check(!isPointerAddress(args.owner), "The owner's address cannot be a pointer address");
  const owner = addressFromBech32(args.owner);
  check(
    credentialOk(owner.payment) && (owner.stake === null || (owner.stake.kind === "inline" && credentialOk(owner.stake.credential))),
    "The owner's address must hold 28-byte credentials",
  );

  const until = slotStart(ctx.builder, args.now + (args.ttlMs ?? DEFAULT_TTL_MS));
  check(
    args.claimDeadline > until + 2 * args.window,
    "The claim deadline must be more than two windows after the transaction's validity ends " +
      `(${new Date(until).toISOString()}): one to challenge an epoch, one to claim it`,
  );
  check(args.claimDeadline <= until + MAX_SPAN, "The claim deadline can be at most 3,650 days away");

  const seed =
    args.seed !== undefined
      ? toUtxo(args.seed)
      : await (async () => {
          const { utxos } = await ctx.builder.readPayer(ctx.payer);
          const pick = utxos.find((u) => u.script === undefined) ?? utxos[0];
          if (pick === undefined) throw new Error("The payer has no UTxO to seed the campaign");
          return pick;
        })();
  const id = campaignId(seed);
  const datum: CampaignDatum = {
    id,
    owner,
    operator: { kind: args.operator.kind, hash: args.operator.hash.toLowerCase() },
    rewardPolicy: policyId,
    rewardName: assetName,
    terms: args.terms.toLowerCase(),
    budget: args.budget,
    window: args.window,
    vestDuration: args.vestDuration,
    recoveryGrace: args.recoveryGrace,
    claimDeadline: args.claimDeadline,
    nextEpoch: 0,
    bounty: args.bounty?.amount ?? 0n,
    bountyBatch: args.bounty?.batch ?? 1,
    bountyBudget: args.bounty?.budget ?? 0n,
    minLeaf: minReward > 1n ? minReward : 1n,
  };
  if (args.bounty !== undefined) await checkBounty(ctx, datum, args.bounty, minReward);
  const unit = assetUnit(policyId, assetName);
  const fee = depositFee(args.budget, params);
  const pp = await protocolParams(ctx);

  const built = await ctx.builder.build(
    [
      spend.pubKey({ utxo: seed, label: "seed" }),
      mint.plutus({
        script: engineScriptInput(ctx),
        policyId: ctx.engine.hash,
        redeemer: {
          data: (tx) =>
            mintActionToData({
              type: "CreateCampaign",
              seed: { txHash: seed.txHash, outputIndex: seed.outputIndex },
              outIx: tx.output("campaign"),
              feeIx: fee > 0n ? tx.output("fee") : 0,
            }),
        },
        assets: { [nftName(id)]: 1n },
        label: "nft",
      }),
      referenceInput({ utxo: args.settings.utxo, label: "settings" }),
      payTo(pp, {
        address: ctx.engine.address,
        value: tracked(ctx.engine.hash + nftName(id), unit, datum.budget, datum.bountyBudget),
        datum: inline({ type: "Campaign", campaign: datum }),
        label: "campaign",
        deposit: true,
      }),
      fee > 0n &&
        payTo(pp, {
          address: addressToBech32(params.feeAddress, ctx.builder.network.networkId),
          value: adjust({}, unit, fee),
          // The fee answers for the seed.
          datum: { type: "inline", data: feeTagToData(ctx.engine.hash, seed) },
          label: "fee",
        }),
      validity({ until }),
    ],
    { payer: ctx.payer },
  );
  return { built, campaignId: id };
}

// ---------------------------------------------------------------------------
// Top up
// ---------------------------------------------------------------------------

/**
 * Build the transaction that adds `amount` to a campaign's budget,
 * `bountyAmount` lovelace to its bounty budget, or both (the owner
 * authorizes). The fee is charged on `amount` alone.
 */
export async function topUp(
  ctx: BuildContext,
  args: {
    settings: SettingsUtxo;
    campaign: CampaignUtxo;
    /** Reward to add; 0 to add bounties alone. */
    amount: bigint;
    /** Lovelace to add for bounties; 0 by default. */
    bountyAmount?: bigint;
    /** How to invoke the owner's script, when the owner is a script credential. */
    authorizer?: ScriptAuthorizer;
  },
): Promise<BuiltTx> {
  const { params } = args.settings;
  const c = args.campaign.datum;
  check(!params.paused, "The protocol is paused: no top-ups");
  const bountyAmount = args.bountyAmount ?? 0n;
  check(args.amount >= 0n && bountyAmount >= 0n, "A top-up cannot be negative");
  check(args.amount + bountyAmount > 0n, "The amount must be positive");
  check(bountyAmount === 0n || c.bounty > 0n, "This campaign pays no bounty, and that is fixed: the money would sit idle");
  const unit = rewardUnit(c);
  const fee = depositFee(args.amount, params);
  const pp = await protocolParams(ctx);

  return ctx.builder.build(
    [
      spend.plutus({
        utxo: args.campaign.utxo,
        script: engineScriptInput(ctx),
        redeemer: {
          data: (tx) =>
            spendActionToData({
              type: "TopUp",
              contIx: tx.output("campaign"),
              amount: args.amount,
              feeIx: fee > 0n ? tx.output("fee") : 0,
              bountyAmount,
            }),
        },
        label: "campaign",
      }),
      referenceInput({ utxo: args.settings.utxo, label: "settings" }),
      payTo(pp, {
        address: args.campaign.utxo.address,
        value: adjust(adjust({ ...args.campaign.utxo.value }, unit, args.amount), "lovelace", bountyAmount),
        datum: inline({
          type: "Campaign",
          campaign: { ...c, budget: c.budget + args.amount, bountyBudget: c.bountyBudget + bountyAmount },
        }),
        label: "campaign",
      }),
      fee > 0n &&
        payTo(pp, {
          address: addressToBech32(params.feeAddress, ctx.builder.network.networkId),
          value: adjust({}, unit, fee),
          // The fee answers for the campaign input.
          datum: { type: "inline", data: feeTagToData(ctx.engine.hash, args.campaign.utxo) },
          label: "fee",
        }),
      authorize(c.owner.payment, args.authorizer),
    ],
    { payer: ctx.payer },
  );
}

// ---------------------------------------------------------------------------
// Post epoch
// ---------------------------------------------------------------------------

/**
 * Build the transaction that posts the next epoch: the campaign continues with
 * `budget -= Σ total` and `next_epoch += 1`, and each shard gets its own UTxO
 * with one shard token, funded with its total and its bounties out of the
 * bounty budget (plus its min-ada as a deposit, which the payer provides).
 * Claims open at `claimableAt` = the transaction's upper validity bound + the
 * window, which must leave at least one more window before the claim deadline.
 * With a bounty, every shard but the last holds at least a full batch.
 */
export async function postEpoch(
  ctx: BuildContext,
  args: {
    settings: SettingsUtxo;
    campaign: CampaignUtxo;
    shards: ShardSpec[];
    /** The chain's time (POSIX ms); the transaction is valid until `now + ttlMs`. */
    now: number;
    ttlMs?: number;
    /** How to invoke the operator's script, when the operator is a script credential. */
    authorizer?: ScriptAuthorizer;
  },
): Promise<{ built: BuiltTx; epoch: number; claimableAt: number }> {
  const c = args.campaign.datum;
  const n = args.shards.length;
  check(!args.settings.params.paused, "The protocol is paused: no new epochs");
  check(n >= 1 && n <= MAX_SHARDS, `An epoch has 1..${MAX_SHARDS} shards`);
  args.shards.forEach((s, i) => {
    check(/^[0-9a-f]{64}$/.test(s.root), `Shard ${i}: the root must be 32 bytes of hex`);
    check(s.total > 0n, `Shard ${i}: the total must be positive`);
    check(s.leaves >= 1 && s.leaves <= MAX_LEAVES, `Shard ${i}: 1..${MAX_LEAVES} leaves`);
  });
  if (c.bounty > 0n) {
    args.shards.slice(0, -1).forEach((s, i) =>
      check(
        s.leaves >= c.bountyBatch,
        `Shard ${i} has ${s.leaves} leaves, fewer than the bounty's batch of ${c.bountyBatch}: only the last shard may`,
      ),
    );
  }
  const allocated = args.shards.reduce((acc, s) => acc + s.total, 0n);
  check(allocated <= c.budget, `The shards allocate ${allocated}, the budget holds ${c.budget}`);
  const bounties = args.shards.map((s) => shardBounty(c.bounty, c.bountyBatch, s.leaves));
  const allBounties = bounties.reduce((acc, b) => acc + b, 0n);
  check(
    allBounties <= c.bountyBudget,
    `The shards need ${allBounties} lovelace for bounties, the bounty budget holds ${c.bountyBudget}: top it up first`,
  );

  const until = slotStart(ctx.builder, args.now + (args.ttlMs ?? DEFAULT_TTL_MS));
  const claimableAt = until + c.window;
  check(
    claimableAt + c.window <= c.claimDeadline,
    `Claims would open at ${new Date(claimableAt).toISOString()}, less than one window before the claim deadline ` +
      `of ${new Date(c.claimDeadline).toISOString()}: it is too late to post another epoch`,
  );
  const vestEnd = claimableAt + c.vestDuration;
  // The funder may recover unwithdrawn vesting only once both the vesting and
  // the claim deadline have passed, plus the grace: a reward claimed at any
  // time up to the deadline can never be taken back at once.
  const recoveryTime = Math.max(vestEnd, c.claimDeadline) + c.recoveryGrace;

  const unit = rewardUnit(c);
  const token = shardTokenName(c.id);
  const pp = await protocolParams(ctx);
  const shardLabels = args.shards.map((_, i) => `shard-${i}`);

  const built = await ctx.builder.build(
    [
      spend.plutus({
        utxo: args.campaign.utxo,
        script: engineScriptInput(ctx),
        redeemer: {
          data: (tx) =>
            spendActionToData({ type: "PostEpoch", contIx: tx.output("campaign"), shards: args.shards }),
        },
        label: "campaign",
      }),
      mint.plutus({
        script: engineScriptInput(ctx),
        policyId: ctx.engine.hash,
        redeemer: { data: mintActionToData({ type: "MintShards" }) },
        assets: { [token]: BigInt(n) },
        label: "shards",
      }),
      referenceInput({ utxo: args.settings.utxo, label: "settings" }),
      payTo(pp, {
        address: args.campaign.utxo.address,
        value: adjust(adjust({ ...args.campaign.utxo.value }, unit, -allocated), "lovelace", -allBounties),
        datum: inline({
          type: "Campaign",
          campaign: {
            ...c,
            budget: c.budget - allocated,
            nextEpoch: c.nextEpoch + 1,
            bountyBudget: c.bountyBudget - allBounties,
          },
        }),
        label: "campaign",
      }),
      args.shards.map((s, i) =>
        payTo(pp, {
          address: args.campaign.utxo.address,
          value: tracked(ctx.engine.hash + token, unit, s.total, bounties[i]!),
          datum: inline({
            type: "Shard",
            shard: {
              campaign: c.id,
              epoch: c.nextEpoch,
              shard: i,
              root: s.root,
              total: s.total,
              remaining: s.total,
              leaves: s.leaves,
              claimed: emptyBitmap(s.leaves),
              claimableAt,
              claimDeadline: c.claimDeadline,
              owner: c.owner,
              rewardPolicy: c.rewardPolicy,
              rewardName: c.rewardName,
              vestStart: claimableAt,
              vestEnd,
              recoveryTime,
              bounty: c.bounty,
              bountyBatch: c.bountyBatch,
              bountyLeft: bounties[i]!,
              minLeaf: c.minLeaf,
            },
          }),
          label: shardLabels[i]!,
          deposit: true,
        }),
      ),
      authorize(c.operator, args.authorizer),
      validity({ until }),
    ],
    { payer: ctx.payer },
  );
  if (built.validity?.until !== until) {
    throw new Error(`The upper bound became ${built.validity?.until}, not ${until}`);
  }
  expectOutputs(built, shardLabels, indexOf(built, "campaign") + 1);
  return { built, epoch: c.nextEpoch, claimableAt };
}

// ---------------------------------------------------------------------------
// Claim
// ---------------------------------------------------------------------------

/** The leaves to claim from one shard. */
export type ShardClaims = { shard: ShardUtxo; items: ClaimItem[] };

/**
 * Build the transaction that pays a batch of leaves into linear vesting, from
 * one shard or several. Anyone may submit it: each reward can only reach a
 * vesting UTxO of its beneficiary. The payer covers the vesting outputs'
 * min-ada, and takes the bounty each shard's items earn, as change. Per shard,
 * the outputs are its continuation and then one vesting output per item, in
 * order.
 */
export async function claim(
  ctx: BuildContext,
  args: {
    claims: ShardClaims[];
    /** The chain's time (POSIX ms); the transaction is valid from then. */
    now: number;
    /**
     * Leave the bounties in the shards. They are not offered again: they go
     * back to the funder at the reclaim.
     */
    declineBounty?: boolean;
  },
): Promise<BuiltTx> {
  check(args.claims.length > 0, "Nothing to claim");
  // A claim shares its transaction with no other script: every input sits at
  // a key address or at the engine. The builder never spends a payer's
  // script-locked UTxOs, so a payer at a script address could not pay at all.
  const { changeAddress } = await ctx.builder.readPayer(ctx.payer);
  check(
    paymentCredentialOf(changeAddress).kind === "key",
    "A claim shares its transaction with no other script: pay for it from a wallet at a key address",
  );
  const networkId = ctx.builder.network.networkId;
  const vesting = addressToBech32(
    { payment: { kind: "script", hash: ctx.engine.params.vestingHash }, stake: null },
    networkId,
  );
  const pp = await protocolParams(ctx);
  const seen = new Set<string>();

  const parts = args.claims.map(({ shard, items }, g) => {
    const d = shard.datum;
    const where = `Shard ${d.shard} of epoch ${d.epoch}`;
    const key = `${shard.utxo.txHash}#${shard.utxo.outputIndex}`;
    check(!seen.has(key), `${where} is listed twice`);
    seen.add(key);
    check(items.length > 0, `${where}: nothing to claim`);
    check(args.now >= d.claimableAt, `${where} opens for claims at ${new Date(d.claimableAt).toISOString()}`);

    let claimed = d.claimed;
    let paid = 0n;
    for (const item of items) {
      check(item.index >= 0 && item.index < d.leaves, `${where}: leaf ${item.index} is out of range`);
      check(!isClaimed(claimed, item.index), `${where}: leaf ${item.index} is already claimed`);
      check(item.amount > 0n, `${where}: leaf ${item.index} has no amount`);
      check(verify(d.root, d.total, item, item.proof), `${where}: the proof of leaf ${item.index} does not verify`);
      claimed = setClaimed(claimed, item.index);
      paid += item.amount;
    }
    const unit = rewardUnit(d);
    const cont = `continuation-${g}`;
    const remaining = d.remaining - paid;
    // The datum's `bountyLeft` falls by what the claim earns, taken or not.
    const earned = bountyTaken(d, items.filter((item) => counts(d, item)).length, remaining);
    const kept = adjust({ ...shard.utxo.value }, unit, -paid);
    return [
      spend.plutus({
        utxo: shard.utxo,
        script: engineScriptInput(ctx),
        redeemer: {
          data: (tx) => spendActionToData({ type: "Claim", contIx: tx.output(cont), claims: items }),
        },
        label: `shard-${g}`,
      }),
      payTo(pp, {
        address: shard.utxo.address,
        value: args.declineBounty ? kept : adjust(kept, "lovelace", -earned),
        datum: inline({ type: "Shard", shard: { ...d, claimed, remaining, bountyLeft: d.bountyLeft - earned } }),
        label: cont,
      }),
      items.map((item, k) =>
        payTo(pp, {
          address: vesting,
          value: adjust({}, unit, item.amount),
          datum: { type: "inline", data: claimVestingDatumToData(d, item) },
          label: `vesting-${g}-${k}`,
        }),
      ),
    ];
  });
  const opens = Math.max(...args.claims.map((c) => c.shard.datum.claimableAt));

  const built = await ctx.builder.build([parts, validity({ from: Math.max(args.now, opens) })], {
    payer: ctx.payer,
  });
  args.claims.forEach(({ items }, g) =>
    expectOutputs(
      built,
      items.map((_, k) => `vesting-${g}-${k}`),
      indexOf(built, `continuation-${g}`) + 1,
    ),
  );
  for (const input of built.inputs) {
    const { payment } = addressFromBech32(input.address);
    check(
      payment.kind === "key" || payment.hash === ctx.engine.hash,
      `Input ${input.txHash}#${input.outputIndex} sits at another script, which a claim cannot share its transaction with`,
    );
  }
  return built;
}

// ---------------------------------------------------------------------------
// Pricing a bounty
// ---------------------------------------------------------------------------

/** What a claim of one full batch costs whoever submits it, from a transaction built and run. */
export type ClaimQuote = {
  leaves: number;
  fee: bigint;
  /** Minimum ada the submitter adds to the vesting outputs. */
  vestingAda: bigint;
  /** The lowest bounty that nets `TARGET_NET`, rounded up to 0.1 ada. */
  required: bigint;
  /** Transaction size in bytes, and its execution units. */
  size: number;
  mem: bigint;
  steps: bigint;
};

/** The fields of a campaign a quote depends on. */
export type QuoteTerms = Pick<
  CampaignDatum,
  "id" | "owner" | "rewardPolicy" | "rewardName" | "window" | "vestDuration" | "recoveryGrace" | "claimDeadline"
>;

/**
 * Price a claim of `leaves` leaves at its most expensive: build it, and run
 * the engine on it, against a made-up full shard (2,048 leaves, so proofs of
 * 11 steps), paid for by a made-up wallet. Nothing is looked up but the
 * protocol parameters. Amounts are as long as they get in a transaction (9
 * bytes), because the batch is fixed for good while top-ups raise the budget.
 * An ada reward is priced a second time with every leaf at `minReward`, the
 * least the terms allow, where the minimum ada an operator adds is the most it
 * can be. The engine script is read from a reference output, as operators do;
 * carried in the transaction it would leave little room for leaves. Returns
 * undefined when no transaction holds that many leaves.
 */
export async function quoteClaim(
  ctx: Pick<BuildContext, "builder" | "engine">,
  terms: QuoteTerms,
  leaves: number,
  minReward = 0n,
): Promise<ClaimQuote | undefined> {
  check(Number.isInteger(leaves) && leaves >= 1, "A batch holds at least one leaf");
  // More than this can never fit, and a batch need not be a number of leaves at all.
  if (leaves > MAX_LEAVES) return undefined;
  const long = await fullShardClaim(ctx, terms, leaves, LONG_AMOUNT > minReward ? LONG_AMOUNT : minReward);
  const small = terms.rewardPolicy === "" ? await fullShardClaim(ctx, terms, leaves, minReward) : long;
  if (long === undefined || small === undefined) return undefined;
  const most = <T extends number | bigint>(a: T, b: T) => (a > b ? a : b);
  const fee = most(long.fee, small.fee);
  const vestingAda = most(long.vestingAda, small.vestingAda);
  return {
    leaves,
    fee,
    vestingAda,
    required: roundUpBounty(TARGET_NET + fee + vestingAda),
    size: most(long.size, small.size),
    mem: most(long.mem, small.mem),
    steps: most(long.steps, small.steps),
  };
}

/** The smallest amount that CBOR writes in 9 bytes, as it does all larger ones. */
const LONG_AMOUNT = 2n ** 32n;

/** Build `quoteClaim`'s claim, its leaves worth `amount` each; undefined when it does not fit. */
async function fullShardClaim(
  ctx: Pick<BuildContext, "builder" | "engine">,
  terms: QuoteTerms,
  leaves: number,
  amount: bigint,
): Promise<Omit<ClaimQuote, "leaves" | "required"> | undefined> {
  const capped = (n: bigint) => (n < 1n ? 1n : n > MAX_U64 / BigInt(MAX_LEAVES) ? MAX_U64 / BigInt(MAX_LEAVES) : n);
  const claimedAmount = capped(amount);
  const typical = claimedAmount > LONG_AMOUNT ? claimedAmount : LONG_AMOUNT;
  const first = MAX_LEAVES - leaves;
  const all = Array.from({ length: MAX_LEAVES }, (_, index) => ({
    index,
    beneficiary: { kind: "key" as const, hash: (index + 1).toString(16).padStart(56, "a") },
    amount: index >= first ? claimedAmount : typical,
  }));
  const tree = buildTree(all);

  const networkId = ctx.builder.network.networkId;
  // Any time the network's clock knows will do, and the campaign's own is one.
  const claimableAt = slotStart(ctx.builder, terms.claimDeadline);
  const vestEnd = claimableAt + terms.vestDuration;
  const bounty = 100_000_000n;
  const datum: ShardDatum = {
    campaign: terms.id,
    epoch: 999,
    shard: MAX_SHARDS - 1,
    root: tree.root,
    total: tree.total,
    remaining: tree.total,
    leaves: MAX_LEAVES,
    claimed: emptyBitmap(MAX_LEAVES),
    claimableAt,
    claimDeadline: terms.claimDeadline,
    owner: terms.owner,
    rewardPolicy: terms.rewardPolicy,
    rewardName: terms.rewardName,
    vestStart: claimableAt,
    vestEnd,
    recoveryTime: vestEnd + terms.recoveryGrace,
    bounty,
    bountyBatch: leaves,
    bountyLeft: shardBounty(bounty, leaves, MAX_LEAVES),
    minLeaf: claimedAmount,
  };
  const made = (n: number, address: string, value: Value, rest: Partial<Utxo> = {}): Utxo =>
    ({ txHash: n.toString(16).padStart(64, "f"), outputIndex: 1, address, value, ...rest }) as Utxo;
  const deposit = 10_000_000n;
  const shardUtxo = made(
    1,
    ctx.engine.address,
    adjust(
      tracked(ctx.engine.hash + shardTokenName(terms.id), rewardUnit(terms), tree.total, datum.bountyLeft),
      "lovelace",
      deposit,
    ),
    { datum: { type: "inline", data: { type: "CBOR", content: toCbor(engineDatumToData({ type: "Shard", shard: datum })) } } },
  );
  const wallet = addressToBech32(
    {
      payment: { kind: "key", hash: "0e".repeat(28) },
      stake: { kind: "inline", credential: { kind: "key", hash: "0f".repeat(28) } },
    },
    networkId,
  );
  // The script as a published output holds it: what `deployReferenceScript` makes.
  const reference = made(2, ctx.engine.address, { lovelace: 50_000_000n }, {
    script: { type: "plutus", version: "V3", code: ctx.engine.script.code, hash: ctx.engine.hash },
  });
  const claims = [
    {
      shard: { utxo: shardUtxo, datum },
      items: all.slice(first).map((leaf) => ({ ...leaf, proof: tree.proofs[leaf.index]! })),
    },
  ];
  let built: BuiltTx;
  try {
    built = await claim(
      {
        builder: ctx.builder,
        engine: ctx.engine,
        referenceScript: reference,
        payer: {
          changeAddress: wallet,
          utxos: [made(3, wallet, { lovelace: 10_000_000_000n }), made(4, wallet, { lovelace: 50_000_000n })],
        },
      },
      { claims, now: claimableAt },
    );
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === "TX_TOO_LARGE" || code === "EXUNITS_EXCEEDED") return undefined;
    throw err;
  }
  const { fee, vestingAda } = claimEarnings(built, claims);
  return {
    fee,
    vestingAda,
    size: built.tx.length / 2,
    mem: built.exUnits.mem,
    steps: built.exUnits.steps,
  };
}

/** The most leaves of a full shard one claim holds, at most `atMost`. */
export async function largestBatch(
  ctx: Pick<BuildContext, "builder" | "engine">,
  terms: QuoteTerms,
  minReward = 0n,
  atMost = 64,
): Promise<number> {
  let fits = 0;
  let over = atMost + 1;
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if ((await quoteClaim(ctx, terms, middle, minReward)) !== undefined) fits = middle;
    else over = middle;
  }
  return fits;
}

/** Refuse a bounty that could not work: see `createCampaign`. */
async function checkBounty(
  ctx: BuildContext,
  terms: QuoteTerms,
  bounty: BountyOptions,
  minReward: bigint,
): Promise<void> {
  check(bounty.amount >= 0n, "The bounty cannot be negative");
  check(Number.isSafeInteger(bounty.batch) && bounty.batch >= 1, "The bounty batch must be a whole number of leaves, at least 1");
  check(bounty.budget >= 0n, "The bounty budget cannot be negative");
  if (bounty.amount === 0n) {
    check(bounty.budget === 0n, "A bounty budget needs a bounty: with a bounty of 0 the money would sit idle");
    return;
  }
  const quote = await quoteClaim(ctx, terms, bounty.batch, minReward);
  if (quote === undefined) {
    const most = await largestBatch(ctx, terms, minReward, Math.min(bounty.batch, 64));
    throw new Error(
      `A bounty batch of ${bounty.batch} leaves does not fit in one transaction: ` +
        `at most ${most} leaves of a full shard do. Nobody could ever claim a full batch`,
    );
  }
  check(
    bounty.allowLow === true || bounty.amount >= quote.required,
    `A bounty of ${formatAda(bounty.amount)} ada leaves an operator less than ${formatAda(TARGET_NET)} ada per batch of ` +
      `${bounty.batch}: it takes ${formatAda(quote.required)} ada, to cover a fee of ${formatAda(quote.fee)} and ` +
      `${formatAda(quote.vestingAda)} of minimum ada in the vesting outputs`,
  );
}

// ---------------------------------------------------------------------------
// Veto, reclaim
// ---------------------------------------------------------------------------

/**
 * Most shards one veto or reclaim transaction takes, with the engine script
 * read from a reference output or carried in the transaction: a whole epoch.
 * Measured against the protocol's limits (16,384 bytes, 16.5M memory, 10G
 * steps), sixteen shards take 3.3 KB (13 KB with the script inline), 8.8M
 * memory and 3.5G steps to veto, and less to reclaim. Memory grows a little
 * faster than the shard count, so this leaves room for a script authorizer.
 */
export const REFUND_BATCH = { withReference: 16, inline: 16 };

/**
 * A payment back to the funder: everything `utxo` holds but `token`, at the
 * owner's exact address, tagged with `utxo`'s reference so it answers for that
 * input alone. No reference script, nothing but ada and the reward asset.
 */
function payBack(
  ctx: BuildContext,
  pp: Pick<Protocol, "coinsPerUtxoSize">,
  utxo: Utxo,
  owner: PlutusAddress,
  token: string,
  label: string,
): OutputPart {
  return payTo(pp, {
    address: ownerAddress(ctx, owner),
    value: adjust({ ...utxo.value }, ctx.engine.hash + token, -1n),
    datum: { type: "inline", data: tagToData(utxo) },
    label,
  });
}

/** One shard or several, checked to belong to one campaign, each listed once. */
function oneCampaign(shards: ShardUtxo | ShardUtxo[], action: string): ShardUtxo[] {
  const list = Array.isArray(shards) ? shards : [shards];
  check(list.length > 0, `No shard to ${action}`);
  const campaign = list[0]!.datum.campaign;
  const seen = new Set<string>();
  for (const { utxo, datum } of list) {
    check(datum.campaign === campaign, `Only shards of one campaign can be ${action}ed together`);
    const key = `${utxo.txHash}#${utxo.outputIndex}`;
    check(!seen.has(key), `Shard ${datum.shard} of epoch ${datum.epoch} is listed twice`);
    seen.add(key);
  }
  return list;
}

/**
 * Spend each shard with `action` and its own refund output, and burn one shard
 * token per shard: what a veto or a reclaim of several shards looks like.
 */
function refundParts(
  ctx: BuildContext,
  pp: Pick<Protocol, "coinsPerUtxoSize">,
  shards: ShardUtxo[],
  action: "Veto" | "Reclaim",
): PartEntry[] {
  const token = shardTokenName(shards[0]!.datum.campaign);
  return [
    shards.map((shard, i) => [
      spend.plutus({
        utxo: shard.utxo,
        script: engineScriptInput(ctx),
        redeemer: { data: (tx) => spendActionToData({ type: action, outIx: tx.output(`refund-${i}`) }) },
        label: `shard-${i}`,
      }),
      payBack(ctx, pp, shard.utxo, shard.datum.owner, token, `refund-${i}`),
    ]),
    mint.plutus({
      script: engineScriptInput(ctx),
      policyId: ctx.engine.hash,
      redeemer: { data: mintActionToData({ type: "BurnTokens" }) },
      assets: { [token]: -BigInt(shards.length) },
      label: "burn",
    }),
  ];
}

/**
 * Build the transaction that vetoes pending shards of one campaign before
 * their claims open: each shard's token burns and all it holds returns to the
 * funder, in a refund output of its own (`refund-0`, `refund-1`, ...). The
 * owner or the guardian (read from Settings, so pass `settings`) authorizes.
 */
export async function veto(
  ctx: BuildContext,
  args: {
    /** One shard, or several of one campaign. */
    shards: ShardUtxo | ShardUtxo[];
    /** The chain's time (POSIX ms). */
    now: number;
    /** Who authorizes: the campaign owner (default) or the Settings guardian. */
    by?: "owner" | "guardian";
    /** Needed when the guardian vetoes. */
    settings?: SettingsUtxo;
    authorizer?: ScriptAuthorizer;
    ttlMs?: number;
  },
): Promise<BuiltTx> {
  const shards = oneCampaign(args.shards, "veto");
  const by = args.by ?? "owner";
  const opens = Math.min(...shards.map((s) => s.datum.claimableAt));
  check(args.now < opens, "The challenge window has closed: claims are open");
  // Valid strictly before claims open: the script sees an upper bound <= claimable_at.
  const until = Math.min(
    slotStart(ctx.builder, args.now + (args.ttlMs ?? DEFAULT_TTL_MS)),
    slotStart(ctx.builder, opens),
  );
  check(until > args.now, "Too little of the challenge window is left to veto in");
  if (by === "guardian") check(args.settings !== undefined, "A guardian veto reads Settings");
  const credential = by === "owner" ? shards[0]!.datum.owner.payment : args.settings!.params.guardian;
  const pp = await protocolParams(ctx);

  return ctx.builder.build(
    [
      refundParts(ctx, pp, shards, "Veto"),
      args.settings !== undefined && referenceInput({ utxo: args.settings.utxo, label: "settings" }),
      authorize(credential, args.authorizer),
      validity({ until }),
    ],
    { payer: ctx.payer },
  );
}

/**
 * Build the transaction that returns expired shards' unclaimed funds to the
 * funder, after the claim deadline: one shard or several of one campaign,
 * each with a refund output of its own. Anyone may submit it.
 */
export async function reclaim(
  ctx: BuildContext,
  args: { shards: ShardUtxo | ShardUtxo[]; now: number },
): Promise<BuiltTx> {
  const shards = oneCampaign(args.shards, "reclaim");
  const deadline = Math.max(...shards.map((s) => s.datum.claimDeadline));
  check(args.now >= deadline, `The claim deadline is ${new Date(deadline).toISOString()}; reclaim after it`);
  const pp = await protocolParams(ctx);
  return ctx.builder.build([refundParts(ctx, pp, shards, "Reclaim"), validity({ from: Math.max(args.now, deadline) })], {
    payer: ctx.payer,
  });
}

// ---------------------------------------------------------------------------
// Close
// ---------------------------------------------------------------------------

/**
 * Build the transaction that closes a campaign: burns its NFT and pays the
 * funder everything the campaign UTxO holds (the unallocated budget, the
 * bounty budget and its deposit), at the owner's address, tagged with the
 * campaign's reference, in the output labelled `payout`. Shards already posted
 * are unaffected.
 */
export async function close(
  ctx: BuildContext,
  args: { campaign: CampaignUtxo; authorizer?: ScriptAuthorizer },
): Promise<BuiltTx> {
  const c = args.campaign.datum;
  const pp = await protocolParams(ctx);
  return ctx.builder.build(
    [
      spend.plutus({
        utxo: args.campaign.utxo,
        script: engineScriptInput(ctx),
        redeemer: { data: (tx) => spendActionToData({ type: "Close", outIx: tx.output("payout") }) },
        label: "campaign",
      }),
      mint.plutus({
        script: engineScriptInput(ctx),
        policyId: ctx.engine.hash,
        redeemer: { data: mintActionToData({ type: "BurnTokens" }) },
        assets: { [nftName(c.id)]: -1n },
        label: "burn",
      }),
      payBack(ctx, pp, args.campaign.utxo, c.owner, nftName(c.id), "payout"),
      authorize(c.owner.payment, args.authorizer),
    ],
    { payer: ctx.payer },
  );
}

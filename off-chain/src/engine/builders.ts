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
import {
  addressFromBech32,
  addressToBech32,
  type CampaignDatum,
  type ClaimItem,
  claimVestingDatumToData,
  type Credential,
  type EngineParams,
  engineDatumFromCbor,
  engineDatumToData,
  mintActionToData,
  type OutRef,
  type PlutusAddress,
  type ShardDatum,
  type ShardSpec,
  spendActionToData,
} from "./data.js";
import { verify } from "./merkle.js";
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
 * reclaimed. For a token reward both forms give the same output.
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
  budget: bigint;
  /** Challenge window per epoch, in ms (at least Settings' `min_window`). */
  window: number;
  /** Length of each claim's vesting, in ms. */
  vestDuration: number;
  /** After vest end + grace the funder may recover unclaimed vesting, in ms. */
  recoveryGrace: number;
  /** POSIX ms; after it, unclaimed shard funds can be returned to the funder. */
  claimDeadline: number;
  /** The chain's time (POSIX ms); the transaction is valid until `now + ttlMs`. */
  now: number;
  ttlMs?: number;
  /** The UTxO the campaign id derives from; one of the payer's by default. */
  seed?: UtxoInput;
};

/**
 * Build the transaction that creates a campaign: it spends the seed, mints the
 * campaign NFT, locks `budget` of the reward asset with the campaign datum
 * (plus the output's min-ada as a deposit), and pays the fee on the budget to
 * the Settings fee address.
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
    Number.isSafeInteger(args.window) && args.window >= params.minWindow,
    `The window must be at least ${params.minWindow} ms`,
  );
  check(args.vestDuration > 0, "The vesting duration must be positive");
  check(args.recoveryGrace > 0, "The recovery grace must be positive");
  check(policyId !== ctx.engine.hash, "The reward cannot be an engine token");
  check(policyId !== "" || assetName === "", "Ada has an empty asset name");

  const until = slotStart(ctx.builder, args.now + (args.ttlMs ?? DEFAULT_TTL_MS));
  check(
    args.claimDeadline > until + args.window,
    "The claim deadline must be later than one window after the transaction's validity",
  );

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
    owner: addressFromBech32(args.owner),
    operator: args.operator,
    rewardPolicy: policyId,
    rewardName: assetName,
    budget: args.budget,
    window: args.window,
    vestDuration: args.vestDuration,
    recoveryGrace: args.recoveryGrace,
    claimDeadline: args.claimDeadline,
    nextEpoch: 0,
  };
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
        value: adjust({ [ctx.engine.hash + nftName(id)]: 1n }, unit, args.budget),
        datum: inline({ type: "Campaign", campaign: datum }),
        label: "campaign",
        deposit: true,
      }),
      fee > 0n &&
        payTo(pp, {
          address: addressToBech32(params.feeAddress, ctx.builder.network.networkId),
          value: adjust({}, unit, fee),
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

/** Build the transaction that adds `amount` to a campaign's budget (the owner authorizes). */
export async function topUp(
  ctx: BuildContext,
  args: {
    settings: SettingsUtxo;
    campaign: CampaignUtxo;
    amount: bigint;
    /** How to invoke the owner's script, when the owner is a script credential. */
    authorizer?: ScriptAuthorizer;
  },
): Promise<BuiltTx> {
  const { params } = args.settings;
  const c = args.campaign.datum;
  check(!params.paused, "The protocol is paused: no top-ups");
  check(args.amount > 0n, "The amount must be positive");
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
            }),
        },
        label: "campaign",
      }),
      referenceInput({ utxo: args.settings.utxo, label: "settings" }),
      payTo(pp, {
        address: args.campaign.utxo.address,
        value: adjust({ ...args.campaign.utxo.value }, unit, args.amount),
        datum: inline({ type: "Campaign", campaign: { ...c, budget: c.budget + args.amount } }),
        label: "campaign",
      }),
      fee > 0n &&
        payTo(pp, {
          address: addressToBech32(params.feeAddress, ctx.builder.network.networkId),
          value: adjust({}, unit, fee),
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
 * with one shard token, funded with its total (plus its min-ada as a deposit,
 * which the payer provides). Claims open at
 * `claimableAt` = the transaction's upper validity bound + the window.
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
  const allocated = args.shards.reduce((acc, s) => acc + s.total, 0n);
  check(allocated <= c.budget, `The shards allocate ${allocated}, the budget holds ${c.budget}`);

  const until = slotStart(ctx.builder, args.now + (args.ttlMs ?? DEFAULT_TTL_MS));
  const claimableAt = until + c.window;
  check(claimableAt < c.claimDeadline, "Claims would open after the claim deadline");
  const vestEnd = claimableAt + c.vestDuration;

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
        value: adjust({ ...args.campaign.utxo.value }, unit, -allocated),
        datum: inline({
          type: "Campaign",
          campaign: { ...c, budget: c.budget - allocated, nextEpoch: c.nextEpoch + 1 },
        }),
        label: "campaign",
      }),
      args.shards.map((s, i) =>
        payTo(pp, {
          address: args.campaign.utxo.address,
          value: adjust({ [ctx.engine.hash + token]: 1n }, unit, s.total),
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
              recoveryTime: vestEnd + c.recoveryGrace,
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
 * min-ada. Per shard, the outputs are its continuation and then one vesting
 * output per item, in order.
 */
export async function claim(
  ctx: BuildContext,
  args: {
    claims: ShardClaims[];
    /** The chain's time (POSIX ms); the transaction is valid from then. */
    now: number;
  },
): Promise<BuiltTx> {
  check(args.claims.length > 0, "Nothing to claim");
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
        value: adjust({ ...shard.utxo.value }, unit, -paid),
        datum: inline({ type: "Shard", shard: { ...d, claimed, remaining: d.remaining - paid } }),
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
  return built;
}

// ---------------------------------------------------------------------------
// Veto, reclaim
// ---------------------------------------------------------------------------

/** The shard's value, less its shard token: what a refund returns to the funder. */
function refundValue(ctx: BuildContext, shard: ShardUtxo): Value {
  return adjust({ ...shard.utxo.value }, ctx.engine.hash + shardTokenName(shard.datum.campaign), -1n);
}

/**
 * Build the transaction that vetoes a pending shard before its claims open,
 * burns its token and refunds all of it to the funder. The owner or the
 * guardian (read from Settings, so pass `settings`) authorizes.
 */
export async function veto(
  ctx: BuildContext,
  args: {
    shard: ShardUtxo;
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
  const d = args.shard.datum;
  const by = args.by ?? "owner";
  check(args.now < d.claimableAt, "The challenge window has closed: claims are open");
  // Valid strictly before claims open: the script sees an upper bound <= claimable_at.
  const until = Math.min(
    slotStart(ctx.builder, args.now + (args.ttlMs ?? DEFAULT_TTL_MS)),
    slotStart(ctx.builder, d.claimableAt),
  );
  check(until > args.now, "Too little of the challenge window is left to veto in");
  if (by === "guardian") check(args.settings !== undefined, "A guardian veto reads Settings");
  const credential = by === "owner" ? d.owner.payment : args.settings!.params.guardian;
  const pp = await protocolParams(ctx);

  return ctx.builder.build(
    [
      spend.plutus({
        utxo: args.shard.utxo,
        script: engineScriptInput(ctx),
        redeemer: { data: (tx) => spendActionToData({ type: "Veto", outIx: tx.output("refund") }) },
        label: "shard",
      }),
      mint.plutus({
        script: engineScriptInput(ctx),
        policyId: ctx.engine.hash,
        redeemer: { data: mintActionToData({ type: "BurnTokens" }) },
        assets: { [shardTokenName(d.campaign)]: -1n },
        label: "burn",
      }),
      args.settings !== undefined && referenceInput({ utxo: args.settings.utxo, label: "settings" }),
      payTo(pp, { address: ownerAddress(ctx, d.owner), value: refundValue(ctx, args.shard), label: "refund" }),
      authorize(credential, args.authorizer),
      validity({ until }),
    ],
    { payer: ctx.payer },
  );
}

/**
 * Build the transaction that returns an expired shard's unclaimed funds to the
 * funder, after the claim deadline. Anyone may submit it.
 */
export async function reclaim(
  ctx: BuildContext,
  args: { shard: ShardUtxo; now: number },
): Promise<BuiltTx> {
  const d = args.shard.datum;
  check(
    args.now >= d.claimDeadline,
    `The claim deadline is ${new Date(d.claimDeadline).toISOString()}; reclaim after it`,
  );
  const pp = await protocolParams(ctx);
  return ctx.builder.build(
    [
      spend.plutus({
        utxo: args.shard.utxo,
        script: engineScriptInput(ctx),
        redeemer: { data: (tx) => spendActionToData({ type: "Reclaim", outIx: tx.output("refund") }) },
        label: "shard",
      }),
      mint.plutus({
        script: engineScriptInput(ctx),
        policyId: ctx.engine.hash,
        redeemer: { data: mintActionToData({ type: "BurnTokens" }) },
        assets: { [shardTokenName(d.campaign)]: -1n },
        label: "burn",
      }),
      payTo(pp, { address: ownerAddress(ctx, d.owner), value: refundValue(ctx, args.shard), label: "refund" }),
      validity({ from: Math.max(args.now, d.claimDeadline) }),
    ],
    { payer: ctx.payer },
  );
}

// ---------------------------------------------------------------------------
// Close
// ---------------------------------------------------------------------------

/**
 * Build the transaction that closes a campaign: burns its NFT and sends the
 * unallocated budget (all the campaign UTxO holds) to `to`, the owner's
 * address by default. Shards already posted are unaffected.
 */
export async function close(
  ctx: BuildContext,
  args: { campaign: CampaignUtxo; to?: string; authorizer?: ScriptAuthorizer },
): Promise<BuiltTx> {
  const c = args.campaign.datum;
  const pp = await protocolParams(ctx);
  return ctx.builder.build(
    [
      spend.plutus({
        utxo: args.campaign.utxo,
        script: engineScriptInput(ctx),
        redeemer: { data: spendActionToData({ type: "Close" }) },
        label: "campaign",
      }),
      mint.plutus({
        script: engineScriptInput(ctx),
        policyId: ctx.engine.hash,
        redeemer: { data: mintActionToData({ type: "BurnTokens" }) },
        assets: { [nftName(c.id)]: -1n },
        label: "burn",
      }),
      payTo(pp, {
        address: args.to ?? ownerAddress(ctx, c.owner),
        value: adjust({ ...args.campaign.utxo.value }, ctx.engine.hash + nftName(c.id), -1n),
        label: "withdrawal",
      }),
      authorize(c.owner.payment, args.authorizer),
    ],
    { payer: ctx.payer },
  );
}

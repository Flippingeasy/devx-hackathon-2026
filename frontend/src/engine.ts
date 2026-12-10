// The one place the app calls the engine's transaction builders, which live in
// the off-chain library (off-chain/src/engine/). Pages call only the functions
// below and check `engineActions` to know which ones work.
//
// Each builder returns a built, UNSIGNED Mesh `BuiltTx`, built with the
// connected wallet as payer (`builder.build(parts, { payer: ctx.wallet })`), as
// off-chain/src/contract.ts does. The page then signs and submits it with
// `built.sign()` and `built.submit()` (see ./tx.ts).
//
// Wiring a builder in:
//   1. Import it from the off-chain library. Its `CampaignEngine` takes
//      `{ provider, network, wallet, settings }`, all in `EngineContext`
//      (`settings` is `ctx.deployment.settings`), and `readShard(utxo,
//      engine.engine)` turns a shard UTxO into the `ShardUtxo` it expects.
//   2. Replace the function's `notReady(...)` with the call, mapping the
//      request types below onto the library's; each TODO names its call.
//   3. Set its flag in `engineActions` to true.
// Give the library `ctx.provider` itself (not a copy): Mesh caches chain reads
// per provider object, and a submit through it clears that cache.

import type { BrowserWallet, BuiltTx, UTxO } from "@meshsdk/core";

import type { ChainProvider } from "./chain";
import type { ShardDatum } from "./datum";
import type { Deployment } from "./deployment";
import type { CampaignView, ShardView } from "./engine-state";
import type { ProofStep } from "./merkle";
import type { Credential } from "./plutus";

/** What every builder gets: the chain, the payer and signer, and the deployment. */
export type EngineContext = {
  provider: ChainProvider;
  network: "preprod";
  wallet: BrowserWallet;
  deployment: Deployment;
};

/** Which builders are wired in. Pages disable or hide the actions that are not. */
export const engineActions = {
  createCampaign: false,
  claim: false,
  veto: false,
  reclaim: false,
  close: false,
};

export type EngineAction = keyof typeof engineActions;

export class EngineNotReadyError extends Error {
  constructor(what: string) {
    super(`${what} is not available in this version of the app yet.`);
    this.name = "EngineNotReadyError";
  }
}

function notReady(what: string): never {
  throw new EngineNotReadyError(what);
}

export type CreateCampaignRequest = {
  /** "" for ada. */
  rewardPolicy: string;
  /** Hex; "" for ada. */
  rewardName: string;
  /** In the reward asset's smallest unit (lovelace for ada). The fee is paid on top. */
  budget: bigint;
  /** Challenge window per epoch, ms. */
  window: number;
  /** Length of each claim's linear vesting, ms. */
  vestDuration: number;
  /** After vest_end + this, the funder may recover what a claimant never withdrew, ms. */
  recoveryGrace: number;
  /** POSIX ms; after it, unclaimed epoch funds return to the funder. */
  claimDeadline: number;
  /** Who posts epoch roots. */
  operator: Credential;
  /** The funder's address (bech32): it authorizes top-ups and closing, and receives refunds. */
  owner: string;
};

export type CreateCampaignResult = {
  built: BuiltTx;
  /** blake2b_224(seed tx id ‖ u16be(seed index)), hex. */
  campaignId: string;
};

/**
 * Create a campaign: spend a wallet UTxO as the seed, mint the campaign NFT,
 * lock the budget at the engine address with a `Campaign` datum, and pay the
 * fee. Spec: "Create campaign".
 */
export async function buildCreateCampaign(
  _ctx: EngineContext,
  _request: CreateCampaignRequest,
): Promise<CreateCampaignResult> {
  // TODO(off-chain): engine.createCampaign({ owner, operator, budget, window,
  // vestDuration, recoveryGrace, claimDeadline, reward: { policyId:
  // rewardPolicy, assetName: rewardName } }); it returns { built, campaignId }.
  return notReady("Creating a campaign");
}

export type ClaimItem = {
  index: number;
  beneficiary: Credential;
  amount: bigint;
  proof: ProofStep[];
};

/** The leaves to claim from one shard, in the order their vesting outputs follow it. */
export type ShardClaim = {
  utxo: UTxO;
  datum: ShardDatum;
  items: ClaimItem[];
};

/**
 * Claim leaves from one or more shards in one transaction: each shard's
 * continuation sets the leaves' bits, and each leaf pays its amount into a
 * vesting UTxO for its beneficiary. Valid from claimable_at. Spec: "Claim (batch)".
 */
export async function buildClaim(_ctx: EngineContext, _claims: ShardClaim[]): Promise<BuiltTx> {
  // TODO(off-chain): engine.claim(claims.map((c) => ({ shard: readShard(c.utxo,
  // engine.engine), items: c.items }))); ClaimItem has the library's shape.
  return notReady("Claiming");
}

/**
 * Veto a shard still in its challenge window, refunding its remaining funds to
 * the funder. `by` says whose key the wallet holds: the funder's or the
 * guardian's. Spec: "Veto".
 */
export async function buildVeto(
  _ctx: EngineContext,
  _shard: ShardView,
  _by: "owner" | "guardian",
): Promise<BuiltTx> {
  // TODO(off-chain): engine.veto(readShard(shard.utxo, engine.engine), { by }).
  return notReady("Vetoing an epoch");
}

/**
 * Return a shard's unclaimed funds to the funder after the claim deadline.
 * Anyone may submit it. Spec: "Reclaim".
 */
export async function buildReclaim(_ctx: EngineContext, _shard: ShardView): Promise<BuiltTx> {
  // TODO(off-chain): engine.reclaim(readShard(shard.utxo, engine.engine)).
  return notReady("Reclaiming");
}

/**
 * Close a campaign: burn its NFT and pay the unallocated budget to the funder.
 * Shards already posted are unaffected. Spec: "Close".
 */
export async function buildClose(_ctx: EngineContext, _campaign: CampaignView): Promise<BuiltTx> {
  // TODO(off-chain): engine.close(campaign.id); the budget goes to the wallet.
  return notReady("Closing a campaign");
}

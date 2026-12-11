// The one place the app calls the engine's transaction builders: the off-chain
// library's `CampaignEngine`, imported through its package root. Pages call only
// the functions below, and check `ENGINE_STATUS` and `engineActions` to know
// which ones work.
//
// Each builder returns a built, UNSIGNED Mesh `BuiltTx`, with the connected
// wallet as payer; the page signs and submits it (see ./tx.ts). The library
// gets the app's own provider object: Mesh caches chain reads per provider
// object, and a submit through it clears that cache.

import type { BrowserWallet, BuiltTx } from "@meshsdk/core";
import { CampaignEngine, type ClaimItem, engineScript, hasBundledBlueprint } from "devx-hackathon-2026-off-chain";

import { type ChainProvider, NETWORK_ID } from "./chain";
import { MAX_CLAIMS_INLINE, MAX_CLAIMS_WITH_REFERENCE } from "./claims";
import { DEPLOYMENT, type Deployment, type DeploymentStatus } from "./deployment";
import type { CampaignView, ShardView } from "./engine-state";
import type { Credential } from "./plutus";
import { errorMessage } from "./tx";

/** What every builder gets: the chain, the payer and signer, and the deployment. */
export type EngineContext = {
  provider: ChainProvider;
  network: "preprod";
  wallet: BrowserWallet;
  deployment: Deployment;
};

/** Which builders the app offers. */
export const engineActions = {
  createCampaign: true,
  topUp: true,
  claim: true,
  veto: true,
  reclaim: true,
  close: true,
};

export type EngineStatus = { ready: true } | { ready: false; reason: string };

/**
 * Whether this build can make engine transactions for the deployment: the
 * off-chain library must carry the engine's blueprint, and the script it gives
 * for the configured Settings must be the one at the configured address.
 */
export function engineStatus(status: DeploymentStatus): EngineStatus {
  if (!hasBundledBlueprint()) {
    return {
      ready: false,
      reason:
        "This build cannot make engine transactions: the off-chain library was built without the engine's " +
        "blueprint. Build the on-chain component (just build-on-chain), then start the app again.",
    };
  }
  if (!status.engineReady || !status.settingsReady) {
    return { ready: false, reason: "No engine deployment is configured yet." };
  }
  const { engine, settings } = status.deployment;
  try {
    const script = engineScript({ settingsPolicy: settings.policyId, settingsTokenName: settings.tokenName }, NETWORK_ID);
    if (script.hash !== engine.scriptHash) {
      return {
        ready: false,
        reason:
          "The engine script in this build is not the one deployed: its hash differs from deployment.json's. " +
          "The blueprint changed after the deployment, or deployment.json names other Settings.",
      };
    }
    if (script.address !== engine.address) {
      return { ready: false, reason: `deployment.json should name the engine address ${script.address}.` };
    }
  } catch (error) {
    return { ready: false, reason: errorMessage(error) };
  }
  return { ready: true };
}

export const ENGINE_STATUS: EngineStatus = engineStatus(DEPLOYMENT);

/** Most leaves one claim transaction may hold for this deployment. */
export const MAX_CLAIMS_PER_TX = DEPLOYMENT.deployment.engine.referenceScript
  ? MAX_CLAIMS_WITH_REFERENCE
  : MAX_CLAIMS_INLINE;

const engines = new WeakMap<EngineContext, CampaignEngine>();

/** The library's engine for this provider and wallet; one per context. */
function engineFor(ctx: EngineContext): CampaignEngine {
  if (!ENGINE_STATUS.ready) throw new Error(ENGINE_STATUS.reason);
  let engine = engines.get(ctx);
  if (!engine) {
    const { referenceScript } = ctx.deployment.engine;
    engine = new CampaignEngine({
      provider: ctx.provider,
      network: ctx.network,
      wallet: ctx.wallet,
      settings: ctx.deployment.settings,
      ...(referenceScript && { referenceScript }),
    });
    engines.set(ctx, engine);
  }
  return engine;
}

export type CreateCampaignRequest = {
  /** "" for ada. */
  rewardPolicy: string;
  /** Hex; "" for ada. */
  rewardName: string;
  /**
   * blake2b-256 of the campaign's terms file, exactly as published (see
   * ./terms.ts): 64 hex chars. The campaign commits to it for good.
   */
  terms: string;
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
  ctx: EngineContext,
  request: CreateCampaignRequest,
): Promise<CreateCampaignResult> {
  return engineFor(ctx).createCampaign({
    owner: request.owner,
    operator: request.operator,
    reward: { policyId: request.rewardPolicy, assetName: request.rewardName },
    terms: request.terms,
    budget: request.budget,
    window: request.window,
    vestDuration: request.vestDuration,
    recoveryGrace: request.recoveryGrace,
    claimDeadline: request.claimDeadline,
  });
}

/** Add to a campaign's budget; the funder signs and pays the fee on the amount. Spec: "Top up". */
export async function buildTopUp(ctx: EngineContext, campaign: CampaignView, amount: bigint): Promise<BuiltTx> {
  return engineFor(ctx).topUp(campaign.id, amount);
}

export type { ClaimItem };

/** The leaves to claim from one shard, in the order their vesting outputs follow it. */
export type ShardClaim = { shard: ShardView; items: ClaimItem[] };

/**
 * Claim leaves into vesting: each shard's continuation sets the leaves' bits,
 * and each leaf pays its amount into a vesting UTxO for its beneficiary. Valid
 * from claimable_at. Spec: "Claim (batch)".
 */
export async function buildClaim(ctx: EngineContext, claims: ShardClaim[]): Promise<BuiltTx> {
  return engineFor(ctx).claim(claims.map((c) => ({ shard: c.shard.utxo, items: c.items })));
}

/**
 * Veto a shard still in its challenge window, refunding it to the funder. `by`
 * says whose key the wallet holds: the funder's or the guardian's. Spec: "Veto".
 */
export async function buildVeto(ctx: EngineContext, shard: ShardView, by: "owner" | "guardian"): Promise<BuiltTx> {
  return engineFor(ctx).veto(shard.utxo, { by });
}

/**
 * Return a shard's unclaimed funds to the funder after the claim deadline.
 * Anyone may submit it. Spec: "Reclaim".
 */
export async function buildReclaim(ctx: EngineContext, shard: ShardView): Promise<BuiltTx> {
  return engineFor(ctx).reclaim(shard.utxo);
}

/**
 * Close a campaign: burn its NFT and pay the unallocated budget to the funder.
 * Shards already posted are unaffected. Spec: "Close".
 */
export async function buildClose(ctx: EngineContext, campaign: CampaignView): Promise<BuiltTx> {
  return engineFor(ctx).close(campaign.id);
}

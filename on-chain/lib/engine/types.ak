//// On-chain state and actions of the incentive campaign engine.
//// See `spec/campaign-engine.md`.

use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// The protocol-wide parameters stored in the contracts-library Settings UTxO.
/// `settings_typed` only accepts `Constr(0, [_])` values, so the parameters are
/// wrapped in a single-field record.
pub type ProtocolSettings {
  params: EngineParams,
}

pub type EngineParams {
  /// Blocks new campaigns, top-ups and epochs. Claims, vetoes, reclaims and
  /// closing are never paused.
  paused: Bool,
  /// Fee on every deposit into a campaign, in basis points.
  fee_bps: Int,
  /// Where fees are paid.
  fee_address: Address,
  /// May veto any pending epoch, alongside the campaign's own funder.
  guardian: Credential,
  /// Shortest challenge window a campaign may use, in milliseconds.
  min_window: Int,
}

/// A funded campaign: the unallocated budget plus the campaign NFT.
pub type CampaignDatum {
  /// 28 bytes: blake2b_224(seed.transaction_id ‖ u16be(seed.output_index)).
  id: ByteArray,
  /// The funder. Its payment credential authorizes top-ups, closing and
  /// vetoes; refunds and reclaims are paid to this exact address.
  owner: Address,
  /// Posts epoch roots.
  operator: Credential,
  reward_policy: PolicyId,
  reward_name: AssetName,
  /// blake2b_256 of the campaign's published terms: which positions qualify
  /// and how an epoch's budget is split among them. It never changes, so
  /// anyone can recompute an epoch's rewards and know which rule to hold the
  /// operator to.
  terms: ByteArray,
  /// Unallocated budget held by this UTxO.
  budget: Int,
  /// Challenge window for every epoch, in milliseconds.
  window: Int,
  /// Length of each claim's linear vesting, in milliseconds.
  vest_duration: Int,
  /// After vest_end + recovery_grace the funder may recover what a claimant
  /// never withdrew from vesting.
  recovery_grace: Int,
  /// After this time unclaimed shard funds can be returned to the funder.
  claim_deadline: Int,
  /// The next epoch number to post.
  next_epoch: Int,
  /// Lovelace one qualifying claim may take; 0 turns bounties off. Fixed at
  /// creation.
  bounty: Int,
  /// Leaves of one shard a claim must pay to qualify, unless it finishes the
  /// shard. At least 1; fixed at creation.
  bounty_batch: Int,
  /// Lovelace held for bounties and not yet given to a shard. It is never
  /// charged the fee and never becomes `budget`.
  bounty_budget: Int,
  /// The smallest leaf that counts towards a bounty, in units of the reward
  /// asset. At least 1; fixed at creation. Smaller leaves are still paid.
  min_leaf: Int,
}

/// One shard of one epoch: a Merkle sum root, the funds it commits, and a
/// bitmap of the leaves already paid.
pub type ShardDatum {
  campaign: ByteArray,
  epoch: Int,
  shard: Int,
  /// 32-byte Merkle sum root over this shard's leaves.
  root: ByteArray,
  /// The sum the root commits to; the shard is funded with exactly this much.
  total: Int,
  /// `total` minus the amounts already claimed.
  remaining: Int,
  /// Number of leaf indices (1..2048).
  leaves: Int,
  /// ceil(leaves / 8) bytes; bit i is byte i / 8, mask 0x80 >> (i % 8).
  claimed: ByteArray,
  /// The challenge window ends and claims open at this time.
  claimable_at: Int,
  claim_deadline: Int,
  owner: Address,
  reward_policy: PolicyId,
  reward_name: AssetName,
  vest_start: Int,
  vest_end: Int,
  recovery_time: Int,
  /// Copied from the campaign.
  bounty: Int,
  /// Copied from the campaign.
  bounty_batch: Int,
  /// Lovelace this shard still holds for bounties.
  bounty_left: Int,
  /// Copied from the campaign.
  min_leaf: Int,
}

pub type EngineDatum {
  Campaign(CampaignDatum)
  Shard(ShardDatum)
}

/// The inline datum of a fee output: the engine that demands the fee and the
/// input the deposit answers for (the seed at creation, the campaign UTxO at a
/// top-up). The policy is needed because two deployments can name the same
/// input in one transaction. As data it is
/// `Constr(0, [B(engine), Constr(0, [B(transaction_id), I(output_index)])])`.
pub type FeeTag {
  engine: PolicyId,
  payer: OutputReference,
}

/// What the operator posts for one shard.
pub type ShardSpec {
  root: ByteArray,
  total: Int,
  leaves: Int,
}

/// One step of a Merkle sum proof: the sibling's hash and sum, and whether
/// the sibling sits on the left.
pub type ProofStep {
  hash: ByteArray,
  sum: Int,
  left: Bool,
}

/// One leaf being claimed.
pub type ClaimItem {
  index: Int,
  beneficiary: Credential,
  amount: Int,
  proof: List<ProofStep>,
}

pub type SpendAction {
  /// Campaign: allocate budget to a new epoch of shards (operator).
  PostEpoch { cont_ix: Int, shards: List<ShardSpec> }
  /// Campaign: add `amount` to the reward budget, `bounty_amount` lovelace to
  /// the bounty budget, or both (funder). Pays the fee on `amount` only.
  TopUp { cont_ix: Int, amount: Int, fee_ix: Int, bounty_amount: Int }
  /// Campaign: burn the NFT and return the unallocated budget to the funder's
  /// address (funder).
  Close { out_ix: Int }
  /// Shard: pay leaves into library vesting (anyone).
  Claim { cont_ix: Int, claims: List<ClaimItem> }
  /// Shard: refund a pending shard before claims open (funder or guardian).
  /// Several shards of one campaign can be vetoed in one transaction.
  Veto { out_ix: Int }
  /// Shard: return unclaimed funds to the funder after the deadline (anyone).
  /// Several shards of one campaign can be reclaimed in one transaction.
  Reclaim { out_ix: Int }
}

pub type MintAction {
  /// Mint the campaign NFT, one-shot on `seed`.
  CreateCampaign { seed: OutputReference, out_ix: Int, fee_ix: Int }
  /// Mint one shard token per shard, alongside `PostEpoch`.
  MintShards
  /// Burn tokens, alongside `Close`, `Veto` or `Reclaim`.
  BurnTokens
}

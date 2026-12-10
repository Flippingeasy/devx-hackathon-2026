//// The incentive campaign engine: one script whose spend handler guards
//// campaign and shard UTxOs and whose mint handler issues the campaign NFT and
//// the shard tokens. See `spec/campaign-engine.md`.
////
//// Composes two ContractsLibrary contracts:
//// - Settings (`settings_typed`), read as a reference input, holds the
////   protocol parameters (fee, guardian, minimum window, pause);
//// - linear vesting receives every claim: the engine pins every field of the
////   vesting output, because the vesting contract does not validate a lock.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, blake2b_224}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, find_input,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/settings/utils.{get_settings_datum}
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting_types
use engine/bits
use engine/merkle
use engine/types.{
  Campaign, CampaignDatum, Claim, ClaimItem, Close, CreateCampaign, BurnTokens,
  EngineDatum, EngineParams, MintAction, MintShards, PostEpoch, ProtocolSettings,
  Reclaim, Shard, ShardDatum, ShardSpec, SpendAction, TopUp, Veto,
}

/// Most shards one epoch may create.
pub const max_shards = 16

/// Most leaves one shard may hold (a 256-byte bitmap).
pub const max_leaves = 2048

validator engine(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vesting_hash: ScriptHash,
) {
  spend(
    datum: Option<EngineDatum>,
    redeemer: SpendAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    let own_address = own_input.output.address
    expect Script(own_hash) = own_address.payment_credential
    when redeemer is {
      PostEpoch { cont_ix, shards } -> {
        expect Campaign(c) = datum
        let params = read_params(tx, settings_policy, settings_token_name)
        let claimable_at = upper(tx) + c.window
        let allocated = list.foldl(shards, 0, fn(s, acc) { acc + s.total })
        let shard_count = list.length(shards)
        let nft = nft_name(c.id)
        let token = shard_token_name(c.id)
        let budget = c.budget - allocated
        expect Some(cont) = list.at(tx.outputs, cont_ix)
        let continuation: Data =
          Campaign(CampaignDatum { ..c, budget, next_epoch: c.next_epoch + 1 })
        and {
          is_authorized(c.operator, tx.extra_signatories, tx.withdrawals),
          !params.paused,
          engine_inputs(tx, own_hash) == 1,
          claimable_at < c.claim_deadline,
          shard_count >= 1,
          shard_count <= max_shards,
          budget >= 0,
          cont.address == own_address,
          cont.datum == InlineDatum(continuation),
          cont.reference_script == None,
          assets.quantity_of(cont.value, c.reward_policy, c.reward_name) >= budget,
          assets.quantity_of(cont.value, own_hash, nft) == 1,
          holds_only(cont.value, c.reward_policy, c.reward_name, own_hash, nft),
          shards_ok(
            shards,
            list.drop(tx.outputs, cont_ix + 1),
            0,
            PostContext {
              campaign: c,
              address: own_address,
              own_hash,
              token,
              claimable_at,
            },
          ),
          own_mint(tx, own_hash) == [Pair(token, shard_count)],
        }
      }

      TopUp { cont_ix, amount, fee_ix } -> {
        expect Campaign(c) = datum
        let params = read_params(tx, settings_policy, settings_token_name)
        let nft = nft_name(c.id)
        let budget = c.budget + amount
        expect Some(cont) = list.at(tx.outputs, cont_ix)
        let continuation: Data = Campaign(CampaignDatum { ..c, budget })
        and {
          is_authorized(
            c.owner.payment_credential,
            tx.extra_signatories,
            tx.withdrawals,
          ),
          amount > 0,
          !params.paused,
          engine_inputs(tx, own_hash) == 1,
          own_mint(tx, own_hash) == [],
          cont.address == own_address,
          cont.datum == InlineDatum(continuation),
          cont.reference_script == None,
          assets.quantity_of(cont.value, c.reward_policy, c.reward_name) >= budget,
          assets.quantity_of(cont.value, own_hash, nft) == 1,
          holds_only(cont.value, c.reward_policy, c.reward_name, own_hash, nft),
          fee_paid(
            params,
            c.reward_policy,
            c.reward_name,
            amount,
            fee_ix,
            tx.outputs,
          ),
        }
      }

      Close -> {
        expect Campaign(c) = datum
        and {
          is_authorized(
            c.owner.payment_credential,
            tx.extra_signatories,
            tx.withdrawals,
          ),
          engine_inputs(tx, own_hash) == 1,
          own_mint(tx, own_hash) == [Pair(nft_name(c.id), -1)],
        }
      }

      Claim { cont_ix, claims } -> {
        expect Shard(d) = datum
        let token = shard_token_name(d.campaign)
        let (claimed, paid) =
          claims_ok(
            d,
            claims,
            list.drop(tx.outputs, cont_ix + 1),
            d.claimed,
            0,
            vesting_address(vesting_hash),
          )
        let remaining = d.remaining - paid
        expect Some(cont) = list.at(tx.outputs, cont_ix)
        let continuation: Data = Shard(ShardDatum { ..d, claimed, remaining })
        and {
          lower(tx) >= d.claimable_at,
          claims != [],
          remaining >= 0,
          cont.address == own_address,
          cont.datum == InlineDatum(continuation),
          cont.reference_script == None,
          assets.quantity_of(cont.value, d.reward_policy, d.reward_name) >= remaining,
          assets.quantity_of(cont.value, own_hash, token) == 1,
          holds_only(cont.value, d.reward_policy, d.reward_name, own_hash, token),
        }
      }

      Veto { out_ix } -> {
        expect Shard(d) = datum
        expect Some(refund) = list.at(tx.outputs, out_ix)
        and {
          upper(tx) <= d.claimable_at,
          or {
            is_authorized(
              d.owner.payment_credential,
              tx.extra_signatories,
              tx.withdrawals,
            ),
            is_authorized(
              read_params(tx, settings_policy, settings_token_name).guardian,
              tx.extra_signatories,
              tx.withdrawals,
            ),
          },
          engine_inputs(tx, own_hash) == 1,
          own_mint(tx, own_hash) == [Pair(shard_token_name(d.campaign), -1)],
          refund.address == d.owner,
          assets.quantity_of(refund.value, d.reward_policy, d.reward_name) >= d.remaining,
        }
      }

      Reclaim { out_ix } -> {
        expect Shard(d) = datum
        expect Some(refund) = list.at(tx.outputs, out_ix)
        and {
          lower(tx) >= d.claim_deadline,
          engine_inputs(tx, own_hash) == 1,
          own_mint(tx, own_hash) == [Pair(shard_token_name(d.campaign), -1)],
          refund.address == d.owner,
          assets.quantity_of(refund.value, d.reward_policy, d.reward_name) >= d.remaining,
        }
      }
    }
  }

  mint(redeemer: MintAction, policy_id: PolicyId, tx: Transaction) {
    when redeemer is {
      CreateCampaign { seed, out_ix, fee_ix } -> {
        let id = campaign_id(seed)
        let nft = nft_name(id)
        let params = read_params(tx, settings_policy, settings_token_name)
        expect Some(out) = list.at(tx.outputs, out_ix)
        expect InlineDatum(raw) = out.datum
        expect parsed: EngineDatum = raw
        expect Campaign(c) = parsed
        and {
          list.any(tx.inputs, fn(input) { input.output_reference == seed }),
          engine_inputs(tx, policy_id) == 0,
          own_mint(tx, policy_id) == [Pair(nft, 1)],
          !params.paused,
          out.address.payment_credential == Script(policy_id),
          out.reference_script == None,
          c.id == id,
          c.budget > 0,
          c.window >= params.min_window,
          c.vest_duration > 0,
          c.recovery_grace > 0,
          c.next_epoch == 0,
          c.claim_deadline > upper(tx) + c.window,
          c.reward_policy != policy_id,
          assets.quantity_of(out.value, c.reward_policy, c.reward_name) >= c.budget,
          assets.quantity_of(out.value, policy_id, nft) == 1,
          holds_only(out.value, c.reward_policy, c.reward_name, policy_id, nft),
          fee_paid(
            params,
            c.reward_policy,
            c.reward_name,
            c.budget,
            fee_ix,
            tx.outputs,
          ),
        }
      }

      // Only alongside a campaign spent with `PostEpoch`, which checks the
      // exact quantity: `TopUp` forbids any mint and `Close` allows only the
      // NFT burn, so no other campaign action can accompany this.
      MintShards -> {
        expect [Pair(name, quantity)] = own_mint(tx, policy_id)
        expect bytearray.length(name) == 29
        expect bytearray.at(name, 0) == 1
        let nft = nft_name(bytearray.drop(name, 1))
        quantity > 0 && list.any(
          tx.inputs,
          fn(input) {
            input.output.address.payment_credential == Script(policy_id) && assets.quantity_of(
              input.output.value,
              policy_id,
              nft,
            ) == 1
          },
        )
      }

      // Engine tokens only ever sit in engine UTxOs, whose spend rules decide
      // when they are burned; burning alone needs no further check.
      BurnTokens ->
        list.all(
          own_mint(tx, policy_id),
          fn(pair) {
            let Pair(_, quantity) = pair
            quantity < 0
          },
        )
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------------------

/// 28 bytes: blake2b_224(seed.transaction_id ‖ u16be(seed.output_index)).
pub fn campaign_id(seed: OutputReference) -> ByteArray {
  blake2b_224(
    bytearray.concat(
      seed.transaction_id,
      bytearray.from_int_big_endian(seed.output_index, 2),
    ),
  )
}

pub fn nft_name(id: ByteArray) -> AssetName {
  bytearray.push(id, 0)
}

pub fn shard_token_name(id: ByteArray) -> AssetName {
  bytearray.push(id, 1)
}

pub fn vesting_address(vesting_hash: ScriptHash) -> Address {
  Address { payment_credential: Script(vesting_hash), stake_credential: None }
}

fn read_params(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> EngineParams {
  let settings = get_settings_datum(tx, settings_policy, settings_token_name)
  expect current: ProtocolSettings = settings.current
  current.params
}

fn lower(tx: Transaction) -> Int {
  expect Finite(time) = tx.validity_range.lower_bound.bound_type
  time
}

fn upper(tx: Transaction) -> Int {
  expect Finite(time) = tx.validity_range.upper_bound.bound_type
  time
}

fn engine_inputs(tx: Transaction, own_hash: ScriptHash) -> Int {
  list.count(
    tx.inputs,
    fn(input) { input.output.address.payment_credential == Script(own_hash) },
  )
}

fn own_mint(tx: Transaction, policy: PolicyId) -> Pairs<AssetName, Int> {
  assets.tokens(tx.mint, policy) |> dict.to_pairs
}

/// The value holds only ada, the reward asset and the given engine token.
fn holds_only(
  value: Assets,
  reward_policy: PolicyId,
  reward_name: AssetName,
  own_policy: PolicyId,
  token: AssetName,
) -> Bool {
  list.all(
    assets.flatten(value),
    fn(entry) {
      let (policy, name, _) = entry
      or {
        policy == assets.ada_policy_id,
        and {
          policy == reward_policy,
          name == reward_name,
        },
        and {
          policy == own_policy,
          name == token,
        },
      }
    },
  )
}

/// The engine fee on `amount` reaches the fee address, in the reward asset.
fn fee_paid(
  params: EngineParams,
  reward_policy: PolicyId,
  reward_name: AssetName,
  amount: Int,
  fee_ix: Int,
  outputs: List<Output>,
) -> Bool {
  let fee = amount * params.fee_bps / 10000
  if fee <= 0 {
    True
  } else {
    expect Some(out) = list.at(outputs, fee_ix)
    out.address == params.fee_address && assets.quantity_of(
      out.value,
      reward_policy,
      reward_name,
    ) >= fee
  }
}

type PostContext {
  campaign: CampaignDatum,
  address: Address,
  own_hash: ScriptHash,
  token: AssetName,
  claimable_at: Int,
}

/// Shard `i` of the epoch sits in output `i` of `outs`, funded and stamped
/// exactly as its spec and the campaign dictate.
fn shards_ok(
  specs: List<ShardSpec>,
  outs: List<Output>,
  i: Int,
  ctx: PostContext,
) -> Bool {
  when specs is {
    [] -> True
    [spec, ..rest] -> {
      expect [out, ..outs_rest] = outs
      let c = ctx.campaign
      let vest_end = ctx.claimable_at + c.vest_duration
      let expected: Data =
        Shard(
          ShardDatum {
            campaign: c.id,
            epoch: c.next_epoch,
            shard: i,
            root: spec.root,
            total: spec.total,
            remaining: spec.total,
            leaves: spec.leaves,
            claimed: bits.empty(spec.leaves),
            claimable_at: ctx.claimable_at,
            claim_deadline: c.claim_deadline,
            owner: c.owner,
            reward_policy: c.reward_policy,
            reward_name: c.reward_name,
            vest_start: ctx.claimable_at,
            vest_end,
            recovery_time: vest_end + c.recovery_grace,
          },
        )
      and {
        bytearray.length(spec.root) == 32,
        spec.total > 0,
        spec.leaves >= 1,
        spec.leaves <= max_leaves,
        out.address == ctx.address,
        out.datum == InlineDatum(expected),
        out.reference_script == None,
        assets.quantity_of(out.value, c.reward_policy, c.reward_name) >= spec.total,
        assets.quantity_of(out.value, ctx.own_hash, ctx.token) == 1,
        holds_only(out.value, c.reward_policy, c.reward_name, ctx.own_hash, ctx.token),
        shards_ok(rest, outs_rest, i + 1, ctx),
      }
    }
  }
}

/// Check each claim against the root and its vesting output, in order,
/// setting bits as it goes. Returns the new bitmap and the amount paid.
fn claims_ok(
  d: ShardDatum,
  items: List<ClaimItem>,
  outs: List<Output>,
  claimed: ByteArray,
  paid: Int,
  vesting: Address,
) -> (ByteArray, Int) {
  when items is {
    [] -> (claimed, paid)
    [item, ..rest] -> {
      expect [out, ..outs_rest] = outs
      let lock: Data =
        VestingDatum {
          beneficiary: item.beneficiary,
          locker: d.owner.payment_credential,
          vesting: [
            VestedAsset {
              policy: d.reward_policy,
              name: d.reward_name,
              total: item.amount,
            },
          ],
          start_time: d.vest_start,
          end_time: d.vest_end,
          recovery_time: d.recovery_time,
        }
      expect and {
          item.index >= 0,
          item.index < d.leaves,
          !bits.is_set(claimed, item.index),
          item.amount > 0,
          merkle.verify(
            d.root,
            d.total,
            item.index,
            item.beneficiary,
            item.amount,
            item.proof,
          ),
          out.address == vesting,
          out.datum == InlineDatum(lock),
          assets.quantity_of(out.value, d.reward_policy, d.reward_name) >= item.amount,
        }
      claims_ok(
        d,
        rest,
        outs_rest,
        bits.set(claimed, item.index),
        paid + item.amount,
        vesting,
      )
    }
  }
}

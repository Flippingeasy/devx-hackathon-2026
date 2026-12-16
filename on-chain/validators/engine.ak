//// The incentive campaign engine: one script whose spend handler guards
//// campaign and shard UTxOs and whose mint handler issues the campaign NFT and
//// the shard tokens. See `spec/campaign-engine.md`.
////
//// Composes two ContractsLibrary contracts:
//// - Settings (`settings_typed`), read as a reference input, holds the
////   protocol parameters (fee, guardian, minimum window, pause);
//// - linear vesting receives every claim: the engine pins every field of the
////   vesting output, because the vesting contract does not validate a lock.

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, blake2b_224}
use aiken/fuzz
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  Datum, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  find_input, placeholder,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/settings/utils.{get_settings_datum}
use contracts_library/vesting/linear
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting_types
use engine/bits
use engine/merkle
use engine/types.{
  BurnTokens, Campaign, CampaignDatum, Claim, ClaimItem, Close, CreateCampaign,
  EngineDatum, EngineParams, FeeTag, MintAction, MintShards, PostEpoch,
  ProtocolSettings, Reclaim, Shard, ShardDatum, ShardSpec, SpendAction, TopUp,
  Veto,
}

/// Most shards one epoch may create.
pub const max_shards = 16

/// Most leaves one shard may hold (a 256-byte bitmap).
pub const max_leaves = 2048

/// The highest fee the engine ever charges, whatever Settings says: 10%.
pub const max_fee_bps = 1000

// The longest times a campaign may set, in milliseconds. Nobody needs more, and
// a mistyped unit (or a hostile funder) would otherwise lock rewards, refunds or
// vesting for good.

/// 90 days: a challenge window is for checking one epoch's roots.
pub const max_window = 7_776_000_000

/// 10 years of 365 days: longer than token vesting schedules run.
pub const max_vest_duration = 315_360_000_000

/// 10 years of 365 days, on top of vesting and the claim deadline.
pub const max_recovery_grace = 315_360_000_000

/// 10 years of 365 days from creation to the claim deadline.
pub const max_campaign_length = 315_360_000_000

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
    let held = own_input.output.value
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
        let bounties = list.foldl(
          shards,
          0,
          fn(s, acc) { acc + shard_bounty(c.bounty, c.bounty_batch, s.leaves) },
        )
        let bounty_budget = c.bounty_budget - bounties
        expect Some(cont) = list.at(tx.outputs, cont_ix)
        let continuation: Data = Campaign(
          CampaignDatum {
            ..c,
            budget,
            next_epoch: c.next_epoch + 1,
            bounty_budget,
          },
        )
        and {
          assets.quantity_of(held, own_hash, nft) == 1,
          is_authorized(c.operator, tx.extra_signatories, tx.withdrawals),
          !params.paused,
          engine_inputs(tx, own_hash) == 1,
          // Claims stay open for at least one window before the reclaim.
          claimable_at + c.window <= c.claim_deadline,
          shard_count >= 1,
          shard_count <= max_shards,
          budget >= 0,
          bounty_budget >= 0,
          cont.address == own_address,
          cont.datum == InlineDatum(continuation),
          cont.reference_script == None,
          funded(
            cont.value,
            c.reward_policy,
            c.reward_name,
            budget,
            bounty_budget,
          ),
          keeps_value(
            own_input.output.value,
            cont.value,
            c.reward_policy,
            c.reward_name,
            allocated,
            bounties,
          ),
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

      TopUp { cont_ix, amount, fee_ix, bounty_amount } -> {
        expect Campaign(c) = datum
        let params = read_params(tx, settings_policy, settings_token_name)
        let nft = nft_name(c.id)
        let budget = c.budget + amount
        let bounty_budget = c.bounty_budget + bounty_amount
        expect Some(cont) = list.at(tx.outputs, cont_ix)
        let continuation: Data = Campaign(
          CampaignDatum { ..c, budget, bounty_budget },
        )
        and {
          assets.quantity_of(held, own_hash, nft) == 1,
          is_authorized(
            c.owner.payment_credential,
            tx.extra_signatories,
            tx.withdrawals,
          ),
          // Neither may be negative: one budget can never be turned into the
          // other, so bounty money never becomes reward budget without a fee.
          amount >= 0,
          bounty_amount >= 0,
          amount + bounty_amount > 0,
          !params.paused,
          engine_inputs(tx, own_hash) == 1,
          own_mint(tx, own_hash) == [],
          cont.address == own_address,
          cont.datum == InlineDatum(continuation),
          cont.reference_script == None,
          funded(
            cont.value,
            c.reward_policy,
            c.reward_name,
            budget,
            bounty_budget,
          ),
          keeps_value(
            own_input.output.value,
            cont.value,
            c.reward_policy,
            c.reward_name,
            -amount,
            -bounty_amount,
          ),
          assets.quantity_of(cont.value, own_hash, nft) == 1,
          holds_only(cont.value, c.reward_policy, c.reward_name, own_hash, nft),
          fee_paid(
            params,
            c.reward_policy,
            c.reward_name,
            amount,
            fee_ix,
            FeeTag { engine: own_hash, payer: own_ref },
            tx.outputs,
          ),
        }
      }

      Close { out_ix } -> {
        expect Campaign(c) = datum
        let nft = nft_name(c.id)
        expect Some(out) = list.at(tx.outputs, out_ix)
        and {
          assets.quantity_of(held, own_hash, nft) == 1,
          is_authorized(
            c.owner.payment_credential,
            tx.extra_signatories,
            tx.withdrawals,
          ),
          engine_inputs(tx, own_hash) == 1,
          own_mint(tx, own_hash) == [Pair(nft, -1)],
          paid_back(out, own_ref, held, c.owner, c.reward_policy, c.reward_name),
        }
      }

      Claim { cont_ix, claims } -> {
        expect Shard(d) = datum
        let token = shard_token_name(d.campaign)
        let (claimed, paid) = claims_ok(
          d,
          claims,
          list.drop(tx.outputs, cont_ix + 1),
          d.claimed,
          0,
          vesting_address(vesting_hash),
        )
        let remaining = d.remaining - paid
        let taken = bounty_taken(d, claims, remaining)
        let bounty_left = d.bounty_left - taken
        expect Some(cont) = list.at(tx.outputs, cont_ix)
        let continuation: Data = Shard(
          ShardDatum { ..d, claimed, remaining, bounty_left },
        )
        and {
          assets.quantity_of(held, own_hash, token) == 1,
          own_mint(tx, own_hash) == [],
          only_keys_and_engine(tx.inputs, own_hash),
          lower(tx) >= d.claimable_at,
          claims != [],
          remaining >= 0,
          cont.address == own_address,
          cont.datum == InlineDatum(continuation),
          cont.reference_script == None,
          funded(
            cont.value,
            d.reward_policy,
            d.reward_name,
            remaining,
            bounty_left,
          ),
          keeps_value(
            own_input.output.value,
            cont.value,
            d.reward_policy,
            d.reward_name,
            paid,
            taken,
          ),
          assets.quantity_of(cont.value, own_hash, token) == 1,
          holds_only(
            cont.value,
            d.reward_policy,
            d.reward_name,
            own_hash,
            token,
          ),
        }
      }

      Veto { out_ix } -> {
        expect Shard(d) = datum
        let token = shard_token_name(d.campaign)
        expect Some(refund) = list.at(tx.outputs, out_ix)
        and {
          assets.quantity_of(held, own_hash, token) == 1,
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
          // Every engine input of the transaction burns its shard token. Each
          // must then be a shard of this campaign being vetoed or reclaimed:
          // any other action pins a different mint.
          own_mint(tx, own_hash) == [Pair(token, -engine_inputs(tx, own_hash))],
          paid_back(
            refund,
            own_ref,
            held,
            d.owner,
            d.reward_policy,
            d.reward_name,
          ),
        }
      }

      Reclaim { out_ix } -> {
        expect Shard(d) = datum
        let token = shard_token_name(d.campaign)
        expect Some(refund) = list.at(tx.outputs, out_ix)
        and {
          assets.quantity_of(held, own_hash, token) == 1,
          lower(tx) >= d.claim_deadline,
          own_mint(tx, own_hash) == [Pair(token, -engine_inputs(tx, own_hash))],
          paid_back(
            refund,
            own_ref,
            held,
            d.owner,
            d.reward_policy,
            d.reward_name,
          ),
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
          address_ok(out.address),
          out.reference_script == None,
          c.id == id,
          bytearray.length(c.terms) == 32,
          address_ok(c.owner),
          credential_ok(c.operator),
          c.budget > 0,
          c.window > 0,
          c.window >= params.min_window,
          c.window <= max_window,
          c.vest_duration > 0,
          c.vest_duration <= max_vest_duration,
          c.recovery_grace > 0,
          c.recovery_grace <= max_recovery_grace,
          c.next_epoch == 0,
          // Room for one epoch: its challenge window, then its claim period.
          c.claim_deadline > upper(tx) + 2 * c.window,
          // The ledger refuses a script transaction whose upper bound lies
          // past its short forecast horizon, so this bound is close to now.
          c.claim_deadline <= upper(tx) + max_campaign_length,
          c.reward_policy != policy_id,
          c.bounty >= 0,
          c.bounty_batch >= 1,
          c.bounty_budget >= 0,
          c.min_leaf >= 1,
          funded(
            out.value,
            c.reward_policy,
            c.reward_name,
            c.budget,
            c.bounty_budget,
          ),
          assets.quantity_of(out.value, policy_id, nft) == 1,
          holds_only(out.value, c.reward_policy, c.reward_name, policy_id, nft),
          fee_paid(
            params,
            c.reward_policy,
            c.reward_name,
            c.budget,
            fee_ix,
            FeeTag { engine: policy_id, payer: seed },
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

/// The value holds only ada and the reward asset.
fn only_reward(
  value: Assets,
  reward_policy: PolicyId,
  reward_name: AssetName,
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
      }
    },
  )
}

/// The value covers `amount` of the reward asset and `bounty` lovelace. When
/// the reward is ada both come out of the same lovelace, so it must cover
/// their sum: a bounty is never paid out of a reward, nor a reward out of a
/// bounty.
fn funded(
  value: Assets,
  reward_policy: PolicyId,
  reward_name: AssetName,
  amount: Int,
  bounty: Int,
) -> Bool {
  if reward_policy == assets.ada_policy_id {
    assets.quantity_of(value, reward_policy, reward_name) >= amount + bounty
  } else {
    assets.quantity_of(value, reward_policy, reward_name) >= amount && assets.lovelace_of(
      value,
    ) >= bounty
  }
}

/// `after` holds everything `before` held except at most `paid` of the reward
/// asset and `bounty` lovelace. Whatever an action does not pay out stays
/// locked, including ada and reward funds beyond the tracked amounts, so no
/// surplus can be skimmed. A negative `paid` or `bounty` demands that much
/// more (a top-up).
fn keeps_value(
  before: Assets,
  after: Assets,
  reward_policy: PolicyId,
  reward_name: AssetName,
  paid: Int,
  bounty: Int,
) -> Bool {
  let reward_before = assets.quantity_of(before, reward_policy, reward_name)
  let reward_after = assets.quantity_of(after, reward_policy, reward_name)
  if reward_policy == assets.ada_policy_id {
    reward_after >= reward_before - paid - bounty
  } else {
    reward_after >= reward_before - paid && assets.lovelace_of(after) >= assets.lovelace_of(
      before,
    ) - bounty
  }
}

/// The lovelace a shard of `leaves` leaves gets for bounties: one bounty per
/// full or partial batch, the most its claims can ever earn.
pub fn shard_bounty(bounty: Int, batch: Int, leaves: Int) -> Int {
  bounty * ( ( leaves + batch - 1 ) / batch )
}

/// The bounty a claim on this shard earns, judged on its own claim items
/// alone. Only leaves of at least `min_leaf` count: dust earns nothing. A claim
/// earns the bounty if it pays a full batch of leaves that count, or if it
/// finishes the shard and pays at least one. `claims_ok` refuses a leaf listed
/// twice, so every item counted is a distinct leaf being paid. A claim that
/// earns nothing is still valid. So is one whose bounty the shard cannot cover:
/// a shortfall never blocks a reward.
fn bounty_taken(d: ShardDatum, claims: List<ClaimItem>, remaining: Int) -> Int {
  let counted = list.count(claims, fn(item) { item.amount >= d.min_leaf })
  let needed = if remaining == 0 {
    1
  } else {
    d.bounty_batch
  }
  if counted >= needed && d.bounty_left >= d.bounty {
    d.bounty
  } else {
    0
  }
}

/// The fee on a deposit of `amount` at `fee_bps`, capped at `max_fee_bps`.
/// Rounded up: any deposit that owes a fraction of a unit pays one unit, so
/// splitting a deposit into small pieces never avoids the fee.
pub fn fee_due(fee_bps: Int, amount: Int) -> Int {
  let bps = if fee_bps > max_fee_bps {
    max_fee_bps
  } else {
    fee_bps
  }
  ( amount * bps + 9999 ) / 10000
}

/// The engine fee on `amount` reaches the fee address, in the reward asset.
/// The rate comes from Settings, capped at `max_fee_bps`. The fee output is
/// tagged with this engine's policy and the reference of the input the deposit
/// answers for, so it can be counted for this deposit alone, by this deployment
/// alone, and never doubles as the deposit's own output.
fn fee_paid(
  params: EngineParams,
  reward_policy: PolicyId,
  reward_name: AssetName,
  amount: Int,
  fee_ix: Int,
  payer: FeeTag,
  outputs: List<Output>,
) -> Bool {
  let fee = fee_due(params.fee_bps, amount)
  if fee <= 0 {
    True
  } else {
    expect Some(out) = list.at(outputs, fee_ix)
    let tag: Data = payer
    and {
      out.address == params.fee_address,
      out.datum == InlineDatum(tag),
      assets.quantity_of(out.value, reward_policy, reward_name) >= fee,
    }
  }
}

/// `out` returns everything a spent engine UTxO held, less its engine token,
/// to `owner`. It is tagged with the spent UTxO's reference, so it answers for
/// this input alone: no other input, of this engine or of any other script,
/// can count the same output as its own payment. It carries nothing else: no
/// other tokens and no reference script.
fn paid_back(
  out: Output,
  own_ref: OutputReference,
  held: Assets,
  owner: Address,
  reward_policy: PolicyId,
  reward_name: AssetName,
) -> Bool {
  let tag: Data = own_ref
  and {
    out.address == owner,
    out.datum == InlineDatum(tag),
    out.reference_script == None,
    only_reward(out.value, reward_policy, reward_name),
    keeps_value(held, out.value, reward_policy, reward_name, 0, 0),
  }
}

/// Every input sits at a key address or at this engine. A claim shares its
/// transaction with no other script, so nothing else (an older vesting
/// position, another deployment of the engine) can count a claim's vesting
/// output as its own.
fn only_keys_and_engine(inputs: List<Input>, own_hash: ScriptHash) -> Bool {
  list.all(
    inputs,
    fn(input) {
      when input.output.address.payment_credential is {
        VerificationKey(_) -> True
        Script(hash) -> hash == own_hash
      }
    },
  )
}

/// A credential's hash is 28 bytes.
fn credential_ok(credential: Credential) -> Bool {
  when credential is {
    VerificationKey(hash) -> bytearray.length(hash) == 28
    Script(hash) -> bytearray.length(hash) == 28
  }
}

/// An address refunds can be paid to: well-formed credentials, and no pointer.
fn address_ok(a: Address) -> Bool {
  credential_ok(a.payment_credential) && when a.stake_credential is {
    None -> True
    Some(Inline(credential)) -> credential_ok(credential)
    Some(_) -> False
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
      // The funder may recover unwithdrawn vesting only once both the vesting
      // and the claim deadline have passed, plus the grace: a reward claimed
      // at any time up to the deadline can never be taken back at once.
      let recovery_from = if vest_end > c.claim_deadline {
        vest_end
      } else {
        c.claim_deadline
      }
      let bounty_left = shard_bounty(c.bounty, c.bounty_batch, spec.leaves)
      let expected: Data = Shard(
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
          recovery_time: recovery_from + c.recovery_grace,
          bounty: c.bounty,
          bounty_batch: c.bounty_batch,
          bounty_left,
          min_leaf: c.min_leaf,
        },
      )
      and {
        // Every shard but the last holds a full batch, so cutting an epoch
        // into small shards does not multiply its bounties.
        or {
          c.bounty == 0,
          list.is_empty(rest),
          spec.leaves >= c.bounty_batch,
        },
        bytearray.length(spec.root) == 32,
        spec.total > 0,
        spec.leaves >= 1,
        spec.leaves <= max_leaves,
        out.address == ctx.address,
        out.datum == InlineDatum(expected),
        out.reference_script == None,
        funded(
          out.value,
          c.reward_policy,
          c.reward_name,
          spec.total,
          bounty_left,
        ),
        assets.quantity_of(out.value, ctx.own_hash, ctx.token) == 1,
        holds_only(
          out.value,
          c.reward_policy,
          c.reward_name,
          ctx.own_hash,
          ctx.token,
        ),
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
      let lock: Data = VestingDatum {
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
          out.reference_script == None,
          only_reward(out.value, d.reward_policy, d.reward_name),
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

// ------------------------------------------------------------------------------
// Tests: fixtures
// ------------------------------------------------------------------------------

const own = #"e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0"

const test_settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

const test_settings_name = "settings"

const test_vesting = #"22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1"

const test_reward_policy =
  #"44444444444444444444444444444444444444444444444444444444"

const test_reward_name = "REWARD"

const owner_key = #"a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"

const operator_key = #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

const guardian_key = #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

const treasury_key = #"d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0"

const alice_key = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const bob_key = #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const stranger_key = #"f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0"

const hour = 3_600_000

const day = 86_400_000

/// Upper validity bound of the epoch-posting transactions in these tests.
const post_hi = 36_000_000

fn oref(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: i,
  }
}

fn inline(d: EngineDatum) -> Datum {
  let raw: Data = d
  InlineDatum(raw)
}

/// An output tagged with the reference of the input it answers for.
fn tagged(out: Output, ref: OutputReference) -> Output {
  let tag: Data = ref
  Output { ..out, datum: InlineDatum(tag) }
}

/// A fee output tagged for `policy`'s deposit from the input `payer`.
fn fee_tagged(out: Output, policy: PolicyId, payer: OutputReference) -> Output {
  let tag: Data = FeeTag { engine: policy, payer }
  Output { ..out, datum: InlineDatum(tag) }
}

fn key_output(key: ByteArray, value: Assets) -> Output {
  Output {
    address: address.from_verification_key(key),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

fn reward(amount: Int) -> Assets {
  assets.from_lovelace(2_000_000)
    |> assets.add(test_reward_policy, test_reward_name, amount)
}

/// `amount` of any reward asset, `bounty` lovelace, and the same 2 ada deposit
/// as `reward`.
fn holding(
  policy: PolicyId,
  name: AssetName,
  amount: Int,
  bounty: Int,
) -> Assets {
  assets.from_lovelace(2_000_000 + bounty) |> assets.add(policy, name, amount)
}

fn settings_ref(paused: Bool) -> Input {
  settings_with(paused, 200)
}

fn settings_with(paused: Bool, fee_bps: Int) -> Input {
  let current: Data = ProtocolSettings {
    params: EngineParams {
      paused,
      fee_bps,
      fee_address: address.from_verification_key(treasury_key),
      guardian: VerificationKey(guardian_key),
      min_window: hour,
    },
  }
  let datum: Data = SettingsDatum { current, next: None, next_apply: None }
  Input {
    output_reference: oref(90),
    output: Output {
      address: address.from_script(test_settings_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(test_settings_policy, test_settings_name, 1),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn the_campaign() -> CampaignDatum {
  CampaignDatum {
    id: campaign_id(oref(7)),
    owner: address.from_verification_key(owner_key),
    operator: VerificationKey(operator_key),
    reward_policy: test_reward_policy,
    reward_name: test_reward_name,
    terms: #"7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e",
    budget: 10_000,
    window: 2 * hour,
    vest_duration: 30 * day,
    recovery_grace: 365 * day,
    claim_deadline: 100 * day,
    next_epoch: 0,
    bounty: 0,
    bounty_batch: 1,
    bounty_budget: 0,
    min_leaf: 1,
  }
}

fn campaign_output(c: CampaignDatum) -> Output {
  Output {
    address: address.from_script(own),
    value: holding(c.reward_policy, c.reward_name, c.budget, c.bounty_budget)
      |> assets.add(own, nft_name(c.id), 1),
    datum: inline(Campaign(c)),
    reference_script: None,
  }
}

fn campaign_input(c: CampaignDatum) -> Input {
  Input { output_reference: oref(1), output: campaign_output(c) }
}

fn spend(
  datum: EngineDatum,
  redeemer: SpendAction,
  ref: OutputReference,
  tx: Transaction,
) -> Bool {
  engine.spend(
    test_settings_policy,
    test_settings_name,
    test_vesting,
    Some(datum),
    redeemer,
    ref,
    tx,
  )
}

fn mint(redeemer: MintAction, tx: Transaction) -> Bool {
  engine.mint(
    test_settings_policy,
    test_settings_name,
    test_vesting,
    redeemer,
    own,
    tx,
  )
}

// Two shards of one epoch: A pays 6,000 over three leaves, B pays 3,000.

fn leaves_a() -> List<merkle.Leaf> {
  [
    merkle.Leaf {
      index: 0,
      beneficiary: VerificationKey(alice_key),
      amount: 3_000,
    },
    merkle.Leaf {
      index: 1,
      beneficiary: VerificationKey(bob_key),
      amount: 2_000,
    },
    merkle.Leaf {
      index: 2,
      beneficiary: VerificationKey(alice_key),
      amount: 1_000,
    },
  ]
}

fn leaves_b() -> List<merkle.Leaf> {
  [
    merkle.Leaf {
      index: 0,
      beneficiary: VerificationKey(bob_key),
      amount: 2_500,
    },
    merkle.Leaf {
      index: 1,
      beneficiary: VerificationKey(alice_key),
      amount: 500,
    },
  ]
}

fn spec_of(leaves: List<merkle.Leaf>) -> ShardSpec {
  let (root, total) = merkle.root_of(merkle.leaf_level(leaves))
  ShardSpec { root, total, leaves: list.length(leaves) }
}

/// Batches needed to pay `leaves` leaves, counted one batch at a time.
fn batches_in(leaves: Int, batch: Int) -> Int {
  if leaves <= 0 {
    0
  } else {
    1 + batches_in(leaves - batch, batch)
  }
}

/// The shard datum the spec prescribes for shard `i` of the campaign's next
/// epoch.
fn shard_of(
  c: CampaignDatum,
  i: Int,
  spec: ShardSpec,
  claimable_at: Int,
) -> ShardDatum {
  let vest_end = claimable_at + c.vest_duration
  let recovery_from = if vest_end > c.claim_deadline {
    vest_end
  } else {
    c.claim_deadline
  }
  ShardDatum {
    campaign: c.id,
    epoch: c.next_epoch,
    shard: i,
    root: spec.root,
    total: spec.total,
    remaining: spec.total,
    leaves: spec.leaves,
    claimed: bits.empty(spec.leaves),
    claimable_at,
    claim_deadline: c.claim_deadline,
    owner: c.owner,
    reward_policy: c.reward_policy,
    reward_name: c.reward_name,
    vest_start: claimable_at,
    vest_end,
    recovery_time: recovery_from + c.recovery_grace,
    bounty: c.bounty,
    bounty_batch: c.bounty_batch,
    bounty_left: c.bounty * batches_in(spec.leaves, c.bounty_batch),
    min_leaf: c.min_leaf,
  }
}

fn shard_output(d: ShardDatum, funds: Int) -> Output {
  Output {
    address: address.from_script(own),
    value: holding(d.reward_policy, d.reward_name, funds, d.bounty_left)
      |> assets.add(own, shard_token_name(d.campaign), 1),
    datum: inline(Shard(d)),
    reference_script: None,
  }
}

fn shard_input(d: ShardDatum, i: Int) -> Input {
  Input { output_reference: oref(i), output: shard_output(d, d.remaining) }
}

fn shard_a() -> ShardDatum {
  shard_of(the_campaign(), 0, spec_of(leaves_a()), post_hi + 2 * hour)
}

fn item(leaves: List<merkle.Leaf>, position: Int) -> ClaimItem {
  expect Some(leaf) = list.at(leaves, position)
  ClaimItem {
    index: leaf.index,
    beneficiary: leaf.beneficiary,
    amount: leaf.amount,
    proof: merkle.proof_of(merkle.leaf_level(leaves), position),
  }
}

fn lock_of(d: ShardDatum, it: ClaimItem) -> VestingDatum {
  VestingDatum {
    beneficiary: it.beneficiary,
    locker: d.owner.payment_credential,
    vesting: [
      VestedAsset {
        policy: d.reward_policy,
        name: d.reward_name,
        total: it.amount,
      },
    ],
    start_time: d.vest_start,
    end_time: d.vest_end,
    recovery_time: d.recovery_time,
  }
}

fn vesting_output(lock: VestingDatum, amount: Int) -> Output {
  let raw: Data = lock
  expect [asset] = lock.vesting
  Output {
    address: vesting_address(test_vesting),
    value: holding(asset.policy, asset.name, amount, 0),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

/// The shard after paying `items` in one claim, with the bounty that claim
/// earns taken. A leaf that is already marked stays marked (so a fixture for a
/// double claim builds cleanly and the validator, not the fixture, is what
/// rejects it).
fn after_claims(d: ShardDatum, items: List<ClaimItem>) -> ShardDatum {
  let paid = list.foldl(
    items,
    d,
    fn(it, acc) {
      ShardDatum {
        ..acc,
        claimed: if bits.is_set(acc.claimed, it.index) {
          acc.claimed
        } else {
          bits.set(acc.claimed, it.index)
        },
        remaining: acc.remaining - it.amount,
      }
    },
  )
  let big = list.filter(items, fn(it) { it.amount >= d.min_leaf })
  let earned = or {
    paid.remaining == 0 && big != [],
    list.length(big) >= d.bounty_batch,
  }
  if earned && d.bounty_left >= d.bounty {
    ShardDatum { ..paid, bounty_left: d.bounty_left - d.bounty }
  } else {
    paid
  }
}

// ------------------------------------------------------------------------------
// Tests: create campaign
// ------------------------------------------------------------------------------

fn create_tx(
  c: CampaignDatum,
  funded: Int,
  fee: Int,
  paused: Bool,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: oref(7),
        output: key_output(owner_key, reward(100_000)),
      },
    ],
    reference_inputs: [settings_ref(paused)],
    outputs: [
      Output {
        ..campaign_output(c),
        value: holding(c.reward_policy, c.reward_name, funded, c.bounty_budget)
          |> assets.add(own, nft_name(c.id), 1),
      },
      fee_tagged(
        key_output(
          treasury_key,
          holding(c.reward_policy, c.reward_name, fee, 0),
        ),
        own,
        oref(7),
      ),
    ],
    mint: assets.from_asset(own, nft_name(c.id), 1),
    validity_range: interval.between(0, hour),
  }
}

fn create(tx: Transaction) -> Bool {
  mint(CreateCampaign { seed: oref(7), out_ix: 0, fee_ix: 1 }, tx)
}

test create_campaign() {
  create(create_tx(the_campaign(), 10_000, 200, False))
}

test create_fails_when_fee_is_short() fail {
  create(create_tx(the_campaign(), 10_000, 199, False))
}

test create_fails_when_paused() fail {
  create(create_tx(the_campaign(), 10_000, 200, True))
}

test create_fails_when_underfunded() fail {
  create(create_tx(the_campaign(), 9_999, 200, False))
}

test create_fails_with_a_window_below_the_minimum() fail {
  create(
    create_tx(
      CampaignDatum { ..the_campaign(), window: hour - 1 },
      10_000,
      200,
      False,
    ),
  )
}

test create_fails_without_a_terms_hash() fail {
  create(
    create_tx(
      CampaignDatum { ..the_campaign(), terms: #"7e7e7e" },
      10_000,
      200,
      False,
    ),
  )
}

test create_fails_without_the_seed() fail {
  create(
    Transaction { ..create_tx(the_campaign(), 10_000, 200, False), inputs: [] },
  )
}

test create_fails_with_another_id() fail {
  create(
    create_tx(
      CampaignDatum { ..the_campaign(), id: campaign_id(oref(8)) },
      10_000,
      200,
      False,
    ),
  )
}

test create_fails_minting_two_nfts() fail {
  let c = the_campaign()
  create(
    Transaction {
      ..create_tx(c, 10_000, 200, False),
      mint: assets.from_asset(own, nft_name(c.id), 2),
    },
  )
}

test create_fails_with_a_deadline_inside_the_first_window() fail {
  create(
    create_tx(
      CampaignDatum { ..the_campaign(), claim_deadline: 3 * hour },
      10_000,
      200,
      False,
    ),
  )
}

// ------------------------------------------------------------------------------
// Tests: post an epoch
// ------------------------------------------------------------------------------

fn post_tx(c: CampaignDatum, specs: List<ShardSpec>) -> Transaction {
  let claimable_at = post_hi + c.window
  let allocated = list.foldl(specs, 0, fn(s, acc) { acc + s.total })
  let next = CampaignDatum {
    ..c,
    budget: c.budget - allocated,
    next_epoch: c.next_epoch + 1,
    bounty_budget: c.bounty_budget - list.foldl(
      specs,
      0,
      fn(s, acc) { acc + c.bounty * batches_in(s.leaves, c.bounty_batch) },
    ),
  }
  Transaction {
    ..placeholder,
    inputs: [campaign_input(c)],
    reference_inputs: [settings_ref(False)],
    outputs: [
      campaign_output(next),
      ..list.indexed_map(
        specs,
        fn(i, s) { shard_output(shard_of(c, i, s, claimable_at), s.total) },
      )
    ],
    mint: assets.from_asset(own, shard_token_name(c.id), list.length(specs)),
    validity_range: interval.between(post_hi - hour, post_hi),
    extra_signatories: [operator_key],
  }
}

fn post(c: CampaignDatum, specs: List<ShardSpec>, tx: Transaction) -> Bool {
  spend(Campaign(c), PostEpoch { cont_ix: 0, shards: specs }, oref(1), tx) && mint(
    MintShards,
    tx,
  )
}

fn two_specs() -> List<ShardSpec> {
  [spec_of(leaves_a()), spec_of(leaves_b())]
}

test post_epoch_with_two_shards() {
  let c = the_campaign()
  post(c, two_specs(), post_tx(c, two_specs()))
}

test post_fails_without_the_operator() fail {
  let c = the_campaign()
  post(
    c,
    two_specs(),
    Transaction { ..post_tx(c, two_specs()), extra_signatories: [] },
  )
}

test post_fails_when_paused() fail {
  let c = the_campaign()
  post(
    c,
    two_specs(),
    Transaction {
      ..post_tx(c, two_specs()),
      reference_inputs: [settings_ref(True)],
    },
  )
}

test post_fails_beyond_the_budget() fail {
  let c = CampaignDatum { ..the_campaign(), budget: 8_000 }
  post(c, two_specs(), post_tx(c, two_specs()))
}

test post_fails_with_an_early_claim_time() fail {
  let c = the_campaign()
  let tx = post_tx(c, two_specs())
  let early = shard_of(c, 0, spec_of(leaves_a()), post_hi + c.window - 1)
  expect [cont, _, second] = tx.outputs
  post(
    c,
    two_specs(),
    Transaction { ..tx, outputs: [cont, shard_output(early, 6_000), second] },
  )
}

test post_fails_with_an_underfunded_shard() fail {
  let c = the_campaign()
  let tx = post_tx(c, two_specs())
  expect [cont, first, second] = tx.outputs
  post(
    c,
    two_specs(),
    Transaction {
      ..tx,
      outputs: [
        cont,
        Output {
          ..first,
          value: reward(5_999) |> assets.add(own, shard_token_name(c.id), 1),
        },
        second,
      ],
    },
  )
}

test post_fails_minting_too_few_tokens() fail {
  let c = the_campaign()
  post(
    c,
    two_specs(),
    Transaction {
      ..post_tx(c, two_specs()),
      mint: assets.from_asset(own, shard_token_name(c.id), 1),
    },
  )
}

test post_fails_when_the_budget_is_not_reduced() fail {
  let c = the_campaign()
  let tx = post_tx(c, two_specs())
  expect [_, first, second] = tx.outputs
  post(
    c,
    two_specs(),
    Transaction {
      ..tx,
      outputs: [
        campaign_output(CampaignDatum { ..c, next_epoch: 1 }),
        first,
        second,
      ],
    },
  )
}

test post_fails_alongside_another_engine_input() fail {
  let c = the_campaign()
  let tx = post_tx(c, two_specs())
  post(
    c,
    two_specs(),
    Transaction { ..tx, inputs: [shard_input(shard_a(), 3), ..tx.inputs] },
  )
}

test shard_tokens_cannot_be_minted_without_a_campaign() fail {
  let c = the_campaign()
  mint(
    MintShards,
    Transaction {
      ..placeholder,
      mint: assets.from_asset(own, shard_token_name(c.id), 1),
    },
  )
}

// ------------------------------------------------------------------------------
// Tests: claim
// ------------------------------------------------------------------------------

fn claim_tx(d: ShardDatum, items: List<ClaimItem>, now: Int) -> Transaction {
  let next = after_claims(d, items)
  Transaction {
    ..placeholder,
    inputs: [shard_input(d, 3)],
    outputs: [
      shard_output(next, next.remaining),
      ..list.map(items, fn(it) { vesting_output(lock_of(d, it), it.amount) })
    ],
    validity_range: interval.between(now, now + hour),
  }
}

fn claim(d: ShardDatum, items: List<ClaimItem>, tx: Transaction) -> Bool {
  spend(Shard(d), Claim { cont_ix: 0, claims: items }, oref(3), tx)
}

test claim_one_leaf() {
  let d = shard_a()
  let items = [item(leaves_a(), 0)]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

test claim_a_batch_of_three() {
  let d = shard_a()
  let items = [item(leaves_a(), 2), item(leaves_a(), 0), item(leaves_a(), 1)]
  claim(d, items, claim_tx(d, items, d.claimable_at + day))
}

test claim_the_rest_after_an_earlier_claim() {
  let d = after_claims(shard_a(), [item(leaves_a(), 1)])
  let items = [item(leaves_a(), 0), item(leaves_a(), 2)]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

test claim_fails_inside_the_challenge_window() fail {
  let d = shard_a()
  let items = [item(leaves_a(), 0)]
  claim(d, items, claim_tx(d, items, d.claimable_at - 1))
}

test claim_fails_for_a_leaf_already_paid() fail {
  let d = after_claims(shard_a(), [item(leaves_a(), 0)])
  let items = [item(leaves_a(), 0)]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

test claim_fails_for_the_same_leaf_twice_in_one_batch() fail {
  let d = shard_a()
  let items = [item(leaves_a(), 0), item(leaves_a(), 0)]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

test claim_fails_for_an_index_beyond_the_shard() fail {
  // The operator's tree holds index 2, but the shard was posted with 2 leaves.
  let d = ShardDatum { ..shard_a(), leaves: 2, claimed: bits.empty(2) }
  let items = [item(leaves_a(), 2)]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

test claim_fails_with_an_inflated_amount() fail {
  let d = shard_a()
  let items = [ClaimItem { ..item(leaves_a(), 0), amount: 3_001 }]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

test claim_fails_with_a_proof_from_another_shard() fail {
  let d = shard_a()
  let items = [item(leaves_b(), 0)]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

fn claim_with_lock(d: ShardDatum, lock: VestingDatum, amount: Int) -> Bool {
  let items = [item(leaves_a(), 0)]
  let tx = claim_tx(d, items, d.claimable_at)
  expect [cont, _] = tx.outputs
  claim(
    d,
    items,
    Transaction { ..tx, outputs: [cont, vesting_output(lock, amount)] },
  )
}

test claim_with_lock_helper_accepts_the_exact_lock() {
  let d = shard_a()
  claim_with_lock(d, lock_of(d, item(leaves_a(), 0)), 3_000)
}

test claim_fails_paying_another_beneficiary() fail {
  let d = shard_a()
  let lock = lock_of(d, item(leaves_a(), 0))
  claim_with_lock(
    d,
    VestingDatum { ..lock, beneficiary: VerificationKey(bob_key) },
    3_000,
  )
}

test claim_fails_with_another_locker() fail {
  let d = shard_a()
  let lock = lock_of(d, item(leaves_a(), 0))
  claim_with_lock(
    d,
    VestingDatum { ..lock, locker: VerificationKey(stranger_key) },
    3_000,
  )
}

test claim_fails_with_a_shorter_schedule() fail {
  let d = shard_a()
  let lock = lock_of(d, item(leaves_a(), 0))
  claim_with_lock(
    d,
    VestingDatum { ..lock, end_time: lock.end_time - 1 },
    3_000,
  )
}

test claim_fails_with_an_early_recovery_time() fail {
  let d = shard_a()
  let lock = lock_of(d, item(leaves_a(), 0))
  claim_with_lock(
    d,
    VestingDatum { ..lock, recovery_time: lock.end_time + 1 },
    3_000,
  )
}

test claim_fails_with_an_underfunded_lock() fail {
  let d = shard_a()
  claim_with_lock(d, lock_of(d, item(leaves_a(), 0)), 2_999)
}

test claim_fails_paying_outside_vesting() fail {
  let d = shard_a()
  let items = [item(leaves_a(), 0)]
  let tx = claim_tx(d, items, d.claimable_at)
  expect [cont, lock] = tx.outputs
  claim(
    d,
    items,
    Transaction {
      ..tx,
      outputs: [
        cont,
        Output { ..lock, address: address.from_verification_key(alice_key) },
      ],
    },
  )
}

test claim_fails_when_remaining_is_not_reduced() fail {
  let d = shard_a()
  let items = [item(leaves_a(), 0)]
  let tx = claim_tx(d, items, d.claimable_at)
  expect [_, lock] = tx.outputs
  let wrong = ShardDatum { ..after_claims(d, items), remaining: d.remaining }
  claim(
    d,
    items,
    Transaction { ..tx, outputs: [shard_output(wrong, 3_000), lock] },
  )
}

test claim_fails_when_the_shard_is_drained() fail {
  let d = shard_a()
  let items = [item(leaves_a(), 0)]
  let tx = claim_tx(d, items, d.claimable_at)
  expect [_, lock] = tx.outputs
  let next = after_claims(d, items)
  claim(
    d,
    items,
    Transaction { ..tx, outputs: [shard_output(next, 2_999), lock] },
  )
}

test two_shards_cannot_share_one_vesting_output() fail {
  // Shard B is a copy of shard A (same root), so the same leaf is valid in
  // both. One vesting output must not satisfy both claims.
  let a = shard_a()
  let b = ShardDatum { ..a, shard: 1 }
  let items = [item(leaves_a(), 0)]
  let a_next = after_claims(a, items)
  let b_next = after_claims(b, items)
  let tx = Transaction {
    ..placeholder,
    inputs: [shard_input(a, 3), shard_input(b, 4)],
    outputs: [
      shard_output(a_next, a_next.remaining),
      shard_output(b_next, b_next.remaining),
      vesting_output(lock_of(a, item(leaves_a(), 0)), 3_000),
    ],
    validity_range: interval.between(a.claimable_at, a.claimable_at + hour),
  }
  spend(Shard(a), Claim { cont_ix: 0, claims: items }, oref(3), tx) && spend(
    Shard(b),
    Claim { cont_ix: 1, claims: items },
    oref(4),
    tx,
  )
}

// ------------------------------------------------------------------------------
// Tests: veto, reclaim
// ------------------------------------------------------------------------------

fn refund_tx(
  d: ShardDatum,
  refund: Int,
  lo: Int,
  hi: Int,
  signer: ByteArray,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [shard_input(d, 3)],
    reference_inputs: [settings_ref(False)],
    outputs: [
      tagged(
        Output {
          address: d.owner,
          value: holding(d.reward_policy, d.reward_name, refund, d.bounty_left),
          datum: NoDatum,
          reference_script: None,
        },
        oref(3),
      ),
    ],
    mint: assets.from_asset(own, shard_token_name(d.campaign), -1),
    validity_range: interval.between(lo, hi),
    extra_signatories: [signer],
  }
}

fn veto(d: ShardDatum, tx: Transaction) -> Bool {
  spend(Shard(d), Veto { out_ix: 0 }, oref(3), tx) && mint(BurnTokens, tx)
}

fn reclaim(d: ShardDatum, tx: Transaction) -> Bool {
  spend(Shard(d), Reclaim { out_ix: 0 }, oref(3), tx) && mint(BurnTokens, tx)
}

test owner_vetoes_a_pending_epoch() {
  let d = shard_a()
  veto(d, refund_tx(d, 6_000, post_hi, d.claimable_at, owner_key))
}

test guardian_vetoes_a_pending_epoch() {
  let d = shard_a()
  veto(d, refund_tx(d, 6_000, post_hi, d.claimable_at, guardian_key))
}

test stranger_cannot_veto() fail {
  let d = shard_a()
  veto(d, refund_tx(d, 6_000, post_hi, d.claimable_at, stranger_key))
}

test veto_fails_once_claims_are_open() fail {
  let d = shard_a()
  veto(d, refund_tx(d, 6_000, post_hi, d.claimable_at + 1, owner_key))
}

test veto_fails_with_a_short_refund() fail {
  let d = shard_a()
  veto(d, refund_tx(d, 5_999, post_hi, d.claimable_at, guardian_key))
}

test veto_fails_without_burning_the_shard_token() fail {
  let d = shard_a()
  veto(
    d,
    Transaction {
      ..refund_tx(d, 6_000, post_hi, d.claimable_at, owner_key),
      mint: assets.zero,
    },
  )
}

test anyone_reclaims_after_the_deadline() {
  let d = after_claims(shard_a(), [item(leaves_a(), 0)])
  reclaim(
    d,
    refund_tx(d, 3_000, d.claim_deadline, d.claim_deadline + hour, stranger_key),
  )
}

test reclaim_fails_before_the_deadline() fail {
  let d = shard_a()
  reclaim(
    d,
    refund_tx(
      d,
      6_000,
      d.claim_deadline - 1,
      d.claim_deadline + hour,
      stranger_key,
    ),
  )
}

test reclaim_fails_paying_someone_else() fail {
  let d = shard_a()
  let tx = refund_tx(
    d,
    6_000,
    d.claim_deadline,
    d.claim_deadline + hour,
    stranger_key,
  )
  reclaim(
    d,
    Transaction { ..tx, outputs: [key_output(stranger_key, reward(6_000))] },
  )
}

// ------------------------------------------------------------------------------
// Tests: top up, close
// ------------------------------------------------------------------------------

fn top_up_tx(
  c: CampaignDatum,
  amount: Int,
  fee: Int,
  signer: ByteArray,
) -> Transaction {
  top_up_both_tx(c, amount, 0, fee, signer)
}

fn top_up_both_tx(
  c: CampaignDatum,
  amount: Int,
  bounty_amount: Int,
  fee: Int,
  signer: ByteArray,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [campaign_input(c)],
    reference_inputs: [settings_ref(False)],
    outputs: [
      campaign_output(
        CampaignDatum {
          ..c,
          budget: c.budget + amount,
          bounty_budget: c.bounty_budget + bounty_amount,
        },
      ),
      fee_tagged(
        key_output(
          treasury_key,
          holding(c.reward_policy, c.reward_name, fee, 0),
        ),
        own,
        oref(1),
      ),
    ],
    extra_signatories: [signer],
  }
}

fn top_up(c: CampaignDatum, amount: Int, tx: Transaction) -> Bool {
  top_up_both(c, amount, 0, tx)
}

fn top_up_both(
  c: CampaignDatum,
  amount: Int,
  bounty_amount: Int,
  tx: Transaction,
) -> Bool {
  spend(
    Campaign(c),
    TopUp { cont_ix: 0, amount, fee_ix: 1, bounty_amount },
    oref(1),
    tx,
  )
}

test owner_tops_up_and_pays_the_fee() {
  let c = the_campaign()
  top_up(c, 5_000, top_up_tx(c, 5_000, 100, owner_key))
}

test top_up_fails_with_a_short_fee() fail {
  let c = the_campaign()
  top_up(c, 5_000, top_up_tx(c, 5_000, 99, owner_key))
}

test stranger_cannot_top_up() fail {
  let c = the_campaign()
  top_up(c, 5_000, top_up_tx(c, 5_000, 100, stranger_key))
}

fn close_tx(c: CampaignDatum, signer: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [campaign_input(c)],
    outputs: [
      tagged(
        Output {
          address: c.owner,
          value: holding(
            c.reward_policy,
            c.reward_name,
            c.budget,
            c.bounty_budget,
          ),
          datum: NoDatum,
          reference_script: None,
        },
        oref(1),
      ),
    ],
    mint: assets.from_asset(own, nft_name(c.id), -1),
    extra_signatories: [signer],
  }
}

fn close(c: CampaignDatum, tx: Transaction) -> Bool {
  spend(Campaign(c), Close { out_ix: 0 }, oref(1), tx) && mint(BurnTokens, tx)
}

test owner_closes_the_campaign() {
  let c = the_campaign()
  close(c, close_tx(c, owner_key))
}

test stranger_cannot_close() fail {
  let c = the_campaign()
  close(c, close_tx(c, stranger_key))
}

test close_fails_without_burning_the_nft() fail {
  let c = the_campaign()
  close(c, Transaction { ..close_tx(c, owner_key), mint: assets.zero })
}

test burn_tokens_refuses_to_mint() fail {
  mint(
    BurnTokens,
    Transaction { ..placeholder, mint: assets.from_asset(own, "x", 1) },
  )
}

// ------------------------------------------------------------------------------
// Tests: fee rate cap and rounding
// ------------------------------------------------------------------------------

test fee_is_capped_at_ten_percent() {
  // Settings asks for 50%; the engine charges its 10% cap.
  let tx = create_tx(the_campaign(), 10_000, 1_000, False)
  create(Transaction { ..tx, reference_inputs: [settings_with(False, 5_000)] })
}

test create_fails_below_the_capped_fee() fail {
  let tx = create_tx(the_campaign(), 10_000, 999, False)
  create(Transaction { ..tx, reference_inputs: [settings_with(False, 5_000)] })
}

test a_zero_rate_charges_nothing() {
  let tx = create_tx(the_campaign(), 10_000, 0, False)
  create(Transaction { ..tx, reference_inputs: [settings_with(False, 0)] })
}

test fee_rounds_up_on_a_small_top_up() {
  // 2% of 49 units is 0.98 of a unit: one unit is owed.
  let c = the_campaign()
  top_up(c, 49, top_up_tx(c, 49, 1, owner_key))
}

test small_top_up_cannot_skip_the_fee() fail {
  let c = the_campaign()
  top_up(c, 49, top_up_tx(c, 49, 0, owner_key))
}

// ------------------------------------------------------------------------------
// Tests: nothing but the paid amount leaves a UTxO
// ------------------------------------------------------------------------------

/// A campaign UTxO holding 2,000 more of the reward asset than its budget says.
fn overfunded_input(c: CampaignDatum) -> Input {
  Input {
    output_reference: oref(1),
    output: Output {
      ..campaign_output(c),
      value: reward(c.budget + 2_000) |> assets.add(own, nft_name(c.id), 1),
    },
  }
}

test post_keeps_untracked_reward_funds_locked() {
  let c = the_campaign()
  let tx = post_tx(c, two_specs())
  expect [cont, first, second] = tx.outputs
  let kept = Output {
    ..cont,
    value: reward(1_000 + 2_000) |> assets.add(own, nft_name(c.id), 1),
  }
  post(
    c,
    two_specs(),
    Transaction {
      ..tx,
      inputs: [overfunded_input(c)],
      outputs: [kept, first, second],
    },
  )
}

test post_cannot_skim_untracked_reward_funds() fail {
  // The continuation holds the new budget exactly, but the input held 2,000
  // more than its budget: those must stay.
  let c = the_campaign()
  let tx = post_tx(c, two_specs())
  post(c, two_specs(), Transaction { ..tx, inputs: [overfunded_input(c)] })
}

test post_cannot_skim_ada() fail {
  let c = the_campaign()
  let tx = post_tx(c, two_specs())
  expect [cont, first, second] = tx.outputs
  let skimmed = Output {
    ..cont,
    value: assets.from_lovelace(1_999_999)
      |> assets.add(test_reward_policy, test_reward_name, 1_000)
      |> assets.add(own, nft_name(c.id), 1),
  }
  post(c, two_specs(), Transaction { ..tx, outputs: [skimmed, first, second] })
}

test claim_cannot_skim_ada() fail {
  let d = shard_a()
  let items = [item(leaves_a(), 0)]
  let tx = claim_tx(d, items, d.claimable_at)
  expect [cont, lock] = tx.outputs
  let skimmed = Output {
    ..cont,
    value: assets.from_lovelace(1_999_999)
      |> assets.add(test_reward_policy, test_reward_name, 3_000)
      |> assets.add(own, shard_token_name(d.campaign), 1),
  }
  claim(d, items, Transaction { ..tx, outputs: [skimmed, lock] })
}

test top_up_must_add_the_amount() fail {
  // The datum's budget grows by 5,000 but the value only by 4,999.
  let c = the_campaign()
  let tx = top_up_tx(c, 5_000, 100, owner_key)
  expect [cont, fee] = tx.outputs
  let short = Output {
    ..cont,
    value: reward(14_999) |> assets.add(own, nft_name(c.id), 1),
  }
  top_up(c, 5_000, Transaction { ..tx, outputs: [short, fee] })
}

// ------------------------------------------------------------------------------
// Tests: claim outputs are clean
// ------------------------------------------------------------------------------

test claim_fails_with_other_tokens_in_the_lock() fail {
  let d = shard_a()
  let items = [item(leaves_a(), 0)]
  let tx = claim_tx(d, items, d.claimable_at)
  expect [cont, lock] = tx.outputs
  let stuffed = Output {
    ..lock,
    value: lock.value |> assets.add(stranger_key, "junk", 1),
  }
  claim(d, items, Transaction { ..tx, outputs: [cont, stuffed] })
}

test claim_fails_with_a_reference_script_on_the_lock() fail {
  let d = shard_a()
  let items = [item(leaves_a(), 0)]
  let tx = claim_tx(d, items, d.claimable_at)
  expect [cont, lock] = tx.outputs
  claim(
    d,
    items,
    Transaction {
      ..tx,
      outputs: [cont, Output { ..lock, reference_script: Some(stranger_key) }],
    },
  )
}

// ------------------------------------------------------------------------------
// Tests: campaigns that pay in ada
// ------------------------------------------------------------------------------

const ada_budget = 500_000_000

fn ada_campaign() -> CampaignDatum {
  CampaignDatum {
    ..the_campaign(),
    reward_policy: assets.ada_policy_id,
    reward_name: assets.ada_asset_name,
    budget: ada_budget,
  }
}

fn ada_create_tx(locked: Int, fee: Int) -> Transaction {
  let c = ada_campaign()
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: oref(7),
        output: key_output(owner_key, assets.from_lovelace(600_000_000)),
      },
    ],
    reference_inputs: [settings_ref(False)],
    outputs: [
      Output {
        address: address.from_script(own),
        value: assets.from_lovelace(locked)
          |> assets.add(own, nft_name(c.id), 1),
        datum: inline(Campaign(c)),
        reference_script: None,
      },
      fee_tagged(
        key_output(treasury_key, assets.from_lovelace(fee)),
        own,
        oref(7),
      ),
    ],
    mint: assets.from_asset(own, nft_name(c.id), 1),
    validity_range: interval.between(0, hour),
  }
}

test create_campaign_in_ada() {
  create(ada_create_tx(ada_budget, 10_000_000))
}

test create_in_ada_fails_when_underfunded() fail {
  create(ada_create_tx(ada_budget - 1, 10_000_000))
}

test create_in_ada_fails_when_fee_is_short() fail {
  create(ada_create_tx(ada_budget, 9_999_999))
}

/// Shard A of an ada campaign. Its UTxO holds 4 ada beyond `remaining`, the
/// deposit that keeps it above the ledger's minimum once claims drain it.
fn ada_shard() -> ShardDatum {
  shard_of(ada_campaign(), 0, spec_of(leaves_a()), post_hi + 2 * hour)
}

const ada_deposit = 4_000_000

fn ada_shard_output(d: ShardDatum, lovelace: Int) -> Output {
  Output {
    address: address.from_script(own),
    value: assets.from_lovelace(lovelace)
      |> assets.add(own, shard_token_name(d.campaign), 1),
    datum: inline(Shard(d)),
    reference_script: None,
  }
}

fn ada_claim_tx(d: ShardDatum, items: List<ClaimItem>, kept: Int) -> Transaction {
  let next = after_claims(d, items)
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: oref(3),
        output: ada_shard_output(d, d.remaining + ada_deposit),
      },
    ],
    outputs: [
      ada_shard_output(next, kept),
      ..list.map(
        items,
        fn(it) {
          let raw: Data = lock_of(d, it)
          Output {
            address: vesting_address(test_vesting),
            value: assets.from_lovelace(it.amount),
            datum: InlineDatum(raw),
            reference_script: None,
          }
        },
      )
    ],
    validity_range: interval.between(d.claimable_at, d.claimable_at + hour),
  }
}

test claim_in_ada() {
  let d = ada_shard()
  let items = [item(leaves_a(), 0), item(leaves_a(), 1)]
  claim(d, items, ada_claim_tx(d, items, 1_000 + ada_deposit))
}

test claim_in_ada_cannot_take_the_deposit() fail {
  // The continuation covers `remaining` but drops the shard's 4 ada deposit.
  let d = ada_shard()
  let items = [item(leaves_a(), 0), item(leaves_a(), 1)]
  claim(d, items, ada_claim_tx(d, items, 1_000))
}

// ------------------------------------------------------------------------------
// Properties
// ------------------------------------------------------------------------------

test prop_fee_is_the_capped_rate_rounded_up(
  sample via fuzz.both(
    fuzz.int_between(0, 20_000),
    fuzz.int_between(1, 1_000_000_000_000_000),
  ),
) {
  let (bps, amount) = sample
  let rate = if bps > max_fee_bps {
    max_fee_bps
  } else {
    bps
  }
  let fee = fee_due(bps, amount)
  and {
    // Never less than the rate asks, and less than one unit more.
    fee * 10000 >= amount * rate,
    ( fee - 1 ) * 10000 < amount * rate || fee == 0,
    // Never above a tenth of the deposit, plus the rounding unit.
    fee <= amount / 10 + 1,
  }
}

/// A random shard of up to 12 leaves and a selection of its leaves, in order.
fn tree_and_batch() -> Fuzzer<(List<merkle.Leaf>, List<Int>)> {
  merkle.any_leaves(12)
    |> fuzz.and_then(
        fn(leaves) {
          fuzz.sublist(list.range(0, list.length(leaves) - 1))
            |> fuzz.map(fn(positions) { (leaves, positions) })
        },
      )
}

test prop_any_batch_of_distinct_leaves_claims_and_conserves(
  sample via tree_and_batch(),
) {
  let (leaves, positions) = sample
  when positions is {
    [] -> True
    _ -> {
      let d = shard_of(the_campaign(), 0, spec_of(leaves), post_hi + 2 * hour)
      let items = list.map(positions, fn(position) { item(leaves, position) })
      let paid = list.foldl(items, 0, fn(it, acc) { acc + it.amount })
      let next = after_claims(d, items)
      and {
        claim(d, items, claim_tx(d, items, d.claimable_at)),
        next.remaining == d.total - paid,
        next.remaining >= 0,
      }
    }
  }
}

test prop_a_paid_leaf_never_pays_again(
  sample via merkle.leaves_and_position(12),
) fail {
  let (leaves, position) = sample
  let fresh = shard_of(the_campaign(), 0, spec_of(leaves), post_hi + 2 * hour)
  let d = after_claims(fresh, [item(leaves, position)])
  let items = [item(leaves, position)]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

test prop_no_leaf_claims_for_more_than_its_amount(
  sample via merkle.leaves_and_position(12),
) fail {
  let (leaves, position) = sample
  let d = shard_of(the_campaign(), 0, spec_of(leaves), post_hi + 2 * hour)
  let honest = item(leaves, position)
  let items = [ClaimItem { ..honest, amount: honest.amount + 1 }]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

// ------------------------------------------------------------------------------
// Tests: script credentials (a smart wallet, a DAO), authorized by withdraw-0
// ------------------------------------------------------------------------------

const wallet_script =
  #"5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c"

/// The withdrawal that shows `wallet_script` ran and approved.
fn approved_by_script(tx: Transaction) -> Transaction {
  Transaction {
    ..tx,
    extra_signatories: [],
    withdrawals: [Pair(Script(wallet_script), 0)],
  }
}

test script_operator_posts_by_running() {
  let c = CampaignDatum { ..the_campaign(), operator: Script(wallet_script) }
  post(c, two_specs(), approved_by_script(post_tx(c, two_specs())))
}

test script_operator_cannot_post_without_running() fail {
  let c = CampaignDatum { ..the_campaign(), operator: Script(wallet_script) }
  post(
    c,
    two_specs(),
    Transaction { ..post_tx(c, two_specs()), extra_signatories: [operator_key] },
  )
}

test script_owner_tops_up_by_running() {
  let c = CampaignDatum {
    ..the_campaign(),
    owner: address.from_script(wallet_script),
  }
  top_up(c, 5_000, approved_by_script(top_up_tx(c, 5_000, 100, owner_key)))
}

test script_owner_closes_by_running() {
  let c = CampaignDatum {
    ..the_campaign(),
    owner: address.from_script(wallet_script),
  }
  close(c, approved_by_script(close_tx(c, owner_key)))
}

/// Settings whose guardian is a script.
fn settings_guarded_by_script() -> Input {
  let current: Data = ProtocolSettings {
    params: EngineParams {
      paused: False,
      fee_bps: 200,
      fee_address: address.from_verification_key(treasury_key),
      guardian: Script(wallet_script),
      min_window: hour,
    },
  }
  let datum: Data = SettingsDatum { current, next: None, next_apply: None }
  Input {
    ..settings_ref(False),
    output: Output { ..settings_ref(False).output, datum: InlineDatum(datum) },
  }
}

test script_guardian_vetoes_by_running() {
  let d = shard_a()
  let tx = refund_tx(d, 6_000, post_hi, d.claimable_at, stranger_key)
  veto(
    d,
    approved_by_script(
      Transaction { ..tx, reference_inputs: [settings_guarded_by_script()] },
    ),
  )
}

test script_guardian_cannot_veto_without_running() fail {
  let d = shard_a()
  let tx = refund_tx(d, 6_000, post_hi, d.claimable_at, guardian_key)
  veto(
    d,
    Transaction { ..tx, reference_inputs: [settings_guarded_by_script()] },
  )
}

// ------------------------------------------------------------------------------
// Tests: what an independent review found, each now refused
// ------------------------------------------------------------------------------

fn default_params() -> EngineParams {
  EngineParams {
    paused: False,
    fee_bps: 200,
    fee_address: address.from_verification_key(treasury_key),
    guardian: VerificationKey(guardian_key),
    min_window: hour,
  }
}

/// Settings holding the given parameters.
fn settings_of(params: EngineParams) -> Input {
  let current: Data = ProtocolSettings { params }
  let datum: Data = SettingsDatum { current, next: None, next_apply: None }
  Input {
    ..settings_ref(False),
    output: Output { ..settings_ref(False).output, datum: InlineDatum(datum) },
  }
}

// --- Recovery never comes before the claim deadline ---

/// A campaign whose vesting and grace end long before its claim deadline.
fn short_vest_campaign() -> CampaignDatum {
  CampaignDatum { ..the_campaign(), vest_duration: day, recovery_grace: hour }
}

test recovery_waits_for_the_claim_deadline() {
  let c = short_vest_campaign()
  let d = shard_of(c, 0, spec_of(leaves_a()), post_hi + 2 * hour)
  d.recovery_time == c.claim_deadline + c.recovery_grace
}

test recovery_waits_for_vesting_when_it_ends_after_the_deadline() {
  let c = CampaignDatum { ..the_campaign(), vest_duration: 200 * day }
  let d = shard_of(c, 0, spec_of(leaves_a()), post_hi + 2 * hour)
  d.recovery_time == d.vest_end + c.recovery_grace
}

test post_fails_with_recovery_before_the_claim_deadline() fail {
  // The shard states vesting end plus grace, which here falls 98 days before
  // the claim deadline.
  let c = short_vest_campaign()
  let specs = [spec_of(leaves_a())]
  let tx = post_tx(c, specs)
  expect [cont, _] = tx.outputs
  let honest = shard_of(c, 0, spec_of(leaves_a()), post_hi + c.window)
  let early = ShardDatum {
    ..honest,
    recovery_time: honest.vest_end + c.recovery_grace,
  }
  post(
    c,
    specs,
    Transaction { ..tx, outputs: [cont, shard_output(early, 6_000)] },
  )
}

test funder_cannot_cancel_a_reward_claimed_on_the_last_day() {
  // A leaf claimed just before the claim deadline lands in a lock the funder
  // cannot cancel then: the library's Cancel refuses until recovery_time.
  let c = short_vest_campaign()
  let d = shard_of(c, 0, spec_of(leaves_a()), post_hi + 2 * hour)
  let now = d.claim_deadline - hour
  let items = [item(leaves_a(), 0)]
  let lock = lock_of(d, item(leaves_a(), 0))
  let cancel_tx = Transaction {
    ..placeholder,
    inputs: [
      Input { output_reference: oref(50), output: vesting_output(lock, 3_000) },
    ],
    outputs: [key_output(owner_key, reward(3_000))],
    validity_range: interval.between(now + 1, now + hour),
    extra_signatories: [owner_key],
  }
  and {
    claim(d, items, claim_tx(d, items, now)),
    !linear.validate_cancel(lock, cancel_tx),
  }
}

// --- A refund answers for one input only, and returns everything ---

const other_engine = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

const other_vesting =
  #"33333333333333333333333333333333333333333333333333333333"

/// The same funder's expired shard in a second deployment of the engine
/// (another vesting hash, so another script hash).
fn other_deployments_shard(d: ShardDatum) -> Input {
  Input {
    output_reference: oref(4),
    output: Output {
      address: address.from_script(other_engine),
      value: reward(d.remaining)
        |> assets.add(other_engine, shard_token_name(d.campaign), 1),
      datum: inline(Shard(d)),
      reference_script: None,
    },
  }
}

fn two_deployments_reclaim(second_refund_ix: Int, outputs: List<Output>) -> Bool {
  let d = shard_a()
  let token = shard_token_name(d.campaign)
  let tx = Transaction {
    ..placeholder,
    inputs: [shard_input(d, 3), other_deployments_shard(d)],
    outputs,
    mint: assets.from_asset(own, token, -1)
      |> assets.add(other_engine, token, -1),
    validity_range: interval.between(d.claim_deadline, d.claim_deadline + hour),
    extra_signatories: [stranger_key],
  }
  and {
    spend(Shard(d), Reclaim { out_ix: 0 }, oref(3), tx),
    mint(BurnTokens, tx),
    engine.spend(
      test_settings_policy,
      test_settings_name,
      other_vesting,
      Some(Shard(d)),
      Reclaim { out_ix: second_refund_ix },
      oref(4),
      tx,
    ),
  }
}

test two_deployments_reclaim_with_a_refund_each() {
  two_deployments_reclaim(
    1,
    [
      tagged(key_output(owner_key, reward(6_000)), oref(3)),
      tagged(key_output(owner_key, reward(6_000)), oref(4)),
    ],
  )
}

test one_refund_cannot_settle_shards_of_two_deployments() fail {
  // The funder is owed 6,000 twice and would receive 6,000 once.
  two_deployments_reclaim(
    0,
    [
      tagged(key_output(owner_key, reward(6_000)), oref(3)),
      key_output(stranger_key, reward(6_000)),
    ],
  )
}

fn reclaim_with_refund(refund: Output) -> Bool {
  let d = shard_a()
  let tx = refund_tx(
    d,
    6_000,
    d.claim_deadline,
    d.claim_deadline + hour,
    stranger_key,
  )
  reclaim(d, Transaction { ..tx, outputs: [refund] })
}

test reclaim_with_refund_helper_accepts_the_exact_refund() {
  reclaim_with_refund(tagged(key_output(owner_key, reward(6_000)), oref(3)))
}

test reclaim_must_return_the_shards_ada() fail {
  // The refund covers `remaining` but keeps back one lovelace of the shard's ada.
  reclaim_with_refund(
    tagged(
      key_output(
        owner_key,
        assets.from_lovelace(1_999_999)
          |> assets.add(test_reward_policy, test_reward_name, 6_000),
      ),
      oref(3),
    ),
  )
}

test reclaim_must_return_untracked_reward_funds() fail {
  // The shard holds 1,000 more of the reward asset than `remaining` says.
  let d = shard_a()
  let tx = refund_tx(
    d,
    6_000,
    d.claim_deadline,
    d.claim_deadline + hour,
    stranger_key,
  )
  reclaim(
    d,
    Transaction {
      ..tx,
      inputs: [
        Input { output_reference: oref(3), output: shard_output(d, 7_000) },
      ],
    },
  )
}

test refund_fails_without_its_tag() fail {
  reclaim_with_refund(key_output(owner_key, reward(6_000)))
}

test refund_fails_with_another_inputs_tag() fail {
  reclaim_with_refund(tagged(key_output(owner_key, reward(6_000)), oref(4)))
}

test refund_fails_with_a_reference_script() fail {
  let refund = tagged(key_output(owner_key, reward(6_000)), oref(3))
  reclaim_with_refund(Output { ..refund, reference_script: Some(stranger_key) })
}

test refund_fails_with_other_tokens() fail {
  let refund = tagged(key_output(owner_key, reward(6_000)), oref(3))
  reclaim_with_refund(
    Output {
      ..refund,
      value: refund.value |> assets.add(stranger_key, "junk", 1),
    },
  )
}

test close_cannot_pay_someone_else() fail {
  let c = the_campaign()
  let tx = close_tx(c, owner_key)
  close(
    c,
    Transaction {
      ..tx,
      outputs: [tagged(key_output(stranger_key, reward(c.budget)), oref(1))],
    },
  )
}

test close_must_return_the_whole_campaign() fail {
  let c = the_campaign()
  let tx = close_tx(c, owner_key)
  close(
    c,
    Transaction {
      ..tx,
      outputs: [tagged(key_output(owner_key, reward(c.budget - 1)), oref(1))],
    },
  )
}

// --- Vetoing or reclaiming several shards at once ---

fn shard_b() -> ShardDatum {
  shard_of(the_campaign(), 1, spec_of(leaves_b()), post_hi + 2 * hour)
}

fn batch_veto_tx(burned: Int) -> Transaction {
  let a = shard_a()
  let b = shard_b()
  Transaction {
    ..placeholder,
    inputs: [shard_input(a, 3), shard_input(b, 4)],
    reference_inputs: [settings_ref(False)],
    outputs: [
      tagged(key_output(owner_key, reward(a.remaining)), oref(3)),
      tagged(key_output(owner_key, reward(b.remaining)), oref(4)),
    ],
    mint: assets.from_asset(own, shard_token_name(a.campaign), burned),
    validity_range: interval.between(post_hi, a.claimable_at),
    extra_signatories: [guardian_key],
  }
}

test guardian_vetoes_a_whole_epoch_in_one_transaction() {
  let tx = batch_veto_tx(-2)
  and {
    spend(Shard(shard_a()), Veto { out_ix: 0 }, oref(3), tx),
    spend(Shard(shard_b()), Veto { out_ix: 1 }, oref(4), tx),
    mint(BurnTokens, tx),
  }
}

test batch_veto_fails_if_a_shard_token_survives() fail {
  let tx = batch_veto_tx(-1)
  and {
    spend(Shard(shard_a()), Veto { out_ix: 0 }, oref(3), tx),
    spend(Shard(shard_b()), Veto { out_ix: 1 }, oref(4), tx),
  }
}

test batch_veto_fails_if_two_shards_share_a_refund() fail {
  let tx = batch_veto_tx(-2)
  and {
    spend(Shard(shard_a()), Veto { out_ix: 0 }, oref(3), tx),
    spend(Shard(shard_b()), Veto { out_ix: 0 }, oref(4), tx),
  }
}

// --- A claim shares its transaction with no other script ---

test claim_fails_beside_a_vesting_input() fail {
  // Alice already holds a lock with the very datum this claim prescribes. She
  // spends it in the claim transaction, so that the new vesting output would
  // stand in as the old lock's continuation and the old one walk free.
  let d = shard_a()
  let it = item(leaves_a(), 0)
  let old_lock = Input {
    output_reference: oref(50),
    output: vesting_output(lock_of(d, it), 3_000),
  }
  let tx = claim_tx(d, [it], d.claimable_at)
  claim(
    d,
    [it],
    Transaction {
      ..tx,
      inputs: [old_lock, ..tx.inputs],
      extra_signatories: [alice_key],
    },
  )
}

test claim_fails_beside_another_scripts_input() fail {
  let d = shard_a()
  let it = item(leaves_a(), 0)
  let tx = claim_tx(d, [it], d.claimable_at)
  claim(
    d,
    [it],
    Transaction { ..tx, inputs: [other_deployments_shard(d), ..tx.inputs] },
  )
}

test claim_passes_beside_a_key_input() {
  // The relayer's own wallet input, paying the fee.
  let d = shard_a()
  let it = item(leaves_a(), 0)
  let tx = claim_tx(d, [it], d.claimable_at)
  let wallet = Input {
    output_reference: oref(60),
    output: key_output(stranger_key, assets.from_lovelace(5_000_000)),
  }
  claim(d, [it], Transaction { ..tx, inputs: [wallet, ..tx.inputs] })
}

test claim_fails_when_engine_tokens_are_minted() fail {
  let d = shard_a()
  let it = item(leaves_a(), 0)
  let tx = claim_tx(d, [it], d.claimable_at)
  claim(
    d,
    [it],
    Transaction {
      ..tx,
      mint: assets.from_asset(own, shard_token_name(d.campaign), 1),
    },
  )
}

// --- Only genuine UTxOs can be spent ---

test a_shard_without_its_token_cannot_be_claimed() fail {
  // A copy of a shard's datum at the engine address, without the shard token.
  let d = shard_a()
  let it = item(leaves_a(), 0)
  let tx = claim_tx(d, [it], d.claimable_at)
  let copy = Input {
    output_reference: oref(3),
    output: Output {
      ..shard_output(d, d.remaining),
      value: reward(d.remaining),
    },
  }
  claim(d, [it], Transaction { ..tx, inputs: [copy] })
}

test a_campaign_without_its_nft_cannot_be_topped_up() fail {
  let c = the_campaign()
  let tx = top_up_tx(c, 5_000, 100, owner_key)
  let copy = Input {
    output_reference: oref(1),
    output: Output { ..campaign_output(c), value: reward(c.budget) },
  }
  top_up(c, 5_000, Transaction { ..tx, inputs: [copy] })
}

// --- Fees ---

test fee_cannot_be_the_campaigns_own_output() fail {
  // Settings names the campaign's own address as the fee address, and the
  // top-up points its fee at the continuation.
  let c = the_campaign()
  let settings = settings_of(
    EngineParams { ..default_params(), fee_address: address.from_script(own) },
  )
  let tx = Transaction {
    ..placeholder,
    inputs: [campaign_input(c)],
    reference_inputs: [settings],
    outputs: [campaign_output(CampaignDatum { ..c, budget: c.budget + 5_000 })],
    extra_signatories: [owner_key],
  }
  spend(
    Campaign(c),
    TopUp { cont_ix: 0, amount: 5_000, fee_ix: 0, bounty_amount: 0 },
    oref(1),
    tx,
  )
}

test top_up_fails_with_an_untagged_fee() fail {
  let c = the_campaign()
  let tx = top_up_tx(c, 5_000, 100, owner_key)
  expect [cont, _] = tx.outputs
  top_up(
    c,
    5_000,
    Transaction { ..tx, outputs: [cont, key_output(treasury_key, reward(100))] },
  )
}

test create_fails_with_an_untagged_fee() fail {
  let tx = create_tx(the_campaign(), 10_000, 200, False)
  expect [campaign, _] = tx.outputs
  create(
    Transaction {
      ..tx,
      outputs: [campaign, key_output(treasury_key, reward(200))],
    },
  )
}

// --- Creation refuses what could never work ---

fn create_under(c: CampaignDatum, params: EngineParams) -> Bool {
  let tx = create_tx(c, 10_000, 200, False)
  create(Transaction { ..tx, reference_inputs: [settings_of(params)] })
}

test create_with_the_shortest_window_settings_allow() {
  create_under(
    CampaignDatum { ..the_campaign(), window: 1 },
    EngineParams { ..default_params(), min_window: -day },
  )
}

test create_fails_with_a_window_of_zero() fail {
  // Settings would allow it; the engine does not: an epoch with no window
  // could never be vetoed.
  create_under(
    CampaignDatum { ..the_campaign(), window: 0 },
    EngineParams { ..default_params(), min_window: -day },
  )
}

test create_fails_with_a_malformed_owner() fail {
  create_under(
    CampaignDatum {
      ..the_campaign(),
      owner: address.from_verification_key(#"a0a0"),
    },
    default_params(),
  )
}

test create_fails_with_a_malformed_operator() fail {
  create_under(
    CampaignDatum { ..the_campaign(), operator: VerificationKey(#"b0b0") },
    default_params(),
  )
}

// ------------------------------------------------------------------------------
// Tests: bounties. Each rule is checked for a token reward and an ada reward.
// ------------------------------------------------------------------------------

const test_bounty = 8_000_000

/// Bounties of 8 ada for every two leaves, paid beside a token reward.
fn token_bounties() -> CampaignDatum {
  CampaignDatum {
    ..the_campaign(),
    bounty: test_bounty,
    bounty_batch: 2,
    bounty_budget: 100_000_000,
  }
}

/// The same bounties, held in the same lovelace as the reward.
fn ada_bounties() -> CampaignDatum {
  CampaignDatum {
    ..token_bounties(),
    reward_policy: assets.ada_policy_id,
    reward_name: assets.ada_asset_name,
  }
}

/// The output with `lovelace` taken out of it.
fn less_ada(out: Output, lovelace: Int) -> Output {
  Output {
    ..out,
    value: assets.add(
      out.value,
      assets.ada_policy_id,
      assets.ada_asset_name,
      -lovelace,
    ),
  }
}

/// The transaction with its first output replaced.
fn with_first(tx: Transaction, first: Output) -> Transaction {
  expect [_, ..rest] = tx.outputs
  Transaction { ..tx, outputs: [first, ..rest] }
}

/// The transaction with `lovelace` taken out of its first output.
fn skim(tx: Transaction, lovelace: Int) -> Transaction {
  expect [first, ..] = tx.outputs
  with_first(tx, less_ada(first, lovelace))
}

test shard_bounty_counts_full_and_partial_batches() {
  and {
    shard_bounty(8, 2, 1) == 8,
    shard_bounty(8, 2, 2) == 8,
    shard_bounty(8, 2, 3) == 16,
    shard_bounty(8, 1, 3) == 24,
    shard_bounty(8, 16, 2048) == 1_024,
    shard_bounty(8, 5_000, 2048) == 8,
    shard_bounty(0, 16, 2048) == 0,
  }
}

// --- Creation ---

/// Create `c` for the fee on its 10,000 budget alone: 200 units.
fn create_bounties(c: CampaignDatum) -> Bool {
  create(create_tx(c, c.budget, 200, False))
}

test create_with_bounties() {
  create_bounties(token_bounties())
}

test create_in_ada_with_bounties() {
  create_bounties(ada_bounties())
}

/// Create `c` holding exactly its budgets, less `missing` lovelace: the 2 ada
/// deposit of these fixtures is left out.
fn create_without_deposit(c: CampaignDatum, missing: Int) -> Bool {
  create(skim(create_tx(c, c.budget, 200, False), 2_000_000 + missing))
}

test create_holding_exactly_the_bounty_budget() {
  create_without_deposit(token_bounties(), 0)
}

test create_in_ada_holding_exactly_both_budgets() {
  create_without_deposit(ada_bounties(), 0)
}

test create_fails_when_the_bounty_budget_is_short() fail {
  create_without_deposit(token_bounties(), 1)
}

test create_in_ada_fails_when_the_budgets_overlap() fail {
  // One lovelace would count as both reward and bounty.
  create_without_deposit(ada_bounties(), 1)
}

test create_in_ada_with_bounties_still_charges_the_fee_on_the_budget() fail {
  // 199 lovelace reach the treasury: one short of 2% of the 10,000 budget.
  let c = ada_bounties()
  let tx = create_tx(c, c.budget, 200, False)
  expect [campaign, fee] = tx.outputs
  create(Transaction { ..tx, outputs: [campaign, less_ada(fee, 2_000_001)] })
}

test create_in_ada_with_bounties_pays_the_fee_on_the_budget_only() {
  // 200 lovelace reach the treasury, though the campaign also holds 100 ada
  // of bounties.
  let c = ada_bounties()
  let tx = create_tx(c, c.budget, 200, False)
  expect [campaign, fee] = tx.outputs
  create(Transaction { ..tx, outputs: [campaign, less_ada(fee, 2_000_000)] })
}

test create_fails_with_a_negative_bounty() fail {
  create_bounties(CampaignDatum { ..token_bounties(), bounty: -1 })
}

test create_with_a_bounty_of_zero() {
  create_bounties(CampaignDatum { ..token_bounties(), bounty: 0 })
}

test create_fails_with_a_batch_of_zero() fail {
  create_bounties(CampaignDatum { ..token_bounties(), bounty_batch: 0 })
}

test create_fails_with_a_negative_batch() fail {
  create_bounties(CampaignDatum { ..token_bounties(), bounty_batch: -2 })
}

test create_fails_with_a_negative_bounty_budget() fail {
  create_bounties(CampaignDatum { ..token_bounties(), bounty_budget: -1 })
}

test create_in_ada_fails_with_a_negative_bounty_budget() fail {
  create_bounties(CampaignDatum { ..ada_bounties(), bounty_budget: -1 })
}

// --- Top-up ---

/// Top up by the two amounts, paying `fee` from the owner.
fn top_up_bounties(
  c: CampaignDatum,
  amount: Int,
  bounty_amount: Int,
  fee: Int,
) -> Bool {
  top_up_both(
    c,
    amount,
    bounty_amount,
    top_up_both_tx(c, amount, bounty_amount, fee, owner_key),
  )
}

/// Top up bounties alone, with no fee output at all.
fn top_up_bounties_only(c: CampaignDatum, short: Int) -> Bool {
  let tx = top_up_both_tx(c, 0, 5_000_000, 0, owner_key)
  expect [cont, _] = tx.outputs
  top_up_both(
    c,
    0,
    5_000_000,
    Transaction { ..tx, outputs: [less_ada(cont, short)] },
  )
}

test top_up_bounties_without_a_fee() {
  top_up_bounties_only(token_bounties(), 0)
}

test top_up_bounties_without_a_fee_in_ada() {
  top_up_bounties_only(ada_bounties(), 0)
}

test top_up_fails_when_the_bounty_is_short() fail {
  top_up_bounties_only(token_bounties(), 1)
}

test top_up_in_ada_fails_when_the_bounty_is_short() fail {
  top_up_bounties_only(ada_bounties(), 1)
}

test top_up_both_budgets() {
  top_up_bounties(token_bounties(), 5_000, 5_000_000, 100)
}

test top_up_both_budgets_in_ada() {
  top_up_bounties(ada_bounties(), 5_000, 5_000_000, 100)
}

test top_up_both_still_charges_the_fee_on_the_reward() fail {
  top_up_bounties(token_bounties(), 5_000, 5_000_000, 99)
}

test top_up_both_in_ada_fails_when_either_amount_is_missing() fail {
  let c = ada_bounties()
  top_up_both(
    c,
    5_000,
    5_000_000,
    skim(top_up_both_tx(c, 5_000, 5_000_000, 100, owner_key), 5_000),
  )
}

test top_up_fails_with_two_zero_amounts() fail {
  top_up_bounties(token_bounties(), 0, 0, 0)
}

test top_up_cannot_turn_bounties_into_rewards() fail {
  // One more lovelace goes in, and the fee is even paid.
  top_up_bounties(ada_bounties(), 5_000, -4_999, 100)
}

test top_up_cannot_take_bounties_out_beside_a_token_reward() fail {
  top_up_bounties(token_bounties(), 5_000, -4_999, 100)
}

test top_up_cannot_turn_rewards_into_bounties() fail {
  top_up_bounties(ada_bounties(), -4_999, 5_000, 0)
}

test top_up_cannot_take_rewards_out_beside_a_bounty() fail {
  top_up_bounties(token_bounties(), -5_000, 5_000_000, 0)
}

test bounty_money_cannot_be_recorded_as_reward() fail {
  // The redeemer says 5,000 lovelace of bounty, which owes no fee; the datum
  // adds them to the reward budget.
  let c = ada_bounties()
  top_up_both(c, 0, 5_000, top_up_both_tx(c, 5_000, 0, 0, owner_key))
}

test stranger_cannot_top_up_bounties() fail {
  let c = token_bounties()
  top_up_both(c, 0, 5_000_000, top_up_both_tx(c, 0, 5_000_000, 0, stranger_key))
}

/// Top up bounties, with the continuation stating `next` instead.
fn top_up_stating(next: CampaignDatum) -> Bool {
  let c = token_bounties()
  let tx = top_up_both_tx(c, 0, 5_000_000, 0, owner_key)
  expect [cont, ..] = tx.outputs
  top_up_both(
    c,
    0,
    5_000_000,
    with_first(tx, Output { ..cont, datum: inline(Campaign(next)) }),
  )
}

test top_up_stating_helper_accepts_the_exact_datum() {
  top_up_stating(
    CampaignDatum { ..token_bounties(), bounty_budget: 105_000_000 },
  )
}

test top_up_cannot_change_the_bounty() fail {
  top_up_stating(
    CampaignDatum {
      ..token_bounties(),
      bounty_budget: 105_000_000,
      bounty: test_bounty + 1,
    },
  )
}

test top_up_cannot_change_the_batch() fail {
  top_up_stating(
    CampaignDatum {
      ..token_bounties(),
      bounty_budget: 105_000_000,
      bounty_batch: 1,
    },
  )
}

// --- Posting: shard A has 3 leaves (two batches), shard B has 2 (one) ---

fn post_bounties(c: CampaignDatum) -> Bool {
  post(c, two_specs(), post_tx(c, two_specs()))
}

test post_funds_each_shards_bounties() {
  let c = token_bounties()
  expect [cont, a, b] = post_tx(c, two_specs()).outputs
  and {
    post_bounties(c),
    assets.lovelace_of(cont.value) == 2_000_000 + 76_000_000,
    assets.lovelace_of(a.value) == 2_000_000 + 16_000_000,
    assets.lovelace_of(b.value) == 2_000_000 + 8_000_000,
  }
}

test post_funds_each_shards_bounties_in_ada() {
  post_bounties(ada_bounties())
}

test post_with_exactly_the_bounties_needed() {
  post_bounties(CampaignDatum { ..token_bounties(), bounty_budget: 24_000_000 })
}

test post_fails_beyond_the_bounty_budget() fail {
  post_bounties(CampaignDatum { ..token_bounties(), bounty_budget: 23_999_999 })
}

test post_in_ada_fails_beyond_the_bounty_budget() fail {
  // The campaign's 1,000 unallocated reward and its deposit cannot stand in.
  post_bounties(CampaignDatum { ..ada_bounties(), bounty_budget: 23_999_999 })
}

/// Post with `missing` lovelace taken out of the campaign's continuation and
/// out of the first shard.
fn post_short(c: CampaignDatum, from_campaign: Int, from_shard: Int) -> Bool {
  let tx = post_tx(c, two_specs())
  expect [cont, a, b] = tx.outputs
  post(
    c,
    two_specs(),
    Transaction {
      ..tx,
      outputs: [less_ada(cont, from_campaign), less_ada(a, from_shard), b],
    },
  )
}

test post_with_a_shard_holding_exactly_its_bounties() {
  post_short(token_bounties(), 0, 2_000_000)
}

test post_in_ada_with_a_shard_holding_exactly_its_funds() {
  post_short(ada_bounties(), 0, 2_000_000)
}

test post_fails_when_a_shards_bounties_are_short() fail {
  post_short(token_bounties(), 0, 2_000_001)
}

test post_in_ada_fails_when_a_shards_bounties_are_short() fail {
  post_short(ada_bounties(), 0, 2_000_001)
}

test post_cannot_skim_the_bounty_budget() fail {
  post_short(token_bounties(), 1, 0)
}

test post_in_ada_cannot_skim_the_bounty_budget() fail {
  post_short(ada_bounties(), 1, 0)
}

/// Post one shard (A), stating the given bounty budget and shard datum, with
/// values that match what the two datums say.
fn post_stating(
  bounty_budget: Int,
  change: fn(ShardDatum) -> ShardDatum,
) -> Bool {
  let c = token_bounties()
  let specs = [spec_of(leaves_a())]
  let tx = post_tx(c, specs)
  let d = shard_of(c, 0, spec_of(leaves_a()), post_hi + c.window)
  let next = CampaignDatum { ..c, budget: 4_000, next_epoch: 1, bounty_budget }
  post(
    c,
    specs,
    Transaction {
      ..tx,
      outputs: [campaign_output(next), shard_output(change(d), 6_000)],
    },
  )
}

test post_stating_helper_accepts_the_exact_datums() {
  post_stating(84_000_000, fn(d) { d })
}

test post_fails_when_the_bounty_budget_is_not_lowered() fail {
  post_stating(100_000_000, fn(d) { d })
}

test post_fails_when_the_bounty_budget_is_lowered_too_far() fail {
  post_stating(83_999_999, fn(d) { d })
}

test post_fails_with_too_few_bounties_in_the_shard() fail {
  post_stating(84_000_000, fn(d) { ShardDatum { ..d, bounty_left: 8_000_000 } })
}

test post_fails_with_too_many_bounties_in_the_shard() fail {
  post_stating(
    84_000_000,
    fn(d) { ShardDatum { ..d, bounty_left: 24_000_000 } },
  )
}

test post_fails_with_another_bounty_in_the_shard() fail {
  post_stating(84_000_000, fn(d) { ShardDatum { ..d, bounty: 16_000_000 } })
}

test post_fails_with_another_batch_in_the_shard() fail {
  post_stating(84_000_000, fn(d) { ShardDatum { ..d, bounty_batch: 1 } })
}

// --- Claiming ---

/// Shard A of `c`: three leaves, so two bounties of 8 ada.
fn bounty_shard(c: CampaignDatum) -> ShardDatum {
  shard_of(c, 0, spec_of(leaves_a()), post_hi + 2 * hour)
}

fn items_a(positions: List<Int>) -> List<ClaimItem> {
  list.map(positions, fn(position) { item(leaves_a(), position) })
}

/// Claim `positions` of shard A from `d`. The claimer takes `extra` lovelace
/// more than the fixture's continuation allows (less, when negative).
fn claim_taking(d: ShardDatum, positions: List<Int>, extra: Int) -> Bool {
  let items = items_a(positions)
  claim(d, items, skim(claim_tx(d, items, d.claimable_at), extra))
}

/// Claim `positions` with the continuation stating `bounty_left`, and holding
/// what that datum says.
fn claim_stating(d: ShardDatum, positions: List<Int>, bounty_left: Int) -> Bool {
  let items = items_a(positions)
  let next = ShardDatum { ..after_claims(d, items), bounty_left }
  claim(
    d,
    items,
    with_first(
      claim_tx(d, items, d.claimable_at),
      shard_output(next, next.remaining),
    ),
  )
}

test a_full_batch_takes_the_bounty() {
  let d = bounty_shard(token_bounties())
  and {
    claim_taking(d, [0, 1], 0),
    claim_stating(d, [0, 1], 8_000_000),
  }
}

test a_full_batch_takes_the_bounty_in_ada() {
  let d = bounty_shard(ada_bounties())
  and {
    claim_taking(d, [0, 1], 0),
    claim_stating(d, [0, 1], 8_000_000),
  }
}

test a_full_batch_cannot_take_more_than_the_bounty() fail {
  claim_taking(bounty_shard(token_bounties()), [0, 1], 1)
}

test a_full_batch_in_ada_cannot_take_more_than_the_bounty() fail {
  claim_taking(bounty_shard(ada_bounties()), [0, 1], 1)
}

test a_short_batch_is_valid_and_takes_nothing() {
  let d = bounty_shard(token_bounties())
  claim_taking(d, [0], 0) && claim_stating(d, [0], 16_000_000)
}

test a_short_batch_is_valid_and_takes_nothing_in_ada() {
  let d = bounty_shard(ada_bounties())
  claim_taking(d, [0], 0) && claim_stating(d, [0], 16_000_000)
}

test a_short_batch_cannot_take_a_lovelace() fail {
  claim_taking(bounty_shard(token_bounties()), [0], 1)
}

test a_short_batch_in_ada_cannot_take_a_lovelace() fail {
  claim_taking(bounty_shard(ada_bounties()), [0], 1)
}

test a_short_batch_cannot_lower_the_bounties_left() fail {
  claim_stating(bounty_shard(token_bounties()), [0], 8_000_000)
}

test a_short_batch_in_ada_cannot_lower_the_bounties_left() fail {
  claim_stating(bounty_shard(ada_bounties()), [0], 8_000_000)
}

/// Shard A with leaves 0 and 1 paid in one batch: one leaf and one bounty left.
fn nearly_finished(c: CampaignDatum) -> ShardDatum {
  after_claims(bounty_shard(c), items_a([0, 1]))
}

test the_claim_that_finishes_a_shard_takes_the_bounty() {
  let d = nearly_finished(token_bounties())
  and {
    d.bounty_left == 8_000_000,
    claim_taking(d, [2], 0),
    claim_stating(d, [2], 0),
  }
}

test the_claim_that_finishes_a_shard_takes_the_bounty_in_ada() {
  let d = nearly_finished(ada_bounties())
  claim_taking(d, [2], 0) && claim_stating(d, [2], 0)
}

test the_finishing_claim_cannot_take_more() fail {
  claim_taking(nearly_finished(token_bounties()), [2], 1)
}

test the_finishing_claim_in_ada_cannot_take_more() fail {
  claim_taking(nearly_finished(ada_bounties()), [2], 1)
}

test a_batch_that_also_finishes_the_shard_takes_one_bounty() {
  let d = bounty_shard(token_bounties())
  claim_taking(d, [0, 1, 2], 0) && claim_stating(d, [0, 1, 2], 8_000_000)
}

test a_batch_that_also_finishes_the_shard_cannot_take_two() fail {
  claim_stating(bounty_shard(token_bounties()), [0, 1, 2], 0)
}

test a_batch_in_ada_that_also_finishes_the_shard_cannot_take_two() fail {
  claim_stating(bounty_shard(ada_bounties()), [0, 1, 2], 0)
}

test a_qualifying_claimer_may_leave_the_bounty_in_the_shard() {
  // Declined: the datum falls, the lovelace stays until a reclaim returns
  // it to the funder.
  let token = bounty_shard(token_bounties())
  let ada = bounty_shard(ada_bounties())
  and {
    claim_taking(token, [0, 1], -test_bounty),
    claim_taking(ada, [0, 1], -test_bounty),
    // Or take a part of it.
    claim_taking(token, [0, 1], -1),
  }
}

test a_declined_bounty_must_still_be_recorded() fail {
  // Otherwise it would depend on the claimer, not on the claim, what the next
  // shard datum is.
  claim_stating(bounty_shard(token_bounties()), [0, 1], 16_000_000)
}

test a_declined_bounty_cannot_be_taken_later() fail {
  // The shard still holds the 8 ada of a declined bounty. A short batch next
  // tries to collect them. The next claim is leaf 2 of a shard with leaf 0
  // still open, so it earns nothing.
  let d = ShardDatum {
    ..after_claims(bounty_shard(token_bounties()), items_a([1])),
    bounty_left: 8_000_000,
  }
  let items = items_a([2])
  let tx = claim_tx(d, items, d.claimable_at)
  expect [input] = tx.inputs
  let kept = Input { ..input, output: less_ada(input.output, -test_bounty) }
  claim(d, items, Transaction { ..tx, inputs: [kept] })
}

test a_shard_out_of_bounties_still_pays_rewards() {
  // Posting funds every bounty a shard can owe, so this takes a shard the
  // engine never makes. A reward is paid all the same.
  let token = ShardDatum { ..bounty_shard(token_bounties()), bounty_left: 0 }
  let ada = ShardDatum {
    ..bounty_shard(ada_bounties()),
    bounty_left: test_bounty - 1,
  }
  and {
    claim_taking(token, [0, 1], 0),
    claim_stating(token, [0, 1], 0),
    claim_taking(ada, [0, 1], 0),
    claim_stating(ada, [0, 1], test_bounty - 1),
  }
}

test a_bounty_the_shard_cannot_cover_is_not_taken_in_part() fail {
  claim_taking(
    ShardDatum {
      ..bounty_shard(token_bounties()),
      bounty_left: test_bounty - 1,
    },
    [0, 1],
    1,
  )
}

test a_bounty_is_never_paid_out_of_an_ada_reward() fail {
  // A shard the engine never makes: its datum promises two bounties and it
  // holds one. Taking that one would leave the last leaf's 1,000 lovelace to
  // stand in for the second bounty.
  let d = bounty_shard(ada_bounties())
  let items = items_a([0, 1])
  let tx = claim_tx(d, items, d.claimable_at)
  expect [input] = tx.inputs
  let bare = Input { ..input, output: less_ada(input.output, 10_000_000) }
  claim(d, items, skim(Transaction { ..tx, inputs: [bare] }, 10_000_000))
}

test a_claim_in_ada_works_down_to_the_last_lovelace() {
  // A shard without any deposit: rewards and bounties account for all of it.
  let d = bounty_shard(ada_bounties())
  let items = items_a([0, 1])
  let tx = claim_tx(d, items, d.claimable_at)
  expect [input] = tx.inputs
  let bare = Input { ..input, output: less_ada(input.output, 2_000_000) }
  claim(d, items, skim(Transaction { ..tx, inputs: [bare] }, 2_000_000))
}

/// Claim leaf 2 twice in one batch. The continuation states the bitmap that
/// adding the leaf's bit twice would give (0x20 + 0x20), so only the check that
/// the bit is still clear stands in the way.
fn claim_leaf_2_twice(d: ShardDatum) -> Bool {
  let items = items_a([2, 2])
  let next = ShardDatum { ..after_claims(d, items), claimed: #"40" }
  claim(
    d,
    items,
    with_first(
      claim_tx(d, items, d.claimable_at),
      shard_output(next, next.remaining),
    ),
  )
}

test a_leaf_listed_twice_does_not_fill_a_batch() fail {
  claim_leaf_2_twice(bounty_shard(token_bounties()))
}

test a_leaf_listed_twice_does_not_fill_a_batch_in_ada() fail {
  claim_leaf_2_twice(bounty_shard(ada_bounties()))
}

test a_leaf_of_zero_does_not_fill_a_batch() fail {
  // The operator's own tree holds a leaf worth nothing.
  let leaves = [
    merkle.Leaf {
      index: 0,
      beneficiary: VerificationKey(alice_key),
      amount: 3_000,
    },
    merkle.Leaf { index: 1, beneficiary: VerificationKey(bob_key), amount: 0 },
    merkle.Leaf {
      index: 2,
      beneficiary: VerificationKey(bob_key),
      amount: 2_000,
    },
  ]
  let d = shard_of(token_bounties(), 0, spec_of(leaves), post_hi + 2 * hour)
  let items = [item(leaves, 0), item(leaves, 1)]
  claim(d, items, claim_tx(d, items, d.claimable_at))
}

test a_claim_with_a_bounty_still_refuses_other_scripts() fail {
  let d = bounty_shard(token_bounties())
  let items = items_a([0, 1])
  let tx = claim_tx(d, items, d.claimable_at)
  claim(
    d,
    items,
    Transaction { ..tx, inputs: [other_deployments_shard(d), ..tx.inputs] },
  )
}

test a_bounty_of_zero_changes_nothing() {
  let d = bounty_shard(CampaignDatum { ..token_bounties(), bounty: 0 })
  and {
    d.bounty_left == 0,
    claim_taking(d, [0, 1], 0),
    claim_stating(d, [0, 1], 0),
  }
}

test a_bounty_of_zero_pays_nothing() fail {
  claim_taking(
    bounty_shard(CampaignDatum { ..token_bounties(), bounty: 0 }),
    [0, 1],
    1,
  )
}

// --- Several shards in one claim ---

/// Claim from shards A and B of `c` at once. The claimer takes `extra_a` and
/// `extra_b` lovelace more than each fixture continuation allows.
fn claim_two(
  c: CampaignDatum,
  positions_a: List<Int>,
  positions_b: List<Int>,
  extra_a: Int,
  extra_b: Int,
) -> Bool {
  let a = bounty_shard(c)
  let b = shard_of(c, 1, spec_of(leaves_b()), post_hi + 2 * hour)
  let a_items = items_a(positions_a)
  let b_items = list.map(
    positions_b,
    fn(position) { item(leaves_b(), position) },
  )
  let a_tx = skim(claim_tx(a, a_items, a.claimable_at), extra_a)
  let b_tx = skim(claim_tx(b, b_items, b.claimable_at), extra_b)
  let tx = Transaction {
    ..a_tx,
    inputs: [shard_input(a, 3), shard_input(b, 4)],
    outputs: list.concat(a_tx.outputs, b_tx.outputs),
  }
  and {
    spend(Shard(a), Claim { cont_ix: 0, claims: a_items }, oref(3), tx),
    spend(
      Shard(b),
      Claim { cont_ix: list.length(a_tx.outputs), claims: b_items },
      oref(4),
      tx,
    ),
  }
}

test two_shards_each_pay_their_own_bounty() {
  claim_two(token_bounties(), [0, 1], [0, 1], 0, 0) && claim_two(
    ada_bounties(),
    [0, 1],
    [0, 1],
    0,
    0,
  )
}

test two_short_batches_in_one_transaction_are_valid() {
  claim_two(token_bounties(), [0], [0], 0, 0) && claim_two(
    ada_bounties(),
    [0],
    [0],
    0,
    0,
  )
}

test two_short_batches_do_not_add_up_to_a_bounty() fail {
  claim_two(token_bounties(), [0], [0], test_bounty, 0)
}

test two_short_batches_in_ada_do_not_add_up_to_a_bounty() fail {
  claim_two(ada_bounties(), [0], [0], 0, test_bounty)
}

test one_shards_batch_does_not_qualify_another() fail {
  claim_two(token_bounties(), [0, 1, 2], [0], 0, 1)
}

test one_shards_surplus_cannot_cover_another() fail {
  // A leaves its own bounty in place, B takes two.
  claim_two(token_bounties(), [0, 1], [0, 1], -test_bounty, test_bounty)
}

// --- Veto, reclaim and close return the bounties ---

/// Veto shard A, with `short` lovelace missing from the refund.
fn veto_short(c: CampaignDatum, short: Int) -> Bool {
  let d = bounty_shard(c)
  veto(
    d,
    skim(
      refund_tx(d, d.remaining, post_hi, d.claimable_at, guardian_key),
      short,
    ),
  )
}

test veto_returns_the_bounties() {
  veto_short(token_bounties(), 0) && veto_short(ada_bounties(), 0)
}

test veto_fails_when_the_bounties_are_short() fail {
  veto_short(token_bounties(), 1)
}

test veto_in_ada_fails_when_the_bounties_are_short() fail {
  veto_short(ada_bounties(), 1)
}

/// Reclaim shard A after its first batch, with `short` lovelace missing.
fn reclaim_short(c: CampaignDatum, short: Int) -> Bool {
  let d = nearly_finished(c)
  reclaim(
    d,
    skim(
      refund_tx(
        d,
        d.remaining,
        d.claim_deadline,
        d.claim_deadline + hour,
        stranger_key,
      ),
      short,
    ),
  )
}

test reclaim_returns_the_unspent_bounties() {
  reclaim_short(token_bounties(), 0) && reclaim_short(ada_bounties(), 0)
}

test reclaim_fails_when_the_bounties_are_short() fail {
  reclaim_short(token_bounties(), 1)
}

test reclaim_in_ada_fails_when_the_bounties_are_short() fail {
  reclaim_short(ada_bounties(), 1)
}

test close_returns_the_bounty_budget() {
  let token = token_bounties()
  let ada = ada_bounties()
  close(token, close_tx(token, owner_key)) && close(
    ada,
    close_tx(ada, owner_key),
  )
}

test close_fails_when_the_bounty_budget_is_short() fail {
  let c = token_bounties()
  close(c, skim(close_tx(c, owner_key), 1))
}

test close_in_ada_fails_when_the_bounty_budget_is_short() fail {
  let c = ada_bounties()
  close(c, skim(close_tx(c, owner_key), 1))
}

// --- Property: a shard's claims never take more than its bounties ---

/// A random shard, its batch size, the claim each leaf belongs to, and
/// whether the reward is ada.
type Run {
  leaves: List<merkle.Leaf>,
  batch: Int,
  groups: List<Int>,
  /// Claims after this one never happen.
  last: Int,
  in_ada: Bool,
  min_leaf: Int,
}

fn any_run() -> Fuzzer<Run> {
  let leaves <- fuzz.and_then(merkle.any_leaves(10))
  let n = list.length(leaves)
  fuzz.map5(
    fuzz.int_between(1, 5),
    fuzz.list_between(fuzz.int_between(0, 5), n, n),
    fuzz.int_between(2, 5),
    fuzz.bool(),
    // Amounts run from 1 to 10^12: from every leaf counting to almost none.
    fuzz.int_between(1, 1_000_000_000_000),
    fn(batch, groups, last, in_ada, min_leaf) {
      Run { leaves, batch, groups, last, in_ada, min_leaf }
    },
  )
}

/// Submit claims `k` to `last` in turn. Each must pass, and must fail when it
/// takes one lovelace more. Returns the final shard, the bounties taken
/// (measured in lovelace leaving the shard), and whether all went as expected.
fn run_claims(
  run: Run,
  k: Int,
  d: ShardDatum,
  taken: Int,
  ok: Bool,
) -> (ShardDatum, Int, Bool) {
  if k > run.last {
    (d, taken, ok)
  } else {
    let items = list.indexed_map(run.groups, fn(i, group) { (i, group) })
      |> list.filter(fn(entry) { entry.2nd == k })
      |> list.map(fn(entry) { item(run.leaves, entry.1st) })
    when items is {
      [] -> run_claims(run, k + 1, d, taken, ok)
      _ -> {
        let tx = claim_tx(d, items, d.claimable_at)
        expect [input] = tx.inputs
        expect [cont, ..] = tx.outputs
        let next = after_claims(d, items)
        let left_shard = assets.lovelace_of(input.output.value) - assets.lovelace_of(
          cont.value,
        )
        let bounty = if run.in_ada {
          left_shard - ( d.remaining - next.remaining )
        } else {
          left_shard
        }
        // Posting funded enough: a claim that earns a bounty gets it.
        let counted = list.count(items, fn(it) { it.amount >= run.min_leaf })
        let earned = or {
          next.remaining == 0 && counted > 0,
          counted >= run.batch,
        }
        run_claims(run, k + 1, next, taken + bounty, and {
            ok,
            claim(d, items, tx),
            !claim(d, items, skim(tx, 1)),
            earned == ( bounty == test_bounty ),
            earned || bounty == 0,
          })
      }
    }
  }
}

test prop_no_sequence_of_claims_takes_more_than_the_shards_bounties(
  run via any_run(),
) {
  let c = if run.in_ada {
    ada_bounties()
  } else {
    token_bounties()
  }
  let d = shard_of(
    CampaignDatum { ..c, bounty_batch: run.batch, min_leaf: run.min_leaf },
    0,
    spec_of(run.leaves),
    post_hi + 2 * hour,
  )
  let (end, taken, ok) = run_claims(run, 0, d, 0, True)
  and {
    ok,
    taken <= d.bounty_left,
    end.bounty_left == d.bounty_left - taken,
    end.bounty_left >= 0,
    end.remaining >= 0,
  }
}

// ------------------------------------------------------------------------------
// Measurements: claims with a bounty from a full shard of 2,048 leaves, so
// proofs of 11 steps. The transactions are constants, built at compile time:
// what `aiken check` reports for these tests is the claim's own cost.
// ------------------------------------------------------------------------------

const full_leaves: List<merkle.Leaf> =
  list.map(
    list.range(0, max_leaves - 1),
    fn(i) {
      merkle.Leaf {
        index: i,
        beneficiary: VerificationKey(
          blake2b_224(bytearray.from_int_big_endian(i, 4)),
        ),
        amount: 1_000_000 + i,
      }
    },
  )

const full_spec: ShardSpec = spec_of(full_leaves)

const full_level: List<(ByteArray, Int)> = merkle.leaf_level(full_leaves)

/// A claim as the script receives it: the datum and redeemer still raw.
type Measured {
  datum: Data,
  redeemer: Data,
  tx: Transaction,
}

/// The first claim on a full shard of `c`, for its first `n` leaves. The
/// submitter's wallet pays in and takes change, as in a real transaction.
fn measured_claim(c: CampaignDatum, n: Int) -> Measured {
  let d = shard_of(
    CampaignDatum {
      ..c,
      bounty: 30_000_000,
      bounty_batch: 16,
      min_leaf: 1_000_000,
    },
    0,
    full_spec,
    post_hi + 2 * hour,
  )
  let items = list.take(full_leaves, n)
    |> list.map(
        fn(leaf) {
          ClaimItem {
            index: leaf.index,
            beneficiary: leaf.beneficiary,
            amount: leaf.amount,
            proof: merkle.proof_of(full_level, leaf.index),
          }
        },
      )
  let tx = claim_tx(d, items, d.claimable_at)
  let wallet = key_output(stranger_key, assets.from_lovelace(100_000_000))
  Measured {
    datum: Shard(d),
    redeemer: Claim { cont_ix: 0, claims: items },
    tx: Transaction {
      ..tx,
      inputs: list.push(
        tx.inputs,
        Input { output_reference: oref(2), output: wallet },
      ),
      outputs: list.concat(tx.outputs, [wallet]),
      fee: 1_500_000,
      extra_signatories: [stranger_key],
    },
  }
}

fn run_measured(m: Measured) -> Bool {
  expect datum: EngineDatum = m.datum
  expect redeemer: SpendAction = m.redeemer
  spend(datum, redeemer, oref(3), m.tx)
}

const token_claim_of_16: Measured = measured_claim(token_bounties(), 16)

const ada_claim_of_16: Measured = measured_claim(ada_bounties(), 16)

test measure_16_leaves_of_a_full_shard() {
  run_measured(token_claim_of_16)
}

test measure_16_leaves_of_a_full_shard_in_ada() {
  run_measured(ada_claim_of_16)
}

// ------------------------------------------------------------------------------
// Tests: a second review, by an AI agent. Exploits it showed are now refused or
// earn nothing; what the engine does not prevent says so in its name.
// ------------------------------------------------------------------------------

fn mint_other(redeemer: MintAction, tx: Transaction) -> Bool {
  engine.mint(
    test_settings_policy,
    test_settings_name,
    other_vesting,
    redeemer,
    other_engine,
    tx,
  )
}

/// One seed creates a campaign in two deployments. The second deployment's fee
/// is output `fee_ix`; output 3 is a fee of its own.
fn create_in_two_deployments(fee_ix: Int) -> Bool {
  let c = the_campaign()
  let tx = create_tx(c, 10_000, 200, False)
  expect [campaign, fee] = tx.outputs
  let twin = Output {
    ..campaign,
    address: address.from_script(other_engine),
    value: reward(10_000) |> assets.add(other_engine, nft_name(c.id), 1),
  }
  let both = Transaction {
    ..tx,
    outputs: [
      campaign,
      fee,
      twin,
      fee_tagged(key_output(treasury_key, reward(200)), other_engine, oref(7)),
    ],
    mint: tx.mint |> assets.add(other_engine, nft_name(c.id), 1),
  }
  create(both) && mint_other(
    CreateCampaign { seed: oref(7), out_ix: 2, fee_ix },
    both,
  )
}

test review_two_creations_pay_a_fee_each() {
  create_in_two_deployments(3)
}

test review_one_fee_cannot_pay_for_two_creations() fail {
  create_in_two_deployments(1)
}

/// Post an epoch whose claims stay open for `period` before the deadline.
fn post_with_claim_period(period: Int) -> Bool {
  let c = the_campaign()
  let late = CampaignDatum { ..c, claim_deadline: post_hi + c.window + period }
  post(late, two_specs(), post_tx(late, two_specs()))
}

test review_cannot_post_one_ms_before_the_deadline() fail {
  post_with_claim_period(1)
}

test post_with_a_claim_period_of_one_window() {
  post_with_claim_period(2 * hour)
}

test post_fails_with_a_claim_period_shorter_than_the_window() fail {
  post_with_claim_period(2 * hour - 1)
}

/// Create with other times. The creation's upper bound is `hour`.
fn create_timed(c: CampaignDatum) -> Bool {
  create(create_tx(c, 10_000, 200, False))
}

test review_cannot_create_with_a_deadline_that_never_comes() fail {
  create_timed(
    CampaignDatum {
      ..the_campaign(),
      claim_deadline: 1_000_000_000_000_000_000_000_000_000_000,
      vest_duration: 1_000_000_000_000_000_000_000_000_000_000,
    },
  )
}

test create_with_every_time_at_its_cap() {
  create_timed(
    CampaignDatum {
      ..the_campaign(),
      window: max_window,
      vest_duration: max_vest_duration,
      recovery_grace: max_recovery_grace,
      claim_deadline: hour + max_campaign_length,
    },
  )
}

test create_fails_with_a_claim_deadline_past_its_cap() fail {
  create_timed(
    CampaignDatum {
      ..the_campaign(),
      claim_deadline: hour + max_campaign_length + 1,
    },
  )
}

test create_fails_with_a_window_past_its_cap() fail {
  create_timed(
    CampaignDatum {
      ..the_campaign(),
      window: max_window + 1,
      claim_deadline: hour + max_campaign_length,
    },
  )
}

test create_fails_with_a_vest_duration_past_its_cap() fail {
  create_timed(
    CampaignDatum { ..the_campaign(), vest_duration: max_vest_duration + 1 },
  )
}

test create_fails_with_a_recovery_grace_past_its_cap() fail {
  create_timed(
    CampaignDatum { ..the_campaign(), recovery_grace: max_recovery_grace + 1 },
  )
}

test create_with_just_room_for_one_epoch() {
  // Two windows of 2 hours after the upper bound, and a millisecond.
  create_timed(CampaignDatum { ..the_campaign(), claim_deadline: 5 * hour + 1 })
}

test create_fails_without_room_for_one_epoch() fail {
  create_timed(CampaignDatum { ..the_campaign(), claim_deadline: 5 * hour })
}

/// Create a campaign whose output carries the given stake credential.
fn create_staked(stake_credential: Option<address.StakeCredential>) -> Bool {
  let c = the_campaign()
  let tx = create_tx(c, 10_000, 200, False)
  expect [campaign, fee] = tx.outputs
  let staked = Output {
    ..campaign,
    address: Address { payment_credential: Script(own), stake_credential },
  }
  create(Transaction { ..tx, outputs: [staked, fee] })
}

test create_at_a_staked_address() {
  create_staked(Some(Inline(VerificationKey(owner_key))))
}

test review_cannot_create_at_a_pointer_address() fail {
  create_staked(
    Some(
      address.Pointer {
        slot_number: 1,
        transaction_index: 2,
        certificate_index: 3,
      },
    ),
  )
}

test create_fails_at_a_malformed_stake_address() fail {
  create_staked(Some(Inline(VerificationKey(#"a0a0"))))
}

// Output-index overlap: one vesting output, every pair of indices.
test review_no_index_pair_shares_a_vesting_output(
  ixs via fuzz.both(fuzz.int_between(-2, 5), fuzz.int_between(-2, 5)),
) fail {
  let (ia, ib) = ixs
  let a = shard_a()
  let b = ShardDatum { ..a, shard: 1 }
  let items = [item(leaves_a(), 0)]
  let an = after_claims(a, items)
  let bn = after_claims(b, items)
  let tx = Transaction {
    ..placeholder,
    inputs: [shard_input(a, 3), shard_input(b, 4)],
    outputs: [
      shard_output(bn, bn.remaining),
      shard_output(an, an.remaining),
      vesting_output(lock_of(a, item(leaves_a(), 0)), 3_000),
      shard_output(bn, bn.remaining),
      shard_output(an, an.remaining),
    ],
    validity_range: interval.between(a.claimable_at, a.claimable_at + hour),
  }
  spend(Shard(a), Claim { cont_ix: ia, claims: items }, oref(3), tx) && spend(
    Shard(b),
    Claim { cont_ix: ib, claims: items },
    oref(4),
    tx,
  )
}

// Second preimage: an inner node offered as a leaf / a forged sibling step.
test review_inner_node_is_not_a_leaf() fail {
  let d = shard_a()
  let level = merkle.next_level(merkle.leaf_level(leaves_a()))
  expect [(h, s), ..] = level
  let it = ClaimItem {
    index: 0,
    beneficiary: VerificationKey(bytearray.take(h, 28)),
    amount: s,
    proof: merkle.proof_of(level, 0),
  }
  claim(d, [it], claim_tx(d, [it], d.claimable_at))
}

// Two engine actions that must not combine: claim one shard, reclaim another.
test review_claim_cannot_share_with_reclaim() fail {
  let a = shard_a()
  let b = ShardDatum { ..a, shard: 1 }
  let items = [item(leaves_a(), 0)]
  let ctx = claim_tx(a, items, a.claim_deadline)
  let tx = Transaction {
    ..ctx,
    inputs: [shard_input(a, 3), shard_input(b, 4)],
    outputs: list.concat(
      ctx.outputs,
      [tagged(key_output(owner_key, reward(6_000)), oref(4))],
    ),
    mint: assets.from_asset(own, shard_token_name(a.campaign), -1),
  }
  spend(Shard(a), Claim { cont_ix: 0, claims: items }, oref(3), tx) && spend(
    Shard(b),
    Reclaim { out_ix: 2 },
    oref(4),
    tx,
  )
}

// Honest edges.
test review_honest_claim_after_the_deadline() {
  let d = shard_a()
  let items = [item(leaves_a(), 0)]
  claim(d, items, claim_tx(d, items, d.claim_deadline + day))
}

test review_honest_reclaim_of_a_fully_claimed_shard() {
  let d = after_claims(
    shard_a(),
    [item(leaves_a(), 0), item(leaves_a(), 1), item(leaves_a(), 2)],
  )
  d.remaining == 0 && reclaim(
    d,
    refund_tx(d, 0, d.claim_deadline, d.claim_deadline + hour, stranger_key),
  )
}

test review_honest_claim_with_wallet_in_and_change_first() {
  let d = shard_a()
  let items = [item(leaves_a(), 2)]
  let tx = claim_tx(d, items, d.claimable_at)
  let wallet = key_output(stranger_key, assets.from_lovelace(5_000_000))
  spend(
    Shard(d),
    Claim { cont_ix: 1, claims: items },
    oref(3),
    Transaction {
      ..tx,
      inputs: [Input { output_reference: oref(2), output: wallet }, ..tx.inputs],
      outputs: [wallet, ..tx.outputs],
    },
  )
}

// Measurements: full-size epochs. Built at compile time.
const rv_full: ShardSpec =
  ShardSpec {
    root: #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e",
    total: 100,
    leaves: 2048,
  }

const rv_specs: List<ShardSpec> = list.repeat(rv_full, 16)

const rv_post16: Transaction = post_tx(the_campaign(), rv_specs)

test review_measure_post_16_full_shards_spend_only() {
  spend(
    Campaign(the_campaign()),
    PostEpoch { cont_ix: 0, shards: rv_specs },
    oref(1),
    rv_post16,
  )
}

const rv_shard: ShardDatum =
  shard_of(the_campaign(), 0, rv_full, post_hi + 2 * hour)

const rv_veto16: Transaction =
  Transaction {
    ..placeholder,
    inputs: list.map(list.range(0, 15), fn(i) { shard_input(rv_shard, i) }),
    reference_inputs: [settings_ref(False)],
    outputs: list.map(
      list.range(0, 15),
      fn(i) { tagged(key_output(owner_key, reward(100)), oref(i)) },
    ),
    mint: assets.from_asset(own, shard_token_name(rv_shard.campaign), -16),
    validity_range: interval.between(post_hi, post_hi + 2 * hour),
    extra_signatories: [guardian_key],
  }

/// The last, dearest input of a 16-shard guardian veto.
test review_measure_veto_16_last_input() {
  spend(Shard(rv_shard), Veto { out_ix: 15 }, oref(15), rv_veto16)
}

/// A top-up here and a creation in another deployment, whose seed is this
/// campaign's UTxO. The creation's fee is output `fee_ix`; output 3 is its own.
fn top_up_and_create_elsewhere(fee_ix: Int) -> Bool {
  let c = the_campaign()
  let tx = top_up_tx(c, 10_000, 200, owner_key)
  let id2 = campaign_id(oref(1))
  let d = CampaignDatum { ..c, id: id2 }
  let twin = Output {
    ..campaign_output(d),
    address: address.from_script(other_engine),
    value: reward(10_000) |> assets.add(other_engine, nft_name(id2), 1),
  }
  let both = Transaction {
    ..tx,
    outputs: list.concat(
      tx.outputs,
      [
        twin,
        fee_tagged(key_output(treasury_key, reward(200)), other_engine, oref(1)),
      ],
    ),
    mint: assets.from_asset(other_engine, nft_name(id2), 1),
    validity_range: interval.between(0, hour),
  }
  top_up(c, 10_000, both) && mint_other(
    CreateCampaign { seed: oref(1), out_ix: 2, fee_ix },
    both,
  )
}

test review_a_top_up_and_a_creation_pay_a_fee_each() {
  top_up_and_create_elsewhere(3)
}

test review_one_fee_cannot_pay_for_a_top_up_and_a_creation() fail {
  top_up_and_create_elsewhere(1)
}

/// Close a campaign whose owner is the treasury, and create one in another
/// deployment with the closed UTxO as its seed. The creation's fee is output
/// `fee_ix`: 0 is the payout of the close, 2 a fee of its own.
fn close_and_create_elsewhere(fee_ix: Int) -> Bool {
  let c = CampaignDatum {
    ..the_campaign(),
    owner: address.from_verification_key(treasury_key),
  }
  let tx = close_tx(c, treasury_key)
  let d = CampaignDatum { ..c, id: campaign_id(oref(1)) }
  let twin = Output {
    ..campaign_output(d),
    address: address.from_script(other_engine),
    value: reward(10_000) |> assets.add(other_engine, nft_name(d.id), 1),
  }
  let both = Transaction {
    ..tx,
    reference_inputs: [settings_ref(False)],
    outputs: list.concat(
      tx.outputs,
      [
        twin,
        fee_tagged(key_output(treasury_key, reward(200)), other_engine, oref(1)),
      ],
    ),
    mint: tx.mint |> assets.add(other_engine, nft_name(d.id), 1),
    validity_range: interval.between(0, hour),
  }
  close(c, both) && mint_other(
    CreateCampaign { seed: oref(1), out_ix: 1, fee_ix },
    both,
  )
}

test a_close_and_a_creation_each_have_their_own_output() {
  close_and_create_elsewhere(2)
}

test a_payout_cannot_stand_in_for_another_deployments_fee() fail {
  close_and_create_elsewhere(0)
}

test fee_fails_tagged_with_the_bare_reference() fail {
  let tx = create_tx(the_campaign(), 10_000, 200, False)
  expect [campaign, fee] = tx.outputs
  create(Transaction { ..tx, outputs: [campaign, tagged(fee, oref(7))] })
}

test top_up_fails_with_another_engines_fee_tag() fail {
  let c = the_campaign()
  let tx = top_up_tx(c, 5_000, 100, owner_key)
  expect [cont, fee] = tx.outputs
  top_up(
    c,
    5_000,
    Transaction {
      ..tx,
      outputs: [cont, fee_tagged(fee, other_engine, oref(1))],
    },
  )
}

test fee_tag_encoding() {
  // Off-chain code must produce data equal to this.
  let tag: Data = FeeTag { engine: own, payer: oref(7) }
  cbor.serialise(tag) == #"d8799f581ce0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0d8799f5820000000000000000000000000000000000000000000000000000000000000000007ffff"
}

/// Sixteen leaves of one unit, then one of 9,000.
fn rv_dust_leaves() -> List<merkle.Leaf> {
  list.map(
    list.range(0, 16),
    fn(i) {
      merkle.Leaf {
        index: i,
        beneficiary: VerificationKey(
          blake2b_224(bytearray.from_int_big_endian(i, 4)),
        ),
        amount: if i == 16 {
          9_000
        } else {
          1
        },
      }
    },
  )
}

/// Bounties of 25 ada for every 16 leaves. Its `min_leaf` is 1: all count.
fn rv_dust_campaign() -> CampaignDatum {
  CampaignDatum {
    ..the_campaign(),
    bounty: 25_000_000,
    bounty_batch: 16,
    bounty_budget: 100_000_000,
  }
}

/// Claim the leaves at `positions` of the dust shard, where only leaves of
/// `min_leaf` or more count. Returns the lovelace the claimer gets.
fn claim_dust(min_leaf: Int, positions: List<Int>) -> Int {
  let c = CampaignDatum { ..rv_dust_campaign(), min_leaf }
  let d = shard_of(c, 0, spec_of(rv_dust_leaves()), post_hi + 2 * hour)
  let items = list.map(positions, fn(i) { item(rv_dust_leaves(), i) })
  let tx = claim_tx(d, items, d.claimable_at)
  expect [input] = tx.inputs
  expect [cont, ..] = tx.outputs
  expect claim(d, items, tx)
  expect !claim(d, items, skim(tx, 1))
  assets.lovelace_of(input.output.value) - assets.lovelace_of(cont.value)
}

test review_sixteen_dust_leaves_are_paid_and_earn_nothing() {
  claim_dust(2, list.range(0, 15)) == 0
}

test a_leaf_of_exactly_the_minimum_counts() {
  claim_dust(1, list.range(0, 15)) == 25_000_000
}

test dust_cannot_fill_up_a_batch() {
  // Fifteen dust leaves and a real one: 16 leaves, of which one counts.
  claim_dust(2, list.range(1, 16)) == 0
}

test a_finishing_claim_with_one_leaf_that_counts_takes_the_bounty() {
  claim_dust(9_000, list.range(0, 16)) == 25_000_000
}

test a_finishing_claim_of_small_leaves_only_earns_nothing() {
  claim_dust(9_001, list.range(0, 16)) == 0
}

test a_shard_finished_by_dust_alone_is_paid_and_earns_nothing() {
  let c = CampaignDatum { ..rv_dust_campaign(), min_leaf: 2 }
  let fresh = shard_of(c, 0, spec_of(rv_dust_leaves()), post_hi + 2 * hour)
  let d = after_claims(fresh, [item(rv_dust_leaves(), 16)])
  let items = list.map(list.range(0, 15), fn(i) { item(rv_dust_leaves(), i) })
  let tx = claim_tx(d, items, d.claimable_at)
  let end = after_claims(d, items)
  and {
    claim(d, items, tx),
    !claim(d, items, skim(tx, 1)),
    end.remaining == 0,
    end.bounty_left == fresh.bounty_left,
  }
}

test dust_in_ada_earns_nothing() {
  // Leaf 2 of shard A is 1,000 lovelace; with leaf 0 it fills a batch of two.
  let small = bounty_shard(CampaignDatum { ..ada_bounties(), min_leaf: 1_001 })
  let counted = bounty_shard(
    CampaignDatum { ..ada_bounties(), min_leaf: 1_000 },
  )
  and {
    claim_taking(small, [0, 2], 0),
    claim_stating(small, [0, 2], 16_000_000),
    claim_stating(counted, [0, 2], 8_000_000),
  }
}

test dust_in_ada_cannot_take_a_lovelace() fail {
  claim_taking(
    bounty_shard(CampaignDatum { ..ada_bounties(), min_leaf: 1_001 }),
    [0, 2],
    1,
  )
}

test create_fails_with_a_smallest_leaf_of_zero() fail {
  create_bounties(CampaignDatum { ..token_bounties(), min_leaf: 0 })
}

test top_up_cannot_change_the_smallest_leaf() fail {
  top_up_stating(
    CampaignDatum {
      ..token_bounties(),
      bounty_budget: 105_000_000,
      min_leaf: 2,
    },
  )
}

test post_fails_with_another_smallest_leaf_in_the_shard() fail {
  post_stating(84_000_000, fn(d) { ShardDatum { ..d, min_leaf: 2 } })
}

test post_copies_the_smallest_leaf() {
  post_bounties(CampaignDatum { ..token_bounties(), min_leaf: 77 })
}

test review_dust_leaves_can_still_stop_an_epoch_from_posting() fail {
  // Budget for one bounty: the 16 honest leaves fit, 16 dust leaves more do not.
  let c = CampaignDatum { ..rv_dust_campaign(), bounty_budget: 25_000_000 }
  let spec = spec_of(rv_dust_leaves())
  post(c, [spec], post_tx(c, [spec]))
}

/// One leaf of one unit, for the operator.
fn rv_one_leaf() -> List<merkle.Leaf> {
  [
    merkle.Leaf {
      index: 0,
      beneficiary: VerificationKey(operator_key),
      amount: 1,
    },
  ]
}

fn rv_post(c: CampaignDatum, specs: List<ShardSpec>) -> Bool {
  post(c, specs, post_tx(c, specs))
}

test review_one_leaf_shards_cannot_be_posted() fail {
  let one = spec_of(rv_one_leaf())
  rv_post(rv_dust_campaign(), [one, one])
}

/// A shard that says it has `leaves` leaves; the batch size is 16.
fn rv_declared(leaves: Int) -> ShardSpec {
  ShardSpec { ..spec_of(rv_one_leaf()), leaves }
}

test only_the_last_shard_may_be_short_of_a_batch() {
  and {
    rv_post(rv_dust_campaign(), [rv_declared(16), rv_declared(1)]),
    rv_post(rv_dust_campaign(), [rv_declared(1)]),
  }
}

test a_first_shard_short_of_a_batch_is_refused() fail {
  rv_post(rv_dust_campaign(), [rv_declared(15), rv_declared(16)])
}

test a_middle_shard_short_of_a_batch_is_refused() fail {
  rv_post(
    rv_dust_campaign(),
    [rv_declared(16), rv_declared(15), rv_declared(16)],
  )
}

test short_shards_are_fine_without_bounties() {
  rv_post(
    CampaignDatum { ..rv_dust_campaign(), bounty: 0 },
    [rv_declared(1), rv_declared(1)],
  )
}

test not_prevented_overstated_leaves_get_round_the_full_batch_rule() {
  // Each shard declares 16 leaves over a tree of one, and that one leaf still
  // finishes it. The watcher must compare `leaves` with the published tree.
  let c = rv_dust_campaign()
  let spec = rv_declared(16)
  let a = shard_of(c, 0, spec, post_hi + 2 * hour)
  let b = shard_of(c, 1, spec, post_hi + 2 * hour)
  let items = [item(rv_one_leaf(), 0)]
  let ta = claim_tx(a, items, a.claimable_at)
  let tb = claim_tx(b, items, b.claimable_at)
  let tx = Transaction {
    ..ta,
    inputs: [shard_input(a, 3), shard_input(b, 4)],
    outputs: list.concat(ta.outputs, tb.outputs),
  }
  and {
    rv_post(c, [spec, spec]),
    spend(Shard(a), Claim { cont_ix: 0, claims: items }, oref(3), tx),
    spend(Shard(b), Claim { cont_ix: 2, claims: items }, oref(4), tx),
    after_claims(a, items).bounty_left == 0,
    after_claims(b, items).bounty_left == 0,
  }
}

// Not prevented, by choice: 1,000 ada per claim labelled bounty, 1 unit labelled reward: fee is 1 unit.
fn rv_label() -> CampaignDatum {
  CampaignDatum {
    ..ada_bounties(),
    budget: 1,
    bounty: 1_000_000_000,
    bounty_batch: 1,
    bounty_budget: 1_000_000_000,
  }
}

test not_prevented_review_ada_labelled_bounty_pays_no_fee() {
  let c = rv_label()
  let one = [
    merkle.Leaf { index: 0, beneficiary: VerificationKey(alice_key), amount: 1 },
  ]
  let d = shard_of(c, 0, spec_of(one), post_hi + 2 * hour)
  let items = [item(one, 0)]
  let tx = claim_tx(d, items, d.claimable_at)
  expect [input] = tx.inputs
  expect [cont, ..] = tx.outputs
  and {
    create(create_tx(c, 1, 1, False)),
    post(c, [spec_of(one)], post_tx(c, [spec_of(one)])),
    claim(d, items, tx),
    assets.lovelace_of(input.output.value) - assets.lovelace_of(cont.value) == 1_000_000_001,
  }
}

// Not prevented: the operator overstates `leaves`; the surplus bounties sit until the deadline.
test not_prevented_review_overstated_leaves_lock_bounties() {
  let c = CampaignDatum { ..rv_dust_campaign(), bounty: 700_000 }
  let spec = ShardSpec { ..spec_of(leaves_a()), leaves: 2048 }
  let d = shard_of(c, 0, spec, post_hi + 2 * hour)
  let items = items_a([0, 1, 2])
  let end = after_claims(d, items)
  and {
    post(c, [spec], post_tx(c, [spec])),
    claim(d, items, claim_tx(d, items, d.claimable_at)),
    end.remaining == 0,
    end.bounty_left == 127 * 700_000,
  }
}

// Honest: 17 leaves, batch of 16, then the last leaf alone: two bounties.
test review_honest_last_single_leaf_gets_a_bounty() {
  let d0 = shard_of(
    rv_dust_campaign(),
    0,
    spec_of(rv_dust_leaves()),
    post_hi + 2 * hour,
  )
  let d = after_claims(
    d0,
    list.map(list.range(0, 15), fn(i) { item(rv_dust_leaves(), i) }),
  )
  let items = [item(rv_dust_leaves(), 16)]
  and {
    d.bounty_left == 25_000_000,
    claim(d, items, claim_tx(d, items, d.claimable_at)),
    after_claims(d, items).bounty_left == 0,
  }
}

// Honest: a spoiler pays one leaf of 17; 16 remain and still earn one bounty.
test review_spoiler_cannot_remove_the_last_bounty() {
  let d0 = shard_of(
    rv_dust_campaign(),
    0,
    spec_of(rv_dust_leaves()),
    post_hi + 2 * hour,
  )
  let spoil = [item(rv_dust_leaves(), 0)]
  let d = after_claims(d0, spoil)
  let items = list.map(list.range(1, 16), fn(i) { item(rv_dust_leaves(), i) })
  and {
    claim(d0, spoil, claim_tx(d0, spoil, d0.claimable_at)),
    d.bounty_left == d0.bounty_left,
    claim(d, items, claim_tx(d, items, d.claimable_at)),
    // One bounty is never earned: it goes back to the funder at the reclaim.
    after_claims(d, items).bounty_left == 25_000_000,
  }
}

// Controls for two of the `fail` tests above: the same transactions, put right.
test review_control_dust_epoch_posts_with_two_bounties() {
  let c = CampaignDatum { ..rv_dust_campaign(), bounty_budget: 50_000_000 }
  let spec = spec_of(rv_dust_leaves())
  post(c, [spec], post_tx(c, [spec]))
}

test review_control_two_shards_with_a_lock_each() {
  let a = shard_a()
  let b = ShardDatum { ..a, shard: 1 }
  let items = [item(leaves_a(), 0)]
  let ta = claim_tx(a, items, a.claimable_at)
  let tb = claim_tx(b, items, a.claimable_at)
  let tx = Transaction {
    ..ta,
    inputs: [shard_input(a, 3), shard_input(b, 4)],
    outputs: list.concat(ta.outputs, tb.outputs),
  }
  spend(Shard(a), Claim { cont_ix: 0, claims: items }, oref(3), tx) && spend(
    Shard(b),
    Claim { cont_ix: 2, claims: items },
    oref(4),
    tx,
  )
}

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
  EngineDatum, EngineParams, MintAction, MintShards, PostEpoch, ProtocolSettings,
  Reclaim, Shard, ShardDatum, ShardSpec, SpendAction, TopUp, Veto,
}

/// Most shards one epoch may create.
pub const max_shards = 16

/// Most leaves one shard may hold (a 256-byte bitmap).
pub const max_leaves = 2048

/// The highest fee the engine ever charges, whatever Settings says: 10%.
pub const max_fee_bps = 1000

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
        expect Some(cont) = list.at(tx.outputs, cont_ix)
        let continuation: Data = Campaign(
          CampaignDatum { ..c, budget, next_epoch: c.next_epoch + 1 },
        )
        and {
          assets.quantity_of(held, own_hash, nft) == 1,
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
          keeps_value(
            own_input.output.value,
            cont.value,
            c.reward_policy,
            c.reward_name,
            allocated,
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

      TopUp { cont_ix, amount, fee_ix } -> {
        expect Campaign(c) = datum
        let params = read_params(tx, settings_policy, settings_token_name)
        let nft = nft_name(c.id)
        let budget = c.budget + amount
        expect Some(cont) = list.at(tx.outputs, cont_ix)
        let continuation: Data = Campaign(CampaignDatum { ..c, budget })
        and {
          assets.quantity_of(held, own_hash, nft) == 1,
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
          keeps_value(
            own_input.output.value,
            cont.value,
            c.reward_policy,
            c.reward_name,
            -amount,
          ),
          assets.quantity_of(cont.value, own_hash, nft) == 1,
          holds_only(cont.value, c.reward_policy, c.reward_name, own_hash, nft),
          fee_paid(
            params,
            c.reward_policy,
            c.reward_name,
            amount,
            fee_ix,
            own_ref,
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
        expect Some(cont) = list.at(tx.outputs, cont_ix)
        let continuation: Data = Shard(ShardDatum { ..d, claimed, remaining })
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
          assets.quantity_of(cont.value, d.reward_policy, d.reward_name) >= remaining,
          keeps_value(
            own_input.output.value,
            cont.value,
            d.reward_policy,
            d.reward_name,
            paid,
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
          out.reference_script == None,
          c.id == id,
          bytearray.length(c.terms) == 32,
          address_ok(c.owner),
          credential_ok(c.operator),
          c.budget > 0,
          c.window > 0,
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
            seed,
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

/// `after` holds everything `before` held except at most `paid` of the reward
/// asset. Whatever an action does not pay out stays locked, including ada and
/// reward funds beyond the tracked amount, so no surplus can be skimmed. A
/// negative `paid` demands that much more (a top-up).
fn keeps_value(
  before: Assets,
  after: Assets,
  reward_policy: PolicyId,
  reward_name: AssetName,
  paid: Int,
) -> Bool {
  let reward_kept = assets.quantity_of(after, reward_policy, reward_name) >= assets.quantity_of(
    before,
    reward_policy,
    reward_name,
  ) - paid
  if reward_policy == assets.ada_policy_id {
    reward_kept
  } else {
    reward_kept && assets.lovelace_of(after) >= assets.lovelace_of(before)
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
/// tagged with `payer`, the reference of the input the deposit answers for
/// (the seed at creation, the campaign UTxO at a top-up), so it can be counted
/// for this deposit alone, and never doubles as the deposit's own output.
fn fee_paid(
  params: EngineParams,
  reward_policy: PolicyId,
  reward_name: AssetName,
  amount: Int,
  fee_ix: Int,
  payer: OutputReference,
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
    keeps_value(held, out.value, reward_policy, reward_name, 0),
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
      let recovery_from =
        if vest_end > c.claim_deadline {
          vest_end
        } else {
          c.claim_deadline
        }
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
  }
}

fn campaign_output(c: CampaignDatum) -> Output {
  Output {
    address: address.from_script(own),
    value: reward(c.budget) |> assets.add(own, nft_name(c.id), 1),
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

/// The shard datum the spec prescribes for shard `i` of the campaign's next
/// epoch.
fn shard_of(
  c: CampaignDatum,
  i: Int,
  spec: ShardSpec,
  claimable_at: Int,
) -> ShardDatum {
  let vest_end = claimable_at + c.vest_duration
  let recovery_from =
    if vest_end > c.claim_deadline {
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
  }
}

fn shard_output(d: ShardDatum, funds: Int) -> Output {
  Output {
    address: address.from_script(own),
    value: reward(funds) |> assets.add(own, shard_token_name(d.campaign), 1),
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
  Output {
    address: vesting_address(test_vesting),
    value: reward(amount),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

/// The shard after paying `items`. A leaf that is already marked stays marked
/// (so a fixture for a double claim builds cleanly and the validator, not the
/// fixture, is what rejects it).
fn after_claims(d: ShardDatum, items: List<ClaimItem>) -> ShardDatum {
  list.foldl(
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
        value: reward(funded) |> assets.add(own, nft_name(c.id), 1),
      },
      tagged(key_output(treasury_key, reward(fee)), oref(7)),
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
          value: reward(refund),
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
  Transaction {
    ..placeholder,
    inputs: [campaign_input(c)],
    reference_inputs: [settings_ref(False)],
    outputs: [
      campaign_output(CampaignDatum { ..c, budget: c.budget + amount }),
      tagged(key_output(treasury_key, reward(fee)), oref(1)),
    ],
    extra_signatories: [signer],
  }
}

fn top_up(c: CampaignDatum, amount: Int, tx: Transaction) -> Bool {
  spend(Campaign(c), TopUp { cont_ix: 0, amount, fee_ix: 1 }, oref(1), tx)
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
          value: reward(c.budget),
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
      tagged(key_output(treasury_key, assets.from_lovelace(fee)), oref(7)),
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
  let early =
    ShardDatum { ..honest, recovery_time: honest.vest_end + c.recovery_grace }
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
  let cancel_tx =
    Transaction {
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

const other_vesting = #"33333333333333333333333333333333333333333333333333333333"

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
  let tx =
    Transaction {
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
  let tx =
    refund_tx(d, 6_000, d.claim_deadline, d.claim_deadline + hour, stranger_key)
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
  let tx =
    refund_tx(d, 6_000, d.claim_deadline, d.claim_deadline + hour, stranger_key)
  reclaim(
    d,
    Transaction {
      ..tx,
      inputs: [Input { output_reference: oref(3), output: shard_output(d, 7_000) }],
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
    Output { ..refund, value: refund.value |> assets.add(stranger_key, "junk", 1) },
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
  let old_lock =
    Input {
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
  let wallet =
    Input {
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
  let copy =
    Input {
      output_reference: oref(3),
      output: Output { ..shard_output(d, d.remaining), value: reward(d.remaining) },
    }
  claim(d, [it], Transaction { ..tx, inputs: [copy] })
}

test a_campaign_without_its_nft_cannot_be_topped_up() fail {
  let c = the_campaign()
  let tx = top_up_tx(c, 5_000, 100, owner_key)
  let copy =
    Input {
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
  let settings =
    settings_of(
      EngineParams { ..default_params(), fee_address: address.from_script(own) },
    )
  let tx =
    Transaction {
      ..placeholder,
      inputs: [campaign_input(c)],
      reference_inputs: [settings],
      outputs: [campaign_output(CampaignDatum { ..c, budget: c.budget + 5_000 })],
      extra_signatories: [owner_key],
    }
  spend(Campaign(c), TopUp { cont_ix: 0, amount: 5_000, fee_ix: 0 }, oref(1), tx)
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

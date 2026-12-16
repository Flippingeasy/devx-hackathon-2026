# Sluice: the incentive campaign engine

An incentive campaign engine for Cardano. A funder locks a reward budget. An
operator computes each epoch's rewards off-chain and publishes them as Merkle
sum roots. Each root first sits in a challenge window. Once the window closes,
anyone can claim a reward with a short proof, and it is paid into
ContractsLibrary linear vesting. A campaign can also set ada aside as a bounty
for whoever submits the claims.

Status of the bounty: implemented on chain, unaudited, not deployed. The
design and its reasons are in `operator-bounty.md`.

The engine is built from three contracts:

- **Engine validator** (this project): a single script with spend and mint
  handlers. Campaign UTxOs and shard UTxOs live at its address, and its policy
  mints the campaign NFT and the shard tokens.
- **Settings** (ContractsLibrary, `settings_typed`): one protocol-wide instance
  holding the engine's parameters. The engine reads it as a reference input.
  Changes go through Settings' propose → delay → apply cycle.
- **Linear vesting** (ContractsLibrary): every claim creates one vesting UTxO
  for the claimant. The engine checks every field of that output, because the
  vesting contract does not validate a lock.

## Actors

| Actor | Credential | May |
|---|---|---|
| Funder (owner) | payment credential of `owner` address | create, top up and close a campaign; veto a pending epoch; receive refunds and reclaims |
| Operator | `operator` credential | post epoch roots |
| Guardian | `guardian` in Settings | veto any pending shard, or a whole pending epoch at once |
| Claimant | the leaf's `beneficiary` credential | receive a reward; anyone may submit the claim, because the funds can only reach the beneficiary's vesting UTxO |
| Anyone | none | submit claims, and take the bounty a claim earns; return expired shard funds to the funder |

A script that holds a role must not be runnable by outsiders: whoever can make
the operator's script approve a transaction can post an epoch, and so on.

Each role is a pluggable credential, using the library's `authorization`
module:
- a key credential is satisfied by a signature;
- a script credential (for example a library smart wallet or DAO) is satisfied
  by a withdraw-0 invocation.

## Assets

- **Campaign NFT:** policy = engine script hash, name = `#00 ‖ id`, where
  `id = blake2b_224(seed.tx_id ‖ u16be(seed.index))`. Exactly one exists, and it
  lives in the campaign UTxO.
- **Shard token:** policy = engine script hash, name = `#01 ‖ id`. Each shard
  UTxO holds exactly one.
- **Reward asset:** any `(policy, name)`, including ada (`#""`, `#""`). Amounts
  are counted with `quantity_of`, so ada and tokens follow the same rules.

## Protocol settings (Settings `current`)

`current` must be `Constr(0, [_])` for `settings_typed`, so the parameters are
wrapped in a single-field record:

```aiken
type ProtocolSettings { params: EngineParams }
type EngineParams {
  paused: Bool,          -- blocks create, top-up and post; never claims, vetoes or reclaims
  fee_bps: Int,          -- fee on every deposit into a campaign, in basis points (the engine caps it at 1,000)
  fee_address: Address,  -- where fees are paid
  guardian: Credential,  -- may veto any pending epoch
  min_window: Int,       -- shortest challenge window a campaign may use, in ms
}
```

## Validator parameters

`engine(settings_policy: PolicyId, settings_token_name: AssetName, vesting_hash: ScriptHash)`

`vesting_hash` is the library's linear vesting script hash:
`22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` for
`@contracts-library/meshjs` 0.2.0.

## Datums

```aiken
type EngineDatum { Campaign(CampaignDatum) | Shard(ShardDatum) }

type CampaignDatum {
  id: ByteArray,             -- 28 bytes
  owner: Address,
  operator: Credential,
  reward_policy: PolicyId,
  reward_name: AssetName,
  terms: ByteArray,          -- 32 bytes: blake2b_256 of the campaign's published terms
  budget: Int,               -- unallocated budget held by this UTxO
  window: Int,               -- challenge window per epoch, in ms (>= min_window at creation); also the shortest claim period
  vest_duration: Int,        -- in ms, > 0
  recovery_grace: Int,       -- in ms, > 0: after vest_end + grace the funder may recover unclaimed vesting
  claim_deadline: Int,       -- POSIX ms; after it, unclaimed shard funds return to the funder
  next_epoch: Int,           -- the next epoch number to post
  bounty: Int,               -- lovelace one qualifying claim may take, >= 0; 0 turns bounties off
  bounty_batch: Int,         -- leaves of at least min_leaf a claim must pay, in one shard, to qualify, >= 1
  bounty_budget: Int,        -- lovelace held for bounties and not yet given to a shard, >= 0
  min_leaf: Int,             -- smallest leaf that counts towards a bounty, in units of the reward asset, >= 1
}

type ShardDatum {
  campaign: ByteArray,       -- campaign id
  epoch: Int,
  shard: Int,                -- 0..n-1 within the epoch
  root: ByteArray,           -- 32-byte Merkle sum root
  total: Int,                -- the sum committed by root; the shard is funded with exactly this
  remaining: Int,            -- total minus the amounts already claimed
  leaves: Int,               -- number of leaf indices, 1..2048
  claimed: ByteArray,        -- ceil(leaves / 8) bytes; bit i = byte i/8, mask 0x80 >> (i % 8)
  claimable_at: Int,         -- POSIX ms: the challenge window ends, and claims open
  claim_deadline: Int,
  owner: Address,
  reward_policy: PolicyId,
  reward_name: AssetName,
  vest_start: Int,           -- = claimable_at
  vest_end: Int,             -- = claimable_at + vest_duration
  recovery_time: Int,        -- = max(vest_end, claim_deadline) + recovery_grace
  bounty: Int,               -- copied from the campaign
  bounty_batch: Int,         -- copied from the campaign
  bounty_left: Int,          -- lovelace this shard still holds for bounties
  min_leaf: Int,             -- copied from the campaign
}
```

## Redeemers

```aiken
type SpendAction {
  PostEpoch { cont_ix: Int, shards: List<ShardSpec> }   -- campaign; operator
  TopUp { cont_ix: Int, amount: Int, fee_ix: Int, bounty_amount: Int }   -- campaign; owner
  Close { out_ix: Int }                                  -- campaign; owner
  Claim { cont_ix: Int, claims: List<ClaimItem> }       -- shard; anyone
  Veto { out_ix: Int }                                   -- shard; owner or guardian; several per transaction
  Reclaim { out_ix: Int }                                -- shard; anyone; several per transaction
}
type ShardSpec { root: ByteArray, total: Int, leaves: Int }
type ClaimItem { index: Int, beneficiary: Credential, amount: Int, proof: List<ProofStep> }
type ProofStep { hash: ByteArray, sum: Int, left: Bool }   -- left = the sibling sits on the left

type MintAction {
  CreateCampaign { seed: OutputReference, out_ix: Int, fee_ix: Int }
  MintShards
  BurnTokens
}
```

## Fee tag (byte-exact)

```aiken
type FeeTag { engine: PolicyId, payer: OutputReference }
```

The inline datum of every fee output. As data it is
`Constr 0 [B engine, Constr 0 [B transaction_id, I output_index]]`, where
`engine` is the engine's own script hash. For an engine hash of 28 bytes `e0`
and output 7 of an all-zero transaction id, `fee_tag_encoding` pins the CBOR:

```
d8799f 581c e0…e0 (28 bytes) d8799f 5820 00…00 (32 bytes) 07 ff ff
```

The validator compares data, not bytes, so a definite-length encoding of the
same value is accepted too.

## Merkle sum tree (byte-exact)

All integers are fixed-width and big-endian. `cred(c)` is `#00 ‖ key_hash` for
a key credential and `#01 ‖ script_hash` for a script credential, 29 bytes
either way.

```
leaf  = blake2b_256( #00 ‖ u32(index) ‖ cred(beneficiary) ‖ u64(amount) )           -- 42-byte input
node  = blake2b_256( #01 ‖ left_hash ‖ u64(left_sum) ‖ right_hash ‖ u64(right_sum) ) -- 81-byte input
sum(node) = left_sum + right_sum
```

**Building the tree:**
- Leaves are listed in index order.
- Adjacent pairs are hashed into the next level. An odd node at the end of a
  level is carried up unchanged.
- The root commitment is the pair `(root_hash, total)`.
- A one-leaf tree has `root = leaf` and an empty proof.

**Verifying a proof:**
1. Start from `(leaf, amount)`.
2. Fold each `ProofStep` in order. Every sibling hash must be 32 bytes, and every
   sibling sum must be at least 0 and below 2^64.
3. The result must equal `(datum.root, datum.total)`.

Because every node binds both children's sums, the amounts of distinct leaves
that verify against one root can never add up to more than `total`. A shard
funded with exactly `total` is therefore solvent for every claim against its
root. The tags `#00` and `#01` and the fixed widths separate leaf preimages
from node preimages.

## Transactions

Here "now" means:
- for claims and reclaims, the validity range's finite lower bound;
- for creation, posts and vetoes, its finite upper bound. The ledger's upper
  bound is exclusive, so a transaction whose upper bound is `t` is included
  strictly before `t`.

**The fee** on a deposit of `amount` is
`ceil(amount × min(fee_bps, 1000) / 10000)`, in the reward asset:
- The rate comes from Settings, but the engine never charges more than 10%,
  whatever Settings says.
- The fee is rounded up, so a deposit that owes a fraction of a unit pays one
  unit. Splitting a deposit into small pieces never avoids the fee.
- Bounty money is not charged. It can never become reward budget: no action
  moves it from `bounty_budget` to `budget`, and a top-up refuses a negative
  amount on either side. Ada labelled as a bounty does reach claimers without a
  fee; see "Limits and trust".

**Nothing but the paid amount leaves.** A continuation holds everything its
input held, except exactly what the action pays out:
- its reward asset falls by no more than the rewards paid;
- its ada falls by no more than the bounties paid;
- when the reward is ada, its ada falls by no more than the two together.

Ada and reward funds beyond the tracked amounts therefore stay locked until the
UTxO is closed, vetoed or reclaimed.

**Rewards and bounties are both covered.** Every campaign and shard output
holds at least its tracked reward (`budget` or `remaining`) and at least its
tracked bounties (`bounty_budget` or `bounty_left`, in lovelace). When the
reward is ada, it holds at least the sum: one lovelace never counts as both.

**Only genuine UTxOs are spent.** Every spend requires the spent UTxO itself to
hold its engine token: the campaign NFT for a campaign, a shard token for a
shard. A UTxO that merely sits at the engine address with a look-alike datum
can never be spent, so it can never take part in a transaction.

**Payments are tagged.** Every payment the engine demands to a party outside
itself carries an inline datum naming the input it answers for:

| Payment | Tag |
|---|---|
| Fee at creation | `FeeTag { engine, payer: the seed's output reference }` |
| Fee at a top-up | `FeeTag { engine, payer: the campaign input's output reference }` |
| Refund at a veto or reclaim | the shard input's output reference |
| Payout at close | the campaign input's output reference |

A fee names the engine too, because an output reference alone does not say who
is asking: two deployments can take the same seed in one transaction, or one can
take as its seed the campaign the other is topping up. Refunds and payouts do
not need it. Their tag is the spent UTxO's own reference, and a UTxO sits at one
script only, so no other deployment can demand a payment with that tag: its own
refunds name its own inputs, and its fees are a `FeeTag`, which never equals a
bare reference. The exception is an older deployment that still tags fees with
a bare reference. It could take a refund or payout from this engine as its own
fee, but only where the funder's address is that deployment's fee address. The
funder still gets everything back; the older deployment misses its fee.

An output can therefore be counted once only, by one input. Refunds and
payouts also carry no reference script and hold nothing besides ada and the
reward asset.

### Create campaign

Mint redeemer `CreateCampaign { seed, out_ix, fee_ix }`.

The transaction:
- spends `seed`, and no engine inputs;
- mints exactly `{#00‖id: 1}` under the engine policy;
- reads Settings as a reference input.

**`outputs[out_ix]`:**
- payment credential = engine script; no stake credential, or a 28-byte inline one, and never a pointer;
- inline datum `Campaign` with: the matching `id`, a 32-byte `terms`, `budget > 0`, `window > 0` and `window >= min_window`, `vest_duration > 0`, `recovery_grace > 0`, `claim_deadline > now + 2 × window` (one challenge window and one claim period), the caps below, `next_epoch = 0`, a reward asset that is not the engine policy, `bounty >= 0`, `bounty_batch >= 1`, `bounty_budget >= 0`, and `min_leaf >= 1`;
- a well-formed `owner` address (28-byte credentials, no pointer) and a 28-byte `operator` hash, since a malformed one would lock the funds for good;
- value holds at least `budget` of the reward asset and `bounty_budget` lovelace (for an ada reward, their sum), plus the NFT;
- value holds nothing else besides ada.

**`outputs[fee_ix]`:**
- pays `fee_address` at least the fee on `budget`, with the fee tag for the seed;
- is not required when that fee is 0.

**Caps.** A mistyped unit would otherwise lock a reward, a refund or a vesting
position for good. They are far above what a campaign needs:

| Constant | Limit | Why |
|---|---|---|
| `max_window` | `window` ≤ 90 days | a window is for checking one epoch's roots |
| `max_vest_duration` | `vest_duration` ≤ 3,650 days | longer than token vesting schedules run |
| `max_recovery_grace` | `recovery_grace` ≤ 3,650 days | comes on top of vesting and the deadline |
| `max_campaign_length` | `claim_deadline` ≤ now + 3,650 days | the latest a shard's funds can return |

"Now" is the transaction's upper bound. The ledger refuses a script transaction
whose upper bound lies past its short forecast horizon, so it cannot be used to
stretch the last cap.

Settings must not be paused.

### Top up

Spend redeemer `TopUp { cont_ix, amount, fee_ix, bounty_amount }`.

- The owner authorizes, and the protocol is not paused.
- `amount >= 0` and `bounty_amount >= 0`, and at least one is above 0.
- This is the only engine input, and nothing is minted under the engine policy.
- The continuation at `cont_ix` keeps the same address and datum except `budget += amount` and `bounty_budget += bounty_amount`. It holds the NFT, both new budgets, at least `amount` more of the reward asset than the input did, and at least `bounty_amount` more lovelace (for an ada reward, the sum of the two more).
- The fee output at `fee_ix` pays at least the fee on `amount` to `fee_address`, with the fee tag for the campaign input. A top-up of bounties alone owes no fee and needs no such output.

### Post epoch

Spend redeemer `PostEpoch { cont_ix, shards }`, together with mint `MintShards`.

**Preconditions:**
- the operator authorizes;
- the protocol is not paused;
- this is the only engine input;
- the upper bound `hi` is finite, `claimable_at = hi + window`, and `claimable_at + window <= claim_deadline`, so claims stay open for at least one window before anyone can reclaim;
- `1 <= n <= 16` shards;
- every `ShardSpec` has a 32-byte root, `total > 0`, and `1 <= leaves <= 2048`;
- the totals add up to no more than `budget`;
- the shards' bounties add up to no more than `bounty_budget`, where a shard gets `bounty × ceil(leaves / bounty_batch)`;
- when `bounty > 0`, every shard except the last has `leaves >= bounty_batch`. Cutting an epoch into small shards then does not multiply its bounties.

**Outputs:**
- **`outputs[cont_ix]`:** the campaign continuation, at the same address, with `budget -= Σ total`, `bounty_budget -= Σ bounties` and `next_epoch += 1`. It still holds the NFT and everything the input held except the allocated `Σ total` and `Σ bounties`.
- **`outputs[cont_ix + 1 + i]`** for each `i`:
  - at the campaign's address;
  - its `Shard` datum built from `shards[i]`: `epoch = next_epoch`, `shard = i`, `remaining = total`, `claimed = zeros(ceil(leaves/8))`, the vesting schedule derived from `claimable_at`, `bounty_left = bounty × ceil(leaves / bounty_batch)`, and the remaining fields copied from the campaign;
  - `recovery_time = max(vest_end, claim_deadline) + recovery_grace`. The funder may recover unwithdrawn vesting only once both the vesting and the claim deadline have passed, so a reward claimed at any time up to the deadline can never be taken back at once;
  - holds at least `total` of the reward asset and `bounty_left` lovelace (for an ada reward, their sum), one shard token, and nothing else besides ada.

**Mint:** exactly `{#01‖id: n}` under the engine policy.

### Claim (batch)

Spend redeemer `Claim { cont_ix, claims }`, on a shard.

- `now >= claimable_at`.
- Every input of the transaction sits at a key address or at this engine, and nothing is minted under the engine policy. A claim shares its transaction with no other script, so nothing else (an older vesting position, another deployment of the engine) can count a claim's vesting output as its own.
- For each item `k`, in order:
  - `index < leaves`;
  - the item's bit is still clear, and is then set;
  - `amount > 0`;
  - the proof verifies;
  - **`outputs[cont_ix + 1 + k]`** sits at `Address(Script(vesting_hash), None)`, holds at least `amount` of the reward asset, holds nothing besides ada and the reward asset, and carries no reference script;
  - that output's inline datum is exactly `VestingDatum { beneficiary, locker: owner.payment_credential, vesting: [VestedAsset(reward_policy, reward_name, amount)], start_time: vest_start, end_time: vest_end, recovery_time }`.
- **`outputs[cont_ix]`** is the continuation:
  - same address;
  - the datum is unchanged except for the new `claimed`, `remaining -= Σ amount` and `bounty_left -= taken`;
  - holds the shard token and everything the input held except the amounts paid and at most `taken` lovelace, and nothing else besides ada and the reward asset;
  - still holds at least the new `remaining` and the new `bounty_left` (for an ada reward, their sum).

**The bounty.** `taken` follows from the claim alone; the submitter does not
choose it:
- a leaf counts if its amount is at least `min_leaf`;
- `taken = bounty` if at least `bounty_batch` of the claim's leaves count, or if the claim leaves the shard with `remaining == 0` and at least one counts, and `bounty_left >= bounty`;
- otherwise `taken = 0`, and the claim is still valid. A leaf below `min_leaf` is paid like any other, alone or beside larger ones.

A claim that does both takes one bounty. Every item counted is a distinct leaf
with an amount above 0, because the bitmap refuses a leaf listed twice. If
the last leaves of a shard are all below `min_leaf`, the claim that pays them
earns nothing, so a keeper should pay small leaves beside larger ones. The
submitter takes the bounty as ordinary change. They may leave some or all of it
in the shard, but `bounty_left` falls by `taken` all the same: a declined bounty
is not offered again, and returns to the funder at the reclaim.

Several shards may be claimed in one transaction. Each one's outputs are
positional, so no output can satisfy two shards. Each earns a bounty on its own
claim items only: short batches on two shards do not add up to a full one.

### Veto

Spend redeemer `Veto { out_ix }`, on a shard.

- The upper bound is at most `claimable_at`, so the veto lands strictly before claims open.
- The owner or the guardian authorizes; the guardian is read from Settings. An owner's veto needs no Settings reference.
- `outputs[out_ix]` is the refund: at the owner's address, tagged with this shard's output reference, holding everything the shard held, unspent bounties included, except its shard token.
- The transaction burns exactly one shard token of this campaign per engine input. Several shards of one campaign can therefore be vetoed together, each with its own refund; no other engine action can share the transaction.

### Reclaim

Spend redeemer `Reclaim { out_ix }`, on a shard; anyone may submit it.

- `now >= claim_deadline`.
- The refund and the burn follow the same rules as a veto, so several expired shards of one campaign can be reclaimed together.

### Close

Spend redeemer `Close { out_ix }`, on a campaign.

- The owner authorizes.
- This is the only engine input, and the campaign NFT is burned.
- `outputs[out_ix]` returns the unallocated budget and bounty budget to the owner's address, tagged with the campaign's output reference, holding everything the campaign held except its NFT. Shards already posted are unaffected.

## Invariants

1. **Conservation:** claims + bounties + fees + refunds + reclaims + the closing withdrawal add up exactly to the deposits. No path pays out more than a UTxO's tracked `budget` or `remaining`, plus the bounty a claim earned.
2. **Solvency:** each shard is funded with its root's `total`, and the sum tree caps the claims against it at `total`.
3. **One payment per leaf:** a leaf's bit flips once, and the amount paid equals the leaf's amount.
4. **Optimistic window:** nothing in an epoch can be claimed before `claimable_at`. Until then, the owner or the guardian can veto it and refund it in full. Every shard carries its own root, so no claim can ever use a stale or pending root.
5. **Exact vesting:** every claim output has the claimant as beneficiary and the campaign's schedule, locker and recovery time. One output belongs to one leaf, and because a claim's transaction holds no other script's inputs, it cannot double as anything else. The funder can never cancel a vesting position before the claim deadline plus the grace.
6. **On-chain fee:** the fee is paid on every deposit into the reward budget, at the Settings rate in force when the deposit is made, rounded up and never above 10%. Bounty money is not charged, and never becomes reward budget.
7. **Authenticity:** shard tokens are minted only when a campaign UTxO is spent with `PostEpoch`, and only the creation transaction can mint the campaign NFT. Only UTxOs that hold their engine token can be spent at all.
8. **Pause safety:** pausing stops only new money and new epochs. Claims and their bounties, vetoes, reclaims and closing always stay available.
9. **No mixing:** create, top-up, post and close each run alone among engine inputs. Claims batch with claims; vetoes and reclaims batch with each other, within one campaign.
10. **Fixed terms:** a campaign's `terms` hash, `bounty`, `bounty_batch` and `min_leaf` are set at creation and never change: every continuation reproduces the datum except `budget`, `bounty_budget` and `next_epoch`.
11. **No skimming:** a continuation keeps everything its input held, less exactly what the action pays out. A refund or closing payout returns everything the UTxO held. Claim outputs, refunds and payouts hold only ada and the reward asset, with no reference script.
12. **One payment, one input:** fee, refund and payout outputs are tagged with the input they answer for, and fees with the engine too, so no output is ever counted twice, by this deployment or by another with the same tags.
13. **Bounties never consume rewards:** a shard always holds at least `remaining` of the reward and `bounty_left` lovelace on top. What a claim takes is at most `bounty`, and comes off `bounty_left` exactly.
14. **Bounties never run short:** a shard of `L` leaves with batch `B` is posted with `ceil(L / B)` bounties. Full batches each pay `B` distinct leaves and one claim at most finishes the shard, so no more than `ceil(L / B)` claims can qualify. Leaves that do not count only lower that number. If a shard could not cover a bounty, the claim would still pay its rewards.
15. **Time to claim:** claims on every shard open at least one `window` before its `claim_deadline`.

## Campaign terms

A campaign commits on chain to the rule its rewards follow. `terms` is the
blake2b-256 hash of a terms file, hashed exactly as published:

```json
{
  "version": 1,
  "name": "DEMO-LP holders",
  "asset": "<policy id, hex>.<asset name, hex>",
  "exclude": [{ "kind": "script", "hash": "<28 bytes, hex>" }],
  "weight": "balance-time",
  "epoch": "1d",
  "snapshots": "1h"
}
```

- **`asset`:** holding it is what qualifies.
- **`exclude`:** credentials that never qualify, such as a pool script that
  holds the asset on others' behalf.
- **`weight`:** `balance-time` is the only rule. An epoch's budget is split
  strictly pro-rata to balance × time, so splitting a position across wallets
  changes its rewards by rounding only. With a bounty, or minimum ada that the
  rewards do not cover, splitting can gain something else; see "Limits and
  trust".
- **`minReward`:** in version 2 only, after `weight`: the smallest reward an
  epoch pays, in the reward asset's smallest unit, as a string of digits
  (`"7000000"`). Holders below it are dropped and the budget is split again
  among the rest, until nobody is below. Creation records it as `min_leaf`, and
  the two must be equal. Version 1 sets no minimum, and its campaigns record 1.
- **`epoch`, `snapshots`:** the nominal epoch length and snapshot cadence. With
  a bounty, `verify-epoch` flags epochs posted faster than `epoch`.

The validator checks only that the hash is 32 bytes. Its job is to make the
rule fixed and public. With it, "a wrong root" has a meaning: anyone holding
balance snapshots for an epoch can recompute the split under the terms and
compare it, leaf by leaf, with the published epoch file.

## Deposits

Every output needs the ledger's minimum ada. The off-chain builders provide it
as follows; the validator only requires that it never leaves early (invariant 11).

| Output | Who provides its min-ada | Where it ends up |
|---|---|---|
| Campaign | the funder, at creation | with the funder, at close |
| Shard | the operator, at posting | with the funder, at veto or reclaim |
| Vesting | whoever submits the claim (the bounty is meant to cover it) | with the beneficiary, on full withdrawal |
| Fee | the depositor | with the fee address |

The builders add the min-ada on top of the tracked ada: the bounties, and for an
ada reward the reward as well. All of it can then be paid out without the output
falling below the minimum, and no claimant ever has to top up a shard. The
validator does not check this, because it does not know the ledger's minimum. A
token shard posted with its bounties and no min-ada beside them still pays every
reward, but its last bounties cannot be taken in full.

## Limits and trust

- **The operator is trusted for liveness, not for solvency.** A wrong root
  cannot pay out more than its total, and it cannot pay anything before the
  window closes. What stops a wrong root is a veto, so someone must watch: the
  funder, the guardian, or anyone who alerts them. `verify-epoch` recomputes
  every root from the published file and, given balance snapshots, the whole
  split under the campaign's terms.
- **Snapshots are observations.** The chain does not serve past balances
  cheaply, so a watcher checks an epoch against snapshots it took itself, or
  against the operator's published ones. Two honest observers who sample at
  different moments can differ slightly; the terms' cadence keeps that small.
- **Well-formed trees are the operator's job.** A tree whose leaves share an
  index, or carry an index at or beyond `leaves`, locks those leaves out until
  the funds are reclaimed. The watcher checks both.
- **Late claims race the reclaim.** A claim has no deadline check; after
  `claim_deadline` a leaf can still be claimed until someone reclaims the shard.
- **Refunds, payouts and fees carry a tag datum.** An owner or fee address
  that is a script must be able to spend an output whose datum is an output
  reference, or a `FeeTag` for a fee address.
- **Splitting moves rewards by rounding only, but identity is not checked.** A reward is
  `floor(budget × weight ÷ total weight)` plus at most one unit of rounding
  remainder, so a position split across `k` wallets changes its total by at
  most `k` of the reward asset's smallest units, and raises it by at most
  `k − 1`. The rule cannot tell one person from many, and nothing in it
  depends on the number of wallets. Capital that comes only for the reward
  still earns it. This covers the reward only; bounties change it, as the next
  point says.
- **`min_leaf` limits dust, it does not identify people.** Leaves below it earn
  no bounty, so an epoch that hands out `T` can have at most `T / min_leaf`
  leaves that count. A large holder can still split into leaves just above it,
  and each beneficiary keeps the min-ada of its vesting output, which the bounty
  paid for. Set `min_leaf` well above the value of that min-ada. With
  `min_leaf = 1` every leaf counts.
- **Dust still reserves bounty money.** A shard is given
  `ceil(leaves / bounty_batch)` bounties, whatever the leaves are worth. Dust
  raises `leaves`, so it can keep bounties idle until the reclaim, or make an
  epoch need more than `bounty_budget` holds. The off-chain split leaves out
  holders below the terms' minimum reward, if they set one.
- **`leaves` is what the operator says it is.** The engine sees a root, not the
  tree. An operator can declare a full batch over a tree of one leaf, and that
  leaf then finishes the shard and earns a bounty, or can post one tiny epoch
  after another, since an epoch's last shard may be short. They can also make up
  many leaves of at least `min_leaf`. Overstating `leaves` also keeps bounty
  money idle until the reclaim. The watcher must compare each shard's `leaves`
  with the number of leaves in the published tree, flag any difference, and flag
  epochs posted more often, or cut into more shards, than the terms call for.
  The loss is capped by `bounty_budget`, and a veto returns it.
- **The claim period is borrowed from `window`.** `window` is how long a watcher
  needs to check an epoch, which says little about how long recipients need. A
  campaign with a one-hour window may leave one hour to claim, which is too short
  unless a keeper is running; one with a very long window needs twice that before
  its deadline for each post. A separate minimum, or a floor such as one day,
  would fit better. Until then, funders should set `claim_deadline` well past the
  last epoch they plan.
- **Ada labelled as a bounty pays no fee.** A funder can set a tiny `budget` and
  a large `bounty`, and move ada to claimers with almost no fee. This is kept as
  it is, because it is a poor way to pay recipients: a bounty goes to whoever
  submits the claim first, not to the leaf's beneficiary. It is not vested and
  nobody is promised it. Someone who wants to pay a chosen person without a fee
  can send the ada directly.
- **A large batch limits an epoch to one shard.** With `bounty > 0` and
  `bounty_batch` above 2,048, no shard can hold a full batch, so only the last
  (and only) shard can be posted. Off-chain code should refuse a batch that does
  not fit in one transaction, which is far lower.
- **Posting needs bounty money.** With `bounty > 0`, an epoch whose bounties
  exceed `bounty_budget` cannot be posted, even if `budget` covers its rewards.
  The funder tops up, or closes the campaign. Nothing is locked.
- **A bounty goes to whoever's claim lands first.** Operators race, and the
  losers' transactions fail without cost. Anyone can also claim single leaves
  to spoil a batch; they pay the fees and gain nothing.
- **Not audited.** An AI agent reviewed the engine, which is not an audit; the
  findings are in "Review". ContractsLibrary v0.x is itself a pre-release.

## Review

An AI agent reviewed the engine with bounties and wrote tests for what it found.
This is not an audit. The tests are in `engine.ak`; those ported from the review
have `review_` in their names.

| Finding | Outcome |
|---|---|
| Dust leaves earn full bounties | Fixed with `min_leaf`. Dust still reserves bounty money, and can stop an epoch from posting when `bounty_budget` is low: left to the off-chain split. |
| One-leaf shards multiply bounties | Partly fixed: every shard but the last must declare a full batch. An operator can overstate `leaves` to get round it: left to the watcher and the veto. |
| One fee output pays for two deployments | Fixed with `FeeTag`. Refund and payout tags do not have this weakness. |
| Claims can open a millisecond before the deadline | Fixed: at least one `window` to claim. The length is a compromise; see "Limits and trust". |
| No upper limit on times | Fixed with the caps at creation. |
| A campaign can sit at a pointer address | Fixed: refused at creation. Shards inherit the campaign's address. |
| Ada labelled as a bounty pays no fee | Kept, and documented under "Limits and trust". |
| Overstated `leaves` keep bounty money idle until the deadline | Not prevented: left to the watcher and the veto. |
| Shared vesting outputs, inner nodes passed off as leaves, a claim beside a reclaim | No fault found; the tests are kept. |

## Off-chain loop

1. **Snapshot:** through each epoch, record who holds the terms' qualifying asset, on the terms' cadence.
2. **Compute:** split the epoch budget strictly pro-rata to balance × time, as the terms say, dropping holders below the terms' minimum reward. If nobody reaches it, there is no epoch to post.
3. **Build:** build the sum trees, one per shard of up to 2,048 leaves, and post the roots.
4. **Publish:** publish the leaf files (allocations, proofs and roots).
5. **Watch:** a watcher recomputes every root from the published file, recomputes the split from snapshots under the terms, and vetoes any mismatch inside the window. It also checks that each shard's `leaves` equals the number of leaves in its published tree, that no leaf is below the campaign's minimum, and, with a bounty, that the epoch has no more shards than it needs and was not posted early.
6. **Pay:** a keeper reads the published files in rounds and claims every leaf whose window has closed, for its beneficiary, so recipients only withdraw. A claim needs no signature from its beneficiary, so anyone holding the files can run one. With a bounty it earns ada for doing so; see `operator-bounty.md`.
7. **Reconcile:** for each campaign, report spend against qualifying balance-days.

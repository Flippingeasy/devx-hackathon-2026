# Sluice: the incentive campaign engine

An incentive campaign engine for Cardano. A funder locks a reward budget. An
operator computes each epoch's rewards off-chain and publishes them as Merkle
sum roots. Each root first sits in a challenge window. Once the window closes,
anyone can claim a reward with a short proof, and it is paid into
ContractsLibrary linear vesting.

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
| Anyone | none | submit claims; return expired shard funds to the funder |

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
  window: Int,               -- challenge window per epoch, in ms (>= min_window at creation)
  vest_duration: Int,        -- in ms, > 0
  recovery_grace: Int,       -- in ms, > 0: after vest_end + grace the funder may recover unclaimed vesting
  claim_deadline: Int,       -- POSIX ms; after it, unclaimed shard funds return to the funder
  next_epoch: Int,           -- the next epoch number to post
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
}
```

## Redeemers

```aiken
type SpendAction {
  PostEpoch { cont_ix: Int, shards: List<ShardSpec> }   -- campaign; operator
  TopUp { cont_ix: Int, amount: Int, fee_ix: Int }      -- campaign; owner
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

**Nothing but the paid amount leaves.** A continuation holds everything its
input held, except exactly what the action pays out:
- its reward asset falls by no more than that amount;
- when the reward is not ada, its ada does not fall at all.

Ada and reward funds beyond the tracked `budget` or `remaining` therefore stay
locked until the UTxO is closed, vetoed or reclaimed.

**Only genuine UTxOs are spent.** Every spend requires the spent UTxO itself to
hold its engine token: the campaign NFT for a campaign, a shard token for a
shard. A UTxO that merely sits at the engine address with a look-alike datum
can never be spent, so it can never take part in a transaction.

**Payments are tagged.** Every payment the engine demands to a party outside
itself carries an inline datum naming the input it answers for:

| Payment | Tag |
|---|---|
| Fee at creation | the seed's output reference |
| Fee at a top-up | the campaign input's output reference |
| Refund at a veto or reclaim | the shard input's output reference |
| Payout at close | the campaign input's output reference |

An output can therefore be counted once only, by one input. No other input of
this engine, of another deployment of it, or of any other script in the
transaction can pass the same output off as its own payment. Refunds and
payouts also carry no reference script and hold nothing besides ada and the
reward asset.

### Create campaign

Mint redeemer `CreateCampaign { seed, out_ix, fee_ix }`.

The transaction:
- spends `seed`, and no engine inputs;
- mints exactly `{#00‖id: 1}` under the engine policy;
- reads Settings as a reference input.

**`outputs[out_ix]`:**
- payment credential = engine script; any stake credential;
- inline datum `Campaign` with: the matching `id`, a 32-byte `terms`, `budget > 0`, `window > 0` and `window >= min_window`, `vest_duration > 0`, `recovery_grace > 0`, `claim_deadline > now + window`, `next_epoch = 0`, and a reward asset that is not the engine policy;
- a well-formed `owner` address (28-byte credentials, no pointer) and a 28-byte `operator` hash, since a malformed one would lock the funds for good;
- value holds at least `budget` of the reward asset, plus the NFT;
- value holds nothing else besides ada.

**`outputs[fee_ix]`:**
- pays `fee_address` at least the fee on `budget`, tagged with the seed;
- is not required when that fee is 0.

Settings must not be paused.

### Top up

Spend redeemer `TopUp { cont_ix, amount, fee_ix }`.

- The owner authorizes, with `amount > 0`, and the protocol is not paused.
- This is the only engine input, and nothing is minted under the engine policy.
- The continuation at `cont_ix` keeps the same address and datum except `budget += amount`. It holds the NFT, the new budget, and at least `amount` more of the reward asset than the input did.
- The fee output at `fee_ix` pays at least the fee on `amount` to `fee_address`, tagged with the campaign input.

### Post epoch

Spend redeemer `PostEpoch { cont_ix, shards }`, together with mint `MintShards`.

**Preconditions:**
- the operator authorizes;
- the protocol is not paused;
- this is the only engine input;
- the upper bound `hi` is finite, and `claimable_at = hi + window < claim_deadline`;
- `1 <= n <= 16` shards;
- every `ShardSpec` has a 32-byte root, `total > 0`, and `1 <= leaves <= 2048`;
- the totals add up to no more than `budget`.

**Outputs:**
- **`outputs[cont_ix]`:** the campaign continuation, at the same address, with `budget -= Σ total` and `next_epoch += 1`. It still holds the NFT and everything the input held except the allocated `Σ total`.
- **`outputs[cont_ix + 1 + i]`** for each `i`:
  - at the campaign's address;
  - its `Shard` datum built from `shards[i]`: `epoch = next_epoch`, `shard = i`, `remaining = total`, `claimed = zeros(ceil(leaves/8))`, the vesting schedule derived from `claimable_at`, and the remaining fields copied from the campaign;
  - `recovery_time = max(vest_end, claim_deadline) + recovery_grace`. The funder may recover unwithdrawn vesting only once both the vesting and the claim deadline have passed, so a reward claimed at any time up to the deadline can never be taken back at once;
  - holds at least `total` of the reward asset and exactly one shard token, and nothing else besides ada.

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
  - the datum is unchanged except for the new `claimed` and `remaining -= Σ amount`;
  - holds the shard token and everything the input held except the amounts paid, and nothing else besides ada and the reward asset.

Several shards may be claimed in one transaction. Each one's outputs are
positional, so no output can satisfy two shards.

### Veto

Spend redeemer `Veto { out_ix }`, on a shard.

- The upper bound is at most `claimable_at`, so the veto lands strictly before claims open.
- The owner or the guardian authorizes; the guardian is read from Settings. An owner's veto needs no Settings reference.
- `outputs[out_ix]` is the refund: at the owner's address, tagged with this shard's output reference, holding everything the shard held except its shard token.
- The transaction burns exactly one shard token of this campaign per engine input. Several shards of one campaign can therefore be vetoed together, each with its own refund; no other engine action can share the transaction.

### Reclaim

Spend redeemer `Reclaim { out_ix }`, on a shard; anyone may submit it.

- `now >= claim_deadline`.
- The refund and the burn follow the same rules as a veto, so several expired shards of one campaign can be reclaimed together.

### Close

Spend redeemer `Close { out_ix }`, on a campaign.

- The owner authorizes.
- This is the only engine input, and the campaign NFT is burned.
- `outputs[out_ix]` returns the unallocated budget to the owner's address, tagged with the campaign's output reference, holding everything the campaign held except its NFT. Shards already posted are unaffected.

## Invariants

1. **Conservation:** claims + fees + refunds + reclaims + the closing withdrawal add up exactly to the deposits. No path pays out more than a UTxO's tracked `budget` or `remaining`.
2. **Solvency:** each shard is funded with its root's `total`, and the sum tree caps the claims against it at `total`.
3. **One payment per leaf:** a leaf's bit flips once, and the amount paid equals the leaf's amount.
4. **Optimistic window:** nothing in an epoch can be claimed before `claimable_at`. Until then, the owner or the guardian can veto it and refund it in full. Every shard carries its own root, so no claim can ever use a stale or pending root.
5. **Exact vesting:** every claim output has the claimant as beneficiary and the campaign's schedule, locker and recovery time. One output belongs to one leaf, and because a claim's transaction holds no other script's inputs, it cannot double as anything else. The funder can never cancel a vesting position before the claim deadline plus the grace.
6. **On-chain fee:** the fee is paid on every deposit, at the Settings rate in force when the deposit is made, rounded up and never above 10%.
7. **Authenticity:** shard tokens are minted only when a campaign UTxO is spent with `PostEpoch`, and only the creation transaction can mint the campaign NFT. Only UTxOs that hold their engine token can be spent at all.
8. **Pause safety:** pausing stops only new money and new epochs. Claims, vetoes, reclaims and closing always stay available.
9. **No mixing:** create, top-up, post and close each run alone among engine inputs. Claims batch with claims; vetoes and reclaims batch with each other, within one campaign.
10. **Fixed terms:** a campaign's `terms` hash is set at creation and never changes: every continuation reproduces the datum except `budget` and `next_epoch`.
11. **No skimming:** a continuation keeps everything its input held, less exactly what the action pays out. A refund or closing payout returns everything the UTxO held. Claim outputs, refunds and payouts hold only ada and the reward asset, with no reference script.
12. **One payment, one input:** fee, refund and payout outputs are tagged with the input they answer for, so no output is ever counted twice.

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
  changes nothing but rounding.
- **`epoch`, `snapshots`:** the nominal epoch length and snapshot cadence, for
  readers.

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
| Vesting | whoever submits the claim | with the beneficiary, on full withdrawal |
| Fee | the depositor | with the fee address |

For an ada reward the builders add the min-ada on top of the tracked amount.
The whole `budget` or `remaining` can then be paid out without the output
falling below the minimum, and no claimant ever has to top up a shard.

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
  reference.
- **Splitting cannot pay, but identity is not checked.** A reward is
  `floor(budget × weight ÷ total weight)` plus at most one unit of rounding
  remainder, so a position split across `k` wallets changes its total by at
  most `k` of the reward asset's smallest units, and raises it by at most
  `k − 1`. The rule cannot tell one person from many, and nothing in it
  depends on the number of wallets. Capital that comes only for the reward
  still earns it.
- **Not audited.** ContractsLibrary v0.x is itself a pre-release.

## Off-chain loop

1. **Snapshot:** through each epoch, record who holds the terms' qualifying asset, on the terms' cadence.
2. **Compute:** split the epoch budget strictly pro-rata to balance × time, as the terms say. Splitting a position across wallets does not change its total reward, apart from rounding.
3. **Build:** build the sum trees, one per shard of up to 2,048 leaves, and post the roots.
4. **Publish:** publish the leaf files (allocations, proofs and roots).
5. **Watch:** a watcher recomputes every root from the published file, recomputes the split from snapshots under the terms, and vetoes any mismatch inside the window.
6. **Pay:** a keeper reads the published files in rounds and claims every leaf whose window has closed, for its beneficiary, so recipients only withdraw. A claim needs no signature from its beneficiary, so anyone holding the files can run one.
7. **Reconcile:** for each campaign, report spend against qualifying balance-days.

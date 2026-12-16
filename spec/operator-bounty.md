# Operator bounty and Aquarium payouts

Status: the bounty is implemented on chain and off chain, and tested on a local
devnet. The contract was reviewed by an AI agent. It is unaudited and not
deployed. It changes the engine's datums, fee tag, `TopUp` and `Claim`, so it
needs a new deployment with a new script hash. The deployment submitted to the
hackathon is untouched. The exact rules are in `campaign-engine.md`.

## Goal

Anyone may submit a claim today, but whoever does pays for it. This adds a
bounty, paid from the campaign's own funds, so that independent operators
(FluidTokens' Aquarium nodes first) have a reason to pay every recipient.

Target: an operator nets at least 5 ada per payout transaction.

## Rule

A campaign sets four values at creation. All but `bounty_budget` are fixed from
then on; the funder can add to that one with a top-up, which is not charged the
fee:

| Field | Meaning |
|---|---|
| `bounty` | lovelace one qualifying claim may take; 0 turns bounties off |
| `min_leaf` | smallest leaf that counts, in units of the reward asset, at least 1 |
| `bounty_batch` | leaves that count a claim must pay to qualify, at least 1 |
| `bounty_budget` | lovelace held for bounties and not yet given to a shard |

Each shard is funded with `bounty_left = bounty × ceil(leaves / bounty_batch)`,
moved out of `bounty_budget` by `PostEpoch`.

For one shard, a claim may take `bounty` if it

1. pays at least `bounty_batch` leaves of that shard worth `min_leaf` or more, or
2. leaves that shard with `remaining == 0` and pays at least one such leaf.

Otherwise it takes nothing, and is still valid: a recipient can always claim
alone. A claim that does both takes one bounty. The submitter takes it as
ordinary change.

The bounty is flat: a qualifying claim takes all of it, however many leaves it
pays. When `bounty > 0`, every shard of an epoch except the last must declare at
least `bounty_batch` leaves, so that small shards do not multiply bounties.

### Declining

The submitter does not choose whether a claim qualifies: the datum's
`bounty_left` falls by the bounty whenever it does. They may leave some or all
of the ada in the shard, where it stays until a reclaim returns it to the
funder. This is the simplest rule that cannot block a claim: the next datum
follows from the claim alone, no flag is needed, and a claim whose outputs have
no room for the bounty is still accepted. Nobody can collect a declined bounty
later.

### Why not a flat bounty on every claim

An operator would then send one transaction per recipient and collect the
bounty each time. The batch condition stops that. It does not stop a recipient
from splitting a position over many wallets; see "Splitting a position".

### Why the shard cannot run out

Full batches each pay `bounty_batch` distinct leaves, and at most one claim
finishes the shard. A leaf counts once, because the bitmap refuses it a second
time, and only if it is worth more than 0. With `L` leaves and batch `B`, at most
`floor((L - 1) / B) + 1 = ceil(L / B)` claims qualify. Claims that take no
bounty only lower that number. A property test runs random sequences of claims
to check it. If a shard still could not cover a bounty, the claim would take
nothing and pay its rewards.

## Invariants

1. A shard's ada falls by at most the ada reward paid plus the bounty taken.
2. `bounty_left` falls by exactly the bounty taken and never goes below zero.
3. With an ada reward, the shard always holds at least
   `remaining + bounty_left`: a bounty never consumes a reward.
4. A claim that does not qualify cannot reduce `bounty_left`.
5. With several shards in one claim, each is judged on its own leaves.
6. Veto and reclaim return the unspent bounty to the funder; close returns
   `bounty_budget`.
7. A pause never stops a claim or its bounty.

## Trust

The campaign's operator decides what each epoch contains, and could shape it to
earn more bounties. The contract stops the simplest way, an epoch of one-leaf
shards. It cannot see the tree behind a root, so these remain:

- declaring `leaves` higher than the tree holds, so that one leaf finishes a
  shard that claims to hold a full batch;
- posting many tiny epochs, each with one short shard;
- making up leaves of at least `min_leaf`.

`verify-epoch` flags, and with `--veto` vetoes:

- a shard whose `leaves` differs from its published tree;
- with a bounty, more shards than the leaves need, or a short shard before the
  last;
- leaves below the campaign's minimum;
- with a bounty, an epoch posted faster than the terms' epoch length, measured
  from the earliest epoch still on chain, or allocated over a shorter period.
  It allows a tenth of the length as slack. The first epoch has nothing to be
  measured against, and neither has a campaign whose terms name no length.

It also reports a campaign whose `min_leaf` is not its terms' minimum reward.
That is the campaign's fault and not the epoch's, so nothing is vetoed. Made-up
leaves show only when the amounts are recomputed from snapshots
(`--snapshots`). The loss is capped by `bounty_budget`, and the funder or
guardian can veto the epoch.

An epoch whose bounties exceed `bounty_budget` cannot be posted until the funder
tops up, even if the reward budget covers it.

A bounty pays whoever submits the claim, not the recipient. It is not charged the
fee, and it is a poor way to pay recipients: they get it only by winning the race
to submit.

## The minimum reward

There is one minimum, kept in two places that must agree. The campaign's terms
set `minReward` (terms version 2), and creation records it on chain as
`min_leaf`, or 1 when the terms set none.

`allocate` gives every holder `floor(budget × weight ÷ total weight)`, drops
everyone below the minimum at once, and splits the whole budget again among the
rest, until nobody is below. Holders of equal weight are kept or dropped
together. If nobody reaches the minimum, nothing is posted and the budget stays
in the campaign. `verify-epoch --snapshots` repeats the same steps.

So an honest epoch has no leaf below `min_leaf`. If one does, the keeper pays
small leaves beside a full batch, up to four of them when they fit and the claim
still earns enough, and keeps a leaf that counts for the claim that finishes the
shard.

## Splitting a position

Without a bounty, splitting a position over `k` wallets changes its rewards by
rounding only. It still collects the minimum ada of `k - 1` more vesting
outputs, where the reward does not cover it, at the expense of whoever claims.
With a bounty the campaign pays for that, and each extra leaf also adds to the
bounties on offer. Splitting can then gain something, and a minimum reward only
limits how much.

Write `b` for the bounty, `B` for the batch, `F` for the fee of a full batch,
and `a` for the minimum ada of a vesting output that the reward does not cover:
all of it for a token, and nothing for an ada reward of about 1.36 ada or more.

- Whoever splits and does not claim gains `a` per extra leaf.
- Whoever splits and also wins every claim gains `a`, and the operator's net on
  top. Over full batches that is

      g = (b - F) / B    per extra leaf

- A position worth `R` can be at most `R / m` leaves when the minimum is worth
  `m`, so the gain is at most about `(R / m) × g`, a share `g / m` of the
  reward. Doubling the minimum halves it.
- Bounties come whole. `k - 1` extra leaves add at most `ceil((k - 1) / B)`
  bounties to a shard, so a single extra leaf adds a whole one when the count
  was an exact multiple of `B`, and otherwise none. `g` is the average.

This leaves out the cost of withdrawing from each vesting output, so the real
gain is smaller. With the bounties recommended below:

| Minimum worth `m`, for a gain of at most | ada (`g` = 0.32 ada) | token (`g` = 2.07 ada) |
|---|---:|---:|
| 10% | 3.2 ada | 21 ada |
| 5% | 6.4 ada | 42 ada |
| 2% | 16 ada | 104 ada |
| 1% | 32 ada | 207 ada |

Recommended, for a gain of at most about 5%:

- **ada campaign:** a minimum of 7 ada (`--min-reward 7000000`). Never go below
  1.4 ada, where operators would have to top up the vesting outputs.
- **token campaign:** a minimum worth 42 ada at the token's price. The minimum
  is a fixed number of tokens, so it follows the price; leave room for a fall.

A minimum has its own cost: holders below it get nothing that epoch. Longer
epochs with larger budgets bring more of them above it.

## Costs

Measured on preprod from the keeper's three claims (five-leaf tree):

| | One leaf | Two leaves | Each extra leaf |
|---|---:|---:|---:|
| Size (bytes) | 1,146 | 1,581 | about 435 |
| Fee (ada) | 0.394 | 0.441 | about 0.047 |
| Memory units | 510,868 | 826,421 | about 316,000 |

A full 2,048-leaf shard has proofs of 11 steps. These are the costs of the
compiled script for one claim with a bounty, run on a complete transaction with
`aiken uplc eval`. Sizes are estimates, put together from the same transaction:

| Leaves | Reward | Memory units | CPU steps | Size (bytes) |
|---:|---|---:|---:|---:|
| 1 | token | 959,574 | 361,508,104 | about 1,900 |
| 16 | token | 8,868,874 | 3,605,404,273 | about 13,600 |
| 16 | ada | 8,449,059 | 3,479,149,421 | about 12,300 |
| Each extra leaf | token | 526,241 | 215,784,384 | about 780 |
| Each extra leaf | ada | 505,077 | 209,316,862 | about 700 |

The devnet's limits are 16,500,000 memory units, 10,000,000,000 CPU steps and
16,384 bytes. Memory alone would allow 30 leaves. Size binds first.

These were submitted to a local devnet (Yaci DevKit 0.12.0) and accepted, from
real shards, with the engine as a reference script and a keeper's own wallet
paying. Net is the change in that wallet's balance on chain:

| Shard | Reward | Leaves | Size (bytes) | Memory units | Fee | Vesting outputs | Bounty | Net |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 35 leaves | ada | 16 | | | 1.220 | 0 | 6.7 | 5.480 |
| 35 leaves | ada | 3 (the last) | | | 0.494 | 0 | 6.7 | 6.206 |
| 2,048 leaves | ada | 16 | 12,348 | 8,437,886 | 1.605 | 0 | 6.7 | 5.095 |
| 2,048 leaves | ada | 21 (the most) | 15,912 | 10,963,116 | 1.983 | 0 | 6.7 | 4.717 |
| 64 leaves | token | 16 | | | 1.340 | 27.998 | 34.8 | 5.463 |
| 2,048 leaves | token | 16 | 14,606 | 8,861,663 | 1.738 | 27.998 | 34.8 | 5.064 |
| 2,048 leaves | token | 17 (the most) | 15,454 | 9,387,873 | 1.821 | 29.748 | 34.8 | 3.231 |

Fees and amounts are in ada. The ada rewards were 2 to 4 ada, and the token has
a 6-byte name. One more leaf than "the most" was too large for a transaction.

The limit depends on how long the numbers are. `quoteClaim`, which prices a
batch when a campaign is created, takes the longest amounts, because a batch is
fixed for good while top-ups can raise the rewards. It allows 19 leaves with
ada, 17 with this token, and 16 with a token whose name has 32 bytes. So 16, the
default, always fits. A batch that no transaction can hold would leave only the
finishing bounty, and creation refuses it.

`measure_16_leaves_of_a_full_shard` and its ada twin repeat the 16-leaf claims.
`aiken check` reports 10,489,989 and 10,070,174 memory units for them, more than
the table, because it compiles tests with traces. With `--trace-level silent` it
reports 8,942,229 and 8,522,414.

With a token reward, the submitter also provides each vesting output's minimum
ada, which the recipient keeps. `bounty` must cover it:

    bounty >= 5 ada + transaction fee + bounty_batch × unfunded minimum ada

Creation computes this for a full shard, rounds it up to 0.1 ada, and refuses a
lower bounty unless `--allow-low-bounty` is given. `--bounty auto` takes the
computed one. For a batch of 16:

| Campaign | Fee | Vesting outputs | Required bounty | Per recipient |
|---|---:|---:|---:|---:|
| ada, minimum of 1.4 ada or more | 1.645 | 0 | **6.7 ada** | 0.42 ada |
| ada, no minimum | 1.645 | 21.654 | 28.3 ada | 1.77 ada |
| token, 6-byte name | 1.738 | 27.998 | **34.8 ada** | 2.18 ada |
| token, 32-byte name | 1.779 | 31.722 | 38.6 ada | 2.41 ada |

A full shard of 2,048 leaves offers 128 bounties: 857.6 ada, or 4,454.4 ada with
the token.

## Payout job

The `keeper` command is the payout job.

- Run it beside an Aquarium node, with its own wallet and process. It must not
  share a wallet with a liquidation bot.
- It reads what a claim earns off the built transaction, and skips and reports
  one that nets less than `--min-net`. By default a claim on a campaign with a
  bounty must not lose money, and a campaign without one is paid whatever it
  costs.
- It goes for full batches first, and tries shards in a random order so that
  operators do not all pick the same one.
- It treats "input already spent" as losing a race, not as an error: it reads
  the shard again and carries on.
- It reports what each transaction and each round earned.

If a shard has more small leaves than fit beside its last leaves that count, the
claims that pay them first earn nothing. The default keeper skips those, and so
the shard's last bounty; `--min-net any` pays them.

## Deposits held in lending pools

Rewards count holders of a token. FluidTokens' V4 deposits are separate pool
UTxOs, not a fungible receipt, so an off-chain adapter must turn pool UTxOs
into snapshots by owner. The contract does not change. How Whirlpool records
deposits is unknown, so the adapter keeps pool decoding behind one interface.

## Not covered

- Recipients still sign to withdraw from vesting.
- FluidTokens' scheduled transactions (Tanks) cannot carry a claim: `Claim`
  refuses inputs from other scripts, and that rule stays.
- Mainnet. This needs an independent review first.

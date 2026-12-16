# Campaign impact

`report` says what a campaign paid for. `campaign-impact` says what changed
while it ran: how far deposits rose, who brought them, what the extra ones
cost and how much stayed. It reads snapshots files only, never the chain.

## Periods

- **Before:** from the first snapshot to the campaign's start.
- **During:** from the start to the end, as far as snapshots reach.
- **After:** 7, 30 and 90 days past the end, or the days given.

Balances hold from one snapshot to the next. Nothing is assumed about time
outside the first and the latest snapshot: without a snapshot from before the
start the change is *unknown*, not the whole deposit. For a product that did not
exist before, `--launch` makes the level before a known zero.

So take snapshots **before** the campaign opens, through it, and for as long
afterwards as retention matters. Past balances are hard to rebuild later.

## Measures

| Measure | Definition |
|---|---|
| Change | average balance during, less average balance before |
| New wallets | average held during by wallets with nothing before |
| Added, withdrawn | rise and fall of wallets that were there before |
| Already there | the lesser of before and during, wallet by wallet: rewarded, but not extra |
| Cost per extra unit for a day | amount spent ÷ (change × days) |
| Kept | of each wallet's closing balance, what it still holds later |
| Rise left | later level less the baseline ÷ closing level less the baseline |
| Compared with | the same growth for another asset over the same time |

New + added − withdrawn is exactly the change. The closing balance is the last
snapshot *before* the end, since one taken at the end already shows who left when
rewards stopped. New money after the end counts towards the level, never towards
what was kept.

Costs are given, not guessed: rewards from the epoch files passed with `--epoch`
(leave out vetoed ones) and bounties with `--bounties`. Rewards count in full even
if some are never claimed. Two different assets are never added together.

## Limits

- **It does not prove cause.** Interest, prices and news move deposits too. A
  similar asset without a campaign (`--compare`) helps; it settles nothing.
- **A wallet is not a person.** Someone who moves to a new wallet reads as one
  withdrawal and one new wallet. The net change is unaffected.
- **The time before may be distorted** if the campaign was announced early.
- **Moves into an excluded script look like withdrawals.** With loan collateral
  excluded, borrowing against a fAsset lowers the count though the money stays in
  the pool. See [fluid-adapter.md](fluid-adapter.md).
- **It counts units, not value.** For fAssets that leaves out interest earned,
  which is right for deposits, and it says nothing of price.
- **Sparse snapshots hide moves.** The longest gap is printed for this reason.

# Rewarding Whirlpool lenders

Status: the resolver is written and tested. The part that reads Whirlpool's
loans is not: Whirlpool has not launched, and has published no contracts or
documentation. What follows about it comes from <https://whirlpoolfi.com/> and
its FAQ, read on 16 December 2026. The code is in `off-chain/src/fluid/`.

## What a deposit looks like

A depositor receives fAssets (fADA for ada), described as ordinary tokens. The
count stays the same while each one's value grows. They can be in three places:

| Where | Who earns | How it is found |
|---|---|---|
| A wallet | the wallet | the holder list, as `snapshot` reads today |
| Behind a loan | the holder of that loan's key token | looking through, below |
| Another script, such as a Minswap V4 pool | nobody, unless the terms say so | excluded, or reported |

## Looking through a loan

Each loan is an output of its own, and only the holder of its key token can
withdraw from it. A plain holder list would credit the loan script. `lookThrough`:

1. takes the fAsset's whole holder list and every output at the loan script;
2. checks that the two agree, address by address. If not, they were read on
   either side of a transaction, and it stops;
3. asks a decoder for each loan's key token, and the chain for its holder;
4. credits that holder, added to what they hold directly.

Every unit ends up credited, excluded with a reason, or unresolved with its
amount. The three must add up to the total, or it throws. These stay unresolved:

- a loan that cannot be read, or that the decoder does not recognise;
- a key token that nobody holds, or of which more than one exists;
- tokens or a key token at an unknown script, or at an address with no payment
  credential. A multisig is credited once it is listed in `ownScripts`. A key
  token inside another contract is not followed further.

Unresolved units raise everyone else's share, so `toSnapshotEntry` refuses a
report with any. Because anyone can send dust to a script, a campaign may set a
small tolerance, which should be published.

`PositionSource` is the only thing the rest of the code sees. A product that
records deposits some other way is a new source; one whose loans are controlled
by a key token is only a new `LoanDecoder`.

## Looped deposits

Deposit 1 ada, borrow `L` against the fADA, deposit that, and repeat. After `n`
rounds the fADA adds up to `(1 − L^(n+1)) / (1 − L)`, but the capital is still 1.

| Loan-to-value `L` | 50% | 70% | 75% | 80% | 90% |
|---|---:|---:|---:|---:|---:|
| Gross weight, 3 rounds | 1.88 | 2.53 | 2.73 | 2.95 | 3.44 |
| Gross weight, no limit on rounds | 2 | 3.33 | 4 | 5 | 10 |
| Through a second market (below) | 1.33 | 1.96 | 2.29 | 2.78 | 5.26 |

It pays whenever the reward rate on fADA is above the gap between the rates for
borrowing and lending ada. Whether Whirlpool will accept fADA as collateral for
an ada loan is not known. Refusing it closes only the direct loop: one can
borrow USDM against fADA, deposit it, borrow ada against the fUSDM and deposit
that. This reaches `1 / (1 − L²)`.

| Rule | Looping | Honest borrowers | Needs from the chain |
|---|---|---|---|
| Gross: count all | up to `1 / (1 − L)` | full credit | each loan's key token, and its holder |
| Net: take off ada debt | the direct loop earns nothing extra; the two-market loop still does if the ada debt sits in another wallet | full credit when they borrow another asset | also each loan's debt with interest, the fADA rate, and every loan owing ada, even with no fADA in it |
| Exclude collateral | never pays | nothing for fADA behind a loan | the loan script's hash |

**Recommended default: exclude collateral.** While loans are healthy, debt is
below collateral, so the fAssets someone holds freely are never worth more than
their own capital. That holds across any number of wallets, markets and rounds.
It also works today: list the loan script in the terms' `exclude`. The cost is
that someone who borrows USDM against fADA earns nothing on that fADA, which
should be said plainly in the campaign.

If a campaign must reward collateral, use net, and watch `uncoveredDebt`: it
lists debt whose owner has no fAssets to take it from. Gross suits only a
market where looping is impossible. The code has no default: the caller chooses
`gross` or `net`, or excludes the script.

## Count or value

**Within one pool, count fAssets.** All are worth the same at any moment, so
the split by count equals the split by value. Interest is already priced in:
a later depositor gets fewer fAssets for the same ada. Over an epoch the two
differ only by the interest earned within it, which is negligible for a day.

**Across pools, do neither.** One fADA and one fUSDM differ in price, decimals
and rate. Adding them needs a price feed, which can be wrong or pushed. Give
each pool its own campaign and budget, as one `asset` per terms file already
requires. Use value only in reports, such as cost per ada lent.

## Snapshots and terms

The snapshots file keeps its format. `asset` is the fAsset, and balances are
fAsset counts. With look-through, though, a balance means "controls", not
"holds", and version 1 of the terms cannot say so. Excluding collateral needs no
change. Version 2 adds only a minimum reward. For anything else, a later version
of `terms.ts` should add:

- `collateral`: `gross` or `net`;
- `loans`: each loan script's hash, and the name and version of its decoder;
- `ownScripts`, and the tolerance for unresolved units.

Otherwise a watcher cannot recompute the split, and the operator could change
the rule mid-campaign. The published report should go with each snapshot.

## Other limits

- **Snapshot timing.** Someone can deposit just before a snapshot and redeem
  after it, earning the whole interval. Short intervals and times not announced
  in advance limit this. Nothing here prevents it.
- **Forged loans.** Anyone can pay an output to the loan script. A decoder must
  check the loan's own NFT, or a forged debt could reduce a victim's share.
- **Minswap V4 pools.** Their fAssets belong to many liquidity providers through
  a fungible token, which key-token lookup cannot resolve. List the pool script
  in `exclude`.
- **Programmable tokens.** If an fAsset were a CIP-113 token, all of it could
  sit at one shared script, and everything would be unresolved.

## FluidTokens Lending V4, for reference

An adapter for V4 was considered and dropped. From the contracts at commit
`875d568`, and mainnet on 16 December 2026:

- There is no receipt token. A deposit is a pool output with an NFT, and the
  principal is what the output holds of `principalAsset` (`types/pool.ak:43`,
  `validators/pool.ak:101`). Minting checks the NFT, not the datum.
- `lenderAuth` names a key or a spend, withdraw or mint script
  (`types/general.ak:18`). All 156 genuine pools delegate to a PoolManager,
  whose datum named a key each time.
- Lent money leaves the pool for a loan output, and a bond goes to the lender
  (`pool_borrow_action.ak:358`). Counting only pools would miss it.
- The lender sets the collateral, so one could lend to oneself against almost
  nothing. Counting loans would need an approved list of terms.

## Questions for the Whirlpool team

1. What are the script hashes for loans, pools and each fAsset's policy? Can an
   upgrade change them?
2. What is the loan datum, and what identifies a genuine loan?
3. How is a loan's key token named? Is exactly one minted, can it be burned or
   reissued while the loan is open, and can one key control several loans?
4. When a script or multisig owns a loan, does it hold the key token at its
   address, or does the datum name it?
5. Can fADA back an ada loan? What are the loan-to-value and liquidation limits
   for each pair, and can they change?
6. How is debt with interest computed from the datum and the pool, and where is
   the fAsset rate read?
7. Can fAssets sit in any other protocol output, such as a pending order, a
   liquidation or the reserve?
8. Are any fAssets CIP-113 tokens?
9. Which Minswap V4 scripts will hold fAssets, and do those deposits count
   towards your own incentives?
10. Will there be a testnet deployment, and an SDK call that lists loans?

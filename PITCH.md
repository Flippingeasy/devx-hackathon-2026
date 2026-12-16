# Pitch: Sluice, an incentive campaign engine for Cardano

## The gap
- **The measurement.** AlphaGrowth's *Cardano DeFi Ecosystem Audit* (18 September 2026) scores Cardano's incentive and points infrastructure **28.8 out of 100**, against 90 for Ethereum. That is the second-lowest of its 25 categories.
- **What exists.** The audit found four distribution tools on Cardano, all of which dispense tokens: airdrops, claims and in-person QR campaigns. None of them provides campaign configuration, on-chain attribution, verifiable reward accounting or public campaign reporting. It counted zero campaign or attribution engines, and our own searches found none.
- **The impact.** The audit says this category "directly gates PRIME", the ₳120M treasury programme whose proposal budgets ₳27M for liquidity incentives.

## What we built
A funder locks a reward budget. Each epoch, an operator computes rewards off-chain and posts them as Merkle sum roots:

1. **Challenge window.** Each root first sits in a window where the funder or a protocol guardian can veto it.
2. **Claims.** Once the window closes, anyone can claim with a short proof, and the reward is paid into ContractsLibrary linear vesting.
3. **Fee.** The engine takes its fee on-chain at deposit time, at a rate set through ContractsLibrary Settings.

The design has these properties:
- **Solvent by construction.** Every node of the reward tree commits to the sums beneath it, so a shard funded with its root's total can pay every valid claim. Each leaf pays once.
- **Optimistic but safe.** A pending root can never pay out. Every shard carries its own root, which designs out the stale-root bug found in Merkl's 2025 audit. On preprod, an epoch posted with two altered amounts was flagged by the watcher and vetoed before it could pay.
- **Rules on chain.** Each campaign stores the hash of its published reward rules, so anyone with balance snapshots can recompute an epoch and hold the operator to them.
- **Splitting earns nothing.** Rewards are strictly pro-rata to balance × time, so a position split across wallets changes its total by at most one of the reward asset's smallest units per wallet. (This holds for the rewards. A campaign that pays operators a bounty, or a claimer who covers minimum ada, changes the sum: see `spec/operator-bounty.md`.) A randomised test checks the bound.
- **Claims need no trust.** Anyone may submit a claim, and the contract fixes the beneficiary, the amount and the vesting schedule, so no website, relay or dependency in between can send a reward elsewhere. A keeper uses this to pay every recipient once each window has closed, so recipients only withdraw.
- **Vesting by default.** Every reward is paid into linear vesting on the campaign's schedule, so rewards unlock over time.
- **Pluggable roles.** The funder, operator and guardian are each a credential: a key, a ContractsLibrary smart wallet or a DAO.
- **Two off-chain implementations.** Every engine transaction also exists as a Tx3 template, submitted on a devnet in CI.

## Who pays
- **Incentive funders.** First, PRIME's operating group. Its performance fees are tied to verified, qualifying TVL growth, and the audit says no one can yet reconcile reward spend against that.
- **Protocols paying emissions.** In seven Minswap pools, rewards make up 51–98% of the yield.

## How it earns
- **The fee.** A fee on every campaign budget, collected on-chain when the funds are deposited. The benchmark is Merkl, which charges 3% falling to 1.5% at volume, 0.5% for airdrops, and earns about $1.84M a year.
- **Later.** A premium for managed campaigns (we run the reward computation and the watcher), and revenue shares for distribution partners.
- **Why a fee and not a subscription.** Products priced as a share of the flow they handle survived 2026; standalone tooling sold by subscription did not (Sablier and Tally).

## What it could earn
At a 2% fee, every ₳1M of campaign budgets routed through the engine earns ₳20,000, about $2,600 with ADA at about $0.13. Running costs are small: an indexer, a watcher and the transaction fees of posting epochs.

If all of PRIME's ₳27M for liquidity incentives ran through the engine over eight months, it would earn roughly ₳51,000–₳101,000 a month, about $6,500–$13,000. That is an upper bound. It is a lean business that grows with Cardano DeFi, not a venture forecast.

## Why now
- **The score.** E1 scores 28.8, there are zero engines, and the audit calls the reconciliation "not currently possible".
- **The timing.** PRIME's incentive phase is opening.
- **The urgency.** Cardano DeFi TVL is down about 41% since the audit's August cut, and rented liquidity leaves when subsidies end.

## What we do not claim
- That one wallet is one person, or that rewards cannot be farmed with real capital. The reward rule needs no identity, because nothing in it depends on the number of wallets.
- An audit. An independent review found seven issues, all now fixed and kept as regression tests, but that is not an audit, and ContractsLibrary itself is an unaudited preview.
- That we are the first such engine. We say the audit counted none and our searches found none.
- Any revenue forecast beyond the arithmetic above.

## Sources
- AlphaGrowth, *Cardano DeFi Ecosystem Audit*, 18 Sep 2026 (pp. 12, 62)
- PRIME treasury proposal
- Merkl fee model and technical overview
- DefiLlama fees and TVL APIs

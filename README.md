# Incentive campaign engine for Cardano

An entry for the Cardano DevX Hackathon 2026, generated with
[cardano-init](https://github.com/input-output-hk/cardano-init) and built on
[ContractsLibrary](https://github.com/input-output-hk/contracts-library).

A protocol that wants to reward its users locks a budget in a campaign. Each
epoch, an operator works out who earned what and posts the result on chain as
Merkle sum roots. Every root waits out a challenge window in which the funder or
a guardian can veto it. After that, anyone can claim a reward with a short
proof, and it is paid into ContractsLibrary linear vesting for its beneficiary.
The engine takes its fee on chain when a budget is deposited.

- [`spec/campaign-engine.md`](spec/campaign-engine.md): the full specification.
- [`PITCH.md`](PITCH.md): who pays, how it earns, and why now.

## Why

AlphaGrowth's *Cardano DeFi Ecosystem Audit* (18 September 2026) scores
Cardano's incentive and points infrastructure 28.8 out of 100, the
second-lowest of its 25 categories. It found tools that hand out tokens, but
none that offers campaign configuration, on-chain attribution of rewards to a
campaign, verifiable reward accounting or public campaign reporting.

This project builds all four. A campaign's budget, schedule and a hash of its
reward terms live on chain. Every reward is paid from a shard that names its
campaign and epoch. The reward lists are published and bound to the chain by
their roots, and anyone with balance snapshots can recompute an epoch under the
campaign's terms.
And the web app and the `report` command reconcile what each campaign funded,
allocated and paid against the balances that earned it. What it does not do yet
is prove on chain which deposits a campaign attracted; that is the next step.

## How it works

| Step | Who | What happens on chain |
|---|---|---|
| Create | Funder | Locks the budget with the campaign's schedule and a hash of its reward terms, and pays the fee. A campaign NFT marks the UTxO as genuine. |
| Post epoch | Operator | Moves part of the budget into up to 16 shards. Each shard holds a Merkle sum root, the total it commits to, and a bitmap of paid leaves. |
| Veto | Funder or guardian | Before the window closes, burns a shard, or a whole epoch at once, and refunds it in full. |
| Claim | Anyone | After the window, proves leaves against a shard's root. Each leaf pays once, into a vesting UTxO for its beneficiary. |
| Withdraw | Beneficiary | Withdraws vested funds with ContractsLibrary's own vesting claim. |
| Reclaim | Anyone | After the claim deadline, returns what was never claimed to the funder. |
| Top up, close | Funder | Adds budget (and pays the fee on it), or closes the campaign and gets the unallocated budget back. |

What the validator guarantees, each with tests:

- **Solvency.** Every node of a reward tree commits to the sums beneath it, so
  the claims against a root can never add up to more than the total the shard
  was funded with.
- **One payment per leaf**, for exactly the leaf's amount, to exactly its
  beneficiary, on the campaign's vesting schedule.
- **No payout before the window closes.** Every shard carries its own root and
  opening time, so a pending or stale root can never pay.
- **Fees on chain.** The fee is rounded up and paid in the deposit transaction.
  The rate comes from Settings, and the engine never charges more than 10%.
- **Nothing skimmed.** A continuing UTxO keeps everything it held, less exactly
  what the action pays out, and a refund returns everything.
- **Late claims are safe.** The funder cannot take back a vesting reward until
  the claim deadline and a grace period have both passed.
- **One payment, one input.** Fees, refunds and payouts are tagged with the
  input they answer for, so no output can be counted twice, even across two
  deployments of the engine. A claim shares its transaction with no other
  script.
- **Pausing is safe.** A pause stops new money and new epochs. Claims, vetoes,
  reclaims and closing always stay available.

The limits are in the spec under
[Limits and trust](spec/campaign-engine.md#limits-and-trust). In short: the
operator is trusted to post correct roots, which is why the window and the veto
exist; rewards are neutral to wallet splitting but not Sybil-proof; and nothing
here has been audited.

## How it uses ContractsLibrary

| Contract | Use |
|---|---|
| **Settings** (`settings_typed`) | Holds the engine's parameters: fee rate, fee address, guardian, minimum window and pause flag. The engine reads it as a reference input, and changes go through its propose, delay and apply cycle. |
| **Linear vesting** | Every claim creates one vesting UTxO. The engine pins every field of its datum, and beneficiaries withdraw through the library's claim. |
| **Authorization** | The funder, operator and guardian are credentials, so each can be a key, a smart wallet or a DAO. |

## Run it

You need [just](https://just.systems), [Aiken](https://aiken-lang.org) v1.1.24
and Node 22 or later. The devnet test also needs
[Yaci DevKit](https://devkit.yaci.xyz) (`npm install -g @bloxbean/yaci-devkit`).

```bash
just build      # validators, off-chain library, frontend
just test       # Aiken tests, unit tests, then an end-to-end run on a local devnet
just frontend   # the web app against preprod, on http://localhost:5173
```

The web app reads preprod through public Koios with no setup. To use your own
Blockfrost or Demeter key, copy `frontend/.env.example` to `frontend/.env` and
fill it in. See [`frontend/README.md`](frontend/README.md).

To run the operator's side yourself, copy `off-chain/.env.example` to
`off-chain/.env.local`, add a funded preprod wallet's mnemonic, and use the
recipes in `off-chain/Justfile`:

```bash
just -f off-chain/Justfile settings-init --fee-bps 200 --min-window 1h
just -f off-chain/Justfile deploy-ref
# A campaign rewarding the holders of <asset> (POLICY.NAME, both hex):
just -f off-chain/Justfile campaign-create --budget 500000000 --asset <asset> --window 1h --vest 30d --deadline +90d
# Through the epoch, record who holds the asset; then split the epoch's budget:
just -f off-chain/Justfile snapshot <asset>
just -f off-chain/Justfile allocate snapshots.json --budget 100000000 --out allocations.json
just -f off-chain/Justfile epoch-post <campaign> allocations.json
# Anyone can check the epoch against the snapshots and the campaign's terms:
just -f off-chain/Justfile verify-epoch epochs/<campaign>/epoch-0.json --snapshots snapshots.json
# After the challenge window:
just -f off-chain/Justfile claim epochs/<campaign>/epoch-0.json
just -f off-chain/Justfile withdraw
just -f off-chain/Justfile report
```

## Layout

```
├── on-chain/     Aiken: the engine validator, the Merkle sum tree, the bitmap
├── off-chain/    TypeScript: transaction builders, reward allocation, epoch files, CLI
├── frontend/     Vite + React: campaigns, claims, vesting, campaign creation
├── devnet/       Yaci DevKit: the local chain the end-to-end test runs on
├── blueprint/    the CIP-57 blueprint, written by the on-chain build
└── spec/         the protocol specification
```

## Tests

- **On-chain:** unit tests for every action and for the attacks each rule
  exists to stop, including double claims, forged amounts, altered vesting
  terms, early claims, short fees, skimmed funds and one output serving two
  shards. Property tests run the Merkle tree, the bitmap, the fee and claims
  over random inputs.
- **Independent review:** a second reviewer, an AI agent given only the code
  and the spec, reported seven issues, each demonstrated by a test that the
  validator then accepted. All are fixed, and every one is kept as a
  regression test in the last section of `on-chain/validators/engine.ak`.
- **Off-chain:** every transaction is built and run against the compiled
  validator. Further tests cover the Merkle tree (checked against the Aiken
  implementation by a shared test vector), the data encodings and the reward
  split.
- **Frontend:** datum decoding, proofs, bitmaps, epoch files and vesting maths.
- **End to end:** on a local devnet, a campaign is created, an epoch posted, one
  shard vetoed, a batch claimed, a vested reward partly withdrawn through the
  library's vesting contract, a double claim refused, and the rest reclaimed
  after the deadline.

## Preprod deployment

Deployed on 10 December 2026. `frontend/src/deployment.json`,
`off-chain/settings.json` and `off-chain/engine.json` point at it.

This deployment runs the validator as it stood before the review fixes and the
campaign terms of 11 December, so the current code does not drive it. It will
be replaced by a deployment of the current validator, and this section with it.

| What | Value |
|---|---|
| Engine script hash and policy ID | `cb4e005c1033f66f3e2468f45183c19652e44d2700b4bf26fea18528` |
| Engine address | `addr_test1wr95uqzuzqelvme7y350g5vrcxt99ezdyuqtf0exl6sc22q9zgsf6` |
| Engine reference script | `9b2ee0e06c820a5974e31dc72834dae3d8b3dfd5a6f765d9b72ccd5ad745a011#0` |
| Settings policy ID (token name `settings`) | `4db51187d6171e87aa4a98500b17c9006336434a52c8bffc3d11b8ca` |
| Settings address | `addr_test1wpxm2yv86ct3apa2f2v9qzcheyqxxdjrfffv30lu85gm3js5ntdxz` |
| Linear vesting script hash (ContractsLibrary) | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` |
| Linear vesting address | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |
| Demo token `DEMO-LP` policy ID | `600af10edd5d1cbc6f3623e57267d631b9258219bf47d30d562a1fd6` |

A first campaign, `854a52252bf5ecbdcf425e997ac00401ab03b0f4b3a74910742a19fd`,
rewards the holders of `DEMO-LP` in test ada:

| Step | Transaction |
|---|---|
| Launch Settings | `83a13f6426036db4e9f16da15208e3edc0989fa21a0e46e3a8482b6cd40990c7` |
| Mint the demo token to three holders | `59750e098bfb50de646ce6271d503ede2e05be5ea290f6495eb75068dd3e9dbb` |
| Create the campaign (500 test ada) | `0e0ed4bcaf0830a493b844f0674f12a583f6ba93b139df0b75f8ab5673824369` |
| Post epoch 0 (100 test ada, three rewards) | `8ea2f6975b7ddb85bba1f64cba11b9a7287edd9c38a0ae1f357658c4750dd3d8` |
| Claim one reward into vesting | `706c195b78eb5f4b12484bb240bf510378efac98a5e6e8f0d83f185800db5ab1` |

The epoch's rewards came from two holder snapshots, in
[`demo/snapshots.json`](demo/snapshots.json); the split is in
[`demo/allocations.json`](demo/allocations.json), and the published epoch file
is `frontend/public/epochs/854a52252bf5-epoch-0.json`. Two rewards are still
unclaimed.

## Team

- CSteenkamp

## Pre-existing and open-source work

Everything in this repository was written during the hackathon, except:

- **The first commit**, which is cardano-init's generated project: the
  Justfiles, the devnet scripts, the provider and Settings wiring in
  `off-chain/`, and a gift-card example that has since been removed.
- **Libraries**, used unmodified as dependencies:
  [ContractsLibrary](https://github.com/input-output-hk/contracts-library)
  (`contracts-library-aiken` v0.1.0 and `@contracts-library/meshjs` 0.2.0),
  the [Aiken standard library](https://github.com/aiken-lang/stdlib) v4.0.0,
  [MeshJS](https://meshjs.dev) 2.0.1, [Yaci DevKit](https://devkit.yaci.xyz),
  Vite, React, Vitest and `@noble/hashes`.
- **Ideas.** The optimistic Merkle-root design follows
  [Merkl](https://docs.merkl.xyz/merkl-mechanisms/technical-overview). The gap
  comes from AlphaGrowth's audit.

The code was written with the help of Claude Code, as the commit trailers show.

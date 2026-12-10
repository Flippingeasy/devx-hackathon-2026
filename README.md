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

This project builds all four. A campaign's terms live on chain. Every reward
is paid from a shard that names its campaign and epoch. The reward lists are
published and bound to the chain by their roots, so anyone can recompute them.
And the web app and the `report` command reconcile what each campaign funded,
allocated and paid against the balances that earned it. What it does not do yet
is prove on chain which deposits a campaign attracted; that is the next step.

## How it works

| Step | Who | What happens on chain |
|---|---|---|
| Create | Funder | Locks the budget with the campaign's terms and pays the fee. A campaign NFT marks the UTxO as genuine. |
| Post epoch | Operator | Moves part of the budget into up to 16 shards. Each shard holds a Merkle sum root, the total it commits to, and a bitmap of paid leaves. |
| Veto | Funder or guardian | Before the window closes, burns a shard and refunds it in full. |
| Claim | Anyone | After the window, proves leaves against a shard's root. Each leaf pays once, into a vesting UTxO for its beneficiary. |
| Withdraw | Beneficiary | Withdraws vested funds with ContractsLibrary's own vesting claim. |
| Reclaim | Anyone | After the claim deadline, returns what was never claimed to the funder. |
| Top up, close | Funder | Adds budget (and pays the fee on it), or withdraws the unallocated budget. |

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
  what the action pays out.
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
just -f off-chain/Justfile campaign-create --budget 500000000 --window 1h --vest 30d --deadline +90d
just -f off-chain/Justfile allocate snapshots.json --budget 100000000 --out allocations.json
just -f off-chain/Justfile epoch-post <campaign> allocations.json
just -f off-chain/Justfile verify-epoch epochs/<campaign>/epoch-0.json
just -f off-chain/Justfile claim epochs/<campaign>/epoch-0.json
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
  shards.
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

Not deployed yet. The script addresses, policy IDs and example transactions
will be listed here.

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

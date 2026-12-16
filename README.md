# Sluice

An incentive campaign engine for Cardano: reward campaigns you can verify.

An entry for the Cardano DevX Hackathon 2026, generated with
[cardano-init](https://github.com/input-output-hk/cardano-init) and built on
[ContractsLibrary](https://github.com/input-output-hk/contracts-library).

A protocol that wants to reward its users locks a budget in a campaign. Each
epoch, an operator works out who earned what and posts the result on chain as
Merkle sum roots. Every root waits out a challenge window in which the funder or
a guardian can veto it. After that, anyone can claim a reward with a short
proof, and it is paid into ContractsLibrary linear vesting for its beneficiary.
The engine takes its fee on chain when a budget is deposited.

- <https://sluice.flippingeasy.workers.dev>: the web app, hosted, on preprod.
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
allocated and paid against the balances that earned it. Attribution here means
tracing every reward to its campaign and epoch. The `campaign-impact` command
compares deposits before, during and after a campaign, with what the extra ones
cost and how much stayed ([spec](spec/campaign-impact.md)); it shows what changed,
not that the campaign caused it. [`operator/`](operator/README.md) packages the
keeper as a container, for anyone who wants to run one.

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

Rewards do not have to wait for their recipients. A claim needs no signature
from its beneficiary and can pay only into that beneficiary's vesting UTxO, so
anyone can submit it for them. The `keeper` command does so in rounds: each
round reads the epoch files it is given and claims every leaf whose window has
closed, and the next starts after a pause, or sooner when a window it is
waiting for closes. Recipients only withdraw. Whoever runs it pays the
transaction fees, from a wallet at a key address, and the minimum ada of a
vesting output whose reward does not cover it. A campaign can pay them back, and
more, with a [bounty](spec/operator-bounty.md) for each full batch of claims;
this is newer than the deployment on preprod and not part of it.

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
exist; splitting a position across wallets changes its rewards by rounding
only, but the reward rule cannot tell one person from many, and where a campaign
pays operators a bounty, or the claimer covers a vesting output's minimum ada,
splitting can gain a little, which a minimum reward limits; and nothing here has
been audited.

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

`build` and `test` also check the Tx3 templates and run them on a devnet when
the Tx3 toolchain is installed (`just -f tx3/Justfile toolchain`); without it
they say so and carry on.

The web app reads preprod through public Koios with no setup. To use your own
Blockfrost or Demeter key, copy `frontend/.env.example` to `frontend/.env` and
fill it in. See [`frontend/README.md`](frontend/README.md).

The hosted copy at <https://sluice.flippingeasy.workers.dev> is the same app,
served by the Cloudflare Worker in [`hosting/`](hosting/README.md). The Worker
also relays the app's chain requests to a provider and adds the key on the
server, so the page holds none; it passes on only the requests the app makes.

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
# Or leave a keeper running: it claims for every recipient once each window has closed.
just -f off-chain/Justfile keeper
just -f off-chain/Justfile withdraw
just -f off-chain/Justfile report
```

## Layout

```
├── on-chain/     Aiken: the engine validator, the Merkle sum tree, the bitmap
├── off-chain/    TypeScript: transaction builders, reward allocation, epoch files, keeper, CLI
├── frontend/     Vite + React: campaigns, claims, vesting, campaign creation
├── tx3/          Tx3: the same transactions as templates, a second off-chain implementation
├── hosting/      Cloudflare Worker: serves the web app and relays its chain requests, key kept server-side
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
  implementation by a shared test vector), the data encodings, the keeper's
  rounds and the reward split, including a randomised check that splitting a
  position across wallets moves its total by at most one unit per wallet.
- **Frontend:** datum decoding, proofs, bitmaps, epoch files and vesting maths,
  and that the recorded deployment is the script this build compiles to.
- **Tx3:** every template in [`tx3/main.tx3`](tx3/README.md) is resolved,
  signed and submitted on a devnet, where the compiled validator accepts it;
  altered ones (a short fee, an early claim, a stranger's veto) are refused.
  The same transactions are then replayed through Aiken's simulator.
- **Hosting:** which requests the relay passes on and which it refuses, what
  it sends upstream, that the key reaches no response and no log, and the
  response headers of the site and the relay
  (`just -f hosting/Justfile test`, which also does a dry run of the deploy).
- **End to end:** on a local devnet, a campaign is created, an epoch posted, two
  of its shards vetoed, a batch claimed, a vested reward partly withdrawn
  through the library's vesting contract, a double claim refused, a second
  epoch paid out in full by the keeper, and the rest reclaimed after the
  deadline. A second test pays bounties to keepers with wallets of their own,
  checks their balances, lets two race for one shard, and submits the largest
  claims that fit from full shards.

## Supply chain

A campaign's funds do not depend on the software between a claimant and the
chain.

- **No website can redirect a reward.** Anyone may submit a claim, and the
  validator fixes the beneficiary, the amount and the vesting schedule of
  every payout. The web app, the hosted relay and their dependencies hold no
  wallet keys and have no say over a campaign's funds. A compromised page
  could still ask a wallet to sign away the wallet's own funds; the wallet
  shows every transaction before signing.
- **The hosted page runs only its own scripts.** Its Content-Security-Policy
  allows scripts and styles from its own origin alone, with no inline script
  and no `eval`, and forbids framing
  ([`hosting/`](hosting/README.md#response-headers)). So a script injected
  into the page does not run, and none can be loaded from another host. Code
  already in the bundle is not held back by it.
- **A wrong epoch can be stopped, whatever posted it.** The operator's tool
  holds a signing key and decides the amounts, so it is where a bad dependency
  could do harm. An epoch it posts cannot pay more than its total, or anything
  before its window closes. Until then `verify-epoch` recomputes it, and the
  funder or the guardian can veto it, as with the altered epoch
  [on preprod](#preprod-deployment). An epoch that nobody checks does pay.
- **The deployed validator is the one in this repository.** CI fails unless
  the committed `blueprint/plutus.json` is what the sources compile to, and a
  test fails unless the engine hash recorded in `frontend/src/deployment.json`
  (the one [below](#preprod-deployment)) is that blueprint's script with the
  recorded Settings. The web app builds no transaction when the two differ.
- **Dependencies are pinned.** The four `package-lock.json` files lock every
  npm package to a version and an integrity hash, all from the npm registry,
  and `aiken.lock` locks the Aiken libraries to tagged releases. CI runs every
  action at a fixed commit, and Aiken, Yaci DevKit and the Tx3 toolchain at
  fixed versions.
- **CI holds no secrets.** Its token is read-only. The hosted copy is deployed
  by hand, and its provider key is a Worker secret that is in no file of this
  repository.
- **What `npm audit` still lists**, on 12 December 2026. In `off-chain` and
  `frontend`: `undici` 5 with the `@fastify/busboy` inside it, and the five
  packages that lead to them. They come in through Mesh's UTxO RPC provider
  (`@utxorpc/sdk`), which nothing here constructs, and no `undici` 5 release
  is patched. In `frontend` and `tx3`: low-rated notes on `elliptic`, through
  the browser polyfills and the Tx3 SDK, for which npm offers only a
  downgrade of the package that brings it in. `hosting` has none.

## Preprod deployment

Deployed on 11 December 2026 from the current validator.
`frontend/src/deployment.json`, `off-chain/settings.json` and
`off-chain/engine.json` point at it.

| What | Value |
|---|---|
| Engine script hash and policy ID | `e1f26c0de7cbc4dde752d54eb407c4a1bf2e6cec1f8a418e4047c4e0` |
| Engine address | `addr_test1wrslymqdul9ufh082t25adq8cjsm7tnvas0c5svwgprufcqqf47cg` |
| Engine reference script | `957bc78c76ed884dd3bfc75012a8dfe86debe8a94da0ac3533decce27274b7d4#0` |
| Settings policy ID (token name `settings`) | `4db51187d6171e87aa4a98500b17c9006336434a52c8bffc3d11b8ca` |
| Settings address | `addr_test1wpxm2yv86ct3apa2f2v9qzcheyqxxdjrfffv30lu85gm3js5ntdxz` |
| Linear vesting script hash (ContractsLibrary) | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` |
| Linear vesting address | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |
| Demo token `DEMO-LP` policy ID | `600af10edd5d1cbc6f3623e57267d631b9258219bf47d30d562a1fd6` |
| Terms hash of all three campaigns | `8dacd8f013c8d28372087b551e30f99569974eef3c2d7f0f4aef344110b9ab0f` |

**Showcase campaign** `9b2383d1c356361c4f4f30b5f084b2b67bcaf39dde427c921aa35f5a`
rewards the holders of `DEMO-LP` in test ada, pro-rata to balance × time:

| Step | Transaction |
|---|---|
| Launch Settings (10 December) | `83a13f6426036db4e9f16da15208e3edc0989fa21a0e46e3a8482b6cd40990c7` |
| Create the campaign (1,000 test ada, with its terms hash) | `3f332f4472416738ccb353c8c7018016849b68b481aee1f7a59ab9d89bf1c009` |
| Mint 2,000 more `DEMO-LP` to one holder, between two snapshots | `13cbe8c0cdff051d9d48398146780f4bd18794b55bf800479c63733d3922704a` |
| Post epoch 0 (100 test ada, three rewards) | `ac8221348cfc5d407ab2b417e2b3f4fc500b593a8943a692dcac599e21e97312` |
| Post epoch 1 with two amounts altered on purpose | `795737e8aecf68ef99d9330333343f65ef5fb1e37e05f1ad93d12e6a431a47d2` |
| The watcher flags both amounts and vetoes epoch 1 | `b3f167bd65be6add2156535716d6a8626ef9e4c46486f37ddc340e5ac76b8f36` |
| Post the honest split as epoch 2 (80 test ada) | `4cef5466fe332a21aeddab2a98002d04e8307b81b733ee0cf8589e53d4a85f49` |
| Claim a reward of epoch 0 into vesting | `4c5120dd19b343d120bfb67217e2dccb2ddb793a02dea0c86e7443a06e26af33` |
| Claim another holder's reward for them, as a relayer | `4f72b1446c5139c76ddc7d2a26151db4e07b3b80819910ed4b974e553ab1125b` |
| Withdraw what has vested, through the library's vesting contract | `89c195d53054f4562bde8d0480a47296de36edeea3879e093f684fc0c087af35` |
| Post epoch 3 (90 test ada, four rewards, after a new holder joined) | `99f9c769e82980a74e5cdaa7c56d07ecbcaf9c39ad26e162c6eca5e992bed54e` |
| Post epoch 4 (100 test ada, five rewards) | `5c878cf4f544205e643f26ebb161e2608df69aaccb5832b6ac5c7f796231cb28` |
| Claim a reward of epoch 4 in the web app, signed in a browser wallet | `92bba0cc37e87517972f11931fbfd88846d842058392607601223363239809ba` |
| Withdraw from that vesting position in the web app, same wallet | `b4f8fe6476ca4e9f64b8de394c5674055937b1d794a9e2b79e638ff738ec5147` |
| Claim a reward of epoch 3 from the command line, read and submitted through the hosted site's relay | `18950be77232a06d2842ddf1d60a7b010a2425c1114e1130dc3ac5de49010e7b` |
| Withdraw again on the hosted site, signed in a browser wallet and submitted through its relay | `63077c8dcdb380fd6615ed46f7a3c193ae2e81dad6f34517d3a02ba1047284b7` |

**Short campaign** `1c5f1fa8edbc0901418f180553333a9d2b28316ab7765b14e89db96d`
had a 30-minute claim deadline, so that its whole life could run in a day:

| Step | Transaction |
|---|---|
| Create the campaign (60 test ada) | `9d29637e89d69d93a1405c31e7246f823994f7647d8e23a840a733048a92eb13` |
| Post epoch 0 (30 test ada) | `336f999eaa3ac9a95b92b8d66c511c147a6381ed9350620bcbeb36e997c3bc0e` |
| Claim one reward into vesting | `affe859865f3786b43147e69b34f3ff481c37be8e86117b3b5ed1753d9c15e58` |
| Withdraw it, fully vested | `76dc34e308dcfcb504e2eca81e4faef7b03087c8314cf18d5cd1072870f02ac1` |
| Reclaim the unclaimed rewards after the deadline | `47d48a8adc2952f6962786656efd2e4fcc76d5718057c19c1085f785ced748a0` |
| Close the campaign: the unallocated budget returns to the funder | `f25fac7d88338533c4555266c0c7bc95aa0528c880367276ef29f841b2ec624e` |

**Keeper campaign** `aeba48e952d486c06ea6ac6ecc6850c1331854148a5e1367a39fc1bb`
was paid out by the keeper alone, on 13 December. `keeper --batch 2` was left
running while the epoch was still inside its window, and no recipient
submitted anything:

| Step | Transaction |
|---|---|
| Create the campaign (40 test ada) | `25f39fd0959e7bcdc937d05588460a4d6db24edb3d326df4edb2abdbce4fd6f6` |
| Post epoch 0 (30 test ada, five rewards); claims open at 09:45:21 UTC | `968cf90c736fe5765aac1ee13e746ff66bb2e38d06d12f085903d239bd0408f6` |
| The keeper pays two rewards into vesting, in the block of 09:46:06 UTC | `ccaa63a9f662462dd6686d9e80a5cffcd969c6d22660590caaffd07efc8f5ff3` |
| It pays two more | `e41e63af7519c23b2dcc573904d901355bf8484221c439d44a42df3c8ace50a4` |
| It pays the last one | `70bd0480bacb7a571f0fdd4e5508de35a302cd233bf3a692a50dda65d3089d25` |
| Reclaim the emptied shard after the deadline: its deposit returns to the funder | `9c3399392ae7fe5e094112e71d9f8e1f8cbd735ed24fa41f6c848bd4a1eed49c` |
| Close the campaign: the unallocated 10 test ada returns to the funder | `26db89dd4c37b15cc69e611c9ceb945a5654783eb788c38fb8bbff560723034b` |

Between the three campaigns, every action has run on preprod: create, post,
veto, claim, withdraw, reclaim and close.

[`demo/`](demo/README.md) holds the snapshots and splits behind every epoch,
with the commands to recompute them.

An earlier deployment of 10 December (engine
`cb4e005c1033f66f3e2468f45183c19652e44d2700b4bf26fea18528`) ran the validator
as it stood before the review fixes. It is superseded.

## Team

**Flippingeasy**

- Christiaan ([CSteenkamp](https://github.com/CSteenkamp))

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
  the [Tx3](https://docs.txpipe.io/tx3) toolchain and SDK, the Aiken fuzz
  library, Vite, React, Vitest, and Cloudflare's Wrangler for the hosted copy.
- **The Tx3 test harness.** `tx3/tests/devnet.ts` is adapted from
  ContractsLibrary's Tx3 devnet harness, and the two test-kit templates at the
  end of `tx3/main.tx3` follow the library's. Both are Apache-2.0 and marked
  where they are used. The definition itself follows the conventions of the
  library's Tx3 references.
- **The frontend's look.** Its colours, type and layout conventions follow an
  earlier, unrelated project of the team's. The stylesheet here was written
  for this app, but the visual design is not new.
- **Ideas.** The optimistic Merkle-root design follows
  [Merkl](https://docs.merkl.xyz/merkl-mechanisms/technical-overview). The gap
  comes from AlphaGrowth's audit.

The code was written with the help of Claude Code, as the commit trailers show.

## Licence

[Apache-2.0](LICENSE), the licence ContractsLibrary uses. Copyright 2026
Flippingeasy.

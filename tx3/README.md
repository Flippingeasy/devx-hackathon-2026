# Tx3: the engine's transactions as templates

[`main.tx3`](main.tx3) describes every transaction of Sluice, the incentive
campaign engine, in [Tx3](https://docs.txpipe.io/tx3), TxPipe's language for
transaction templates. It is a second off-chain implementation beside the
MeshJS builders in [`../off-chain`](../off-chain), written against the same
[specification](../spec/campaign-engine.md) and the same compiled validator.

A Tx3 template states a transaction's shape: its inputs, outputs, mints,
datums and redeemers, with parameters for what varies. A resolver turns a
template and its arguments into an unsigned transaction, so any language with
a Tx3 SDK can build the engine's transactions without transaction-building
code of its own. What a caller must still compute is listed below.

The definition follows the conventions of the Tx3 references that
[ContractsLibrary](https://github.com/input-output-hk/contracts-library/tree/main/offchain/tx3)
ships for its own contracts, two of which the engine builds on (Settings and
linear vesting).

It has a template for each action: `create_campaign`, `top_up`, `post_epoch`,
`veto` and `veto_by_guardian`, `claim`, `reclaim` and `close`. The header of
`main.tx3` says what each one does. The file ends with a test kit of two more,
which only the devnet tests use: `devnet_pay` funds wallets, and
`devnet_launch_settings` launches the Settings instance the engine reads.

## Scope and limits

Tx3 templates are static. A template has a fixed number of inputs and outputs,
and its expressions can add, subtract, multiply, divide and concatenate bytes,
but cannot hash, compare, branch or loop. Each template is therefore the
simplest shape of its action that is still real, and takes as a parameter
whatever the validator checks that Tx3 cannot compute.

**Shapes.** An epoch of one shard, a claim of one leaf, a veto or a reclaim of
one shard, roles held by keys, and ada as the reward. The validator allows
more, and the MeshJS builders build it:

- epochs of up to 16 shards, claims of several leaves from several shards,
  and vetoes and reclaims of a whole epoch at once;
- campaigns that reward a token;
- roles held by scripts, authorized through a withdraw-0 invocation;
- a Settings fee rate of 0, where no fee output is made: a template always
  makes its fee output;
- the engine script read from its reference output, where a template carries
  it in the transaction.

**What the caller passes.** Each parameter is documented where `main.tx3`
declares it. These are the ones that stand for a computation:

| Parameter | What to pass | Why it is a parameter |
|---|---|---|
| `campaign_id` | blake2b_224(seed transaction id ‖ seed index as two big-endian bytes) | Tx3 cannot hash. |
| `fee_lovelace` | The fee due, ceil(amount × min(fee_bps, 1000) / 10000), or the fee output's min-ada when that is more. | The cap and the floor each need a `min` or a `max`. |
| `until_ms` | POSIX ms of the start of `until_slot`. The template adds the campaign's window to get `claimable_at`. | The resolver's `slot_to_time` does not take a parameter, and what it returns is not the ledger's time in milliseconds. |
| `recovery_time` | max(`claimable_at` + `vest_duration`, `claim_deadline`) + `recovery_grace` | Needs a `max`. |
| `empty_bitmap` | ceil(`leaves` / 8) zero bytes | Tx3 cannot build bytes of a computed length. |
| `claimed_after` | The shard's `claimed` with the leaf's bit set | Tx3 has no bit operations. |
| `proof` | The leaf's Merkle sum proof | Tx3 cannot hash. |
| `shard_datum` | The shard's datum as it stands on chain | Tx3 reads fields only from a datum type with one constructor, and a shard is constructor 1 of `EngineDatum`. |
| `vesting_lovelace` | The leaf's amount, or the vesting output's min-ada when that is more | Needs a `max`. |
| `seed_out_ref`, `campaign_out_ref`, `shard_out_ref` | The UTxO reference again, as the validator's `OutputReference` | The resolver cannot read the parts of a `UtxoRef`. |

The off-chain library computes each of these (`campaignId`, `depositFee`,
`buildTree`, `emptyBitmap`, `setClaimed`), and the tests take them from it. A
wrong value is caught by the validator, not by the template: a template checks
nothing itself, where the MeshJS builders refuse a bad build with the reason.

**What the templates compute themselves.** Every output index a redeemer
names, since an output's name lowers to its position. The continuation datums
of a campaign, read from the chain and changed in the one or two fields the
action changes. A new shard's `claimable_at`, `vest_start` and `vest_end`. A
claim's vesting datum. The token names. And the min-ada deposits that sit on
top of a campaign's budget and a shard's total.

## Run it

You need the Tx3 toolchain: `trix`, and the `dolos` node it runs as a devnet.
`just toolchain` installs the release this was written and tested with: tx3up
0.8.0 and toolchain release `sha-3f2296a`, which gave trix 0.28.0, tx3c 0.25.0
and dolos 1.6.6. It goes under `~/.tx3`, which tx3up adds to PATH in your
shell profile. Note that `trix` reports anonymous usage counts to TxPipe
unless you run `trix telemetry off`.

```bash
just build    # trix check, then generate the TypeScript client into codegen/
just test     # the same, then run every template on a throwaway devnet
just clean
```

Without the toolchain, `build` and `test` print one line saying so and
succeed. Set `REQUIRE_TX3=1` to make that a failure.

`just test` builds `../off-chain` if needed, boots a devnet with `trix devnet`
(it binds ports 8164, 3164 and 5164), runs
[`tests/devnet.test.ts`](tests/devnet.test.ts) and stops the devnet. With
Aiken installed, it then evaluates every transaction the run resolved a second
time, with [`scripts/replay.mjs`](scripts/replay.mjs). It takes about three
minutes, most of it waiting for a challenge window and then a claim deadline
to pass. Set `DEBUG_TRIX=1` to see the node's log.

To use the templates from an application, generate a client (`trix codegen`
has plugins for TypeScript, Rust, Go, Python, Java and Swift) and point it at a
resolver for your network. Bind `Engine`, `Vesting` and `Treasury` to the
deployment's addresses, and set `engine_hash` and `engine_script` in the
environment. The tests show every call.

## What has been checked

- **`trix check`** passes on `main.tx3`: it parses, and every name in it
  resolves. In this toolchain that is all `trix check` establishes. Tried on
  altered copies, it let through a `Bytes` in an `Int` field and a record with
  a field missing; `trix codegen`, which `just build` also runs, stopped at
  the second. That the layouts are the validator's is shown by the runs below.
- **Every template, on a devnet.** The tests launch ContractsLibrary's own
  Settings contract, parameterize the engine with it and with the library's
  vesting hash, and then take one campaign through its whole life with the
  templates alone: create, top up, post three epochs, veto one as the funder
  and one as the guardian, claim two leaves of the third after its window
  (one with a two-step proof and a reward below its output's min-ada), reclaim
  the rest after the deadline, and close. Each transaction is resolved, signed
  and submitted, and the node validates it, scripts included, before it enters
  a block. After each, the tests read the chain back with the off-chain
  library's decoders and compare datums, values and tags with what the spec
  prescribes.
- **The validator is what accepts them.** Six altered calls are refused with
  a script failure and leave the UTxO unspent: a fee one lovelace short, an
  `until_ms` one millisecond off, a claim inside the window, a claim of a
  leaf already paid, a veto signed by a stranger, and a reclaim before the
  deadline.
- **A second evaluator agrees.** The run keeps every transaction the
  templates resolved to, and `scripts/replay.mjs` evaluates each one's scripts
  again with `aiken tx simulate`, against the inputs it spends and reads.
  Aiken must accept what the node accepted, refuse what it refused, and find
  every script within the execution budget its redeemer declares.

What this does not show:

- The devnet's node is dolos, which applies the pallas ledger rules and
  Plutus evaluator. The templates have not been run against cardano-node, or
  on a public network.
- The resolver in this toolchain does not evaluate scripts when it builds a
  transaction. It gives every redeemer a budget of 2,000,000 memory units and
  2,000,000,000 steps, several times what the engine uses, and sets the fee to
  the size fee plus a flat 0.2 ada. At preprod's prices that budget costs
  about 0.26 ada for each redeemer, so on a public network the fee would be
  short unless the resolver serving it allows more. The devnet's node does
  not check that part of the fee.

## Files

```
├── main.tx3               the templates
├── trix.toml              the Tx3 project
├── Justfile               build, test, clean, toolchain
├── scripts/tx3.sh         what build and test run
├── scripts/replay.mjs     evaluates a run's transactions again with Aiken
├── tests/devnet.test.ts   every template on a devnet
├── tests/devnet.ts        boots and stops the devnet
└── package.json           the tests' dependencies
```

`tests/devnet.ts` is adapted from ContractsLibrary's Tx3 test harness
(`offchain/tx3/devnet/utils.ts`, Apache-2.0), trimmed to what these tests use.

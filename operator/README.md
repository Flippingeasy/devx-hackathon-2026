# Run a Sluice keeper

A keeper submits reward claims for people who earned them and takes the bounty
a campaign offers for doing so. Anyone can run one. It suits Aquarium operators,
who already keep a server running, but it is a separate program: it needs no
Aquarium node and no FLDT stake, and it changes nothing in a node beside it.
It is not a FluidTokens product.

> **Status: for devnets and testing.** The bounty contract is unaudited and not
> deployed on preprod or mainnet. The instance in `off-chain/settings.json` is
> the earlier version without bounties, which this keeper cannot serve.

## What you need

- Docker with the Compose plugin, or a Kubernetes cluster.
- **A new wallet used for nothing else.** Never an Aquarium node's: two programs
  spending the same coins break each other's transactions, and that node's docs ask for
  a dedicated wallet too. Give it an ada-only output of 10 ada for collateral and
  some more for fees. Where rewards are tokens, each claim also puts up the
  minimum ada of the recipients' outputs, which the bounty is sized to repay.
- `settings.json` and `engine.json` from whoever runs the campaigns, and the
  address of their reward lists (an `index.json`).

## Docker

    cp operator/.env.example operator/.env        # set the network and EPOCH_SOURCES
    cp settings.json engine.json operator/data/   # the two files you were given

Put the new wallet's recovery phrase in `operator/mnemonic.txt` with an editor,
so that it stays out of your shell's history, then `chmod 600` it. On Linux the
container reads it as user 1000: if that is not you, `sudo chown 1000` it.

    docker compose -f operator/compose.yaml run --rm keeper --dry-run   # submits nothing
    docker compose -f operator/compose.yaml up -d --build
    docker compose -f operator/compose.yaml logs -f

The first lines name the wallet's address. Each claim prints what it netted.

## Kubernetes

[`kubernetes.yaml`](kubernetes.yaml) is an example: build the image, push it to your
registry, create the secret and the config map it names, and adapt it. It is a
Deployment of its own, so it never restarts a node.

## Settings

| Variable | Default | |
|---|---|---|
| `CARDANO_NETWORK` | `preview` (`preprod` in the template) | |
| `EPOCH_SOURCES` | none | index or epoch files on the web, separated by spaces; HTTPS only |
| `MIN_NET` | `5000000` | skip a claim that would net less, in lovelace |
| `EVERY` | `5m` | pause between rounds; shorter when claims are about to open |
| `MNEMONIC_FILE` | set by the examples | the file holding the recovery phrase |
| `BLOCKFROST_PROJECT_ID`, `KOIOS_API_KEY` | none | else the public Koios tier |
| `MAX_AGE_MIN` | `30` | minutes without a finished round before it counts as unhealthy |

Files in `data/epochs/` are read as well.

## Good to know

- **Keep `MIN_NET` at 0 or more.** With `any`, the keeper pays for every claim in the
  lists it reads, bounty or not, and whoever writes a list could empty its wallet.
- **One keeper per wallet, and one or two per operator.** More only race each other:
  a shard pays each bounty once, to whoever is first.
- **Reward lists need no trust.** A claim pays only what the root on chain commits
  to, and a file that does not match its own roots is refused.
- **Earnings collect in the wallet.** Move them out now and then.
- Stopping it at any moment is safe.

## Publishing lists

For campaign operators: `epoch-post` writes each epoch file under `epochs/` and lists
them in `epochs/index.json`. Serve that folder over HTTPS without redirects, and give
keepers the address of `index.json`.

# Frontend

The web app of Sluice, the incentive campaign engine, on Cardano **preprod**. It lists
campaigns and their epochs, lets you claim rewards from published epoch files,
withdraw vested rewards, and create, top up, veto, reclaim and close. It is
built with Vite, React and `@meshsdk/core` 2.0.1, connects to CIP-30 browser
wallets, and builds every engine transaction with the project's off-chain
library.

## Run it

```bash
just -f frontend/Justfile dev
```

Then open <http://localhost:5173>. To open it from another machine, add this
machine's host name to `DEV_ALLOWED_HOSTS` and use that name instead.
With no settings at all, the app reads preprod through public Koios. Set your
wallet to preprod before connecting it.

| Recipe  | What it does |
|---------|--------------|
| `dev`   | Serves the app on port 5173 of every interface (`--host 0.0.0.0`). |
| `build` | Type-checks and builds the static site into `dist/`. |
| `test`  | Runs the unit tests. |
| `clean` | Removes `node_modules/` and `dist/`. |

`dev`, `build` and `test` first build the off-chain library (`../off-chain/dist`)
when it is missing or older than its sources or `../blueprint/plutus.json`, then
install the npm dependencies when they are missing. The first run therefore
takes a minute or two.

## The off-chain library

The app depends on the project's off-chain package through its package root,
`"devx-hackathon-2026-off-chain": "file:../off-chain"`, never its source. It
decodes the engine's datums and Settings, computes the deposit fee, checks
Merkle proofs and reads epoch files with it, and builds every engine
transaction with its `CampaignEngine` (see `src/engine.ts`).

That package bundles `blueprint/plutus.json` when it is built. If it was built
without one, the app still reads the chain, but says it cannot make engine
transactions until the on-chain component is built and the app restarted. It
also refuses to build when the engine script it bundles is not the one at the
address in `src/deployment.json`.

`vite.config.ts` resolves `@meshsdk/core`, the Mesh packages under it and
`@contracts-library/meshjs` from this folder (`resolve.dedupe`), and
`tsconfig.json` does the same for types, so the bundle holds one copy of each
rather than a second from `../off-chain/node_modules`. The one exception is
deliberate: `@meshsdk/provider` 1.9.2, which `@meshsdk/core` 2.0.1 depends on,
keeps its own 1.9.2 copies of `@meshsdk/common` and `@meshsdk/core-cst`.

## Choosing a provider

Copy `.env.example` to `.env` and fill in what you need, then restart `dev`.
You can also switch provider in the app (**Change provider**); that choice is
saved in your browser only.

| Variable | Used for |
|----------|----------|
| `VITE_PROVIDER` | `koios`, `blockfrost`, `demeter` or `hosted` (below). Blank: Blockfrost when its project id is set, else Demeter when its key is set, else Koios. |
| `VITE_BLOCKFROST_PROJECT_ID` | A Blockfrost preprod project id. The browser calls Blockfrost directly. |
| `VITE_DEMETER_API_KEY` | A Demeter preprod key for its Blockfrost-compatible API, `https://<key>.cardano-preprod.blockfrost-m1.demeter.run/api/v0`, called directly. |
| `VITE_CHAIN_PATH` | With `VITE_PROVIDER=hosted`, where the site's proxy answers; `/chain` by default. |
| `KOIOS_API_KEY` | Optional Koios bearer token. The dev server adds it to Koios requests; it never reaches the browser. |
| `KOIOS_URL` | The Koios API to forward to; `https://preprod.koios.rest` by default. |
| `DEV_ALLOWED_HOSTS` | More host names the dev server answers to (localhost and IP addresses always work). |

Public Koios does not send CORS headers, so the browser reaches it through the
dev server at `/koios`. Koios therefore works with `just dev` (and
`npx vite preview`), not from a plain static host. Blockfrost and Demeter work
anywhere.

Public Koios allows about 5,000 requests a day per IP address (here, the
address of the machine running the dev server) and answers 429 beyond that. A
Blockfrost or Demeter key, or a Koios token in `KOIOS_API_KEY`, is the way
around that limit. The app keeps its own use low: it asks for the chain tip
once a minute, and only while its tab is visible; it reads a page's data when
you open the page, after a transaction, and when you come back to the tab after
a minute or more. When a provider answers 429, the app says so and sends it
nothing for two minutes, then twice as long after each further 429, up to an
hour, before it tries again.

`VITE_` values are built into the page, so anyone who can open the app can read
them. Use preprod keys you are happy to expose that way.

### Hosted, with the key on the server

`VITE_PROVIDER=hosted` builds the app for a host that runs its own chain
proxy: the app reads and submits through a Blockfrost-compatible API at
`/chain` on its own origin (`VITE_CHAIN_PATH` to move it), and that proxy adds
the provider key on the server, so the page holds none. The top bar then says
"Preprod via this site's proxy". A hosted build takes no key from its build
settings, and under **Change provider** it offers the proxy, Blockfrost and
Demeter; a visitor's own key there is used directly, as in any build. Koios is
not offered, since it is reached through the dev server.

`hosting/` holds such a host: a Cloudflare Worker that serves this app and
proxies `/chain/*` to Demeter. Build and run it with
`just -f hosting/Justfile build` and `dev`, not with this folder's `dev`, which
has no proxy at `/chain`; see `hosting/README.md`.

## Deployment

`src/deployment.json` names the preprod deployment:

| Field | Meaning |
|-------|---------|
| `engine.address`, `engine.scriptHash` | The engine's address and script hash. |
| `engine.referenceScript` | Optional `{ "txHash": …, "outputIndex": … }` of an output holding the engine script as a reference script, or `null`. |
| `settings.policyId`, `settings.tokenName`, `settings.address` | The Settings instance the engine reads: its NFT and the address holding it. |

Until the engine address is filled in, the pages say that no deployment is
configured. Editing the file while `dev` runs reloads the page.

Without a reference script every engine transaction carries the script, and a
claim fits about 8 leaves; with one it fits 16. The Claim page sends at most
that many leaves of one shard per transaction. The vesting address comes from
`@contracts-library/meshjs` 0.2.0 (script hash `22de5b9b…8bb1`).

## Pages

- **Campaigns**: every campaign at the engine address with its datum (budget,
  reward asset, terms, window, vesting, recovery grace, deadline, next epoch),
  its epochs (root, total, remaining, claimed leaves, claimable at), the
  protocol settings, and a reconciliation of funded, allocated, claimed and
  remaining amounts as the datums track them, checked against what the UTxOs
  hold. The min-ada locked with the UTxOs is shown apart, as deposits. Only
  UTxOs that hold their engine token are shown; the engine's reference script,
  which also sits at the engine address, is named as such. The funder can top
  up and close; the funder or the guardian can veto an epoch in its challenge
  window; anyone can return an epoch's unclaimed funds to the funder after the
  claim deadline.
- **Claim**: loads epoch files, checks each against the root posted on chain,
  and lists the leaves of the connected wallet (or of an address you enter)
  with their state, read from the shard's claimed-leaf bitmap. A file that
  names other terms than its campaign commits to is flagged. Claiming more
  leaves than one transaction holds sends several transactions in turn, each
  signed in the wallet, and shows their progress.
- **Vesting**: the positions at the vesting address whose beneficiary is the
  wallet's key, with vested, withdrawn, withdrawable and still-vesting amounts,
  as the off-chain library computes them. **Withdraw** builds the library's
  `claimParts` transaction; a partial withdrawal leaves the continuing output
  its own minimum ada, which its datum takes above the 1.5 ADA `claimParts`
  assumes by default.
- **Create campaign**: the reward asset, budget, terms, challenge window,
  vesting duration, recovery grace, claim deadline and operator, with the
  deposit fee the engine charges: `ceil(amount × min(fee_bps, 1000) / 10000)`,
  from Settings.

The read side works without a wallet; every transaction needs one, on preprod.

## Campaign terms

A campaign commits on chain to its terms: which asset's holders qualify, who
never does, and how each epoch's budget is split (pro-rata to balance × time).
Its datum holds only the blake2b-256 hash of the terms file, exactly as
published; the format is in `spec/campaign-engine.md`, "Campaign terms".

The app looks for a campaign's terms file at `public/terms/<hash>.json` and
shows the terms only when the file's bytes hash to the campaign's value. Put
the files there to publish them with the app; the off-chain CLI writes them to
`off-chain/terms/<hash>.json` when it creates a campaign. Without a file the
page says the terms are not published here; with a file that does not match it
says so and shows nothing from it.

On the Create page the funder states the terms (the qualifying asset's policy
id and name in hex, a name, optional exclusions, the epoch length and snapshot
cadence) or loads a terms file. The page shows the canonical text and its hash,
and offers the file for download. The campaign stores only the hash, so the
funder must publish that file, byte for byte.

## Epoch files

The Claim page loads every `*.json` file in `public/epochs/` (the dev server
lists them at `/epochs/index.json`), a file from a URL, or a file from disk,
and reads it with the off-chain library's `epochFromJson`. A file holds one
epoch of one campaign, as the library's `epochToJson` writes it:

```json
{
  "campaign": "<28-byte campaign id, hex>",
  "epoch": 0,
  "terms": "<32-byte hash of the campaign's terms, hex>",
  "total": "1000000",
  "shards": [
    {
      "shard": 0,
      "root": "<32-byte Merkle sum root, hex>",
      "total": "1000000",
      "leaves": [
        {
          "index": 0,
          "beneficiary": { "kind": "key", "hash": "<28-byte key hash, hex>" },
          "amount": "250000",
          "proof": [{ "hash": "<32 bytes, hex>", "sum": "750000", "left": false }]
        }
      ]
    }
  ]
}
```

Amounts are decimal strings (JSON numbers also work). A leaf may also carry
the beneficiary's `address`, and the epoch its `period` and `balanceDays`. A
proof step's `left` is true when the sibling sits on the left. When a file
holds every leaf of a shard, the app rebuilds the tree and compares it with the
root and total on chain; otherwise it checks each leaf's proof. `terms`, when
present, names the terms the epoch was computed under; a file whose `terms`
differs from its campaign's on-chain hash gets a warning.

## Engine transactions

`src/engine.ts` is the one place the app calls the off-chain library's
`CampaignEngine`, giving it the app's own provider object and the connected
wallet as payer. Each function there builds an unsigned transaction; the page
asks the wallet to sign it, submits it through the provider, and waits until it
is in a block.

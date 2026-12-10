# Frontend

A web app for the incentive campaign engine on Cardano **preprod**. It lists
campaigns and their epochs, lets you claim rewards from published epoch files,
withdraw vested rewards, and create a campaign. It is built with Vite, React
and `@meshsdk/core` 2.0.1, and connects to CIP-30 browser wallets.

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

Each recipe installs the npm dependencies first when they are missing.

## Choosing a provider

Copy `.env.example` to `.env` and fill in what you need, then restart `dev`.
You can also switch provider in the app (**Change provider**); that choice is
saved in your browser only.

| Variable | Used for |
|----------|----------|
| `VITE_PROVIDER` | `koios`, `blockfrost` or `demeter`. Blank: Blockfrost when its project id is set, else Demeter when its key is set, else Koios. |
| `VITE_BLOCKFROST_PROJECT_ID` | A Blockfrost preprod project id. The browser calls Blockfrost directly. |
| `VITE_DEMETER_API_KEY` | A Demeter preprod key for its Blockfrost-compatible API, `https://<key>.cardano-preprod.blockfrost-m1.demeter.run/api/v0`, called directly. |
| `KOIOS_API_KEY` | Optional Koios bearer token. The dev server adds it to Koios requests; it never reaches the browser. |
| `KOIOS_URL` | The Koios API to forward to; `https://preprod.koios.rest` by default. |
| `DEV_ALLOWED_HOSTS` | More host names the dev server answers to (localhost and IP addresses always work). |

Public Koios does not send CORS headers, so the browser reaches it through the
dev server at `/koios`. Koios therefore works with `just dev` (and
`npx vite preview`), not from a plain static host. Blockfrost and Demeter work
anywhere.

`VITE_` values are built into the page, so anyone who can open the app can read
them. Use preprod keys you are happy to expose that way.

## Deployment

`src/deployment.json` names the preprod deployment: the engine's address and
script hash, and the Settings instance the engine reads (`policyId`,
`tokenName` and `address` of the settings NFT). Until the engine address is
filled in, the pages say that no deployment is configured. The vesting address
comes from `@contracts-library/meshjs` 0.2.0 (script hash `22de5b9b…8bb1`).

## Pages

- **Campaigns**: every campaign at the engine address with its datum (budget,
  reward asset, window, vesting, recovery grace, deadline, next epoch), its
  epochs (root, total, remaining, claimed leaves, claimable at), the protocol
  settings, and a reconciliation of funded, allocated, claimed and remaining
  amounts against what the UTxOs hold. Only UTxOs that hold their engine token
  are shown.
- **Claim**: loads epoch files, checks each against the root posted on chain,
  and lists the leaves of the connected wallet (or of an address you enter)
  with their state, read from the shard's claimed-leaf bitmap.
- **Vesting**: the positions at the vesting address whose beneficiary is the
  wallet's key, with vested, withdrawn, withdrawable and still-vesting amounts.
  **Withdraw** builds the library's `claimParts` transaction.
- **Create campaign**: the reward asset, budget, challenge window, vesting
  duration, recovery grace, claim deadline and operator, with the fee from
  Settings.

## Epoch files

The Claim page loads every `*.json` file in `public/epochs/` (the dev server
lists them at `/epochs/index.json`), a file from a URL, or a file from disk.
A file holds one epoch of one campaign:

```json
{
  "campaign": "<28-byte campaign id, hex>",
  "epoch": 0,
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

This is the format the off-chain library's `epochToJson` writes; its other
fields (`total`, a leaf's `address`, `period`, `balanceDays`) are ignored here.
Amounts may be JSON numbers or decimal strings. A beneficiary may also be a
bare key hash or a bech32 address. A proof step's `left` is true when the
sibling sits on the left. When a file holds every leaf of a shard, the app
rebuilds the tree and compares it with the root and total on chain; otherwise
it checks each leaf's proof.

## Engine transactions

`src/engine.ts` is the one place the app calls the engine's transaction
builders from the off-chain library. Each function there builds an unsigned
transaction with the connected wallet as payer; `engineActions` says which are
available, and pages disable or hide the others.

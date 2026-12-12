# Hosting

Serves the web app from Cloudflare Workers, as the Worker `sluice`:

- **The site**: the frontend built in hosted mode (`VITE_PROVIDER=hosted`),
  served as static files. It reads and submits through `/chain` on its own
  origin and holds no provider key.
- **The proxy**, `/chain/*`: forwards the app's chain requests to Demeter's
  Blockfrost-compatible preprod API,
  `https://<key>.cardano-preprod.blockfrost-m1.demeter.run/api/v0/<path>`,
  adding the key from the Worker secret `DEMETER_API_KEY`.

Visitors can still pick their own Blockfrost or Demeter key under **Change
provider**; then their browser calls that provider directly.

## Commands

```bash
just -f hosting/Justfile build    # build the site for this host into hosting/site/
just -f hosting/Justfile test     # unit tests, type checks, and `wrangler deploy --dry-run`
just -f hosting/Justfile dev      # serve the site and the proxy on http://localhost:8787
just -f hosting/Justfile deploy   # upload to Cloudflare
just -f hosting/Justfile clean
```

`build` runs the frontend's own build with the hosted settings and writes to
`hosting/site/`, so `frontend/dist/` is never touched. It blanks the key
variables a `frontend/.env` may hold, and refuses a result that looks as if it
contains a Blockfrost or Demeter key.

## Deploy

```bash
cd hosting
npx wrangler login                                          # once
just deploy                                                 # build, then upload the Worker and the site
npx wrangler secret put DEMETER_API_KEY < demeter-key.txt   # a file holding the key alone
```

The secret can only be set once the Worker exists, hence deploy first. Until
it is set, `/chain/*` answers 503 and the app says it cannot reach the proxy.
Setting it takes effect at once; it does not need another deploy.

## Local run

Put the key in `hosting/.dev.vars` (gitignored), as `DEMETER_API_KEY=<key>`,
then `just -f hosting/Justfile dev` and open <http://localhost:8787>.

Local runs keep their state in `hosting/.wrangler/` (gitignored), and that
includes a local trace store, which records the proxy's requests upstream and
so the key in their host name, whatever `wrangler.jsonc` says about traces.
Delete `.dev.vars` and `.wrangler/` when you are done (`just clean` removes
`.wrangler/`).

## What the proxy forwards

Only what the app and Mesh's `BlockfrostProvider` ask for; anything else is
refused before it reaches Demeter.

| Method | Path under `/chain/` | Used for |
|--------|----------------------|----------|
| GET | `addresses/<addr_test…>/utxos[/<asset>]`, with `?page=N` only | UTxOs at an address, all or with one asset |
| GET | `txs/<hash>`, `txs/<hash>/utxos` | following a transaction, and the outputs it made |
| GET | `blocks/latest` | the chain's tip |
| GET | `epochs/latest/parameters`, `epochs/<n>/parameters` | protocol parameters and cost models |
| GET | `scripts/<hash>`, `scripts/<hash>/cbor`, `scripts/<hash>/json` | reference scripts held by UTxOs |
| POST | `tx/submit`, `application/cbor`, at most 16,384 bytes | submitting a signed transaction |
| POST | `utils/txs/evaluate/utxos`, `application/json`, at most 64 KiB | script budgets for an unsigned transaction |

- Any other path is 404, and a known path with another method is 405. A path
  with no file outside `/chain/` is also 404: the app uses hash routes, so it
  needs no single-page fallback.
- Only preprod addresses (`addr_test1…`) and lowercase hashes match.
- Upstream gets the method, the path, `accept`, and for writes the body and
  its `content-type`. No cookies, no client credentials, nothing else.
- Each visitor (IP address) may make 120 requests a minute, counted per
  Cloudflare location by the Workers rate limiting binding (`CHAIN_LIMITER`);
  beyond that the proxy answers 429. The count is approximate by design. Its
  `namespace_id` must be unique among the account's rate limiters.
- The key appears in no response and no log: upstream redirects become 502,
  error bodies have the key blanked out, and logs name only the route, the
  status and the time taken. Workers traces stay off in `wrangler.jsonc`,
  because they would record the upstream host name, which holds the key.

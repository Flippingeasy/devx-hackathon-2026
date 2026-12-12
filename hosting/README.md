# Hosting

Serves the web app from Cloudflare Workers, as the Worker `sluice`, at
<https://sluice.flippingeasy.workers.dev>:

- **The site**: the frontend built in hosted mode (`VITE_PROVIDER=hosted`),
  served as static files. It reads and submits through `/chain` on its own
  origin and holds no provider key.
- **The proxy**, `/chain/*`: forwards the app's chain requests to Demeter's
  Blockfrost-compatible preprod API,
  `https://cardano-preprod.blockfrost-m1.demeter.run/api/v0/<path>`, adding
  the key from the Worker secret `DEMETER_API_KEY` in the `dmtr-api-key`
  header. No address holds the key.

Visitors can still pick their own Blockfrost or Demeter key under **Change
provider**; then their browser calls that provider directly.

## Commands

```bash
just -f hosting/Justfile build    # build the site for this host into hosting/site/
just -f hosting/Justfile test     # unit tests, type checks, and `wrangler deploy --dry-run`
just -f hosting/Justfile dev      # serve the site and the proxy on http://localhost:8787
just -f hosting/Justfile deploy   # build, then upload to Cloudflare
just -f hosting/Justfile clean
```

`build` runs the frontend's own build with the hosted settings and writes to
`hosting/site/`, so `frontend/dist/` is never touched. It blanks the key
variables a `frontend/.env` may hold, and refuses a result that looks as if it
contains a Blockfrost or Demeter key.

## Deploy

```bash
cd hosting
npx wrangler login                              # once; on a remote machine, add --device
just deploy --secrets-file ~/sluice-key.json    # the first time: the key comes with the deploy
just deploy                                     # every time after
```

`wrangler.jsonc` declares `DEMETER_API_KEY` as a required secret, so Wrangler
refuses a deploy to a Worker that does not have it. The first deploy therefore
brings it along, from a file kept outside the repository that holds
`{"DEMETER_API_KEY": "<key>"}`; delete the file afterwards. Later deploys keep
the secret. To replace the key, `npx wrangler secret put DEMETER_API_KEY`
takes effect at once, without another deploy.

The address is `https://sluice.<name>.workers.dev`, where `<name>` is the
account's workers.dev name. The site bakes in the deployment, the epoch files
and the terms files, so publishing a new epoch needs another `just deploy`.

## Local run

Put the key in `hosting/.dev.vars` (gitignored), as `DEMETER_API_KEY=<key>`,
then `just -f hosting/Justfile dev` and open <http://localhost:8787>.

Local runs keep their state in `hosting/.wrangler/` (gitignored); the key is
not in it, since no address holds the key. Delete `.dev.vars` when you are
done.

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
- Upstream gets the method, the path, `accept`, the key, and for writes the
  body and its `content-type`. No cookies, no client credentials, nothing else
  of the visitor's.
- Each visitor (IP address) is held to about 120 requests a minute by the
  Workers rate limiting binding (`CHAIN_LIMITER`); past that the proxy answers
  429. The limit is approximate: Cloudflare keeps the counts per location, and
  they catch up after a few seconds. Measured on the live site from one
  address: of 400 requests sent in nine seconds, 316 got through before the
  limit held, and it went on refusing afterwards; 300 spread over two minutes
  all got through. So it stops a runaway script within seconds, and it is not
  an exact ceiling on what the key can be used for. That would take a counter
  in a Durable Object. The binding's `namespace_id` must be unique among the
  account's rate limiters.
- The key appears in no response, no log and no address: it travels in a
  header, upstream redirects are not followed and become 502, error bodies
  have the key blanked out, and logs name only the route, the status and the
  time taken. Workers traces stay off in `wrangler.jsonc`.

## Response headers

Every static file is sent with the headers in [`_headers`](_headers); `build`
copies that file into `site/`, where Cloudflare applies it and does not serve
it.

- **`Content-Security-Policy`.** Scripts and styles come from the site's own
  origin only: no inline script, no `eval`, no other host.
  `'wasm-unsafe-eval'` is there because two libraries in the bundle,
  libsodium and blake2b-wasm, compile WebAssembly. Images are the site's own
  or `data:` URLs (wallet icons). Requests may go to the site's own origin
  and to any `https:` address, since a visitor can choose their own provider
  and can load an epoch file by URL on the Claim page. Frames, plugins,
  `<base>` and form submissions are refused, and the page cannot be framed.
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Strict-Transport-Security` for a year, and
  a `Permissions-Policy` that turns off the camera, the microphone,
  geolocation and payment requests.

The responses the Worker writes itself, the proxy's answers and its 404,
carry `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`
and `nosniff`: they are data, so nothing in one may run or be framed.

Checked in Chrome with the Lace and Eternl extensions: both still inject
their connector, every page loads with no violation, and an injected script,
a script from another host, `eval`, a frame and a plain `http:` request are
each refused. The policy is the page's own: a wallet extension runs outside
it, code already in the bundle is not held back by it, and no header stops a
page from asking a wallet to sign.

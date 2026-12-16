#!/bin/sh
# Starts the keeper from its environment. Arguments are passed on, so
# `docker compose run --rm keeper --dry-run` shows what it would look at.
set -eu
app="${SLUICE_APP:-/app}"

# 5 ada: what a campaign's bounty is sized to leave for a full batch. It also
# keeps the keeper from paying for campaigns that have no bounty.
set -- --every "${EVERY:-5m}" --min-net "${MIN_NET:-5000000}" \
  --heartbeat "${HEARTBEAT:-/tmp/heartbeat}" "$@"

# One or more addresses, separated by spaces.
set -f
for url in ${EPOCH_SOURCES:-}; do
  set -- "$@" --from "$url"
done
exec node "$app/dist/cli.js" keeper "$@"

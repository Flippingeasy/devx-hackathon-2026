# The Tx3 toolchain's part of `just build` and `just test`.
#
#   sh scripts/tx3.sh build   check main.tx3 and generate its TypeScript client
#   sh scripts/tx3.sh test    the same, then run every template on a devnet
#                             and replay the transactions through Aiken
#
# Degrades gracefully when the toolchain is not installed, so the project's
# `just build` and `just test` stay green on a machine without it: one line
# says so, and the script succeeds. Set REQUIRE_TX3=1 to make that a failure,
# for a run that has to prove the templates were exercised.
#
# Invoked via `sh scripts/tx3.sh` (no exec bit, like the devnet component's
# script).
set -eu

task="${1:?usage: sh scripts/tx3.sh build|test}"

# tx3up installs the toolchain under ~/.tx3 and puts it on PATH from the shell
# profile, which a non-login shell (just, CI) may never have read.
tx3_bin="${TX3_ROOT:-$HOME/.tx3}/default/bin"
if [ -d "$tx3_bin" ]; then
  PATH="$tx3_bin:$PATH"
  export PATH
fi

if ! command -v trix >/dev/null 2>&1; then
  if [ -n "${REQUIRE_TX3:-}" ]; then
    echo "✗ trix (the Tx3 toolchain) is not installed, but REQUIRE_TX3 is set. Install it: just -f tx3/Justfile toolchain"
    exit 1
  fi
  echo "• trix (the Tx3 toolchain) is not installed: skipping the Tx3 $task. Install it with: just -f tx3/Justfile toolchain"
  exit 0
fi

# Parse main.tx3 and resolve its names, then compile it to its interface and
# generate the client the tests drive (codegen/, not committed).
trix check
trix codegen

[ "$task" = "test" ] || exit 0

if [ ! -d node_modules ] || [ package.json -nt node_modules ]; then
  npm install --no-fund --no-audit --loglevel=error
fi

# The tests take what Tx3 cannot compute (the campaign id, Merkle proofs, the
# fee, bitmaps) from the off-chain library, through its package root. Build its
# dist/ when it is missing or older than its sources or the blueprint.
if [ ! -f ../off-chain/dist/index.js ] || [ -n "$(find ../off-chain/src ../off-chain/scripts ../off-chain/package.json ../blueprint -newer ../off-chain/dist/index.js -type f ! -name 'blueprint.generated.ts' ! -name '*.test.ts' -print -quit 2>/dev/null)" ]; then
  just -f ../off-chain/Justfile build
fi

npm run --silent typecheck

# Run every template on a devnet, keeping each transaction a template resolves
# to. Then evaluate those again with Aiken's simulator, when aiken is here.
keep="$(mktemp)"
trap 'rm -f "$keep"' EXIT
TX3_KEEP="$keep" npm run --silent test
if [ ! -s "$keep" ]; then
  # The suite skipped itself: there is no blueprint to run the templates against.
  if [ -n "${REQUIRE_TX3:-}" ]; then
    echo "✗ The devnet tests did not run, but REQUIRE_TX3 is set. Build the on-chain component first."
    exit 1
  fi
elif command -v aiken >/dev/null 2>&1; then
  node scripts/replay.mjs "$keep"
else
  echo "• aiken is not installed: skipping the replay of the resolved transactions through its simulator."
fi

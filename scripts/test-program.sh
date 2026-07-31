#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LEDGER_DIR="${TEST_LEDGER_DIR:-/tmp/solana-messenger-program-tests}"
RPC_PORT="${RPC_PORT:-8899}"
PROGRAM_ID="7jpY4UG1ELSFdGW5pvpzTo1mkxT4WAPkYaD9PT35uSzA"
PROGRAM_SO="$ROOT_DIR/target/deploy/solana_messenger.so"
WALLET="${ANCHOR_WALLET:-$HOME/.config/solana/id.json}"

if [[ ! -f "$PROGRAM_SO" ]]; then
  echo "Missing compiled program: $PROGRAM_SO" >&2
  echo "Build it with a Solana/Anchor toolchain compatible with this project." >&2
  exit 1
fi

solana-test-validator \
  --reset \
  --ledger "$LEDGER_DIR" \
  --rpc-port "$RPC_PORT" \
  --bpf-program "$PROGRAM_ID" "$PROGRAM_SO" \
  >"$LEDGER_DIR.log" 2>&1 &
VALIDATOR_PID=$!

cleanup() {
  kill "$VALIDATOR_PID" 2>/dev/null || true
  wait "$VALIDATOR_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

RPC_URL="http://127.0.0.1:$RPC_PORT"
for _ in {1..80}; do
  if curl --silent --fail "$RPC_URL" \
    --header "content-type: application/json" \
    --data '{"jsonrpc":"2.0","id":1,"method":"getVersion"}' \
    >/dev/null; then
    break
  fi
  if ! kill -0 "$VALIDATOR_PID" 2>/dev/null; then
    echo "Local validator exited during startup. See $LEDGER_DIR.log" >&2
    exit 1
  fi
  sleep 0.25
done

if ! kill -0 "$VALIDATOR_PID" 2>/dev/null; then
  echo "Local validator failed to start. See $LEDGER_DIR.log" >&2
  exit 1
fi

cd "$ROOT_DIR"
ANCHOR_PROVIDER_URL="$RPC_URL" \
ANCHOR_WALLET="$WALLET" \
yarn run ts-mocha -p ./tsconfig.json -t 1000000 tests/**/*.ts

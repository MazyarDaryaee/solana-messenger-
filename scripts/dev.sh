#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

LEDGER_DIR="${LEDGER_DIR:-/private/tmp/solana-messenger-ledger}"
RPC_HOST="${RPC_HOST:-127.0.0.1}"
RPC_PORT="${RPC_PORT:-8899}"
FAUCET_PORT="${FAUCET_PORT:-9900}"
GOSSIP_PORT="${GOSSIP_PORT:-8001}"
DYNAMIC_PORT_RANGE="${DYNAMIC_PORT_RANGE:-8002-8100}"

VITE_HOST="${VITE_HOST:-127.0.0.1}"
VITE_PORT="${VITE_PORT:-5173}"

WALLET_KEYPAIR="${WALLET_KEYPAIR:-$HOME/.config/solana/id.json}"
PROGRAM_SO="${PROGRAM_SO:-target/deploy/solana_messenger.so}"
PROGRAM_KEYPAIR="${PROGRAM_KEYPAIR:-target/deploy/solana_messenger-keypair.json}"

SOLANA_URL="http://${RPC_HOST}:${RPC_PORT}"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

require_file() {
  if [[ ! -f "$1" ]]; then
    echo "Missing required file: $1" >&2
    exit 1
  fi
}

require_cmd solana-test-validator
require_cmd solana
require_cmd yarn
require_file "$WALLET_KEYPAIR"
require_file "$PROGRAM_SO"
require_file "$PROGRAM_KEYPAIR"

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do
    if kill -0 "$pid" >/dev/null 2>&1; then
      kill "$pid" >/dev/null 2>&1 || true
    fi
  done
}
trap cleanup EXIT INT TERM

echo "[dev] starting local validator: ${SOLANA_URL}"
solana-test-validator \
  --reset \
  --ledger "$LEDGER_DIR" \
  --bind-address "$RPC_HOST" \
  --rpc-port "$RPC_PORT" \
  --faucet-port "$FAUCET_PORT" \
  --gossip-port "$GOSSIP_PORT" \
  --dynamic-port-range "$DYNAMIC_PORT_RANGE" \
  >/dev/null 2>&1 &
PIDS+=("$!")

echo "[dev] waiting for RPC..."
for _ in $(seq 1 60); do
  if solana --url "$SOLANA_URL" cluster-version >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done
solana --url "$SOLANA_URL" cluster-version >/dev/null 2>&1 || {
  echo "[dev] RPC did not become ready at ${SOLANA_URL}" >&2
  exit 1
}

echo "[dev] funding wallet (airdrop 5 SOL if needed)"
BAL="$(solana --url "$SOLANA_URL" balance --keypair "$WALLET_KEYPAIR" 2>/dev/null | awk '{print $1}' || echo 0)"
if [[ "${BAL}" == "0" || "${BAL}" == "0.0" || "${BAL}" == "0.00" ]]; then
  solana --url "$SOLANA_URL" airdrop 5 --keypair "$WALLET_KEYPAIR" >/dev/null
fi

echo "[dev] deploying program"
solana program deploy "$PROGRAM_SO" \
  --program-id "$PROGRAM_KEYPAIR" \
  --url "$SOLANA_URL" \
  --keypair "$WALLET_KEYPAIR" \
  >/dev/null

echo "[dev] starting frontend (vite) on http://${VITE_HOST}:${VITE_PORT}/"
echo "[dev] local app URL: http://${VITE_HOST}:${VITE_PORT}/?rpc=http%3A%2F%2F${RPC_HOST}%3A${RPC_PORT}"
echo "[dev] (if the port is busy, set VITE_PORT=5174)"
yarn web:dev --port "$VITE_PORT" --host "$VITE_HOST" &
PIDS+=("$!")

echo "[dev] running. Ctrl+C to stop."
wait

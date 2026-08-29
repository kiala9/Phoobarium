#!/usr/bin/env bash
# Start (or attach to) the Linux Phoobarium development harness.
#
# tmux sessions:
#   phoobarium-vite   Vite frontend on :1420
#   phoobarium-mock   mock-bridge (Unix socket client)
#   phoobarium-tauri  `cargo tauri dev` / compiled app
#
# Usage:
#   scripts/linux-dev-harness.sh start
#   scripts/linux-dev-harness.sh status
#   scripts/linux-dev-harness.sh logs
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMUX_CONF="${TMUX_CONF:-/exec-daemon/tmux.portal.conf}"
DATA_ROOT="${PHOOBARIUM_DATA_ROOT:-$HOME/.local/share/Foobaka}"
LIBRARY="${PHOOBARIUM_TEST_LIBRARY:-$DATA_ROOT/test-library}"
export PHOOBARIUM_DATA_ROOT="$DATA_ROOT"
export PHOOBARIUM_HARNESS=1
export PHOOBARIUM_SESSION_FILE="$DATA_ROOT/run/session.json"
export PHOOBARIUM_MOCK_SPEED="${PHOOBARIUM_MOCK_SPEED:-1}"
export DISPLAY="${DISPLAY:-:1}"
export GDK_BACKEND="${GDK_BACKEND:-x11}"
export WEBKIT_DISABLE_COMPOSITING_MODE="${WEBKIT_DISABLE_COMPOSITING_MODE:-1}"
export RUST_LOG="${RUST_LOG:-foobaka_next_lib=info,warn}"

tmux_cmd() {
  if [[ -f "$TMUX_CONF" ]]; then
    tmux -f "$TMUX_CONF" "$@"
  else
    tmux "$@"
  fi
}

ensure_session() {
  local name="$1"
  shift
  if tmux_cmd has-session -t "=$name" 2>/dev/null; then
    return 0
  fi
  tmux_cmd new-session -d -s "$name" -c "$ROOT" -- "$@"
}

start_all() {
  mkdir -p "$DATA_ROOT"/{data,cache,logs,run}
  if [[ ! -f "$LIBRARY/MANIFEST.tsv" ]]; then
    echo "generating test library at $LIBRARY"
    "$ROOT/scripts/generate-linux-test-library.sh" "$LIBRARY"
  fi

  if [[ ! -x "$ROOT/src-tauri/target/debug/mock-bridge" ]]; then
    echo "building mock-bridge"
    cargo build --manifest-path "$ROOT/src-tauri/Cargo.toml" --bin mock-bridge
  fi

  ensure_session phoobarium-mock bash -lc "export PHOOBARIUM_DATA_ROOT='$DATA_ROOT' PHOOBARIUM_SESSION_FILE='$DATA_ROOT/run/session.json' PHOOBARIUM_MOCK_SPEED='${PHOOBARIUM_MOCK_SPEED}'; cd '$ROOT' && until [[ -f \"\$PHOOBARIUM_SESSION_FILE\" ]]; do sleep 0.2; done; exec '$ROOT/src-tauri/target/debug/mock-bridge'"
  if curl -sf -o /dev/null --max-time 1 http://127.0.0.1:1420/; then
    ensure_session phoobarium-tauri bash -lc "export DISPLAY='${DISPLAY}' GDK_BACKEND='${GDK_BACKEND}' WEBKIT_DISABLE_COMPOSITING_MODE='${WEBKIT_DISABLE_COMPOSITING_MODE}' PHOOBARIUM_DATA_ROOT='$DATA_ROOT' PHOOBARIUM_HARNESS=1 RUST_LOG='${RUST_LOG}'; cd '$ROOT' && exec pnpm exec tauri dev --no-dev-server-wait --config '{\"build\":{\"beforeDevCommand\":\"\"}}'"
  else
    ensure_session phoobarium-vite bash -lc "cd '$ROOT' && pnpm dev"
    ensure_session phoobarium-tauri bash -lc "export DISPLAY='${DISPLAY}' GDK_BACKEND='${GDK_BACKEND}' WEBKIT_DISABLE_COMPOSITING_MODE='${WEBKIT_DISABLE_COMPOSITING_MODE}' PHOOBARIUM_DATA_ROOT='$DATA_ROOT' PHOOBARIUM_HARNESS=1 RUST_LOG='${RUST_LOG}'; cd '$ROOT' && exec pnpm exec tauri dev --no-dev-server-wait --config '{\"build\":{\"beforeDevCommand\":\"\"}}'"
  fi

  echo "started:"
  echo "  DISPLAY=$DISPLAY"
  echo "  PHOOBARIUM_DATA_ROOT=$DATA_ROOT"
  echo "  PHOOBARIUM_TEST_LIBRARY=$LIBRARY"
  echo "  PHOOBARIUM_MOCK_SPEED=$PHOOBARIUM_MOCK_SPEED"
  echo "  tmux sessions: phoobarium-vite, phoobarium-mock, phoobarium-tauri"
  echo "  harness socket: $DATA_ROOT/run/harness.sock"
  echo "  ledger: $DATA_ROOT/data/event-ledger.sqlite3"
}

status_all() {
  tmux_cmd ls 2>/dev/null || true
  echo "---"
  echo "session.json: $PHOOBARIUM_SESSION_FILE $( [[ -f $PHOOBARIUM_SESSION_FILE ]] && echo OK || echo missing )"
  echo "harness.sock: $DATA_ROOT/run/harness.sock $( [[ -S $DATA_ROOT/run/harness.sock ]] && echo OK || echo missing )"
  echo "ledger: $DATA_ROOT/data/event-ledger.sqlite3 $( [[ -f $DATA_ROOT/data/event-ledger.sqlite3 ]] && echo OK || echo missing )"
}

logs_all() {
  echo "=== phoobarium-tauri ==="
  tmux_cmd capture-pane -pt phoobarium-tauri -S -80 || true
  echo "=== phoobarium-mock ==="
  tmux_cmd capture-pane -pt phoobarium-mock -S -40 || true
}

case "${1:-start}" in
  start) start_all ;;
  status) status_all ;;
  logs) logs_all ;;
  *)
    echo "usage: $0 [start|status|logs]" >&2
    exit 2
    ;;
esac

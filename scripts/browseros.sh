#!/usr/bin/env bash
# BrowserOS launcher / prober for Codexa.
#
# BrowserOS self-manages its own ports via its sidecar config
# (`<user-data-dir>/.browseros/config.json`):
#     ports.cdp = 9100   ← DevTools endpoint (Codexa's live mirror attaches here)
#     ports.proxy = 9000
#     ports.server = 9200 ← the built-in MCP server (Codexa's drive path: /mcp)
#
# IMPORTANT: do NOT pass --remote-debugging-port. Overriding it makes the bundled
# `browseros_server` fail ("Failed to start CDP" on 9100) and crash-loop, so the
# MCP endpoint never comes up (the proxy answers 503). Let BrowserOS own its ports.
#
# This box has FUSE3 but not FUSE2, so the AppImage is pre-extracted and we exec
# the extracted AppRun directly.
set -euo pipefail

ROOT="${BROWSEROS_HOME:-$HOME/.config/codexa/browseros}"
APPRUN="$ROOT/squashfs-root/AppRun"
PROFILE="$ROOT/profile"
MCP_URL="http://127.0.0.1:9200/mcp"
HEALTH_URL="http://127.0.0.1:9200/system/health"
CDP_URL="http://127.0.0.1:9100/json/version"

usage() { echo "usage: $0 {start|stop|status|probe}"; exit 2; }

is_running() { pgrep -f "squashfs-root/opt/browseros/browseros --user-data-dir" >/dev/null 2>&1; }

start() {
  if is_running; then echo "BrowserOS already running"; else
    [ -x "$APPRUN" ] || { echo "AppRun missing at $APPRUN (extract the AppImage first)"; exit 1; }
    mkdir -p "$PROFILE"
    # BROWSEROS_PROFILE_DIRECTORY selects WHICH profile inside the user-data dir
    # (e.g. "Profile 2" — the owner's signed-in one), so Google-auth sessions and
    # saved passwords come along. Unset ⇒ BrowserOS opens its last-used profile.
    PROFILE_DIR_ARGS=()
    if [ -n "${BROWSEROS_PROFILE_DIRECTORY:-}" ]; then
      PROFILE_DIR_ARGS=(--profile-directory="$BROWSEROS_PROFILE_DIRECTORY")
    fi
    setsid nohup "$APPRUN" \
      --user-data-dir="$PROFILE" \
      "${PROFILE_DIR_ARGS[@]}" \
      --no-first-run \
      --no-default-browser-check \
      >"$ROOT/browser.out" 2>&1 </dev/null &
    disown || true
    echo "BrowserOS starting…"
  fi
  # Wait for the MCP server to report healthy (it needs CDP up first).
  for _ in $(seq 1 60); do
    if curl -sf --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
      echo "ready: $(curl -s --max-time 3 "$HEALTH_URL")"
      return 0
    fi
    sleep 1
  done
  echo "timed out waiting for $HEALTH_URL" >&2
  exit 1
}

stop() {
  pkill -f "squashfs-root/opt/browseros/browseros" 2>/dev/null || true
  pkill -f "browseros_server" 2>/dev/null || true
  echo "BrowserOS stopped"
}

status() {
  is_running && echo "process: running" || echo "process: not running"
  echo -n "cdp   9100: "; curl -sf --max-time 3 "$CDP_URL" >/dev/null 2>&1 && echo OK || echo DOWN
  echo -n "mcp   9200: "; curl -sf --max-time 3 "$HEALTH_URL" >/dev/null 2>&1 && echo "OK $(curl -s --max-time 3 "$HEALTH_URL")" || echo DOWN
}

probe() {
  # `mktemp` + `trap`, not a FIXED /tmp path.
  #
  # `/tmp/browseros_mcp_hdr.txt` is world-writable and predictable, so any other
  # local process could pre-create it as a symlink and have this script's `-D`
  # write through the link (and, for a root-run script, overwrite an arbitrary
  # file). It also raced against a second copy of this script. `mktemp` creates the
  # file safely with 0600 and a unique name; the trap removes it on every exit path.
  local hdr
  hdr="$(mktemp -t browseros_mcp_hdr.XXXXXX)" || { echo "could not create a temp file" >&2; return 1; }
  trap 'rm -f "$hdr"' RETURN
  echo "--- MCP initialize ---"
  curl -s --max-time 15 -D "$hdr" -X POST "$MCP_URL" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"codexa","version":"1.0.0"}}}' \
    | head -c 800
  echo; echo "--- session header ---"; grep -i "mcp-session-id" "$hdr" || echo "(none)"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  probe) probe ;;
  *) usage ;;
esac

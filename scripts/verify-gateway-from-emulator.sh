#!/usr/bin/env bash
# Prove a phone can complete the FULL authenticated flow against the gateway over
# the network, using only tools that exist on a stock emulator (`nc` — there is
# no curl).
#
#   ./scripts/verify-gateway-from-emulator.sh
#
# Starts its own gateway, so the 60-second pairing code is always fresh — a stale
# code failing here would say nothing about the network. Emits PASS/FAIL per step
# and exits non-zero if any step fails, so it works as a check, not a demo.
set -euo pipefail

ADB="${ADB:-adb}"
SERIAL="${SERIAL:-emulator-5554}"
HOST_IP="${HOST_IP:-10.0.2.2}"   # the emulator's alias for the host loopback
PORT="${PORT:-8799}"             # a dev port, so it cannot collide with the desktop app
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS=0
FAIL=0
GW_PID=""
TMP_DIR="$(mktemp -d -t codexa-verify-gw-XXXXXX)"
chmod 700 "$TMP_DIR"
GW_BUNDLE="$TMP_DIR/gateway.cjs"
GW_LOG="$TMP_DIR/gateway.log"

step() { printf '\n\033[1m%s\033[0m\n' "$1"; }
ok()   { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
bad()  { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }

cleanup() {
  [ -n "$GW_PID" ] && kill "$GW_PID" 2>/dev/null || true
  rm -rf "$TMP_DIR" 2>/dev/null || true
}
trap cleanup EXIT

# ── issue an HTTP request FROM THE EMULATOR ──────────────────────────────────
# The format string is printed directly rather than pre-built, because piping a
# pre-expanded multi-line string back through printf mangles the CRLFs and the
# gateway answers 400.
remote() {
  local method="$1" path="$2" body="${3:-}" headers="${4:-}"
  if [ -n "$body" ]; then
    printf "%s %s HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\n%sConnection: close\r\n\r\n%s" \
      "$method" "$path" "$HOST_IP" "${#body}" "$headers" "$body" \
      | "$ADB" -s "$SERIAL" shell nc "$HOST_IP" "$PORT" 2>/dev/null || true
  else
    printf "%s %s HTTP/1.1\r\nHost: %s\r\n%sConnection: close\r\n\r\n" \
      "$method" "$path" "$HOST_IP" "$headers" \
      | "$ADB" -s "$SERIAL" shell nc "$HOST_IP" "$PORT" 2>/dev/null || true
  fi
}

field() { printf '%s' "$1" | grep -oE "\"$2\":\"[^\"]+\"" | head -1 | cut -d'"' -f4 || true; }

# ── start a gateway for this run ──────────────────────────────────────────────
step "Starting a gateway on port $PORT"
cd "$ROOT"
if ! ./node_modules/.bin/esbuild scripts/voice-gateway-dev.ts --bundle --platform=node \
      --format=cjs --alias:@shared=./src/shared --external:node:sqlite \
      --outfile="$GW_BUNDLE" >/dev/null 2>&1; then
  bad "could not bundle the gateway"; exit 1
fi
node "$GW_BUNDLE" --lan --port "$PORT" > "$GW_LOG" 2>&1 &
GW_PID=$!

for _ in $(seq 1 25); do
  grep -q "pair code" "$GW_LOG" 2>/dev/null && break
  sleep 0.4
done
CODE=$(grep -oE 'pair code +[0-9a-f]+' "$GW_LOG" 2>/dev/null | tail -1 | awk '{print $NF}' || true)
if [ -z "$CODE" ]; then
  bad "gateway did not start — see $GW_LOG"
  exit 1
fi
ok "gateway listening on $HOST_IP:$PORT (pair code minted)"

AUTH=""
DEVICE=""

step "1. The emulator can reach the gateway over the network"
HEALTH=$(remote GET /v1/health)
case "$HEALTH" in
  *'"ok":true'*) ok "health check answered over TCP" ;;
  *) bad "no health response — got: $(printf '%s' "$HEALTH" | tr -d '\r' | tail -1)" ;;
esac

step "2. An unauthenticated caller gets nothing"
DENY=$(remote POST /v1/calls '{"workspaceId":"code","agentId":"main:code","purpose":"probe"}')
case "$DENY" in
  *unauthorized*) ok "an unauthenticated call request is refused" ;;
  *) bad "expected 401, got: $(printf '%s' "$DENY" | tr -d '\r' | tail -1)" ;;
esac

step "3. Pairing with a short-lived, single-use code"
PAIR=$(remote POST /v1/devices/pair "{\"code\":\"$CODE\"}")
DEVICE=$(field "$PAIR" deviceId)
TOKEN=$(field "$PAIR" token)
if [ -n "$DEVICE" ] && [ -n "$TOKEN" ]; then
  ok "paired $DEVICE from the emulator"
  # Shell-level CRLFs so the header block is well-formed on the wire.
  AUTH="x-codexa-device: $DEVICE"$'\r\n'"Authorization: Bearer $TOKEN"$'\r\n'
else
  bad "pairing failed: $(printf '%s' "$PAIR" | tr -d '\r' | tail -1)"
fi

step "4. The same pairing code cannot be redeemed twice"
AGAIN=$(remote POST /v1/devices/pair "{\"code\":\"$CODE\"}")
case "$AGAIN" in
  *pairing_code_invalid_or_used*) ok "a replayed pairing code is refused" ;;
  *) bad "a replayed code was accepted: $(printf '%s' "$AGAIN" | tr -d '\r' | tail -1)" ;;
esac

if [ -n "$AUTH" ]; then
  step "5. The paired device can read its authorised workspaces"
  WS=$(remote GET /v1/me/workspaces "" "$AUTH")
  case "$WS" in
    *workspaces*) ok "workspaces listed" ;;
    *) bad "no workspaces: $(printf '%s' "$WS" | tr -d '\r' | tail -1)" ;;
  esac

  step "6. The device can create a call"
  CREATE=$(remote POST /v1/calls \
    "{\"workspaceId\":\"code\",\"agentId\":\"main:code\",\"purpose\":\"Emulator network probe\",\"idempotencyKey\":\"emu-verify\"}" "$AUTH")
  CALL=$(field "$CREATE" callId)
  if [ -n "$CALL" ]; then
    ok "created $CALL from the emulator"

    step "7. A retried request with the same key does not ring twice"
    RETRY=$(remote POST /v1/calls \
      "{\"workspaceId\":\"code\",\"agentId\":\"main:code\",\"purpose\":\"Emulator network probe\",\"idempotencyKey\":\"emu-verify\"}" "$AUTH")
    if printf '%s' "$RETRY" | grep -q "$CALL"; then
      ok "the retry returned the ORIGINAL call"
    else
      bad "retry produced a different call"
    fi

    step "8. Answering connects the call"
    ANS=$(remote POST "/v1/calls/$CALL/answer" "" "$AUTH")
    case "$ANS" in
      *'"status":"active"'*) ok "the call reached active" ;;
      *) bad "answer did not connect: $(printf '%s' "$ANS" | tr -d '\r' | tail -1)" ;;
    esac
  else
    bad "call creation failed: $(printf '%s' "$CREATE" | tr -d '\r' | tail -1)"
  fi

  step "9. Revoking the device locks it out immediately"
  remote DELETE "/v1/devices/$DEVICE" "" "$AUTH" >/dev/null
  LOCKED=$(remote GET /v1/me/workspaces "" "$AUTH")
  case "$LOCKED" in
    *unauthorized*) ok "a revoked device can no longer reach the gateway" ;;
    *) bad "a revoked device still has access: $(printf '%s' "$LOCKED" | tr -d '\r' | tail -1)" ;;
  esac
fi

printf '\n\033[1m%d passed, %d failed\033[0m\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]

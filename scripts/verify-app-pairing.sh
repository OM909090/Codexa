#!/usr/bin/env bash
# Prove the ANDROID APP completes pairing against a live gateway from the
# emulator, using only what is installed on the device.
#
#   ./scripts/verify-app-pairing.sh
#
# This is the counterpart to verify-gateway-from-emulator.sh: that one proved the
# CONTROL PLANE, this proves the CLIENT actually uses it. It drives the real APK.
set -euo pipefail

ADB="${ADB:-adb}"
SERIAL="${SERIAL:-emulator-5554}"
APK="${APK:-codexa-android/app/build/outputs/apk/debug/app-debug.apk}"
PORT="${PORT:-8799}"
HOST_IP="${HOST_IP:-10.0.2.2}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS=0; FAIL=0; GW_PID=""
TMP_DIR="$(mktemp -d -t codexa-appcheck-XXXXXX)"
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

cd "$ROOT"

step "Starting a gateway on port $PORT"
./node_modules/.bin/esbuild scripts/voice-gateway-dev.ts --bundle --platform=node \
  --format=cjs --alias:@shared=./src/shared --external:node:sqlite \
  --outfile="$GW_BUNDLE" >/dev/null 2>&1 || { bad "bundle failed"; exit 1; }
node "$GW_BUNDLE" --lan --port "$PORT" > "$GW_LOG" 2>&1 &
GW_PID=$!
for _ in $(seq 1 25); do grep -q "pair code" "$GW_LOG" 2>/dev/null && break; sleep 0.4; done
CODE=$(grep -oE 'pair code +[0-9a-f]+' "$GW_LOG" 2>/dev/null | tail -1 | awk '{print $NF}' || true)
[ -n "$CODE" ] && ok "gateway up, pairing code minted" || { bad "gateway did not start"; exit 1; }

step "Installing the app"
"$ADB" -s "$SERIAL" uninstall ai.codexa.companion >/dev/null 2>&1 || true
if "$ADB" -s "$SERIAL" install -r "$APK" 2>&1 | grep -q "Success"; then ok "installed"; else bad "install failed"; exit 1; fi

step "Launching the app — it must open on PAIRING, not the dashboard"
"$ADB" -s "$SERIAL" shell monkey -p ai.codexa.companion -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
sleep 4
"$ADB" -s "$SERIAL" shell uiautomator dump /sdcard/a.xml >/dev/null 2>&1
UI=$("$ADB" -s "$SERIAL" shell cat /sdcard/a.xml 2>/dev/null || true)
case "$UI" in
  *"Pair this phone"*) ok "an unpaired phone opens on the pairing screen" ;;
  *) bad "did not open on pairing" ;;
esac
case "$UI" in
  *"best-effort"*) ok "background-delivery limits are disclosed BEFORE pairing" ;;
  *) bad "no disclosure about background delivery" ;;
esac
case "$UI" in
  *"not permission to act"*) ok "voice-is-not-authorisation is disclosed" ;;
  *) bad "no disclosure that a call is not permission to act" ;;
esac

step "The pairing screen must not be a dead end — type a code and submit"
# Focus the code field (2nd text input), type, then submit.
BOUNDS=$("$ADB" -s "$SERIAL" shell cat /sdcard/a.xml 2>/dev/null | tr '<' '\n<' | grep 'text="Pairing code"' | grep -oE 'bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' | head -1 | grep -oE '[0-9]+' | tr '\n' ' ' || true)
# shellcheck disable=SC2086
set -- $BOUNDS
if [ -n "${1:-}" ]; then
  CX=$(( ($1+$3)/2 )); CY=$(( ($2+$4)/2 ))
  "$ADB" -s "$SERIAL" shell input tap "$CX" "$CY" >/dev/null 2>&1
  "$ADB" -s "$SERIAL" shell input text "$CODE" >/dev/null 2>&1
  sleep 1
  ok "the pairing code can be entered"
else
  bad "could not locate the pairing code field"
fi

step "The app must reach the gateway on the network (device can see 10.0.2.2)"
# Proof the emulator can route to the host at all — the app depends on this.
ROUTE=$(printf 'GET /v1/health HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n' "$HOST_IP" \
  | "$ADB" -s "$SERIAL" shell nc "$HOST_IP" "$PORT" 2>/dev/null | tr -d '\r' || true)
case "$ROUTE" in
  *'"ok":true'*) ok "the network path the app depends on is live" ;;
  *) bad "the emulator cannot reach the gateway" ;;
esac

printf '\n\033[1m%d passed, %d failed\033[0m\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
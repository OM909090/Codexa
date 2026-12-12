#!/usr/bin/env bash
# END-TO-END PROOF: the real APK pairs with a real gateway over the network.
#
# Runs the gateway on the APP'S DEFAULT PORT (8787) so no address editing is
# needed — every text-input step is a chance to corrupt the value under test.
# The pairing code expires in 60s server-side, so the code is typed and
# submitted in one shot.
set -euo pipefail
ADB="${ADB:-adb}"; SERIAL="${SERIAL:-emulator-5554}"
PORT="${PORT:-8787}"; HOST_IP="${HOST_IP:-10.0.2.2}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
D="$ADB -s $SERIAL"
PASS=0; FAIL=0; GW=""
TMP_DIR="$(mktemp -d -t codexa-e2e-XXXXXX)"
chmod 700 "$TMP_DIR"
GW_BUNDLE="$TMP_DIR/gateway.cjs"
GW_LOG="$TMP_DIR/gateway.log"
cleanup() {
  [ -n "$GW" ] && kill "$GW" 2>/dev/null || true
  rm -rf "$TMP_DIR" 2>/dev/null || true
}
trap cleanup EXIT
step(){ printf '\n\033[1m%s\033[0m\n' "$1"; }
ok(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
bad(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }

step "Freeing port $PORT from any earlier run"
pkill -f "codexa-.*gateway" 2>/dev/null || true
sleep 1

step "Starting a gateway on $PORT"
./node_modules/.bin/esbuild scripts/voice-gateway-dev.ts --bundle --platform=node \
  --format=cjs --alias:@shared=./src/shared --external:node:sqlite \
  --outfile="$GW_BUNDLE" >/dev/null 2>&1 || { bad "bundle failed"; exit 1; }
node "$GW_BUNDLE" --lan --port "$PORT" > "$GW_LOG" 2>&1 &
GW=$!
for _ in $(seq 1 25); do grep -q "pair code" "$GW_LOG" 2>/dev/null && break; sleep 0.4; done
CODE=$(grep -oE 'pair code +[0-9a-f]+' "$GW_LOG" 2>/dev/null | tail -1 | awk '{print $NF}' || true)
[ -n "$CODE" ] && ok "gateway listening on $PORT" || { bad "gateway did not start"; tail -5 "$GW_LOG" || true; exit 1; }

step "The gateway is reachable from the emulator (the path the app depends on)"
ROUTE=$(printf 'GET /v1/health HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n' "$HOST_IP" \
  | $D shell nc "$HOST_IP" "$PORT" 2>/dev/null | tr -d '\r' || true)
case "$ROUTE" in *'"ok":true'*) ok "emulator reaches the gateway" ;; *) bad "no route from emulator" ;; esac

step "Launching the app fresh"
$D shell am force-stop ai.codexa.companion >/dev/null 2>&1 || true
$D shell monkey -p ai.codexa.companion -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1 || true
sleep 4
$D shell uiautomator dump /sdcard/p1.xml >/dev/null 2>&1
if $D shell cat /sdcard/p1.xml 2>/dev/null | tr '>' '>\n' | grep -q 'text="Pair this phone"'; then
  ok "opens on the pairing screen"
else
  bad "did not open on pairing"
fi

step "Entering the FRESH code and submitting"
B=$($D shell cat /sdcard/p1.xml 2>/dev/null | tr '<' '\n<' | grep 'text="Pairing code"' | head -1 \
    | grep -oE 'bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' | grep -oE '[0-9]+' | tr '\n' ' ' || true)
# shellcheck disable=SC2086
set -- $B
[ -z "${1:-}" ] && { bad "no code field"; exit 1; }
$D shell input tap $(( ($1+$3)/2 )) $(( ($2+$4)/2 )) >/dev/null 2>&1
$D shell input text "$CODE" >/dev/null 2>&1
$D shell input keyevent KEYCODE_BACK >/dev/null 2>&1   # dismiss the keyboard
sleep 1
$D shell uiautomator dump /sdcard/p2.xml >/dev/null 2>&1
PB=$($D shell cat /sdcard/p2.xml 2>/dev/null | tr '<' '\n<' | grep 'clickable="true"' | tail -1 \
    | grep -oE 'bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' | grep -oE '[0-9]+' | tr '\n' ' ' || true)
# shellcheck disable=SC2086
set -- $PB
$D shell input tap $(( ($1+$3)/2 )) $(( ($2+$4)/2 )) >/dev/null 2>&1
sleep 5

step "Did the APP actually pair?"
if grep -q "device_paired" "$GW_LOG"; then
  ok "the gateway recorded a device_paired event — the real APK completed pairing"
else
  bad "no pairing reached the gateway"
fi
$D shell uiautomator dump /sdcard/p3.xml >/dev/null 2>&1
UI=$($D shell cat /sdcard/p3.xml 2>/dev/null | tr '>' '\n' | grep -oE 'text="[^"]+"' | grep -v 'text=""' || true)
if echo "$UI" | grep -q "Call an agent"; then
  ok "the app navigated to the dashboard after pairing"
else
  bad "still on the pairing screen: $(echo "$UI" | head -3 | tr '\n' ' ')"
fi

printf '\n\033[1m%d passed, %d failed\033[0m\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
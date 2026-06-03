#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Antigravity Launcher
# Starts the Vite dev server (if not already running), waits for it to be
# ready, then launches the Tauri binary.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

APP_DIR="/home/om/Desktop/antigravity"
BINARY="$APP_DIR/src-tauri/target/debug/app"
VITE_PORT=5173
VITE_URL="http://localhost:$VITE_PORT"
VITE_PID_FILE="/tmp/antigravity-vite.pid"
LOG_FILE="/tmp/antigravity-vite.log"

# ── 0. Ensure inotify watcher limit is high enough ──────────────────────────
INOTIFY_LIMIT=$(cat /proc/sys/fs/inotify/max_user_watches 2>/dev/null || echo 0)
if [ "$INOTIFY_LIMIT" -lt 262144 ]; then
  echo "[Antigravity] Increasing inotify watch limit ($INOTIFY_LIMIT → 524288)..."
  sudo sysctl -w fs.inotify.max_user_watches=524288 2>/dev/null || true
  sudo sh -c 'grep -q "fs.inotify.max_user_watches" /etc/sysctl.conf && sed -i "s/fs.inotify.max_user_watches=.*/fs.inotify.max_user_watches=524288/" /etc/sysctl.conf || echo "fs.inotify.max_user_watches=524288" >> /etc/sysctl.conf' 2>/dev/null || true
fi

# ── 1. Check if Vite is already up ──────────────────────────────────────────
vite_ready() {
  curl -s --connect-timeout 1 "$VITE_URL" >/dev/null 2>&1
}

if ! vite_ready; then
  echo "[Antigravity] Starting Vite dev server..."
  cd "$APP_DIR"
  nohup npx vite --port "$VITE_PORT" >"$LOG_FILE" 2>&1 &
  VITE_PID=$!
  echo "$VITE_PID" > "$VITE_PID_FILE"

  # ── 2. Wait up to 30 s for Vite to become responsive ──────────────────
  WAIT=0
  until vite_ready || [ $WAIT -ge 30 ]; do
    sleep 1
    WAIT=$((WAIT + 1))
  done

  if ! vite_ready; then
    echo "[Antigravity] ERROR: Vite failed to start after ${WAIT}s. Check $LOG_FILE" >&2
    tail -20 "$LOG_FILE" 2>/dev/null || true
    exit 1
  fi
  echo "[Antigravity] Vite ready after ${WAIT}s."
else
  echo "[Antigravity] Vite already running on port $VITE_PORT."
fi

# ── 3. Launch the Tauri binary ───────────────────────────────────────────────
echo "[Antigravity] Launching app binary..."
exec "$BINARY"

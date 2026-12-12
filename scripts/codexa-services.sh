#!/usr/bin/env bash
#
# Operator aid: stop / start the Codexa background services that burn CPU when
# the app is idle, and show what is currently running.
#
# WHY THIS EXISTS
# ---------------
# Codexa has NO idle auto-shutdown for any of its workers or sidecars. Every
# one of them is spawned at boot (or on a repeating timer) and runs until the
# app quits. Verified in the source:
#
#   * src/main/voice/WakeWordEngine.ts        - wake worker, started at boot
#                                               (createBackend.ts:1973)
#   * src/main/voice/stt/SpeechToText.ts      - whisper worker, warmed at boot
#                                               (LiveVoiceEngine.ts:247)
#   * src/main/memory/embedding/localEmbedder.ts - embed worker, warmed 6s
#                                               after boot (createBackend.ts:972)
#   * src/main/knowledge/fabric/LightRagBackend.ts - lightrag-server sidecar,
#                                               re-spawned every 45s by the
#                                               fabric ingestor
#   * src/main/services/whatsapp/waRuntime.ts - whatsapp-bridge, RE-SPAWNED by
#                                               a timer within 30s of dying
#                                               (waRuntime.ts:485)
#
#   There is no global idle/suspend mechanism anywhere: `powerMonitor`,
#   `powerSaveBlocker`, `shutdownWhenIdle` and `suspendWhenIdle` have ZERO
#   matches across src/.
#
# So the only way to make them "work when needed, close when not" is to stop
# them from outside. This script does that, reversibly.
#
# USAGE
#   ./scripts/codexa-services.sh status     # show what is running (default)
#   ./scripts/codexa-services.sh stop       # stop the idle CPU burn
#   ./scripts/codexa-services.sh start      # bring them back
#   ./scripts/codexa-services.sh stop all   # also stop the app's own workers
#
# NOTE ON THE APP'S OWN WORKERS (wake / stt / embed)
#   These are children of the running Electron app. Killing them frees the CPU
#   immediately and the app will NOT resurrect them on its own -- they are only
#   restarted by an explicit voice/knowledge action or an app restart.
#   `start` cannot revive them from outside the app (they are in-process
#   children); restart the app (`npm run dev`) to get them back.
set -euo pipefail

readonly CODEXA_DIR="${CODEXA_DIR:-$HOME/.config/codexa}"
readonly CONTAINERS=(searxng crawl4ai-codexa)

# Workers the Electron app spawns as children. Killing the parent-less process
# is safe: the app re-spawns one only on an explicit user action.
readonly WORKER_PATTERNS=(
  'wake_worker\.py'
  'stt_worker\.py'
  'embed_worker\.py'
)

step() { printf '\n\033[1m%s\033[0m\n' "$1"; }
ok()   { printf '  \033[32m%s\033[0m %s\n' "$1" "$2"; }
warn() { printf '  \033[33m%s\033[0m %s\n' "$1" "$2"; }
err()  { printf '  \033[31m%s\033[0m %s\n' "$1" "$2"; }

# ---------------------------------------------------------------------------
# status
# ---------------------------------------------------------------------------
show_status() {
  step 'Codexa background services'
  local p
  for p in "${WORKER_PATTERNS[@]}"; do
    if pgrep -af "$p" >/dev/null 2>&1; then
      warn 'RUNNING' "$(pgrep -af "$p" | awk '{print $1" "$2}' | tr '\n' ' ')"
    else
      ok 'stopped' "$p"
    fi
  done

  if pgrep -af 'lightrag-server' >/dev/null 2>&1; then
    local st
    st=$(ps -o stat= -p "$(pgrep -f 'lightrag-server' | head -1)" 2>/dev/null | tr -d ' ')
    if [[ "$st" == T* ]]; then
      warn 'FROZEN' "lightrag-server (SIGSTOP, 0% CPU, will NOT respawn)"
    else
      warn 'RUNNING' "lightrag-server (pid $(pgrep -f 'lightrag-server' | head -1))"
    fi
  else
    ok 'stopped' 'lightrag-server'
  fi

  if pgrep -af 'whatsapp-bridge' >/dev/null 2>&1; then
    local st
    st=$(ps -o stat= -p "$(pgrep -f 'whatsapp-bridge' | head -1)" 2>/dev/null | tr -d ' ')
    if [[ "$st" == T* ]]; then
      warn 'FROZEN' "whatsapp-bridge (SIGSTOP, 0% CPU, will NOT respawn)"
    else
      warn 'RUNNING' "whatsapp-bridge (pid $(pgrep -f 'whatsapp-bridge' | head -1))"
    fi
  else
    ok 'stopped' 'whatsapp-bridge'
  fi

  for c in "${CONTAINERS[@]}"; do
    if podman ps --format '{{.Names}}' 2>/dev/null | grep -qx "$c"; then
      warn 'RUNNING' "container $c"
    else
      ok 'stopped' "container $c"
    fi
  done

  step 'System load'
  printf '  %s\n' "$(cat /proc/loadavg)"
  printf '  %s\n' "$(ps -eo %cpu,args --sort=-%cpu --no-headers | head -6 | cut -c1-88)"
}

# ---------------------------------------------------------------------------
# stop
# ---------------------------------------------------------------------------
stop_all() {
  step 'Stopping Codexa background services'

  # 1. Workers: SIGTERM. The app holds no auto-restart for these, so they
  #    stay down until an explicit voice/knowledge action or an app restart.
  local pat pids
  for pat in "${WORKER_PATTERNS[@]}"; do
    pids=$(pgrep -f "$pat" 2>/dev/null || true)
    if [[ -n "$pids" ]]; then
      # shellcheck disable=SC2086
      kill -TERM $pids 2>/dev/null || true
      ok 'stopped' "$pat (pids: $(echo "$pids" | tr '\n' ' '))"
    else
      ok 'already stopped' "$pat"
    fi
  done

  # 2. lightrag-server + whatsapp-bridge: SIGSTOP, not SIGKILL.
  #    SIGKILL makes the app RESPAWN them:
  #      - whatsapp-bridge -> waRuntime.ts:485 scheduleRestart() within 30s
  #      - lightrag-server -> fabric ingestor re-ensureReady() every 45s
  #    SIGSTOP freezes them: 0% CPU, no exit event, so no respawn, and
  #    SIGCONT brings them back untouched.
  for pat in 'lightrag-server' 'whatsapp-bridge'; do
    pids=$(pgrep -f "$pat" 2>/dev/null || true)
    if [[ -n "$pids" ]]; then
      # shellcheck disable=SC2086
      kill -STOP $pids 2>/dev/null || true
      warn 'frozen' "$pat (SIGSTOP -- 0% CPU, no respawn; 'start' resumes it)"
    else
      ok 'already stopped' "$pat"
    fi
  done

  # 3. Containers: the app never relaunches a dead container (SearchEngineService
  #    and ExtractEngineService only poll the HTTP endpoint), so a plain stop
  #    is enough.
  for c in "${CONTAINERS[@]}"; do
    if podman ps --format '{{.Names}}' 2>/dev/null | grep -qx "$c"; then
      podman stop "$c" >/dev/null 2>&1 && ok 'stopped' "container $c" \
        || err 'failed' "container $c"
    else
      ok 'already stopped' "container $c"
    fi
  done

  step 'Done'
  printf '  %s\n' "$(cat /proc/loadavg)"
}

# ---------------------------------------------------------------------------
# start
# ---------------------------------------------------------------------------
start_all() {
  step 'Starting Codexa background services'

  # Resume the frozen sidecars.
  for pat in 'lightrag-server' 'whatsapp-bridge'; do
    pids=$(pgrep -f "$pat" 2>/dev/null || true)
    if [[ -n "$pids" ]]; then
      # shellcheck disable=SC2086
      kill -CONT $pids 2>/dev/null || true
      ok 'resumed' "$pat (SIGCONT)"
    else
      warn 'not running' "$pat -- the app will start it on its next use"
    fi
  done

  # Containers.
  for c in "${CONTAINERS[@]}"; do
    if podman ps --format '{{.Names}}' 2>/dev/null | grep -qx "$c"; then
      ok 'already running' "container $c"
    else
      podman start "$c" >/dev/null 2>&1 && ok 'started' "container $c" \
        || err 'failed' "container $c"
    fi
  done

  step 'Note'
  printf '  The wake / whisper / embed workers are children of the running\n'
  printf '  Electron app and cannot be revived from outside it. They come\n'
  printf '  back on the next voice or semantic-recall action -- or restart\n'
  printf '  the app (npm run dev) to get them immediately.\n'
}

main() {
  case "${1:-status}" in
    status) show_status ;;
    stop)
      stop_all
      [[ "${2:-}" == 'all' ]] && stop_workers_only_note
      ;;
    start|resume) start_all ;;
    *)
      err 'usage' "$0 {status|stop [all]|start}"
      exit 2
      ;;
  esac
}

stop_workers_only_note() {
  step 'Note'
  printf '  The wake / whisper / embed workers stay down until the app\n'
  printf '  restarts or an explicit voice/knowledge action is taken.\n'
}

main "$@"

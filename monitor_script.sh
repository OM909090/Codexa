#!/usr/bin/env bash
#
# Local operator aid: poll whether the editor agent and a browser are running.
#
# NOT part of the application. It lives in the repo root only because that is
# where it was written; `monitor_log.txt` is gitignored.
#
# Three problems this rewrite fixes, all of which made it worse than useless over
# time:
#
#  1. UNBOUNDED LOG. It appended 8 lines per minute forever — ~11 500 lines/day —
#     to a file nothing ever truncated. Now it rotates at MAX_BYTES and keeps one
#     previous generation.
#  2. `pgrep -f "browser"` matched ANY command line containing the substring
#     "browser", which includes this script itself, an editor with a file named
#     `browser.ts` open, and every `grep browser`. It reported "BROWSER IS
#     RUNNING" essentially always. Matching is now against process NAMES with an
#     explicit list.
#  3. `TARGET_PROCESS` was assigned and never read.
#
# Usage: ./monitor_script.sh [interval-seconds]
set -euo pipefail

readonly LOG_FILE="${MONITOR_LOG:-$(dirname "$(readlink -f "$0")")/monitor_log.txt}"
readonly INTERVAL="${1:-60}"
# Rotate at 1 MiB, keeping one previous generation (~2 MiB total, bounded).
readonly MAX_BYTES=$((1024 * 1024))

# Process NAMES to look for. `pgrep -x` matches the executable name exactly, so a
# command line that merely mentions the word does not count.
readonly WATCH_NAMES=(kiro chrome chromium firefox)

rotate_if_large() {
  [ -f "$LOG_FILE" ] || return 0
  local size
  size=$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)
  if [ "$size" -gt "$MAX_BYTES" ]; then
    mv -f "$LOG_FILE" "$LOG_FILE.1"
    : > "$LOG_FILE"
  fi
}

log() {
  printf '%s  %s\n' "$(date -Is)" "$1" >> "$LOG_FILE"
}

# One line per poll, not eight — the separators and blank lines tripled the volume
# without adding information.
main() {
  log "monitor started (interval ${INTERVAL}s, watching: ${WATCH_NAMES[*]})"
  while true; do
    rotate_if_large
    local report=()
    for name in "${WATCH_NAMES[@]}"; do
      if pgrep -x "$name" > /dev/null 2>&1; then
        report+=("${name}=up")
      else
        report+=("${name}=down")
      fi
    done
    log "${report[*]}"
    sleep "$INTERVAL"
  done
}

main

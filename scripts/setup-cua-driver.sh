#!/usr/bin/env bash
#
# Codexa background desktop-control setup — installs trycua's open-source
# `cua-driver`, the daemon that lets the agent click/type/scroll/drag in the
# BACKGROUND (no cursor warp, no focus steal) via the OS accessibility + input
# stack (Linux: AT-SPI + XTest/virtual-keyboard; macOS: AX; Windows: UIA).
#
# When cua-driver is present Codexa uses it as the PRIMARY desktop engine; when
# it is absent Codexa transparently falls back to the foreground xdotool engine,
# so desktop control always works — this script just unlocks the better path.
#
# SECURITY / TRANSPARENCY:
#   • This runs trycua's official installer script fetched over HTTPS. It is the
#     SAME one-liner published at https://cua.ai/docs/how-to-guides/driver/install
#     and github.com/trycua/cua. Review it before running if you like:
#       curl -fsSL "$CUA_DRIVER_INSTALL_URL"
#   • It installs into a USER path (no sudo/admin) — typically ~/.local/bin.
#   • Pin/override the source with CUA_DRIVER_INSTALL_URL (e.g. a specific tag)
#     if you don't want `main`.
#
# Usage:  npm run setup:cua           (or)   bash scripts/setup-cua-driver.sh
#
set -euo pipefail

# The official installer. Overridable so you can pin a release tag instead of main.
CUA_DRIVER_INSTALL_URL="${CUA_DRIVER_INSTALL_URL:-https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh}"

say()  { printf '\033[36m» %s\033[0m\n' "$*"; }
ok()   { printf '\033[32m✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*"; }

if ! command -v curl >/dev/null 2>&1; then
  warn "curl is required to fetch the cua-driver installer. Install curl and re-run."
  exit 1
fi

say "Installing cua-driver from: $CUA_DRIVER_INSTALL_URL"
say "(trycua's official installer — installs into a user path, no sudo needed)"

# Fetch then execute. Fetching to a variable first means a truncated/failed
# download aborts BEFORE anything runs (safer than a raw pipe that executes a
# partial script if the connection drops mid-stream).
installer="$(curl -fsSL "$CUA_DRIVER_INSTALL_URL")" || {
  warn "Could not download the cua-driver installer (network/URL problem)."
  warn "Codexa will keep using the foreground (xdotool) desktop engine."
  exit 1
}
bash -c "$installer"

# ── Verify ───────────────────────────────────────────────────────────────────
# The installer usually drops the binary in ~/.local/bin; make sure it resolves.
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
if command -v cua-driver >/dev/null 2>&1; then
  ok "cua-driver installed: $(command -v cua-driver)"
  # Best-effort version + status (never fail setup on these).
  cua-driver --version 2>/dev/null | head -n1 | sed 's/^/  version: /' || true
  say "Starting the daemon check…"
  cua-driver status 2>/dev/null | head -n1 || warn "daemon not running yet — Codexa starts it on demand."
  ok "Background desktop control is ready. Codexa will use cua-driver as the primary engine."
else
  warn "cua-driver did not resolve on PATH after install."
  warn "If it installed elsewhere, set its path in Settings ▸ Desktop (cua binary path)."
  warn "Codexa will keep using the foreground (xdotool) engine until then."
  exit 1
fi

#!/usr/bin/env bash
#
# Codexa offline semantic-recall setup — installs the 100% local, free embedding
# stack into the SAME dedicated Python venv the voice runtime uses
# (~/.config/codexa/venv), so the app finds it automatically via
# core/paths.ts::venvPython().
#
#   • Embeddings → fastembed (ONNX, no torch) running BAAI/bge-small-en-v1.5
#                  (384-dim, ~130 MB). Downloads ONCE, then runs fully offline.
#
# This NEVER calls a cloud/chat provider. It powers Codexa's offline semantic
# memory recall (knowledge-graph + episodic retrieval blend a local
# embedding-similarity score with lexical FTS). Until this is installed — or if
# it is skipped — recall stays purely lexical and nothing else changes.
#
# WHY a standalone script (vs. the optional step inside setup-voice.sh):
# semantic recall does not need the heavy voice stack (Kokoro/whisper/torch), so
# an owner who only wants local embeddings can provision them in seconds without
# the multi-hundred-MB voice download. setup-voice.sh still installs it too.
#
# Usage:
#   npm run setup:embeddings
#   CODEXA_EMBED_MODEL=BAAI/bge-base-en-v1.5 npm run setup:embeddings   # bigger model
#
set -euo pipefail

VENV="${CODEXA_VENV:-$HOME/.config/codexa/venv}"
PY_BIN="${CODEXA_SETUP_PYTHON:-python3}"
EMBED_MODEL="${CODEXA_EMBED_MODEL:-BAAI/bge-small-en-v1.5}"

say() { printf '\033[36m» %s\033[0m\n' "$*"; }
ok()  { printf '\033[32m✓ %s\033[0m\n' "$*"; }
warn(){ printf '\033[33m! %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*"; exit 1; }

# ── Python venv (shared with the voice runtime) ──────────────────────────────
if [ ! -x "$VENV/bin/python" ]; then
  say "Creating venv at $VENV"
  "$PY_BIN" -m venv "$VENV" || die "could not create venv at $VENV (is python3-venv installed?)"
  ok "venv created"
else
  ok "venv exists at $VENV"
fi

PIP="$VENV/bin/pip"
say "Upgrading pip"
"$PIP" install --quiet --upgrade pip >/dev/null 2>&1 || warn "pip upgrade skipped"

# ── Install fastembed (ONNX, CPU, no torch) ──────────────────────────────────
say "Installing fastembed (local ONNX embeddings — this can take a minute)…"
# Pinned via the shared requirements file (see requirements-embeddings.txt for
# why an unpinned `pip install fastembed` is not acceptable here).
REQ_EMB="$(dirname "$0")/requirements-embeddings.txt"
[ -f "$REQ_EMB" ] || die "missing $REQ_EMB — the pinned dependency list is part of the repo"
"$PIP" install --quiet -r "$REQ_EMB" || die "fastembed install failed — semantic recall cannot be enabled"
ok "fastembed installed"

# ── Warm + verify the model end-to-end ───────────────────────────────────────
# Downloads the model once (then fully offline) and PROVES it produces a real,
# finite, correctly-dimensioned vector — the exact contract LocalEmbedder relies
# on. Exits non-zero on any failure so the caller knows recall is NOT ready.
say "Warming + verifying the embedding model ($EMBED_MODEL)…"
CODEXA_EMBED_MODEL="$EMBED_MODEL" "$VENV/bin/python" - <<'PY' || die "embedding verification failed"
import os, sys, math
model_name = os.environ.get("CODEXA_EMBED_MODEL", "BAAI/bge-small-en-v1.5")
try:
    from fastembed import TextEmbedding
except Exception as e:
    print(f"  import failed: {e!r}", file=sys.stderr); sys.exit(1)
try:
    model = TextEmbedding(model_name=model_name)
    vecs = list(model.embed(["semantic recall probe", "a second sentence"]))
except Exception as e:
    print(f"  model/embed failed: {e!r}", file=sys.stderr); sys.exit(1)
if len(vecs) != 2:
    print(f"  expected 2 vectors, got {len(vecs)}", file=sys.stderr); sys.exit(1)
dim = len(vecs[0])
if dim <= 0:
    print("  degenerate (0-dim) vector", file=sys.stderr); sys.exit(1)
# Every component must be a finite float (NaN/Inf would poison cosine scores).
if not all(math.isfinite(float(x)) for x in vecs[0]):
    print("  vector contains non-finite values", file=sys.stderr); sys.exit(1)
print(f"  model={model_name}  dim={dim}  vectors={len(vecs)}  sample={float(vecs[0][0]):.5f}")
PY

ok "Semantic recall model ready (offline)."
say "Enable it in Settings → semantic recall (or set limits.semanticRecall=true)."
say "Codexa uses $VENV automatically — no further configuration needed."

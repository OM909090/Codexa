#!/usr/bin/env bash
#
# Codexa Knowledge Fabric setup — provisions the LightRAG + Qdrant retrieval
# stack that sits behind the Knowledge Gateway (alongside the built-in SQLite
# graph). Everything is LOCAL and OPTIONAL: until this runs and the fabric is
# enabled, recall stays on the SQLite graph and nothing else changes.
#
#   • LightRAG (graph-RAG) → installed into the SAME dedicated venv the voice /
#     embedding runtimes use (~/.config/codexa/venv), so the app finds its
#     `lightrag-server` sidecar automatically via core/paths.ts::venvBin().
#   • Qdrant (hybrid dense+sparse vectors) → a local server on 127.0.0.1:6333.
#     Started here via Docker when available (opt-in), else run it yourself.
#   • @qdrant/js-client-rest → the Node client the app talks to Qdrant with;
#     installed by `npm install` (it is a normal project dependency).
#
# LightRAG needs an LLM + an embedding backend. BY DEFAULT Codexa provides BOTH
# itself, over a loopback bridge: the LLM is your CONNECTED provider/model and the
# embeddings are Codexa's LOCAL model (BAAI/bge-small-en-v1.5, the same one that
# feeds Qdrant). So no Ollama and no second API key are required for the default
# path — just install the local embedder once (npm run setup:embeddings). You can
# still switch knowledgeFabric.lightrag.{llmBinding,embeddingBinding} to
# 'ollama'/'openai' in Settings if you prefer an external backend.
#
# Usage:
#   npm run setup:knowledge-fabric
#   CODEXA_START_QDRANT=1 npm run setup:knowledge-fabric   # also start Qdrant via Docker
#
set -euo pipefail

VENV="${CODEXA_VENV:-$HOME/.config/codexa/venv}"
PY_BIN="${CODEXA_SETUP_PYTHON:-python3}"
QDRANT_IMAGE="${CODEXA_QDRANT_IMAGE:-qdrant/qdrant:latest}"
QDRANT_STORAGE="${CODEXA_QDRANT_STORAGE:-$HOME/.config/codexa/knowledge-fabric/qdrant}"

say() { printf '\033[36m» %s\033[0m\n' "$*"; }
ok()  { printf '\033[32m✓ %s\033[0m\n' "$*"; }
warn(){ printf '\033[33m! %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*"; exit 1; }

# ── Python venv (shared with the voice + embedding runtimes) ─────────────────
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

# ── Install LightRAG (server + API extras) ───────────────────────────────────
say "Installing LightRAG (lightrag-hku[api]) — this can take a few minutes…"
"$PIP" install --quiet "lightrag-hku[api]" || die "LightRAG install failed — the graph-RAG backend cannot be enabled"
ok "LightRAG installed"

# ── Verify the import + server entrypoint ────────────────────────────────────
say "Verifying LightRAG…"
"$VENV/bin/python" - <<'PY' || die "LightRAG verification failed"
import sys
try:
    import lightrag
except Exception as e:
    print(f"  import lightrag failed: {e!r}", file=sys.stderr); sys.exit(1)
ver = getattr(lightrag, "__version__", "unknown")
try:
    import importlib
    importlib.import_module("lightrag.api.lightrag_server")
    entry = "module lightrag.api.lightrag_server"
except Exception:
    entry = "console script lightrag-server"
print(f"  lightrag={ver}  server={entry}")
PY
ok "LightRAG ready"

if [ -x "$VENV/bin/lightrag-server" ]; then
  ok "lightrag-server console script present"
else
  warn "lightrag-server script not found; the app will fall back to 'python -m lightrag.api.lightrag_server'"
fi

# ── Qdrant (local vector server) ─────────────────────────────────────────────
mkdir -p "$QDRANT_STORAGE"
if command -v docker >/dev/null 2>&1; then
  if [ "${CODEXA_START_QDRANT:-0}" = "1" ]; then
    say "Starting Qdrant via Docker on 127.0.0.1:6333…"
    docker rm -f codexa-qdrant >/dev/null 2>&1 || true
    docker run -d --name codexa-qdrant \
      -p 127.0.0.1:6333:6333 \
      -v "$QDRANT_STORAGE:/qdrant/storage" \
      "$QDRANT_IMAGE" >/dev/null || warn "could not start Qdrant container (start it manually)"
    ok "Qdrant container 'codexa-qdrant' started (storage: $QDRANT_STORAGE)"
  else
    say "Docker detected. Start Qdrant when you want the vector backend:"
    printf '    docker run -d --name codexa-qdrant -p 127.0.0.1:6333:6333 \\\n'
    printf '      -v "%s:/qdrant/storage" %s\n' "$QDRANT_STORAGE" "$QDRANT_IMAGE"
    say "…or re-run with CODEXA_START_QDRANT=1 to start it now."
  fi
else
  warn "Docker not found. Install Qdrant yourself (binary or container) and expose 127.0.0.1:6333."
  say "See https://qdrant.tech/documentation/quickstart/ for a local install."
fi

# ── Node client (normal project dependency) ──────────────────────────────────
say "Ensure the Node client is installed: run 'npm install' (adds @qdrant/js-client-rest)."

echo
ok "Knowledge Fabric dependencies provisioned."
say "Next: run 'npm install' + 'npm run setup:embeddings', start Qdrant, then enable"
say "it in Settings (knowledgeFabric.enabled = true). LightRAG uses Codexa's own"
say "connected model + local embedder by default; the app manages the sidecar."

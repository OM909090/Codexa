#!/usr/bin/env bash
#
# Codexa offline voice setup — installs the 100% local, free, unlimited voice
# stack into a dedicated Python venv at ~/.config/codexa/venv:
#
#   • STT  → faster-whisper (CTranslate2, CPU int8)      — speech to text
#   • TTS  → KittenTTS (tiny CPU ONNX model)             — text to speech
#   • Wake → openWakeWord ("Hey Jarvis", bundled ONNX)   — always-listening
#   • Mic  → sounddevice (PortAudio) for wake capture + VAD
#
# Nothing here calls a cloud API. After setup the whole pipeline runs offline.
#
# Hindi: Kokoro carries four Hindi voices (hf_alpha, hf_beta, hm_omega, hm_psi)
# and a single Kokoro voice speaks Hindi AND English — so no extra engine, model
# or download is needed for bilingual speech. See CODEXA_VOICE_LANGS below for
# the Japanese/Chinese packs, which DO need extra G2P dependencies.
#
# Usage:  bash scripts/setup-voice.sh
#
set -euo pipefail

VENV="${CODEXA_VENV:-$HOME/.config/codexa/venv}"
PY_BIN="${CODEXA_SETUP_PYTHON:-python3}"

say() { printf '\033[36m» %s\033[0m\n' "$*"; }
ok()  { printf '\033[32m✓ %s\033[0m\n' "$*"; }
warn(){ printf '\033[33m! %s\033[0m\n' "$*"; }

# ── System dependencies (informational — need your package manager) ──────────
say "Checking system dependencies…"
missing_sys=()
ldconfig_bin() { command -v ldconfig || echo /sbin/ldconfig; }
have_lib() {
  local lc; lc="$(ldconfig_bin)"
  "$lc" -p 2>/dev/null | grep -qi "$1" && return 0
  # Fallback: look in the standard multiarch lib dirs.
  ls /usr/lib/*/"$1"* /usr/lib/"$1"* /lib/*/"$1"* 2>/dev/null | grep -q . 
}

command -v ffmpeg >/dev/null 2>&1 && ok "ffmpeg" || missing_sys+=("ffmpeg")
have_lib libespeak-ng && ok "libespeak-ng (KittenTTS phonemizer)" || missing_sys+=("espeak-ng")
have_lib libportaudio && ok "libportaudio (mic capture)" || missing_sys+=("portaudio19-dev")

if [ "${#missing_sys[@]}" -gt 0 ]; then
  warn "Missing system libraries: ${missing_sys[*]}"
  warn "Install them, e.g. on Debian/Ubuntu:"
  warn "    sudo apt-get install -y ffmpeg espeak-ng libportaudio2 portaudio19-dev"
  warn "(continuing — pip install may still work if the libs appear later)"
fi

# ── Python venv ──────────────────────────────────────────────────────────────
if [ ! -x "$VENV/bin/python" ]; then
  say "Creating venv at $VENV"
  "$PY_BIN" -m venv "$VENV"
  ok "venv created"
else
  ok "venv exists at $VENV"
fi

PIP="$VENV/bin/pip"
say "Upgrading pip"
"$PIP" install --quiet --upgrade pip >/dev/null 2>&1 || warn "pip upgrade skipped"

# ── Python packages (all CPU, all offline at runtime) ────────────────────────
say "Installing offline voice packages (this can take a few minutes)…"
# Kokoro (primary neural TTS, 48 voices / 9 languages) + faster-whisper (STT) +
# openWakeWord (wake) + KittenTTS (tiny fallback). Piper is optional/legacy.
# librosa = Content Studio beat detection; yt-dlp = Content Studio media download.
"$PIP" install --quiet \
  "faster-whisper>=1.0" \
  "kokoro>=0.9" \
  "kittentts" \
  "soundfile" \
  "openwakeword>=0.4" \
  "sounddevice" \
  "librosa" \
  "yt-dlp"
# Piper is optional — install if available but never fail setup on it.
"$PIP" install --quiet "piper-tts" >/dev/null 2>&1 && ok "piper-tts (optional) installed" || warn "piper-tts (optional) not installed — Kokoro is the default engine"
ok "packages installed"

# ── Semantic recall (OPTIONAL) — fully-offline LOCAL embeddings ──────────────
# Powers Codexa's offline semantic memory recall. It NEVER calls a cloud/chat
# provider: fastembed runs an ONNX model locally (no torch). The model downloads
# ONCE (~130 MB) then runs fully offline. Enable "semantic recall" in Settings
# after this installs; until then (or if it's skipped) recall stays lexical.
say "Installing optional offline embedding model (semantic recall)…"
"$PIP" install --quiet "fastembed" >/dev/null 2>&1 \
  && ok "fastembed (semantic recall) installed" \
  || warn "fastembed (optional) not installed — semantic recall stays off; recall falls back to lexical"

# ── Content Studio image generation (OPTIONAL) — local text-to-image ─────────
# Powers the studio's `video_generate_image` tool via diffusers (torch is already
# a voice dep). Free/local; downloads a small model (stabilityai/sd-turbo) on
# first use and runs on CPU — no GPU required, just slower. Skipped by default
# (diffusers pulls extra weight); enable with CODEXA_IMAGE_GEN=1.
if [ "${CODEXA_IMAGE_GEN:-0}" = "1" ]; then
  say "Installing optional local image generation (diffusers)…"
  "$PIP" install --quiet "diffusers" "accelerate" >/dev/null 2>&1 \
    && ok "diffusers (image generation) installed — video_generate_image is ready" \
    || warn "diffusers (optional) not installed — video_generate_image will report how to enable it"
else
  say "Image generation (video_generate_image) not installed — enable with: CODEXA_IMAGE_GEN=1 npm run setup:voice"
fi

# ── Kokoro language packs (OPTIONAL) ─────────────────────────────────────────
# English + espeak-backed languages (es/fr/hi/it/pt) work out of the box.
# Japanese and Chinese need extra G2P packs. Set CODEXA_VOICE_LANGS=all to fetch
# them (heavier: pyopenjtalk compiles). Otherwise they're offered but skipped.
if [ "${CODEXA_VOICE_LANGS:-en}" = "all" ]; then
  say "Installing Kokoro Japanese + Chinese language packs (optional, heavier)…"
  "$PIP" install --quiet "misaki[ja]" >/dev/null 2>&1 && ok "Kokoro Japanese pack" || warn "Japanese pack skipped"
  "$PIP" install --quiet "misaki[zh]" >/dev/null 2>&1 && ok "Kokoro Chinese pack"  || warn "Chinese pack skipped"
else
  say "Kokoro extra languages (Japanese/Chinese) not installed — English + espeak languages ready."
  say "  To add them later: CODEXA_VOICE_LANGS=all npm run setup:voice"
fi

# ── Piper voices (OPTIONAL — only if piper-tts installed) ────────────────────
PIPER_VOICES_DIR="${CODEXA_PIPER_VOICES_DIR:-$HOME/.config/codexa/piper-voices}"
if "$VENV/bin/python" -c "import piper" >/dev/null 2>&1; then
say "Downloading Piper voices into $PIPER_VOICES_DIR …"
mkdir -p "$PIPER_VOICES_DIR"
# Default + a couple of good alternatives. `piper.download_voices` fetches the
# .onnx + .onnx.json pair for each. Failures are non-fatal (KittenTTS remains).
for v in en_US-lessac-medium en_US-amy-medium en_US-ryan-high; do
  if [ -f "$PIPER_VOICES_DIR/$v.onnx" ]; then
    ok "piper voice present: $v"
  else
    say "fetching piper voice: $v"
    "$VENV/bin/python" -m piper.download_voices --data-dir "$PIPER_VOICES_DIR" "$v" \
      >/dev/null 2>&1 && ok "piper voice: $v" || warn "could not fetch piper voice: $v"
  fi
done
else
  say "Piper not installed (optional) — skipping Piper voices. Kokoro is the default."
fi

# ── Warm the models so the first run is instant + confirm they load offline ──
say "Verifying the pipeline (downloads STT/TTS models once, then fully offline)…"
"$VENV/bin/python" - <<'PY'
import os, sys
errs = []
# openWakeWord "Hey Jarvis" ships bundled — no download.
try:
    import openwakeword
    from openwakeword.model import Model
    mdir = os.path.join(os.path.dirname(openwakeword.__file__), "resources", "models")
    jarvis = os.path.join(mdir, "hey_jarvis_v0.1.onnx")
    assert os.path.exists(jarvis), "hey_jarvis model missing"
    Model(wakeword_model_paths=[jarvis])
    print("  ✓ wake word: Hey Jarvis (openWakeWord, offline)")
except Exception as e:
    errs.append(f"wake word: {e!r}")
# TTS — Kokoro (primary)
try:
    from kokoro import KPipeline
    KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M")
    print("  ✓ TTS: Kokoro (48 voices / 9 languages)")
except Exception as e:
    errs.append(f"kokoro: {e!r}")
# TTS — Piper (optional)
try:
    import glob
    from piper import PiperVoice
    vdir = os.path.join(os.path.expanduser("~"), ".config", "codexa", "piper-voices")
    onnx = sorted(glob.glob(os.path.join(vdir, "*.onnx")))
    if onnx:
        PiperVoice.load(onnx[0]); print(f"  ✓ TTS: Piper ({os.path.basename(onnx[0])})")
    else:
        print("  ! TTS: Piper installed but no voices downloaded (optional)")
except Exception:
    print("  ! TTS: Piper not installed (optional)")
# TTS — KittenTTS (tiny/fastest)
try:
    from kittentts import KittenTTS
    KittenTTS("KittenML/kitten-tts-nano-0.8")
    print("  ✓ TTS: KittenTTS (tiny, fastest)")
except Exception as e:
    print(f"  ! TTS KittenTTS unavailable: {e!r}")
# TTS — Hindi via Kokoro. Loading the Hindi frontend here proves espeak-ng can
# actually phonemize Devanagari on this machine, which is the thing that silently
# fails later and turns Hindi replies into silence.
try:
    from kokoro import KPipeline
    KPipeline(lang_code="h", repo_id="hexgrad/Kokoro-82M")
    print("  ✓ TTS: Kokoro Hindi frontend (hf_alpha/hf_beta/hm_omega/hm_psi)")
except Exception as e:
    print(f"  ! TTS: Kokoro Hindi frontend unavailable — Hindi will not speak: {e!r}")
# STT (loads/downloads base.en once)
try:
    from faster_whisper import WhisperModel
    WhisperModel("base.en", device="cpu", compute_type="int8")
    print("  ✓ STT: faster-whisper (base.en)")
except Exception as e:
    errs.append(f"stt: {e!r}")
if errs:
    print("\nSome components failed:", *errs, sep="\n  - ")
    sys.exit(1)
PY

ok "Offline voice pipeline ready."
say "Codexa will now use this venv automatically (STT, TTS, and 'Hey Jarvis' wake word)."

# ── Warm the embedding model (OPTIONAL, non-fatal) ───────────────────────────
# Downloads the local semantic-recall model once so the first enabled query is
# instant. Never fails setup — semantic recall is optional + degrades to lexical.
if "$VENV/bin/python" -c "import fastembed" >/dev/null 2>&1; then
  say "Warming the offline embedding model (downloads once, then offline)…"
  EMBED_MODEL="${CODEXA_EMBED_MODEL:-BAAI/bge-small-en-v1.5}" "$VENV/bin/python" - <<'PY' && ok "semantic recall model ready — enable it in Settings" || warn "embedding model warm skipped (semantic recall will download on first use)"
import os
from fastembed import TextEmbedding
m = TextEmbedding(model_name=os.environ.get("CODEXA_EMBED_MODEL", "BAAI/bge-small-en-v1.5"))
list(m.embed(["warm up"]))
PY
fi

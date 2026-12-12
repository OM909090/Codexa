"""
Chatterbox TTS inference server — Kaggle T4 edition.

Serves Resemble AI's Chatterbox models to Codexa's voice runtime over HTTP:

  • multilingual-v3   ResembleAI/chatterbox, T3 = t3_mtl23ls_v3.safetensors
                      23 languages (incl. Hindi), 0.5B, emotion via `exaggeration`.
  • hindi             ResembleAI/Chatterbox-Multilingual-hi (dedicated finetune)
                      Hindi-specialised, same architecture and controls.

Both are MIT licensed. Every generated clip carries Resemble's imperceptible
PerTh watermark — that is unconditional and cannot be disabled.

═══ Why this file exists (vs. the Qwen3-TTS server it replaces) ═══════════════
Measured on this exact hardware, Qwen3-TTS-1.7B ran at RTF 3.4–7.8 — 5–13×
slower than the local Kokoro engine it was meant to beat, which made hands-free
conversation impossible. Chatterbox is ~0.5B with a distilled decoder, so it is
the same capability class at a fraction of the compute.

═══ The three latency levers, all implemented here ═══════════════════════════
The brief was explicit: "generation takes 0.2 s but travel should not take 2 s."
On the Qwen deployment the *transport* alone cost 1.2–1.9 s per clip. Causes and
fixes:

 1. PAYLOAD SIZE — a 2 s clip as 24 kHz PCM16 WAV is ~96 KB; over a free tunnel
    that measured ~50 KB/s, i.e. ~1.9 s of pure transfer. The same clip as Opus
    at 32 kbps is ~8 KB. So Opus is the DEFAULT response format here, which is
    roughly a 12× reduction and turns ~1.9 s into ~150 ms. Chromium's
    `decodeAudioData` (what the renderer already uses) decodes Ogg/Opus natively,
    so this costs the client nothing.
 2. CONDITIONALS RECOMPUTE — `prepare_conditionals()` runs librosa load +
    resample + voice-encoder + s3gen ref embed. Paying that per request would
    dwarf synthesis. Conditionals are computed ONCE per voice and cached, then
    swapped in per request (see VoiceRegistry).
 3. CONNECTION SETUP — a fresh TLS handshake per sentence is dead time. Responses
    set keep-alive so a client reusing one connection pays it once.

Every response carries `X-Synth-Ms`, `X-Encode-Ms`, `X-Bytes` and `X-RTF` so the
generation/transport split is measurable rather than guessed at.

═══ Emotion control: what Chatterbox actually accepts ════════════════════════
Unlike Qwen3-TTS, Chatterbox has NO natural-language instruction channel. Its
real expressive surface for these two models is numeric:

    exaggeration   0.25–2.0  emotion intensity  (default 0.5)
    cfg_weight     0.0–1.0   pacing/adherence   (default 0.5; lower = slower)
    temperature, repetition_penalty, min_p, top_p

Paralinguistic tags (`[laugh]`, `[sigh]`, …) are TURBO/NANO-ONLY and are not
understood by the multilingual models. Left in the text they would be read out
loud, so they are stripped here and the removal is reported in `X-Stripped-Tags`.

Consequently the inline `(…)` directive is NUMERIC, not prose — the agent writes
the intensity it wants and the server passes it straight through. No prose→scalar
dictionary is hardcoded anywhere: with no instruct channel to send prose to,
inventing a translation table would be guesswork masquerading as a feature.
Non-numeric parentheticals are therefore left in the spoken text where they
belong.
"""

from __future__ import annotations

import base64
import hmac
import io
import logging
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

import numpy as np
import soundfile as sf
import torch
from fastapi import Depends, FastAPI, HTTPException, Response, status
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field, field_validator

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("chatterbox")

BASE_REPO = "ResembleAI/chatterbox"
HINDI_REPO = "ResembleAI/Chatterbox-Multilingual-hi"

# ── configuration (env-overridable) ──────────────────────────────────────────
AUTH_TOKEN = os.environ.get("CHATTERBOX_TOKEN", "").strip() or secrets.token_urlsafe(32)
#: Comma-separated model ids to load at startup. Others can be loaded later via
#: POST /models/{id}/load without restarting.
LOAD_AT_START = os.environ.get("CHATTERBOX_LOAD", "multilingual-v3,hindi")
WORK_DIR = Path(os.environ.get("CHATTERBOX_WORK", "/kaggle/temp/chatterbox"))
VOICE_DIR = Path(os.environ.get("CHATTERBOX_VOICES", str(WORK_DIR / "voices")))
#: Extra directories scanned for reference clips (e.g. a Kaggle input dataset).
VOICE_SCAN = [p for p in os.environ.get("CHATTERBOX_VOICE_SCAN", "").split(",") if p.strip()]

MAX_SEGMENT_CHARS = int(os.environ.get("CHATTERBOX_MAX_SEGMENT_CHARS", "1000"))
MAX_TOTAL_CHARS = int(os.environ.get("CHATTERBOX_MAX_TOTAL_CHARS", "6000"))
MAX_SEGMENTS = int(os.environ.get("CHATTERBOX_MAX_SEGMENTS", "24"))
MAX_CONCURRENCY = int(os.environ.get("CHATTERBOX_MAX_CONCURRENCY", "4"))
RATE_LIMIT_PER_MIN = int(os.environ.get("CHATTERBOX_RATE_PER_MIN", "480"))
MAX_VOICE_B64_CHARS = 28_000_000
MAX_TRANSCRIBE_B64_CHARS = 42_000_000
BIND_HOST = os.environ.get("CHATTERBOX_HOST", "127.0.0.1").strip() or "127.0.0.1"
SSL_CERTFILE = os.environ.get("CHATTERBOX_SSL_CERTFILE", "").strip() or None
SSL_KEYFILE = os.environ.get("CHATTERBOX_SSL_KEYFILE", "").strip() or None
DO_WARMUP = os.environ.get("CHATTERBOX_WARMUP", "1") != "0"
#: Default Opus bitrate. 32 kbps is transparent for speech and ~12x smaller than
#: PCM16 WAV; raise for studio-quality renders where bytes don't matter.
OPUS_BITRATE = os.environ.get("CHATTERBOX_OPUS_BITRATE", "32k")
#: EXPERIMENTAL. Chatterbox loads fp32; half() may ~2x T4 throughput but can
#: produce NaNs in s3gen. Off by default — measure before trusting it.
USE_HALF = os.environ.get("CHATTERBOX_HALF", "0") == "1"

# ── speech-to-text (STT) configuration ────────────────────────────────────────
#: Load a GPU Whisper model too, so the desktop app can offload transcription to
#: this box (GPU-class latency + quality) instead of its local CPU worker. The
#: app uses it only when the cloud voice engine is selected; local STT is kept.
LOAD_STT = os.environ.get("CHATTERBOX_STT", "1") != "0"
#: faster-whisper model id. `large-v3` = best multilingual quality incl. Hindi;
#: `distil-large-v3` is ~2x faster but English-leaning; `medium`/`small` for
#: lower VRAM. Overridable per Kaggle session without editing this file.
STT_MODEL = os.environ.get("CHATTERBOX_STT_MODEL", "large-v3").strip() or "large-v3"
#: CTranslate2 compute type. float16 is the T4 sweet spot; int8_float16 saves
#: VRAM at a small quality cost. Forced to int8 automatically when on CPU.
STT_COMPUTE = os.environ.get("CHATTERBOX_STT_COMPUTE", "float16").strip() or "float16"
#: CUDA device for the STT model (e.g. 'cuda:0'). Empty = cuda:0 when a GPU is
#: present, else cpu. Sharing a card with a TTS model is fine: the user speaking
#: and the assistant speaking never overlap within a turn.
STT_DEVICE = os.environ.get("CHATTERBOX_STT_DEVICE", "").strip()
#: Beam size. 1 (greedy) matches the local worker and is fastest; raise for a
#: small accuracy gain at higher latency.
STT_BEAM = int(os.environ.get("CHATTERBOX_STT_BEAM", "1"))

LANGUAGES: dict[str, str] = {
    "ar": "Arabic", "da": "Danish", "de": "German", "el": "Greek", "en": "English",
    "es": "Spanish", "fi": "Finnish", "fr": "French", "he": "Hebrew", "hi": "Hindi",
    "it": "Italian", "ja": "Japanese", "ko": "Korean", "ms": "Malay", "nl": "Dutch",
    "no": "Norwegian", "pl": "Polish", "pt": "Portuguese", "ru": "Russian",
    "sv": "Swedish", "sw": "Swahili", "tr": "Turkish", "zh": "Chinese",
}

# Turbo/Nano-only paralinguistic tags. Recognised here purely so they can be
# REMOVED before synthesis — the multilingual models would pronounce them.
PARALINGUISTIC_TAGS = [
    "laugh", "chuckle", "sigh", "gasp", "cough", "groan", "sniff", "shush", "clear throat",
]
PARALINGUISTIC_RE = re.compile(
    r"\[\s*(" + "|".join(re.escape(t) for t in PARALINGUISTIC_TAGS) + r")\s*\]",
    re.IGNORECASE,
)


# ─────────────────────────────────────────────────────────────────────────────
# Model specifications
# ─────────────────────────────────────────────────────────────────────────────
@dataclass(frozen=True)
class ModelSpec:
    id: str
    label: str
    repo: str
    #: T3 checkpoint filename inside the staged directory.
    t3_file: str
    languages: tuple[str, ...]
    #: True when the checkpoint must be assembled from BASE_REPO + `repo`
    #: because the language pack ships only its finetuned parts.
    needs_merge: bool
    notes: str


MODEL_SPECS: dict[str, ModelSpec] = {
    "multilingual-v3": ModelSpec(
        id="multilingual-v3",
        label="Chatterbox Multilingual V3 — 23 languages, 0.5B",
        repo=BASE_REPO,
        t3_file="t3_mtl23ls_v3.safetensors",
        languages=tuple(LANGUAGES),
        needs_merge=False,
        notes="General-purpose. Emotion via `exaggeration`; no paralinguistic tags.",
    ),
    "multilingual-v2": ModelSpec(
        id="multilingual-v2",
        label="Chatterbox Multilingual V2 — 23 languages, 0.5B (legacy)",
        repo=BASE_REPO,
        t3_file="t3_mtl23ls_v2.safetensors",
        languages=tuple(LANGUAGES),
        needs_merge=False,
        notes="Previous multilingual checkpoint; kept for A/B comparison.",
    ),
    "hindi": ModelSpec(
        id="hindi",
        label="Chatterbox Multilingual — Hindi language pack, 0.5B",
        repo=HINDI_REPO,
        t3_file="t3_hi.safetensors",
        languages=("hi",),
        needs_merge=True,
        notes=(
            "Dedicated Hindi finetune. The repo ships only t3_hi.safetensors, "
            "s3gen_v3.pt and the tokenizer, so ve.pt and conds.pt are taken from "
            "the base repo and staged into a merged checkpoint directory."
        ),
    ),
}


# ─────────────────────────────────────────────────────────────────────────────
# Checkpoint staging
# ─────────────────────────────────────────────────────────────────────────────
def stage_checkpoint(spec: ModelSpec) -> Path:
    """
    Produce a directory `ChatterboxMultilingualTTS.from_local` can read.

    `from_local` expects a fixed file layout — `ve.pt`, `s3gen.pt`, the T3
    safetensors, `grapheme_mtl_merged_expanded_v1.json`, and optionally
    `conds.pt` for the built-in voice. The base repo satisfies that directly.

    A Single Language Pack does NOT: `ResembleAI/Chatterbox-Multilingual-hi`
    contains only `t3_hi.safetensors`, `s3gen_v3.pt`/`.safetensors` and the
    tokenizer. There is no `ve.pt` (so the voice encoder is missing) and no
    `conds.pt` (so there would be no built-in voice and every request would be
    forced to supply reference audio). Both are architecture-identical to the
    base model, so this stages a merged directory: pack files win where present,
    base files fill the gaps. Symlinks are used so nothing is copied twice —
    these are multi-GB tensors and /kaggle/temp is finite.
    """
    from huggingface_hub import snapshot_download

    base_dir = Path(
        snapshot_download(
            repo_id=BASE_REPO,
            allow_patterns=[
                "ve.pt", "s3gen.pt", "conds.pt",
                "grapheme_mtl_merged_expanded_v1.json", "Cangjie5_TC.json",
                spec.t3_file if not spec.needs_merge else "t3_mtl23ls_v3.safetensors",
            ],
            token=os.getenv("HF_TOKEN") or None,
        )
    )
    if not spec.needs_merge:
        log.info("%s: using base checkpoint at %s", spec.id, base_dir)
        return base_dir

    pack_dir = Path(
        snapshot_download(
            repo_id=spec.repo,
            allow_patterns=["*.safetensors", "*.pt", "*.json"],
            token=os.getenv("HF_TOKEN") or None,
        )
    )

    merged = WORK_DIR / f"merged-{spec.id}"
    merged.mkdir(parents=True, exist_ok=True)

    def link(target: Path, name: str) -> None:
        dest = merged / name
        if dest.is_symlink() or dest.exists():
            dest.unlink()
        dest.symlink_to(target)

    # Voice encoder and the built-in voice only exist upstream.
    link(base_dir / "ve.pt", "ve.pt")
    if (base_dir / "conds.pt").exists():
        link(base_dir / "conds.pt", "conds.pt")
    if (base_dir / "Cangjie5_TC.json").exists():
        link(base_dir / "Cangjie5_TC.json", "Cangjie5_TC.json")

    # The pack's own T3 is the whole point of loading it.
    t3_src = pack_dir / spec.t3_file
    if not t3_src.exists():
        raise FileNotFoundError(f"{spec.repo} is missing {spec.t3_file}")
    link(t3_src, spec.t3_file)

    # Tokenizer: prefer the pack's copy, fall back to base.
    tok = "grapheme_mtl_merged_expanded_v1.json"
    link((pack_dir / tok) if (pack_dir / tok).exists() else (base_dir / tok), tok)

    # s3gen: master's S3Gen class loads the base `s3gen.pt` format. The pack's
    # `s3gen_v3.pt` is a newer decoder whose state_dict is INCOMPATIBLE with the
    # released S3Gen (it errors with missing tokenizer._mel_filters / .window),
    # so the base decoder is used. s3gen is a language-agnostic token->waveform
    # decoder, so the Hindi T3 finetune runs on it correctly.
    link(base_dir / "s3gen.pt", "s3gen.pt")
    chosen = f"{BASE_REPO}:s3gen.pt"

    log.info("%s: staged merged checkpoint at %s (s3gen from %s)", spec.id, merged, chosen)
    return merged


# ─────────────────────────────────────────────────────────────────────────────
# Device planning
# ─────────────────────────────────────────────────────────────────────────────
@dataclass
class DevicePlan:
    device: str
    note: str


def plan_device(index: int) -> DevicePlan:
    """
    Place model `index` on a GPU.

    Kaggle's "GPU T4 x2" gives two 15 GiB cards. Putting the multilingual and
    Hindi models on separate devices means they never contend for memory and
    requests to DIFFERENT models genuinely overlap — the per-model lock below
    only serialises requests hitting the SAME model.
    """
    if not torch.cuda.is_available():
        return DevicePlan("cpu", "no CUDA — CPU inference, expect slow synthesis")
    count = torch.cuda.device_count()
    ordinal = index % count
    name = torch.cuda.get_device_name(ordinal)
    major, minor = torch.cuda.get_device_capability(ordinal)
    return DevicePlan(f"cuda:{ordinal}", f"{name} sm{major}{minor}")


def vram_summary() -> dict[str, str]:
    if not torch.cuda.is_available():
        return {}
    out: dict[str, str] = {}
    for i in range(torch.cuda.device_count()):
        alloc = torch.cuda.memory_allocated(i) / 2**30
        peak = torch.cuda.max_memory_reserved(i) / 2**30
        total = torch.cuda.get_device_properties(i).total_memory / 2**30
        out[f"cuda:{i}"] = f"{alloc:.2f} GiB used / {peak:.2f} GiB peak / {total:.0f} GiB total"
    return out


# ─────────────────────────────────────────────────────────────────────────────
# Directive parsing — numeric, because that is what the model accepts
# ─────────────────────────────────────────────────────────────────────────────
#: A parenthetical that is a pure intensity number, e.g. "(0.8)".
NUM_RE = re.compile(r"^\s*([0-9]*\.?[0-9]+)\s*$")
#: A parenthetical of key=value pairs, e.g. "(exaggeration=0.8, cfg=0.3)".
KV_RE = re.compile(r"([a-z_]+)\s*[=:]\s*([0-9]*\.?[0-9]+)", re.IGNORECASE)
#: Any bracketed run short enough to be a directive rather than prose.
BRACKET_RE = re.compile(r"\(\s*([^()]{1,80}?)\s*\)")

_KEY_ALIASES = {
    "exaggeration": "exaggeration", "exag": "exaggeration", "e": "exaggeration",
    "cfg": "cfg_weight", "cfg_weight": "cfg_weight", "c": "cfg_weight",
    "temperature": "temperature", "temp": "temperature", "t": "temperature",
}

#: Compact names for the `X-Directives` response header. Explicit rather than
#: derived, so every parameter abbreviates consistently — splitting on "_" gave
#: "cfg" but left "exaggeration" at full length.
_KEY_SHORT = {"exaggeration": "exag", "cfg_weight": "cfg", "temperature": "temp"}


@dataclass
class Segment:
    """One span of text plus the numeric overrides that govern it."""

    text: str
    overrides: dict[str, float] = field(default_factory=dict)
    #: Short echo for logs / the X-Directives header.
    label: str | None = None


def parse_directive(body: str) -> dict[str, float] | None:
    """
    Interpret a parenthetical as parameter overrides, or None if it is prose.

    Only two forms are directives: a bare number (intensity shorthand) and
    explicit `key=value` pairs. Anything else — "(see the logs)", "(2024)" — is
    prose and is deliberately left in the spoken text. There is no prose→scalar
    vocabulary: Chatterbox exposes no instruction channel, so any mapping from
    words to numbers would be invented rather than derived, and silently
    deleting the agent's prose would be worse than speaking it.
    """
    num = NUM_RE.match(body)
    if num:
        return {"exaggeration": float(num.group(1))}
    pairs = KV_RE.findall(body)
    if not pairs:
        return None
    out: dict[str, float] = {}
    for raw_key, raw_val in pairs:
        key = _KEY_ALIASES.get(raw_key.lower())
        if key:
            out[key] = float(raw_val)
    return out or None


def split_segments(
    text: str,
    defaults: dict[str, float],
    directives: bool = True,
) -> list[Segment]:
    """
    Split text on inline numeric directives; each span carries its own overrides.

    A directive governs the text that FOLLOWS it. Spans before the first
    directive (and all spans when `directives` is False) use `defaults`.
    """
    body = text.strip()
    if not body:
        return []
    if not directives:
        return [Segment(body, dict(defaults), None)]

    segments: list[Segment] = []
    cursor = 0
    current = dict(defaults)
    label: str | None = None

    for match in BRACKET_RE.finditer(body):
        parsed = parse_directive(match.group(1))
        if parsed is None:
            continue  # prose — leave it in the sentence
        chunk = body[cursor : match.start()].strip()
        if chunk:
            segments.append(Segment(chunk, dict(current), label))
        current = {**current, **parsed}
        label = ",".join(f"{_KEY_SHORT.get(k, k)}={v:g}" for k, v in parsed.items())
        cursor = match.end()

    tail = body[cursor:].strip()
    if tail:
        segments.append(Segment(tail, dict(current), label))
    return segments


def strip_paralinguistic(text: str) -> tuple[str, list[str]]:
    """
    Remove Turbo-only `[laugh]`-style tags and report which were dropped.

    The multilingual checkpoints have no paralinguistic training signal, so a
    surviving `[laugh]` is pronounced as the word "laugh" — a worse outcome than
    dropping it. Removal is surfaced via `X-Stripped-Tags` so the caller can see
    the request asked for something this model cannot do.
    """
    found = [m.group(1).lower() for m in PARALINGUISTIC_RE.finditer(text)]
    if not found:
        return text, []
    cleaned = re.sub(r"\s{2,}", " ", PARALINGUISTIC_RE.sub(" ", text)).strip()
    return cleaned, sorted(set(found))


# ─────────────────────────────────────────────────────────────────────────────
# Audio encoding
# ─────────────────────────────────────────────────────────────────────────────
_encoder_probe: dict[str, bool] | None = None


def encoder_capabilities() -> dict[str, bool]:
    """Probe once for Opus support: libsndfile first, then ffmpeg."""
    global _encoder_probe
    if _encoder_probe is not None:
        return _encoder_probe
    caps = {"soundfile_opus": False, "ffmpeg": False}
    try:
        buf = io.BytesIO()
        sf.write(buf, np.zeros(2400, dtype=np.float32), 24_000, format="OGG", subtype="OPUS")
        caps["soundfile_opus"] = buf.tell() > 0
    except Exception as err:  # noqa: BLE001
        log.info("libsndfile cannot encode Opus (%s); will try ffmpeg", err)
    caps["ffmpeg"] = shutil.which("ffmpeg") is not None
    _encoder_probe = caps
    log.info("encoder capabilities: %s", caps)
    return caps


def encode_wav(audio: np.ndarray, sample_rate: int) -> bytes:
    buf = io.BytesIO()
    sf.write(buf, audio, sample_rate, format="WAV", subtype="PCM_16")
    return buf.getvalue()


def encode_opus(audio: np.ndarray, sample_rate: int) -> bytes | None:
    """Ogg/Opus bytes, or None when no encoder is available."""
    caps = encoder_capabilities()
    if caps["soundfile_opus"]:
        try:
            buf = io.BytesIO()
            sf.write(buf, audio, sample_rate, format="OGG", subtype="OPUS")
            return buf.getvalue()
        except Exception as err:  # noqa: BLE001
            log.warning("libsndfile Opus encode failed, falling back: %s", err)
    if caps["ffmpeg"]:
        try:
            wav = encode_wav(audio, sample_rate)
            proc = subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0",
                 "-c:a", "libopus", "-b:a", OPUS_BITRATE, "-f", "ogg", "pipe:1"],
                input=wav, capture_output=True, timeout=30, check=True,
            )
            return proc.stdout
        except Exception as err:  # noqa: BLE001
            log.warning("ffmpeg Opus encode failed, falling back to WAV: %s", err)
    return None


def encode_audio(audio: np.ndarray, sample_rate: int, fmt: str) -> tuple[bytes, str, str]:
    """Return (bytes, mime, actual_format). Falls back to WAV if Opus is absent."""
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak > 1.0:
        audio = audio / peak
    if fmt == "opus":
        data = encode_opus(audio, sample_rate)
        if data is not None:
            return data, "audio/ogg", "opus"
        return encode_wav(audio, sample_rate), "audio/wav", "wav"
    return encode_wav(audio, sample_rate), "audio/wav", "wav"


# ─────────────────────────────────────────────────────────────────────────────
# Voices — reference clips with CACHED conditionals
# ─────────────────────────────────────────────────────────────────────────────
@dataclass
class Voice:
    id: str
    path: Path | None  # None = the checkpoint's built-in voice
    label: str
    source: str


class VoiceRegistry:
    """
    Named reference clips, plus the expensive per-voice conditionals they imply.

    `prepare_conditionals()` is the costly part of cloning: librosa decode,
    resample to 16 kHz, voice-encoder embedding and an s3gen reference embed.
    Running it per request would swamp the actual synthesis, so it runs once per
    (model, voice) pair and the resulting `Conditionals` object is kept. At
    request time the cached object is simply assigned onto the model, and
    `audio_prompt_path` is left unset so nothing is recomputed.
    """

    def __init__(self) -> None:
        self.voices: dict[str, Voice] = {}
        self._conds: dict[tuple[str, str], object] = {}
        self._lock = threading.Lock()
        VOICE_DIR.mkdir(parents=True, exist_ok=True)
        self.voices["default"] = Voice("default", None, "Built-in Chatterbox voice", "builtin")
        self.rescan()

    def rescan(self) -> None:
        """Pick up clips in the voice dir and any configured scan dirs."""
        roots = [VOICE_DIR, *[Path(p.strip()) for p in VOICE_SCAN]]
        for root in roots:
            if not root.is_dir():
                continue
            for wav in sorted(root.rglob("*.wav")) + sorted(root.rglob("*.mp3")):
                vid = wav.stem.strip().replace(" ", "_")
                if vid and vid not in self.voices:
                    src = "uploaded" if root == VOICE_DIR else f"scan:{root}"
                    self.voices[vid] = Voice(vid, wav, f"Reference clip {wav.name}", src)

    def add(self, voice_id: str, audio: bytes, suffix: str = ".wav") -> Voice:
        if suffix not in (".wav", ".mp3"):
            raise ValueError("suffix must be .wav or .mp3")
        vid = re.sub(r"[^A-Za-z0-9_-]", "", voice_id)[:48]
        if not vid or not re.fullmatch(r"[A-Za-z0-9_-]{1,48}", vid):
            raise ValueError("voice id must contain only letters, digits, underscores, or hyphens")
        voice_root = VOICE_DIR.resolve()
        path = (voice_root / f"{vid}{suffix}").resolve()
        if not path.is_relative_to(voice_root):
            raise ValueError("voice path escapes voice directory")
        path.write_bytes(audio)
        voice = Voice(vid, path, f"Reference clip {path.name}", "uploaded")
        with self._lock:
            self.voices[vid] = voice
            for key in [k for k in self._conds if k[1] == vid]:
                self._conds.pop(key, None)
        return voice

    def remove(self, voice_id: str) -> bool:
        voice = self.voices.get(voice_id)
        if voice is None or voice.path is None:
            return False
        voice.path.unlink(missing_ok=True)
        self.voices.pop(voice_id, None)
        with self._lock:
            for key in [k for k in self._conds if k[1] == voice_id]:
                self._conds.pop(key, None)
        return True

    def conditionals(self, engine: "Engine", voice_id: str):
        """Cached conditionals for (model, voice); computed on first use."""
        voice = self.voices.get(voice_id)
        if voice is None:
            raise KeyError(voice_id)
        if voice.path is None:
            return engine.builtin_conds
        key = (engine.spec.id, voice_id)
        with self._lock:
            hit = self._conds.get(key)
        if hit is not None:
            return hit
        started = time.perf_counter()
        with engine.lock:
            engine.model.prepare_conditionals(str(voice.path))  # type: ignore[union-attr]
            built = engine.model.conds  # type: ignore[union-attr]
        with self._lock:
            self._conds[key] = built
        log.info("prepared conditionals for %s/%s in %dms",
                 engine.spec.id, voice_id, int((time.perf_counter() - started) * 1000))
        return built

    def describe(self) -> list[dict[str, str]]:
        return [
            {"id": v.id, "label": v.label, "source": v.source,
             "path": str(v.path) if v.path else ""}
            for v in self.voices.values()
        ]


VOICES = VoiceRegistry()


# ─────────────────────────────────────────────────────────────────────────────
# Engine
# ─────────────────────────────────────────────────────────────────────────────
@dataclass
class Engine:
    spec: ModelSpec
    plan: DevicePlan
    model: object | None = None
    builtin_conds: object | None = None
    error: str | None = None
    load_ms: int = 0
    warm_ms: int = 0
    sample_rate: int = 0
    #: Chatterbox models are not safe to call concurrently; same-model requests
    #: queue here. Note for the client: VoiceRuntime's LOOKAHEAD=2 therefore
    #: serialises against one model rather than overlapping.
    lock: threading.Lock = field(default_factory=threading.Lock)

    @property
    def ready(self) -> bool:
        return self.model is not None

    def load(self) -> None:
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        started = time.perf_counter()
        log.info("loading %s onto %s (%s)", self.spec.id, self.plan.device, self.plan.note)
        ckpt = stage_checkpoint(self.spec)
        self.model = ChatterboxMultilingualTTS.from_local(
            ckpt, self.plan.device, t3_model=self.spec.t3_file
        )
        if USE_HALF and self.plan.device.startswith("cuda"):
            # Experimental: halves weights for T4 throughput. s3gen is the usual
            # source of fp16 NaNs, so this is opt-in and logged loudly.
            log.warning("%s: converting to float16 (CHATTERBOX_HALF=1) — verify output quality", self.spec.id)
            for module in ("t3", "s3gen"):
                mod = getattr(self.model, module, None)
                if mod is not None:
                    mod.half()
        self.sample_rate = int(getattr(self.model, "sr", 24_000))
        self.builtin_conds = getattr(self.model, "conds", None)
        self.load_ms = int((time.perf_counter() - started) * 1000)
        if self.builtin_conds is None:
            log.warning("%s has no built-in voice (conds.pt absent) — a reference "
                        "clip is required for every request", self.spec.id)
        log.info("%s loaded in %.1fs (%d Hz)", self.spec.id, self.load_ms / 1000, self.sample_rate)

    def unload(self) -> None:
        self.model = None
        self.builtin_conds = None
        self.sample_rate = 0
        self.load_ms = 0
        self.warm_ms = 0
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        log.info("%s unloaded", self.spec.id)

    def warmup(self) -> None:
        """
        One real synthesis so the first client request doesn't pay lazy init.

        Mirrors the desktop app's own warm-up rationale: readiness of the process
        is not readiness of the graph, and the cost otherwise lands as silence
        after the user has already stopped speaking.
        """
        if not self.ready:
            return
        lang = "hi" if "hi" in self.spec.languages and len(self.spec.languages) == 1 else "en"
        text = "तैयार।" if lang == "hi" else "Ready."
        started = time.perf_counter()
        try:
            audio = self.generate(Segment(text), language=lang, voice_id="default")
            self.warm_ms = int((time.perf_counter() - started) * 1000)
            log.info("%s warm in %.1fs (%.2fs audio)",
                     self.spec.id, self.warm_ms / 1000, len(audio) / max(self.sample_rate, 1))
        except Exception as err:  # noqa: BLE001 — warmup is best effort
            log.warning("%s warmup failed (first request pays init): %s", self.spec.id, err)

    def generate(self, segment: Segment, *, language: str, voice_id: str) -> np.ndarray:
        if self.model is None:
            raise RuntimeError(f"{self.spec.id} is not loaded")

        conds = VOICES.conditionals(self, voice_id)
        if conds is None:
            raise RuntimeError(
                f"{self.spec.id} has no built-in voice; upload a reference clip via POST /voices"
            )

        params = {
            "exaggeration": segment.overrides.get("exaggeration", 0.5),
            "cfg_weight": segment.overrides.get("cfg_weight", 0.5),
            "temperature": segment.overrides.get("temperature", 0.8),
            "repetition_penalty": segment.overrides.get("repetition_penalty", 1.2),
            "min_p": segment.overrides.get("min_p", 0.05),
            "top_p": segment.overrides.get("top_p", 1.0),
        }

        with self.lock:
            # Swap in the CACHED conditionals rather than passing
            # audio_prompt_path, which would re-run the whole reference pipeline.
            self.model.conds = conds  # type: ignore[union-attr]
            wav = self.model.generate(  # type: ignore[union-attr]
                segment.text,
                language_id=language,
                audio_prompt_path=None,
                **params,
            )
        return np.asarray(wav.squeeze(0).detach().cpu().numpy(), dtype=np.float32).reshape(-1)


_state_lock = threading.RLock()
_device_locks_guard = threading.Lock()
_device_locks: dict[str, threading.Lock] = {}


def _get_device_lock(device: str) -> threading.Lock:
    with _device_locks_guard:
        lock = _device_locks.get(device)
        if lock is None:
            lock = threading.Lock()
            _device_locks[device] = lock
        return lock


ENGINES: dict[str, Engine] = {}
STATE: dict[str, object] = {"ready": False, "loading": True, "detail": "starting"}
DEFAULTS: dict[str, object] = {
    "model": "multilingual-v3",
    "voice": "default",
    "language": "en",
    "exaggeration": 0.5,
    "cfg_weight": 0.5,
    "temperature": 0.8,
    "format": "opus",
    "gap_ms": 120,
}


def build_engines() -> None:
    wanted = [m.strip() for m in LOAD_AT_START.split(",") if m.strip()]
    unknown = [m for m in wanted if m not in MODEL_SPECS]
    if unknown:
        log.error("unknown model ids in CHATTERBOX_LOAD: %s", unknown)
    wanted = [m for m in wanted if m in MODEL_SPECS]

    for index, model_id in enumerate(wanted):
        spec = MODEL_SPECS[model_id]
        engine = Engine(spec=spec, plan=plan_device(index))
        with _state_lock:
            ENGINES[model_id] = engine
            STATE["detail"] = f"loading {model_id}"
        try:
            engine.load()
        except Exception as err:  # noqa: BLE001 — surface, never crash the server
            engine.error = f"{type(err).__name__}: {err}"
            log.exception("could not load %s", model_id)

    if DO_WARMUP:
        with _state_lock:
            engines_snapshot = list(ENGINES.values())
        for engine in engines_snapshot:
            if engine.ready:
                with _state_lock:
                    STATE["detail"] = f"warming {engine.spec.id}"
                engine.warmup()

    with _state_lock:
        live = [k for k, e in ENGINES.items() if e.ready]
        if live and DEFAULTS["model"] not in live:
            DEFAULTS["model"] = live[0]
        STATE.update(
            loading=False,
            ready=bool(live),
            detail=("ready: " + ", ".join(live)) if live else "no model loaded successfully",
        )
        detail_snapshot = STATE["detail"]
    log.info("startup complete — %s", detail_snapshot)
    if live:
        log.info("VRAM: %s", vram_summary())

    # Load the GPU STT model on the same background thread, after TTS. It has its
    # own state, so it loads even if a TTS model failed above, and /synth vs
    # /transcribe stay independent.
    build_stt()
    if live:
        log.info("VRAM after STT: %s", vram_summary())


def load_model(model_id: str) -> Engine:
    """Load a model on demand (POST /models/{id}/load) without a restart."""
    spec = MODEL_SPECS[model_id]
    with _state_lock:
        engine = ENGINES.get(model_id)
        if engine is None:
            engine = Engine(spec=spec, plan=plan_device(len(ENGINES)))
            ENGINES[model_id] = engine
        if engine.ready:
            return engine
        engine.error = None
    with engine.lock:
        if engine.ready:
            return engine
        try:
            engine.load()
            if DO_WARMUP:
                engine.warmup()
        except Exception as err:  # noqa: BLE001
            engine.error = f"{type(err).__name__}: {err}"
            log.exception("on-demand load of %s failed", model_id)
            raise
    with _state_lock:
        STATE.update(ready=True, detail="ready: " + ", ".join(k for k, e in ENGINES.items() if e.ready))
    return engine


# ─────────────────────────────────────────────────────────────────────────────
# Speech-to-text — a GPU Whisper model, so the desktop app can offload
# transcription to the same box as TTS instead of its local CPU worker
# ─────────────────────────────────────────────────────────────────────────────
@dataclass
class SttEngine:
    """
    A faster-whisper (CTranslate2) Whisper model held resident on the GPU.

    This is the ear to the TTS mouth. The desktop app already runs faster-whisper
    LOCALLY on CPU (src/main/voice/stt/SpeechToText.ts); selecting the cloud voice
    engine points that same transcription here instead, so a low-power laptop gets
    GPU-class STT latency and quality without changing anything else. The decode
    settings below MIRROR the local worker's exactly, so a transcript does not
    change meaning depending on which ear produced it.
    """

    model_id: str
    device: str
    compute_type: str
    model: object | None = None
    error: str | None = None
    load_ms: int = 0
    warm_ms: int = 0
    #: faster-whisper models are not safe to call concurrently; serialise here.
    lock: threading.Lock = field(default_factory=threading.Lock)

    @property
    def ready(self) -> bool:
        return self.model is not None

    def load(self) -> None:
        # Imported lazily (like the TTS models) so the server still starts when
        # faster-whisper is absent — STT then simply reports unavailable.
        from faster_whisper import WhisperModel

        started = time.perf_counter()
        log.info("loading STT %s onto %s (%s)", self.model_id, self.device, self.compute_type)
        if self.device.startswith("cuda") and ":" in self.device:
            _, index = self.device.split(":", 1)
            self.model = WhisperModel(
                self.model_id, device="cuda", device_index=int(index), compute_type=self.compute_type
            )
        else:
            self.model = WhisperModel(self.model_id, device=self.device or "cpu", compute_type=self.compute_type)
        self.load_ms = int((time.perf_counter() - started) * 1000)
        log.info("STT %s loaded in %.1fs", self.model_id, self.load_ms / 1000)

    def warmup(self) -> None:
        """One tiny decode so the first real clip doesn't pay lazy graph init."""
        if not self.ready:
            return
        started = time.perf_counter()
        try:
            silence = np.zeros(16_000, dtype=np.float32)  # 1 s @ 16 kHz
            with self.lock:
                segments, _ = self.model.transcribe(silence, beam_size=1, vad_filter=False)  # type: ignore[union-attr]
                for _ in segments:  # generator — consume to force the work
                    pass
            self.warm_ms = int((time.perf_counter() - started) * 1000)
            log.info("STT warm in %.1fs", self.warm_ms / 1000)
        except Exception as err:  # noqa: BLE001 — warmup is best effort
            log.warning("STT warmup failed (first request pays init): %s", err)

    def transcribe(self, audio: object, *, language: str | None, want_segments: bool) -> dict[str, object]:
        if self.model is None:
            raise RuntimeError("STT model is not loaded")
        # Same decode contract as the desktop CPU worker: greedy, no context
        # carry-over (can't loop a hallucinated phrase), Silero VAD strips
        # non-speech before decoding, and the model's own no-speech/log-prob
        # signal drops low-confidence non-speech. language is NOT pinned unless
        # the caller asks — auto-detect per clip is the only thing that works for
        # a speaker who switches language mid-conversation.
        kw: dict[str, object] = dict(
            beam_size=STT_BEAM,
            condition_on_previous_text=False,
            no_speech_threshold=0.6,
            log_prob_threshold=-1.0,
            vad_filter=True,
            vad_parameters=dict(min_silence_duration_ms=500),
        )
        if language:
            kw["language"] = language
        with self.lock:
            try:
                segments, info = self.model.transcribe(audio, **kw)  # type: ignore[union-attr]
            except Exception:
                # vad_filter needs onnxruntime; retry once without it rather than
                # failing the request (mirrors the local worker's fallback).
                kw.pop("vad_filter", None)
                kw.pop("vad_parameters", None)
                segments, info = self.model.transcribe(audio, **kw)  # type: ignore[union-attr]
            collected: list[dict[str, object]] = []
            for s in segments:
                if getattr(s, "no_speech_prob", 0.0) >= 0.6 and getattr(s, "avg_logprob", 0.0) < -1.0:
                    continue
                text = (s.text or "").strip()
                if not text:
                    continue
                collected.append({
                    "start": float(getattr(s, "start", 0.0) or 0.0),
                    "end": float(getattr(s, "end", 0.0) or 0.0),
                    "text": text,
                })
        joined = " ".join(str(c["text"]) for c in collected).strip()
        out: dict[str, object] = {
            "text": joined,
            "language": getattr(info, "language", language or "") or "",
            "language_probability": float(getattr(info, "language_probability", 0.0) or 0.0),
            "duration": float(getattr(info, "duration", 0.0) or 0.0),
        }
        if want_segments:
            out["segments"] = collected
        return out


STT: SttEngine | None = None
STT_STATE: dict[str, object] = {"enabled": LOAD_STT, "ready": False, "loading": LOAD_STT, "detail": "idle"}


def build_stt() -> None:
    """Load the STT model once (called from build_engines, on the load thread)."""
    global STT
    if not LOAD_STT:
        STT_STATE.update(enabled=False, loading=False, detail="disabled (CHATTERBOX_STT=0)")
        log.info("STT disabled")
        return
    device = STT_DEVICE or ("cuda:0" if torch.cuda.is_available() else "cpu")
    compute = STT_COMPUTE if torch.cuda.is_available() else "int8"
    STT = SttEngine(model_id=STT_MODEL, device=device, compute_type=compute)
    STT_STATE.update(loading=True, detail=f"loading {STT_MODEL}")
    try:
        STT.load()
        if DO_WARMUP:
            STT.warmup()
        STT_STATE.update(ready=True, loading=False, detail=f"ready: {STT_MODEL} on {device}")
        log.info("STT ready — %s on %s", STT_MODEL, device)
    except Exception as err:  # noqa: BLE001 — surface, never crash the server
        STT.error = f"{type(err).__name__}: {err}"
        STT_STATE.update(ready=False, loading=False, detail=f"failed: {STT.error}")
        log.exception("could not load STT model %s", STT_MODEL)


# ─────────────────────────────────────────────────────────────────────────────
# Auth + throttling
# ─────────────────────────────────────────────────────────────────────────────
bearer = HTTPBearer(auto_error=False)


def require_token(creds: HTTPAuthorizationCredentials | None = Depends(bearer)) -> None:
    """
    Constant-time bearer check.

    The tunnel is a public URL, so this is the only barrier between a leaked
    hostname and a stranger consuming the notebook's GPU quota.
    """
    supplied = creds.credentials if creds else ""
    if not hmac.compare_digest(supplied, AUTH_TOKEN):
        raise HTTPException(
            status.HTTP_401_UNAUTHORIZED,
            "missing or invalid bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )


_recent: deque[float] = deque()
_rate_lock = threading.Lock()
_slots = threading.BoundedSemaphore(MAX_CONCURRENCY)


def check_rate() -> None:
    now = time.monotonic()
    with _rate_lock:
        while _recent and now - _recent[0] > 60.0:
            _recent.popleft()
        if len(_recent) >= RATE_LIMIT_PER_MIN:
            raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS,
                                f"rate limit: {RATE_LIMIT_PER_MIN} requests/min")
        _recent.append(now)


# ─────────────────────────────────────────────────────────────────────────────
# API
# ─────────────────────────────────────────────────────────────────────────────
class SynthRequest(BaseModel):
    text: str = Field(min_length=1)
    #: Model id; omit to use the server-side default (settable via POST /config).
    model: str | None = None
    language: str | None = None
    voice: str | None = None
    exaggeration: float | None = Field(default=None, ge=0.0, le=2.0)
    cfg_weight: float | None = Field(default=None, ge=0.0, le=1.0)
    temperature: float | None = Field(default=None, ge=0.05, le=2.0)
    repetition_penalty: float | None = Field(default=None, ge=1.0, le=4.0)
    min_p: float | None = Field(default=None, ge=0.0, le=1.0)
    top_p: float | None = Field(default=None, ge=0.0, le=1.0)
    #: Parse inline numeric (…) directives. Off = speak text verbatim.
    directives: bool = True
    gap_ms: int = Field(default=120, ge=0, le=1000)
    #: opus is ~12x smaller than wav and is what keeps transport off the critical
    #: path; wav for studio renders, base64 for debugging.
    fmt: Literal["opus", "wav", "base64"] = Field(default="opus", alias="format")
    seed: int | None = None

    model_config = {"populate_by_name": True, "protected_namespaces": ()}

    @field_validator("text")
    @classmethod
    def _bounded(cls, v: str) -> str:
        if len(v) > MAX_TOTAL_CHARS:
            raise ValueError(f"text exceeds {MAX_TOTAL_CHARS} characters")
        return v

    @field_validator("language")
    @classmethod
    def _lang(cls, v: str | None) -> str | None:
        if v is None:
            return None
        code = v.strip().lower()
        if code not in LANGUAGES:
            raise ValueError(f"language must be one of: {', '.join(sorted(LANGUAGES))}")
        return code


class ConfigRequest(BaseModel):
    """Server-side defaults the desktop app can read and change."""

    model: str | None = None
    voice: str | None = None
    language: str | None = None
    exaggeration: float | None = Field(default=None, ge=0.0, le=2.0)
    cfg_weight: float | None = Field(default=None, ge=0.0, le=1.0)
    temperature: float | None = Field(default=None, ge=0.05, le=2.0)
    fmt: Literal["opus", "wav"] | None = Field(default=None, alias="format")
    gap_ms: int | None = Field(default=None, ge=0, le=1000)

    model_config = {"populate_by_name": True, "protected_namespaces": ()}


class VoiceUpload(BaseModel):
    id: str
    #: Base64 reference clip. 7–15 s of clean speech clones best.
    audio_base64: str
    suffix: Literal[".wav", ".mp3"] = ".wav"


class TranscribeRequest(BaseModel):
    """Speech-to-text request for the cloud voice engine's /transcribe route."""

    #: Base64 audio. The desktop renderer sends 16 kHz mono PCM WAV, but any
    #: container faster-whisper (PyAV) can decode is accepted.
    audio_base64: str = Field(min_length=1)
    #: Pin the spoken language (ISO code, e.g. 'en'/'hi'). Omit to auto-detect
    #: per clip — required for a speaker who switches language mid-conversation.
    language: str | None = None
    #: Also return per-segment [{start,end,text}] cues, not just the joined text.
    segments: bool = False

    model_config = {"protected_namespaces": ()}


app = FastAPI(title="Chatterbox TTS (Kaggle)", version="1.0.0", docs_url=None, redoc_url=None)


@app.get("/")
def liveness() -> dict[str, object]:
    """Unauthenticated liveness only — deliberately uninformative."""
    return {"service": "chatterbox-tts", "ready": STATE["ready"]}


@app.get("/health", dependencies=[Depends(require_token)])
def health() -> dict[str, object]:
    return {
        "ready": STATE["ready"],
        "loading": STATE["loading"],
        "detail": STATE["detail"],
        "torch": torch.__version__,
        "cuda": torch.version.cuda,
        "gpus": [torch.cuda.get_device_name(i) for i in range(torch.cuda.device_count())]
        if torch.cuda.is_available() else [],
        "vram": vram_summary(),
        "encoders": encoder_capabilities(),
        "defaults": DEFAULTS,
        "models": models_payload(),
        "stt": stt_payload(),
        "limits": {
            "max_segment_chars": MAX_SEGMENT_CHARS,
            "max_total_chars": MAX_TOTAL_CHARS,
            "max_segments": MAX_SEGMENTS,
            "max_concurrency": MAX_CONCURRENCY,
            "rate_per_min": RATE_LIMIT_PER_MIN,
        },
    }


def models_payload() -> list[dict[str, object]]:
    """Everything the app's settings UI needs to render the model picker."""
    out: list[dict[str, object]] = []
    for spec in MODEL_SPECS.values():
        engine = ENGINES.get(spec.id)
        out.append({
            "id": spec.id,
            "label": spec.label,
            "repo": spec.repo,
            "languages": {code: LANGUAGES[code] for code in spec.languages},
            "notes": spec.notes,
            "loaded": bool(engine and engine.ready),
            "error": engine.error if engine else None,
            "device": engine.plan.device if engine else None,
            "load_ms": engine.load_ms if engine else 0,
            "warm_ms": engine.warm_ms if engine else 0,
            "sample_rate": engine.sample_rate if engine else 0,
            "capabilities": {
                "exaggeration": True,
                "cfg_weight": True,
                "paralinguistic_tags": False,
                "voice_cloning": True,
                "free_form_instruct": False,
            },
        })
    return out


@app.get("/models", dependencies=[Depends(require_token)])
def list_models() -> dict[str, object]:
    return {"models": models_payload(), "default": DEFAULTS["model"]}


@app.post("/models/{model_id}/load", dependencies=[Depends(require_token)])
def do_load_model(model_id: str) -> dict[str, object]:
    if model_id not in MODEL_SPECS:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"unknown model {model_id!r}")
    try:
        engine = load_model(model_id)
    except Exception as err:  # noqa: BLE001
        log.exception("failed to load model %s", model_id)
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "failed to load model") from err
    return {"ok": True, "model": model_id, "load_ms": engine.load_ms, "models": models_payload()}


@app.post("/models/{model_id}/unload", dependencies=[Depends(require_token)])
def do_unload_model(model_id: str) -> dict[str, object]:
    with _state_lock:
        engine = ENGINES.get(model_id)
        if engine is None or not engine.ready:
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"{model_id!r} is not loaded")
        with engine.lock:
            engine.unload()
        live = [k for k, e in ENGINES.items() if e.ready]
        if live and DEFAULTS["model"] == model_id:
            DEFAULTS["model"] = live[0]
        STATE.update(
            ready=bool(live),
            detail=("ready: " + ", ".join(live)) if live else "no model loaded",
        )
    return {"ok": True, "models": models_payload()}


@app.get("/config", dependencies=[Depends(require_token)])
def get_config() -> dict[str, object]:
    with _state_lock:
        defaults_copy = dict(DEFAULTS)
    return {"defaults": defaults_copy, "models": models_payload(), "voices": VOICES.describe()}


@app.post("/config", dependencies=[Depends(require_token)])
def set_config(req: ConfigRequest) -> dict[str, object]:
    """
    Change server-side defaults at runtime.

    This is what lets the desktop app switch the active model and parameters
    without editing the notebook: the app writes here, then re-reads /config (or
    /health) and re-renders its cloud-voice settings from what the server
    reports, rather than from anything hardcoded client-side.
    """
    if req.model is not None:
        if req.model not in MODEL_SPECS:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown model {req.model!r}")
        with _state_lock:
            engine = ENGINES.get(req.model)
        if engine is None or not engine.ready:
            load_model(req.model)  # switching implies loading
    with _state_lock:
        if req.model is not None:
            DEFAULTS["model"] = req.model
        if req.voice is not None:
            if req.voice not in VOICES.voices:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown voice {req.voice!r}")
            DEFAULTS["voice"] = req.voice
        if req.language is not None:
            code = req.language.strip().lower()
            if code not in LANGUAGES:
                raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown language {req.language!r}")
            DEFAULTS["language"] = code
        for key in ("exaggeration", "cfg_weight", "temperature", "gap_ms"):
            value = getattr(req, key)
            if value is not None:
                DEFAULTS[key] = value
        if req.fmt is not None:
            DEFAULTS["format"] = req.fmt
        defaults_copy = dict(DEFAULTS)
    log.info("defaults updated: %s", defaults_copy)
    return {"ok": True, "defaults": defaults_copy}


@app.get("/voices", dependencies=[Depends(require_token)])
def list_voices() -> dict[str, object]:
    VOICES.rescan()
    with _state_lock:
        default_voice = DEFAULTS["voice"]
    return {"voices": VOICES.describe(), "default": default_voice, "languages": LANGUAGES}


@app.post("/voices", dependencies=[Depends(require_token)])
def add_voice(req: VoiceUpload) -> dict[str, object]:
    if len(req.audio_base64) > MAX_VOICE_B64_CHARS:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "reference clip payload too large")
    try:
        audio = base64.b64decode(req.audio_base64, validate=True)
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "audio_base64 is not valid base64") from err
    if not 1_000 < len(audio) < 20 * 1024 * 1024:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "reference clip must be 1 KB–20 MB")
    try:
        voice = VOICES.add(req.id, audio, req.suffix)
    except ValueError as err:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(err)) from err
    return {"ok": True, "voice": voice.id, "voices": VOICES.describe()}


@app.delete("/voices/{voice_id}", dependencies=[Depends(require_token)])
def delete_voice(voice_id: str) -> dict[str, object]:
    if not VOICES.remove(voice_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"no removable voice {voice_id!r}")
    with _state_lock:
        if DEFAULTS["voice"] == voice_id:
            DEFAULTS["voice"] = "default"
    return {"ok": True, "voices": VOICES.describe()}


@app.post("/synth", dependencies=[Depends(require_token)])
def synth(req: SynthRequest) -> Response:
    check_rate()

    model_id = req.model or str(DEFAULTS["model"])
    engine = ENGINES.get(model_id)
    if engine is None or not engine.ready:
        detail = (engine.error if engine and engine.error
                  else f"{model_id} is not loaded — {STATE['detail']}")
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, detail)

    language = req.language or str(DEFAULTS["language"])
    if language not in engine.spec.languages:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"{model_id} does not support {language!r}; it supports: "
            f"{', '.join(engine.spec.languages)}",
        )

    voice_id = req.voice or str(DEFAULTS["voice"])
    if voice_id not in VOICES.voices:
        VOICES.rescan()
    if voice_id not in VOICES.voices:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown voice {voice_id!r}")

    # Turbo-only tags would otherwise be pronounced by these checkpoints.
    text, stripped = strip_paralinguistic(req.text)

    defaults: dict[str, float] = {
        "exaggeration": float(req.exaggeration if req.exaggeration is not None else DEFAULTS["exaggeration"]),
        "cfg_weight": float(req.cfg_weight if req.cfg_weight is not None else DEFAULTS["cfg_weight"]),
        "temperature": float(req.temperature if req.temperature is not None else DEFAULTS["temperature"]),
    }
    for key in ("repetition_penalty", "min_p", "top_p"):
        value = getattr(req, key)
        if value is not None:
            defaults[key] = float(value)

    segments = split_segments(text, defaults, req.directives)
    if not segments:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "nothing pronounceable in `text`")
    if len(segments) > MAX_SEGMENTS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            f"{len(segments)} segments exceeds the limit of {MAX_SEGMENTS}")
    for seg in segments:
        if len(seg.text) > MAX_SEGMENT_CHARS:
            raise HTTPException(status.HTTP_400_BAD_REQUEST,
                                f"a segment exceeds {MAX_SEGMENT_CHARS} characters")

    if not _slots.acquire(timeout=30):
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "server busy")

    started = time.perf_counter()
    device_lock = _get_device_lock(engine.plan.device)
    try:
        with device_lock:
            if req.seed is not None:
                torch.manual_seed(req.seed)
                if torch.cuda.is_available():
                    torch.cuda.manual_seed_all(req.seed)
            pieces = [engine.generate(seg, language=language, voice_id=voice_id) for seg in segments]
    except torch.cuda.OutOfMemoryError as err:  # type: ignore[attr-defined]
        torch.cuda.empty_cache()
        log.exception("CUDA OOM during synthesis")
        raise HTTPException(status.HTTP_507_INSUFFICIENT_STORAGE, "CUDA out of memory") from err
    except Exception as err:  # noqa: BLE001
        log.exception("synthesis failed")
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "synthesis failed") from err
    finally:
        _slots.release()

    synth_ms = int((time.perf_counter() - started) * 1000)
    sample_rate = engine.sample_rate or 24_000
    audio = join_segments(pieces, sample_rate, req.gap_ms)
    audio_ms = int(len(audio) / max(sample_rate, 1) * 1000)

    encode_started = time.perf_counter()
    payload, mime, actual = encode_audio(audio, sample_rate, "wav" if req.fmt == "wav" else
                                         ("opus" if req.fmt in ("opus", "base64") else "wav"))
    encode_ms = int((time.perf_counter() - encode_started) * 1000)

    rtf = synth_ms / audio_ms if audio_ms else 0.0
    headers = {
        "X-Synth-Ms": str(synth_ms),
        "X-Encode-Ms": str(encode_ms),
        "X-Audio-Ms": str(audio_ms),
        "X-RTF": f"{rtf:.4f}",
        "X-Sample-Rate": str(sample_rate),
        "X-Segments": str(len(segments)),
        "X-Directives": ";".join(s.label or "-" for s in segments),
        "X-Model": model_id,
        "X-Voice": voice_id,
        "X-Language": language,
        "X-Format": actual,
        "X-Bytes": str(len(payload)),
        "X-Stripped-Tags": ",".join(stripped),
        "Cache-Control": "no-store",
    }

    log.info("%s/%s %s %dseg %dch → %dms audio in %dms synth + %dms enc "
             "(RTF %.2f, %.1f KB %s)",
             model_id, voice_id, language, len(segments), len(text),
             audio_ms, synth_ms, encode_ms, rtf, len(payload) / 1024, actual)

    if req.fmt == "base64":
        return JSONResponse(
            {
                "audio_base64": base64.b64encode(payload).decode("ascii"),
                "mime": mime,
                "format": actual,
                "sample_rate": sample_rate,
                "synth_ms": synth_ms,
                "encode_ms": encode_ms,
                "audio_ms": audio_ms,
                "rtf": round(rtf, 4),
                "bytes": len(payload),
                "stripped_tags": stripped,
                "segments": [
                    {"text": s.text, "overrides": s.overrides, "label": s.label}
                    for s in segments
                ],
            },
            headers=headers,
        )
    return Response(content=payload, media_type=mime, headers=headers)


def join_segments(pieces: list[np.ndarray], sample_rate: int, gap_ms: int) -> np.ndarray:
    if not pieces:
        return np.zeros(0, dtype=np.float32)
    if len(pieces) == 1:
        return pieces[0]
    gap = np.zeros(int(sample_rate * gap_ms / 1000), dtype=np.float32)
    joined: list[np.ndarray] = []
    for i, piece in enumerate(pieces):
        joined.append(piece)
        if i < len(pieces) - 1 and gap.size:
            joined.append(gap)
    return np.concatenate(joined)


def stt_payload() -> dict[str, object]:
    """Everything the app needs to decide whether to use cloud STT."""
    return {
        "enabled": bool(LOAD_STT),
        "ready": bool(STT and STT.ready),
        "loading": bool(STT_STATE.get("loading")),
        "detail": STT_STATE.get("detail"),
        "model": STT.model_id if STT else STT_MODEL,
        "device": STT.device if STT else None,
        "compute_type": STT.compute_type if STT else STT_COMPUTE,
        "load_ms": STT.load_ms if STT else 0,
        "warm_ms": STT.warm_ms if STT else 0,
        "error": STT.error if STT else None,
    }


@app.post("/transcribe", dependencies=[Depends(require_token)])
def transcribe(req: TranscribeRequest) -> dict[str, object]:
    """
    Speech-to-text for the desktop app's cloud voice engine.

    Accepts a base64 audio clip (the renderer sends 16 kHz mono PCM WAV) and
    returns the transcript. Auth + rate limit + the shared concurrency slot are
    identical to /synth; STT and TTS never overlap within a real turn (the user
    speaks, THEN the assistant speaks), so sharing the budget is intentional.
    """
    check_rate()
    if STT is None or not STT.ready:
        detail = STT.error if (STT and STT.error) else str(STT_STATE.get("detail", "STT not loaded"))
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, f"STT unavailable — {detail}")

    if len(req.audio_base64) > MAX_TRANSCRIBE_B64_CHARS:
        raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "audio payload too large")
    try:
        audio = base64.b64decode(req.audio_base64, validate=True)
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "audio_base64 is not valid base64") from err
    if not 44 < len(audio) < 30 * 1024 * 1024:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "audio must be 44 B – 30 MB")

    language: str | None = None
    if req.language:
        code = req.language.strip().lower()
        if code not in LANGUAGES:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"unknown language {req.language!r}")
        language = code

    if not _slots.acquire(timeout=30):
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "server busy")
    started = time.perf_counter()
    try:
        result = STT.transcribe(io.BytesIO(audio), language=language, want_segments=req.segments)
    except Exception as err:  # noqa: BLE001
        log.exception("transcription failed")
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "transcription failed") from err
    finally:
        _slots.release()

    stt_ms = int((time.perf_counter() - started) * 1000)
    audio_s = float(result.get("duration", 0.0) or 0.0)
    rtf = (stt_ms / 1000) / audio_s if audio_s else 0.0
    log.info("STT %s → %dch in %dms (%.2fs audio, RTF %.2f, lang %s)",
             STT.model_id, len(str(result.get("text", ""))), stt_ms, audio_s, rtf, result.get("language"))
    return {**result, "stt_ms": stt_ms, "rtf": round(rtf, 4), "model": STT.model_id}


# ─────────────────────────────────────────────────────────────────────────────
# Launcher
# ─────────────────────────────────────────────────────────────────────────────
def serve(port: int = 8000, load_in_background: bool = True, host: str = BIND_HOST) -> threading.Thread:
    """
    Start uvicorn on a daemon thread and begin loading models.

    Loading in the background means the tunnel URL — which is what gets pasted
    into the app's settings — is available immediately, while `/health` reports
    `ready: false` and `/synth` answers 503 with a specific reason until the
    weights are resident and warm.
    """
    import uvicorn

    WORK_DIR.mkdir(parents=True, exist_ok=True)
    if load_in_background:
        threading.Thread(target=build_engines, name="model-load", daemon=True).start()
    else:
        build_engines()

    config = uvicorn.Config(
        app, host=host, port=port, log_level="warning", access_log=False,
        timeout_keep_alive=75,  # hold connections open across a reply's sentences
        ssl_certfile=SSL_CERTFILE,
        ssl_keyfile=SSL_KEYFILE,
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, name="uvicorn", daemon=True)
    thread.start()
    return thread


if __name__ == "__main__":
    token_source = "CHATTERBOX_TOKEN env" if os.environ.get("CHATTERBOX_TOKEN", "").strip() else "ephemeral random"
    log.info("bearer auth active (%s, fingerprint=%s...)", token_source, AUTH_TOKEN[:4])
    serve(port=int(os.environ.get("PORT", "8000")), load_in_background=False)
    threading.Event().wait()

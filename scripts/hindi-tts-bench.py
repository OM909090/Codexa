"""Evaluate CPU-viable Hindi + English TTS options for a LIVE voice assistant.

The question this answers: which locally-runnable model can speak Hindi AND
English in ONE voice, fast enough to reply in conversation on this machine?

XTTS-v2 was measured at ~40 s per sentence here (≈13x realtime), which is a batch
job, not an assistant. Kokoro is 82M params, Apache-2.0, already installed, and
declares four Hindi voices — so the thing worth measuring is whether a single
Kokoro Hindi voice can also read English, and how fast.

Prints, per case: synthesis time, audio duration, and the xRealtime ratio that
decides whether it is usable live (< 1.0 means it generates faster than it plays).

    ~/.config/codexa/venv/bin/python scripts/hindi-tts-bench.py
"""

import tempfile
import os
import time
import wave

os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")

import numpy as np

# `mkdtemp`, not a fixed /tmp path. `/tmp/hindi-tts-bench` is world-writable and
# predictable: another local process can pre-create it (or place symlinks inside
# it) and this script's writes follow them. `mkdtemp` creates a fresh 0700
# directory with an unguessable name, so two concurrent runs also cannot collide.
OUT_DIR = tempfile.mkdtemp(prefix="hindi-tts-bench-")
print(f"writing benchmark output to {OUT_DIR}")

HINDI = "नमस्ते, आपका काम पूरा हो गया है और सब कुछ ठीक है।"
ENGLISH = "The deployment finished and all the tests passed."
MIXED = "मैं आज बहुत व्यस्त हूँ but I will finish the deployment tonight."

# The voice under test is a HINDI voice. Using it for English too is the whole
# point: one identity across both languages, with an Indian-accented English that
# a bilingual speaker would actually have.
HINDI_VOICES = ["hm_psi", "hm_omega", "hf_alpha", "hf_beta"]


def save(path: str, audio: np.ndarray, rate: int) -> float:
    pcm = np.clip(audio, -1.0, 1.0)
    pcm = (pcm * 32767.0).astype(np.int16)
    with wave.open(path, "wb") as fh:
        fh.setnchannels(1)
        fh.setsampwidth(2)
        fh.setframerate(rate)
        fh.writeframes(pcm.tobytes())
    return len(pcm) / rate


def report(tag: str, took: float, audio_s: float, path: str) -> None:
    ratio = took / audio_s if audio_s > 0 else float("inf")
    verdict = "LIVE-OK" if ratio < 1.0 else ("MARGINAL" if ratio < 2.0 else "TOO SLOW")
    print(
        f"  {tag:26s} synth={took:6.2f}s audio={audio_s:5.2f}s "
        f"{ratio:6.2f}x realtime  {verdict:9s} {path}",
        flush=True,
    )


def bench_kokoro() -> None:
    from kokoro import KPipeline

    print("\n=== Kokoro-82M (installed, Apache-2.0) ===", flush=True)
    rate = 24000
    pipelines: dict[str, object] = {}

    def pipeline(lang_code: str):
        if lang_code not in pipelines:
            at = time.time()
            pipelines[lang_code] = KPipeline(lang_code=lang_code, repo_id="hexgrad/Kokoro-82M")
            print(f"  [load lang_code={lang_code}: {round(time.time() - at, 1)}s]", flush=True)
        return pipelines[lang_code]

    def synth(lang_code: str, voice: str, text: str, tag: str) -> None:
        pipe = pipeline(lang_code)
        at = time.time()
        chunks = [chunk.audio for chunk in pipe(text, voice=voice) if chunk.audio is not None]
        took = time.time() - at
        if not chunks:
            print(f"  {tag:26s} NO AUDIO", flush=True)
            return
        audio = np.concatenate([np.asarray(c, dtype=np.float32).reshape(-1) for c in chunks])
        path = os.path.join(OUT_DIR, f"kokoro-{tag.replace(' ', '_').replace('/', '-')}.wav")
        audio_s = save(path, audio, rate)
        report(tag, took, audio_s, path)

    # 1. Can each Hindi voice speak Hindi at all, and how fast?
    for voice in HINDI_VOICES:
        synth("h", voice, HINDI, f"{voice} hi/hindi")

    # 2. THE KEY TEST: same Hindi voice reading ENGLISH via the English G2P.
    #    If this works, one voice covers both languages and the split-by-script
    #    routing already written for XTTS applies unchanged.
    for voice in HINDI_VOICES[:2]:
        synth("a", voice, ENGLISH, f"{voice} en/english")

    # 3. Naive baseline: the whole mixed line forced through the Hindi G2P.
    synth("h", "hm_psi", MIXED, "hm_psi hi/mixed-naive")

    # 4. Routed: each script run in its own language, one voice throughout.
    at = time.time()
    parts = [("h", "मैं आज बहुत व्यस्त हूँ "), ("a", "but I will finish the deployment tonight.")]
    pieces = []
    for lang_code, text in parts:
        pipe = pipeline(lang_code)
        for chunk in pipe(text, voice="hm_psi"):
            if chunk.audio is not None:
                pieces.append(np.asarray(chunk.audio, dtype=np.float32).reshape(-1))
    took = time.time() - at
    if pieces:
        path = os.path.join(OUT_DIR, "kokoro-hm_psi-mixed-routed.wav")
        audio_s = save(path, np.concatenate(pieces), rate)
        report("hm_psi mixed-ROUTED", took, audio_s, path)


if __name__ == "__main__":
    try:
        bench_kokoro()
    except Exception as exc:  # noqa: BLE001 - benchmark reports rather than raises
        import traceback

        traceback.print_exc()
        print(f"kokoro bench failed: {exc!r}")
    print(f"\nWAVs written to {OUT_DIR} — listen before deciding.", flush=True)

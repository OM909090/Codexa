"""Prove every voice engine in the shared venv still works after a dependency change.

The voice venv holds four independently-versioned stacks (kokoro, kittentts,
coqui-tts/XTTS, faster-whisper) that all pull on transformers, numpy and
huggingface_hub. Installing one can silently break another, and the symptom is
"the assistant went quiet" long after the change. Run this after touching the
venv:

    ~/.config/codexa/venv/bin/python scripts/voice-venv-check.py
"""

import os
import sys
import traceback

os.environ["COQUI_TOS_AGREED"] = "1"
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

results: list[tuple[str, bool, str]] = []


def check(name: str, fn) -> None:
    try:
        detail = fn() or "ok"
        results.append((name, True, str(detail)))
    except Exception:  # noqa: BLE001 - diagnostic script reports every failure
        results.append((name, False, traceback.format_exc(limit=2).strip().splitlines()[-1]))


def versions() -> str:
    import numpy
    import torch
    import transformers
    import huggingface_hub

    return (
        f"torch={torch.__version__} numpy={numpy.__version__} "
        f"transformers={transformers.__version__} hub={huggingface_hub.__version__}"
    )


def kokoro_import() -> str:
    import kokoro

    return f"kokoro {getattr(kokoro, '__version__', '?')}"


def kittentts_import() -> str:
    import kittentts

    return f"kittentts {getattr(kittentts, '__version__', '?')}"


def coqui_import() -> str:
    from TTS.api import TTS  # noqa: F401

    import TTS

    return f"coqui-tts {getattr(TTS, '__version__', '?')}"


def whisper_import() -> str:
    from faster_whisper import WhisperModel  # noqa: F401

    return "faster_whisper importable"


check("versions", versions)
check("kokoro", kokoro_import)
check("kittentts", kittentts_import)
check("coqui-tts (XTTS)", coqui_import)
check("faster-whisper (STT)", whisper_import)

width = max(len(n) for n, _, _ in results)
failed = 0
for name, ok, detail in results:
    if not ok:
        failed += 1
    print(f"{'PASS' if ok else 'FAIL'}  {name.ljust(width)}  {detail}")

print(f"\n{len(results) - failed}/{len(results)} passed")
sys.exit(1 if failed else 0)

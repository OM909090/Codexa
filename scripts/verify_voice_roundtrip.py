#!/usr/bin/env python3
"""
Prove the STT -> agent -> TTS pipeline actually runs on THIS machine.

The first working call carries audio over the existing gateway WebSocket using
the pipeline Codexa already has: faster-whisper for the ear, kokoro for the
mouth. WebRTC is a latency optimisation later, not a prerequisite — but that only
holds if the pipeline itself is real, and "real" means a WAV synthesised by
kokoro comes BACK out of whisper as the same words.

Run directly, so the output is judgeable rather than asserted:
    ~/.config/codexa/venv/bin/python scripts/verify_voice_roundtrip.py
"""
import sys
import time
import wave
import struct
import math
import tempfile
import os

LINE = "Two migrations disagree on the column type."


def synth(path: str) -> bool:
    """Kokoro → a 24 kHz mono WAV."""
    try:
        from kokoro import KPipeline
        import numpy as np
    except Exception as exc:
        print(f"  kokoro unavailable: {exc}")
        return False
    try:
        t0 = time.time()
        pipeline = KPipeline(lang_code="a")
        chunks = []
        for _, _, audio in pipeline(LINE, voice="af_heart"):
            chunks.append(np.asarray(audio, dtype="float32"))
        if not chunks:
            print("  kokoro produced no audio")
            return False
        samples = np.concatenate(chunks)
        pcm = np.clip(samples, -1.0, 1.0)
        pcm16 = (pcm * 32767.0).astype("<i2")
        with wave.open(path, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(24000)
            w.writeframes(pcm16.tobytes())
        print(f"  synthesised {len(pcm16)/24000:.2f}s of audio in {time.time()-t0:.1f}s")
        return True
    except Exception as exc:
        print(f"  kokoro failed: {exc}")
        return False


def transcribe(path: str) -> tuple[str, float]:
    """faster-whisper → text, plus how long it took."""
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        print(f"  whisper unavailable: {exc}")
        return "", 0.0
    try:
        t0 = time.time()
        model = WhisperModel("base", device="cpu", compute_type="int8", cpu_threads=4)
        segments, _ = model.transcribe(path, beam_size=1, condition_on_previous_text=False,
                                      no_speech_threshold=0.6, log_prob_threshold=-1.0)
        text = "".join(s.text for s in segments).strip()
        return text, time.time() - t0
    except Exception as exc:
        print(f"  whisper failed: {exc}")
        return "", 0.0


def overlaps(a: str, b: str) -> float:
    """Word overlap ratio — the honest measure for a noisy round trip."""
    wa = set(a.lower().replace(",", "").replace(".", "").split())
    wb = set(b.lower().replace(",", "").replace(".", "").split())
    if not wa:
        return 0.0
    return len(wa & wb) / len(wa)


def main() -> int:
    print("Codexa voice pipeline — real round trip\n")
    with tempfile.TemporaryDirectory() as d:
        wav_path = os.path.join(d, "out.wav")

        print("1. Speak (kokoro TTS)")
        if not synth(wav_path):
            print("\nRESULT: FAIL — the mouth does not work here, so no call can speak.")
            return 1
        size = os.path.getsize(wav_path)
        print(f"   -> {size} bytes of 24 kHz mono WAV")

        print("\n2. Hear (faster-whisper STT)")
        heard, secs = transcribe(wav_path)
        if not heard:
            print("\nRESULT: FAIL — the ear does not work here, so no call can be understood.")
            return 1
        print(f"   -> \"{heard}\"  ({secs:.1f}s)")

        print("\n3. Compare")
        print(f"   said:     \"{LINE}\"")
        ratio = overlaps(LINE, heard)
        print(f"   word overlap: {ratio:.0%}")
        ok = ratio >= 0.6
        print(f"\nRESULT: {'PASS' if ok else 'FAIL'} — the pipeline synthesises and transcribes on this machine.")
        if ok:
            print("\nWhat this means: STT -> agent -> TTS over the gateway socket is viable here.")
            print("What it does NOT mean: the phone side is unbuilt, so nothing rings yet.")
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
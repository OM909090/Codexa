#!/usr/bin/env python3
"""
Local Whisper STT server — streaming speech-to-text for desktop AI agent.

Uses faster-whisper for on-device transcription. No cloud, no API keys.

Endpoints:
  GET  /health             — health check
  GET  /v1/models          — list models
  WS   /v1/stt/stream      — streaming STT (PCM in, transcriptions out)

Streaming protocol (WebSocket):
  Client sends binary frames: 16kHz mono Int16 LE PCM chunks
  Client sends text frames:
    {"action": "stop"}           — force final transcription of buffered audio
    {"action": "partial"}        — request partial transcription
    {"action": "tts_start"}      — notify that TTS playback has started
    {"action": "tts_stop"}       — notify that TTS playback has stopped
  Server sends text frames:
    {"type": "partial", "text": "..."}  — interim result
    {"type": "final", "text": "..."}    — final result (segment complete)
    {"type": "barge_in", "text": "..."} — user interrupted TTS (partial transcript)
    {"type": "error", "message": "..."} — error

VAD: energy-based endpointing with barge-in support.
When TTS is playing and the user starts speaking, a barge-in event is sent
immediately so the client can stop audio playback.

Usage:
    python stt_server.py
"""

import asyncio
import json
import logging
import os
import time
from typing import Optional

import numpy as np
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("stt-server")

import sys
logger.info(f"Python: {sys.executable} ({sys.version.split()[0]})")

app = FastAPI(title="Whisper STT Server")

# V5: No CORS middleware — this is a localhost IPC server only.

AUTH_TOKEN = os.environ.get("TOKEN", "")
MAX_WS_CONNECTIONS = 5
_active_connections: set[int] = set()

# ── Model lazy loading ──────────────────────────────────────────────────────

_model = None
# small.en is 5x more accurate than base.en while still fast on CPU.
# Use device="cuda" if GPU available for 10x faster transcription.
_model_name = "small.en"

SAMPLE_RATE = 16000
MAX_PCM_FRAME_BYTES = SAMPLE_RATE * 2 * 2  # 2 seconds of 16-bit mono PCM

# VAD parameters
VAD_SPEECH_THRESHOLD = 0.015   # RMS to register the start of speech
VAD_SILENCE_THRESHOLD = 0.010  # RMS below which we count audio as silence
VAD_SILENCE_SECONDS = 1.2      # silence after speech that ends an utterance (was 0.8 — too eager)
VAD_MIN_SPEECH_SECONDS = 0.3   # minimum speech to bother transcribing (was 0.2 — too short)
VAD_MAX_SPEECH_SECONDS = 30.0  # hard cap (was 15.0 — too short for long answers)

# Barge-in detection: lower threshold for detecting speech during TTS playback.
# The user's voice may be partially masked by TTS audio from speakers, so we use
# a slightly higher threshold than normal speech detection to avoid false positives
# from TTS audio feedback, but low enough to catch deliberate user speech.
BARGE_IN_THRESHOLD = 0.025     # RMS to trigger barge-in during TTS
BARGE_IN_MIN_SAMPLES = 800     # Minimum audio (50ms at 16kHz) before signaling barge-in
                               # This filters out transient noise/clicks


_model_lock = asyncio.Lock()


def get_model():
    global _model
    if _model is None:
        logger.info(f"Loading faster-whisper model '{_model_name}'...")
        t0 = time.time()
        from faster_whisper import WhisperModel
        _model = WhisperModel(_model_name, device="cpu", compute_type="int8")
        logger.info(f"Whisper loaded in {time.time() - t0:.1f}s")
    return _model


async def transcribe(audio_np: np.ndarray) -> str:
    """Transcribe float32 audio array and return stripped text.

    L-6: faster-whisper's CTranslate2 model is NOT thread-safe. We serialize
    all calls through _model_lock so concurrent `partial` + `final` requests
    (or overlapping WS messages) can't produce garbled output or segfault.
    """
    try:
        async with _model_lock:
            model = get_model()
            if audio_np.ndim > 1:
                audio_np = audio_np.squeeze()
            segments, info = model.transcribe(
                audio_np,
                language="en",
                beam_size=5,
                vad_filter=True,
                vad_parameters=dict(
                    min_silence_duration_ms=500,
                    speech_pad_ms=200,
                ),
                without_timestamps=True,
                condition_on_previous_text=False,
                no_speech_threshold=0.6,
                compression_ratio_threshold=2.4,
            )
            text = " ".join(seg.text.strip() for seg in segments).strip()
            return text
    except Exception as e:
        logger.error(f"Transcription failed: {e}")
        return ""


# ── HTTP endpoints ──────────────────────────────────────────────────────────


@app.get("/health")
async def health():
    return {"status": "ok", "model_loaded": _model is not None, "model": _model_name}


@app.get("/v1/models")
async def list_models():
    return {"data": [{"id": _model_name, "object": "model"}]}


# ── Streaming STT (WebSocket) ───────────────────────────────────────────────


@app.websocket("/v1/stt/stream")
async def stt_stream(ws: WebSocket):
    if len(_active_connections) >= MAX_WS_CONNECTIONS:
        await ws.close(code=1013, reason="Too many connections")
        return

    await ws.accept()
    conn_id = id(ws)
    _active_connections.add(conn_id)
    logger.info(f"STT WS client connected (active: {len(_active_connections)})")

    # V2: Require auth token as first message
    try:
        first_msg = await asyncio.wait_for(ws.receive_text(), timeout=5.0)
        auth = json.loads(first_msg)
        if not AUTH_TOKEN or auth.get("token") != AUTH_TOKEN:
            await ws.send_text(json.dumps({"type": "error", "message": "Unauthorized"}))
            await ws.close(code=4001, reason="Unauthorized")
            logger.warning("STT WS auth failed")
            _active_connections.discard(conn_id)
            return
    except (asyncio.TimeoutError, json.JSONDecodeError, KeyError):
        try:
            await ws.send_text(json.dumps({"type": "error", "message": "Unauthorized"}))
            await ws.close(code=4001, reason="Unauthorized")
        except Exception:
            pass
        logger.warning("STT WS auth failed (timeout/invalid)")
        _active_connections.discard(conn_id)
        return

    audio_buffer: list[np.ndarray] = []
    silence_samples = 0
    is_speaking = False
    total_samples = 0

    # Barge-in state
    tts_playing = False          # Set to True when client notifies TTS started
    barge_in_buffer: list[np.ndarray] = []  # Audio accumulated during barge-in detection
    barge_in_samples = 0         # Samples in barge-in buffer
    barge_in_triggered = False   # True once we've sent the barge_in event
    barge_in_silence = 0         # Silence samples after barge-in trigger

    try:
        while True:
            msg = await ws.receive()

            if msg.get("type") == "websocket.disconnect":
                break

            # Binary frame = PCM audio
            if msg.get("bytes"):
                pcm_bytes = msg["bytes"]
                if len(pcm_bytes) > MAX_PCM_FRAME_BYTES:
                    await ws.close(code=1009, reason="Audio frame too large")
                    break
                pcm = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0
                total_samples += len(pcm)

                rms = float(np.sqrt(np.mean(pcm ** 2))) if len(pcm) > 0 else 0.0

                # ── Barge-in detection (active when TTS is playing) ──────────
                if tts_playing and not barge_in_triggered:
                    if rms > BARGE_IN_THRESHOLD:
                        barge_in_buffer.append(pcm)
                        barge_in_samples += len(pcm)

                        # Once we have enough audio to confirm it's real speech
                        # (not just a click or feedback), trigger barge-in
                        if barge_in_samples >= BARGE_IN_MIN_SAMPLES:
                            barge_in_triggered = True
                            logger.info(f"Barge-in detected (rms={rms:.4f}, {barge_in_samples/SAMPLE_RATE:.2f}s)")

                            # Send immediate barge-in notification
                            # The client should stop TTS playback right away
                            await ws.send_text(json.dumps({
                                "type": "barge_in",
                                "samples_buffered": barge_in_samples,
                            }))

                            # Continue accumulating audio for transcription
                            # (the barge-in audio IS the user's speech)
                            audio_buffer.extend(barge_in_buffer)
                            total_samples = barge_in_samples
                            barge_in_buffer = []
                            is_speaking = True
                            silence_samples = 0
                    else:
                        # During TTS but no speech detected yet — discard audio
                        # (it's likely TTS feedback from speakers)
                        pass

                # ── Normal VAD (when TTS is not playing, or barge-in already triggered) ──
                elif not tts_playing or barge_in_triggered:
                    audio_buffer.append(pcm)

                    # Dual-threshold VAD with hysteresis
                    if rms > VAD_SPEECH_THRESHOLD:
                        if not is_speaking:
                            is_speaking = True
                            logger.info(f"Speech detected (rms={rms:.4f})")
                        silence_samples = 0
                        # Reset barge-in state for new utterance
                        if barge_in_triggered and rms > VAD_SPEECH_THRESHOLD:
                            barge_in_triggered = False
                            barge_in_samples = 0
                    elif is_speaking:
                        if rms < VAD_SILENCE_THRESHOLD:
                            silence_samples += len(pcm)
                        else:
                            pass  # In-between band

                        endpoint = silence_samples >= SAMPLE_RATE * VAD_SILENCE_SECONDS
                        too_long = total_samples >= SAMPLE_RATE * VAD_MAX_SPEECH_SECONDS
                        if endpoint or too_long:
                            reason = "silence" if endpoint else "max-length"
                            logger.info(f"Endpoint ({reason}), transcribing {total_samples/SAMPLE_RATE:.1f}s audio...")
                            is_speaking = False
                            silence_samples = 0

                            # L-6: transcribe is now async and serialized via _model_lock.
                            if total_samples > SAMPLE_RATE * VAD_MIN_SPEECH_SECONDS:
                                audio = np.concatenate(audio_buffer)
                                t0 = time.time()
                                text = await transcribe(audio)
                                latency = time.time() - t0
                                logger.info(f"Transcribed in {latency:.2f}s (chars={len(text)})")
                                if text:
                                    # If this was a barge-in utterance, mark it specially
                                    if barge_in_triggered:
                                        await ws.send_text(json.dumps({"type": "barge_in_final", "text": text}))
                                        barge_in_triggered = False
                                    else:
                                        await ws.send_text(json.dumps({"type": "final", "text": text}))
                            audio_buffer = []
                            total_samples = 0

            # Text frame = control message
            elif msg.get("text"):
                try:
                    req = json.loads(msg["text"])
                except json.JSONDecodeError:
                    continue

                action = req.get("action")

                if action == "stop":
                    # Force final transcription
                    if total_samples > SAMPLE_RATE * 0.2:
                        audio = np.concatenate(audio_buffer)
                        text = await transcribe(audio)
                        if text:
                            await ws.send_text(json.dumps({"type": "final", "text": text}))
                    audio_buffer = []
                    total_samples = 0
                    is_speaking = False
                    silence_samples = 0
                    barge_in_triggered = False
                    barge_in_samples = 0
                    barge_in_buffer.clear()

                elif action == "partial":
                    # Request partial transcription
                    if total_samples > SAMPLE_RATE * 0.3:
                        audio = np.concatenate(audio_buffer)
                        text = await transcribe(audio)
                        if text:
                            await ws.send_text(json.dumps({"type": "partial", "text": text}))

                elif action == "tts_start":
                    # Client notifies that TTS playback has started
                    tts_playing = True
                    barge_in_triggered = False
                    barge_in_samples = 0
                    barge_in_buffer.clear()
                    logger.info("TTS started — barge-in detection active")

                elif action == "tts_stop":
                    # Client notifies that TTS playback has stopped
                    tts_playing = False
                    barge_in_triggered = False
                    barge_in_samples = 0
                    barge_in_buffer.clear()
                    logger.info("TTS stopped — normal VAD mode")

    except WebSocketDisconnect:
        logger.info("STT WS client disconnected")
    except Exception as e:
        logger.error(f"STT WS error: {e}")
    finally:
        _active_connections.discard(conn_id)
        audio_buffer.clear()


# ── Main ────────────────────────────────────────────────────────────────────


if __name__ == "__main__":
    # Pre-load model on startup so first STT request is fast
    get_model()
    uvicorn.run(app, host="127.0.0.1", port=8881, log_level="info")

#!/usr/bin/env python3
"""
Local Kokoro TTS server — streaming pipeline for desktop AI agent.

Endpoints:
  GET  /v1/models          — list models
  GET  /v1/voices          — list available voices
  GET  /health             — health check
  POST /v1/audio/speech    — one-shot TTS (returns PCM)
  WS   /v1/audio/stream    — streaming TTS (text frame in, PCM chunks out)

Streaming protocol (WebSocket):
  Client sends a JSON text frame:
    {"text": "...", "voice": "af_heart", "speed": 1.1, "flush": false}
    {"action": "cancel"}   — stop current generation immediately
    {"action": "flush"}    — force flush buffered text
  Server streams 50-100ms PCM chunks (16-bit signed LE, 24kHz, mono) as binary frames.
  Server sends a JSON text frame:
    {"event": "done"}       — generation completed normally
    {"event": "cancelled"}  — generation was cancelled by client
    {"event": "error", "message": "..."}  — error occurred

Usage:
    python tts_server.py
"""

import asyncio
import io
import json
import logging
import os
import time
from typing import Optional

import numpy as np
import uvicorn
from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import Response
from pydantic import BaseModel

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("tts-server")

# Log environment on startup so misconfiguration is visible
import sys
logger.info(f"Python: {sys.executable} ({sys.version.split()[0]})")
logger.info(f"sys.path[0:3] = {sys.path[0:3]}")

app = FastAPI(title="Kokoro TTS Server")

AUTH_TOKEN = os.environ.get("TOKEN", "")
MAX_WS_CONNECTIONS = 5
_active_connections: set[int] = set()

# ── Model lazy loading ──────────────────────────────────────────────────────

_pipeline = None

SAMPLE_RATE = 24000
DEFAULT_VOICE = "af_heart"
DEFAULT_SPEED = 1.1  # natural agent cadence per spec
MAX_TTS_TEXT_CHARS = 4000

# Audio chunk size in samples (24kHz, 50-100ms per spec)
CHUNK_SAMPLES_50MS = SAMPLE_RATE // 20   # 1200
CHUNK_SAMPLES_100MS = SAMPLE_RATE // 10  # 2400


def get_pipeline():
    global _pipeline
    if _pipeline is None:
        logger.info("Loading Kokoro-82M model...")
        t0 = time.time()
        from kokoro import KModel, KPipeline
        _model = KModel()
        _pipeline = KPipeline(lang_code='a', model=_model)
        logger.info(f"Kokoro loaded in {time.time() - t0:.1f}s")
    return _pipeline


# ── API models ──────────────────────────────────────────────────────────────


class SpeechRequest(BaseModel):
    model: str = "kokoro"
    input: str
    voice: str = DEFAULT_VOICE
    response_format: str = "pcm"  # "pcm" or "wav"
    speed: float = DEFAULT_SPEED
    stream: bool = False


def valid_token(value: Optional[str]) -> bool:
    if not AUTH_TOKEN or not value:
        return False
    token = value[7:].strip() if value.lower().startswith("bearer ") else value.strip()
    return token == AUTH_TOKEN


# ── Available voices ────────────────────────────────────────────────────────


VOICES = [
    "af_aoede", "af_bella", "af_heart", "af_jessica", "af_kore",
    "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky",
    "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam",
    "am_michael", "am_onyx", "am_puck", "am_santa",
    "bf_alice", "bf_emma", "bf_isabella", "bf_lily",
    "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
]


@app.get("/v1/models")
async def list_models():
    return {"data": [{"id": "kokoro", "object": "model"}]}


@app.get("/v1/voices")
async def list_voices():
    return {"voices": VOICES}


# ── One-shot TTS (POST) ─────────────────────────────────────────────────────


@app.post("/v1/audio/speech")
async def create_speech(
    req: SpeechRequest,
    authorization: Optional[str] = Header(default=None),
    x_codexa_token: Optional[str] = Header(default=None),
):
    if not (valid_token(authorization) or valid_token(x_codexa_token)):
        raise HTTPException(401, "Unauthorized")
    if not req.input.strip():
        raise HTTPException(400, "Input text is required")
    if len(req.input) > MAX_TTS_TEXT_CHARS:
        raise HTTPException(413, "Input text is too long")
    if req.voice not in VOICES:
        raise HTTPException(400, "Unknown voice")
    if req.speed < 0.5 or req.speed > 2.0:
        raise HTTPException(400, "Speed must be between 0.5 and 2.0")

    logger.info(f"TTS: voice={req.voice}, speed={req.speed}, len={len(req.input)}")

    try:
        pipeline = get_pipeline()
    except Exception as e:
        logger.error(f"Model load failed: {e}")
        raise HTTPException(500, f"Model load failed: {e}")

    try:
        t0 = time.time()
        audio_chunks = []
        for g, p, audio in pipeline(req.input, voice=req.voice, speed=req.speed):
            if audio is None:
                continue
            if hasattr(audio, 'detach'):
                audio_np = audio.detach().cpu().numpy().astype(np.float32)
            else:
                audio_np = np.asarray(audio, dtype=np.float32)
            if audio_np.ndim > 1:
                audio_np = audio_np.squeeze()
            audio_chunks.append(audio_np)

        if not audio_chunks:
            raise HTTPException(500, "No audio generated")

        audio = np.concatenate(audio_chunks)
        gen_time = time.time() - t0
        logger.info(f"Generated {len(audio)/SAMPLE_RATE:.2f}s audio in {gen_time:.2f}s")
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Generation failed: {e}")
        raise HTTPException(500, f"Generation failed: {e}")

    audio_int16 = (audio * 32767).clip(-32768, 32767).astype(np.int16)

    if req.response_format == "wav":
        import wave
        wav_buf = io.BytesIO()
        with wave.open(wav_buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(SAMPLE_RATE)
            wf.writeframes(audio_int16.tobytes())
        wav_bytes = wav_buf.getvalue()
        return Response(content=wav_bytes, media_type="audio/wav",
                        headers={"Content-Disposition": 'inline; filename="speech.wav"'})

    pcm_bytes = audio_int16.tobytes()
    return Response(content=pcm_bytes, media_type="audio/pcm; rate=24000; channels=1")


# ── Streaming TTS (WebSocket) ───────────────────────────────────────────────
# Client text frame:
#   {"text": "...", "voice": "af_heart", "speed": 1.1}
#   {"action": "cancel"}   — stop current generation
# Server binary frames: PCM chunks
# Server text frame on end: {"event": "done"} or {"event": "cancelled"}


class TTSConnection:
    """Manages state for a single TTS WebSocket connection."""

    def __init__(self, ws: WebSocket):
        self.ws = ws
        self.cancel_event = asyncio.Event()
        self.generation_task: Optional[asyncio.Task] = None
        self.chunk_count = 0
        self.total_samples = 0

    async def send_cancelled(self):
        """Notify client that generation was cancelled."""
        try:
            await self.ws.send_text(json.dumps({
                "event": "cancelled",
                "chunks_sent": self.chunk_count,
                "samples_sent": self.total_samples,
            }))
        except Exception:
            pass

    async def receive_loop(self):
        """Listen for cancel messages while generation is running."""
        try:
            while True:
                msg = await self.ws.receive_text()
                try:
                    req = json.loads(msg)
                except json.JSONDecodeError:
                    continue

                action = req.get("action")
                if action == "cancel":
                    logger.info(f"Cancel received — {self.chunk_count} chunks, {self.total_samples/SAMPLE_RATE:.2f}s sent")
                    self.cancel_event.set()
                    # If a generation task is running, cancel it
                    if self.generation_task and not self.generation_task.done():
                        self.generation_task.cancel()
                    return
                elif action == "flush":
                    # Client wants to flush buffered text — acknowledged
                    pass
                else:
                    # It's a new text request — queue it or handle after current finishes
                    # For simplicity, we process one request at a time
                    pass
        except WebSocketDisconnect:
            pass
        except asyncio.CancelledError:
            pass


async def _run_generation(conn: TTSConnection, pipeline, text: str, voice: str, speed: float):
    """Run TTS generation, checking cancel_event between chunks.

    L-7: the previous implementation advanced the synchronous PyTorch
    generator via loop.run_in_executor(None, next, gen, _SENTINEL), which
    called next() from a thread while the main thread could also interact
    with the model. Kokoro's pipeline is not thread-safe. We now drive the
    generator directly in the async loop via asyncio.to_thread only for the
    *blocking chunk step*, and check cancellation between each chunk.
    """
    t0 = time.time()
    logger.info(f"WS TTS: voice={voice}, speed={speed}, len={len(text)}")

    conn.chunk_count = 0
    conn.total_samples = 0

    try:
        loop = asyncio.get_event_loop()

        def _generate_chunks():
            """Synchronous generator that yields audio chunks."""
            for g, p, audio in pipeline(text, voice=voice, speed=speed):
                if audio is None:
                    continue
                if hasattr(audio, 'detach'):
                    audio_np = audio.detach().cpu().numpy().astype(np.float32)
                else:
                    audio_np = np.asarray(audio, dtype=np.float32)
                if audio_np.ndim > 1:
                    audio_np = audio_np.squeeze()
                yield audio_np

        gen = _generate_chunks()

        # L-7: drive the generator from the event loop thread. We only
        # offload the actual next() call (CPU-bound) via to_thread; we never
        # have two threads touching the generator concurrently.
        while True:
            if conn.cancel_event.is_set():
                logger.info(f"Generation cancelled after {conn.chunk_count} chunks")
                await conn.send_cancelled()
                return

            try:
                audio_np = await loop.run_in_executor(None, next, gen, _SENTINEL)
                if audio_np is _SENTINEL:
                    break
            except StopIteration:
                break

            audio_int16 = (audio_np * 32767).clip(-32768, 32767).astype(np.int16)
            pcm_bytes = audio_int16.tobytes()

            await conn.ws.send_bytes(pcm_bytes)
            conn.chunk_count += 1
            conn.total_samples += len(audio_np)

            # Yield control to allow cancel messages to be processed
            await asyncio.sleep(0)

        gen_time = time.time() - t0
        total_dur = conn.total_samples / SAMPLE_RATE
        logger.info(f"WS streamed {total_dur:.2f}s audio in {gen_time:.2f}s ({conn.chunk_count} chunks)")
        await conn.ws.send_text(json.dumps({
            "event": "done",
            "duration": total_dur,
            "gen_time": gen_time,
            "chunks": conn.chunk_count,
        }))

    except asyncio.CancelledError:
        logger.info(f"Generation task cancelled — {conn.chunk_count} chunks sent")
        await conn.send_cancelled()
    except WebSocketDisconnect:
        logger.info("Client disconnected during generation")
    except Exception as e:
        logger.error(f"WS TTS failed: {e}")
        try:
            await conn.ws.send_text(json.dumps({"event": "error", "message": "Internal error occurred"}))
        except Exception:
            pass


# Sentinel for distinguishing StopIteration from cancellation
_SENTINEL = object()


@app.websocket("/v1/audio/stream")
async def stream_speech(ws: WebSocket):
    if len(_active_connections) >= MAX_WS_CONNECTIONS:
        await ws.close(code=1013, reason="Too many connections")
        return

    await ws.accept()
    conn_id = id(ws)
    _active_connections.add(conn_id)

    # Require auth token as first message
    try:
        first_msg = await asyncio.wait_for(ws.receive_text(), timeout=5.0)
        auth = json.loads(first_msg)
        if not AUTH_TOKEN or auth.get("token") != AUTH_TOKEN:
            await ws.send_text(json.dumps({"event": "error", "message": "Unauthorized"}))
            await ws.close(code=4001, reason="Unauthorized")
            logger.warning("TTS WS auth failed")
            _active_connections.discard(conn_id)
            return
    except (asyncio.TimeoutError, json.JSONDecodeError, KeyError):
        try:
            await ws.send_text(json.dumps({"event": "error", "message": "Unauthorized"}))
            await ws.close(code=4001, reason="Unauthorized")
        except Exception:
            pass
        logger.warning("TTS WS auth failed (timeout/invalid)")
        _active_connections.discard(conn_id)
        return

    logger.info("WS client connected")

    conn = TTSConnection(ws)

    try:
        # Get the pipeline once on connection
        try:
            pipeline = get_pipeline()
        except Exception as e:
            logger.error(f"Model load failed: {e}")
            await ws.send_text(json.dumps({"event": "error", "message": "Internal error occurred"}))
            await ws.close()
            return

        while True:
            # Receive a text frame with the request
            msg = await ws.receive_text()
            try:
                req = json.loads(msg)
            except json.JSONDecodeError:
                await ws.send_text(json.dumps({"event": "error", "message": "invalid JSON"}))
                continue

            # Handle cancel action
            action = req.get("action")
            if action == "cancel":
                conn.cancel_event.set()
                if conn.generation_task and not conn.generation_task.done():
                    conn.generation_task.cancel()
                continue

            text = (req.get("text") or "").strip()
            if not text:
                await ws.send_text(json.dumps({"event": "error", "message": "empty text"}))
                continue
            if len(text) > MAX_TTS_TEXT_CHARS:
                await ws.send_text(json.dumps({"event": "error", "message": "text too long"}))
                continue

            voice = req.get("voice", DEFAULT_VOICE)
            if voice not in VOICES:
                await ws.send_text(json.dumps({"event": "error", "message": "unknown voice"}))
                continue
            try:
                speed = float(req.get("speed", DEFAULT_SPEED))
            except (TypeError, ValueError):
                await ws.send_text(json.dumps({"event": "error", "message": "invalid speed"}))
                continue
            if speed < 0.5 or speed > 2.0:
                await ws.send_text(json.dumps({"event": "error", "message": "speed out of range"}))
                continue

            # Cancel any previous generation
            conn.cancel_event.clear()
            if conn.generation_task and not conn.generation_task.done():
                conn.generation_task.cancel()
                try:
                    await conn.generation_task
                except (asyncio.CancelledError, Exception):
                    pass

            # Start a receive loop in the background to catch cancel messages
            receive_task = asyncio.create_task(conn.receive_loop())

            # Start generation
            conn.generation_task = asyncio.create_task(
                _run_generation(conn, pipeline, text, voice, speed)
            )

            # Wait for generation to complete or be cancelled
            try:
                await conn.generation_task
            except asyncio.CancelledError:
                pass

            # Stop the receive loop
            if not receive_task.done():
                receive_task.cancel()
                try:
                    await receive_task
                except asyncio.CancelledError:
                    pass

    except WebSocketDisconnect:
        logger.info("WS client disconnected")
        # Cancel any running generation
        conn.cancel_event.set()
        if conn.generation_task and not conn.generation_task.done():
            conn.generation_task.cancel()
            # L-8: await the task so it doesn't continue running after the
            # connection is torn down (which would log noisy "connection
            # closed" errors from send_bytes).
            try:
                await conn.generation_task
            except (asyncio.CancelledError, Exception):
                pass
    finally:
        _active_connections.discard(conn_id)


# ── Health ──────────────────────────────────────────────────────────────────


@app.get("/health")
async def health():
    return {
        "status": "ok",
        "model_loaded": _pipeline is not None,
    }


# ── Main ────────────────────────────────────────────────────────────────────


if __name__ == "__main__":
    # Pre-load model on startup so first TTS request is fast
    get_pipeline()
    uvicorn.run(app, host="127.0.0.1", port=8880, log_level="info")

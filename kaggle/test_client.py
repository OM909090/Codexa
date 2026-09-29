#!/usr/bin/env python3
"""
Verification client for the Kaggle-hosted Chatterbox TTS server.

Run this from THIS machine, not from the notebook. That distinction is the point:
the notebook can only see `X-Synth-Ms` (GPU time). What decides whether remote TTS
feels conversational is wall-clock time measured where the desktop app actually
lives — synthesis, plus encode, plus TLS, plus the tunnel, plus the transfer.

This script measures all of that and reports the split, because on the previous
Qwen3-TTS deployment *transport alone* cost 1.2–1.9 s per clip while everyone was
looking at the GPU number.

    python3 kaggle/test_client.py --url https://xxx.ngrok-free.dev --token TOK
    python3 kaggle/test_client.py --url ... --token ... --suite transport
    python3 kaggle/test_client.py --url ... --token ... --suite stream

Suites:
    health      readiness, per-model device, encoders, defaults
    auth        the 401 boundary actually holds
    models      catalogue, capabilities, runtime load/unload
    voices      registered voices, upload round-trip
    english     multilingual-v3 at three intensities
    hindi       dedicated pack vs v3 on the same Devanagari text
    directives  inline numeric intensity, prose safety, tag stripping
    transport   Opus vs WAV: bytes and real transport cost
    bench       latency + RTF against Kokoro's 0.6 baseline
    stream      island-mode simulation: time-to-FIRST-audio
    stt         GPU speech-to-text: synthesize a line, transcribe it back
    all         everything above (default)

Stdlib only — no pip install needed.
"""

from __future__ import annotations

import argparse
import base64
import json
import statistics
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

OUT_DIR = Path(__file__).resolve().parent / "out"

#: Kokoro's measured throughput in the current local pipeline, from the engine
#: descriptor in src/main/voice/plugins/PluginRegistry.ts ("~0.6x realtime on
#: CPU"). This is the incumbent a remote engine has to beat to be worth adopting.
KOKORO_BASELINE_RTF = 0.6

#: Perceived-lag thresholds for hands-free island mode.
RESPONSIVE_MS = 800
TOLERABLE_MS = 1500

GREEN, RED, YELLOW, DIM, RESET = "\033[32m", "\033[31m", "\033[33m", "\033[2m", "\033[0m"

HINDI_TEXT = "नमस्ते, आपका बिल्ड पूरा हो गया है। सभी टेस्ट पास हुए।"


def ok(msg: str) -> None:
    print(f"{GREEN}✓{RESET} {msg}")


def fail(msg: str) -> None:
    print(f"{RED}✗{RESET} {msg}")


def warn(msg: str) -> None:
    print(f"{YELLOW}!{RESET} {msg}")


def head(title: str) -> None:
    print(f"\n{'─' * 74}\n{title}\n{'─' * 74}")


@dataclass
class Result:
    status: int
    body: bytes
    headers: dict[str, str]
    wall_ms: int

    @property
    def json(self) -> dict:
        return json.loads(self.body.decode("utf-8"))

    def num(self, header: str) -> int:
        try:
            return int(self.headers.get(header.lower(), 0))
        except ValueError:
            return 0

    @property
    def synth_ms(self) -> int:
        return self.num("x-synth-ms")

    @property
    def encode_ms(self) -> int:
        return self.num("x-encode-ms")

    @property
    def audio_ms(self) -> int:
        return self.num("x-audio-ms")

    @property
    def size(self) -> int:
        return self.num("x-bytes") or len(self.body)

    @property
    def transport_ms(self) -> int:
        """Wall-clock minus everything the server did — the tunnel's own cost."""
        return max(0, self.wall_ms - self.synth_ms - self.encode_ms)

    @property
    def text(self) -> str:
        return self.body.decode("utf-8", "replace")


class Client:
    def __init__(self, url: str, token: str, timeout: int = 300) -> None:
        self.url = url.rstrip("/")
        self.token = token
        self.timeout = timeout

    def _call(self, method: str, path: str, payload: dict | None = None,
              token: str | None = "__default__") -> Result:
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(self.url + path, data=data, method=method)
        # ngrok's free tier serves a browser interstitial to browser-like agents;
        # this opts out so programmatic calls reach the server.
        req.add_header("ngrok-skip-browser-warning", "1")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        auth = self.token if token == "__default__" else token
        if auth is not None:
            req.add_header("Authorization", f"Bearer {auth}")

        started = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                body = resp.read()
                wall = int((time.perf_counter() - started) * 1000)
                return Result(resp.status, body,
                              {k.lower(): v for k, v in resp.headers.items()}, wall)
        except urllib.error.HTTPError as err:
            body = err.read()
            wall = int((time.perf_counter() - started) * 1000)
            return Result(err.code, body,
                          {k.lower(): v for k, v in (err.headers or {}).items()}, wall)

    def get(self, path: str, token: str | None = "__default__") -> Result:
        return self._call("GET", path, None, token)

    def post(self, path: str, payload: dict) -> Result:
        return self._call("POST", path, payload)

    def delete(self, path: str) -> Result:
        return self._call("DELETE", path, None)

    def synth(self, **body) -> Result:
        return self._call("POST", "/synth", body)


def save(result: Result, name: str) -> Path | None:
    if result.status != 200:
        return None
    fmt = result.headers.get("x-format", "")
    ext = {"opus": ".ogg", "wav": ".wav"}.get(fmt)
    if ext is None:
        ext = ".ogg" if result.body[:4] == b"OggS" else ".wav" if result.body[:4] == b"RIFF" else None
    if ext is None:
        return None
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    path = OUT_DIR / f"{name}{ext}"
    path.write_bytes(result.body)
    return path


def report(label: str, result: Result, saved: Path | None) -> bool:
    if result.status != 200:
        fail(f"{label}: HTTP {result.status} {result.text[:300]}")
        return False
    rtf = result.synth_ms / result.audio_ms if result.audio_ms else 0.0
    print(f"{GREEN}✓{RESET} {label}")
    print(f"    {result.audio_ms:>5}ms audio | synth {result.synth_ms:>5}ms (RTF {rtf:.2f}) "
          f"| enc {result.encode_ms}ms | transport {result.transport_ms}ms "
          f"| {result.size / 1024:.1f} KB {result.headers.get('x-format', '?')}")
    extras = [f"seg={result.headers.get('x-segments', '?')}"]
    if result.headers.get("x-directives", "-") not in ("-", ""):
        extras.append(f"directives={result.headers['x-directives']}")
    if result.headers.get("x-stripped-tags"):
        extras.append(f"stripped={result.headers['x-stripped-tags']}")
    if saved:
        extras.append(f"saved {saved.name}")
    print(f"    {DIM}{' | '.join(extras)}{RESET}")
    return True


# ─────────────────────────────────────────────────────────────────────────────
# Suites
# ─────────────────────────────────────────────────────────────────────────────
def suite_health(client: Client) -> bool:
    head("HEALTH")
    result = client.get("/health")
    if result.status != 200:
        fail(f"/health returned {result.status}: {result.text[:300]}")
        return False

    info = result.json
    if not info.get("ready"):
        fail(f"server not ready — {info.get('detail')}")
        return False
    ok(f"ready — {info.get('detail')}  ({result.wall_ms}ms round trip)")
    print(f"    torch {info.get('torch')} | cuda {info.get('cuda')} | gpus {info.get('gpus')}")

    healthy = True
    loaded = 0
    for model in info.get("models", []):
        if not model.get("loaded"):
            if model.get("error"):
                fail(f"{model['id']} failed to load: {model['error']}")
                healthy = False
            else:
                print(f"    {DIM}{model['id']:<16} not loaded{RESET}")
            continue
        loaded += 1
        print(f"    {model['id']:<16} {str(model['device']):<8} "
              f"{model['sample_rate']}Hz  load {model['load_ms']/1000:.1f}s "
              f"warm {model['warm_ms']/1000:.1f}s  langs {len(model['languages'])}")
        if not model.get("warm_ms"):
            warn(f"{model['id']} was not warmed — its first request will pay model init")

    if loaded == 0:
        fail("no model is loaded")
        healthy = False

    encoders = info.get("encoders", {})
    if encoders.get("soundfile_opus") or encoders.get("ffmpeg"):
        ok(f"Opus encoder available: {encoders}")
    else:
        fail(f"no Opus encoder ({encoders}) — everything falls back to WAV, "
             "losing the ~12x transport reduction. apt-get install -y ffmpeg")
        healthy = False

    print(f"    {DIM}defaults: {info.get('defaults')}{RESET}")
    for device, usage in (info.get("vram") or {}).items():
        print(f"    {DIM}{device}  {usage}{RESET}")
    return healthy


def suite_auth(client: Client) -> bool:
    head("AUTH BOUNDARY")
    passed = True

    if client.get("/health", token=None).status == 401:
        ok("unauthenticated request rejected (401)")
    else:
        fail("unauthenticated request was NOT rejected — the endpoint is EXPOSED")
        passed = False

    if client.get("/health", token="definitely-not-the-token").status == 401:
        ok("wrong token rejected (401)")
    else:
        fail("wrong token accepted — auth is not enforced")
        passed = False

    liveness = client.get("/", token=None)
    if liveness.status == 200:
        leaked = set(liveness.json) - {"service", "ready"}
        if leaked:
            warn(f"unauthenticated liveness exposes extra fields: {sorted(leaked)}")
        else:
            ok(f"liveness is public but minimal: {liveness.json}")
    else:
        warn(f"liveness returned {liveness.status}")
    return passed


def suite_models(client: Client) -> bool:
    head("MODEL CATALOGUE + RUNTIME MANAGEMENT")
    result = client.get("/models")
    if result.status != 200:
        fail(f"/models returned {result.status}: {result.text[:200]}")
        return False

    payload = result.json
    models = {m["id"]: m for m in payload["models"]}
    ok(f"{len(models)} models registered, default = {payload['default']}")
    for mid, m in models.items():
        caps = m["capabilities"]
        flags = ",".join(k for k, v in caps.items() if v)
        print(f"    {'*' if mid == payload['default'] else ' '} {mid:<16} "
              f"loaded={str(m['loaded']):<5} langs={len(m['languages']):<3} {DIM}{flags}{RESET}")

    passed = True
    for required in ("multilingual-v3", "hindi"):
        if required not in models:
            fail(f"{required} is not registered")
            passed = False
        elif not models[required]["loaded"]:
            fail(f"{required} is registered but not loaded: {models[required].get('error')}")
            passed = False
        else:
            ok(f"{required} loaded on {models[required]['device']}")

    # Both requested models should be on separate GPUs when two are present.
    devices = {m["device"] for m in models.values() if m["loaded"]}
    if len(devices) > 1:
        ok(f"models are spread across {sorted(devices)} — no VRAM contention")
    else:
        warn(f"all loaded models share {devices} — same-GPU contention is possible")

    # Capability honesty: these checkpoints must NOT claim paralinguistic tags.
    for mid, m in models.items():
        if m["capabilities"].get("paralinguistic_tags"):
            fail(f"{mid} claims paralinguistic tags — multilingual checkpoints do not support them")
            passed = False

    # Runtime config round-trip: this is what the app's settings will drive.
    original = client.get("/config").json["defaults"]
    changed = client.post("/config", {"exaggeration": 0.65, "cfg_weight": 0.35})
    if changed.status == 200 and changed.json["defaults"]["exaggeration"] == 0.65:
        ok("POST /config updated defaults at runtime")
    else:
        fail(f"POST /config failed: {changed.status} {changed.text[:200]}")
        passed = False
    restored = client.post("/config", {
        "exaggeration": original.get("exaggeration", 0.5),
        "cfg_weight": original.get("cfg_weight", 0.5),
        "model": original.get("model", "multilingual-v3"),
        "language": original.get("language", "en"),
    })
    if restored.status == 200:
        ok("defaults restored")

    bad = client.post("/config", {"model": "no-such-model"})
    if bad.status == 400:
        ok("unknown model rejected (400)")
    else:
        fail(f"unknown model returned {bad.status}, expected 400")
        passed = False
    return passed


def suite_voices(client: Client) -> bool:
    head("VOICES")
    result = client.get("/voices")
    if result.status != 200:
        fail(f"/voices returned {result.status}: {result.text[:200]}")
        return False

    payload = result.json
    voices = {v["id"]: v for v in payload["voices"]}
    ok(f"{len(voices)} voice(s) registered, default = {payload['default']}")
    for vid, v in voices.items():
        print(f"    {vid:<20} {v['source']:<12} {DIM}{v.get('path', '')}{RESET}")

    passed = True
    if "default" not in voices:
        fail("no 'default' voice — the checkpoint's built-in speaker is missing, "
             "so every request would need a reference clip")
        passed = False
    else:
        ok("built-in 'default' voice present (no reference clip required)")

    bad = client.post("/voices", {"id": "junk", "audio_base64": "!!!not base64!!!"})
    if bad.status == 400:
        ok("malformed reference upload rejected (400)")
    else:
        fail(f"malformed upload returned {bad.status}, expected 400")
        passed = False

    tiny = client.post("/voices", {"id": "tiny", "audio_base64": base64.b64encode(b"x" * 10).decode()})
    if tiny.status == 400:
        ok("undersized reference clip rejected (400)")
    else:
        warn(f"undersized clip returned {tiny.status}, expected 400")
        client.delete("/voices/tiny")
    return passed


def suite_english(client: Client) -> bool:
    head("ENGLISH — multilingual-v3, three intensities")
    cases = [
        ("en-neutral", "neutral (exag 0.5)",
         dict(exaggeration=0.5, cfg_weight=0.5,
              text="Your build finished in forty one seconds. All tests passed.")),
        ("en-intense", "high intensity (exag 0.9, cfg 0.3)",
         dict(exaggeration=0.9, cfg_weight=0.3,
              text="I found it! The race condition was in the event bus after all.")),
        ("en-subdued", "subdued (exag 0.3, cfg 0.7)",
         dict(exaggeration=0.3, cfg_weight=0.7,
              text="I could not recover the file. The last snapshot is from Tuesday.")),
    ]
    passed = True
    for name, label, body in cases:
        r = client.synth(model="multilingual-v3", language="en", **body)
        passed &= report(label, r, save(r, name))
    print(f"\n  {YELLOW}Listen{RESET}: the three must be audibly different in energy and pace.")
    return passed


def suite_hindi(client: Client) -> bool:
    head("HINDI — dedicated pack vs multilingual-v3")
    passed = True
    for model, name in (("hindi", "hi-pack"), ("multilingual-v3", "hi-v3")):
        r = client.synth(model=model, language="hi", text=HINDI_TEXT)
        passed &= report(f"{model} / Devanagari", r, save(r, name))

    # A model must refuse a language it does not have.
    bad = client.synth(model="hindi", language="en", text="This is English.")
    if bad.status == 400:
        ok("hindi pack rejects language=en (400) rather than mangling it")
    else:
        warn(f"hindi pack accepted language=en ({bad.status}) — expected 400")

    print(f"\n  {YELLOW}Listen to hi-pack vs hi-v3{RESET}: both must be intelligible Hindi,")
    print("  not English-accented transliteration. Pick the better one for the app.")
    return passed


def suite_directives(client: Client) -> bool:
    head("INLINE DIRECTIVES — numeric, because that is what Chatterbox accepts")
    passed = True

    multi = client.synth(
        model="multilingual-v3", language="en",
        text="(0.4) Hey, good to see you back. "
             "(0.6) I need to flag something first. "
             "(0.9) The migration touched production data. "
             "(0.35) I already took a snapshot, so nothing is lost.")
    passed &= report("four intensity shifts in one reply", multi, save(multi, "dir-four-shifts"))
    if multi.status == 200:
        if multi.headers.get("x-segments") == "4":
            ok("split into 4 segments, one per directive")
        else:
            fail(f"expected 4 segments, got {multi.headers.get('x-segments')}")
            passed = False

    # Verify the numbers actually reached the model, and were removed from speech.
    kv = client.synth(model="multilingual-v3", language="en", format="base64",
                      text="(exag=0.8, cfg=0.25) This should sound urgent.")
    if kv.status == 200:
        seg = kv.json["segments"][0]
        if seg["overrides"].get("exaggeration") == 0.8 and seg["overrides"].get("cfg_weight") == 0.25:
            ok("key=value directive applied verbatim to the model parameters")
        else:
            fail(f"directive not applied: {seg['overrides']}")
            passed = False
        if seg["text"] == "This should sound urgent.":
            ok("directive stripped from the spoken text")
        else:
            fail(f"spoken text wrong: {seg['text']!r}")
            passed = False
    else:
        fail(f"key=value directive request failed: {kv.status} {kv.text[:200]}")
        passed = False

    # SAFETY: prose in brackets must remain spoken, not silently deleted.
    prose = client.synth(
        model="multilingual-v3", language="en", format="base64",
        text="(0.5) The config lives in settings dot json (see the docs for the schema).")
    if prose.status == 200:
        spoken = prose.json["segments"][0]["text"]
        if "see the docs for the schema" in spoken:
            ok("prose parenthetical stayed in the spoken text")
        else:
            fail(f"prose aside was eaten as a directive: {spoken!r}")
            passed = False
    else:
        fail(f"prose safety request failed: {prose.status}")
        passed = False

    # Turbo-only tags must be stripped, not pronounced.
    tags = client.synth(model="multilingual-v3", language="en", format="base64",
                        text="Good morning [chuckle] shall we begin?")
    if tags.status == 200:
        if tags.json.get("stripped_tags") == ["chuckle"]:
            ok("paralinguistic tag stripped and reported (would otherwise be spoken)")
        else:
            fail(f"expected stripped_tags ['chuckle'], got {tags.json.get('stripped_tags')}")
            passed = False
        if "chuckle" not in tags.json["segments"][0]["text"]:
            ok("tag removed from the spoken text")
        else:
            fail("tag survived into the spoken text — it will be pronounced")
            passed = False
    else:
        fail(f"tag-stripping request failed: {tags.status}")
        passed = False

    verbatim = client.synth(model="multilingual-v3", language="en", format="base64",
                            directives=False, text="Call print(x) then return.")
    if verbatim.status == 200 and verbatim.json["segments"][0]["text"] == "Call print(x) then return.":
        ok("directives=false keeps parentheses in the spoken text")
    else:
        fail("directives=false did not preserve the literal parenthetical")
        passed = False

    empty = client.synth(model="multilingual-v3", language="en", text="(0.8)")
    if empty.status == 400:
        ok("directive-only text rejected (400) instead of emitting empty audio")
    else:
        warn(f"directive-only text returned {empty.status}, expected 400")
    return passed


def suite_transport(client: Client) -> bool:
    head("TRANSPORT — Opus vs WAV, the failure mode that killed the last attempt")
    text = ("I finished the refactor and all forty two tests pass, "
            "but the build is still a little slow.")
    runs = 3
    print(f"{'format':<8} {'bytes':>8} {'audio':>7} {'synth':>7} {'enc':>5} "
          f"{'wall p50':>9} {'transport':>10} {'KB/s':>7}")
    print("-" * 70)

    stats: dict[str, dict[str, float]] = {}
    passed = True
    for fmt in ("wav", "opus"):
        walls, transports, sizes = [], [], []
        last: Result | None = None
        for _ in range(runs):
            r = client.synth(text=text, model="multilingual-v3", language="en", format=fmt)
            if r.status != 200:
                fail(f"{fmt}: HTTP {r.status} {r.text[:200]}")
                passed = False
                break
            walls.append(r.wall_ms)
            transports.append(r.transport_ms)
            sizes.append(r.size)
            last = r
        if not walls or last is None:
            continue
        wall_p50 = statistics.median(walls)
        transport_p50 = statistics.median(transports)
        size_p50 = statistics.median(sizes)
        throughput = (size_p50 / 1024) / (transport_p50 / 1000) if transport_p50 else 0
        stats[last.headers.get("x-format", fmt)] = {
            "bytes": size_p50, "transport": transport_p50, "wall": wall_p50,
        }
        print(f"{last.headers.get('x-format', fmt):<8} {size_p50:>8.0f} {last.audio_ms:>7} "
              f"{last.synth_ms:>7} {last.encode_ms:>5} {wall_p50:>9.0f} "
              f"{transport_p50:>9.0f}ms {throughput:>7.0f}")
        save(last, f"transport-{fmt}")

    if "opus" in stats and "wav" in stats:
        size_ratio = stats["wav"]["bytes"] / max(stats["opus"]["bytes"], 1)
        print(f"\n  Opus is {size_ratio:.1f}x smaller than WAV "
              f"({stats['wav']['bytes']/1024:.0f} KB → {stats['opus']['bytes']/1024:.0f} KB)")
        saved_ms = stats["wav"]["transport"] - stats["opus"]["transport"]
        if size_ratio >= 4:
            ok(f"payload reduction confirmed; transport saved ~{saved_ms:.0f}ms per clip")
        else:
            warn(f"expected >=4x smaller, got {size_ratio:.1f}x — check the Opus bitrate")
        if stats["opus"]["transport"] > 800:
            warn(f"Opus transport is still {stats['opus']['transport']:.0f}ms — the tunnel "
                 "itself is the bottleneck. Try the cloudflared variant in Cell 4.")
        else:
            ok(f"Opus transport is {stats['opus']['transport']:.0f}ms — off the critical path")
    elif "opus" not in stats:
        fail("server never returned Opus — no encoder available, so transport stays ~12x larger")
        passed = False
    return passed


def suite_bench(client: Client) -> bool:
    head("BENCHMARK — RTF vs the local Kokoro baseline")
    cases = [
        ("short  (32c)", "Done. Everything looks good.", "en", "multilingual-v3"),
        ("medium (98c)", "I finished the refactor and all forty two tests pass, "
                         "but the build is still a little slow.", "en", "multilingual-v3"),
        ("long  (240c)", "The orchestrator now streams tool results incrementally, which means "
                         "the first sentence of a reply reaches the speaker roughly nine hundred "
                         "milliseconds sooner than before, and long replies no longer stall "
                         "while the model finishes thinking.", "en", "multilingual-v3"),
        ("hindi  (52c)", HINDI_TEXT, "hi", "hindi"),
    ]
    runs = 3
    print(f"{'case':<15} {'model':<16} {'audio':>7} {'synth p50':>10} {'wall p50':>9} "
          f"{'RTF gpu':>8} {'RTF wall':>9}")
    print("-" * 80)

    wall_rtfs: list[float] = []
    passed = True
    for label, text, lang, model in cases:
        walls, synths, audio_ms = [], [], 0
        for _ in range(runs):
            r = client.synth(text=text, model=model, language=lang)
            if r.status != 200:
                fail(f"{label}: HTTP {r.status} {r.text[:160]}")
                passed = False
                break
            walls.append(r.wall_ms)
            synths.append(r.synth_ms)
            audio_ms = r.audio_ms
        if not walls or not audio_ms:
            continue
        wall_p50, synth_p50 = statistics.median(walls), statistics.median(synths)
        rtf_gpu, rtf_wall = synth_p50 / audio_ms, wall_p50 / audio_ms
        wall_rtfs.append(rtf_wall)
        print(f"{label:<15} {model:<16} {audio_ms:>6}ms {synth_p50:>9.0f}ms "
              f"{wall_p50:>8.0f}ms {rtf_gpu:>8.2f} {rtf_wall:>9.2f}")

    if wall_rtfs:
        median_rtf = statistics.median(wall_rtfs)
        print(f"\n  median wall-clock RTF   {median_rtf:.2f}")
        print(f"  Kokoro local baseline   {KOKORO_BASELINE_RTF:.2f}  (CPU, in-process)")
        if median_rtf < KOKORO_BASELINE_RTF:
            ok(f"beats the incumbent by {KOKORO_BASELINE_RTF / median_rtf:.1f}x")
        elif median_rtf < 1.0:
            warn(f"slower than Kokoro ({median_rtf:.2f} vs {KOKORO_BASELINE_RTF:.2f}) but under "
                 "realtime — usable; the win is Hindi quality, cloning and emotion, not speed")
        else:
            fail(f"RTF {median_rtf:.2f} exceeds realtime — synthesis is slower than playback, "
                 "so long replies fall behind and the mic gate stalls")
            passed = False
    return passed


def suite_stream(client: Client) -> bool:
    head("ISLAND-MODE SIMULATION — time to FIRST audio is what the user feels")
    print("Codexa splits the reply at sentence boundaries and generates two ahead")
    print("(LOOKAHEAD=2). The server holds a per-model lock, so two concurrent")
    print("requests to the SAME model serialise rather than overlap.\n")

    reply = [
        "Good morning.",
        "I went through the overnight run while you were away.",
        "Two of the integration tests are failing, both in the payment path.",
        "The cause looks like a stale fixture rather than a real regression.",
        "I can have it fixed before standup if you want me to start now.",
    ]

    started = time.perf_counter()
    ready_at: list[float] = []
    audio_total = 0
    failures = 0

    def one(item: tuple[int, str]) -> tuple[int, Result]:
        index, text = item
        return index, client.synth(text=text, model="multilingual-v3", language="en")

    with ThreadPoolExecutor(max_workers=2) as pool:
        for index, result in pool.map(one, enumerate(reply)):
            elapsed = (time.perf_counter() - started) * 1000
            if result.status != 200:
                fail(f"sentence {index + 1}: HTTP {result.status} {result.text[:160]}")
                failures += 1
                continue
            ready_at.append(elapsed)
            audio_total += result.audio_ms
            save(result, f"stream-{index + 1}")
            print(f"    sentence {index + 1}: ready at {elapsed:>7.0f}ms  "
                  f"({result.audio_ms}ms audio, synth {result.synth_ms}ms, "
                  f"{result.size / 1024:.1f} KB)")

    total_ms = (time.perf_counter() - started) * 1000
    if not ready_at:
        fail("no sentence synthesized")
        return False

    ttfa = min(ready_at)
    print()
    print(f"  time to first audio    {ttfa:>7.0f}ms   <-- perceived lag")
    print(f"  all sentences ready    {total_ms:>7.0f}ms")
    print(f"  total audio produced   {audio_total:>7}ms")
    headroom = audio_total - total_ms
    print(f"  playback headroom      {headroom:>7.0f}ms "
          f"({'ahead of playback' if headroom > 0 else 'BEHIND playback'})")

    passed = failures == 0
    if ttfa < RESPONSIVE_MS:
        ok(f"first clip in {ttfa:.0f}ms — feels responsive")
    elif ttfa < TOLERABLE_MS:
        warn(f"first clip in {ttfa:.0f}ms — a noticeable pause after the user stops talking")
    else:
        fail(f"first clip in {ttfa:.0f}ms — too slow for hands-free conversation")
        passed = False

    if headroom <= 0:
        fail("synthesis is slower than playback in aggregate — the queue falls behind "
             "on long replies and the mic gate stalls")
        passed = False
    else:
        ok(f"generation stays {headroom:.0f}ms ahead of playback across the reply")
    return passed


def suite_stt(client: Client) -> bool:
    head("STT — GPU speech-to-text round-trip (synthesize a line, transcribe it back)")
    health = client.get("/health")
    if health.status != 200:
        fail(f"/health returned {health.status}: {health.text[:200]}")
        return False
    stt = health.json.get("stt", {})
    if not stt.get("enabled"):
        warn("STT is disabled on the server (CHATTERBOX_STT=0) — skipping")
        return True
    if not stt.get("ready"):
        fail(f"STT not ready: {stt.get('error') or stt.get('detail')}")
        return False
    ok(f"STT ready — {stt.get('model')} on {stt.get('device')} "
       f"(load {stt.get('load_ms', 0) / 1000:.1f}s, warm {stt.get('warm_ms', 0) / 1000:.1f}s)")

    # Round-trip: TTS a known sentence to WAV, then feed it back to STT. Not a
    # bit-exact assertion (TTS↔STT always drifts a little) — it proves the route
    # works end to end and lets you judge the transcript by eye.
    passed = True
    cases = [
        ("english", "en", "multilingual-v3",
         "The build finished and all tests passed.", ["build", "test", "pass"]),
        ("hindi", "hi", "hindi", HINDI_TEXT, []),
    ]
    for label, lang, model, text, expect in cases:
        syn = client.synth(text=text, model=model, language=lang, format="wav")
        if syn.status != 200:
            fail(f"{label}: synth failed {syn.status} {syn.text[:160]}")
            passed = False
            continue
        started = time.perf_counter()
        tr = client.post("/transcribe",
                         {"audio_base64": base64.b64encode(syn.body).decode(), "language": lang})
        wall = int((time.perf_counter() - started) * 1000)
        if tr.status != 200:
            fail(f"{label}: /transcribe {tr.status} {tr.text[:200]}")
            passed = False
            continue
        body = tr.json
        heard = (body.get("text") or "").strip()
        print(f"{GREEN}✓{RESET} {label}: heard {heard!r}")
        print(f"    stt {body.get('stt_ms', '?')}ms | wall {wall}ms | rtf {body.get('rtf')} "
              f"| lang {body.get('language')} ({body.get('language_probability', 0):.2f})")
        if expect:
            lowered = heard.lower()
            missing = [w for w in expect if w not in lowered]
            if missing:
                warn(f"transcript missing expected words {missing} — TTS↔STT drift, judge by ear")
            else:
                ok(f"{label}: transcript contains the expected words")
        elif not heard:
            warn(f"{label}: empty transcript")

    # A malformed request must be a clean 400, not a 500.
    bad = client.post("/transcribe", {"audio_base64": "!!!not base64!!!"})
    if bad.status == 400:
        ok("malformed audio rejected (400)")
    else:
        fail(f"malformed audio returned {bad.status}, expected 400")
        passed = False
    return passed


SUITES = {
    "health": suite_health,
    "auth": suite_auth,
    "models": suite_models,
    "voices": suite_voices,
    "english": suite_english,
    "hindi": suite_hindi,
    "directives": suite_directives,
    "transport": suite_transport,
    "bench": suite_bench,
    "stream": suite_stream,
    "stt": suite_stt,
}


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify the Kaggle Chatterbox TTS server from this machine.")
    parser.add_argument("--url", required=True, help="tunnel URL from Kaggle Cell 4")
    parser.add_argument("--token", required=True, help="bearer token from Kaggle Cell 4")
    parser.add_argument("--suite", default="all", choices=["all", *SUITES],
                        help="which suite to run (default: all)")
    parser.add_argument("--timeout", type=int, default=300, help="per-request timeout, seconds")
    args = parser.parse_args()

    client = Client(args.url, args.token, args.timeout)
    print(f"target {args.url}")
    print(f"output {OUT_DIR}")

    chosen = list(SUITES) if args.suite == "all" else [args.suite]

    # Health gates the rest: running generation against a still-loading server
    # produces a wall of 503s that says nothing useful.
    if "health" in chosen and not suite_health(client):
        print(f"\n{RED}health check failed — not running the remaining suites.{RESET}")
        print("Check the Kaggle notebook output, then re-run once /health reports ready.")
        return 1
    chosen = [name for name in chosen if name != "health"]

    results: dict[str, bool] = {}
    for name in chosen:
        try:
            results[name] = SUITES[name](client)
        except KeyboardInterrupt:
            print("\ninterrupted")
            return 130
        except Exception as err:  # noqa: BLE001 — one bad suite must not hide the rest
            fail(f"suite {name} raised {type(err).__name__}: {err}")
            results[name] = False

    head("SUMMARY")
    for name, passed in results.items():
        print(f"  {'PASS' if passed else 'FAIL'}  {name}")
    if OUT_DIR.exists():
        clips = sorted(list(OUT_DIR.glob("*.ogg")) + list(OUT_DIR.glob("*.wav")))
        print(f"\n  {len(clips)} clips in {OUT_DIR} — listen before trusting the numbers.")
        print(f"  {DIM}e.g. ffplay -autoexit -nodisp {OUT_DIR}/dir-four-shifts.ogg{RESET}")

    failed = [n for n, p in results.items() if not p]
    if failed:
        print(f"\n{RED}{len(failed)} suite(s) failed: {', '.join(failed)}{RESET}")
        return 1
    print(f"\n{GREEN}all suites passed{RESET}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

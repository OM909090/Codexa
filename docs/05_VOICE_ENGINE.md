# Voice Engine — Comprehensive Architecture Documentation

> Complete documentary of the local-first voice pipeline: STT → process → TTS → playback, covering all plugins, runtime internals, wake word detection, caching, emotion analysis, and Python worker management.

---

## Table of Contents

1. [High-Level Architecture](#1-high-level-architecture)
2. [VoiceEngine — The Orchestrator](#2-voiceengine--the-orchestrator)
3. [Speech-to-Text (STT)](#3-speech-to-text-stt)
4. [Wake Word Engine](#4-wake-word-engine)
5. [Transcript Guards](#5-transcript-guards)
6. [Audio Payload Validation](#6-audio-payload-validation)
7. [Voice Runtime](#7-voice-runtime)
8. [Sentence Splitter](#8-sentence-splitter)
9. [Audio Cache](#9-audio-cache)
10. [Emotion Analyzer](#10-emotion-analyzer)
11. [Runtime Types](#11-runtime-types)
12. [Text Sanitization](#12-text-sanitization)
13. [Plugin System](#13-plugin-system)
14. [PythonWorkerPlugin — Base Class](#14-pythonworkerplugin--base-class)
15. [KittenPlugin](#15-kittenplugin)
16. [KokoroPlugin](#16-kokoroplugin)
17. [PiperPlugin](#17-piperplugin)
18. [Python Runtime](#18-python-runtime)
19. [Worker Prelude (Parent Watchdog)](#19-worker-prelude-parent-watchdog)
20. [Data Flow Diagrams](#20-data-flow-diagrams)
21. [Constants and Configuration](#21-constants-and-configuration)

---

## 1. High-Level Architecture

The voice engine is a **fully local, offline, model-agnostic** pipeline. No cloud APIs are involved. The architecture follows a strict layering:

```
Microphone → [renderer VAD] → base64 webm/wav
    ↓
VoiceEngine.ingestAudio() / ingestWavFile()
    ↓
SpeechToText (faster-whisper persistent worker)
    ↓
Transcript Guards (noise/hallucination filter)
    ↓
VoiceEngine routing (reflex commands / island mode / agent turn)
    ↓
ChatService.start() → Agent streams text
    ↓
VoiceRuntime.speak()
    ↓
Sentence Splitter → Emotion Analyzer → Queue → Scheduler
    ↓
Cache → TTS Plugin (Kokoro / Piper / Kitten) → WAV
    ↓
voice:audio event → renderer speaker → playback
```

**Key design principles:**
- **Persistent workers**: Every Python model loads once, answers requests over stdin/stdout JSON. No per-utterance model loading.
- **Graceful degradation**: Missing STT/TTS falls back to alternatives; the app never crashes.
- **Barge-in**: A single `interrupt()` call atomically flushes TTS queue, cancels in-flight synthesis, and tells the renderer to drop its audio queue.
- **Island mode**: Hands-free continuous listening with wake word queue, cross-utterance aggregation, and follow-up windows.

---

## 2. VoiceEngine — The Orchestrator

**File:** `src/main/voice/VoiceEngine.ts` (1273 lines)

### Purpose

The central orchestrator that owns the entire voice lifecycle: microphone capture → STT → agent routing → TTS → playback → follow-up. It implements `IVoiceEngine` and coordinates between the renderer (mic/audio), STT, TTS runtime, agent (ChatService), and event bus.

### Imports

```typescript
import { rm } from 'node:fs/promises'
import { createLogger } from '@shared/logger'
import type { VoiceState, AgentEvent, AgentControl, WorkspaceId, VoiceOption, VoiceEngineInfo, SubAgentStatus } from '@shared/types'
import type { IChatService, IConfigService, IEventBus, IVoiceEngine } from '../contracts'
import { PluginRegistry } from './plugins/PluginRegistry'
import { VoiceRuntime } from './runtime/VoiceRuntime'
import type { SpeakOptions } from './runtime/types'
import { transcribe as sttTranscribe, transcribeWav, disposeStt, warmupStt } from './stt/SpeechToText'
import { isNoiseTranscript } from './transcriptGuards'
import { emitChannelHealth } from '../core/channelHealth'
import { changedUnder } from '../core/settingsDiagnostics'
```

### Constants

| Constant | Value | Purpose |
|---|---|---|
| `VOICE_WORKSPACE` | `'assistant'` | Fixed workspace id for all voice turns |
| `VOICE_CONVERSATION` | `'voice'` | Permanent conversation key — gives voice a single continuous brain with durable memory, resumed across restarts |
| `MIN_SPEAK_CHARS` | `2` | Minimum chars of a completed sentence before it's spoken standalone |
| `MAX_FINAL_STT_QUEUE` | `8` | Max queued final STT clips; excess is dropped with a warning |
| `REFLEX_STOP` | `/^(stop\|stop it\|cancel\|quiet\|shut up\|...)$/` | Regex matching local reflex commands (no LLM round-trip) |
| `FOLLOWUP_ECHO_COOLDOWN_MS` | `350` | Delay before opening follow-up mic after audio drains (echo tail) |
| `PLAYBACK_DRAIN_SAFETY_MS` | `8000` | Safety backstop if renderer never reports playback-idle |
| `ISLAND_WELCOME_PROMPT` | System cue string | Hidden prompt to make the agent greet naturally on island entry |
| `ECHO_WINDOW_MS` | `15_000` | How long a spoken line stays in the echo-guard window |

### Constructor

```typescript
constructor(
  private readonly bus: IEventBus,
  private readonly chat: IChatService,
  private readonly config: IConfigService
)
```

Initializes:
- `VoiceRuntime` with `PluginRegistry` and hooks (`onClipEmitted`, `onPlaybackEmitted`, `onSynthUnavailable`)
- Event listeners: `agent:event`, `agent:control`, `settings:changed`, `voice:say`
- STT warmup if voice is enabled

### State Properties

| Property | Type | Purpose |
|---|---|---|
| `current` | `VoiceState` | Current engine state (`idle`, `listening`, `processing`, `speaking`) |
| `speakTaskId` | `string \| null` | Task id whose narration is being spoken |
| `spokenLen` | `number` | How many chars of the task's text have been spoken |
| `streamBuf` | `Map<string, string>` | Per-task live text buffer (cleared on done) |
| `registry` | `PluginRegistry` | TTS plugin registry |
| `runtime` | `VoiceRuntime` | Model-agnostic TTS runtime |
| `narratedSub` | `Set<string>` | Deduplication set for subagent narration (`${id}:${status}`) |
| `sttBusy` | `boolean` | Whether an STT transcription is in flight |
| `sttEpoch` | `number` | Monotonic epoch bumped by `stop()`/`bargeIn()` — stale STT results are dropped |
| `interimBusy` | `boolean` | Whether an interim (live-caption) STT is in flight |
| `recentSpoken` | `Array<{norm, at}>` | Rolling record of recently spoken lines (echo guard) |
| `voiceTaskId` | `string \| null` | In-flight voice turn task id |
| `followUpTimer` | `ReturnType<typeof setTimeout>` | Follow-up window timer |
| `emittedForTurn` | `boolean` | Whether any TTS audio was emitted this turn |
| `awaitingDrain` | `boolean` | Holding follow-up until renderer reports TTS queue drained |
| `playbackIdle` | `boolean` | Renderer playback-silence latch |
| `drainSafetyTimer` | `ReturnType<typeof setTimeout>` | Backstop timer for drain signal |
| `followUpToken` | `number` | Bumped to invalidate late drain/cooldown callbacks |
| `agentActive` | `boolean` | True during agent desktop control — suppresses follow-up |
| `islandMode` | `boolean` | Island continuous wake-word mode |
| `wakeQueue` | `string[]` | Buffered overheard utterances awaiting wake word |
| `aggregateBuf` | `string[]` | Cross-utterance aggregation buffer |
| `aggregateTimer` | `ReturnType<typeof setTimeout>` | Debounce timer for aggregation |
| `keepListenTimer` | `ReturnType<typeof setTimeout>` | "Keep listening" idle timer |
| `sayMode` | `boolean` | Current turn speaks via `say` tool |
| `sayToolUsed` | `boolean` | Whether `say` tool was used this turn |
| `_sttRateWindow` | `{start, count}` | Rate limiting window for STT (20/min) |
| `finalSttTail` | `Promise<void>` | Serializes final STT transcriptions |
| `finalSttQueued` | `number` | Count of queued final STT clips |

### Core Methods

#### `start(): Promise<void>`
Opens the mic. Guards on master switch. Warms up STT. Sets state to `listening`. Emits channel health.

#### `stop(): Promise<void>`
Full teardown: clears island mode, bumps `sttEpoch` (neutralizes in-flight STT), drops wake queue, cancels aggregate/keep-listen/follow-up timers, cancels voice agent task, flushes speech, sets idle, emits channel health + UI notice.

#### `dispose(): Promise<void>`
Calls `stop()` then releases persistent TTS + STT model processes via `runtime.dispose()` and `disposeStt()`.

#### `ingestAudio(audioBase64: string): Promise<void>`
The primary audio ingestion path (renderer VAD clips):
1. Queue gating (max 8 concurrent)
2. Epoch check (drops stale clips from before a stop/barge-in)
3. Size limit (10 MiB base64)
4. Waits for `sttBusy` to clear (with timeout)
5. Rate limiting (20/min)
6. Calls `sttTranscribe()` → gets transcript
7. Epoch re-check after async STT
8. Reflex command check (stop/cancel)
9. Echo self-capture guard
10. Island mode → aggregate utterance
11. Non-island → noise filter → address check → `startVoiceTurn()`

#### `ingestWavFile(wavPath: string): Promise<void>`
Wake-word / hands-free path for locally-captured 16 kHz WAV files. Guards: enabled, not island mode, not agent-active, not sttBusy. Transcribes via `transcribeWav()`, deletes WAV, routes same as `ingestAudio()`.

#### `ingestInterim(audioBase64: string): Promise<void>`
Live captions for mid-utterance partial clips. Best-effort and island-only. Uses a tighter timeout (15s). Never starts an agent turn — emits as caption only.

#### `bargeIn(): void`
Island barge-in: cuts reply + agent turn, returns to listening. Bumps `sttEpoch` to invalidate in-flight transcriptions. Does NOT tear down island mode.

#### `enterIslandMode(): void`
Enters hands-free continuous listening:
1. Guards on enabled + not already island
2. Warms up STT
3. Opens permanent voice session in frontend
4. Optionally starts welcome turn
5. Enters continuous listening

#### `state(): VoiceState`
Returns a copy of the current state.

#### `listVoices(): VoiceOption[]`
Returns selectable TTS voices for the active engine.

#### `catalog(): Promise<VoiceEngineInfo[]>`
Full runtime discovery of installed engines + voices.

#### `preview(voice: string): Promise<string | null>`
Synthesizes a demo line in the selected voice for Settings preview. Returns a data-URL.

### Private Methods

#### `startVoiceTurn(prompt, opts): Promise<void>`
All voice entry points route through here. Cancels any previous voice task, calls `chat.start()` with `VOICE_WORKSPACE` and `VOICE_CONVERSATION`, stores `voiceTaskId`, calls `beginSpeaking()`.

#### `onAgentEvent(ev: AgentEvent): void`
Handles agent events:
- `text_delta`: Buffers text per task; calls `flushSentences()` for live TTS (unless say-mode)
- `subagent`: Narrates subagent lifecycle transitions
- `done`/`error`: Calls `finishSpeaking()`, clears voice task, cleans up

#### `beginSpeaking(taskId): void`
Marks a task as the one to narrate. Flushes any previous reply's audio. Cancels follow-up. Calls `flushSentences()` on already-streamed text.

#### `finishSpeaking(taskId): void`
End-of-turn: flushes trailing text, clears state, arms follow-up or island listening. Uses drain-gated resume if audio was emitted.

#### `flushSentences(buf, final): void`
Speaks whole sentences from the buffer as soon as they complete:
- `final=false`: Greedy match up to the last sentence terminator
- `final=true`: Flushes whatever remains

#### `enqueueSpeak(text): void`
Single choke point for all TTS. Guards on master switch. Records spoken text for echo guard. Sets `speaking` state. Hands to `runtime.speak()`.

#### `handleReflex(transcript): boolean`
Local reflex commands (no LLM): matches against `REFLEX_STOP` regex. Flushes speech, cancels voice task, returns to listening (island) or idle.

#### `flushSpeech(): void`
Atomic barge-in: calls `runtime.interrupt()`, clears stream buffer, spoken cursor, follow-up, aggregation.

#### `isSelfEcho(transcript): boolean`
Echo self-capture guard: compares transcript against `recentSpoken` using normalized inclusion check and token overlap (≥60% overlap = echo).

#### `rememberSpoken(text): void`
Records a line before speaking so echo guard can recognize it. Keeps a 15s rolling window, max 12 entries.

#### `isAddressed(transcript): boolean`
In continuous-listen mode, checks if the configured assistant name appears in the transcript. Push-to-talk always returns true.

#### `onAgentControl(c: AgentControl): void`
Desktop control narration: when agent seizes desktop, speaks its narration. Suppresses follow-up autoCapture.

#### `narrateSubAgent(id, role, status, error): void`
Speaks concise, deduped lines for subagent lifecycle: "X activated", "X completed", "X failed". Only meaningful transitions (not every heartbeat).

#### `armFollowUp(): void`
After a voice reply, opens a short hands-free window for the user to continue (no wake word). Gated on `voice.followUp` and suppressed during agent desktop-control.

#### `armResumeAfterDrain(): void`
Holds follow-up until the renderer reports its TTS queue drained. Safety timer arms at 8s. Fast path if `playbackIdle` is already true.

#### `onPlaybackIdle(): void`
Renderer callback: latches silence, clears drain state, arms resume after 350ms echo-tail cooldown.

#### `cancelFollowUp(): void`
Cancels pending follow-up window + drain-gated arming. Increments `followUpToken`.

#### `aggregateUtterance(clean): void`
Island mode turn-taking: holds utterances and combines them within `voice.aggregateMs`. Shows live caption. Resets keep-listen and aggregate timers.

#### `armAggregateTimer(): void`
Arms the aggregation-window timer (minimum 250ms). Flushes combined buffer as one agent turn when the user pauses.

#### `resumeAfterReply(): void`
Dispatches to `enterListening()` (island) or `armFollowUp()` (non-island).

### Helper Functions (module-level)

#### `truncateSpoken(s: string): string`
Clips narrated error text to 80 chars.

#### `normalizeForEcho(s: string): string`
Lowercase, de-punctuated, single-spaced normalization for echo comparison.

#### `tokenOverlap(a, b): number`
Fraction of the smaller token set shared by both strings (0–1).

#### `shouldSpeakTrailingReply(input): boolean`
Decides whether trailing reply text should be spoken when a turn finishes. In say-mode, only speaks if `say` was never used (safety net).

---

## 3. Speech-to-Text (STT)

**File:** `src/main/voice/stt/SpeechToText.ts` (415 lines)

### Purpose

Local, offline, **persistent** STT. The worker loads `faster-whisper` once and answers requests over stdin/stdout JSON. This avoids the old design's per-utterance model load (seconds of latency) that pegged the CPU in continuous-listen mode.

### Imports

```typescript
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { writeFile, readFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { python, voiceEnv } from '../plugins/pythonRuntime'
import { PARENT_WATCHDOG } from '../plugins/workerPrelude'
```

### STT Worker Script (Embedded Python)

The worker is an inline Python script that:
1. Imports `faster_whisper.WhisperModel`
2. Caches models by name (loads once per model)
3. Caps CPU threads to 4 (prevents pegging all cores)
4. Reads newline-delimited JSON from stdin
5. For each request: loads model (or uses cache), runs transcription with VAD filter, emits result

**Key transcription parameters:**
- `beam_size=1` (fast)
- `condition_on_previous_text=False` (no hallucination loops)
- `no_speech_threshold=0.6` + `log_prob_threshold=-1.0` (silence rejection)
- `vad_filter=True` with `min_silence_duration_ms=500` (Silero VAD strips non-speech before decoding)
- Fallback: retries without VAD if onnxruntime is unavailable

**Segment filtering:** Drops segments where `no_speech_prob >= 0.6` AND `avg_logprob < -1.0`.

### Class: `WhisperWorker`

#### Properties

| Property | Type | Purpose |
|---|---|---|
| `proc` | `ChildProcessWithoutNullStreams \| null` | The Python worker process |
| `readyPromise` | `Promise<boolean> \| null` | Latch for first ready |
| `pending` | `Map<string, {resolve, timer}>` | In-flight transcription requests |
| `stdoutBuf` | `string` | Line buffer for stdout JSON |
| `stderrTail` | `string` | Last 4KB of stderr |
| `unavailable` | `boolean` | Permanently failed flag |
| `dir` | `string \| null` | Temp dir for worker script |

#### `transcribe(wav, model, timeoutMs): Promise<string | null>`
Transcribes a 16 kHz mono WAV. Sends JSON request to worker stdin, awaits response with timeout. On timeout: kills worker, resolves null.

#### `warmup(model, timeoutMs): Promise<boolean>`
Preloads the model before the first utterance. Sends `{cmd: "warmup"}` to worker.

#### `dispose(): Promise<void>`
Sends quit command, kills process, rejects all pending, cleans up temp dir.

#### `spawn(): Promise<boolean>`
Locates Python, writes worker script to temp dir, spawns process, awaits ready signal.

#### `awaitReady(proc): Promise<boolean>`
Waits for `{"ready": true}` from worker stdout. Handles: ready timeout (90s, kills but doesn't latch unavailable), process errors, exit codes.

#### `onLine(line, done): void`
Parses JSON from stdout, dispatches ready signals and transcription responses.

#### `kill(): void`
Force-kills worker, detaches all listeners, rejects pending requests.

### Module-Level Functions

#### `getWorker(): WhisperWorker`
Singleton accessor for the persistent worker.

#### `transcribe(audioBase64, model, timeoutMs): Promise<string>`
Main entry: writes base64 to temp file, runs ffmpeg to normalize to 16 kHz mono WAV, delegates to `transcribeWavIn()`, cleans up.

#### `transcribeWav(wavPath, model, timeoutMs): Promise<string>`
Transcribes an existing WAV (e.g., from wake worker). Tries worker first, falls back to CLI.

#### `warmupStt(model, timeoutMs): Promise<boolean>`
Preloads the model. Called by VoiceEngine on startup and settings change.

#### `disposeStt(): Promise<void>`
Releases the persistent whisper worker.

#### `transcribeWavIn(wav, dir, outStem, model, timeoutMs): Promise<string>`
Tries worker, falls back to CLI.

#### `cliFallback(wav, dir, outStem, model, timeoutMs): Promise<string>`
Tries `whisper-cli` (whisper.cpp) then `whisper` (OpenAI CLI) as one-shot fallbacks.

#### `exec(cmd, args, timeout): Promise<string>`
Runs a command with timeout and 32MB buffer, using `voiceEnv()`.

### Audio Format Pipeline

```
base64 webm → writeFile → ffmpeg (-ar 16000 -ac 1) → 16kHz mono WAV → faster-whisper → text
```

---

## 4. Wake Word Engine

**File:** `src/main/voice/WakeWordEngine.ts` (376 lines)

### Purpose

Fully offline "Hey Jarvis" wake word detection + hands-free command capture. A persistent Python worker uses `openWakeWord` with a bundled ONNX model. No cloud, no API, no limits.

### Interface: `WakeWordHandlers`

```typescript
interface WakeWordHandlers {
  onWake: () => void           // Fired on wake word detection
  onUtterance: (wavPath: string) => void  // Fired with path to captured WAV
}
```

### Worker Script (Embedded Python)

The worker:
1. Starts a daemon thread that polls stdin EOF → exits immediately (parent-death watchdog)
2. Imports: `numpy`, `sounddevice`, `soundfile`, `openwakeword`
3. Loads `hey_jarvis_v0.1.onnx` model
4. Opens default mic via `sounddevice.RawInputStream` (16 kHz, int16, mono, 80ms chunks)
5. Main loop: reads frames → predicts wake word score → on detection, records until trailing silence or max duration → writes WAV → emits path

**Constants:**

| Constant | Env Var | Default | Purpose |
|---|---|---|---|
| `SR` | — | `16000` | Sample rate |
| `CHUNK` | — | `1280` | 80ms at 16kHz |
| `THRESHOLD` | `CODEXA_WAKE_THRESHOLD` | `0.5` | Wake word confidence threshold |
| `SILENCE_MS` | `CODEXA_WAKE_SILENCE_MS` | `900` | Trailing silence to end capture |
| `MAX_UTTER_MS` | `CODEXA_WAKE_MAX_MS` | `12000` | Max utterance duration |
| `SPEECH_RMS` | `CODEXA_WAKE_SPEECH_RMS` | `500` | RMS energy threshold for speech detection |

**Recording logic:**
- After wake detection: accumulates frames, tracks speech/silence via RMS energy
- Done when: (started_speech AND silence ≥ 900ms) OR utterance ≥ 12s
- Ignores captures shorter than 250ms or without speech
- Writes 16 kHz mono WAV to temp dir

### Class: `WakeWordEngine`

#### Constructor

```typescript
constructor(private readonly handlers: WakeWordHandlers)
```

#### Properties

| Property | Type | Purpose |
|---|---|---|
| `proc` | `ChildProcessWithoutNullStreams \| null` | Worker process |
| `stdoutBuf` | `string` | Line buffer |
| `stderrTail` | `string` | Last 4KB of stderr |
| `starting` | `boolean` | Prevents concurrent starts |
| `unavailable` | `boolean` | Permanently failed flag |
| `workDir` | `string \| null` | Temp dir for worker script |

#### `running: boolean` (getter)
True when the worker process is alive.

#### `start(): Promise<void>`
Idempotent. Locates Python, writes worker script, spawns. Code 5 (PortAudio open failure) is transient and retried; code 6 (no capture device) is permanent.

#### `stop(): Promise<void>`
SIGTERM first, SIGKILL after 1.5s if still alive. Cleans up work dir.

#### `dispose(): Promise<void>`
Calls `stop()`.

#### `spawnWorker(py, scriptPath): void`
Spawns Python, parses stdout JSON events:
- `ready`: logs listening
- `wake`: calls `handlers.onWake()`
- `utterance`: calls `handlers.onUtterance(wavPath)`

#### `python(): Promise<string | null>`
Locates Python: prefers `~/.config/codexa/venv/bin/python`, then `$CODEXA_PYTHON`. Caches result.

### Standalone `voiceEnv()` Function

Local copy (no coupling to TTS layer):
- Augments PATH with `/usr/local/bin`, `/opt/homebrew/bin`, `~/.local/bin`
- Scrubs secret env vars
- Disables HF telemetry/progress bars, tokenizer parallelism

---

## 5. Transcript Guards

**File:** `src/main/voice/transcriptGuards.ts` (76 lines)

### Purpose

Filters Whisper hallucinations and noise transcripts. Conservative — only drops empty/filler snippets and assistant-like chatter.

### Constants

#### `STT_NOISE: Set<string>`
41 entries of common Whisper hallucinations on silence/echo:
```
you, thank you, thanks, thanks for watching, please subscribe, bye, okay, mm, mhm,
hmm, uh, um, ah, so, the, a, i, yeah, yes, no, oh, you know, silence, blank audio,
music, music playing, ...
```

#### `ASSISTANT_HALLUCINATION_PATTERNS: RegExp[]`
7 patterns matching assistant-like phrases Whisper generates from noise:
```
/\bi'?m here\b.*\b(listening|if you need|what do you need)\b/
/\bwhat do you need\b/
/\bgoing to go ahead and do this\b/
/\bready when you\b.*\b(call|need)\b/
...
```

### Functions

#### `normalizeTranscript(text): string`
Lowercase, strip non-alphanumeric (except apostrophe/space), collapse whitespace, trim.

#### `isNoiseTranscript(text): boolean`
Returns true if:
- Normalized text is empty
- Exact match in `STT_NOISE` set
- Length ≤ 2 characters
- Matches any `ASSISTANT_HALLUCINATION_PATTERNS`

#### `shouldQueueIslandTranscript(text, opts): boolean`
Decision helper for island mode queuing:
- Returns false if wake word is active
- Returns false if continuous listen is off
- Otherwise returns `!isNoiseTranscript(text)`

---

## 6. Audio Payload Validation

**File:** `src/main/voice/audioPayload.ts` (28 lines)

### Purpose

Validates and normalizes microphone audio crossing the renderer → main IPC boundary. Accepts both raw base64 and data-URL format.

### Function

#### `sanitizeVoiceAudioPayload(input: unknown, maxDecodedBytes: number): string | null`

**Parameters:**
- `input`: Raw payload from renderer (string or other)
- `maxDecodedBytes`: Maximum decoded byte size (DoS protection)

**Returns:** Clean base64 string, or null if invalid.

**Logic:**
1. Type check (must be string)
2. Trim whitespace
3. Strip data-URL prefix if present (`data:audio/...;base64,`)
4. Reject non-audio data-URLs
5. Remove whitespace, validate length % 4
6. Validate base64 character set
7. Calculate decoded bytes (accounting for padding)
8. Size check against `maxDecodedBytes`

---

## 7. Voice Runtime

**File:** `src/main/voice/runtime/VoiceRuntime.ts` (225 lines)

### Purpose

The model-agnostic pipeline between agent text and the speaker. Handles: queue management, generate-ahead scheduling, caching, emotion-driven synthesis, barge-in.

### Pipeline

```
speak(text) → Sentence Splitter → Emotion → Queue → Scheduler(generate-ahead)
            → Cache → TTS Plugin → WAV → voice:audio → renderer speaker
```

### Imports

```typescript
import { createLogger } from '@shared/logger'
import type { IEventBus } from '../../contracts'
import type { PluginRegistry } from '../plugins/PluginRegistry'
import type { SpeakOptions, SynthParams, RuntimeHooks } from './types'
import { sanitizeForSpeech, isPronounceable } from './text'
import { splitSentences } from './SentenceSplitter'
import { inferEmotion, speedFor } from './EmotionAnalyzer'
import { AudioCache } from './Cache'
```

### Constants

| Constant | Value | Purpose |
|---|---|---|
| `LOOKAHEAD` | `2` | How many units may synthesize in parallel while one plays |

### Interface: `Item`

```typescript
interface Item {
  text: string
  engine: string
  params: SynthParams
  epoch: number
  synth: Promise<Buffer | null> | null
}
```

### Class: `VoiceRuntime`

#### Constructor

```typescript
constructor(
  private readonly bus: IEventBus,
  private readonly registry: PluginRegistry,
  private readonly hooks: RuntimeHooks = {}
)
```

#### Properties

| Property | Type | Purpose |
|---|---|---|
| `cache` | `AudioCache` | LRU cache of synthesized WAV clips |
| `queue` | `Item[]` | Ordered queue of speakable units |
| `pumping` | `boolean` | Whether the generate-ahead loop is running |
| `epoch` | `number` | Monotonic counter for interrupt invalidation |
| `ac` | `AbortController` | Cancel in-flight synthesis |
| `noticeSent` | `boolean` | One-shot synth-unavailable notice latch |

#### `speak(text, opts): void`
Entry point. Sanitizes text, splits into units, infers emotion, pushes to queue, starts pump loop.

#### `interrupt(): void`
Barge-in: bumps epoch, clears queue, aborts in-flight synthesis, emits `voice:flush`.

#### `synthOnce(text, opts): Promise<string | null>`
One-shot synthesis for Settings preview. Does not touch queue. Returns data-URL.

#### `dispose(): Promise<void>`
Interrupts, clears cache, resets notice latch, unloads all plugins.

#### `pump(): Promise<void>` (private)
The ordered generate-ahead loop:
1. Kicks synthesis for head + LOOKAHEAD items
2. Awaits head's synth result
3. Epoch check (interrupted → re-loop)
4. Emits `voice:audio` with WAV data-URL (or `voice:speak` for Web Speech fallback)
5. Calls `onClipEmitted`/`onPlaybackEmitted` hooks

#### `synthItem(item): Promise<Buffer | null>` (private)
Cache → active engine → fallback engine.

#### `synthWith(engineId, text, params, signal): Promise<Buffer | null>` (private)
Tries requested plugin, then fallback (Kitten) if unavailable. Initializes plugin lazily.

#### `toDataUrl(wav): string` (private)
Converts WAV buffer to `data:audio/wav;base64,...`.

#### `notify(detail): void` (private)
Fires one-shot synth-unavailable hook (deduped per session).

### Module-Level Functions

#### `clampSpeed(speed): number`
Clamps to [0.5, 2.0].

#### `buildSynthParams(text, opts): SynthParams`
Single source of truth: infers emotion, applies emotion speed multiplier, clamps.

---

## 8. Sentence Splitter

**File:** `src/main/voice/runtime/SentenceSplitter.ts` (76 lines)

### Purpose

Turns text (or streaming text) into short, speakable units so the scheduler can generate-ahead and the speaker starts talking almost immediately.

### Constants

| Constant | Value | Purpose |
|---|---|---|
| `MIN_UNIT_CHARS` | `12` | Shortest stand-alone unit; shorter fragments merge forward |
| `SOFT_MAX_CHARS` | `240` | Beyond this, look for clause boundary to break |

### Functions

#### `splitSentences(text): string[]`

**Algorithm:**
1. Normalize whitespace
2. Protect decimal points between digits (`3.14` → `3\014`) to prevent shattering
3. Split on sentence terminators (`.!?…\n`) using regex
4. Unmask protected dots
5. Merge tiny fragments forward (units < 12 chars merge into next)
6. Fold stranded trailing short fragment back into predecessor
7. Soft-wrap units > 240 chars at last comma/semicolon/space

#### `softWrap(unit): string[]` (private)
Breaks a runaway clause at the last comma/semicolon/space before the soft cap.

---

## 9. Audio Cache

**File:** `src/main/voice/runtime/Cache.ts` (57 lines)

### Purpose

LRU cache of synthesized clips. Recurring lines ("Good morning.", "Done.") replay instantly with no inference. Bounded by entry count AND total bytes.

### Class: `AudioCache`

#### Constructor

```typescript
constructor(
  private readonly maxEntries = 128,
  private readonly maxBytes = 32 * 1024 * 1024  // 32 MB
)
```

#### Properties

| Property | Type | Purpose |
|---|---|---|
| `map` | `Map<string, Buffer>` | Key → WAV buffer |
| `bytes` | `number` | Current total byte size |

#### `static key(engine, voice, speed, noise, emotion, text): string`
Builds stable cache key: `"engine|voice|speed|noise|emotion|text"`.

#### `get(key): Buffer | undefined`
Returns cached WAV, refreshes recency (delete + re-insert for LRU).

#### `set(key, value): void`
Inserts WAV buffer. Skips oversized single clips. Evicts LRU entries if over bounds.

#### `clear(): void`
Empties cache and resets byte counter.

#### `evict(): void` (private)
Removes oldest entries until within both maxEntries and maxBytes bounds.

---

## 10. Emotion Analyzer

**File:** `src/main/voice/runtime/EmotionAnalyzer.ts` (44 lines)

### Purpose

Infers a coarse emotional/style intent for a line and maps it to concrete synth parameter nudges (speed multiplier). Each plugin applies what it can (Kokoro: speed; Piper: prosody noise).

### Types

```typescript
type Emotion = 'neutral' | 'calm' | 'happy' | 'excited' | 'serious' | 'sad'
```

### Constants

#### `SPEED_BY_EMOTION: Record<Emotion, number>`

| Emotion | Multiplier | Effect |
|---|---|---|
| `neutral` | 1.0 | Normal |
| `calm` | 0.96 | Slightly slower |
| `happy` | 1.04 | Slightly faster |
| `excited` | 1.1 | Faster |
| `serious` | 0.98 | Slightly slower |
| `sad` | 0.92 | Noticeably slower |

### Functions

#### `inferEmotion(text): Emotion`
Cheap keyword/punctuation heuristic (sub-millisecond):

**Priority order:**
1. Excited: explicit positive words (`awesome`, `amazing`, `great news`, `congrats`, `yay`, `let's go`)
2. Sad: apologetic/failure words (`sorry`, `unfortunately`, `failed`, `error`, `couldn't`, `problem`)
3. Serious: warning words (`warning`, `careful`, `caution`, `important`, `critical`, `danger`)
4. Excited: 2+ exclamation marks
5. Happy: 1 exclamation mark OR positive words (`nice`, `great`, `good news`, `done`, `success`, `perfect`)
6. Calm: processing words (`let me`, `one moment`, `hold on`, `thinking`, `working on`)
7. Neutral: everything else

**Key design decision:** Sad/serious keywords are checked BEFORE punctuation-driven happiness. An apologetic line ending in "!" ("Unfortunately it failed!") is sad, not happy.

#### `speedFor(emotion): number`
Looks up `SPEED_BY_EMOTION[emotion]`, defaults to 1.0.

---

## 11. Runtime Types

**File:** `src/main/voice/runtime/types.ts` (102 lines)

### Purpose

Shared contracts for the voice runtime — types that define the plugin interface, synthesis parameters, and lifecycle hooks.

### Types

#### `Emotion`
```typescript
type Emotion = 'neutral' | 'calm' | 'happy' | 'excited' | 'serious' | 'sad'
```

#### `RuntimeStatus`
```typescript
type RuntimeStatus = 'queued' | 'generating' | 'playing' | 'finished' | 'cancelled'
```

### Interfaces

#### `VoiceController`
Global user-tunable speaker controls:
```typescript
interface VoiceController {
  engine: string   // Active engine/plugin id
  voice: string    // Selected voice id
  speed: number    // Speaking-rate multiplier (1 = natural)
  gainDb: number   // Output gain in dB (0 = unity)
  noise: number    // Prosody variation (Piper noise_scale)
}
```

#### `SynthParams`
Parameters for a single synthesis request (post emotion analysis):
```typescript
interface SynthParams {
  voice: string
  speed: number
  noise: number
  emotion: Emotion
}
```

#### `SynthAudio`
Raw synthesized audio from a plugin:
```typescript
interface SynthAudio {
  wav: Buffer          // WAV bytes (PCM container)
  sampleRate: number   // Informational; WAV header is authoritative
}
```

#### `TTSPlugin`
The core plugin interface:
```typescript
interface TTSPlugin {
  readonly id: string
  readonly label: string
  initialize(): Promise<boolean>
  generate(text: string, params: SynthParams, signal: AbortSignal): Promise<SynthAudio | null>
  stop(): void
  unload(): Promise<void>
  listVoices(): VoiceOption[]
  defaultVoice(): string
}
```

#### `SpeakOptions`
Options for a single `VoiceRuntime.speak()` call:
```typescript
interface SpeakOptions {
  engine: string
  voice: string
  speed: number
  noise: number
  emotion?: Emotion  // Optional override; inferred from text if omitted
}
```

#### `RuntimeHooks`
Observability hooks:
```typescript
interface RuntimeHooks {
  onClipEmitted?: () => void        // WAV clip sent to renderer
  onPlaybackEmitted?: () => void    // WAV or Web Speech emitted
  onSynthUnavailable?: (detail: string) => void  // One-shot notice
}
```

---

## 12. Text Sanitization

**File:** `src/main/voice/runtime/text.ts` (37 lines)

### Purpose

Cleans agent text for speech. The agent is prompted to reply in plain prose for voice, but this is the safety net against stray markdown/emoji.

### Functions

#### `sanitizeForSpeech(text): string`

**Transformations:**
1. Fenced code blocks → ` code snippet `
2. Inline code → extracts content
3. Images → removed
4. Links → extracts link text
5. ATX headings → stripped (line-leading only)
6. Blockquote markers → stripped (line-leading only)
7. Bold/italic/strikethrough markers → removed
8. `_emphasis_` → `emphasis` (leaves `my_var` intact)
9. Bullet markers → stripped
10. Emoji/pictographs → removed (including ZWJ, variation selectors, keycap combiners, regional indicators, skin tone modifiers)
11. Whitespace normalized

**Unicode ranges handled:**
```
\U0001F000-\U0001FAFF  (supplemental symbols, emoticons)
\U00002600-\U000027BF  (miscellaneous symbols, dingbats)
\U00002190-\U000021FF  (arrows)
\U00002B00-\U00002BFF  (miscellaneous symbols)
\U0001F1E6-\U0001F1FF  (regional indicators / flags)
\U0001F3FB-\U0001F3FF  (skin tone modifiers)
\u200D                   (zero-width joiner)
\uFE0E, \uFE0F          (variation selectors)
\u20E3                   (combining enclosing keycap)
```

#### `isPronounceable(text): boolean`
True when the text has at least one Unicode letter or number (`\p{L}\p{N}`). Supports non-Latin scripts (Chinese, Russian, Arabic, Japanese).

---

## 13. Plugin System

**File:** `src/main/voice/plugins/PluginRegistry.ts` (170 lines)

### Purpose

The single place the runtime asks "give me the engine for id X" and Settings asks "what's installed?". Every engine is lazily instantiated and cached.

### Imports

```typescript
import { createLogger } from '@shared/logger'
import type { VoiceOption, VoiceEngineInfo } from '@shared/types'
import type { TTSPlugin } from '../runtime/types'
import { python, exec } from './pythonRuntime'
import { KokoroPlugin, listKokoroVoices } from './KokoroPlugin'
import { PiperPlugin, listPiperVoices } from './PiperPlugin'
import { KittenPlugin, KITTEN_VOICES } from './KittenPlugin'
```

### Engine Probe Script

A cheap Python probe (no heavy torch import) that reports which engines are importable and which Kokoro languages can synthesize:

```python
import importlib.util as u, json
def has(m): return u.find_spec(m) is not None
espeak = has('espeakng_loader')
engines = {k: has(k) for k in ['kokoro','piper','kittentts']}
ja = has('fugashi') and has('pyopenjtalk')
zh = has('jieba') and has('pypinyin')
en = has('misaki') or espeak
langs = {'a': en, 'b': en, 'e': espeak, 'f': espeak, 'h': espeak, 'i': espeak, 'p': espeak, 'j': ja, 'z': zh}
print(json.dumps({'engines': engines, 'kokoroLangs': langs}))
```

### Class: `PluginRegistry`

#### Properties

| Property | Type | Purpose |
|---|---|---|
| `plugins` | `Map<string, TTSPlugin>` | Cached plugin instances |
| `probeCache` | `EngineProbe \| null` | Cached probe results |
| `factories` | `Record<string, () => TTSPlugin>` | Lazy factory map |
| `fallbackId` | `'kitten'` (readonly) | Always-installable last-resort engine |

#### Factory Map

```typescript
{
  kokoro: () => new KokoroPlugin(),
  piper: () => new PiperPlugin(),
  kitten: () => new KittenPlugin()
}
```

#### `get(engineId): TTSPlugin | null`
Lazily creates and caches plugin. Unknown ids resolve to fallback (Kitten) — a mistyped engine still yields working voice.

#### `fallback(): TTSPlugin | null`
Returns the Kitten plugin.

#### `defaultVoiceForEngine(engineId): string`
Returns default voice for an engine.

#### `listVoices(engineId): VoiceOption[]`
Dispatches to `listKokoroVoices()`, `listPiperVoices()`, or `KITTEN_VOICES`.

#### `refresh(): void`
Clears probe cache to force re-probe after install.

#### `describe(): Promise<VoiceEngineInfo[]>`
Full discovery: probes engines, annotates Kokoro voice availability with language pack requirements. Returns per-engine info with `available`, `error`, and `voices`.

#### `disposeAll(): Promise<void>`
Unloads all spawned plugin processes, clears cache.

#### `probe(): Promise<EngineProbe>` (private)
Runs the Python probe script, caches result. Returns `EMPTY_PROBE` if Python is unavailable.

### Annotate Functions

#### `annotateKokoroAvailability(voices, langs): VoiceOption[]`
Marks Kokoro voices as unavailable if their language G2P pack is missing. Adds install hints for Japanese (`misaki[ja]`) and Chinese (`misaki[zh]`).

---

## 14. PythonWorkerPlugin — Base Class

**File:** `src/main/voice/plugins/PythonWorkerPlugin.ts` (300 lines)

### Purpose

Abstract base class for TTS plugins backed by a **persistent** Python worker. The worker loads its model once and answers newline-delimited JSON synth requests over stdin/stdout.

### Imports

```typescript
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { writeFile, readFile, rm, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { VoiceOption } from '@shared/types'
import type { TTSPlugin, SynthParams, SynthAudio } from '../runtime/types'
import { python, voiceEnv } from './pythonRuntime'
```

### Class: `PythonWorkerPlugin` (abstract)

#### Abstract Members

```typescript
abstract readonly id: string
abstract readonly label: string
abstract workerScript(): string
abstract buildRequest(id, text, params, out): Record<string, unknown>
abstract listVoices(): VoiceOption[]
abstract defaultVoice(): string
```

#### Configurable Timeouts

```typescript
protected readonly readyTimeoutMs = 60_000   // Model load timeout
protected readonly synthTimeoutMs = 20_000   // Per-request synth timeout
```

#### Optional Environment

```typescript
protected envExtra(): NodeJS.ProcessEnv { return {} }
```

#### Properties

| Property | Type | Purpose |
|---|---|---|
| `proc` | `ChildProcessWithoutNullStreams \| null` | Worker process |
| `readyPromise` | `Promise<boolean> \| null` | Latch for first ready |
| `pending` | `Map<string, {resolve, timer}>` | In-flight synth requests |
| `stdoutBuf` | `string` | Line buffer |
| `stderrTail` | `string` | Last 4KB of stderr |
| `unavailable` | `boolean` | Permanently failed flag |
| `dir` | `string \| null` | Temp dir |

#### `initialize(): Promise<boolean>`
Ensures worker is ready. Returns false if unavailable.

#### `generate(text, params, signal): Promise<SynthAudio | null>`
1. Ensures ready
2. Generates UUID for request
3. Calls `buildRequest()` for plugin-specific JSON
4. Writes to worker stdin
5. Awaits response with timeout
6. On timeout: kills worker, restarts
7. Reads WAV from temp path
8. Returns `{wav, sampleRate: 24000}`
9. Cleans up temp WAV

#### `stop(): void`
Fails all in-flight requests. Worker keeps its loaded model.

#### `unload(): Promise<void>`
Sends quit command, kills process, rejects pending, cleans temp dir.

#### `spawn(): Promise<boolean>` (private)
Locates Python, writes worker script, spawns with `voiceEnv()` + `envExtra()`.

#### `awaitReady(proc): Promise<boolean>` (private)
Waits for `{"ready": true}`. Ready timeout kills but doesn't latch unavailable (slow first-run model download).

#### `onLine(line, ready): void` (private)
Parses JSON, dispatches ready signal and synth responses.

#### `kill(): void` (private)
Force-kills worker, detaches listeners, rejects pending.

### Worker Protocol

**Input (stdin → Python):**
```json
{"id": "uuid", "text": "Hello world", "voice": "af_heart", "speed": 1.0, "out": "/tmp/...wav"}
```

**Output (Python → stdout):**
```json
{"ready": true}                           // Initial ready
{"id": "uuid", "ok": true, "out": "/tmp/...wav"}   // Success
{"id": "uuid", "ok": false, "error": "..."}         // Failure
```

**Shutdown:**
```json
{"cmd": "quit"}
```

---

## 15. KittenPlugin

**File:** `src/main/voice/plugins/KittenPlugin.ts` (106 lines)

### Purpose

KittenTTS — a tiny CPU ONNX model kept as the universal fallback engine. Always installable.

### Extends

`PythonWorkerPlugin`

### Constants

```typescript
const KITTEN_VOICES: VoiceOption[] = [
  { id: 'Leo', label: 'Leo', gender: 'male' },
  { id: 'Bruno', label: 'Bruno', gender: 'male' },
  { id: 'Hugo', label: 'Hugo', gender: 'male' },
  { id: 'Jasper', label: 'Jasper', gender: 'male' },
  { id: 'Luna', label: 'Luna', gender: 'female' },
  { id: 'Bella', label: 'Bella', gender: 'female' },
  { id: 'Rosie', label: 'Rosie', gender: 'female' },
  { id: 'Kiki', label: 'Kiki', gender: 'female' }
]

const DEFAULT_KITTEN_VOICE = 'Leo'
const DEFAULT_KITTEN_MODEL = 'KittenML/kitten-tts-nano-0.8'
```

### Plugin Properties

```typescript
readonly id = 'kitten'
readonly label = 'KittenTTS — tiny fallback'
```

### Worker Script

1. Imports `kittentts.KittenTTS` and `soundfile`
2. Loads model from `CODEXA_TTS_MODEL` env var or default
3. For each request: `model.generate(text, voice=voice)` → `sf.write(out, audio, 24000)`
4. Output: 24 kHz WAV

### Methods

#### `workerScript(): string`
Returns the KittenTTS worker script.

#### `buildRequest(id, text, params, out): Record<string, unknown>`
```typescript
{ id, text, out, voice: normalizeVoice(params.voice) }
```

#### `listVoices(): VoiceOption[]`
Returns `KITTEN_VOICES`.

#### `defaultVoice(): string`
Returns `'Leo'`.

### Helper: `normalizeVoice(voice)`
Coerces arbitrary voice string to a known voice. Accepts `expr-voice-\d+-[mf]` pattern. Falls back to `'Leo'`.

---

## 16. KokoroPlugin

**File:** `src/main/voice/plugins/KokoroPlugin.ts` (166 lines)

### Purpose

Kokoro — neural, multilingual (the default, best-quality local engine). Supports 9 languages via different voice packs.

### Extends

`PythonWorkerPlugin`

### Constants

```typescript
const DEFAULT_KOKORO_VOICE = 'af_heart'

const KOKORO_LANGS: Record<string, string> = {
  a: 'American English',
  b: 'British English',
  j: 'Japanese',
  z: 'Mandarin Chinese',
  e: 'Spanish',
  f: 'French',
  h: 'Hindi',
  i: 'Italian',
  p: 'Brazilian Portuguese'
}

const KOKORO_GRADES: Record<string, string> = {
  af_heart: 'A', af_bella: 'A-', af_nicole: 'B-', bf_emma: 'B-',
  ff_siwis: 'B-', jf_alpha: 'C+', hf_alpha: 'C', hf_beta: 'C',
  hm_omega: 'C', hm_psi: 'C'
}

const KOKORO_FALLBACK_IDS = ['af_heart', 'af_bella', 'af_nicole', 'bf_emma', 'am_michael', 'bm_george']
```

### Plugin Properties

```typescript
readonly id = 'kokoro'
readonly label = 'Kokoro — neural, multilingual (best)'
protected readonly readyTimeoutMs = 90_000   // Heavy torch model
protected readonly synthTimeoutMs = 45_000   // Longer for multilingual
```

### Worker Script

1. Imports `numpy`, `soundfile`, `kokoro.KPipeline`
2. Caches pipelines by language code
3. For each request:
   - Extracts language from voice id first char
   - Creates/gets pipeline for that language
   - `pipe(lang)(text, voice=voice, speed=speed)` → concatenates audio chunks
   - Writes 24 kHz WAV
4. Handles both new and old `KPipeline` API (tries `repo_id` kwarg, falls back)

### Voice Discovery

#### `kokoroVoicesDir(): string | null`
Locates downloaded Kokoro voices in HuggingFace cache: `~/.cache/huggingface/hub/models--hexgrad--Kokoro-82M/snapshots/*/voices/`

#### `listKokoroVoices(): VoiceOption[]`
Enumerates `.pt` files in the voices directory. Falls back to `KOKORO_FALLBACK_IDS` if none downloaded.

#### `kokoroMeta(id, downloaded): VoiceOption`
Derives display metadata from voice id pattern `<lang><gender>_<name>`:
- First char → language
- Second char → gender (`m`=male, `f`=female)
- After `_` → display name

### Methods

#### `workerScript(): string`
Returns `KOKORO_WORKER_SCRIPT`.

#### `buildRequest(id, text, params, out)`
```typescript
{ id, text, out, voice: params.voice || 'af_heart', speed: params.speed }
```

#### `listVoices(): VoiceOption[]`
Calls `listKokoroVoices()`.

#### `defaultVoice(): string`
Returns `'af_heart'`.

---

## 17. PiperPlugin

**File:** `src/main/voice/plugins/PiperPlugin.ts` (128 lines)

### Purpose

Piper — neural TTS with downloadable `.onnx` voice models. Good quality, multiple voice options.

### Extends

`PythonWorkerPlugin`

### Constants

```typescript
const PIPER_VOICES_DIR = join(homedir(), '.config', 'codexa', 'piper-voices')
const DEFAULT_PIPER_VOICE = 'en_US-lessac-medium'

const PIPER_VOICES: VoiceOption[] = [
  { id: 'en_US-lessac-medium', label: 'Lessac (US, clean)', gender: 'female' },
  { id: 'en_US-libritts_r-medium', label: 'LibriTTS-R (US, narrator)', gender: 'female' },
  { id: 'en_US-ryan-high', label: 'Ryan (US, professional)', gender: 'male' },
  { id: 'en_US-amy-medium', label: 'Amy (US, friendly)', gender: 'female' },
  { id: 'en_US-joe-medium', label: 'Joe (US, casual)', gender: 'male' },
  { id: 'en_US-hfc_male-medium', label: 'HFC Male (US)', gender: 'male' },
  { id: 'en_US-hfc_female-medium', label: 'HFC Female (US)', gender: 'female' },
  { id: 'en_GB-alba-medium', label: 'Alba (UK, female)', gender: 'female' }
]
```

### Plugin Properties

```typescript
readonly id = 'piper'
readonly label = 'Piper — neural'
```

### Worker Script

1. Imports `piper.PiperVoice`
2. Caches voice models by path
3. For each request:
   - Loads model (with config JSON auto-discovery)
   - Synthesizes with `length_scale`, `noise_scale`, `noise_w`
   - Falls back to simple `synthesize(text, wf)` if kwargs not supported
   - Writes WAV via `wave` module
4. Robust across piper-tts API versions

### Voice Discovery

#### `listPiperVoices(): VoiceOption[]`
Checks `~/.config/codexa/piper-voices/` for installed `.onnx` files. Returns curated voices that are present, or full curated list as fallback.

### Methods

#### `workerScript(): string`
Returns `PIPER_WORKER_SCRIPT`.

#### `buildRequest(id, text, params, out)`
```typescript
{
  id, text, out,
  model: join(PIPER_VOICES_DIR, `${params.voice || DEFAULT_PIPER_VOICE}.onnx`),
  length_scale: params.speed > 0 ? 1 / params.speed : 1,  // Piper uses inverse
  noise_scale: params.noise
}
```

**Key detail:** Piper's `length_scale` is the **inverse** of speaking rate (higher = slower).

#### `listVoices(): VoiceOption[]`
Calls `listPiperVoices()`.

#### `defaultVoice(): string`
Returns `'en_US-lessac-medium'`.

---

## 18. Python Runtime

**File:** `src/main/voice/plugins/pythonRuntime.ts` (82 lines)

### Purpose

Shared Python runtime discovery + environment for every TTS/STT plugin. Centralizes "which python?" and "why can't it find ffmpeg?" so plugin authors never re-solve it.

### Functions

#### `python(): Promise<string | null>`

Locates a usable Python interpreter (cached for session):

**Priority order:**
1. `~/.config/codexa/venv/bin/python` (dedicated Codexa voice venv)
2. `$CODEXA_PYTHON` (env override)
3. `python3`
4. `python`

Validates with `python --version`. Returns null if none found.

#### `voiceEnv(): NodeJS.ProcessEnv`

Builds environment for Python workers:

**PATH augmentation:**
- `/usr/local/bin` (macOS Homebrew, manual installs)
- `/opt/homebrew/bin` (Apple Silicon Homebrew)
- `~/.local/bin` (pip user installs)

**Environment variables:**
- `PATH`: Augmented
- `HF_HUB_DISABLE_TELEMETRY`: `1` (quiet HuggingFace)
- `HF_HUB_DISABLE_PROGRESS_BARS`: `1`
- `TOKENIZERS_PARALLELISM`: `false`
- `OMP_NUM_THREADS`: `4` (caps OpenMP/BLAS thread pools)
- All secret-shaped vars scrubbed by `scrubSecretEnv()`

#### `exec(cmd, args, timeout): Promise<string>`
Runs a command with timeout (default 15s), 32MB buffer, using `voiceEnv()`. Rejects with stderr on failure.

---

## 19. Worker Prelude (Parent Watchdog)

**File:** `src/main/voice/plugins/workerPrelude.ts` (23 lines)

### Purpose

Python snippet injected into **every** voice worker (TTS + STT). Guarantees workers can NEVER outlive the app as orphans.

### Code

```python
import os as _os, threading as _th, time as _tm
def _codexa_watch_parent(_ppid):
    while True:
        try:
            if _os.getppid() != _ppid:
                _os._exit(0)
        except Exception:
            _os._exit(0)
        _tm.sleep(1.0)
_th.Thread(target=_codexa_watch_parent, args=(_os.getppid(),), daemon=True).start()
```

### Mechanism

1. Records the parent PID at spawn time
2. Daemon thread polls every 1 second
3. When parent dies: OS reparents child to init (PID 1)
4. `_os.getppid() != _ppid` → `_os._exit(0)` (hard exit)

**Handles all parent death scenarios:**
- Clean quit
- Crash
- SIGKILL
- Dev restart

**Safety properties:**
- Touches only PID (never stdin), so no conflict with workers that read stdin
- Daemon thread dies automatically if main thread exits
- Uses `_os._exit()` (not `sys.exit()`) to bypass cleanup handlers that might hang

---

## 20. Data Flow Diagrams

### Voice Turn (Push-to-Talk)

```
User speaks → Renderer VAD → base64 webm
    ↓
VoiceEngine.ingestAudio()
    ↓
ffmpeg → 16kHz mono WAV
    ↓
WhisperWorker.transcribe() → text
    ↓
transcriptGuards.isNoiseTranscript() → filter
    ↓
VoiceEngine.handleReflex() → check for "stop"/"cancel"
    ↓
VoiceEngine.isSelfEcho() → echo guard
    ↓
VoiceEngine.startVoiceTurn()
    ↓
ChatService.start('assistant', text, {voice:true, conversationId:'voice'})
    ↓
Agent streams text_delta → VoiceEngine.onAgentEvent()
    ↓
VoiceEngine.flushSentences() → complete sentences
    ↓
VoiceEngine.enqueueSpeak()
    ↓
VoiceRuntime.speak()
    ↓
sanitizeForSpeech() → splitSentences() → inferEmotion()
    ↓
Item pushed to queue → pump() starts
    ↓
synthItem() → AudioCache.get() or synthWith()
    ↓
PluginRegistry.get('kokoro') → KokoroPlugin.generate()
    ↓
PythonWorkerPlugin.generate() → worker stdin JSON
    ↓
Python worker: KPipeline → audio → sf.write → WAV file
    ↓
Read WAV → SynthAudio {wav, sampleRate: 24000}
    ↓
AudioCache.set() → voice:audio event
    ↓
Renderer: <audio> element plays WAV
    ↓
VoiceEngine.onPlaybackIdle() → armFollowUp() or enterListening()
```

### Island Mode (Hands-Free)

```
enterIslandMode()
    ↓
chat.openVoiceSession() → UI shows conversation
    ↓
startWelcome() → ISLAND_WELCOME_PROMPT → agent greets
    ↓
enterListening() → continuous mic (autoCapture:true, continuous:true)
    ↓
Renderer captures segments → ingestAudio() / ingestInterim()
    ↓
aggregateUtterance() → hold + combine utterances
    ↓
armAggregateTimer() → wait for voice.aggregateMs silence
    ↓
Timer fires → startVoiceTurn(combined text)
    ↓
Agent replies → flushSentences() → enqueueSpeak()
    ↓
VoiceRuntime.speak() → TTS → audio plays
    ↓
finishSpeaking() → armResumeAfterDrain()
    ↓
Renderer: playback-idle → onPlaybackIdle()
    ↓
FOLLOWUP_ECHO_COOLDOWN_MS (350ms) → enterListening()
    ↓
Cycle repeats
```

### Wake Word Path

```
WakeWordEngine.start()
    ↓
Python worker: openWakeWord + sounddevice
    ↓
Continuous mic → oww.predict(frame)
    ↓
score >= 0.5 → emit {"event":"wake"}
    ↓
WakeWordEngine.handlers.onWake()
    ↓
VoiceEngine.onWakeDetected() → status: listening, "Listening…"
    ↓
Worker records until silence/max duration → emit {"event":"utterance", "wav": path}
    ↓
VoiceEngine.ingestWavFile(wavPath)
    ↓
transcribeWav() → text (faster-whisper or CLI fallback)
    ↓
rm(wavPath) → cleanup
    ↓
handleReflex() → isSelfEcho() → isAddressed()
    ↓
startVoiceTurn() → agent
```

---

## 21. Constants and Configuration

### Voice Settings (from `IConfigService`)

| Key | Type | Purpose |
|---|---|---|
| `voice.enabled` | `boolean` | Master switch |
| `voice.engine` | `string` | Active TTS engine id |
| `voice.voices` | `Record<string, string>` | Per-engine voice selections |
| `voice.rate` | `number` | Speaking rate multiplier |
| `voice.piperNoise` | `number` | Piper prosody noise |
| `voice.sttModel` | `string` | Whisper model name |
| `voice.sttTimeoutMs` | `number` | STT timeout |
| `voice.continuousListen` | `boolean` | Continuous listen mode |
| `voice.addressName` | `string` | Name to listen for (default: "jarvis") |
| `voice.followUp` | `boolean` | Enable follow-up window |
| `voice.followUpMs` | `number` | Follow-up window duration |
| `voice.islandWelcome` | `boolean` | Speak welcome on island entry |
| `voice.narrateAgents` | `boolean` | Narrate subagent transitions |
| `voice.aggregateMs` | `number` | Cross-utterance aggregation window |
| `voice.keepListeningMs` | `number` | Idle timer for continuous listening |

### Audio Limits

| Constant | Value | Purpose |
|---|---|---|
| `MAX_AUDIO_BASE64_BYTES` | 10,485,760 (10 MiB) | Max audio input size |
| `MAX_FINAL_STT_QUEUE` | 8 | Max concurrent STT requests |
| STT rate limit | 20/min | Transcription rate cap |
| `SOFT_MAX_CHARS` | 240 | Sentence soft-wrap threshold |
| `MIN_UNIT_CHARS` | 12 | Minimum speakable unit size |
| `LOOKAHEAD` | 2 | Parallel synthesis lookahead |
| Cache max entries | 128 | LRU entry limit |
| Cache max bytes | 32 MB | LRU byte limit |
| `ECHO_WINDOW_MS` | 15,000 | Echo guard window |
| `FOLLOWUP_ECHO_COOLDOWN_MS` | 350 | Post-playback mic delay |
| `PLAYBACK_DRAIN_SAFETY_MS` | 8,000 | Drain signal timeout |

### Worker Timeouts

| Worker | Ready Timeout | Synth Timeout |
|---|---|---|
| WhisperWorker | 90s | 60s |
| KokoroPlugin | 90s | 45s |
| PiperPlugin | 60s | 20s |
| KittenPlugin | 60s | 20s |
| WakeWordEngine | N/A | N/A |

---

*Document generated from source analysis of 18 files totaling ~5,300 lines of TypeScript/Python.*

import type { VoiceOption, VoiceEngineInfo } from '@shared/types'

/**
 * Voice Runtime — shared contracts.
 *
 * The runtime is a model-agnostic pipeline that sits between the agent's text
 * output and the speaker:
 *
 *   Agent text → Queue → Sentence Splitter → Emotion → Scheduler (generate-ahead)
 *              → Cache → TTS Plugin → PCM/WAV → Speaker (renderer, crossfaded)
 *
 * It never knows which model produced the audio — every model is a
 * {@link TTSPlugin}. Adding a new engine (Orpheus, F5-TTS, XTTS, CosyVoice, a
 * custom model) is one new plugin file, not a change to the runtime.
 */

/** A coarse emotional/style intent, mapped by each plugin to what it supports. */
export type Emotion = 'neutral' | 'calm' | 'happy' | 'excited' | 'serious' | 'sad'

/**
 * Engine-neutral prosody envelope for one line — the concrete acoustic shape an
 * {@link Emotion} asks for. Each field is a MULTIPLIER on the engine's own
 * baseline (except `gapMs`, which is absolute), so a plugin applies whichever
 * dimensions its model actually exposes and ignores the rest.
 */
export interface Prosody {
  /** Speaking-rate multiplier (1 = the user's configured rate). */
  rate: number
  /** Pitch/prosody excursion multiplier — flat and procedural → animated. */
  variation: number
  /** Per-phoneme duration variance multiplier — metronomic → considered. */
  cadence: number
  /**
   * Silence to leave AFTER this line, in ms. Applied by the renderer's scheduler
   * rather than the model, which is what makes it the one expressive dimension
   * that works on every engine — including Kokoro, whose only per-request knob
   * is speed.
   */
  gapMs: number
}

/** Global, user-tunable speaker controls (the "Voice Controller" layer). */
export interface VoiceController {
  /** Active engine/plugin id (e.g. 'kokoro', 'piper', 'kitten'). */
  engine: string
  /** Selected voice id for the active engine. */
  voice: string
  /** Speaking-rate multiplier (1 = natural). */
  speed: number
  /** Output gain in dB applied by the speaker (0 = unity). */
  gainDb: number
  /** Prosody variation for engines that support it (Piper noise_scale). */
  noise: number
}

/** Parameters for a single synthesis request (post emotion analysis). */
export interface SynthParams {
  voice: string
  /** Resolved rate: the user's setting × the emotion's {@link Prosody.rate}. */
  speed: number
  /** Resolved prosody variation: the user's setting × {@link Prosody.variation}. */
  noise: number
  emotion: Emotion
  /** The full envelope the resolved values came from, for engines that can use
   *  more of it (Piper's `noise_w`) and for the playback gap. */
  prosody: Prosody
}

/** Raw synthesized audio returned by a plugin. */
export interface SynthAudio {
  /** WAV bytes (PCM container). */
  wav: Buffer
  /** Sample rate the plugin produced (informational; WAV header is authoritative). */
  sampleRate: number
}

/**
 * A local TTS model, wrapped as a hot-swappable plugin. Every model — Kokoro,
 * Piper, Kitten, or a future Orpheus/XTTS/CosyVoice — implements this exact
 * surface, so the runtime treats them identically.
 */
export interface TTSPlugin {
  /** Stable engine id used in settings + the voice controller. */
  readonly id: string
  /** Human label for the Settings UI. */
  readonly label: string
  /** Start the persistent model process (idempotent). Resolves false when the
   *  runtime/model isn't installed — the runtime then falls back. */
  initialize(): Promise<boolean>
  /**
   * Force the model to be FULLY loaded and inference-ready (optional).
   *
   * `initialize()` only proves the worker PROCESS is up. Several engines report
   * ready before their heavy graph exists — Kokoro's worker emits `{"ready":true}`
   * and then builds its `KPipeline` lazily inside the first synth — so the real
   * 3–15 s torch load landed on the user's FIRST spoken sentence, as dead silence
   * after they had already finished talking. `warmup` pays that cost up front,
   * off the critical path. Idempotent and best-effort: resolves false when the
   * engine is unavailable, and never throws.
   */
  warmup?(signal: AbortSignal): Promise<boolean>
  /** Synthesize one chunk of already-sanitized text → WAV bytes, or null when
   *  unavailable / nothing pronounceable. Must honor the abort signal. */
  generate(text: string, params: SynthParams, signal: AbortSignal): Promise<SynthAudio | null>
  /** Cancel any in-flight synthesis without unloading the model. */
  stop(): void
  /** Release the model process + resources (called on shutdown / engine swap). */
  unload(): Promise<void>
  /** Selectable voices for this engine (enumerated from what's installed). */
  listVoices(): VoiceOption[]
  /** Default voice id when nothing is selected. */
  defaultVoice(): string
}

/** Options for a single {@link VoiceRuntime.speak} call. */
export interface SpeakOptions {
  engine: string
  voice: string
  speed: number
  noise: number
  /** Explicit emotion; when omitted the EmotionAnalyzer infers one from text. */
  emotion?: Emotion
  /**
   * Engine that speaks this line when `engine` is the remote one and it fails.
   *
   * Empty/`none` means no substitute — the runtime notifies and stays silent, the
   * behaviour this app shipped with. Resolved by the CALLER (which owns the
   * settings) rather than read here, so the runtime keeps no config access, same
   * as `engine`/`voice`/`speed`.
   */
  fallbackEngine?: string
  /**
   * The fallback engine's OWN voice, from the same per-engine map that backs
   * `voice`. Not optional in practice: handing Kokoro a Chatterbox voice id
   * synthesizes with a voice it has never heard of, which is worse than silence.
   */
  fallbackVoice?: string
}

/** Lifecycle status of one queued utterance (event-driven, for observers). */
export type RuntimeStatus = 'queued' | 'generating' | 'playing' | 'finished' | 'cancelled'

/** Hooks the owning engine registers to observe the runtime without polling. */
export interface RuntimeHooks {
  /**
   * Fired when a synthesized WAV clip is emitted to the renderer.
   *
   * `durationMs` is the clip's real length, read from its WAV header, plus the
   * pause that travels with it. The engine needs it to bound how long the
   * assistant can still be AUDIBLE: the renderer owns the audio timeline and
   * reports when it drains, but if that report is ever lost (no window has
   * playback enabled, a window closed mid-reply) the microphone would stay gated
   * forever. Knowing the length turns that from "wedged" into "reopens a beat
   * after the audio must have ended".
   */
  onClipEmitted?: (durationMs: number) => void
  /** Fired when either a WAV clip or Web Speech fallback was emitted. The voice
   *  loop uses this to wait for playback to drain before re-opening the mic. */
  onPlaybackEmitted?: () => void
  /** Fired once (per session) when synthesis is unavailable and we fell back to
   *  the renderer's Web Speech API. */
  onSynthUnavailable?: (detail: string) => void
  /**
   * Fired once (per session) the configured fallback engine takes over a line
   * because the selected engine could not produce it.
   *
   * Separate from {@link onSynthUnavailable} because the news is different: the
   * user is hearing speech, but in a DIFFERENT voice than the one they chose.
   * Silence is diagnosable; an unannounced voice swap is how you end up with a
   * Hindi question answered by an English-only speaker, which is exactly the
   * failure this seam was added to prevent — so it must be surfaced, not silent.
   */
  onFallbackEngine?: (primary: string, fallback: string) => void
  /**
   * Fired when the synthesis pump exits with an empty queue. Lets the voice
   * engine distinguish "renderer finished clip 1 while clip 2 is still
   * synthesizing" from "all clips of this reply have finished".
   */
  onDrained?: () => void
}

/** Discovery surface reused by Settings (unchanged shape). */
export type { VoiceEngineInfo, VoiceOption }

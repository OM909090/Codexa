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
  speed: number
  noise: number
  emotion: Emotion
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
  /** Higher priority items are spoken before lower ones already queued. */
  priority?: number
}

/** Lifecycle status of one queued utterance (event-driven, for observers). */
export type RuntimeStatus = 'queued' | 'generating' | 'playing' | 'finished' | 'cancelled'

/** Hooks the owning engine registers to observe the runtime without polling. */
export interface RuntimeHooks {
  /** Fired when a synthesized WAV clip is emitted to the renderer. */
  onClipEmitted?: () => void
  /** Fired when either a WAV clip or Web Speech fallback was emitted. The voice
   *  loop uses this to wait for playback to drain before re-opening the mic. */
  onPlaybackEmitted?: () => void
  /** Fired once (per session) when synthesis is unavailable and we fell back to
   *  the renderer's Web Speech API. */
  onSynthUnavailable?: (detail: string) => void
}

/** Discovery surface reused by Settings (unchanged shape). */
export type { VoiceEngineInfo, VoiceOption }

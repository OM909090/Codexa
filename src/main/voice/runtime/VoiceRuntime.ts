import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { IEventBus } from '../../contracts'
import type { PluginRegistry } from '../plugins/PluginRegistry'
import { resolveTtsFallback } from '../ttsFallback'
import type { SpeakOptions, SynthParams, RuntimeHooks } from './types'
import { sanitizeForSpeech, isPronounceable } from './text'
import { splitSentences } from './SentenceSplitter'
import { inferEmotion, prosodyFor } from './EmotionAnalyzer'
import { AudioCache } from './Cache'
import { DiskClipStore, type ClipStore } from './ClipStore'

const log = createLogger('voice:runtime')

/** How many upcoming units may synthesize in parallel while one plays. */
const LOOKAHEAD = 2

/**
 * Minimum spacing between two "voice is unavailable" notices.
 *
 * Long enough that one failing reply does not fire a toast per line, short
 * enough that an owner who fixes the server and hits the fault again still
 * hears about it.
 */
const NOTIFY_REPEAT_MS = 60_000

/** One queued speakable unit and its in-flight synthesis. */
interface Item {
  text: string
  engine: string
  /** Substitute engine for THIS line ('' = none configured/applicable). */
  fallbackEngine: string
  /** The substitute's own voice id. */
  fallbackVoice: string
  params: SynthParams
  epoch: number
  synth: Promise<Buffer | null> | null
}

/** A synthesized clip plus the engine that actually produced it. */
interface SynthClip {
  wav: Buffer
  engine: string
}

/** One engine's result for one line: audio, the reason it could not speak, or
 *  `null` when the attempt was aborted (an interrupt, not a failure). */
type EngineAttempt = { wav: Buffer } | { reason: string } | null

/**
 * Voice Runtime — the model-agnostic pipeline between the agent's text and the
 * speaker.
 *
 *   speak(text) → Sentence Splitter → Emotion → Queue → Scheduler(generate-ahead)
 *               → Cache → TTS Plugin → WAV → `voice:audio` → renderer speaker
 *
 * Responsibilities that used to be tangled inside the old VoiceEngine now live
 * here as clean layers:
 *   • Queue + Scheduler — units synthesize ahead of playback (bounded parallel),
 *     but are ALWAYS emitted in order so speech never reorders.
 *   • Cache — repeated lines replay instantly with no inference.
 *   • Emotion — each line's inferred emotion nudges the synth params.
 *   • Interrupt — a single epoch/AbortController pair flushes the queue, cancels
 *     in-flight synthesis, and tells the renderer to drop its audio queue, all
 *     in one atomic barge-in.
 *
 * The engine never knows which model produced a clip — that is the plugin's job.
 */
export class VoiceRuntime {
  private readonly cache: AudioCache
  private queue: Item[] = []
  private pumping = false
  private epoch = 0
  private ac = new AbortController()
  /** Timestamp of the last synth-unavailable notice (0 = none yet). Spaced, not
   *  once-per-session: see {@link notify}. */
  private lastNoticeAt = 0
  /** Session latch for the "a different engine is speaking" notice. */
  private fallbackNoticeSent = false

  constructor(
    private readonly bus: IEventBus,
    private readonly registry: PluginRegistry,
    private readonly hooks: RuntimeHooks = {},
    /** Durable clip tier. Injectable so tests can run without touching disk. */
    store: ClipStore = new DiskClipStore()
  ) {
    // undefined = keep AudioCache's own entry/byte budgets; only add the tier.
    this.cache = new AudioCache(undefined, undefined, store)
  }

  /**
   * Enqueue text to be spoken. Splits into speakable units, assigns each an
   * inferred emotion, and starts the generate-ahead pump. Returns immediately —
   * synthesis + playback happen asynchronously and in order.
   */
  speak(text: string, opts: SpeakOptions): void {
    const clean = sanitizeForSpeech(text)
    if (!clean || !isPronounceable(clean)) return
    for (const unit of splitSentences(clean)) {
      if (!isPronounceable(unit)) continue
      this.queue.push(this.makeItem(unit, opts))
    }
    if (!this.pumping) {
      // pump() is fire-and-forget by design. A rejection escaping it (e.g. a
      // synthItem throw, a WAV parse failure) would otherwise go unhandled and
      // the queue would stall forever: pumping stays true via `finally` only on
      // the code paths that ran to completion, but a throw escapes entirely and
      // leaves nothing to reopen the loop. Catch → report → reopen empty.
      void this.pump().catch((err) => swallow(err, 'voice.pump_crashed', {}, 'error'))
    }
  }

  /** Something is queued or being synthesized — it will play unless interrupted. */
  busy(): boolean {
    return this.pumping || this.queue.length > 0
  }

  /**
   * Barge-in: flush the queue, cancel every in-flight synth, and tell the
   * renderer to hard-stop + clear its audio queue. One atomic interrupt.
   */
  interrupt(): void {
    this.epoch++
    this.queue = []
    try {
      this.ac.abort()
    } catch {
      /* ignore */
    }
    this.ac = new AbortController()
    this.bus.emit('voice:flush')
  }

  /** Synthesize a single line to a data-URL for Settings' voice preview (does
   *  not touch the queue or emit). Falls back to the fallback engine. */
  async synthOnce(text: string, opts: SpeakOptions): Promise<string | null> {
    const clean = sanitizeForSpeech(text)
    if (!clean || !isPronounceable(clean)) return null
    // Same param derivation as live speech (emotion inference + speed clamp), so
    // the Settings preview matches what the user will actually hear.
    const params: SynthParams = buildSynthParams(clean, opts)
    const ac = new AbortController()
    const clip = await this.synthWith(opts, clean, params, ac.signal)
    return clip ? this.toDataUrl(clip.wav) : null
  }

  /**
   * Pay the model-load cost UP FRONT, off the user's critical path.
   *
   * Nothing used to call `initialize()` except the first real synth, so the very
   * first sentence of a voice session waited 3–15 s for a torch model to build —
   * as pure silence, after the user had already finished speaking. `warm()` is
   * invoked when voice/island mode STARTS (alongside the STT warm-up that already
   * existed), which is the natural moment: the user is about to speak, so there
   * are seconds of genuinely free time.
   *
   * The active engine becomes fully inference-ready. Fully best-effort — every
   * failure degrades to the previous lazy-load behaviour and is logged, never
   * thrown.
   *
   * The configured fallback engine is deliberately NOT warmed. Loading a second
   * model on every voice start would cost RAM and seconds for the majority of
   * sessions where the server never falls over, and the substitute still works
   * when it does — paying the same first-line load cost a local engine has always
   * paid. Warming it is a follow-up only if the first fallback proves too slow.
   */
  async warm(opts: SpeakOptions): Promise<void> {
    const signal = this.ac.signal
    const plugin = this.registry.get(opts.engine)
    if (!plugin) {
      log.warn(`voice warm-up skipped: no such engine "${opts.engine}"`)
      return
    }
    try {
      if (!(await plugin.initialize())) {
        log.warn(`voice warm-up skipped: ${plugin.id} is not installed/available`)
        return
      }
      // Force the heavy graph to exist. Engines without a lazy graph implement
      // this as a no-op-cheap synth, so it is safe to always call.
      if (plugin.warmup) await plugin.warmup(signal)
    } catch (err) {
      // Not user-facing: the fallback (lazy load on first speech) is correct, just
      // slower. But warm-up failing EVERY time is exactly the 3–15 s first-turn
      // cliff this method exists to remove, so it is counted rather than only logged.
      swallow(err, 'voice.tts_warmup_failed', {}, 'warn')
    }
  }

  /** Release every model process (shutdown / engine swap). */
  async dispose(): Promise<void> {
    this.interrupt()
    // Memory tier only — the persisted clips are the point of the durable tier
    // and must outlive both dispose() and the process.
    this.cache.clear()
    // Reset the notice throttles so a later engine swap / re-init can surface
    // the notice again instead of staying suppressed from a previous failure.
    this.lastNoticeAt = 0
    this.fallbackNoticeSent = false
    await this.registry.disposeAll()
  }

  // ── scheduler ─────────────────────────────────────────────────────────────
  private makeItem(text: string, opts: SpeakOptions): Item {
    return {
      text,
      engine: opts.engine,
      fallbackEngine: opts.fallbackEngine ?? '',
      fallbackVoice: opts.fallbackVoice ?? '',
      params: buildSynthParams(text, opts),
      epoch: this.epoch,
      synth: null
    }
  }

  /**
   * The ordered generate-ahead loop. Starts synthesis for the head unit (and one
   * more, for lookahead) then awaits the head and emits it — so clips are
   * produced ahead of time but always played in order.
   */
  private async pump(): Promise<void> {
    this.pumping = true
    try {
      while (this.queue.length) {
        const head = this.queue[0]
        if (!head) break

        // Kick synthesis for the head + a lookahead window (bounded parallelism).
        for (let i = 0; i < Math.min(LOOKAHEAD, this.queue.length); i++) {
          const it = this.queue[i]
          if (it && !it.synth) it.synth = this.synthItem(it)
        }

        const myEpoch = head.epoch
        const wav = await head.synth

        // Interrupted mid-synth → the queue was reset; drop this result and
        // re-loop to pick up any freshly-queued (new-epoch) work.
        if (myEpoch !== this.epoch) continue
        if (this.queue[0] === head) this.queue.shift()

        if (wav) {
          const durationMs = wavDurationMs(wav)
          log.info(`voice:audio clip emitted (${wav.length} bytes, ${durationMs}ms, ${head.params.emotion})`)
          this.hooks.onClipEmitted?.(durationMs + head.params.prosody.gapMs)
          this.hooks.onPlaybackEmitted?.()
          // The pause to leave after THIS line travels with it: the emotion that
          // produced the clip is the only thing that knows how much space the
          // line needs, and the scheduler that needs it lives in the renderer.
          this.bus.emit('voice:audio', this.toDataUrl(wav), head.params.prosody.gapMs)
        } else {
          // No audio, and no substitute. The previous behaviour handed the text
          // to the renderer's Web Speech API, which this project's own audit
          // records as non-functional on Linux Electron — so it produced silence
          // while reporting success, and the voice loop then waited on playback
          // that never happened. `synthWith` has already emitted the specific
          // reason via notify(); this releases the turn so the mic reopens
          // instead of hanging on a clip that will never arrive.
          log.error('voice: no audio for this line — staying silent (no engine substitution)')
          this.hooks.onPlaybackEmitted?.()
        }
      }
    } finally {
      this.pumping = false
    }
  }

  /**
   * Synthesize one item: cache → active engine → configured fallback engine.
   *
   * The cache is keyed by the engine that actually PRODUCED a clip, not the one
   * that was selected. That distinction only became load-bearing with the
   * fallback: a line spoken by Kokoro during a cloud outage must not be served
   * from cache once the server is back, or the recovered engine would appear to
   * work while the user keeps hearing the substitute. Reading under the
   * selected engine's key and writing under the producing engine's key makes the
   * cache self-correcting — a cloud line caches under cloud only if cloud really
   * synthesized it.
   */
  private async synthItem(item: Item): Promise<Buffer | null> {
    const p = item.params
    const cached = await this.cache.load(AudioCache.key(item.engine, p.voice, p.speed, p.noise, p.emotion, item.text))
    if (cached) return cached
    const clip = await this.synthWith(
      {
        engine: item.engine,
        voice: p.voice,
        speed: p.speed,
        noise: p.noise,
        emotion: p.emotion,
        fallbackEngine: item.fallbackEngine,
        fallbackVoice: item.fallbackVoice
      },
      item.text,
      p,
      this.ac.signal
    )
    if (!clip) return null
    const voice = clip.engine === item.engine ? p.voice : item.fallbackVoice
    this.cache.set(AudioCache.key(clip.engine, voice, p.speed, p.noise, p.emotion, item.text), clip.wav)
    return clip.wav
  }

  /**
   * Synthesize with the selected engine, then — only if the user configured a
   * substitute for this engine — with that one.
   *
   * The substitution is opt-in and mirrors the STT dispatch exactly:
   *
   *  - No configured substitute (the default) → unchanged behaviour. A notice
   *    fires and the line is silent.
   *  - A configured substitute is tried for THIS line only. The primary is
   *    retried on every subsequent line, so a server that comes back is picked
   *    up on the next sentence with no latch to clear and no settings change.
   *  - `resolveTtsFallback` decides applicability, so a local engine never gains
   *    a substitute and the remote engine can never "fall back" to itself.
   *
   * Every local→local refusal that stood here before is kept: a substituted
   * engine is still the engine the user NAMED, so the Hindi/English mismatch is
   * reported rather than papered over, and the swap is never silent.
   */
  private async synthWith(opts: SpeakOptions, text: string, params: SynthParams, signal: AbortSignal): Promise<SynthClip | null> {
    const first = await this.tryEngine(opts.engine, opts.voice, text, params, signal)
    // An aborted line was interrupted, not failed — a barge-in must never spend
    // a second engine's load time talking over the user's next words.
    if (!first || signal.aborted) return null
    if ('wav' in first) return { wav: first.wav, engine: opts.engine }

    const fallback = resolveTtsFallback(opts.engine, opts.fallbackEngine)
    if (!fallback) {
      // The original failure path, unchanged: the reason named once per session, then silence.
      this.notify(first.reason)
      return null
    }

    const second = await this.tryEngine(fallback, opts.fallbackVoice ?? '', text, params, signal)
    if (!second || signal.aborted) return null
    if ('wav' in second) {
      log.warn(
        `voice: ${opts.engine} could not speak a ${text.length}-char line (${first.reason}) — ` +
          `substituted "${fallback}" for this line (retries "${opts.engine}" on the next one)`
      )
      this.notifyFallback(opts.engine, fallback)
      return { wav: second.wav, engine: fallback }
    }
    // Both engines failed. Report the PRIMARY's reason — it is the engine the
    // user selected and the one whose Settings entry needs attention — but never
    // claim the line is silent only because the primary failed, since the
    // substitute genuinely could not either.
    this.notify(`${first.reason}; fallback engine "${fallback}" failed too (${second.reason})`)
    log.error(`voice: both "${opts.engine}" and its fallback "${fallback}" produced no audio — staying silent`)
    return null
  }

  /**
   * One engine's attempt at one line: the audio it made, or why it could not.
   *
   * Returns `null` only when the attempt was ABORTED, which is not a failure —
   * nothing is reported for an interrupted line. Every other failure comes back
   * with a reason that is already phrased for the user, because the caller is
   * the only thing that knows whether the news is worth telling (a failing
   * primary that a substitute is about to cover is not). Never throws.
   */
  private async tryEngine(
    engineId: string,
    voice: string,
    text: string,
    params: SynthParams,
    signal: AbortSignal
  ): Promise<EngineAttempt> {
    const plugin = this.registry.get(engineId)
    if (!plugin) {
      const reason = `unknown voice engine "${engineId}" — pick an installed engine in Settings › Voice`
      log.error(`voice: ${reason}`)
      return { reason }
    }
    let reason: string
    try {
      if (!(await plugin.initialize())) {
        reason =
          engineId === 'chatterbox-cloud'
            ? 'cloud voice engine "chatterbox-cloud" is unreachable or not ready — check Settings › Voice cloud endpoint and token.'
            : `voice engine "${engineId}" is not installed — run npm run setup:voice`
      } else {
        const audio = await plugin.generate(text, { ...params, voice }, signal)
        if (audio) return { wav: audio.wav }
        reason = `voice engine "${engineId}" produced no audio`
      }
    } catch (err) {
      reason = `voice engine "${engineId}" failed: ${(err as Error).message}`
    }
    if (signal.aborted) return null
    log.error(`voice: ${reason} (${text.length}-char line)`)
    return { reason }
  }

  /** The "a different voice is speaking" notice, one per session. */
  private notifyFallback(primary: string, fallback: string): void {
    if (this.fallbackNoticeSent) return
    this.fallbackNoticeSent = true
    this.hooks.onFallbackEngine?.(primary, fallback)
  }

  private toDataUrl(wav: Buffer): string {
    return `data:audio/wav;base64,${wav.toString('base64')}`
  }

  /** Fire the synth-unavailable notice.
   *
   *  NOT a strict once-per-session latch: the latch exists to avoid spamming the
   *  same toast for every line of a reply, but it previously reset ONLY on
   *  dispose(). So a cloud engine that timed out on one line stayed silent for the
   *  REST of the session — which is exactly the reported symptom (short replies
   *  speak, then the voice goes quiet for every later message with no notice).
   *
   *  Re-notify on a SPACED interval instead: the owner learns the voice is down
   *  again after it recovers-and-fails-again, without one toast per line.
   */
  private notify(detail: string): void {
    const now = Date.now()
    if (this.lastNoticeAt > 0 && now - this.lastNoticeAt < NOTIFY_REPEAT_MS) return
    this.lastNoticeAt = now
    this.hooks.onSynthUnavailable?.(detail)
  }
}

/**
 * How long a WAV clip will play, in ms, read from its own header.
 *
 * Read rather than assumed: engines differ (Kokoro 24 kHz, Piper 22.05 kHz), and
 * the number is used to bound how long the assistant may still be audible — a
 * wrong rate there would either reopen the microphone during playback or hold it
 * shut past the end. Falls back to 0 for anything unparseable, which makes the
 * caller's backstop fire early rather than never.
 */
export function wavDurationMs(wav: Buffer): number {
  // Canonical RIFF/WAVE: byte rate at 28, and the data chunk is located rather
  // than assumed to start at 44 — plugins may emit LIST/fact chunks first.
  if (wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') return 0
  const byteRate = wav.readUInt32LE(28)
  if (byteRate <= 0) return 0
  let at = 12
  while (at + 8 <= wav.length) {
    const id = wav.toString('ascii', at, at + 4)
    const size = wav.readUInt32LE(at + 4)
    if (id === 'data') return Math.round((Math.min(size, wav.length - (at + 8)) / byteRate) * 1000)
    at += 8 + size + (size % 2) // chunks are word-aligned
  }
  return 0
}

/** Keep the combined user-rate × emotion multiplier within a sane band. */
function clampSpeed(speed: number): number {
  return Math.min(2.0, Math.max(0.5, speed))
}

/**
 * Single source of truth for synth params — emotion inference plus the resolved
 * prosody — shared by live speech (makeItem) and the Settings preview
 * (synthOnce), so an audition sounds exactly like the real thing.
 *
 * The user's controls stay authoritative: emotion only ever scales them, and
 * both products are clamped, so a strongly-expressive emotion can't push a
 * deliberately flat or slow voice outside the range the user chose.
 */
function buildSynthParams(text: string, opts: SpeakOptions): SynthParams {
  const emotion = opts.emotion ?? inferEmotion(text)
  const prosody = prosodyFor(emotion)
  return {
    voice: opts.voice,
    speed: clampSpeed(opts.speed * prosody.rate),
    noise: clamp01(opts.noise * prosody.variation),
    emotion,
    prosody
  }
}

/** Clamp a 0–1 prosody control (Piper's noise scales live in this range). */
function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v))
}

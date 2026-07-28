import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { IEventBus } from '../../contracts'
import type { PluginRegistry } from '../plugins/PluginRegistry'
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
 * Short lines pre-synthesized during {@link VoiceRuntime.warm} so they replay
 * from cache with ZERO inference latency.
 *
 * The cache was previously never pre-populated, so its own promise ("a repeated
 * line replays instantly") could only pay off the SECOND time a phrase occurred
 * in one session — which for conversational openers is almost never. These are
 * the lines the engine emits on its own initiative (acknowledgement + the
 * thinking backchannel), so they are exactly the ones that must never wait on a
 * model: they exist to cover latency, and would otherwise add some.
 */
const WARM_PHRASES = ['One moment.', 'Let me check.', 'Got it.', 'Working on it.'] as const

/** One queued speakable unit and its in-flight synthesis. */
interface Item {
  text: string
  engine: string
  params: SynthParams
  epoch: number
  synth: Promise<Buffer | null> | null
}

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
  private noticeSent = false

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
    if (!this.pumping) void this.pump()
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
    const wav = await this.synthWith(opts.engine, clean, params, ac.signal)
    return wav ? this.toDataUrl(wav) : null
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
   * Two effects: the active engine is fully inference-ready, and {@link WARM_PHRASES}
   * are synthesized into the cache so the acknowledgement/backchannel lines are
   * instant. Fully best-effort — every failure degrades to the previous
   * lazy-load behaviour and is logged, never thrown.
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
      if (signal.aborted) return

      // Pre-seed the cache with the lines the engine says on its own initiative.
      // Sequential on purpose: these run on a just-loaded model and parallel
      // inference would compete with the user's first real sentence.
      const engine = plugin.id
      for (const phrase of WARM_PHRASES) {
        if (signal.aborted) return
        const params = buildSynthParams(phrase, { ...opts, engine })
        const key = AudioCache.key(engine, params.voice, params.speed, params.noise, params.emotion, phrase)
        // A previous run already synthesized this line → load it from disk into
        // memory instead of paying inference again. This is why the FIRST turn
        // after a cold start can have an instant backchannel.
        if (await this.cache.load(key)) continue
        const wav = await this.synthWith(engine, phrase, params, signal)
        if (wav) this.cache.set(key, wav)
      }
    } catch (err) {
      // Not user-facing: the fallback (lazy load on first speech) is correct, just
      // slower. But warm-up failing EVERY time is exactly the 3–15 s first-turn
      // cliff this method exists to remove, so it is counted rather than only logged.
      swallow(err, 'voice.tts_warmup_failed', {}, 'warn')
    }
  }

  /**
   * Speak a short line ONLY if it is already cached — used for the thinking
   * backchannel, where the whole point is to cover latency. Returns false when
   * it is not cached, so the caller stays silent rather than making the user
   * wait on a model to tell them it is thinking. Never enqueues synthesis.
   */
  speakIfCached(text: string, opts: SpeakOptions): boolean {
    const params = buildSynthParams(text, opts)
    const key = AudioCache.key(opts.engine, params.voice, params.speed, params.noise, params.emotion, text)
    const wav = this.cache.get(key)
    if (!wav) return false
    this.hooks.onClipEmitted?.(wavDurationMs(wav) + params.prosody.gapMs)
    this.hooks.onPlaybackEmitted?.()
    this.bus.emit('voice:audio', this.toDataUrl(wav), params.prosody.gapMs)
    return true
  }

  /** Release every model process (shutdown / engine swap). */
  async dispose(): Promise<void> {
    this.interrupt()
    // Memory tier only — the persisted clips are the point of the durable tier
    // and must outlive both dispose() and the process.
    this.cache.clear()
    // Reset the one-shot "synth unavailable" latch so a later engine swap /
    // re-init can surface the notice again instead of staying permanently
    // suppressed from a previous session's failure.
    this.noticeSent = false
    await this.registry.disposeAll()
  }

  // ── scheduler ─────────────────────────────────────────────────────────────
  private makeItem(text: string, opts: SpeakOptions): Item {
    return { text, engine: opts.engine, params: buildSynthParams(text, opts), epoch: this.epoch, synth: null }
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

  /** Synthesize one item: cache → active engine → fallback engine. */
  private async synthItem(item: Item): Promise<Buffer | null> {
    const key = AudioCache.key(item.engine, item.params.voice, item.params.speed, item.params.noise, item.params.emotion, item.text)
    const cached = await this.cache.load(key)
    if (cached) return cached
    const wav = await this.synthWith(item.engine, item.text, item.params, this.ac.signal)
    if (wav) this.cache.set(key, wav)
    return wav
  }

  /**
   * Synthesize with the selected engine — and ONLY that engine.
   *
   * There is deliberately no substitute engine. A silent swap to another model
   * was worse than failing: the user chose a specific voice, the app answered in
   * a different one, and nothing anywhere said so. It is actively wrong now that
   * only one engine (Kokoro) speaks Hindi — falling back to KittenTTS would
   * answer a Hindi question in an English-only voice and read the Devanagari as
   * gibberish. A failure here surfaces as a notice and real silence, which is
   * diagnosable; the wrong voice is not.
   */
  private async synthWith(engineId: string, text: string, params: SynthParams, signal: AbortSignal): Promise<Buffer | null> {
    const plugin = this.registry.get(engineId)
    if (!plugin) {
      this.notify(`unknown voice engine "${engineId}" — pick an installed engine in Settings › Voice`)
      log.error(`voice: no such engine "${engineId}"; not substituting another voice`)
      return null
    }
    try {
      if (!(await plugin.initialize())) {
        this.notify(`voice engine "${engineId}" is not installed — run npm run setup:voice`)
        log.error(`voice: engine "${engineId}" unavailable; not substituting another voice`)
        return null
      }
      const audio = await plugin.generate(text, params, signal)
      if (audio) return audio.wav
      if (signal.aborted) return null
      this.notify(`voice engine "${engineId}" produced no audio`)
      log.error(`voice: ${engineId} returned no audio for a ${text.length}-char line`)
      return null
    } catch (err) {
      if (signal.aborted) return null
      this.notify(`voice engine "${engineId}" failed: ${(err as Error).message}`)
      log.error(`${engineId} synth error:`, (err as Error).message)
      return null
    }
  }

  private toDataUrl(wav: Buffer): string {
    return `data:audio/wav;base64,${wav.toString('base64')}`
  }

  /** Fire the one-time synth-unavailable hook (deduped for the session). */
  private notify(detail: string): void {
    if (this.noticeSent) return
    this.noticeSent = true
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

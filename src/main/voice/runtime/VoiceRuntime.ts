import { createLogger } from '@shared/logger'
import type { IEventBus } from '../../contracts'
import type { PluginRegistry } from '../plugins/PluginRegistry'
import type { SpeakOptions, SynthParams, RuntimeHooks } from './types'
import { sanitizeForSpeech, isPronounceable } from './text'
import { splitSentences } from './SentenceSplitter'
import { inferEmotion, speedFor } from './EmotionAnalyzer'
import { AudioCache } from './Cache'

const log = createLogger('voice:runtime')

/** How many upcoming units may synthesize in parallel while one plays. */
const LOOKAHEAD = 2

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
  private readonly cache = new AudioCache()
  private queue: Item[] = []
  private pumping = false
  private epoch = 0
  private ac = new AbortController()
  private noticeSent = false

  constructor(
    private readonly bus: IEventBus,
    private readonly registry: PluginRegistry,
    private readonly hooks: RuntimeHooks = {}
  ) {}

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

  /** Release every model process (shutdown / engine swap). */
  async dispose(): Promise<void> {
    this.interrupt()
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
          log.info(`voice:audio clip emitted (${wav.length} bytes)`)
          this.hooks.onClipEmitted?.()
          this.hooks.onPlaybackEmitted?.()
          this.bus.emit('voice:audio', this.toDataUrl(wav))
        } else {
          // Synthesis unavailable → renderer's Web Speech fallback (may be silent
          // on Linux; the notice tells the user how to enable real TTS).
          log.warn('voice: TTS synth returned no audio — falling back to Web Speech (silent on Linux Electron)')
          this.notify('no audio from the TTS engine')
          this.hooks.onPlaybackEmitted?.()
          this.bus.emit('voice:speak', head.text)
        }
      }
    } finally {
      this.pumping = false
    }
  }

  /** Synthesize one item: cache → active engine → fallback engine. */
  private async synthItem(item: Item): Promise<Buffer | null> {
    const key = AudioCache.key(item.engine, item.params.voice, item.params.speed, item.params.noise, item.params.emotion, item.text)
    const cached = this.cache.get(key)
    if (cached) return cached
    const wav = await this.synthWith(item.engine, item.text, item.params, this.ac.signal)
    if (wav) this.cache.set(key, wav)
    return wav
  }

  /** Try the requested engine, then the fallback (Kitten) if it produced nothing. */
  private async synthWith(engineId: string, text: string, params: SynthParams, signal: AbortSignal): Promise<Buffer | null> {
    const plugin = this.registry.get(engineId)
    if (plugin) {
      try {
        if (await plugin.initialize()) {
          const audio = await plugin.generate(text, params, signal)
          if (audio) return audio.wav
        }
      } catch (err) {
        log.warn(`${engineId} synth error:`, (err as Error).message)
      }
    }
    if (signal.aborted) return null
    // Fall back so the user still hears a voice when the chosen engine is down.
    if (!plugin || plugin.id !== this.registry.fallbackId) {
      const fb = this.registry.fallback()
      if (fb) {
        try {
          if (await fb.initialize()) {
            const audio = await fb.generate(text, { ...params, voice: fb.defaultVoice() }, signal)
            if (audio) return audio.wav
          }
        } catch (err) {
          log.warn('fallback synth error:', (err as Error).message)
        }
      }
    }
    return null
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

/** Keep the combined user-rate × emotion multiplier within a sane band. */
function clampSpeed(speed: number): number {
  return Math.min(2.0, Math.max(0.5, speed))
}

/** Single source of truth for synth params (emotion inference + clamped speed),
 *  shared by live speech (makeItem) and the Settings preview (synthOnce). */
function buildSynthParams(text: string, opts: SpeakOptions): SynthParams {
  const emotion = opts.emotion ?? inferEmotion(text)
  return { voice: opts.voice, speed: clampSpeed(opts.speed * speedFor(emotion)), noise: opts.noise, emotion }
}

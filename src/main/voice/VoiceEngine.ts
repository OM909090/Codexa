import { rm } from 'node:fs/promises'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type {
  AgentControl,
  AgentEvent,
  VoiceEngineInfo,
  VoiceOption,
  VoiceState,
  VoiceStatus
} from '@shared/types'
import type { IChatService, IConfigService, IEventBus, IVoiceEngine } from '../contracts'
import { emitChannelHealth } from '../core/channelHealth'
import { EchoGuard } from './echoGuard'
import { hasDevanagari } from './plugins/scriptRouting'
import { PluginRegistry } from './plugins/PluginRegistry'
import { previewLine } from './runtime/previewText'
import type { SpeakOptions } from './runtime/types'
import { VoiceRuntime } from './runtime/VoiceRuntime'
import {
  DEFAULT_STT_MODEL,
  disposeStt,
  sttLanguageMismatch,
  transcribe,
  transcribeWav,
  warmupStt
} from './stt/SpeechToText'
import { isNoiseTranscript } from './transcriptGuards'

const log = createLogger('voice:engine')

/**
 * Hidden cue that makes the assistant greet the user in its own words on
 * entering hands-free mode, rather than reading a canned line. Spoken via the
 * normal streamed-reply path (the `say` tool is disabled for voice turns), so it
 * comes out in whatever language/voice the model chooses.
 */
const ISLAND_WELCOME =
  '(System cue: the user just switched you into hands-free voice mode. Reply with a warm, natural ' +
  'ONE-sentence greeting that tells them you are listening. Just write the greeting as your normal ' +
  'reply — do not call any tool, and do not ask what they need.)'

/** Smallest aggregation window we will honor (ms), so a 0 setting still debounces. */
const MIN_AGGREGATE_MS = 250

/**
 * Grace added on top of a clip's real duration before the drain backstop fires.
 * Generous on purpose: firing early is what makes the assistant hear itself, and
 * the renderer's own drain report normally lands well before this.
 */
const DRAIN_BACKSTOP_MARGIN_MS = 1_500

/**
 * Streaming sentence chunker.
 *
 * The agent streams its reply token-by-token; we want the speaker to start
 * talking as soon as the FIRST sentence is complete instead of after the whole
 * reply. It buffers deltas and flushes only up to the last sentence terminator
 * that is followed by whitespace (so "3.14" / "v2.0" are never split), plus any
 * newline. The trailing incomplete clause stays buffered until more text (or the
 * final flush) completes it.
 */
class StreamingSpeaker {
  private buf = ''
  /** Terminator followed by whitespace, or a hard newline. */
  private static readonly BOUNDARY = /[.!?…।॥](?=\s)|\n/g

  constructor(private readonly sink: (sentence: string) => void) {}

  push(delta: string): void {
    if (!delta) return
    this.buf += delta
    StreamingSpeaker.BOUNDARY.lastIndex = 0
    let end = -1
    let m: RegExpExecArray | null
    while ((m = StreamingSpeaker.BOUNDARY.exec(this.buf)) !== null) end = m.index + 1
    if (end <= 0) return
    const ready = this.buf.slice(0, end).trim()
    this.buf = this.buf.slice(end)
    if (ready) this.sink(ready)
  }

  /** Speak whatever remains (the reply's final clause). */
  flush(): void {
    const rest = this.buf.trim()
    this.buf = ''
    if (rest) this.sink(rest)
  }

  reset(): void {
    this.buf = ''
  }
}

/**
 * The simple voice engine — one small state machine behind `IVoiceEngine`.
 *
 * It replaces the actor runtime with a direct, readable loop that mirrors the
 * user's mental model:
 *
 *   idle → (island) greet → listening → [2 s aggregation] → thinking → speaking → listening
 *
 * The heavy lifting still lives in the pieces that already work well and are NOT
 * touched here: `useContinuousListen` (renderer VAD + echo-cancelled capture),
 * the persistent Whisper worker (`SpeechToText`), and the generate-ahead
 * `VoiceRuntime` (TTS). This class only orchestrates them.
 *
 * Concurrency is deliberately half-duplex: exactly one turn at a time. New
 * speech while a turn is running is a BARGE-IN — it stops the reply and starts a
 * fresh turn — not a second parallel conversation. That is the whole point of
 * going back to "simple".
 */
export class VoiceEngine implements IVoiceEngine {
  private readonly registry = new PluginRegistry()
  private readonly runtime: VoiceRuntime
  private readonly echo = new EchoGuard()
  private readonly speaker: StreamingSpeaker
  private readonly unsubs: Array<() => void> = []

  /** Last projected state, so `voice:state` is emitted only on real change. */
  private projected: VoiceState = { status: 'idle' }

  // ── state machine ─────────────────────────────────────────────────────────
  /** null = not in a voice session; otherwise how the mic is open. */
  private mode: 'push' | 'continuous' | null = null
  /** True for the whole hands-free island session (drives renderer audio + capture). */
  private island = false
  /** The in-flight agent turn, if any. */
  private turn: { taskId: string } | null = null
  /** Utterances captured but not yet dispatched (the 2 s aggregation buffer). */
  private pending: string[] = []
  private aggTimer: ReturnType<typeof setTimeout> | null = null
  /** Sound may still be coming out of the speaker (gates the mic). */
  private audible = false
  private drainBackstop: ReturnType<typeof setTimeout> | null = null
  private audibleUntil = 0
  private lastTranscript = ''
  /** True while the agent is driving the desktop — suppresses wake ingestion. */
  private agentControl = false
  /** One interim transcription at a time (captions are best-effort). */
  private interimBusy = false
  private ttsNoticeSent = false
  private ttsLangNoticeSent = false

  constructor(
    private readonly bus: IEventBus,
    private readonly chat: IChatService,
    private readonly config: IConfigService
  ) {
    this.runtime = new VoiceRuntime(bus, this.registry, {
      onClipEmitted: (durationMs) => this.onClipEmitted(durationMs),
      onSynthUnavailable: (detail) => this.emitSetupNotice(detail)
    })
    this.speaker = new StreamingSpeaker((sentence) => this.speakSentence(sentence))

    // The streamed reply of OUR voice turn becomes speech; everything else on the
    // bus is ignored. Filtering by task id is what keeps a background typed turn
    // or a channel reply from being spoken into the room.
    this.unsubs.push(this.bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent)))
    this.unsubs.push(
      this.bus.on('agent:control', (c) => {
        const ctrl = c as AgentControl
        if (ctrl.surface === 'desktop') this.agentControl = ctrl.active
      })
    )
    this.unsubs.push(this.bus.on('settings:changed', () => this.onSettingsChanged()))

    if (this.config.get().voice.enabled) this.warmModels('boot')
  }

  // ── IVoiceEngine ──────────────────────────────────────────────────────────

  start(): Promise<void> {
    if (!this.config.get().voice.enabled) {
      log.debug('voice disabled — ignoring start()')
      return Promise.resolve()
    }
    this.warmModels('mic-start')
    // Don't downgrade an active island session to push-to-talk.
    if (this.mode !== 'continuous') this.mode = 'push'
    this.publish()
    emitChannelHealth(this.bus, { channel: 'voice', status: 'connected' })
    return Promise.resolve()
  }

  stop(): Promise<void> {
    const wasActive = this.projected.status !== 'idle'
    this.abandonTurn()
    this.clearAggregate()
    this.pending = []
    this.echo.clear()
    this.mode = null
    this.island = false
    this.publish()
    emitChannelHealth(this.bus, { channel: 'voice', status: 'disconnected' })
    if (wasActive) {
      this.bus.emit('voice:notice', { level: 'info', reason: 'lifecycle', message: 'Voice stopped.' })
    }
    return Promise.resolve()
  }

  ingestAudio(audioBase64: string): Promise<void> {
    return this.onFinalClip(audioBase64)
  }

  async ingestInterim(audioBase64: string): Promise<void> {
    // Captions only, best-effort: one at a time, and never while the assistant is
    // audible (that text would be the assistant's own voice).
    if (!audioBase64 || this.interimBusy || this.audible) return
    const v = this.config.get().voice
    this.interimBusy = true
    try {
      const text = (await transcribe(audioBase64, v.sttModel || DEFAULT_STT_MODEL, v.sttTimeoutMs)).trim()
      if (text && !isNoiseTranscript(text) && !this.echo.matches(text, Date.now())) {
        this.lastTranscript = text
        this.bus.emit('voice:transcript', text)
      }
    } catch (err) {
      // Best-effort: a failed interim just means no live caption this tick.
      swallow(err, 'voice.interim_transcribe_failed')
    } finally {
      this.interimBusy = false
    }
  }

  bargeIn(): void {
    // Stop the spoken reply and cancel its turn, but stay in the session and keep
    // listening — the words the user is now saying become the next input.
    if (!this.turn && !this.audible && this.runtime) this.runtime.interrupt()
    this.abandonTurn()
    this.publish()
  }

  enterIslandMode(): void {
    if (!this.config.get().voice.enabled) return
    if (this.mode === 'continuous') return
    this.warmModels('island-entry')
    // Open the permanent voice session in the UI so the conversation is visible.
    this.chat.openVoiceSession()
    this.island = true
    this.mode = 'continuous'
    this.echo.clear()
    this.publish()
    emitChannelHealth(this.bus, { channel: 'voice', status: 'connected', detail: 'island mode' })
    if (this.config.get().voice.islandWelcome) this.greet()
  }

  onPlaybackIdle(): void {
    // The renderer is authoritative for when sound actually stopped — this is what
    // re-opens the microphone gate. The backstop only covers a report that never
    // arrives.
    this.clearDrainBackstop()
    this.audibleUntil = 0
    if (!this.audible) return
    this.audible = false
    this.publish()
  }

  state(): VoiceState {
    return { ...this.projected }
  }

  listVoices(): VoiceOption[] {
    return this.registry.listVoices(this.config.get().voice.engine)
  }

  catalog(): Promise<VoiceEngineInfo[]> {
    return this.registry.describe()
  }

  preview(voice: string): Promise<string | null> {
    const v = this.config.get().voice
    return this.runtime.synthOnce(previewLine(voice, this.registry.listVoices(v.engine)), {
      engine: v.engine,
      voice,
      speed: v.rate,
      noise: v.piperNoise
    })
  }

  // ── extras the wake-word engine calls on the concrete class ───────────────

  /** The offline wake word fired; reflect listening while the clip is captured. */
  onWakeDetected(): void {
    if (this.mode !== 'continuous') this.mode = 'push'
    this.bus.emit('voice:transcript', 'Listening…')
    this.publish()
  }

  /**
   * A locally-captured 16 kHz WAV from the offline wake worker. Transcribed here
   * (it is already on disk in the model's format) and re-entered as a normal
   * push-mode utterance, then deleted no matter what.
   */
  async ingestWavFile(wavPath: string): Promise<void> {
    const v = this.config.get().voice
    if (!v.enabled || this.mode === 'continuous' || this.agentControl) {
      await rm(wavPath, { force: true }).catch((err) => log.debug('could not remove a wake WAV:', err))
      return
    }
    try {
      const text = (await transcribeWav(wavPath, v.sttModel || DEFAULT_STT_MODEL, v.sttTimeoutMs)).trim()
      if (!text || isNoiseTranscript(text) || this.echo.matches(text, Date.now())) return
      if (this.mode === null) this.mode = 'push'
      this.lastTranscript = text
      this.bus.emit('voice:transcript', text)
      this.pending.push(text)
      this.flushAggregate() // wake word is an explicit single utterance — dispatch now
    } catch (err) {
      log.error('wake transcription failed:', err)
      emitChannelHealth(this.bus, { channel: 'voice', status: 'degraded', detail: 'speech-to-text unavailable' })
    } finally {
      await rm(wavPath, { force: true }).catch((err) => log.debug('could not remove a wake WAV:', err))
    }
  }

  async dispose(): Promise<void> {
    this.clearAggregate()
    this.clearDrainBackstop()
    for (const un of this.unsubs) un()
    this.unsubs.length = 0
    if (this.turn) this.chat.cancel(this.turn.taskId)
    this.turn = null
    await Promise.all([this.runtime.dispose(), disposeStt()])
  }

  // ── capture → transcript → aggregation ────────────────────────────────────

  private async onFinalClip(audioBase64: string): Promise<void> {
    if (!audioBase64) return
    const v = this.config.get().voice
    let text: string
    try {
      text = (await transcribe(audioBase64, v.sttModel || DEFAULT_STT_MODEL, v.sttTimeoutMs)).trim()
    } catch (err) {
      log.error('transcription failed:', err)
      emitChannelHealth(this.bus, { channel: 'voice', status: 'degraded', detail: 'speech-to-text unavailable' })
      this.bus.emit('voice:notice', {
        level: 'warn',
        reason: 'stt-unavailable',
        message: 'Could not transcribe what you said.',
        hint: 'Check the speech-to-text model in Settings › Voice, or run: npm run setup:voice'
      })
      return
    }
    if (!text || isNoiseTranscript(text)) return
    // Self-capture guard: the assistant's own voice bleeding back through the mic
    // must never become a turn, or it answers itself forever.
    if (this.echo.matches(text, Date.now())) {
      log.debug('dropped a transcript that matched the assistant’s own recent speech (echo)')
      return
    }
    // Speech while a turn is live is a barge-in: cut the reply and start fresh.
    if (this.turn || this.audible) this.bargeIn()

    this.lastTranscript = text
    this.bus.emit('voice:transcript', text)
    this.pending.push(text)

    if (this.mode === 'continuous') this.armAggregate()
    else this.flushAggregate()
    this.publish()
  }

  /**
   * (Re)start the aggregation window. Every new utterance pushes the deadline out,
   * so a user who keeps talking in bursts is answered ONCE, after they finally
   * pause for the whole window — the "wait 2 s for more" behaviour.
   */
  private armAggregate(): void {
    if (this.aggTimer) clearTimeout(this.aggTimer)
    const ms = Math.max(MIN_AGGREGATE_MS, this.config.get().voice.aggregateMs)
    this.aggTimer = setTimeout(() => {
      this.aggTimer = null
      this.flushAggregate()
    }, ms)
    if (typeof this.aggTimer.unref === 'function') this.aggTimer.unref()
  }

  private clearAggregate(): void {
    if (!this.aggTimer) return
    clearTimeout(this.aggTimer)
    this.aggTimer = null
  }

  /** Dispatch the aggregated utterances as one agent turn. */
  private flushAggregate(): void {
    this.clearAggregate()
    const text = this.pending.join(' ').replace(/\s+/g, ' ').trim()
    this.pending = []
    if (!text) {
      this.publish()
      return
    }
    this.dispatchTurn(text, false).catch((err) => log.warn('voice turn dispatch failed:', err))
  }

  // ── turn lifecycle ────────────────────────────────────────────────────────

  private greet(): void {
    this.dispatchTurn(ISLAND_WELCOME, true).catch((err) => log.warn('island greeting failed:', err))
  }

  private async dispatchTurn(text: string, hidden: boolean): Promise<void> {
    this.speaker.reset()
    this.publish() // thinking (turn will be set momentarily)
    try {
      const { taskId } = await this.chat.start('assistant', text, {
        conversationId: 'voice',
        voice: true,
        island: this.island,
        hidden
      })
      this.turn = { taskId }
      this.publish()
    } catch (err) {
      log.error('could not start a voice turn:', err)
      this.turn = null
      this.bus.emit('voice:notice', {
        level: 'error',
        reason: 'runtime-error',
        message: 'The assistant could not start on that request.'
      })
      this.publish()
    }
  }

  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev) || !this.turn || ev.taskId !== this.turn.taskId) return
    switch (ev.type) {
      case 'text_delta':
        this.speaker.push(ev.text)
        return
      case 'error':
        this.bus.emit('voice:notice', {
          level: 'error',
          reason: 'runtime-error',
          message: trimForSpeech(ev.message) || 'Something went wrong while answering.'
        })
        this.endTurn()
        return
      case 'done':
        this.endTurn()
        return
      default:
        return
    }
  }

  /** The agent finished (or errored): speak the trailing clause and release the turn. */
  private endTurn(): void {
    this.turn = null
    this.speaker.flush()
    // If audio is (or will be) playing, `audible` keeps us in `speaking` until the
    // renderer reports drain. If nothing was ever spoken, we fall straight back to
    // listening here.
    this.publish()
  }

  /** Cancel the in-flight turn and stop any audio. Leaves the session/mode intact. */
  private abandonTurn(): void {
    this.clearDrainBackstop()
    this.audibleUntil = 0
    this.audible = false
    this.speaker.reset()
    this.runtime.interrupt()
    if (this.turn) {
      this.chat.cancel(this.turn.taskId)
      this.turn = null
    }
  }

  // ── speech ────────────────────────────────────────────────────────────────

  private speakSentence(text: string): void {
    const clean = text.trim()
    if (!clean) return
    this.checkTtsLanguage(clean)
    // Remember it BEFORE it plays, so its echo through the mic is recognised.
    this.echo.remember(clean, Date.now())
    this.runtime.speak(clean, this.synthOptions())
  }

  private onClipEmitted(durationMs: number): void {
    const wasAudible = this.audible
    this.audible = true
    this.armDrainBackstop(durationMs)
    if (!wasAudible) this.publish() // → speaking
  }

  /**
   * Release the mic gate if the renderer's drain report never arrives. `audible`
   * gates the microphone, so getting it wrong is harmful both ways — cleared too
   * early the mic records the assistant; never cleared the mic stays shut. This is
   * deliberately LATE (clip length + margin) so it never races a working renderer.
   */
  private armDrainBackstop(durationMs: number): void {
    const now = Date.now()
    this.audibleUntil = Math.max(this.audibleUntil, now) + Math.max(0, durationMs)
    this.clearDrainBackstop()
    const wait = this.audibleUntil - now + DRAIN_BACKSTOP_MARGIN_MS
    this.drainBackstop = setTimeout(() => {
      this.drainBackstop = null
      this.audibleUntil = 0
      if (!this.audible) return
      log.warn(`no playback-idle report ${wait}ms after the last clip — releasing the microphone gate`)
      this.audible = false
      this.publish()
    }, wait)
    if (typeof this.drainBackstop.unref === 'function') this.drainBackstop.unref()
  }

  private clearDrainBackstop(): void {
    if (!this.drainBackstop) return
    clearTimeout(this.drainBackstop)
    this.drainBackstop = null
  }

  // ── projection ──────────────────────────────────────────────────────────

  /**
   * Internal state → the renderer's `VoiceState`.
   *
   * Mirrors the retired vox projection so the island UI is unchanged: a THINKING
   * turn in island mode stays `listening` (the mic is deliberately held open for
   * barge-in) with the `thinking` flag carrying the distinction, while a speaking
   * turn is `speaking`.
   */
  private project(): VoiceState {
    if (!this.mode) return { status: 'idle' }
    const turnActive = this.turn !== null
    const thinking = turnActive && !this.audible
    const status: VoiceStatus = this.audible
      ? 'speaking'
      : thinking
        ? this.island
          ? 'listening'
          : 'processing'
        : 'listening'

    const state: VoiceState = { status }
    if (this.lastTranscript) state.transcript = this.lastTranscript
    if (this.island) {
      state.island = true
      if (status === 'listening') {
        state.continuous = true
        state.autoCapture = true
      }
    }
    if (thinking) state.thinking = true
    return state
  }

  private publish(): void {
    const next = this.project()
    if (sameVoiceState(next, this.projected)) return
    this.projected = next
    this.bus.emit('voice:state', next)
  }

  // ── models / language / notices ───────────────────────────────────────────

  private synthOptions(): SpeakOptions {
    const v = this.config.get().voice
    return {
      engine: v.engine,
      voice: v.voices[v.engine] || this.registry.defaultVoiceForEngine(v.engine),
      speed: v.rate,
      noise: v.piperNoise
    }
  }

  /** Pay the STT + TTS model-load cost up front, off the user's first utterance. */
  private warmModels(reason: string): void {
    const v = this.config.get().voice
    warmupStt(v.sttModel, v.sttTimeoutMs).catch((err) => log.warn(`STT warm-up failed (${reason}):`, err))
    this.runtime.warm(this.synthOptions()).catch((err) => log.warn(`TTS warm-up failed (${reason}):`, err))
    this.checkSttLanguage()
  }

  /** Warn when the ear (STT model) cannot hear the language the mouth (voice) speaks. */
  private checkSttLanguage(): void {
    const v = this.config.get().voice
    const voiceId = v.voices[v.engine] || this.registry.defaultVoiceForEngine(v.engine)
    const lang = this.registry.listVoices(v.engine).find((o) => o.id === voiceId)?.lang
    const problem = sttLanguageMismatch(v.sttModel || DEFAULT_STT_MODEL, lang)
    if (!problem) return
    log.warn(problem)
    this.bus.emit('voice:notice', {
      level: 'warn',
      reason: 'runtime-error',
      message: problem,
      hint: `Settings › Voice › STT model — choose a multilingual model (e.g. "${DEFAULT_STT_MODEL}" or "small", without the .en suffix).`
    })
  }

  /**
   * Warn (once) when the reply is Hindi but the selected engine cannot speak it.
   * Only Kokoro speaks Hindi here; Piper/Kitten would read Devanagari as gibberish
   * or silence, so the user needs to know to switch rather than hear nonsense.
   */
  private checkTtsLanguage(text: string): void {
    if (this.ttsLangNoticeSent) return
    if (!hasDevanagari(text)) return
    if (this.config.get().voice.engine === 'kokoro') return
    this.ttsLangNoticeSent = true
    this.bus.emit('voice:notice', {
      level: 'warn',
      reason: 'tts-unavailable',
      message: 'The selected voice cannot speak Hindi — only Kokoro does.',
      hint: 'Settings › Voice › Engine — choose Kokoro for Hindi + English in one voice.'
    })
  }

  private emitSetupNotice(detail: string): void {
    if (this.ttsNoticeSent) return
    this.ttsNoticeSent = true
    this.bus.emit('voice:notice', {
      level: 'warn',
      reason: 'tts-unavailable',
      message: `Voice replies are silent — ${detail}.`,
      hint: 'Run: npm run setup:voice'
    })
  }

  private onSettingsChanged(): void {
    const v = this.config.get().voice
    if (!v.enabled && this.mode) {
      this.stop().catch((err) => log.warn('stopping voice after it was disabled failed:', err))
      return
    }
    if (v.enabled) this.warmModels('settings-change')
  }
}

/** Clip an error/summary to something worth hearing or showing. */
function trimForSpeech(s: string): string {
  const clean = (s ?? '').replace(/\s+/g, ' ').trim()
  return clean.length <= 160 ? clean : `${clean.slice(0, 159)}…`
}

function sameVoiceState(a: VoiceState, b: VoiceState): boolean {
  return (
    a.status === b.status &&
    a.transcript === b.transcript &&
    a.island === b.island &&
    a.continuous === b.continuous &&
    a.autoCapture === b.autoCapture &&
    a.followUp === b.followUp &&
    a.thinking === b.thinking &&
    a.queued === b.queued
  )
}

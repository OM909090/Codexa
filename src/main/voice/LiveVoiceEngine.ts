import { rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type {
  AgentEvent,
  ChannelHealth,
  CloudServerConfigPatch,
  CloudTtsProbe,
  VoiceActivity,
  VoiceEngineInfo,
  VoiceOption,
  VoiceState,
  VoiceStatus,
  WorkspaceId
} from '@shared/types'
import type {
  IChatService,
  IConfigService,
  IEventBus,
  IMemoryService,
  IProviderService,
  ISessionService,
  IVoiceEngine
} from '../contracts'
import { emitChannelHealth } from '../core/channelHealth'
import { changedUnder } from '../core/settingsDiagnostics'
import { isTerminalStatus } from '../live/events'
import { LiveConversation } from '../live/LiveConversation'
import { SpeechScheduler } from '../live/SpeechScheduler'
import type { TaskStore } from '../live/TaskStore'
import type { TaskSupervisor } from '../live/TaskSupervisor'
import { EchoGuard } from './echoGuard'
import { hasDevanagari } from './plugins/scriptRouting'
import { CHATTERBOX_CLOUD_ID } from './plugins/ChatterboxCloudPlugin'
import { resolveTtsFallback } from './ttsFallback'
import { PluginRegistry } from './plugins/PluginRegistry'
import { previewLine } from './runtime/previewText'
import type { RuntimeHooks, SpeakOptions } from './runtime/types'
import { VoiceRuntime } from './runtime/VoiceRuntime'
import {
  DEFAULT_STT_MODEL,
  disposeStt,
  sttLanguageMismatch,
  transcribeWav,
  transcribeWithSource,
  warmupStt
} from './stt/SpeechToText'
import { isNoiseTranscript } from './transcriptGuards'

const log = createLogger('voice:live')

/**
 * Hidden cue for the greeting when hands-free voice starts. It runs as a live
 * main-assistant turn, so the greeting comes in the assistant's own character and
 * sees the TASKS block (background work that finished while the owner was away).
 */
const ISLAND_WELCOME =
  '(Cue, not from the owner: they just switched to hands-free voice. Greet them in one short, natural ' +
  'sentence, in the language they usually speak with you. If the TASKS block shows [new] news that ' +
  'finished, failed or needs an answer, mention it in a few words. Do not call any tool.)'

/**
 * Grace added on top of a clip's real duration before the drain backstop fires.
 * Generous on purpose: firing early is what makes the assistant hear itself, and
 * the renderer's own drain report normally lands well before this. Not on the
 * latency path — it only covers a lost playback-idle report.
 */
const DRAIN_BACKSTOP_MARGIN_MS = 1_500

/**
 * Maximum time a speech stream may remain held waiting for ongoing speech.
 * If no ongoing speech continues within this window, the held reply is
 * automatically released rather than waiting until the end of the turn.
 */
const HOLD_WATCHDOG_MS = 1_800

/**
 * Grace window covering the IPC race between `voice:activity({ phase:'end', kept:true })`
 * (tiny JSON message) and `voice:audio` (large base64 WAV payload). When the end
 * signal arrives before the clip enters `onFinalClip`, keeping `ownerBusy()` true
 * for this brief window prevents a held reply from leaking over the incoming utterance.
 */
const PENDING_CLIP_GRACE_MS = 600

/** The TTS side the engine drives (the VoiceRuntime in the app). */
export interface SpeechRuntimePort {
  speak(text: string, opts: SpeakOptions): void
  interrupt(): void
  /** Something is queued or being synthesized (it will play unless interrupted). */
  busy(): boolean
  warm(opts: SpeakOptions): Promise<void>
  synthOnce(text: string, opts: SpeakOptions): Promise<string | null>
  dispose(): Promise<void>
}

/** The STT side (the Whisper worker / the cloud STT server in the app). */
export interface SpeechToTextPort {
  /** A committed utterance (honours the configured STT source). */
  final(audioBase64: string): Promise<string>
  /** A caption / early-submit clip (local, best-effort). */
  interim(audioBase64: string): Promise<string>
  /** A 16 kHz WAV already on disk (the wake-word worker's capture). */
  wav(path: string): Promise<string>
  warm(): Promise<void>
  dispose(): Promise<void>
}

export interface LiveVoiceDeps {
  bus: IEventBus
  chat: IChatService
  config: IConfigService
  /** Live runtime pieces the between-turn voice (narration) needs. */
  store: TaskStore
  /** `liveness` lets spoken status lines say what a task is really doing. */
  supervisor: Pick<TaskSupervisor, 'worldModel'> & Partial<Pick<TaskSupervisor, 'liveness'>>
  provider: IProviderService
  memory: IMemoryService
  session: Pick<ISessionService, 'append'>
  /** Seams (tests inject fakes; the app uses the real engines). */
  registry?: PluginRegistry
  createRuntime?: (hooks: RuntimeHooks) => SpeechRuntimePort
  stt?: SpeechToTextPort
  /** Narration heartbeat for a long, quiet task (ms; 0 disables). */
  heartbeatMs?: number
}

/** One main-assistant turn the engine is voicing. */
interface Turn {
  /** Speech stream id (= the task id we asked ChatService to use). */
  id: string
  /** The run's task id (normally the same). */
  runId: string
  hidden: boolean
  /** Until its `done`. */
  running: boolean
  /** Some of its reply reached the voice. */
  spoke: boolean
}

/**
 * The live voice engine — the mic/speaker end of the live runtime.
 *
 *   mic → VAD (renderer) ─ activity ──────────────┐
 *                        └ clip → STT → utterance ─┤→ main assistant turn (live: main)
 *                                                  │      │ streamed reply
 *   speaker ← TTS ← SpeechScheduler ← first clause ┴──────┘
 *                         ↑
 *   background tasks → events → LiveConversation (aggregate → decide → narrate)
 *
 * What changed from the old half-duplex engine:
 *  • NO aggregation window. An utterance is dispatched the moment it is
 *    transcribed. If the owner keeps talking, the reply is HELD (never spoken
 *    over them); their next words supersede it, or — if what they made was only
 *    noise — the held reply plays. The only waits left are the VAD endpoint (a
 *    setting), STT and the model.
 *  • Talking over the assistant stops its voice at once. A reply cut off mid-way
 *    is recorded as what was actually said, so the next turn knows.
 *  • Real work runs in background tasks (the main assistant delegates and keeps
 *    talking); nothing the owner says cancels them. Their news reaches the owner
 *    as short spoken updates in natural gaps.
 *  • Every spoken turn runs as the live main assistant of the workspace the
 *    owner is in — its prompt is generated from that workspace's real tools.
 */
export class LiveVoiceEngine implements IVoiceEngine {
  private readonly registry: PluginRegistry
  private readonly runtime: SpeechRuntimePort
  private readonly stt: SpeechToTextPort
  private readonly echo = new EchoGuard()
  private readonly speech: SpeechScheduler
  private readonly unsubs: Array<() => void> = []
  private projected: VoiceState = { status: 'idle' }

  /** null = no voice session; otherwise how the mic is open. */
  private mode: 'push' | 'continuous' | null = null
  /** The whole hands-free island session. */
  private island = false
  /** The workspace the island was opened from. */
  private islandWorkspace: WorkspaceId | null = null
  /** The workspace the UI shows (push-to-talk turns run there). */
  private activeWorkspace: WorkspaceId | null = null
  /** Bumped by stop(): a transcription that outlives its session is dropped. */
  private sessionEpoch = 0
  private turn: Turn | null = null
  /** The conversation whose background tasks are narrated. */
  private conversation: { key: string; live: LiveConversation } | null = null

  private audible = false
  /** Renderer reported playback idle while VoiceRuntime still had clips synthesizing. */
  private playbackDrained = false
  private drainBackstop: ReturnType<typeof setTimeout> | null = null
  private audibleUntil = 0
  private holdWatchdog: ReturnType<typeof setTimeout> | null = null
  /** Renderer VAD: the owner is speaking right now. */
  private vadActive = false
  /** Kept clips still being transcribed — the owner said something not yet read. */
  private clipsInFlight = 0
  /** A kept segment ended before its `voice:audio` IPC arrived (IPC ordering race). */
  private pendingClip = false
  private pendingClipTimer: ReturnType<typeof setTimeout> | null = null
  /** True once `onFinalClip` has run for the current VAD speech segment. */
  private clipSeenInSegment = false
  private lastTranscript = ''
  /**
   * Liveness proof for the `ChannelHealth.liveness` evidence (probe 3).
   * Voice proves life by TRAFFIC, not by pings — there is no poll loop here:
   * `lastMediaAt` is the last utterance that reached the agent or the last
   * clip put on the speaker. `supervised` is true while a mic session is open
   * (the engine owns the lifecycle, so a dead session is noticed, not silent).
   */
  private lastVoiceMediaAt = 0
  /** Emit voice health with its liveness evidence attached. */
  private emitVoiceHealth(status: ChannelHealth['status'], detail?: string): void {
    emitChannelHealth(this.deps.bus, {
      channel: 'voice',
      status,
      ...(detail ? { detail } : {}),
      liveness: {
        ...(this.lastVoiceMediaAt > 0 ? { lastMediaAt: this.lastVoiceMediaAt } : {}),
        supervised: this.mode !== null
      }
    })
  }
  private interimBusy = false
  private ttsNoticeSent = false
  private ttsLangNoticeSent = false

  constructor(private readonly deps: LiveVoiceDeps) {
    const { bus, config } = deps
    this.registry = deps.registry ?? new PluginRegistry(() => config.get().voice.cloud)
    const hooks: RuntimeHooks = {
      onClipEmitted: (durationMs) => this.onClipEmitted(durationMs),
      onSynthUnavailable: (detail) => this.emitSetupNotice(detail),
      onFallbackEngine: (primary, fallback) => this.emitFallbackNotice(primary, fallback),
      onDrained: () => this.onRuntimeDrained()
    }
    this.runtime = deps.createRuntime ? deps.createRuntime(hooks) : new VoiceRuntime(bus, this.registry, hooks)
    this.stt = deps.stt ?? defaultStt(config)
    this.speech = new SpeechScheduler(
      { speak: (text) => this.speakPiece(text), stop: () => this.stopAudio() },
      { remember: (text, at) => this.echo.remember(text, at) },
      Date.now,
      (id) => {
        if (this.turn?.id === id) this.turn.spoke = true
      }
    )
    // Only OUR turn's stream becomes speech: a background typed turn, a channel
    // reply or a background task is never spoken into the room.
    this.unsubs.push(bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent)))
    this.unsubs.push(bus.on('settings:changed', () => this.onSettingsChanged()))
    this.unsubs.push(
      bus.on('workspace:active-changed', (w) => {
        if (typeof w === 'string') this.activeWorkspace = w as WorkspaceId
      })
    )
    // Task status changes move the island's "N tasks working" count. Tool-by-tool
    // activity never changes a status, so it is skipped.
    this.unsubs.push(
      deps.store.onEvent((e) => {
        if (e.type !== 'ACTIVITY' && this.conversation && e.conversationKey === this.conversation.key) this.publish()
      })
    )
  }

  // ── IVoiceEngine ──────────────────────────────────────────────────────────

  start(): Promise<void> {
    if (!this.deps.config.get().voice.enabled) {
      log.debug('voice disabled — ignoring start()')
      return Promise.resolve()
    }
    this.warmModels('mic-start')
    if (this.mode !== 'continuous') this.mode = 'push'
    this.publish()
    this.emitVoiceHealth('connected')
    return Promise.resolve()
  }

  stop(): Promise<void> {
    const wasActive = this.projected.status !== 'idle'
    this.sessionEpoch++
    this.clearHoldWatchdog()
    this.clearPendingClip()
    this.cancelTurn()
    this.speech.interrupt()
    this.releaseConversation()
    this.echo.clear()
    this.vadActive = false
    this.clipsInFlight = 0
    this.clipSeenInSegment = false
    this.playbackDrained = false
    // Drop the stale caption: a stopped session must not keep showing the last
    // thing heard as though it were live, and the next session must not open
    // with the previous session's transcript already on screen.
    this.lastTranscript = ''
    this.mode = null
    this.island = false
    this.islandWorkspace = null
    this.publish()
    this.emitVoiceHealth('disconnected')
    if (wasActive) this.deps.bus.emit('voice:notice', { level: 'info', reason: 'lifecycle', message: 'Voice stopped.' })
    if (!this.deps.config.get().voice.wakeWord) {
      void this.stt.dispose?.().catch((err) => log.debug('stt dispose on voice stop:', err))
    }
    void this.runtime.dispose().catch((err) => log.debug('runtime dispose on voice stop:', err))
    return Promise.resolve()
  }

  ingestAudio(audioBase64: string): Promise<void> {
    return this.onFinalClip(audioBase64)
  }

  async ingestInterim(audioBase64: string): Promise<void> {
    // Captions only, best-effort: one at a time, and never while the assistant is
    // audible (that text would be its own voice). The renderer also sends the
    // finished utterance here early, so its final transcription is already in
    // flight when the endpoint closes.
    if (!audioBase64 || this.interimBusy || this.audible) return
    this.interimBusy = true
    try {
      const text = (await this.stt.interim(audioBase64)).trim()
      if (text && !isNoiseTranscript(text) && !this.echo.matches(text, Date.now())) {
        this.lastTranscript = text
        this.deps.bus.emit('voice:transcript', text)
      }
    } catch (err) {
      swallow(err, 'voice.interim_transcribe_failed')
    } finally {
      this.interimBusy = false
    }
  }

  activity(event: VoiceActivity): void {
    if (!this.mode) return
    if (event.phase === 'start') {
      this.vadActive = true
      this.clipSeenInSegment = false
      this.clearPendingClip()
      // The owner is talking: our voice stops NOW — what is playing and what is
      // still being synthesized. Whatever the reply says next is kept, not
      // spoken, until we know what the owner said.
      //
      // ONLY real playback evidence stops the audio:
      //   • `duringPlayback` — the segment began while we were speaking AND
      //     cleared the sustained-speech barge-in gate, so it is the owner
      //     cutting in, not the room;
      //   • `this.audible` — a clip is genuinely leaving the speaker right now.
      //
      // `runtime.busy()` used to be the third trigger and it was wrong: busy()
      // is true for the WHOLE generate-ahead backlog (queued OR synthesizing),
      // not for playback. So any VAD `start` — the owner's own first syllable, a
      // cough, a desk bump — wiped every remaining clip of a reply that had not
      // finished being synthesized. Short replies escaped because they finish
      // before a second trigger arrives; long ones did not, which is exactly the
      // reported "speaks the first chunks, then goes quiet" shape. The cloud TTS
      // had already returned the audio; the app discarded it and returned to
      // listening. Queued-but-unsounded audio is not talking over anyone, and the
      // hold below keeps the rest of the reply until we know what was said.
      if (event.duringPlayback || this.audible) this.stopAudio()
      const t = this.turn
      if (t?.running) this.holdStream(t.id)
    } else {
      this.vadActive = false
      this.clearHoldWatchdog()
      // If the renderer kept this segment and its WAV clip hasn't arrived over
      // IPC yet, bridge the brief ordering gap so a held reply isn't released
      // milliseconds before `onFinalClip` takes over.
      if (event.kept && !this.clipSeenInSegment && this.clipsInFlight === 0) {
        this.armPendingClip()
      }
    }
    this.ownerChanged()
  }

  bargeIn(): void {
    // The explicit Stop: silence everything and drop the turn — but never the
    // background tasks, which are the owner's to cancel by name.
    this.clearHoldWatchdog()
    this.clearPendingClip()
    this.clipSeenInSegment = false
    this.playbackDrained = false
    this.conversation?.live.abortNarration()
    this.cancelTurn()
    this.speech.interrupt()
    this.publish()
  }

  enterIslandMode(originWorkspace?: WorkspaceId): void {
    if (!this.deps.config.get().voice.enabled) return
    if (this.mode === 'continuous') return
    this.warmModels('island-entry')
    this.islandWorkspace = originWorkspace ?? 'assistant'
    this.island = true
    this.mode = 'continuous'
    this.echo.clear()
    this.publish()
    this.emitVoiceHealth('connected', 'island mode')
    if (this.deps.config.get().voice.islandWelcome) void this.dispatch(ISLAND_WELCOME, { hidden: true })
  }

  onPlaybackIdle(): void {
    // The renderer finished playing what it had — but if VoiceRuntime is still
    // synthesizing subsequent sentences of the same reply, stay `audible` until
    // the next clip arrives or the synthesis queue drains. Dropping to
    // `listening` mid-reply triggers the listen earcon and lowers VAD
    // thresholds right as the next sentence begins playing.
    if (this.runtime.busy()) {
      this.playbackDrained = true
      return
    }
    this.playbackDrained = false
    this.setAudible(false)
  }

  state(): VoiceState {
    return { ...this.projected }
  }

  listVoices(): VoiceOption[] {
    return this.registry.listVoices(this.deps.config.get().voice.engine)
  }

  catalog(): Promise<VoiceEngineInfo[]> {
    return this.registry.describe()
  }

  probeCloud(): Promise<CloudTtsProbe> {
    return this.registry.probeCloud()
  }

  applyCloud(patch: CloudServerConfigPatch): Promise<CloudTtsProbe> {
    return this.registry.applyCloud(patch)
  }

  preview(voice: string): Promise<string | null> {
    const v = this.deps.config.get().voice
    return this.runtime.synthOnce(previewLine(voice, this.registry.listVoices(v.engine)), {
      engine: v.engine,
      voice,
      speed: v.rate,
      noise: v.piperNoise
    })
  }

  // ── wake word (called on the concrete class) ──────────────────────────────

  onWakeDetected(): void {
    if (this.mode !== 'continuous') this.mode = 'push'
    this.warmModels('wake-word')
    this.deps.bus.emit('voice:transcript', 'Listening…')
    this.publish()
  }

  async ingestWavFile(wavPath: string): Promise<void> {
    const v = this.deps.config.get().voice
    const drop = (): Promise<void> =>
      rm(wavPath, { force: true }).catch((err) => log.debug('could not remove a wake WAV:', err))
    if (!v.enabled || this.mode === 'continuous') {
      await drop()
      return
    }
    try {
      const text = (await this.stt.wav(wavPath)).trim()
      if (!text || isNoiseTranscript(text) || this.echo.matches(text, Date.now())) return
      if (this.mode === null) this.mode = 'push'
      this.lastTranscript = text
      this.deps.bus.emit('voice:transcript', text)
      this.dispatchUtterance(text)
    } catch (err) {
      log.error('wake transcription failed:', err)
      this.emitVoiceHealth('degraded', 'speech-to-text unavailable')
    } finally {
      await drop()
    }
  }

  async dispose(): Promise<void> {
    this.clearDrainBackstop()
    this.clearHoldWatchdog()
    this.clearPendingClip()
    for (const un of this.unsubs) un()
    this.unsubs.length = 0
    this.releaseConversation()
    const t = this.turn
    this.turn = null
    if (t?.running) this.deps.chat.cancel(t.runId)
    await Promise.all([this.runtime.dispose(), this.stt.dispose()])
  }

  // ── the owner's words ─────────────────────────────────────────────────────

  private async onFinalClip(audioBase64: string): Promise<void> {
    if (!audioBase64) return
    const epoch = this.sessionEpoch
    this.clipSeenInSegment = true
    this.clearPendingClip()
    this.clipsInFlight++
    this.ownerChanged()
    try {
      let text = ''
      try {
        text = (await this.stt.final(audioBase64)).trim()
      } catch (err) {
        log.error('transcription failed:', err)
        this.emitVoiceHealth('degraded', 'speech-to-text unavailable')
        this.deps.bus.emit('voice:notice', {
          level: 'warn',
          reason: 'stt-unavailable',
          message: 'Could not transcribe what you said.',
          hint: 'Check the speech-to-text model in Settings › Voice, or run: npm run setup:voice'
        })
      }
      if (epoch !== this.sessionEpoch) return
      // Noise, a Whisper silence-hallucination, or our own voice through the mic:
      // not the owner. Returning lets `finally` drop `clipsInFlight` and release
      // whatever reply was held for it.
      const heard = text && !isNoiseTranscript(text) && !this.echo.matches(text, Date.now()) ? text : ''
      if (!heard) {
        if (text) log.debug('dropped a transcript: noise or the assistant’s own speech')
        return
      }
      if (this.mode === null) this.mode = 'push'
      this.lastTranscript = heard
      this.deps.bus.emit('voice:transcript', heard)
      // Dispatch BEFORE releasing `clipsInFlight` so `dispatch()` cancels any
      // held reply instead of `ownerChanged()` speaking the superseded turn first.
      this.dispatchUtterance(heard)
    } finally {
      this.clipsInFlight = Math.max(0, this.clipsInFlight - 1)
      this.ownerChanged()
    }
  }

  /** New words from the owner: they supersede whatever turn is in flight. */
  private dispatchUtterance(text: string): void {
    // MEDIA FLOW proof (probe 3): the owner's words survived VAD + STT + echo
    // guard and reached the agent — inbound traffic is flowing.
    this.lastVoiceMediaAt = Date.now()
    const cut = this.turn
    // A reply cut off while it was still being generated left no trace in the
    // conversation (the superseded run persists nothing after its abort), so what
    // the owner actually heard is recorded before their new words.
    const interrupted = cut && cut.running && cut.spoke ? this.speech.spokenText(cut.id).trim() : ''
    void this.dispatch(text, interrupted ? { interruptedReply: interrupted } : {})
  }

  private async dispatch(text: string, opts: { hidden?: boolean; interruptedReply?: string } = {}): Promise<void> {
    const previous = this.turn
    if (previous) {
      this.speech.cancel(previous.id)
      // Already read into `interruptedReply` at the top of the dispatch path; safe to reclaim.
      this.speech.forget(previous.id)
    }
    this.speech.cancelHeld()
    this.clearHoldWatchdog()
    const id = randomUUID()
    const turn: Turn = { id, runId: id, hidden: opts.hidden === true, running: true, spoke: false }
    this.turn = turn
    this.speech.open(id, 'reply')
    // A newly dispatched turn for an utterance that was just transcribed must
    // NOT be unconditionally held. Endpoint delay or trailing clips must not
    // trap the reply in a silent hold. Only hold if new speech activity occurs
    // after the utterance was dispatched (handled via activity({ phase: 'start' })).
    this.conversation?.live.signal({ mainTurnActive: true })
    this.publish()
    const target = this.target()
    try {
      const result = await this.deps.chat.start(target.workspace, text, {
        voice: true,
        island: this.island,
        live: 'main',
        taskId: id,
        ...(target.conversationId ? { conversationId: target.conversationId } : {}),
        ...(opts.hidden ? { hidden: true } : {}),
        ...(opts.interruptedReply ? { interruptedReply: opts.interruptedReply } : {})
      })
      turn.runId = result.taskId
      if (result.conversationKey) this.bindConversation(result.conversationKey, target.workspace, result.sessionId)
    } catch (err) {
      log.error('could not start a voice turn:', err)
      if (this.turn === turn) {
        this.turn = null
        this.speech.cancel(id)
        this.speech.forget(id)
      }
      this.deps.bus.emit('voice:notice', {
        level: 'error',
        reason: 'runtime-error',
        message: 'The assistant could not start on that request.'
      })
      this.conversation?.live.signal({ mainTurnActive: this.turn?.running === true })
      this.publish()
    }
  }

  /**
   * Where a spoken turn runs. The island continues the workspace it was opened
   * from; push-to-talk runs in the one on screen. WhatsApp is the contacts'
   * surface, so the owner's voice there runs in the assistant; Telegram's own
   * conversation is the owner's phone chat, so voice keeps a separate one.
   */
  private target(): { workspace: WorkspaceId; conversationId?: string } {
    const origin = (this.island ? this.islandWorkspace : this.activeWorkspace) ?? 'assistant'
    if (origin === 'whatsapp') return { workspace: 'assistant' }
    if (origin === 'telegram') return { workspace: 'telegram', conversationId: 'voice' }
    return { workspace: origin }
  }

  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return
    const t = this.turn
    if (!t) return
    if (ev.taskId !== t.runId) {
      // A reply that produced text but was never spoken is the hardest voice bug
      // to diagnose, because the failure is INVISIBLE: STT works, the agent
      // answers in the timeline, and the room stays silent.
      //
      // But the overwhelmingly common case is NOT that: it is a typed turn, a
      // channel reply or a background task streaming while a voice turn is
      // active. Voice is subscribed to the GLOBAL agent bus, so it sees every
      // task; warning for each delta flooded the log (7.5 % of a live capture,
      // 3,536 lines, 116 distinct task ids) and buried the real events.
      //
      // Only warn when the mismatch is genuinely suspicious: we are waiting on
      // a spoken reply from a task, and this is a text_delta for a DIFFERENT
      // task — which may mean the run we are waiting for was superseded by
      // something the owner never heard. Everything else is normal traffic and
      // stays at debug.
      if (ev.type === 'text_delta' && t.running) {
        log.debug('voice: text_delta for another task while awaiting a spoken reply', { want: t.runId, got: ev.taskId })
      }
      return
    }
    switch (ev.type) {
      case 'text_delta':
        this.speech.push(t.id, ev.text)
        return
      case 'error':
        this.deps.bus.emit('voice:notice', {
          level: 'error',
          reason: 'runtime-error',
          message: trimForSpeech(ev.message) || 'Something went wrong while answering.'
        })
        return
      case 'done':
        this.endTurn(t)
        return
      default:
        return
    }
  }

  private endTurn(t: Turn): void {
    t.running = false
    this.clearHoldWatchdog()
    // A turn that has FINISHED must never be swallowed by a hold. `close()`
    // deliberately keeps a held stream alive (so barge-in keeps its text), and
    // `cancelHeld()` exists for the case where the owner's words made it
    // obsolete — but if the hold outlived the turn for any other reason, the
    // agent's whole reply was accumulated in a buffer and silently dropped:
    // STT worked, the agent answered, and nothing was ever spoken. Releasing
    // here makes "the turn ended ⇒ its text was spoken (or deliberately
    // dropped by cancelHeld)" the invariant instead of an accident of timing.
    if (this.speech.isHeld(t.id)) {
      log.warn('voice: releasing a reply held past the end of its turn — it would not have been spoken', { taskId: t.runId })
      this.speech.release(t.id)
    }
    this.speech.close(t.id)
    // The spoken text is only needed to capture a SUPERSEDED reply's audible
    // portion. A completed turn's record cannot be superseded by definition.
    this.speech.forget(t.id)
    if (this.turn === t) this.turn = null
    this.conversation?.live.signal({ mainTurnActive: false })
    this.publish()
  }

  private cancelTurn(): void {
    const t = this.turn
    if (!t) return
    this.clearHoldWatchdog()
    this.turn = null
    this.speech.cancel(t.id)
    // Reclaim the spoken-text record: it exists so a SUPERSEDED reply can be
    // captured (read at the start of dispatch()), and by now it no longer can.
    this.speech.forget(t.id)
    if (t.running) this.deps.chat.cancel(t.runId)
    this.conversation?.live.signal({ mainTurnActive: false })
    this.publish()
  }

  private ownerBusy(): boolean {
    return this.vadActive || this.clipsInFlight > 0 || this.pendingClip
  }

  /** Re-evaluate after the owner's speaking state moved. */
  private ownerChanged(): void {
    const busy = this.ownerBusy()
    if (!busy) {
      this.clearHoldWatchdog()
      this.speech.releaseHeld()
    }
    this.conversation?.live.signal({ ownerSpeaking: busy })
    this.publish()
  }

  private armPendingClip(): void {
    this.clearPendingClip()
    this.pendingClip = true
    this.pendingClipTimer = setTimeout(() => {
      this.pendingClipTimer = null
      if (!this.pendingClip) return
      this.pendingClip = false
      this.ownerChanged()
    }, PENDING_CLIP_GRACE_MS)
    if (typeof this.pendingClipTimer.unref === 'function') this.pendingClipTimer.unref()
  }

  private clearPendingClip(): void {
    this.pendingClip = false
    if (!this.pendingClipTimer) return
    clearTimeout(this.pendingClipTimer)
    this.pendingClipTimer = null
  }

  private holdStream(id: string): void {
    this.speech.hold(id)
    this.armHoldWatchdog()
  }

  private armHoldWatchdog(): void {
    this.clearHoldWatchdog()
    this.holdWatchdog = setTimeout(() => {
      this.holdWatchdog = null
      if (this.speech.hasHeld()) {
        log.info('voice: hold watchdog expired — releasing held reply')
        this.vadActive = false
        this.clearPendingClip()
        this.speech.releaseHeld()
        this.ownerChanged()
      }
    }, HOLD_WATCHDOG_MS)
    if (typeof this.holdWatchdog.unref === 'function') this.holdWatchdog.unref()
  }

  private clearHoldWatchdog(): void {
    if (!this.holdWatchdog) return
    clearTimeout(this.holdWatchdog)
    this.holdWatchdog = null
  }

  // ── background-task narration ─────────────────────────────────────────────

  private bindConversation(key: string, workspace: WorkspaceId, sessionId?: string): void {
    if (this.conversation?.key === key) return
    this.releaseConversation()
    const live = new LiveConversation({
      conversationKey: key,
      workspace,
      ...(sessionId ? { sessionId } : {}),
      store: this.deps.store,
      supervisor: this.deps.supervisor,
      provider: this.deps.provider,
      memory: this.deps.memory,
      session: this.deps.session,
      bus: this.deps.bus,
      speech: this.speech,
      ...(this.deps.heartbeatMs !== undefined ? { heartbeatMs: this.deps.heartbeatMs } : {}),
      cancelMainTurn: () => this.cancelTurn()
    })
    this.conversation = { key, live }
    live.signal({ ownerSpeaking: this.ownerBusy(), assistantSpeaking: this.audible, mainTurnActive: this.turn?.running === true })
    this.publish()
  }

  private releaseConversation(): void {
    this.conversation?.live.dispose()
    this.conversation = null
  }

  private activeTaskCount(): number {
    if (!this.conversation) return 0
    return this.deps.store.list(this.conversation.key, 30).filter((t) => !isTerminalStatus(t.status)).length
  }

  // ── speech ────────────────────────────────────────────────────────────────

  private speakPiece(text: string): void {
    this.checkTtsLanguage(text)
    this.runtime.speak(text, this.synthOptions())
  }

  /** Stop every sound now — playing and queued. The speech streams are untouched. */
  private stopAudio(): void {
    this.playbackDrained = false
    this.runtime.interrupt()
    this.setAudible(false)
  }

  private onClipEmitted(durationMs: number): void {
    // MEDIA FLOW proof (probe 3): a synthesized clip actually left for the
    // speaker — the voice channel carries traffic, not just an open mic.
    this.lastVoiceMediaAt = Date.now()
    this.playbackDrained = false
    this.armDrainBackstop(durationMs)
    this.setAudible(true)
  }

  private onRuntimeDrained(): void {
    if (this.playbackDrained && this.audible && !this.runtime.busy()) {
      this.playbackDrained = false
      this.setAudible(false)
    }
  }

  private setAudible(value: boolean): void {
    if (!value) {
      this.clearDrainBackstop()
      this.audibleUntil = 0
      this.playbackDrained = false
    }
    if (this.audible === value) return
    this.audible = value
    this.conversation?.live.signal({ assistantSpeaking: value })
    this.publish()
  }

  /**
   * Release the mic gate if the renderer's drain report never arrives. Late on
   * purpose (clip length + margin) so it never races a working renderer.
   */
  private armDrainBackstop(durationMs: number): void {
    const now = Date.now()
    this.audibleUntil = Math.max(this.audibleUntil, now) + Math.max(0, durationMs)
    this.clearDrainBackstop()
    const wait = this.audibleUntil - now + DRAIN_BACKSTOP_MARGIN_MS
    this.drainBackstop = setTimeout(() => {
      this.drainBackstop = null
      if (!this.audible) return
      log.warn(`no playback-idle report ${wait}ms after the last clip — releasing the microphone gate`)
      this.audibleUntil = 0
      this.setAudible(false)
    }, wait)
    if (typeof this.drainBackstop.unref === 'function') this.drainBackstop.unref()
  }

  private clearDrainBackstop(): void {
    if (!this.drainBackstop) return
    clearTimeout(this.drainBackstop)
    this.drainBackstop = null
  }

  // ── projection ────────────────────────────────────────────────────────────

  /**
   * Internal state → the renderer's VoiceState. In island mode a THINKING turn
   * stays `listening` (the mic is held open so the owner can cut in), with the
   * `thinking` flag carrying the distinction.
   */
  private project(): VoiceState {
    if (!this.mode) return { status: 'idle' }
    const t = this.turn
    const thinking = t !== null && t.running && !this.audible
    const status: VoiceStatus = this.audible ? 'speaking' : thinking ? (this.island ? 'listening' : 'processing') : 'listening'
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
    const tasks = this.activeTaskCount()
    if (tasks > 0) state.tasks = tasks
    return state
  }

  private publish(): void {
    const next = this.project()
    if (sameVoiceState(next, this.projected)) return
    this.projected = next
    this.deps.bus.emit('voice:state', next)
  }

  // ── models / language / notices ───────────────────────────────────────────

  private synthOptions(): SpeakOptions {
    const v = this.deps.config.get().voice
    const fallbackEngine = resolveTtsFallback(v.engine, v.ttsFallbackEngine)
    return {
      engine: v.engine,
      voice: this.voiceFor(v.engine),
      speed: v.rate,
      noise: v.piperNoise,
      fallbackEngine,
      fallbackVoice: this.voiceFor(fallbackEngine)
    }
  }

  /**
   * The voice id to speak `engineId` in.
   *
   * The remote engine keeps its selected voice in its own config block (the
   * server's voice namespace is nothing to do with the local ones), while every
   * local engine keeps its own entry in the per-engine map — which is what gives
   * a substituted engine its OWN voice rather than the primary's voice id,
   * which it has never heard of.
   */
  private voiceFor(engineId: string): string {
    const v = this.deps.config.get().voice
    if (!engineId) return ''
    if (engineId === CHATTERBOX_CLOUD_ID) return v.cloud.voice || this.registry.defaultVoiceForEngine(engineId)
    return v.voices[engineId] || this.registry.defaultVoiceForEngine(engineId)
  }

  /** Pay the STT + TTS model-load cost up front, off the owner's first utterance. */
  private warmModels(reason: string): void {
    this.stt.warm().catch((err) => log.warn(`STT warm-up failed (${reason}):`, err))
    this.runtime.warm(this.synthOptions()).catch((err) => log.warn(`TTS warm-up failed (${reason}):`, err))
    this.checkSttLanguage()
  }

  /** Warn when the ear (STT model) cannot hear the language the mouth (voice) speaks. */
  private checkSttLanguage(): void {
    const v = this.deps.config.get().voice
    const voiceId = v.voices[v.engine] || this.registry.defaultVoiceForEngine(v.engine)
    const lang = this.registry.listVoices(v.engine).find((o) => o.id === voiceId)?.lang
    const problem = sttLanguageMismatch(v.sttModel || DEFAULT_STT_MODEL, lang)
    if (!problem) return
    log.warn(problem)
    this.deps.bus.emit('voice:notice', {
      level: 'warn',
      reason: 'runtime-error',
      message: problem,
      hint: `Settings › Voice › STT model — choose a multilingual model (e.g. "${DEFAULT_STT_MODEL}" or "small", without the .en suffix).`
    })
  }

  /**
   * Warn (once) when the reply is Hindi but an engine that will be asked to
   * speak it cannot.
   *
   * Both engines that could be on the line are checked, not just the selected
   * one. The fallback is only reached when the cloud server is down, so the
   * mismatch would otherwise surface at the worst possible moment — mid-outage,
   * with no time to change it — and the Devanagari would be read as gibberish by
   * an English-only model while every layer reported success.
   */
  private checkTtsLanguage(text: string): void {
    if (this.ttsLangNoticeSent) return
    if (!hasDevanagari(text)) return
    const v = this.deps.config.get().voice
    const speaksHindi = (id: string): boolean => id === 'kokoro' || id === CHATTERBOX_CLOUD_ID
    const engine = v.engine
    // The selected engine speaks it — but a fallback that does NOT would still
    // read this line as gibberish the moment the server falls over.
    if (speaksHindi(engine)) {
      const fallback = resolveTtsFallback(engine, v.ttsFallbackEngine)
      if (!fallback || speaksHindi(fallback)) return
      this.ttsLangNoticeSent = true
      this.deps.bus.emit('voice:notice', {
        level: 'warn',
        reason: 'tts-unavailable',
        message: `The fallback voice cannot speak Hindi — only Kokoro does. If the cloud server goes down, Hindi replies will not be understood.`,
        hint: 'Settings › Voice — pick Kokoro as the fallback engine.'
      })
      return
    }
    this.ttsLangNoticeSent = true
    this.deps.bus.emit('voice:notice', {
      level: 'warn',
      reason: 'tts-unavailable',
      message: 'The selected voice cannot speak Hindi — only Kokoro does.',
      hint: 'Settings › Voice › Engine — choose Kokoro for Hindi + English in one voice.'
    })
  }

  private emitSetupNotice(detail: string): void {
    if (this.ttsNoticeSent) return
    this.ttsNoticeSent = true
    this.deps.bus.emit('voice:notice', {
      level: 'warn',
      reason: 'tts-unavailable',
      message: `Voice replies are silent — ${detail}.`,
      hint: 'Run: npm run setup:voice'
    })
  }

  /**
   * Tell the user their reply is being spoken by a DIFFERENT engine than the one
   * they selected. An `info` chip, not a warning: the substitute is one they
   * configured, the speech is good, and the point is only that they should know
   * — an unannounced voice swap is how a Hindi question ends up answered by an
   * English-only speaker without anyone noticing why.
   */
  private emitFallbackNotice(primary: string, fallback: string): void {
    this.deps.bus.emit('voice:notice', {
      level: 'info',
      reason: 'runtime-error',
      message: `The ${primary} server is unreachable — replying with ${fallback} instead.`,
      hint: 'Settings › Voice — reconnect the cloud server, or choose a different fallback engine.'
    })
  }

  private onSettingsChanged(): void {
    const reacted = changedUnder(this.deps.config.lastChange(), 'voice')
    if (reacted.length === 0) return
    const v = this.deps.config.get().voice
    if (!v.enabled && this.mode) {
      this.stop().catch((err) => log.warn('stopping voice after it was disabled failed:', err))
      return
    }
    if (v.enabled && this.mode !== null) {
      this.warmModels('settings-change')
    }
  }
}

/** The app's STT: honours the configured STT source for both final and interim clips. */
function defaultStt(config: IConfigService): SpeechToTextPort {
  const voice = (): ReturnType<IConfigService['get']>['voice'] => config.get().voice
  const runSource = (audioBase64: string): Promise<string> => {
    const v = voice()
    return transcribeWithSource(v.sttSource, audioBase64, {
      model: v.sttModel || DEFAULT_STT_MODEL,
      timeoutMs: v.sttTimeoutMs,
      cloud: { endpoint: v.cloud?.endpoint ?? '', token: v.cloud?.token ?? '' }
    })
  }
  return {
    final: runSource,
    interim: runSource,
    wav: (path) => {
      const v = voice()
      return transcribeWav(path, v.sttModel || DEFAULT_STT_MODEL, v.sttTimeoutMs)
    },
    warm: async () => {
      const v = voice()
      if (v.sttSource === 'cloud') return
      await warmupStt(v.sttModel, v.sttTimeoutMs)
    },
    dispose: () => disposeStt()
  }
}

/** Clip an error to something worth showing. */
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
    a.thinking === b.thinking &&
    a.tasks === b.tasks
  )
}

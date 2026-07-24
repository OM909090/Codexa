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

const log = createLogger('voice')

const VOICE_WORKSPACE: WorkspaceId = 'assistant'

/**
 * Fixed conversation key for ALL voice turns. Routing every spoken turn through
 * one permanent conversation (instead of spawning a fresh session each time)
 * gives the voice assistant a single, continuous brain with full durable memory
 * + knowledge that never resets. Resumed across restarts by ChatService.
 */
const VOICE_CONVERSATION = 'voice'

/** Minimum chars of a completed sentence before it's worth speaking on its own. */
const MIN_SPEAK_CHARS = 2
/** Time-to-first-audio: before ANY audio has been spoken this turn, the opening
 *  phrase may be flushed at a natural CLAUSE boundary (comma/semicolon/dash)
 *  once it has at least this many chars — so synthesis of the first words starts
 *  immediately instead of waiting for a full sentence terminator. */
const FIRST_PHRASE_MIN_CHARS = 16
/** …but if no clause boundary appears, break the opening phrase at a word
 *  boundary by this length so the first sound is never delayed indefinitely. */
const FIRST_PHRASE_MAX_CHARS = 90
/** Final VAD clips wait here while Whisper handles the preceding utterance.
 * The old path dropped every clip received while STT was busy, losing speech. */
const MAX_FINAL_STT_QUEUE = 8

/**
 * Sub-300ms reflex commands handled locally — no LLM/agent round-trip. A spoken
 * "stop" (and friends) barges in on the current reply instead of starting a new
 * turn. Matched against a normalized transcript (lowercased, punctuation-free).
 */
const REFLEX_STOP =
  /^(stop|stop it|stop that|stop talking|cancel|quiet|quiet down|shut up|shut it|be quiet|never ?mind|that'?s enough|enough|enough already|cut it out)\.?$/

/**
 * After a spoken reply's audio drains, wait this long before opening the
 * follow-up mic — enough for the speaker/room echo tail of the final word to
 * die so it isn't captured as new speech. Kept small so hands-free feels snappy.
 */
const FOLLOWUP_ECHO_COOLDOWN_MS = 350

/**
 * Safety net: if the renderer never reports playback-idle (e.g. the playing
 * window was closed mid-clip, or TTS audio failed to decode without a drain),
 * arm the follow-up anyway after this long rather than hanging in 'speaking'.
 */
const PLAYBACK_DRAIN_SAFETY_MS = 8000

/**
 * Hidden cue sent to the agent when the app enters island voice mode, so it
 * greets the user in its own words (rather than a canned/hardcoded line) and
 * then hands off to continuous listening.
 */
const ISLAND_WELCOME_PROMPT =
  '(System cue: the user just switched you into hands-free voice mode. Reply with a warm, natural ' +
  'ONE-sentence greeting that tells them you are listening and will jump in when they call your name. ' +
  'Just write the greeting as your normal reply — do not call any tool, and do not ask what they need.)'

/**
 * Voice loop for the local-first assistant.
 *
 *   mic → ingestAudio(webm) → ffmpeg→wav → faster-whisper (STT, CLI fallback)
 *   → ChatService.start() → agent streams → assistant text → KittenTTS
 *   (voice:audio, played by the renderer; Web Speech `voice:speak` fallback).
 *
 * Two things make it feel like a person just gained a voice:
 *   • It speaks LIVE — each sentence is synthesized and played the moment it
 *     finishes streaming, instead of buffering the whole reply and speaking at
 *     the end. A persistent KittenTTS worker keeps this low-latency.
 *   • It narrates DESKTOP CONTROL — when the agent takes over the machine (the
 *     island's desktop-control mode), its running commentary is spoken aloud
 *     even though the turn wasn't started by voice.
 *
 * Every stage degrades gracefully: missing STT emits a clear transcript notice
 * instead of crashing, and TTS falls back to the renderer's speech synthesis.
 */
export class VoiceEngine implements IVoiceEngine {
  private current: VoiceState = { status: 'idle' }
  /** Task whose assistant narration we should speak (voice turn or desktop control). */
  private speakTaskId: string | null = null
  /** How many chars of that task's streamed text we've already spoken. */
  private spokenLen = 0
  /** Live text buffer per in-flight task (cleared on done), so desktop control
   *  can start speaking narration that already streamed before it engaged. */
  private readonly streamBuf = new Map<string, string>()
  /** Model-agnostic TTS runtime: queue → sentence-split → emotion → schedule →
   *  cache → plugin → `voice:audio`. Owns barge-in via a single interrupt. */
  private readonly registry = new PluginRegistry()
  private readonly runtime: VoiceRuntime
  /** Subagent lifecycle transitions already narrated (`${id}:${status}`), so a
   *  stream of `working` updates is spoken at most once per state. */
  private readonly narratedSub = new Set<string>()
  /** True while a transcription is in flight. In continuous/island listening the
   *  renderer streams many segments; running STT concurrently spawns overlapping
   *  model work and pegs the CPU. Final clips are serialized by `finalSttTail`;
   *  this flag also coordinates the independent wake-word WAV path. */
  private sttBusy = false

  /** Monotonic epoch bumped by stop()/bargeIn(). An STT transcription captures
   *  it before awaiting and drops its result if it changed meanwhile — so a
   *  transcription that resolves AFTER the user stopped/barged-in can never
   *  spawn a stray agent turn. */
  private sttEpoch = 0
  /** True while an INTERIM (live-caption) transcription is in flight. Kept
   *  separate from {@link sttBusy} so a best-effort partial never blocks (or is
   *  blocked by) the authoritative final-utterance transcription. */
  private interimBusy = false
  /** Rolling record of lines we recently spoke aloud (normalized + timestamp).
   *  Used as a text-level echo guard: a captured transcript that matches our own
   *  recent TTS is our voice bleeding back through the mic, not the user. */
  private recentSpoken: Array<{ norm: string; at: number }> = []
  /** The in-flight VOICE turn's task id (from chat.start), so a reflex "stop"
   *  can cancel exactly it and follow-up mode only re-arms after voice turns. */
  private voiceTaskId: string | null = null
  /** Hands-free follow-up window timer; cleared by a new turn or barge-in. */
  private followUpTimer: ReturnType<typeof setTimeout> | null = null
  /** Whether any TTS audio clip was actually emitted for the current speak turn.
   *  When false (KittenTTS unavailable → silent fallback) there's nothing for the
   *  mic to self-capture, so follow-up can arm immediately. */
  private emittedForTurn = false
  /** True while we're holding follow-up until the renderer reports its TTS queue
   *  has drained — so the mic never opens over the bot's own still-playing voice. */
  private awaitingDrain = false
  /** Renderer playback-silence latch. The renderer fires `playback-idle` exactly
   *  ONCE when its audio queue drains. If that idle arrives BEFORE we begin
   *  awaiting it — i.e. the reply's audio finished playing before the agent's
   *  `done` event — the wake-up is otherwise lost and the mic only re-opens
   *  after the multi-second drain-safety timeout. Tracking the last known
   *  silence lets {@link armResumeAfterDrain} take a fast path. Starts silent. */
  private playbackIdle = true
  /** Backstop timer for `awaitingDrain` (drain signal may never arrive). */
  private drainSafetyTimer: ReturnType<typeof setTimeout> | null = null
  /** Bumped whenever a new turn / barge-in / manual start supersedes a pending
   *  follow-up, so a late drain/cooldown callback knows to stand down. */
  private followUpToken = 0
  /** True while the agent controls the desktop — suppresses follow-up autoCapture
   *  so no hot mic opens during autonomous control. */
  private agentActive = false
  /** Island continuous wake-word mode. While true, overheard utterances are
   *  buffered in {@link wakeQueue} and NOT answered until the wake word is heard.
   *  Set by {@link enterIslandMode}, cleared by {@link stop}. */
  private islandMode = false
  /** Buffered overheard utterances awaiting the wake word. Flushed to the agent
   *  as one turn when the wake word is detected. */
  private wakeQueue: string[] = []
  /** Cross-utterance AGGREGATION buffer (island mode). Captured utterances are
   *  held + combined here until the user pauses for `voice.aggregateMs`, then
   *  sent to the agent as ONE turn. This is the owner's turn-taking model:
   *  talk → pause → (more) → pause → … → send the whole thing when truly quiet. */
  private aggregateBuf: string[] = []
  /** Debounce timer for {@link aggregateBuf}; reset on every new utterance. */
  private aggregateTimer: ReturnType<typeof setTimeout> | null = null
  /** "Keep listening" idle timer (voice.keepListeningMs). Reset on each new
   *  queued utterance; fires → leave island listening for idle. 0 = disabled. */
  private keepListenTimer: ReturnType<typeof setTimeout> | null = null
  /** True while the CURRENT speak task is a voice turn that speaks via the `say`
   *  tool: its streamed reply text is NOT auto-synthesized, only its `say` lines
   *  are (short, deliberate, low-latency). Desktop-narration / typed turns keep
   *  the classic auto-speak-the-text behavior (sayMode = false). */
  private sayMode = false
  /** The current say-mode voice turn has explicitly used the `say` tool. This
   *  is independent of whether native TTS produced audio; if `say` was used, raw
   *  assistant text must not be spoken as a fallback. */
  private sayToolUsed = false
  /** Rate limiting window for STT transcriptions (hardening). */
  private _sttRateWindow: { start: number; count: number } | null = null
  private finalSttTail: Promise<void> = Promise.resolve()
  private finalSttQueued = 0

  constructor(
    private readonly bus: IEventBus,
    private readonly chat: IChatService,
    private readonly config: IConfigService
  ) {
    this.runtime = new VoiceRuntime(this.bus, this.registry, {
      // A real WAV clip reached the renderer.
      onClipEmitted: () => {
        this.emittedForTurn = true
      },
      // Some playback path reached the renderer (native WAV or Web Speech
      // fallback) → follow-up must wait for a drain signal before opening mic.
      // Audio is now (about to be) playing, so we're no longer silent: clear the
      // idle latch until the renderer reports the queue drained again.
      onPlaybackEmitted: () => {
        this.emittedForTurn = true
        this.playbackIdle = false
      },
      // Synthesis unavailable → surface a one-time setup notice.
      onSynthUnavailable: (detail) => this.emitSetupNotice(detail)
    })
    this.bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent))
    // When the agent seizes the desktop, speak its narration aloud even for
    // turns the user typed (not just voice turns).
    this.bus.on('agent:control', (c) => this.onAgentControl(c as AgentControl))
    // If voice is turned OFF mid-session, fully tear down any live island
    // listening / queue / timers — otherwise a zombie keep-listen timer or
    // continuous state lingers after the master switch is off (audit #6).
    this.bus.on('settings:changed', () => {
      // Settings diagnostics (§2.24): record which voice key made the engine
      // react, so the save→consume trace shows the voice engine firing for a
      // real voice change (a voice control that drives nothing = unwired).
      const reacted = changedUnder(this.config.lastChange(), 'voice')
      if (reacted.length > 0) log.info('settings reaction:', reacted.join(', '))
      const voice = this.config.get().voice
      if (!voice.enabled && this.current.status !== 'idle') void this.stop()
      // Only re-warm STT when a VOICE setting actually changed — otherwise every
      // unrelated settings save (theme, provider, …) triggered a redundant model
      // touch. First-run warmup still happens in the constructor below.
      else if (voice.enabled && reacted.length > 0) void warmupStt(voice.sttModel, voice.sttTimeoutMs)
    })
    // The agent chose to speak a line via the `say` tool → synthesize just that.
    this.bus.on('voice:say', (text) => this.speakFromTool(text as string))
    const voice = this.config.get().voice
    if (voice.enabled) void warmupStt(voice.sttModel, voice.sttTimeoutMs)
  }

  /** Speak a line the agent emitted via the `say` tool. This is the only audio
   *  produced in a say-mode voice turn. */
  private speakFromTool(text: string): void {
    if (!this.config.get().voice.enabled) return
    if (this.sayMode && this.speakTaskId) this.sayToolUsed = true
    this.enqueueSpeak(text)
  }

  async start(): Promise<void> {
    // The master switch is authoritative: with voice disabled, the island mic
    // must NOT open. (Previously the island still captured regardless.)
    if (!this.config.get().voice.enabled) {
      log.debug('voice disabled — ignoring start()')
      this.set({ status: 'idle' })
      return
    }
    // A manual mic start supersedes any hands-free follow-up window.
    this.cancelFollowUp()
    const voice = this.config.get().voice
    void warmupStt(voice.sttModel, voice.sttTimeoutMs)
    this.set({ status: 'listening' })
    // Additive channel-health: the voice engine is online (mic open).
    emitChannelHealth(this.bus, { channel: 'voice', status: 'connected' })
  }

  /** Whether the given workspace is allowed to speak (per-workspace isolation).
   *  HARDENED: only island-mode voice turns produce audio. Typed turns NEVER
   *  auto-speak, regardless of the `speakAllReplies` setting — that setting now
   *  only controls whether the island greets on entry, not whether typed turns
   *  get voice. This eliminates the "echo capture" class of bugs entirely for
   *  non-island usage. */

  /**
   * Is this utterance addressed to the assistant? True for explicit turns
   * (push-to-talk / wake word already addressed) and, in continuous-listen
   * mode, only when the configured name appears. Hearing is not responding —
   * this is the seed for the agent's decision to reply.
   */
  private isAddressed(transcript: string): boolean {
    const v = this.config.get().voice
    if (!v.continuousListen) return true // explicit capture → always a turn
    const name = (v.addressName || 'jarvis').toLowerCase().trim()
    const norm = transcript.toLowerCase()
    return name.length > 0 && new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(norm)
  }

  /** The offline wake word ("Hey Jarvis") fired — reflect it in the UI while
   *  the WakeWordEngine captures the command utterance hands-free. */
  onWakeDetected(): void {
    this.set({ status: 'listening' })
    this.bus.emit('voice:transcript', 'Listening…')
  }

  async stop(): Promise<void> {
    // Leaving voice entirely (e.g. restore from island, or the agent finished
    // desktop control and the main window is back): tear down island mode, drop
    // the wake-word queue, and cancel every timer so nothing keeps "listening"
    // or processing behind the closed session.
    const wasActive = this.current.status !== 'idle'
    this.islandMode = false
    this.sttEpoch++ // neutralize any in-flight STT so it can't spawn a turn
    this.wakeQueue = []
    this.cancelAggregate()
    if (this.keepListenTimer) {
      clearTimeout(this.keepListenTimer)
      this.keepListenTimer = null
    }
    // A manual stop is also a barge-in: flush any speaking reply + follow-up.
    this.cancelFollowUp()
    // Also cancel any in-flight agent turn. flushSpeech() only stops TTS; without
    // this the LLM turn (and any tools it's running, including desktop control)
    // would keep executing in the background after the user left/disabled voice
    // — every other stop path (bargeIn/startVoiceTurn/handleReflex) cancels it.
    if (this.voiceTaskId) {
      this.chat.cancel(this.voiceTaskId)
      this.voiceTaskId = null
    }
    // ALWAYS flush — never gate on `status === 'speaking'`. TTS clips can still
    // be draining in the (possibly hidden) window's <audio> queue even after the
    // engine's own status has moved past 'speaking' (e.g. we're awaiting the
    // playback-drain, or the reply text finished but audio is mid-clip). Gating
    // on 'speaking' is exactly why voice kept playing after a window restore.
    // flushSpeech() emits `voice:flush`, which hard-stops playback in WHICHEVER
    // window currently owns the audio (main or island).
    this.flushSpeech()
    if (this.current.status !== 'idle') this.set({ status: 'idle' })
    // Additive channel-health: the voice engine went offline.
    emitChannelHealth(this.bus, { channel: 'voice', status: 'disconnected' })
    // UI notification: confirm voice actually stopped (only when it was doing
    // something), so a background reply can never keep playing without the user
    // knowing the session ended.
    if (wasActive) {
      this.bus.emit('voice:notice', {
        level: 'info',
        reason: 'lifecycle',
        message: 'Voice stopped.'
      })
    }
  }

  // ── island wake-word queue mode ─────────────────────────────────────────────
  /**
   * Entered when the app switches to the island. Auto-greets via a real spoken
   * agent turn (no hardcoded line) and then begins wake-word listening. Ambient
   * non-wake utterances are dropped by default; if the user explicitly enables
   * continuousListen, genuine non-wake utterances are buffered silently in
   * {@link wakeQueue} and sent only when the wake word is heard. Idempotent +
   * gated on the master switch.
   */
  enterIslandMode(): void {
    if (!this.config.get().voice.enabled) return
    if (this.islandMode) return
    this.islandMode = true
    const voice = this.config.get().voice
    void warmupStt(voice.sttModel, voice.sttTimeoutMs)
    // Additive channel-health: hands-free voice is online.
    emitChannelHealth(this.bus, { channel: 'voice', status: 'connected', detail: 'island mode' })
    this.wakeQueue = []
    this.cancelFollowUp()
    // Open the permanent voice session in the FRONTEND up front, so island
    // voice reuses + DISPLAYS one session: the assistant page shows the
    // conversation, the session nav updates, and turns are stored to it —
    // instead of only running in the background against a session the UI never
    // opened (the user previously had to open the voice session by hand first).
    this.chat.openVoiceSession()
    // Claim island audio ownership before the greeting task can emit its first
    // `say` clip. Without this, a very fast/cached greeting can be broadcast
    // while the hidden main window still owns playback, which is silent on some
    // Electron/Linux setups.
    this.set({ status: 'processing', queued: 0 })
    if (this.config.get().voice.islandWelcome) void this.startWelcome()
    else this.enterListening()
  }

  /** Fire the spoken welcome as a normal voice turn; hand off to listening when
   *  it finishes (see finishSpeaking). Falls back to listening on failure. */
  private async startWelcome(): Promise<void> {
    await this.startVoiceTurn(ISLAND_WELCOME_PROMPT, { hidden: true })
  }

  /** Open the mic for continuous wake-word listening (renderer runs the VAD
   *  segmenter off `continuous:true`). Non-wake segments are ignored unless the
   *  user explicitly enabled continuousListen. */
  private enterListening(): void {
    if (!this.islandMode) return
    // Voice may have been disabled mid-session — never re-open the mic then.
    if (!this.config.get().voice.enabled) {
      void this.stop()
      return
    }
    this.cancelFollowUp()
    this.set({ status: 'listening', autoCapture: true, continuous: true, queued: this.wakeQueue.length })
    this.armKeepListen()
  }

  /** (Re)arm the "keep listening" idle timer. 0 = listen indefinitely. Reset on
   *  every new queued utterance so activity keeps the session alive. */
  private armKeepListen(): void {
    if (this.keepListenTimer) {
      clearTimeout(this.keepListenTimer)
      this.keepListenTimer = null
    }
    const ms = this.config.get().voice.keepListeningMs
    if (ms <= 0) return
    this.keepListenTimer = setTimeout(() => {
      this.keepListenTimer = null
      // Long silence, no wake word → close the mic (stay in island, go idle).
      if (this.islandMode && this.current.status === 'listening') {
        this.wakeQueue = []
        this.set({ status: 'idle', continuous: false, queued: 0 })
      }
    }, ms)
  }

  // ── cross-utterance aggregation (owner's turn-taking model) ─────────────────
  /**
   * Hold a captured island utterance and combine it with any that follow within
   * `voice.aggregateMs`, resetting the window on every new utterance. When the
   * user finally pauses for the full window, {@link armAggregateTimer} flushes
   * the combined text to the agent as ONE turn (answered via the `say` tool).
   */
  private aggregateUtterance(clean: string): void {
    this.aggregateBuf.push(clean)
    // Show the message building live in the island caption.
    this.bus.emit('voice:transcript', this.aggregateBuf.join(' '))
    // Stay in continuous listening while we wait for more speech — the renderer
    // keeps the mic open on this state so the user can just keep talking.
    this.set({ status: 'listening', autoCapture: true, continuous: true, queued: 0 })
    // Activity keeps the whole session alive (resets the keep-listen idle timer).
    this.armKeepListen()
    this.armAggregateTimer()
  }

  /**
   * (Re)arm the aggregation-window timer. It fires once the user has been silent
   * for `voice.aggregateMs` with no new utterance, flushing the combined buffer
   * as a single agent turn. Any new utterance clears + re-arms it, so the window
   * slides forward for as long as the user keeps talking.
   */
  private armAggregateTimer(): void {
    if (this.aggregateTimer) clearTimeout(this.aggregateTimer)
    // Floor the window: a 0/negative value would flush on a zero-delay timer,
    // firing a fresh agent turn between the natural micro-pauses of a single
    // spoken sentence (defeating turn aggregation and spamming the agent). A
    // small floor keeps aggregation meaningful while still feeling immediate.
    const ms = Math.max(250, this.config.get().voice.aggregateMs)
    this.aggregateTimer = setTimeout(() => {
      this.aggregateTimer = null
      const combined = this.aggregateBuf.join(' ').replace(/\s+/g, ' ').trim()
      this.aggregateBuf = []
      if (!this.islandMode) return
      if (!combined) {
        this.enterListening()
        return
      }
      void this.startVoiceTurn(combined)
    }, ms)
  }

  /** Cancel a pending aggregation window and drop its buffer (a new turn, a
   *  reflex "stop", barge-in, or leaving the island supersedes it). */
  private cancelAggregate(): void {
    if (this.aggregateTimer) {
      clearTimeout(this.aggregateTimer)
      this.aggregateTimer = null
    }
    this.aggregateBuf = []
  }

  /** After a reply's audio drains, resume the right listening mode. */
  private resumeAfterReply(): void {
    if (this.islandMode) this.enterListening()
    else this.armFollowUp()
  }

  /**
   * Start (or supersede) the single in-flight voice turn. Cancels any previous
   * voice task FIRST so a late wake-word/push-to-talk capture can never orphan a
   * running agent turn or clobber `voiceTaskId` (audit #2/#5). All voice entry
   * points route through here.
   */
  private async startVoiceTurn(prompt: string, opts: { hidden?: boolean } = {}): Promise<void> {
    const text = prompt.trim()
    // A turn is starting — drop any pending aggregation window so a late timer
    // can't fire a second, duplicate turn on top of this one.
    this.cancelAggregate()
    if (!text) {
      if (this.islandMode) this.enterListening()
      return
    }
    if (this.voiceTaskId) {
      this.chat.cancel(this.voiceTaskId)
      this.voiceTaskId = null
    }
    try {
      const { taskId } = await this.chat.start(VOICE_WORKSPACE, text, {
        voice: true,
        // Island (hands-free) turns use the fully-isolated island voice brain;
        // push-to-talk turns keep the assistant voice prompt.
        island: this.islandMode,
        conversationId: VOICE_CONVERSATION,
        hidden: opts.hidden === true
      })
      this.voiceTaskId = taskId
      this.beginSpeaking(taskId)
    } catch (err) {
      log.error('voice turn failed:', err)
      if (this.islandMode) this.enterListening()
      else this.set({ status: 'idle' })
    }
  }

  state(): VoiceState {
    return { ...this.current }
  }

  /** The selectable TTS voices for the ACTIVE engine (for Settings). */
  listVoices(): VoiceOption[] {
    return this.registry.listVoices(this.config.get().voice.engine)
  }

  /** Full runtime discovery of installed engines + their voices (for Settings). */
  catalog(): Promise<VoiceEngineInfo[]> {
    return this.registry.describe()
  }

  /** The currently-selected voice id for the active engine (with a sane default). */
  private selectedVoice(): string {
    const v = this.config.get().voice
    return v.voices[v.engine] || this.registry.defaultVoiceForEngine(v.engine)
  }

  /** Build the current synth options from settings for a runtime speak call. */
  private speakOpts(): SpeakOptions {
    const v = this.config.get().voice
    return { engine: v.engine, voice: this.selectedVoice(), speed: v.rate, noise: v.piperNoise }
  }

  private sttTimeoutMs(): number {
    return this.config.get().voice.sttTimeoutMs
  }

  /** Release the persistent TTS + STT model processes on shutdown. */
  async dispose(): Promise<void> {
    // stop() clears the island keep-listen + aggregate timers (which dispose()
    // used to leave running) and bumps sttEpoch so a late STT result is dropped,
    // preventing a timer/callback from firing against torn-down state.
    await this.stop()
    this.cancelFollowUp()
    await Promise.all([this.runtime.dispose(), disposeStt()])
  }

  /**
   * Synthesize a short demo line in `voice` so the user can audition it in
   * Settings. Returns a data-URL, or null when the engine isn't installed.
   */
  async preview(voice: string): Promise<string | null> {
    const v = this.config.get().voice
    return this.runtime.synthOnce('Hi, this is how I sound as your assistant.', {
      engine: v.engine,
      voice,
      speed: v.rate,
      noise: v.piperNoise
    })
  }

  async ingestAudio(audioBase64: string): Promise<void> {
    if (this.finalSttQueued >= MAX_FINAL_STT_QUEUE) {
      log.warn('final STT queue full; rejecting segment')
      this.bus.emit('voice:notice', {
        level: 'warn',
        reason: 'runtime-error',
        message: 'Voice transcription is falling behind; one audio segment could not be queued.',
        hint: 'Use a smaller STT model or pause briefly before continuing.'
      })
      return
    }
    this.finalSttQueued++
    const epoch = this.sttEpoch
    const run = this.finalSttTail.then(() => {
      // stop()/bargeIn() invalidates every clip queued before it, not only the
      // transcription that happened to be active at that exact moment.
      if (epoch !== this.sttEpoch) return
      return this.processAudio(audioBase64)
    })
    // Keep the serializer alive after a failed item; the caller still receives
    // the original rejection through `run`.
    this.finalSttTail = run.catch(() => undefined)
    try {
      await run
    } finally {
      this.finalSttQueued--
    }
  }

  private async processAudio(audioBase64: string): Promise<void> {
    if (!this.config.get().voice.enabled) {
      this.set({ status: 'idle' })
      return
    }
    // Never transcribe while the agent autonomously controls the desktop — a
    // captured segment must not become a competing turn or hijack the narration
    // channel. Belt-and-suspenders on top of the renderer's mic gating (which
    // already suppresses capture whenever agent.active), so even a late/queued
    // segment that slips through is dropped here.
    if (this.agentActive) return
    if (!audioBase64) {
      if (!this.islandMode) this.set({ status: 'idle' })
      return
    }

    // --- Hardening: audio input size limit (max 10 MiB base64 ≈ ~7.5 MiB raw) ---
    // Prevents DoS via oversized audio uploads that could OOM during decoding.
    const MAX_AUDIO_BASE64_BYTES = 10_485_760
    if (audioBase64.length > MAX_AUDIO_BASE64_BYTES) {
      log.warn('audio input too large, rejecting', audioBase64.length)
      if (!this.islandMode) this.set({ status: 'idle' })
      return
    }

    // A wake-word WAV can be using the shared worker outside finalSttTail. Wait
    // for that authoritative transcription instead of dropping this VAD clip.
    const waitStarted = Date.now()
    while (this.sttBusy && Date.now() - waitStarted < this.sttTimeoutMs()) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    if (this.sttBusy) {
      this.bus.emit('voice:notice', {
        level: 'warn',
        reason: 'runtime-error',
        message: 'Voice transcription remained busy and the queued segment timed out.',
        hint: 'Try a smaller STT model.'
      })
      return
    }

    // --- Hardening: transcription rate limit (max 20/min of ADMITTED work) ---
    const now = Date.now()
    if (!this._sttRateWindow) this._sttRateWindow = { start: now, count: 0 }
    if (now - this._sttRateWindow.start > 60_000) {
      this._sttRateWindow = { start: now, count: 0 }
    }
    this._sttRateWindow.count++
    if (this._sttRateWindow.count > 20) {
      log.warn('STT rate limit exceeded (20/min), dropping segment')
      return
    }

    // In island mode keep the UI on "listening" during STT so the renderer's
    // continuous mic never pauses between utterances. Only push-to-talk shows a
    // discrete "processing" state.
    if (!this.islandMode) this.set({ status: 'processing' })
    let transcript = ''
    const epoch = this.sttEpoch
    this.sttBusy = true
    try {
      transcript = await sttTranscribe(audioBase64, this.config.get().voice.sttModel || 'base.en', this.sttTimeoutMs())
    } catch (err) {
      log.error('transcription failed:', err)
      this.bus.emit(
        'voice:transcript',
        'Speech-to-text unavailable. The Codexa voice venv (faster-whisper) could not run — ' +
          'ensure ~/.config/codexa/venv exists, or install whisper.cpp (`whisper-cli`), plus ffmpeg.'
      )
      // Additive channel-health: STT is unavailable → the voice channel is
      // degraded (it can still speak, but can't hear).
      emitChannelHealth(this.bus, { channel: 'voice', status: 'degraded', detail: 'speech-to-text unavailable' })
      if (this.islandMode) this.enterListening()
      else this.set({ status: 'idle' })
      return
    } finally {
      this.sttBusy = false
    }

    // Superseded by a stop()/bargeIn() that happened WHILE we were transcribing
    // → drop this result instead of spawning a stray turn after teardown.
    if (epoch !== this.sttEpoch) {
      if (this.islandMode) { if (this.current.status !== 'speaking') this.enterListening() }
      else this.set({ status: 'idle' })
      return
    }

    const clean = transcript.trim()
    if (!clean) {
      // Silence / no speech in the segment — do NOT run an agent turn or queue
      // anything. This kills the phantom "processing a random message" that
      // happened when silent captures were sent downstream.
      if (this.islandMode) {
        if (this.current.status !== 'speaking') this.enterListening()
      } else {
        this.set({ status: 'idle' })
      }
      return
    }

    // Reflex router: a spoken "stop"/"cancel"/… barges in on the current reply.
    if (this.handleReflex(clean)) return

    // Echo self-capture guard (defense-in-depth on top of the renderer's
    // acoustic echo cancellation + raised barge-in threshold): if this matches a
    // line we just spoke, it's our own TTS bleeding back — never a turn.
    if (this.isSelfEcho(clean)) {
      if (this.islandMode) {
        if (this.current.status !== 'speaking') this.enterListening()
      } else {
        this.set({ status: 'idle' })
      }
      return
    }

    if (this.islandMode) {
      // Never treat our own reply (still audibly playing) as user input.
      if (this.current.status === 'speaking') return
      // Drop obvious Whisper noise-hallucinations so ambient silence / echo
      // never enters the aggregation buffer as garbage ("Thank you." / "you").
      if (isNoiseTranscript(clean)) {
        this.enterListening()
        return
      }
      // Owner's turn-taking procedure: do NOT send this utterance immediately.
      // HOLD it and combine it with any further speech that arrives within the
      // aggregation window (voice.aggregateMs). Every new utterance RESETS the
      // window; only once the user has paused for the full window is the entire
      // combined message sent to the agent as ONE turn — answered via `say`.
      // No wake word required.
      this.aggregateUtterance(clean)
      return
    }

    // Push-to-talk / non-island path.
    this.bus.emit('voice:transcript', clean)
    // Drop Whisper silence/noise hallucinations here too. Without this, an
    // auto-opened follow-up mic (or a hot mic with no echo cancellation)
    // captures a phantom like "So, I'm going to go ahead and do this." and — via
    // isAddressed()==true when continuousListen is off — turns it into a real
    // agent turn. That is the reported "agent talks to itself" loop.
    if (isNoiseTranscript(clean)) {
      this.set({ status: this.current.status === 'listening' ? 'listening' : 'idle' })
      return
    }
    if (!this.isAddressed(clean)) {
      this.set({ status: 'listening' })
      return
    }
    await this.startVoiceTurn(clean)
  }

  /**
   * Wake-word / hands-free path: a locally-captured 16 kHz WAV (produced by the
   * offline WakeWordEngine) → local STT → agent. No ffmpeg needed (already the
   * right format). Deletes the WAV when done. Fully offline.
   */
  async ingestWavFile(wavPath: string): Promise<void> {
    // Never open a competing turn while the agent autonomously controls the
    // desktop: a wake-word capture here would start a second agent task and
    // hijack the narration channel mid-control. Drop the utterance and clean up.
    if (!this.config.get().voice.enabled) {
      await rm(wavPath, { force: true }).catch(() => undefined)
      return
    }
    // In island mode the renderer mic + text wake-word IS the capture path, so
    // ignore the acoustic wake worker's utterances to avoid a double pipeline.
    if (this.islandMode) {
      await rm(wavPath, { force: true }).catch(() => undefined)
      return
    }
    if (this.agentActive) {
      log.debug('ignoring wake-word utterance during agent desktop control')
      await rm(wavPath, { force: true }).catch(() => undefined)
      return
    }
    // Don't overlap with an in-flight transcription (CPU/model contention).
    if (this.sttBusy) {
      await rm(wavPath, { force: true }).catch(() => undefined)
      return
    }
    this.set({ status: 'processing' })
    let transcript = ''
    const epoch = this.sttEpoch
    this.sttBusy = true
    try {
      transcript = await transcribeWav(wavPath, this.config.get().voice.sttModel || 'base.en', this.sttTimeoutMs())
    } catch (err) {
      log.error('wake transcription failed:', err)
      // Additive channel-health: STT is unavailable → voice channel degraded.
      emitChannelHealth(this.bus, { channel: 'voice', status: 'degraded', detail: 'speech-to-text unavailable' })
      this.set({ status: 'idle' })
      return
    } finally {
      this.sttBusy = false
      await rm(wavPath, { force: true }).catch(() => undefined)
    }
    // stop()/bargeIn() while Whisper was running invalidates this capture.
    if (epoch !== this.sttEpoch) {
      this.set({ status: 'idle' })
      return
    }
    if (!transcript.trim()) {
      this.set({ status: 'idle' })
      return
    }
    this.bus.emit('voice:transcript', transcript)
    if (this.handleReflex(transcript)) return
    // Drop noise/hallucinations before they can become a turn.
    if (isNoiseTranscript(transcript.trim())) {
      this.set({ status: 'idle' })
      return
    }
    if (!this.isAddressed(transcript)) {
      this.set({ status: 'listening' })
      return
    }
    await this.startVoiceTurn(transcript)
  }

  // ── live captions (interim STT) ─────────────────────────────────────────────
  /**
   * Transcribe a partial, mid-utterance clip for LIVE captions only. Best-effort
   * and island-only: dropped if the master switch is off, if not in island mode,
   * or if any transcription (interim or final) is already running — so a partial
   * never contends with the authoritative final utterance. Emits the in-progress
   * text as a caption but NEVER starts an agent turn.
   */
  async ingestInterim(audioBase64: string): Promise<void> {
    const v = this.config.get().voice
    // Also dropped during agent desktop control (no live captions from a mic
    // that must stay closed while the agent drives the machine).
    if (!v.enabled || !this.islandMode || this.agentActive || !audioBase64) return
    if (this.interimBusy || this.sttBusy) return
    this.interimBusy = true
    try {
      const text = await sttTranscribe(audioBase64, v.sttModel || 'base.en', Math.min(v.sttTimeoutMs, 15_000))
      const clean = (text || '').trim()
      if (!clean || isNoiseTranscript(clean) || this.isSelfEcho(clean)) return
      // Live caption only — NEVER processed as a turn (the authoritative final
      // clip drives aggregation). Shows the user's words as they speak; the
      // aggregation buffer then emits the combined message on the final clip.
      this.bus.emit('voice:transcript', clean)
    } catch {
      // Interim failures are silent; the final clip is authoritative.
    } finally {
      this.interimBusy = false
    }
  }

  /**
   * Island barge-in: the user started speaking over a spoken reply. Cut the
   * reply + its agent turn and return to listening so the incoming utterance
   * becomes the next input — WITHOUT tearing down island mode (unlike `stop`).
   * The next captured utterance is flagged as a direct address so it's answered
   * even without the wake word. No-op unless we're actually speaking.
   */
  bargeIn(): void {
    if (!this.config.get().voice.enabled) return
    if (this.current.status !== 'speaking') return
    this.sttEpoch++ // a transcription in flight when barge-in fires is stale
    this.flushSpeech()
    if (this.voiceTaskId) {
      this.chat.cancel(this.voiceTaskId)
      this.voiceTaskId = null
    }
    // Return to listening. The interrupting utterance then goes through the SAME
    // gates as any other (noise filter → wake word / queue) — barge-in never
    // force-injects a turn, so a false trigger (echo/noise) can't make the agent
    // answer itself. To issue a new command, address it by name or say "stop".
    if (this.islandMode) this.enterListening()
    else this.set({ status: 'idle' })
  }

  // ── echo self-capture guard ─────────────────────────────────────────────────
  /** Record a line we're about to speak so a captured transcript matching it can
   *  be recognized as our own voice (not the user). Keeps a short rolling window. */
  private rememberSpoken(text: string): void {
    const norm = normalizeForEcho(text)
    if (!norm) return
    const now = Date.now()
    const cutoff = now - ECHO_WINDOW_MS
    this.recentSpoken = this.recentSpoken.filter((r) => r.at >= cutoff)
    this.recentSpoken.push({ norm, at: now })
    if (this.recentSpoken.length > 12) this.recentSpoken.splice(0, this.recentSpoken.length - 12)
  }

  /** True when the transcript is really our own recent TTS bleeding back in. */
  private isSelfEcho(transcript: string): boolean {
    const norm = normalizeForEcho(transcript)
    if (!norm) return false
    const now = Date.now()
    for (const r of this.recentSpoken) {
      if (now - r.at > ECHO_WINDOW_MS) continue
      if (r.norm.includes(norm) || norm.includes(r.norm)) return true
      if (tokenOverlap(norm, r.norm) >= 0.6) return true
    }
    return false
  }

  // ── barge-in / reflex router ────────────────────────────────────────────────
  /**
   * Local reflex commands (no LLM). Returns true when the transcript was a
   * reflex and was handled here — the caller must NOT start an agent turn.
   * "stop"/"cancel"/… → flush any in-flight speech, cancel the active voice
   * task, and return to idle.
   */
  private handleReflex(transcript: string): boolean {
    const norm = transcript.toLowerCase().replace(/[^a-z' ]/g, '').replace(/\s+/g, ' ').trim()
    if (!REFLEX_STOP.test(norm)) return false
    this.flushSpeech()
    if (this.voiceTaskId) {
      this.chat.cancel(this.voiceTaskId)
      this.voiceTaskId = null
    }
    // In island mode a spoken "stop" just silences the current reply and returns
    // to listening (the session stays open); otherwise it ends the voice turn.
    if (this.islandMode) this.enterListening()
    else this.set({ status: 'idle' })
    return true
  }

  /**
   * Barge-in: hard-clear the TTS pipeline so a new turn (or a "stop") interrupts
   * the current reply instead of queuing behind it. Resets the speak chain, the
   * spoken cursor + the current task's stream buffer, cancels any follow-up
   * window, and signals the renderer to drop its audio queue + stop the clip.
   */
  private flushSpeech(): void {
    // Barge-in in ONE atomic step: the runtime flushes its queue, cancels any
    // in-flight synthesis, and emits `voice:flush` so the renderer drops its
    // audio queue + stops the current clip — no stale clip can play over the
    // new turn.
    this.runtime.interrupt()
    if (this.speakTaskId) this.streamBuf.delete(this.speakTaskId)
    this.speakTaskId = null
    this.spokenLen = 0
    this.emittedForTurn = false
    this.sayToolUsed = false
    this.cancelFollowUp()
    // A barge-in / reflex-stop also discards any half-built aggregation buffer
    // so interrupted speech isn't stitched onto the next turn.
    this.cancelAggregate()
  }

  // ── follow-up / conversation mode ───────────────────────────────────────────
  /** Cancel a pending hands-free follow-up window (new turn or barge-in). Also
   *  stands down any pending drain-gated arming so a late playback-idle/cooldown
   *  callback can't re-open the mic after we've moved on. */
  private cancelFollowUp(): void {
    this.followUpToken++
    this.awaitingDrain = false
    if (this.drainSafetyTimer) {
      clearTimeout(this.drainSafetyTimer)
      this.drainSafetyTimer = null
    }
    if (this.followUpTimer) {
      clearTimeout(this.followUpTimer)
      this.followUpTimer = null
    }
  }

  /**
   * Voice reply text finished but its audio is still playing in the renderer.
   * Hold the follow-up until the renderer signals its TTS queue has drained
   * (`onPlaybackIdle`), so the hands-free mic never opens over the bot's own
   * voice. A safety timer arms anyway if that signal never comes.
   */
  private armResumeAfterDrain(): void {
    if (this.drainSafetyTimer) clearTimeout(this.drainSafetyTimer)
    this.drainSafetyTimer = null
    this.awaitingDrain = true
    // Fast path: the reply's audio already drained (the renderer reported idle
    // before this `done` event). No further idle callback is coming, so settle
    // now through the normal idle path — which still applies the echo-tail
    // cooldown — instead of stalling for PLAYBACK_DRAIN_SAFETY_MS.
    if (this.playbackIdle) {
      this.onPlaybackIdle()
      return
    }
    this.drainSafetyTimer = setTimeout(() => {
      this.drainSafetyTimer = null
      if (!this.awaitingDrain) return
      this.awaitingDrain = false
      this.resumeAfterReply()
    }, PLAYBACK_DRAIN_SAFETY_MS)
  }

  /**
   * Renderer reports the TTS queue drained (bot is silent). If we were holding a
   * follow-up window for it, arm listening after a short echo-tail cooldown.
   * Ignored otherwise (mid-reply between-sentence drains, or no pending follow-up).
   */
  onPlaybackIdle(): void {
    // Latch the renderer's silence even when we're not yet awaiting a drain, so
    // a drain that lands before the `done` event isn't lost (armResumeAfterDrain
    // reads this to avoid stalling for the safety timeout).
    this.playbackIdle = true
    if (!this.awaitingDrain) return
    this.awaitingDrain = false
    if (this.drainSafetyTimer) {
      clearTimeout(this.drainSafetyTimer)
      this.drainSafetyTimer = null
    }
    const token = this.followUpToken
    setTimeout(() => {
      // A new turn / barge-in / manual mic start during the cooldown supersedes
      // this — don't re-open the mic on top of it.
      if (token !== this.followUpToken) return
      this.resumeAfterReply()
    }, FOLLOWUP_ECHO_COOLDOWN_MS)
  }

  /**
   * After a voice reply finishes, re-arm listening for a short window so the
   * user can continue hands-free (no wake word). Gated on `voice.followUp` and
   * suppressed during agent desktop-control (never open a hot mic then).
   */
  private armFollowUp(): void {
    if (!this.config.get().voice.followUp) return
    if (this.agentActive) return
    this.cancelFollowUp()
    this.set({ status: 'listening', autoCapture: true, followUp: true })
    const ms = this.config.get().voice.followUpMs
    this.followUpTimer = setTimeout(() => {
      this.followUpTimer = null
      // Window elapsed with no new turn → return to idle + clear autoCapture.
      if (this.current.status === 'listening') this.set({ status: 'idle' })
    }, ms)
  }

  // ── desktop control → speak narration ──────────────────────────────────────
  private onAgentControl(c: AgentControl): void {
    if (c.surface !== 'desktop') return
    if (c.active) {
      // Autonomous desktop control → no hot mic. Kill any pending follow-up
      // window and flag agent-active so finishSpeaking won't re-arm listening.
      this.agentActive = true
      this.cancelFollowUp()
      // Speak this desktop task's narration (including anything already streamed
      // before it seized the desktop). Voice mode for desktop control is opt-in:
      // a voice-invoked task (taskId === voiceTaskId) speaks concise say-lines;
      // a normal/typed task keeps default behavior (no forced limiting).
      this.beginSpeaking(c.taskId)
    } else {
      this.agentActive = false
      if (this.speakTaskId === c.taskId) this.finishSpeaking(c.taskId)
    }
  }

  // ── agent reply → live TTS ─────────────────────────────────────────────────
  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return

    // HARDENED: voice output is island-mode ONLY. Typed turns (from the
    // composer) NEVER auto-speak — this eliminates the entire class of echo
    // capture bugs and makes the voice system strictly island-scoped. The
    // `say` tool + beginSpeaking are only activated via startVoiceTurn (island)
    // or onAgentControl (desktop control narration).
    // (The old `speakAllReplies` auto-arm path is removed.)

    if (ev.type === 'text_delta') {
      const buf = (this.streamBuf.get(ev.taskId) ?? '') + ev.text
      this.streamBuf.set(ev.taskId, buf)
      // In say-mode the streamed reply text is NOT spoken — only `say` lines are.
      if (ev.taskId === this.speakTaskId && !this.sayMode) this.flushSentences(buf, false)
      return
    }

    // JARVIS narration: speak a live play-by-play of multi-agent work so the
    // user hears WHAT is happening while the parent runs tools silently.
    if (ev.type === 'subagent' && ev.taskId === this.speakTaskId) {
      this.narrateSubAgent(ev.subAgentId, ev.role, ev.status, ev.error)
      return
    }

    if (ev.type === 'done' || ev.type === 'error') {
      if (ev.taskId === this.speakTaskId) this.finishSpeaking(ev.taskId)
      // Clear the voice-turn handle even if a barge-in already dropped the
      // speak task, so a stale id can't be cancelled by a later reflex.
      if (ev.taskId === this.voiceTaskId) this.voiceTaskId = null
      this.streamBuf.delete(ev.taskId)
      // Forget this task's narration bookkeeping (a voice turn is one task).
      this.narratedSub.clear()
    }
  }

  /** Speak a concise, deduped line for a subagent lifecycle transition. */
  private narrateSubAgent(id: string, role: string, status: SubAgentStatus, error?: string): void {
    if (!this.config.get().voice.narrateAgents) return
    const key = `${id}:${status}`
    if (this.narratedSub.has(key)) return
    // Only narrate the meaningful transitions (not every `working` heartbeat).
    const who = (role || 'agent').trim()
    let line = ''
    switch (status) {
      case 'spawned':
        line = `${who} activated.`
        break
      case 'completed':
        line = `${who} completed.`
        break
      case 'blocked':
        line = `${who} needs input.`
        break
      case 'failed':
        line = error ? `${who} failed. ${truncateSpoken(error)}` : `${who} failed.`
        break
      default:
        return // 'working' → no per-heartbeat narration
    }
    this.narratedSub.add(key)
    this.enqueueSpeak(line)
  }

  /** Mark `taskId` as the one we narrate, speaking any text already streamed. */
  private beginSpeaking(taskId: string): void {
    if (this.speakTaskId === taskId) return
    // Barge-in: a different task is taking over the voice — flush the previous
    // reply's queued/streaming audio so they never overlap or concatenate.
    if (this.speakTaskId && this.speakTaskId !== taskId) this.flushSpeech()
    // A brand-new turn also cancels any hands-free follow-up window.
    this.cancelFollowUp()
    this.speakTaskId = taskId
    this.spokenLen = 0
    this.emittedForTurn = false
    this.sayToolUsed = false
    // The `say` tool is disabled, so EVERY turn — voice, desktop, typed — speaks
    // the normal streamed reply text. (Previously voice turns waited for a `say`
    // line, which drove the greeting/echo loop.)
    this.sayMode = false
    const buf = this.streamBuf.get(taskId) ?? ''
    // Speak whatever reply text has already streamed (text mode only). No canned
    // "Right away." pre-ack — the agent's own words are the only voice heard.
    if (buf && !this.sayMode) this.flushSentences(buf, false)
  }

  private finishSpeaking(taskId: string): void {
    const buf = this.streamBuf.get(taskId) ?? ''
    const hasTrailing = buf.slice(this.spokenLen).trim().length > 0
    // Text mode → speak the trailing sentence. Say-mode → the reply text is not
    // spoken, EXCEPT as a safety net: if the agent finished a voice turn without
    // ever calling `say`, speak the reply so we're never silent.
    const speakTrailing = shouldSpeakTrailingReply({ sayMode: this.sayMode, sayToolUsed: this.sayToolUsed, hasTrailing })
    if (speakTrailing) this.flushSentences(buf, true)
    else this.spokenLen = buf.length // consume the buffer without speaking it
    const wasVoiceTurn = taskId === this.voiceTaskId
    // Treat a just-enqueued trailing flush as emitted audio so the resume path
    // waits for it to finish playing before re-opening the mic.
    const emittedAudio = this.emittedForTurn || (speakTrailing && hasTrailing)
    this.speakTaskId = null
    this.spokenLen = 0
    this.sayToolUsed = false
    if (wasVoiceTurn) this.voiceTaskId = null

    // After a voice reply, resume listening: island mode always re-opens the
    // continuous wake-word mic; otherwise the hands-free follow-up window (if
    // enabled). Both wait for the TTS to finish playing so the mic doesn't
    // capture the reply's own tail.
    const resumes = wasVoiceTurn && !this.agentActive && (this.islandMode || this.config.get().voice.followUp)

    if (resumes && emittedAudio) {
      // The `done` event marks end-of-TEXT, but the reply's TTS clips are still
      // playing in the renderer's <audio> queue. Hold until the renderer reports
      // the queue drained (onPlaybackIdle) + a short cooldown, then resume.
      this.armResumeAfterDrain()
      return
    }

    if (resumes) {
      // No audible TTS was emitted (engine unavailable → silent fallback).
      // Nothing for the mic to capture, so resume immediately.
      this.resumeAfterReply()
      return
    }

    if (this.current.status === 'speaking' || this.current.status === 'processing') {
      this.set({ status: 'idle' })
    }
  }

  /**
   * Speak whole sentences from `buf` as soon as they complete. `final` flushes
   * whatever remains (the trailing sentence without terminal punctuation).
   */
  private flushSentences(buf: string, final: boolean): void {
    const unspoken = buf.slice(this.spokenLen)
    if (!unspoken) return

    if (final) {
      const rest = unspoken.trim()
      if (rest) this.enqueueSpeak(rest)
      this.spokenLen = buf.length
      return
    }

    // Fast first audio: before anything has been spoken this turn AND while the
    // opening sentence is still streaming (no terminator yet), flush the first
    // PHRASE at a clause boundary so the TTS engine starts synthesizing the
    // opening words immediately. This cuts perceived latency without making the
    // rest choppy — every later chunk still uses full-sentence granularity.
    if (this.spokenLen === 0 && !/[.!?…\n]/.test(unspoken)) {
      const early = firstPhraseBreak(unspoken)
      if (early > 0) {
        const chunk = unspoken.slice(0, early).trim()
        this.spokenLen += early
        if (chunk.length >= MIN_SPEAK_CHARS) this.enqueueSpeak(chunk)
        return
      }
    }

    // Greedy match from the start up to the LAST sentence terminator, so all
    // currently-complete sentences are spoken together (natural cadence).
    const match = /^[\s\S]*[.!?…\n]/.exec(unspoken)
    if (!match) return
    const chunk = match[0].trim()
    this.spokenLen += match[0].length
    if (chunk.length >= MIN_SPEAK_CHARS) this.enqueueSpeak(chunk)
  }

  private enqueueSpeak(text: string): void {
    // Master switch, enforced at the SINGLE choke point every TTS path funnels
    // through (streamed reply, desktop-control narration, subagent narration,
    // the `say` tool). With voice disabled, NOTHING is synthesized — this is
    // what closes the "voice off but the agent still talks during desktop
    // control" path once, instead of guarding each caller.
    if (!this.config.get().voice.enabled) return
    const clean = text.trim()
    if (!clean) return
    // Skip chunks with nothing pronounceable (e.g. "...", "—") so we don't flip
    // to "speaking" for silent content. (The runtime guards this too.)
    if (!/[a-z0-9]/i.test(clean)) return
    // Record what we're speaking so the echo guard can recognize it if it bleeds
    // back through the mic while barge-in keeps the mic hot during playback.
    this.rememberSpoken(clean)
    if (this.current.status !== 'speaking') this.set({ status: 'speaking' })
    // Audio is now pending (queued for synth/playback) — clear the silence latch
    // so a drain from an EARLIER line can't fast-path the resume before this one
    // has played. The renderer re-latches it via onPlaybackIdle when truly done.
    this.playbackIdle = false
    // Hand the line to the runtime, which splits it into speakable units,
    // schedules generate-ahead synthesis, caches results, and emits
    // `voice:audio` clips IN ORDER. The `onClipEmitted` hook flips
    // `emittedForTurn` so follow-up waits for playback to drain.
    this.runtime.speak(clean, this.speakOpts())
  }

  /** Emit a one-time (per session) TTS-unavailable notice so the renderer can
   *  toast "install KittenTTS" instead of the island silently pretending to
   *  speak. Deduped by reason code so we don't spam per-sentence. */
  private ttsNoticeEmitted = false
  private emitSetupNotice(detail: string): void {
    if (this.ttsNoticeEmitted) return
    this.ttsNoticeEmitted = true
    this.bus.emit('voice:notice', {
      level: 'warn',
      reason: 'tts-unavailable',
      message: `Voice replies are silent — ${detail}. The Web Speech fallback does not work on Linux Electron.`,
      hint: 'Run: npm run setup:voice'
    })
  }

  private set(state: VoiceState): void {
    // Stamp the whole island session with `island: true` so the island window
    // owns TTS playback for every state (welcome, processing, speaking), not
    // just continuous listening. `islandMode` is already false by the time
    // `stop()` emits idle, so leaving the island naturally clears the flag.
    const next = this.islandMode ? { ...state, island: true } : state
    this.current = next
    this.bus.emit('voice:state', next)
  }
}

/** Clip a narrated error to a short spoken phrase (full text stays in the UI). */
function truncateSpoken(s: string): string {
  const clean = s.replace(/\s+/g, ' ').trim()
  return clean.length > 80 ? `${clean.slice(0, 79)}…` : clean
}

/**
 * Index at which to break the OPENING phrase for fast first-audio, or -1 to wait
 * for more text. Prefers a natural clause boundary (comma / semicolon / colon /
 * dash followed by space) once past a small lead-in, so the first spoken unit is
 * a coherent phrase — never a single word. If no clause boundary arrives, it
 * breaks at the last word boundary before {@link FIRST_PHRASE_MAX_CHARS} so the
 * first sound is never delayed by a long, punctuation-free opening.
 */
function firstPhraseBreak(text: string): number {
  const clause = /[,;:—–-]\s/g
  let m: RegExpExecArray | null
  while ((m = clause.exec(text)) !== null) {
    if (m.index + 1 >= FIRST_PHRASE_MIN_CHARS) return m.index + 1 // include the punctuation, leave the space
  }
  if (text.length >= FIRST_PHRASE_MAX_CHARS) {
    const ws = text.slice(0, FIRST_PHRASE_MAX_CHARS).lastIndexOf(' ')
    return ws >= FIRST_PHRASE_MIN_CHARS ? ws : FIRST_PHRASE_MAX_CHARS
  }
  return -1
}

/**
 * How long a spoken line stays in the echo-guard window (ms).
 *
 * This MUST cover the full round-trip from when a line is queued for synthesis
 * to when its echo (the bot's own voice bleeding through the mic) comes back as
 * a transcript: synth (~1s) + playback (a few s) + endpoint silence (~0.9s) +
 * Whisper STT (~1–2s). The old 6s window expired right as that echo arrived, so
 * `isSelfEcho` missed it and the bot answered its own greeting — an island
 * self-talk loop. 15s comfortably covers the real latency. The only tradeoff is
 * that a user repeating the bot's exact recent line within 15s is ignored, which
 * is the correct half-duplex behaviour for a hands-free assistant.
 */
const ECHO_WINDOW_MS = 15_000

/** Normalize text for echo comparison (lowercase, de-punctuated, single-spaced). */
function normalizeForEcho(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9' ]/g, '').replace(/\s+/g, ' ').trim()
}

/** Fraction of the smaller token set shared by both strings (0–1). */
function tokenOverlap(a: string, b: string): number {
  const ta = new Set(a.split(' ').filter(Boolean))
  const tb = new Set(b.split(' ').filter(Boolean))
  if (ta.size === 0 || tb.size === 0) return 0
  let common = 0
  for (const t of ta) if (tb.has(t)) common++
  return common / Math.min(ta.size, tb.size)
}

export function shouldSpeakTrailingReply(input: { sayMode: boolean; sayToolUsed: boolean; hasTrailing: boolean }): boolean {
  if (!input.hasTrailing) return false
  if (!input.sayMode) return true
  return !input.sayToolUsed
}

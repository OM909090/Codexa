import type { IslandController } from '../island/IslandController'
import type { ChatService } from '../chat/ChatService'
import type { VoiceServerManager } from './VoiceServerManager'
import type { AgentEvent } from '@shared/types'
import {
  VOICE_PROMPT, WAKE_WORDS, VOICE_MODE_COMMANDS, TTS_HTTP_URL,
  VOICE_TURN_TAKE_DELAY_MS, VOICE_MAX_SPEAK_DURATION_MS,
  type VoiceModelState,
} from '@shared/voice'
import { createLogger } from '@shared/logger'

const log = createLogger('voice')

/**
 * Voice Engine — real-time conversational voice model coordinator.
 *
 * Architecture:
 *   • STT (audio capture → whisper) happens in the RENDERER via WebSocket to stt_server.py
 *   • TTS (text → Kokoro → PCM playback) happens in the RENDERER via WebSocket to tts_server.py
 *   • This class manages: fluid state transitions, barge-in, interruption, agent dispatch.
 *
 * State machine:
 *   idle → listening (start)
 *   listening → thinking (transcript received)
 *   thinking → acting (agent started)
 *   acting → speaking (text_delta received)
 *   speaking → interrupted (barge-in detected) → listening
 *   speaking → listening (TTS done)
 *   speaking → cancelling (cancel requested) → listening
 *   any → idle (stop/destroy)
 *
 * Barge-in flow:
 *   1. User starts speaking while TTS is playing
 *   2. STT server detects energy above threshold → sends barge_in event
 *   3. Renderer stops TTS playback, cancels generation, sends barge_in IPC
 *   4. VoiceEngine transitions to 'interrupted' → stops agent if running → 'listening'
 *   5. STT continues capturing the user's speech → final transcript → new task
 */
export class VoiceEngine {
  private state: VoiceModelState = 'idle'
  private destroyed = false
  private lastSpeakEnd = 0
  private lastTtsFailure = 0
  private currentTaskId: string | null = null

  /** Per-session transcript rate limiting — prevents Whisper hallucination floods. */
  private lastTranscriptTime = 0
  private static readonly TRANSCRIPT_RATE_LIMIT_MS = 2000

  /** Safety timeout for state transitions. */
  private transitionTimer: ReturnType<typeof setTimeout> | null = null

  /** Max speak duration timer — prevents monologuing. */
  private maxSpeakTimer: ReturnType<typeof setTimeout> | null = null

  /** Callback to notify renderer of state changes. */
  private onStateChange: ((state: VoiceModelState, caption: string) => void) | null = null

  constructor(
    private readonly island: IslandController,
    private readonly chat: ChatService,
    private readonly serverManager: VoiceServerManager,
  ) {}

  // ── Public API ────────────────────────────────────────────────────────────

  /** Set callback for state changes (used by IPC to push to renderer). */
  setStateChangeCallback(cb: (state: VoiceModelState, caption: string) => void): void {
    this.onStateChange = cb
  }

  async start(): Promise<void> {
    if (this.destroyed) return
    log.info('[voice] Starting — ensuring servers are running...')
    await this.serverManager.ensureRunning()
    this.transitionTo('listening', 'Listening…')
  }

  stop(): void {
    this.cancelCurrentTask()
    this.clearTimers()
    this.clearFirstTextTimer()
    this.pendingFirstText = null
    this.transitionTo('idle', 'Ready')
  }

  destroy(): void {
    this.destroyed = true
    this.cancelCurrentTask()
    this.clearTimers()
    this.clearFirstTextTimer()
    this.pendingFirstText = null
    this.transitionTo('idle', 'Ready')
  }

  getState(): VoiceModelState { return this.state }
  isListening(): boolean { return this.state === 'listening' }
  isSpeaking(): boolean { return this.state === 'speaking' }
  isAvailable(): boolean { return this.serverManager.isTtsReady() }

  canListen(): boolean {
    if (Date.now() - this.lastSpeakEnd < VOICE_TURN_TAKE_DELAY_MS) return false
    return true
  }

  // ── TTS server queries (for IPC voice:status / voice:profiles) ────────────

  async checkTts(): Promise<boolean> {
    try {
      const res = await fetch(`${TTS_HTTP_URL}/v1/models`, { signal: AbortSignal.timeout(2000) })
      return res.ok
    } catch {
      return false
    }
  }

  async listProfiles(): Promise<Array<{ name: string; engine?: string; language?: string }>> {
    try {
      const res = await fetch(`${TTS_HTTP_URL}/v1/voices`, { signal: AbortSignal.timeout(3000) })
      const data = await res.json() as { voices?: string[] }
      return (data.voices ?? []).map((name) => ({ name }))
    } catch {
      return []
    }
  }

  // ── Speech input ─────────────────────────────────────────────────────────

  /**
   * Process a transcript from STT. Can be called from any state.
   * If the engine is speaking, this acts as a barge-in — the current speech is
   * interrupted and the new transcript is processed.
   */
  processTranscript(text: string): string | null {
    if (!text.trim() || this.destroyed) return null

    let command = text.trim()

    // Filter short noise transcriptions (Whisper returns garbage from background noise)
    if (command.length < 3) return null

    // Per-session rate limit: reject if less than 2s since last processed transcript
    const now = Date.now()
    if (now - this.lastTranscriptTime < VoiceEngine.TRANSCRIPT_RATE_LIMIT_MS) {
      log.info('[voice] Ignoring transcript — rate limited')
      return null
    }
    this.lastTranscriptTime = now

    // Cooldown after TTS failure — ignore transcripts for 2s to break the
    // noise→barge-in→dispatch loop that occurs when TTS WebSocket fails
    if (this.lastTtsFailure > 0 && Date.now() - this.lastTtsFailure < 2000) {
      log.info('[voice] Ignoring transcript during TTS failure cooldown')
      return null
    }

    // Strip wake word
    // NOTE: Wake word bypass is inherent to voice assistants — any audio matching
    // the wake word triggers command processing. Consider adding PIN verification
    // for sensitive operations in a future iteration.
    for (const wake of WAKE_WORDS) {
      if (command.toLowerCase().startsWith(wake)) {
        command = command.slice(wake.length).trim()
        break
      }
    }

    // Empty after wake word — agent acknowledges
    if (!command) {
      this.transitionTo('speaking', 'Yes?')
      this.setTransitionTimer(1500)
      return null
    }

    // Mode-switch commands
    const mode = this.matchModeCommand(command)
    if (mode) {
      const applied = this.chat.setVoiceAgentMode(mode)
      const label = applied === 'auto'
        ? 'Auto mode — I\'ll run tasks hands-free'
        : 'Plan mode — I\'ll describe steps first'
      log.info(`[voice] Switched agent mode → ${applied}`)
      this.transitionTo('speaking', label)
      this.setTransitionTimer(2000)
      return null
    }

    // If we were speaking, thinking, acting, or interrupted, this is a barge-in — cancel current TTS
    if (this.state === 'speaking' || this.state === 'thinking' || this.state === 'acting' || this.state === 'interrupted') {
      log.info('[voice] Barge-in: interrupting current task')
      this.cancelCurrentTask()
    }

    // Dispatch to agent
    const sanitized = command.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').trim().slice(0, 4096)
    if (!sanitized) return null
    // Reject transcripts containing non-printable characters beyond basic control char strip
    if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(sanitized)) {
      log.info('[voice] Ignoring transcript — contains non-printable characters')
      return null
    }
    log.info(`[voice] Transcript received (chars=${sanitized.length})`)
    this.transitionTo('thinking', 'Thinking…')

    const taskId = this.chat.startVoiceTask(sanitized, (event: AgentEvent) => {
      this.handleAgentEvent(event)
    })
    this.currentTaskId = taskId

    this.transitionTo('acting', 'Working…')
    return taskId
  }

  // ── Barge-in handling (called by renderer via IPC) ───────────────────────

  /**
   * Called when the renderer detects user speech during TTS playback.
   * The STT server sends a barge_in event, the renderer forwards it here.
   * This immediately stops TTS and transitions to listening.
   */
  handleBargeIn(partialText?: string): void {
    // Cooldown after TTS failure — ignore barge-in to break noise→barge-in loop
    if (this.lastTtsFailure > 0 && Date.now() - this.lastTtsFailure < 2000) {
      log.info('[voice] Ignoring barge-in during TTS failure cooldown')
      return
    }

    if (this.state !== 'speaking' && this.state !== 'acting') {
      log.warn('[voice] Barge-in received but not in speaking/acting state')
      return
    }

    log.info(`[voice] Barge-in detected${partialText ? ` (partial chars=${partialText.length})` : ''}`)
    this.transitionTo('interrupted', 'Interrupted…')

    // Cancel the current agent task
    this.cancelCurrentTask()

    // Clear max speak timer
    this.clearMaxSpeakTimer()

    // Transition to listening after a brief pause
    this.setTransitionTimer(VOICE_TURN_TAKE_DELAY_MS)
  }

  /**
   * Called when TTS generation is cancelled (e.g., user barge-in caused
   * the renderer to send a cancel message to the TTS server).
   */
  handleTtsCancelled(): void {
    log.info('[voice] TTS cancelled')
    this.clearMaxSpeakTimer()
    this.lastSpeakEnd = Date.now()

    if (this.state === 'cancelling' || this.state === 'interrupted') {
      this.transitionTo('listening', 'Listening…')
    }
  }

  /**
   * Called by renderer when TTS audio finishes playing normally.
   */
  ttsDone(): void {
    this.lastSpeakEnd = Date.now()
    this.clearMaxSpeakTimer()
    this.clearTransitionTimer()

    if (this.state === 'speaking') {
      this.transitionTo('listening', 'Listening…')
    } else if (this.state === 'acting') {
      // Agent is still working — keep acting state
    } else {
      this.idleOrListen()
    }
  }

  /**
   * Called by renderer when TTS WebSocket fails (connection error, auth failure, etc.).
   * Sets a cooldown to prevent noise→barge-in→re-dispatch loop.
   */
  ttsFailed(): void {
    log.info('[voice] TTS failed — starting cooldown')
    this.lastTtsFailure = Date.now()
    this.clearMaxSpeakTimer()
    this.clearTransitionTimer()

    if (this.state === 'speaking') {
      this.transitionTo('listening', 'Listening…')
    } else {
      this.idleOrListen()
    }
  }

  // ── Match transcript against mode-switch phrases ─────────────────────────

  private matchModeCommand(command: string): 'auto' | 'plan' | null {
    const c = command.toLowerCase().replace(/[.!?,]/g, '').trim()
    for (const { mode, phrases } of VOICE_MODE_COMMANDS) {
      if (phrases.some((p) => c === p || c === `switch to ${p}` || c === `enable ${p}` || c === `go to ${p}`)) {
        return mode
      }
    }
    return null
  }

  // ── Agent event handling ─────────────────────────────────────────────────

  // M-9: buffer the first text_delta so TTS doesn't start mid-sentence.
  // The agent's first text is often a planning narration ("Let me look
  // at…") that the user shouldn't hear. We flush on the next text_delta
  // or on the `done` event.
  private pendingFirstText: string | null = null
  private firstTextTimer: ReturnType<typeof setTimeout> | null = null

  private flushPendingFirstText(): void {
    if (this.firstTextTimer) { clearTimeout(this.firstTextTimer); this.firstTextTimer = null }
    if (this.pendingFirstText) {
      this.island.setStatus('speaking', this.pendingFirstText.slice(0, 80))
      this.pendingFirstText = null
    }
  }

  private handleAgentEvent(event: AgentEvent): void {
    if (event.type === 'text_delta') {
      const text = (event as { text: string }).text
      if (this.state === 'thinking' || this.state === 'acting') {
        // M-9: buffer the first text; flush on the next delta or on done.
        this.pendingFirstText = text
        this.transitionTo('speaking', text.slice(0, 80))
        this.startMaxSpeakTimer()
        // If no follow-up delta arrives within 500ms, flush what we have.
        if (this.firstTextTimer) clearTimeout(this.firstTextTimer)
        this.firstTextTimer = setTimeout(() => this.flushPendingFirstText(), 500)
      } else if (this.state === 'speaking') {
        // M-9: subsequent deltas flush the pending buffer then update.
        this.flushPendingFirstText()
        this.island.setStatus('speaking', text.slice(0, 80))
      }
    }

    if (event.type === 'done') {
      this.clearMaxSpeakTimer()
      this.clearFirstTextTimer()
      this.flushPendingFirstText()
      // Agent finished — renderer will play TTS and notify when done.
      // Safety: force transition after 30s if renderer never sends tts-done.
      this.setTransitionTimer(VOICE_MAX_SPEAK_DURATION_MS)
    }

    if (event.type === 'error') {
      log.error('[voice] Agent error:', event.message)
      this.clearMaxSpeakTimer()
      this.clearFirstTextTimer()
      this.flushPendingFirstText()
      this.transitionTo('speaking', event.message.slice(0, 60))
      this.setTransitionTimer(3000)
    }
  }

  private clearFirstTextTimer(): void {
    if (this.firstTextTimer) { clearTimeout(this.firstTextTimer); this.firstTextTimer = null }
    this.pendingFirstText = null
  }

  // ── Task management ──────────────────────────────────────────────────────

  private cancelCurrentTask(): void {
    if (this.currentTaskId) {
      this.chat.cancel(this.currentTaskId)
      this.currentTaskId = null
    }
  }

  // ── State transitions ────────────────────────────────────────────────────

  private transitionTo(state: VoiceModelState, caption: string): void {
    const prev = this.state
    this.state = state
    // Map voice model states to island UI states
    const islandStatus = state === 'interrupted' ? 'thinking' as const
      : state === 'cancelling' ? 'thinking' as const
      : state
    this.island.setStatus(islandStatus, caption)

    if (prev !== state) log.info(`[voice] ${prev} → ${state}`)
    this.onStateChange?.(state, caption)
  }

  private idleOrListen(): void {
    this.clearTransitionTimer()
    if (this.listening) {
      this.transitionTo('listening', 'Listening…')
    } else {
      this.transitionTo('idle', 'Ready')
    }
  }

  private get listening(): boolean {
    return this.state === 'listening' || this.state === 'thinking' || this.state === 'acting' || this.state === 'speaking'
  }

  // ── Timers ───────────────────────────────────────────────────────────────

  private setTransitionTimer(delay: number): void {
    this.clearTransitionTimer()
    this.transitionTimer = setTimeout(() => this.idleOrListen(), delay)
  }

  private clearTransitionTimer(): void {
    if (this.transitionTimer) {
      clearTimeout(this.transitionTimer)
      this.transitionTimer = null
    }
  }

  /** Start a timer that stops the agent from speaking for too long. */
  private startMaxSpeakTimer(): void {
    this.clearMaxSpeakTimer()
    this.maxSpeakTimer = setTimeout(() => {
      log.info('[voice] Max speak duration reached — yielding')
      this.cancelCurrentTask()
      this.transitionTo('listening', 'Listening…')
    }, VOICE_MAX_SPEAK_DURATION_MS)
  }

  private clearMaxSpeakTimer(): void {
    if (this.maxSpeakTimer) {
      clearTimeout(this.maxSpeakTimer)
      this.maxSpeakTimer = null
    }
  }

  private clearTimers(): void {
    this.clearTransitionTimer()
    this.clearMaxSpeakTimer()
  }
}

export { VOICE_PROMPT }

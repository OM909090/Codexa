import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { MIC_FRAME_BYTES, MIC_SAMPLE_RATE, PLAY_SAMPLE_RATE, type CallAudioBridge } from './CallAudioBridge'

const log = createLogger('calls:voice')

/**
 * ONE CALL'S CONVERSATION — mic audio in, agent audio out.
 *
 * This is the seam the spec calls for: a backend voice-session interface that
 * can sit behind Codexa's existing STT/TTS today and a realtime model tomorrow,
 * without the Android UI ever knowing which it is. That is why STT and TTS are
 * injected ports rather than direct imports of the Python workers.
 *
 * ── Turn-taking is a state machine, because that is where voice systems break ──
 * The failure nobody notices until it happens in front of a user: the agent is
 * still speaking, the phone keeps the mic open, its own audio comes back through
 * the speaker, and the conversation talks to itself. So capture is gated on
 * [speaking] and a barge-in has to be a DELIBERATE, bounded action.
 */

/** Where one call is in its turn cycle. */
export type TurnPhase =
  /** Mic frames are being accepted and buffered. */
  | 'listening'
  /** Enough speech arrived; the transcript is being produced. */
  | 'transcribing'
  /** The agent is producing a reply. */
  | 'agent_thinking'
  /** Agent audio is queued for the phone. */
  | 'speaking'
  /** The call ended, or something failed unrecoverably. */
  | 'closed'

/** Produces a transcript from buffered microphone audio. */
export interface SttPort {
  /** 16 kHz mono PCM → text. Returns '' when nothing intelligible was said. */
  transcribe(pcm: Buffer): Promise<string>
}

/** Turns text into playable audio. */
export interface TtsPort {
  /** Returns WAV bytes at PLAY_SAMPLE_RATE, or null when it cannot speak. */
  synthesize(text: string): Promise<Buffer | null>
}

/** Gives the agent a turn and returns what it says. */
export interface AgentPort {
  /**
   * One conversational turn.
   *
   * `signal` is aborted when the owner BARGE-INS, so a slow generation stops
   * rather than talking over someone who has already started speaking.
   */
  respond(transcript: string, signal: AbortSignal): Promise<string>
}

/** How long a turn may take before it is abandoned. */
const AGENT_TIMEOUT_MS = 60_000
const STT_TIMEOUT_MS = 30_000

/** Silence that ends an utterance, and the length of the speech that precedes it. */
const SILENCE_FRAMES_TO_SPEAK = 12 // ~240 ms at 20 ms/frame
const MAX_UTTERANCE_FRAMES = 150 // ~3 s — a "turn", not a monologue
/** Barge-in: how many frames of speech before we cut the agent off. */
const BARGE_IN_FRAMES = 6 // ~120 ms

export interface VoiceSessionOptions {
  callId: string
  bridge: CallAudioBridge
  stt: SttPort
  tts: TtsPort
  agent: AgentPort
  /** Called whenever the phase changes, so the phone can show who has the floor. */
  onPhase?: (phase: TurnPhase) => void
  /** Called with each transcript, for the transcript store. */
  onTranscript?: (text: string, speaker: 'user' | 'agent') => void
  /** Called when the conversation cannot continue. */
  onFailure?: (reason: string) => void
  now?: () => number
}

/**
 * Speaks and listens for exactly one call.
 *
 * One instance per call, owned by the gateway, and disposed on hangup. Nothing
 * here is shared between calls — two conversations interleaving in one buffer is
 * how a transcript ends up attributing one person's words to another.
 */
export class CallVoiceSession {
  private phase: TurnPhase = 'listening'
  private buffer: Buffer[] = []
  private bufferedFrames = 0
  private silentFrames = 0
  private ac = new AbortController()
  private disposed = false

  constructor(private readonly opts: VoiceSessionOptions) {}

  currentPhase(): TurnPhase {
    return this.phase
  }

  private setPhase(p: TurnPhase): void {
    if (this.phase === p) return
    this.phase = p
    try {
      this.opts.onPhase?.(p)
    } catch (err) {
      swallow(err, 'calls.voice_phase_listener_failed', {})
    }
  }

  /**
   * One microphone frame arrived.
   *
   * While the AGENT is speaking this is a potential barge-in rather than an
   * utterance, and it is bounded: without the minimum, a single noisy frame would
   * cut the agent off mid-sentence; without a maximum, a stuck phone would keep
   * him silent indefinitely.
   */
  async onMicFrame(pcm: Buffer): Promise<void> {
    if (this.disposed || this.phase === 'closed') return
    if (pcm.length !== MIC_FRAME_BYTES) return // a partial frame is not speech

    if (this.phase === 'speaking') {
      this.silentFrames = 0
      this.buffer.push(pcm)
      this.bufferedFrames++
      if (this.bufferedFrames >= BARGE_IN_FRAMES) {
        log.info(`barge-in on ${this.opts.callId} — cancelling the agent's turn`)
        logEvent('calls', 'barge_in', { callId: this.opts.callId })
        this.abortTurn('owner_interrupted')
      }
      return
    }

    if (this.phase !== 'listening') return

    // Silence is measured in ZEROES rather than amplitude: cheap, and it cannot
    // be fooled by a constant hiss that a VAD would read as continuous speech.
    const loud = pcm.some((b) => b !== 0)
    this.silentFrames = loud ? 0 : this.silentFrames + 1
    this.buffer.push(pcm)
    this.bufferedFrames++

    if (this.silentFrames >= SILENCE_FRAMES_TO_SPEAK || this.bufferedFrames >= MAX_UTTERANCE_FRAMES) {
      await this.takeTurn()
    }
  }

  /** Consume the buffered utterance: transcribe → agent → speak. */
  private async takeTurn(): Promise<void> {
    const pcm = Buffer.concat(this.buffer)
    this.buffer = []
    this.bufferedFrames = 0
    this.silentFrames = 0
    // Barge-in audio lives in the same buffer; drop it so the owner's words are
    // not transcribed twice (once here, once when the agent stops).
    if (this.phase === 'speaking') return

    this.setPhase('transcribing')
    let heard: string
    try {
      heard = await withTimeout(this.opts.stt.transcribe(pcm), STT_TIMEOUT_MS, 'stt_timeout')
    } catch (err) {
      log.warn(`transcription failed on ${this.opts.callId}:`, (err as Error).message)
      this.setPhase('listening')
      return
    }
    if (this.disposed) return

    // An empty transcript is NORMAL (a cough, a door) and must not become a turn
    // — otherwise the agent talks to itself every time someone walks past.
    if (!heard || !heard.trim()) {
      this.setPhase('listening')
      return
    }
    this.opts.onTranscript?.(heard, 'user')

    this.setPhase('agent_thinking')
    let reply: string
    try {
      reply = await withTimeout(
        this.opts.agent.respond(heard, this.ac.signal),
        AGENT_TIMEOUT_MS,
        'agent_timeout'
      )
    } catch (err) {
      log.warn(`agent turn failed on ${this.opts.callId}:`, (err as Error).message)
      this.opts.onFailure?.('agent_failed')
      this.setPhase('closed')
      return
    }
    if (this.disposed || !reply || !reply.trim()) {
      this.setPhase('listening')
      return
    }

    this.setPhase('speaking')
    let wav: Buffer | null = null
    try {
      wav = await this.opts.tts.synthesize(reply)
    } catch (err) {
      log.warn(`synthesis failed on ${this.opts.callId}:`, (err as Error).message)
    }
    if (!wav || !wav.length) {
      // Nothing to play: return the floor rather than leaving the phone in a
      // permanent "speaking" state with silence behind it.
      this.setPhase('listening')
      return
    }
    this.opts.onTranscript?.(reply, 'agent')
    const ok = this.opts.bridge.enqueueSpeech(this.opts.callId, wav)
    if (!ok) {
      this.opts.onFailure?.('audio_backpressure')
      this.setPhase('closed')
      return
    }
    logEvent('calls', 'agent_spoke', { callId: this.opts.callId, bytes: wav.length })
    // Playback completion is signalled by the transport; until then the floor is
    // held so a second turn cannot start over the agent's own voice.
  }

  /** Called by the transport once queued speech has actually played out. */
  onPlaybackComplete(): void {
    if (this.disposed) return
    if (this.phase === 'speaking') this.setPhase('listening')
  }

  /** Cancel any in-flight turn — barge-in, hangup, or a media failure. */
  abortTurn(reason: string): void {
    try {
      this.ac.abort()
    } catch {
      /* already aborted */
    }
    // A fresh controller so the NEXT turn can still be interrupted. `private` is
    // only for the class's own encapsulation, and this is the class's own method.
    this.ac = new AbortController()
    this.buffer = []
    this.bufferedFrames = 0
    this.silentFrames = 0
    // DISCARD QUEUED SPEECH. Without this the phone keeps playing the rest of the
    // agent's answer after the owner has already talked over it — the barge-in
    // would appear to do nothing for as long as the reply ran, which is long
    // enough to be the whole point of interrupting.
    try {
      this.opts.bridge.drain(this.opts.callId)
    } catch (err) {
      swallow(err, 'calls.voice_drain_failed', {})
    }
    log.info(`turn aborted on ${this.opts.callId}: ${reason}`)
    // The floor goes back to the OWNER after an interrupt, not to the agent: they
    // talked over it precisely because they have something to say.
    if (!this.disposed && this.phase !== 'closed') this.setPhase('listening')
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.abortTurn('call_ended')
    this.setPhase('closed')
  }

  /** Rates in force for this call — surfaced for diagnostics. */
  static rates(): { mic: number; play: number } {
    return { mic: MIC_SAMPLE_RATE, play: PLAY_SAMPLE_RATE }
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      p,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
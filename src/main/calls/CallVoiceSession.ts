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
/**
 * Speech energy floor, in RMS over the frame's 16-bit samples (~-40 dBFS).
 *
 * The old test was "is any byte non-zero", which a single LSB of thermal
 * noise satisfies. A silent phone line therefore read as continuous speech,
 * which is what made the agent transcribe silence four times a second and cut
 * off its own replies 120 ms after they started.
 */
const SPEECH_RMS_THRESHOLD = 300

/**
 * Does this frame carry SPEECH, or is it line noise?
 *
 * RMS over the samples is what the ear uses; the threshold keeps the phone's
 * own hiss out of the transcript and out of the barge-in counter.
 */
function hasSpeechEnergy(pcm: Buffer): boolean {
  if (pcm.length < 2) return false
  let sumSq = 0
  const samples = pcm.length >> 1
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const s = pcm.readInt16LE(i)
    sumSq += s * s
  }
  const rms = Math.sqrt(sumSq / samples)
  return rms >= SPEECH_RMS_THRESHOLD
}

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
  /**
   * Increments for every turn that starts, and again on every abort.
   *
   * A turn that has been superseded compares its captured token against this
   * and steps aside. Without it, the abort during synthesis left the old turn
   * alive: it finished synthesizing and queued its audio on top of the NEW
   * turn's, so the owner heard two answers at once and the newer one was
   * talked over by the older.
   */
  private turnToken = 0
  /** Whether the currently buffered utterance has contained any speech at all. */
  private speechInBuffer = false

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

    // SPEECH ENERGY, NOT "ANY NON-ZERO BYTE" — see `hasSpeechEnergy`.
    const loud = hasSpeechEnergy(pcm)

    if (this.phase === 'speaking') {
      // BARGE-IN REQUIRES SPEECH.
      //
      // The counter used to advance on EVERY frame the phone sent, silence
      // included, so the line's own noise reached BARGE_IN_FRAMES six frames
      // (120 ms) into every single reply: the agent was cut off almost
      // immediately, every time, and the owner heard a truncated first word.
      // A barge-in now costs the owner something they actually said.
      if (!loud) {
        // A silent frame RESETS the barge-in counter: the owner has to speak
        // SUSTAINEDLY to interrupt, so a burst of line noise can never reach
        // the threshold. The buffer is deliberately KEPT — it holds the
        // owner's actual words, which are transcribed as their next utterance
        // if they stop short of interrupting.
        this.silentFrames = 0
        this.bufferedFrames = 0
        return
      }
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

    // Silence is measured against SPEECH ENERGY rather than "any non-zero byte":
    // cheap, and it cannot be fooled by a constant hiss that a VAD would read as
    // continuous speech.
    this.silentFrames = loud ? 0 : this.silentFrames + 1
    if (loud) this.speechInBuffer = true
    this.buffer.push(pcm)
    this.bufferedFrames++

    // SILENCE ALONE NEVER STARTS A TURN.
    //
    // A run of silent frames used to reach SILENCE_FRAMES_TO_SPEAK and call
    // Whisper anyway — four STT calls a second on a silent line, each one
    // burning the speech model's time and the owner's battery, and each one
    // racing to answer nobody. A turn needs something to transcribe: at least
    // one frame of actual speech.
    if (this.speechInBuffer && this.silentFrames >= SILENCE_FRAMES_TO_SPEAK) {
      await this.takeTurn()
      return
    }
    // A run of speech with no trailing silence is still an utterance — it is
    // just not finished yet. The maximum bounds it.
    if (this.speechInBuffer && this.bufferedFrames >= MAX_UTTERANCE_FRAMES) {
      await this.takeTurn()
    }
  }

  /** Consume the buffered utterance: transcribe → agent → speak. */
  private async takeTurn(): Promise<void> {
    const pcm = Buffer.concat(this.buffer)
    this.buffer = []
    this.bufferedFrames = 0
    this.silentFrames = 0
    this.speechInBuffer = false
    // Barge-in audio lives in the same buffer; drop it so the owner's words are
    // not transcribed twice (once here, once when the agent stops).
    if (this.phase === 'speaking') return

    // THIS TURN'S IDENTITY. Every await below re-checks it, so a turn that was
    // aborted (barge-in, hangup, media failure) while it was transcribing,
    // thinking or synthesizing stops dead instead of carrying on and talking
    // over whatever came next.
    const token = ++this.turnToken
    const superseded = (): boolean => this.turnToken !== token || this.disposed

    this.setPhase('transcribing')
    let heard: string
    try {
      heard = await withTimeout(this.opts.stt.transcribe(pcm), STT_TIMEOUT_MS, 'stt_timeout')
    } catch (err) {
      log.warn(`transcription failed on ${this.opts.callId}:`, (err as Error).message)
      if (!superseded()) this.setPhase('listening')
      return
    }
    if (superseded()) return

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
      // ABORT THE AGENT'S WORK ON TIMEOUT. The timeout abandoned the AWAIT but
      // left the generation running, so a turn that timed out kept burning
      // tokens and could still deliver a late reply nobody was waiting for.
      try {
        this.ac.abort()
      } catch (abortErr) {
        void abortErr /* already aborted */
      }
      if (!superseded()) {
        this.opts.onFailure?.('agent_failed')
        this.setPhase('closed')
      }
      return
    }
    if (superseded()) return
    if (!reply || !reply.trim()) {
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
    // THE TURN MAY HAVE BEEN ABORTED WHILE THE AUDIO WAS BEING BUILT.
    //
    // `abortTurn` puts the floor back with the owner, which lets a NEW turn
    // start. When this synthesis then finished, it queued its audio on top of
    // that newer turn — the owner heard two answers at once, and the newer one
    // was talked over by the older. A superseded turn says nothing and plays
    // nothing.
    if (superseded()) return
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
    // INVALIDATE THE IN-FLIGHT TURN FIRST.
    //
    // A turn that is mid-transcription, mid-thought or mid-synthesis keeps
    // running until its next await resolves. Bumping the token tells it that
    // it has been superseded, so it steps aside instead of queueing its
    // answer over the turn that replaced it.
    this.turnToken++
    try {
      this.ac.abort()
    } catch (abortErr) {
      void abortErr /* already aborted */
    }
    // A fresh controller so the NEXT turn can still be interrupted. `private` is
    // only for the class's own encapsulation, and this is the class's own method.
    this.ac = new AbortController()
    this.buffer = []
    this.bufferedFrames = 0
    this.silentFrames = 0
    this.speechInBuffer = false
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
import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'

const log = createLogger('calls:audio')

/**
 * AUDIO TRANSPORT — bounded PCM frames over the gateway's existing WebSocket.
 *
 * ── Why frames and not one blob ─────────────────────────────────────────────
 * A call is a stream, not a file. The phone sends fixed-duration microphone
 * frames while it talks and plays frames back while the agent speaks, so a slow
 * or stalled peer is the normal case rather than the exception. One blob per turn
 * would mean no barge-in (the whole utterance must arrive before anything can be
 * transcribed) and no way to tell a silent frame from a stalled one.
 *
 * ── Why the bounds are the whole design ─────────────────────────────────────
 * An unbounded relay is a denial-of-service surface: a phone on a bad connection
 * can send faster than the agent can transcribe, and every queued frame is heap
 * the gateway cannot reclaim. So the queues are CAPPED, overflow CLOSES the
 * connection with a reason the phone can report honestly, and nothing is silently
 * dropped. A dropped frame would surface to the user as the agent "skipping" a
 * word, which is worse than an explicit failure.
 */

/** A mic frame: 20 ms of 16 kHz mono 16-bit = 640 bytes. */
export const MIC_SAMPLE_RATE = 16_000
export const MIC_FRAME_MS = 20
export const MIC_FRAME_BYTES = (MIC_SAMPLE_RATE * MIC_FRAME_MS) / 1000 * 2 // 640

/** Playback: 24 kHz mono 16-bit, matching kokoro's output rate. */
export const PLAY_SAMPLE_RATE = 24_000

/** One frame of AGENT audio, at the same 20 ms cadence the phone sends. */
export const PLAY_FRAME_MS = 20
export const PLAY_FRAME_BYTES = (PLAY_SAMPLE_RATE * PLAY_FRAME_MS) / 1000 * 2 // 960

/** A single frame may not exceed this. 20x the nominal mic frame absorbs jitter
 *  without letting a peer push an arbitrary payload through the socket. */
export const MAX_FRAME_BYTES = 64 * 1024

/** Outbound queue depth per call. ~12 s of audio at 20 ms frames: enough to ride
 *  out a burst, small enough that a stalled consumer cannot exhaust memory. */
const MAX_QUEUED_FRAMES = 600

/** Binary frame opcodes, chosen as the FIRST BYTE of each binary frame so the
 *  two directions never need a JSON wrapper (JSON + base64 would inflate 24 kHz
 *  audio by ~33% before it even leaves the phone). */
export const FrameOp = {
  /** phone → gateway: microphone PCM */
  Mic: 0x01,
  /** gateway → phone: agent TTS PCM */
  Speak: 0x02
} as const

/** One queued outbound frame. */
interface QueuedFrame {
  op: number
  payload: Buffer
}

/**
 * Per-call audio plumbing: accepts mic frames from exactly one phone, hands them
 * to a consumer (the STT/agent pipeline), and queues the agent's speech back.
 */
export class CallAudioBridge {
  private readonly queues = new Map<string, QueuedFrame[]>()
  private readonly owners = new Map<string, string>() // callId -> deviceId
  private static readonly MAX_DROPPED_ENTRIES = 256
  /** Frames refused or discarded for a call, so a transport can report honestly. */
  private readonly dropped = new Map<string, string>()

  private recordDropped(callId: string, reason: string): void {
    this.dropped.delete(callId)
    this.dropped.set(callId, reason)
    while (this.dropped.size > CallAudioBridge.MAX_DROPPED_ENTRIES) {
      const oldest = this.dropped.keys().next().value
      if (oldest === undefined) break
      this.dropped.delete(oldest)
    }
  }

  constructor(
    private readonly onMicFrame: (callId: string, pcm: Buffer) => void | Promise<void>,
    /** Called when the peer must be told the transport failed. */
    private readonly onFailure: (callId: string, reason: string) => void
  ) {}

  /** Bind a call to the device allowed to send audio for it. */
  claim(callId: string, deviceId: string): void {
    const previous = this.owners.get(callId)
    if (previous && previous !== deviceId) {
      // Two devices answering one call: the FIRST answer wins. Silently letting
      // both transmit would put two people's voices in one transcript.
      log.warn(`call ${callId} is already claimed by ${previous}; refusing ${deviceId}`)
      return
    }
    if (previous === deviceId) return // a re-claim must NOT wipe undrained speech
    this.owners.set(callId, deviceId)
    this.queues.set(callId, [])
  }

  isOwner(callId: string, deviceId: string): boolean {
    return this.owners.get(callId) === deviceId
  }

  /** Phone → gateway microphone audio. Returns false when refused. */
  acceptMic(callId: string, deviceId: string, frame: Buffer): boolean {
    if (!this.isOwner(callId, deviceId)) {
      log.warn(`mic audio from a non-owner for ${callId}`)
      return false
    }
    if (frame.length === 0 || frame.length > MAX_FRAME_BYTES) {
      log.warn(`refusing a ${frame.length}-byte mic frame on ${callId} (limit ${MAX_FRAME_BYTES})`)
      return false
    }
    try {
      Promise.resolve(this.onMicFrame(callId, frame)).catch((err) => {
        log.warn('mic consumer rejected:', (err as Error).message)
      })
    } catch (err) {
      // A failing consumer must not take the socket down; the call reports its
      // own failure with a reason.
      log.warn('mic consumer threw:', (err as Error).message)
    }
    return true
  }

  /**
   * Gateway → phone agent audio.
   *
   * The TTS engine hands back a whole utterance as ONE buffer (a WAV container,
   * tens or hundreds of KB). Shipping that verbatim is what made every real
   * reply fail: {@link MAX_FRAME_BYTES} refused it, the bridge reported
   * `audio_backpressure`, and the call died the first time the agent spoke for
   * more than about two seconds. So the payload is REFRAMED here into
   * {@link PLAY_FRAME_MS} play frames — and a WAV header, if present, is
   * stripped, because the wire format is raw PCM (see {@link PLAY_SAMPLE_RATE}).
   *
   * Returns false when the queue is full, and that is a FAILURE, not a drop: the
   * caller closes the call rather than continuing with a hole in the audio the
   * user is listening to.
   */
  enqueueSpeech(callId: string, pcm: Buffer): boolean {
    const q = this.queues.get(callId)
    if (!q) return false
    if (pcm.length === 0) return false
    const pcmBytes = stripWav(pcm)
    if (pcmBytes.length === 0) return false
    // A frame larger than one play frame is split; a frame that is still too big
    // for the wire is refused outright rather than truncated.
    const frames = splitInto(pcmBytes, PLAY_FRAME_BYTES)
    if (frames.some((f) => f.length > MAX_FRAME_BYTES)) {
      log.warn(`refusing to send ${pcm.length} bytes of speech on ${callId}`)
      return false
    }
    if (q.length + frames.length > MAX_QUEUED_FRAMES) {
      log.warn(
        `speech queue for ${callId} overflowed (${q.length + frames.length} frames) — failing the call`
      )
      this.recordDropped(callId, 'audio_backpressure')
      this.onFailure(callId, 'audio_backpressure')
      return false
    }
    for (const f of frames) q.push({ op: FrameOp.Speak, payload: f })
    return true
  }

  /** Drain everything queued for a call, in order. */
  drain(callId: string): QueuedFrame[] {
    const q = this.queues.get(callId) ?? []
    this.queues.set(callId, [])
    return q
  }

  /**
   * Take at most `max` frames, leaving the rest QUEUED.
   *
   * The transport needs this to pace playback: a sender that drained the whole
   * queue in one tick would hold every remaining frame of the agent's reply in a
   * local variable, and a barge-in could no longer discard them — which is the
   * entire mechanism by which interrupting the agent stops his audio.
   */
  take(callId: string, max: number): QueuedFrame[] {
    if (max <= 0) return []
    const q = this.queues.get(callId)
    if (!q || q.length === 0) return []
    return q.splice(0, Math.min(max, q.length))
  }

  pending(callId: string): number {
    return this.queues.get(callId)?.length ?? 0
  }

  /** Milliseconds of audio still queued for a call. */
  pendingMs(callId: string): number {
    return this.pending(callId) * PLAY_FRAME_MS
  }

  /** A binary frame as it goes on the wire. */
  static encode(op: number, payload: Buffer): Buffer {
    return Buffer.concat([Buffer.from([op]), payload])
  }

  static decode(frame: Buffer): { op: number; payload: Buffer } | null {
    const op = frame[0]
    if (op === undefined) return null
    return { op, payload: frame.subarray(1) }
  }

  /** Release everything for a call — called on hangup and on revoke. */
  close(callId: string): void {
    this.queues.delete(callId)
    this.owners.delete(callId)
    this.dropped.delete(callId)
  }

  /** True once anything was refused or discarded for this call. */
  hasBeenDropped(callId: string): boolean {
    return this.dropped.has(callId)
  }

  /** The reason the last thing was dropped for this call, if anything was. */
  dropReason(callId: string): string | null {
    return this.dropped.get(callId) ?? null
  }
}

/**
 * Strip a WAV container, returning raw PCM.
 *
 * The TTS engines write a file, so what reaches the bridge is a WAV; the wire
 * format is raw PCM. Non-WAV input is returned untouched, so a caller that
 * already has PCM (or a test double) is not corrupted by the check.
 */
export function stripWav(buf: Buffer): Buffer {
  if (buf.length < 44) return buf
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return buf
  // Walk the chunk list rather than assuming a 44-byte header: engines that add a
  // LIST/fact chunk would otherwise have its samples sliced off at the wrong
  // offset, and the phone would play noise.
  let offset = 12
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'data') return buf.subarray(body, Math.min(body + size, buf.length))
    offset = body + size + (size % 2) // chunks are word-aligned
  }
  return buf
}

/** Split a buffer into fixed-size frames; the last one may be short. */
export function splitInto(buf: Buffer, size: number): Buffer[] {
  if (size <= 0 || buf.length === 0) return []
  const out: Buffer[] = []
  for (let i = 0; i < buf.length; i += size) out.push(buf.subarray(i, Math.min(i + size, buf.length)))
  return out
}

/**
 * Small helper the gateway uses to write a binary frame without letting a dead
 * socket throw into the caller.
 */
export function safeSend<T = Buffer>(send: (data: T) => void, frame: T): boolean {
  try {
    send(frame)
    return true
  } catch (err) {
    swallow(err, 'calls.audio_send_failed', {})
    return false
  }
}

/** Log a media transition for the observability trail (§24). */
export function logMedia(callId: string, event: 'audio_started' | 'audio_ended' | 'audio_failed', detail?: string): void {
  logEvent('calls', event, { callId, ...(detail ? { detail } : {}) }, event === 'audio_failed' ? 'warn' : 'info')
}
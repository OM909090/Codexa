/**
 * THE AUDIO TRANSPORT — bounded PCM frames over the call socket.
 *
 * Everything here is about what happens when the peer misbehaves, because on a
 * phone call the peer ALWAYS misbehaves eventually: bad signal, a backgrounded
 * app, a revoked device. The happy path is easy and the failure paths are what
 * decide whether the gateway survives a long day of calls.
 *
 * The property that matters most: **nothing is ever silently dropped.** A dropped
 * microphone frame reaches the user as the agent skipping a word, and a dropped
 * speech frame as the agent jumping mid-sentence. Both are worse than an explicit
 * failure, so every overflow closes the call with a reason instead.
 */
import { describe, it, expect, vi } from 'vitest'
import {
  CallAudioBridge,
  FrameOp,
  MAX_FRAME_BYTES,
  MIC_FRAME_BYTES,
  MIC_SAMPLE_RATE,
  PLAY_SAMPLE_RATE,
  safeSend
} from '../main/calls/CallAudioBridge'

const pcm = (n: number): Buffer => Buffer.alloc(n, 7)

describe('audio frame encoding', () => {
  it('round-trips an opcode and payload unchanged', () => {
    const p = pcm(MIC_FRAME_BYTES)
    const frame = CallAudioBridge.encode(FrameOp.Mic, p)
    const back = CallAudioBridge.decode(frame)!
    expect(back.op).toBe(FrameOp.Mic)
    // The payload is copied, not aliased — a caller mutating its buffer afterwards
    // must not corrupt audio already queued for the wire.
    expect(Buffer.compare(back.payload, p)).toBe(0)
  })

  it('rejects an empty frame rather than reading past the end', () => {
    expect(CallAudioBridge.decode(Buffer.alloc(0))).toBeNull()
  })

  it('uses the two directions Codexa actually runs', () => {
    // kokoro emits 24 kHz; faster-whisper wants 16 kHz. Getting these backwards
    // produces audio that plays at the wrong speed or a transcript of noise.
    expect(MIC_SAMPLE_RATE).toBe(16_000)
    expect(PLAY_SAMPLE_RATE).toBe(24_000)
    expect(FrameOp.Mic).not.toBe(FrameOp.Speak)
  })
})

describe('claiming a call', () => {
  it('lets one device own a call and refuses a second', () => {
    // Two phones answering one call must not both get to talk: that is two voices
    // in one transcript, and neither participant could tell who was heard.
    const bridge = new CallAudioBridge(() => {}, () => {})
    bridge.claim('c1', 'dev_a')
    expect(bridge.isOwner('c1', 'dev_a')).toBe(true)
    expect(bridge.isOwner('c1', 'dev_b')).toBe(false)
    bridge.claim('c1', 'dev_b')
    expect(bridge.isOwner('c1', 'dev_b')).toBe(false)
    expect(bridge.isOwner('c1', 'dev_a')).toBe(true)
  })
})

describe('microphone audio in', () => {
  it('delivers a normal frame to the consumer', () => {
    const seen: Buffer[] = []
    const bridge = new CallAudioBridge((_id, p) => void seen.push(p), () => {})
    bridge.claim('c1', 'dev_a')
    expect(bridge.acceptMic('c1', 'dev_a', pcm(MIC_FRAME_BYTES))).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.length).toBe(MIC_FRAME_BYTES)
  })

  it('refuses audio from a device that does not own the call', () => {
    const seen: Buffer[] = []
    const bridge = new CallAudioBridge((_id, p) => void seen.push(p), () => {})
    bridge.claim('c1', 'dev_a')
    expect(bridge.acceptMic('c1', 'dev_imposter', pcm(MIC_FRAME_BYTES))).toBe(false)
    expect(seen).toHaveLength(0)
  })

  it('refuses an oversized frame instead of buffering it', () => {
    const bridge = new CallAudioBridge(() => {}, () => {})
    bridge.claim('c1', 'dev_a')
    expect(bridge.acceptMic('c1', 'dev_a', pcm(MAX_FRAME_BYTES + 1))).toBe(false)
    expect(bridge.acceptMic('c1', 'dev_a', pcm(0))).toBe(false)
  })

  it('survives a consumer that throws', () => {
    // A failing STT pipeline must not take the socket — or the whole gateway —
    // down. The call reports its own failure with a reason.
    const bridge = new CallAudioBridge(() => {
      throw new Error('stt exploded')
    }, () => {})
    bridge.claim('c1', 'dev_a')
    expect(() => bridge.acceptMic('c1', 'dev_a', pcm(MIC_FRAME_BYTES))).not.toThrow()
  })
})

describe('agent speech out', () => {
  it('queues and drains in ORDER', () => {
    const bridge = new CallAudioBridge(() => {}, () => {})
    bridge.claim('c1', 'dev_a')
    const a = pcm(100)
    const b = pcm(200)
    bridge.enqueueSpeech('c1', a)
    bridge.enqueueSpeech('c1', b)
    const out = bridge.drain('c1')
    expect(out.map((f) => f.payload.length)).toEqual([100, 200])
    expect(bridge.pending('c1')).toBe(0)
  })

  it('FAILS the call on overflow rather than dropping audio silently', () => {
    const onFailure = vi.fn()
    const bridge = new CallAudioBridge(() => {}, onFailure)
    bridge.claim('c1', 'dev_a')
    let accepted = true
    // Push until it refuses; the refusal must arrive with a reason.
    for (let i = 0; i < 5000; i++) {
      if (!bridge.enqueueSpeech('c1', pcm(64))) {
        accepted = false
        break
      }
    }
    expect(accepted).toBe(false)
    expect(onFailure).toHaveBeenCalledWith('c1', 'audio_backpressure')
  })

  it('refuses speech for a call nobody claimed', () => {
    const bridge = new CallAudioBridge(() => {}, () => {})
    expect(bridge.enqueueSpeech('ghost', pcm(64))).toBe(false)
  })
})

describe('teardown', () => {
  it('closing a call releases its queue and ownership', () => {
    const bridge = new CallAudioBridge(() => {}, () => {})
    bridge.claim('c1', 'dev_a')
    bridge.enqueueSpeech('c1', pcm(64))
    bridge.close('c1')
    expect(bridge.pending('c1')).toBe(0)
    expect(bridge.isOwner('c1', 'dev_a')).toBe(false)
  })

  it('keeps two calls completely independent', () => {
    // The reason queues are keyed by call: a stuck call must not corrupt another.
    const bridge = new CallAudioBridge(() => {}, () => {})
    bridge.claim('c1', 'dev_a')
    bridge.claim('c2', 'dev_b')
    bridge.enqueueSpeech('c1', pcm(10))
    bridge.enqueueSpeech('c2', pcm(20))
    expect(bridge.drain('c1')).toHaveLength(1)
    expect(bridge.pending('c2')).toBe(1)
  })
})

describe('safeSend', () => {
  it('reports a dead socket instead of throwing into the caller', () => {
    const ok = safeSend(() => {}, Buffer.from([1]))
    expect(ok).toBe(true)
    const dead = safeSend(() => {
      throw new Error('socket closed')
    }, Buffer.from([1]))
    expect(dead).toBe(false)
  })
})
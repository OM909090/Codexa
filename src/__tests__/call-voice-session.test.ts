/**
 * ONE CALL'S CONVERSATION — the turn-taking state machine.
 *
 * Voice systems fail in ways text systems cannot. The failure that matters most
 * is a conversation that talks to itself: the agent speaks, the phone's mic is
 * still open, its own audio comes back through the speaker, and the loop is
 * indistinguishable from a user agreeing. So the properties pinned here are
 * about WHO HAS THE FLOOR, not about whether text came out.
 *
 * STT/TTS/agent are injected ports, so these tests are fast and deterministic —
 * but they are the same three interfaces the real Python workers will implement,
 * so a passing test here means the SEAM is right, not that the code is mocked
 * into agreeing.
 */
import { describe, it, expect, vi } from 'vitest'
import { CallVoiceSession, type TurnPhase } from '../main/calls/CallVoiceSession'
import { CallAudioBridge, MIC_FRAME_BYTES } from '../main/calls/CallAudioBridge'
import type { SttPort, TtsPort, AgentPort } from '../main/calls/CallVoiceSession'

const speech = (): Buffer => Buffer.alloc(MIC_FRAME_BYTES, 9) // non-zero = loud
const silence = (): Buffer => Buffer.alloc(MIC_FRAME_BYTES, 0)

/** Feed frames and let the awaited turn settle. */
async function feed(s: CallVoiceSession, frames: Buffer[], settle = 0): Promise<void> {
  for (const f of frames) await s.onMicFrame(f)
  if (settle) await new Promise((r) => setTimeout(r, settle))
}

function harness(over: {
  stt?: Partial<SttPort>
  tts?: Partial<TtsPort>
  agent?: Partial<AgentPort>
} = {}) {
  const phases: TurnPhase[] = []
  const transcripts: Array<[string, 'user' | 'agent']> = []
  const failures: string[] = []
  const spoken: Buffer[] = []
  const bridge = new CallAudioBridge(() => {}, () => failures.push('backpressure'))
  bridge.claim('c1', 'dev_a')
  const stt: SttPort = { transcribe: vi.fn(async () => 'hello agent'), ...over.stt }
  const tts: TtsPort = { synthesize: vi.fn(async () => Buffer.from('WAVEfake')), ...over.tts }
  const agent: AgentPort = { respond: vi.fn(async () => 'Understood.'), ...over.agent }
  const session = new CallVoiceSession({
    callId: 'c1',
    bridge,
    stt,
    tts,
    agent,
    onPhase: (p) => phases.push(p),
    onTranscript: (t, who) => transcripts.push([t, who]),
    onFailure: (r) => failures.push(r)
  })
  // Drain queued speech the way the transport would.
  for (const f of bridge.drain('c1')) spoken.push(f.payload)
  return { session, phases, transcripts, failures, spoken, bridge, stt, tts, agent }
}

describe('turn taking — the owner holds the floor after speaking', () => {
  it('transcribes a completed utterance and answers it', async () => {
    const h = harness()
    await feed(h.session, [speech(), speech(), speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.stt.transcribe).toHaveBeenCalledTimes(1)
    expect(h.agent.respond).toHaveBeenCalledWith('hello agent', expect.anything())
    expect(h.tts.synthesize).toHaveBeenCalledWith('Understood.')
    expect(h.phases).toContain('transcribing')
    expect(h.phases).toContain('agent_thinking')
    expect(h.phases).toContain('speaking')
  })

  it('records BOTH sides of the exchange as transcripts', async () => {
    const h = harness()
    await feed(h.session, [speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.transcripts).toEqual([
      ['hello agent', 'user'],
      ['Understood.', 'agent']
    ])
  })

  it('ends an utterance at the frame cap, so a monologue is not held forever', async () => {
    const h = harness()
    // No trailing silence at all — the cap is what releases this.
    await feed(h.session, Array.from({ length: 150 }, speech))
    expect(h.stt.transcribe).toHaveBeenCalled()
  })
})

describe('a conversation does not talk to itself', () => {
  it('ignores microphone audio WHILE the agent is speaking', async () => {
    // Without this the phone's own output comes back through its mic and the
    // agent answers itself forever — indistinguishable from a user agreeing.
    const h = harness()
    await feed(h.session, [speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.phases).toContain('speaking')
    const callsAfterSpeaking = (h.stt.transcribe as ReturnType<typeof vi.fn>).mock.calls.length
    await feed(h.session, Array.from({ length: 60 }, speech), 5)
    expect((h.stt.transcribe as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsAfterSpeaking)
  })

  it('holds the floor until playback completes, then listens again', async () => {
    const h = harness()
    await feed(h.session, [speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.session.currentPhase()).toBe('speaking')
    h.session.onPlaybackComplete()
    expect(h.session.currentPhase()).toBe('listening')
  })
})

describe('barge-in — the owner can cut in', () => {
  it('DISCARD queued agent speech so the reply stops when interrupted', async () => {
    // The real user-facing barge-in: the agent is mid-answer, the owner talks over
    // it, and the rest of that answer must NOT go on playing. Before the fix the
    // floor was released but the queued audio survived, so interrupting appeared to
    // do nothing for as long as the reply ran.
    const h = harness()
    await feed(h.session, [speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.session.currentPhase()).toBe('speaking')

    // Re-queue as if more speech were still pending to play out.
    h.bridge.enqueueSpeech('c1', Buffer.alloc(2000, 1))
    expect(h.bridge.pending('c1')).toBeGreaterThan(0)

    await feed(h.session, Array.from({ length: 8 }, speech))
    expect(h.bridge.pending('c1')).toBe(0)
  })

  it('releases the floor so the owner can speak again after interrupting', async () => {
    const h = harness()
    await feed(h.session, [speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.session.currentPhase()).toBe('speaking')
    await feed(h.session, Array.from({ length: 8 }, speech))
    expect(h.session.currentPhase()).not.toBe('speaking')
  })
})

describe('silence and failure are not mistakes', () => {
  it('an EMPTY transcript never becomes a turn', async () => {
    // A cough or a door in the room must not make the agent answer itself.
    const h = harness({ stt: { transcribe: async () => '   ' } })
    await feed(h.session, [speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.agent.respond).not.toHaveBeenCalled()
    expect(h.session.currentPhase()).toBe('listening')
  })

  it('a transcription failure returns the floor rather than closing the call', async () => {
    const h = harness({ stt: { transcribe: async () => { throw new Error('stt died') } } })
    await feed(h.session, [speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.session.currentPhase()).toBe('listening')
    expect(h.agent.respond).not.toHaveBeenCalled()
  })

  it('an agent failure closes the call with a reason', async () => {
    const h = harness({ agent: { respond: async () => { throw new Error('model down') } } })
    await feed(h.session, [speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.failures).toContain('agent_failed')
    expect(h.session.currentPhase()).toBe('closed')
  })

  it('a synthesis failure returns the floor instead of holding silent "speaking"', async () => {
    const h = harness({ tts: { synthesize: async () => null } })
    await feed(h.session, [speech(), ...Array.from({ length: 14 }, silence)])
    expect(h.session.currentPhase()).toBe('listening')
    expect(h.bridge.pending('c1')).toBe(0)
  })

  it('a partial frame is not speech', async () => {
    const h = harness()
    await feed(h.session, [Buffer.alloc(10, 9)])
    expect(h.stt.transcribe).not.toHaveBeenCalled()
  })
})

describe('teardown', () => {
  it('dispose closes the call and ignores later frames', async () => {
    const h = harness()
    h.session.dispose()
    expect(h.session.currentPhase()).toBe('closed')
    await feed(h.session, [speech(), ...Array.from({ length: 20 }, silence)])
    expect(h.stt.transcribe).not.toHaveBeenCalled()
  })

  it('is safe to dispose twice', () => {
    const h = harness()
    h.session.dispose()
    expect(() => h.session.dispose()).not.toThrow()
  })

  it('exposes the sample rates in force', () => {
    expect(CallVoiceSession.rates()).toEqual({ mic: 16_000, play: 24_000 })
  })
})
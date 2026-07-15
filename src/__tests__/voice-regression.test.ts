import { describe, expect, it, vi } from 'vitest'
import { defaultSettings } from '../shared/settings'
import { sanitizeForSpeech } from '../main/voice/runtime/text'
import { splitSentences } from '../main/voice/runtime/SentenceSplitter'
import { VoiceRuntime } from '../main/voice/runtime/VoiceRuntime'
import { sanitizeVoiceAudioPayload } from '../main/voice/audioPayload'
import { isNoiseTranscript, shouldQueueIslandTranscript } from '../main/voice/transcriptGuards'
import { shouldSpeakTrailingReply } from '../main/voice/VoiceEngine'
import type { IEventBus } from '../main/contracts'
import type { PluginRegistry } from '../main/voice/plugins/PluginRegistry'

describe('voice regressions', () => {
  it('keeps speech output pronounceable without reading markdown syntax aloud', () => {
    const spoken = sanitizeForSpeech('### Done\n\n```ts\nconst x = 1\n```\nOpen [docs](https://example.com) ✅')

    expect(spoken).toBe('Done code snippet Open docs')
  })

  it('splits long voice output into bounded speakable chunks', () => {
    const long = `${'alpha '.repeat(70)}. Short. ${'beta '.repeat(70)}`
    const chunks = splitSentences(long)

    expect(chunks.length).toBeGreaterThan(2)
    expect(chunks.every((chunk) => chunk.length <= 260)).toBe(true)
  })

  it('ships production voice limits through validated settings defaults', () => {
    const settings = defaultSettings()

    expect(settings.voice.maxSegmentMs).toBe(15_000)
    expect(settings.voice.aggregateMs).toBe(650)
    expect(settings.voice.wakeQueueMax).toBe(40)
    expect(settings.voice.sttTimeoutMs).toBe(60_000)
    expect(settings.limits.voiceAudioMaxBytes).toBe(9 * 1024 * 1024)
  })

  it('accepts bounded base64 audio and rejects malformed or oversized payloads', () => {
    const valid = Buffer.from('voice-data').toString('base64')

    expect(sanitizeVoiceAudioPayload(valid, 1024)).toBe(valid)
    expect(sanitizeVoiceAudioPayload('not base64!!!', 1024)).toBeNull()
    expect(sanitizeVoiceAudioPayload(Buffer.alloc(1025).toString('base64'), 1024)).toBeNull()
  })

  it('treats Web Speech fallback as playback so voice turns do not self-fallback to raw text', async () => {
    const bus = { emit: vi.fn() } as unknown as IEventBus
    const registry = {
      fallbackId: 'kitten',
      get: () => null,
      fallback: () => null,
      disposeAll: vi.fn()
    } as unknown as PluginRegistry
    const onPlaybackEmitted = vi.fn()
    const runtime = new VoiceRuntime(bus, registry, { onPlaybackEmitted })

    runtime.speak('Hello there.', { engine: 'missing', voice: 'default', speed: 1, noise: 0 })
    await vi.waitFor(() => expect(bus.emit).toHaveBeenCalledWith('voice:speak', 'Hello there.'))

    expect(onPlaybackEmitted).toHaveBeenCalledTimes(1)
  })

  it('does not auto-speak raw assistant text after the say tool was used', () => {
    expect(shouldSpeakTrailingReply({ sayMode: true, sayToolUsed: true, hasTrailing: true })).toBe(false)
    expect(shouldSpeakTrailingReply({ sayMode: true, sayToolUsed: false, hasTrailing: true })).toBe(true)
    expect(shouldSpeakTrailingReply({ sayMode: false, sayToolUsed: false, hasTrailing: true })).toBe(true)
  })

  it('drops common silence hallucinations and does not queue ambient island speech by default', () => {
    expect(isNoiseTranscript("So, I'm going to go ahead and do this.")).toBe(true)
    expect(isNoiseTranscript('Al')).toBe(true)
    expect(isNoiseTranscript("I'm here and listening. What do you need?")).toBe(true)
    expect(shouldQueueIslandTranscript('open the browser', { continuousListen: false, hasWakeWord: false })).toBe(false)
    expect(shouldQueueIslandTranscript('open the browser', { continuousListen: true, hasWakeWord: false })).toBe(true)
    expect(shouldQueueIslandTranscript('jarvis open the browser', { continuousListen: false, hasWakeWord: true })).toBe(false)
  })
})

describe('island welcome cue isolation', () => {
  it('never persists an ephemeralPrompt turn into durable memory or the session transcript', async () => {
    const { Orchestrator } = await import('../main/agent/Orchestrator')

    // Single-turn fake provider: emits one line of text via the `say` tool,
    // then stops — mirrors the real island welcome's "say once" behavior.
    const provider = {
      modelVision: () => 'unknown' as const,
      stream: async function* () {
        yield { type: 'tool_use' as const, toolId: 't1', toolName: 'say' }
        yield { type: 'tool_input' as const, toolId: 't1', inputJson: '{"text":"Hi there!"}' }
        yield { type: 'stop' as const }
      }
    }
    const tools = {
      listFor: () => [{ type: 'function', function: { name: 'say', description: 'x', parameters: {} } }],
      has: () => true,
      execute: async () => ({ text: 'Spoken.' }),
      isDestructive: () => false
    }
    const bus = { emit: () => {}, on: () => () => {}, removeAllListeners: () => {} }
    const remembered: unknown[] = []
    const memory = {
      recall: () => [],
      remember: (_key: string, msg: unknown) => { remembered.push(msg) },
      digest: () => '',
      reset: () => {},
      clear: () => {}
    }
    const persisted: unknown[] = []
    const persistTurn = (_taskId: string, msg: unknown): void => { persisted.push(msg) }

    const orchestrator = new Orchestrator(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      provider as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      tools as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      bus as any,
      undefined, // approval
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      memory as any,
      undefined, // identity
      () => '',
      undefined, // knowledge
      undefined, // episodes
      persistTurn
    )

    await orchestrator.run({
      taskId: 'welcome-1',
      workspace: 'assistant',
      prompt: '(System cue: greet once)',
      signal: new AbortController().signal,
      memoryKey: 'voice',
      voice: true,
      island: true,
      ephemeralPrompt: true
    })

    expect(remembered).toHaveLength(0)
    expect(persisted).toHaveLength(0)
  })

  it('marks a hidden started event so the renderer timeline drops the whole task', async () => {
    const { Orchestrator } = await import('../main/agent/Orchestrator')

    const provider = {
      modelVision: () => 'unknown' as const,
      stream: async function* () {
        yield { type: 'stop' as const }
      }
    }
    const tools = { listFor: () => [], has: () => false, execute: async () => ({ text: '' }), isDestructive: () => false }
    const events: Array<{ type: string; hidden?: boolean }> = []
    const bus = {
      emit: (_event: string, payload: unknown) => { events.push(payload as { type: string; hidden?: boolean }) },
      on: () => () => {},
      removeAllListeners: () => {}
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const orchestrator = new Orchestrator(provider as any, tools as any, bus as any)

    await orchestrator.run({
      taskId: 'welcome-2',
      workspace: 'assistant',
      prompt: '(System cue: greet once)',
      signal: new AbortController().signal,
      ephemeralPrompt: true
    })

    const started = events.find((e) => e.type === 'started')
    expect(started?.hidden).toBe(true)
  })
})

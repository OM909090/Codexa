import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { AgentEvent, VoiceState, WorkspaceId } from '@shared/types'
import { defaultSettings } from '../shared/settings'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { InMemoryLiveTaskPersistence, TaskStore } from '../main/live/TaskStore'
import { LiveVoiceEngine, type SpeechRuntimePort, type SpeechToTextPort } from '../main/voice/LiveVoiceEngine'
import { SpeechScheduler } from '../main/live/SpeechScheduler'
import type { RuntimeHooks } from '../main/voice/runtime/types'
import type { PluginRegistry } from '../main/voice/plugins/PluginRegistry'
import type { ChatStartOptions, IChatService, IConfigService, IProviderService, ProviderStreamEvent } from '../main/contracts'

interface Harness {
  engine: LiveVoiceEngine
  bus: EventBus
  chat: FakeChat
  runtime: FakeRuntime
  stt: FakeStt
  store: TaskStore
  states: VoiceState[]
  appended: Array<{ sessionId: string; content: string; source?: string }>
}

class FakeChat {
  calls: Array<{ workspace: WorkspaceId; text: string; opts: ChatStartOptions }> = []
  cancelled: string[] = []
  start = async (workspace: WorkspaceId, text: string, opts: ChatStartOptions = {}) => {
    this.calls.push({ workspace, text, opts })
    const sessionId = `ws:${workspace}-00000000-0000-0000-0000-000000000001`
    const conversationKey = opts.conversationId ? `${workspace}#${opts.conversationId}` : `${workspace}#${sessionId}`
    return { taskId: opts.taskId ?? 'generated', conversationKey, sessionId }
  }
  cancel = (taskId: string) => void this.cancelled.push(taskId)
  last(): { workspace: WorkspaceId; text: string; opts: ChatStartOptions } {
    return this.calls[this.calls.length - 1]!
  }
}

class FakeRuntime implements SpeechRuntimePort {
  spoken: string[] = []
  interrupts = 0
  queued = false
  hooks!: RuntimeHooks
  speak(text: string): void {
    this.spoken.push(text)
  }
  interrupt(): void {
    this.interrupts++
    this.queued = false
  }
  busy(): boolean {
    return this.queued
  }
  warm(): Promise<void> {
    return Promise.resolve()
  }
  synthOnce(): Promise<string | null> {
    return Promise.resolve(null)
  }
  dispose(): Promise<void> {
    return Promise.resolve()
  }
}

class FakeStt implements SpeechToTextPort {
  private waiting = new Map<string, (text: string) => void>()
  results = new Map<string, string>()
  final(audio: string): Promise<string> {
    if (this.results.has(audio)) return Promise.resolve(this.results.get(audio)!)
    return new Promise((resolve) => this.waiting.set(audio, resolve))
  }
  resolve(audio: string, text: string): void {
    this.waiting.get(audio)?.(text)
    this.waiting.delete(audio)
  }
  interim(): Promise<string> {
    return Promise.resolve('')
  }
  wav(): Promise<string> {
    return Promise.resolve('')
  }
  warm(): Promise<void> {
    return Promise.resolve()
  }
  dispose(): Promise<void> {
    return Promise.resolve()
  }
}

function provider(line: string): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      yield { type: 'text', text: line } as ProviderStreamEvent
      yield { type: 'stop' } as ProviderStreamEvent
    }
  } as unknown as IProviderService
}

function harness(opts: { welcome?: boolean; narration?: string } = {}): Harness {
  const settings = defaultSettings()
  settings.voice.enabled = true
  settings.voice.islandWelcome = opts.welcome ?? false
  const config = { get: () => settings } as unknown as IConfigService
  const bus = new EventBus()
  const chat = new FakeChat()
  const runtime = new FakeRuntime()
  const stt = new FakeStt()
  const store = new TaskStore(new InMemoryLiveTaskPersistence())
  const appended: Harness['appended'] = []
  const registry = {
    listVoices: () => [],
    defaultVoiceForEngine: () => 'default',
    describe: async () => [],
    probeCloud: async () => ({ ok: false }),
    applyCloud: async () => ({ ok: false })
  } as unknown as PluginRegistry
  const engine = new LiveVoiceEngine({
    bus,
    chat: chat as unknown as IChatService,
    config,
    store,
    supervisor: { worldModel: () => '' },
    provider: provider(opts.narration ?? '<silent>'),
    memory: new MemoryService(null),
    session: { append: (sessionId, msg, source) => void appended.push({ sessionId, content: msg.content, ...(source ? { source } : {}) }) },
    registry,
    createRuntime: (hooks) => {
      runtime.hooks = hooks
      return runtime
    },
    stt,
    heartbeatMs: 0
  })
  const states: VoiceState[] = []
  bus.on('voice:state', (s: unknown) => states.push(s as VoiceState))
  return { engine, bus, chat, runtime, stt, store, states, appended }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function delta(h: Harness, taskId: string, text: string): void {
  h.bus.emit('agent:event', { type: 'text_delta', taskId, workspace: 'assistant', text } satisfies AgentEvent)
}

function done(h: Harness, taskId: string): void {
  h.bus.emit('agent:event', { type: 'done', taskId, workspace: 'assistant', reason: 'end_turn' } satisfies AgentEvent)
}

describe('Voice Delay Flexibility & Anti-Freezing', () => {
  beforeEach(() => {
    vi.useRealTimers()
  })

  it('streams reply immediately when cloud STT finishes after delay without being held', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')

    // 1. User starts speaking
    h.engine.activity({ phase: 'start' })
    const pending = h.engine.ingestAudio('c1')

    // 2. User stops speaking before cloud STT finishes
    h.engine.activity({ phase: 'end', kept: true })

    // 3. Cloud STT has endpoint delay (takes time before resolving)
    await flush()
    expect(h.chat.calls).toHaveLength(0)

    // STT resolves after latency
    h.stt.resolve('c1', 'What is the weather today?')
    await pending
    await flush()

    // 4. Utterance dispatched
    expect(h.chat.calls).toHaveLength(1)
    const taskId = h.chat.last().opts.taskId!

    // 5. Model text streams in
    delta(h, taskId, 'Today will be sunny and clear. ')

    // The reply MUST NOT be held — it speaks immediately at first clause boundary
    expect(h.runtime.spoken).toEqual(['Today will be sunny and clear.'])

    done(h, taskId)
    expect(h.runtime.spoken).toEqual(['Today will be sunny and clear.'])
  })

  it('does not hold a newly dispatched turn even if a trailing clip was in flight', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')

    // Clip 1 (user's real utterance)
    h.engine.activity({ phase: 'start' })
    const pending1 = h.engine.ingestAudio('c1')
    h.engine.activity({ phase: 'end', kept: true })

    // Trailing clip 2 (e.g. ambient breath/noise during cloud delay)
    h.engine.activity({ phase: 'start' })
    const pending2 = h.engine.ingestAudio('c2')
    h.engine.activity({ phase: 'end', kept: false })

    // Clip 1 resolves first while Clip 2 is still in flight (clipsInFlight > 0)
    h.stt.resolve('c1', 'Schedule a meeting for tomorrow at 2pm')
    await pending1
    await flush()

    expect(h.chat.calls).toHaveLength(1)
    const taskId = h.chat.last().opts.taskId!

    // Delta arrives for turn 1 while clip 2 is still in flight
    delta(h, taskId, 'Meeting has been scheduled. ')

    // The reply MUST NOT be held because it was freshly dispatched for clip 1
    expect(h.runtime.spoken).toEqual(['Meeting has been scheduled.'])

    // Clip 2 resolves as noise / empty and is dropped
    h.stt.resolve('c2', '')
    await pending2
    await flush()

    // More text streams in for turn 1 without interruption
    delta(h, taskId, 'An invite was sent to attendees.')
    done(h, taskId)

    expect(h.runtime.spoken).toEqual([
      'Meeting has been scheduled.',
      'An invite was sent to attendees.'
    ])
  })

  it('auto-releases held reply via watchdog timer when no ongoing speech continues', async () => {
    vi.useFakeTimers()
    const h = harness()
    h.engine.enterIslandMode('assistant')

    // Initial utterance
    h.stt.results.set('c1', 'Tell me a joke')
    await h.engine.ingestAudio('c1')
    await flush()

    const taskId = h.chat.last().opts.taskId!

    // Turn starts streaming
    delta(h, taskId, 'Why did the chicken cross the road? ')
    expect(h.runtime.spoken).toEqual(['Why did the chicken cross the road?'])

    // Ambient noise or blip triggers activity start during streaming
    h.engine.activity({ phase: 'start' })

    // More deltas arrive while stream is held
    delta(h, taskId, 'To get to the other side! ')
    // Held: not spoken yet
    expect(h.runtime.spoken).toEqual(['Why did the chicken cross the road?'])

    // No activity({ phase: 'end' }) arrives (lost VAD end or trailing room sound).
    // Advance time past the hold watchdog duration (1800ms)
    vi.advanceTimersByTime(2000)

    // Watchdog should have auto-released the held stream!
    expect(h.runtime.spoken).toEqual([
      'Why did the chicken cross the road?',
      'To get to the other side!'
    ])

    // Subsequent deltas stream freely
    delta(h, taskId, 'Classic joke. ')
    expect(h.runtime.spoken).toEqual([
      'Why did the chicken cross the road?',
      'To get to the other side!',
      'Classic joke.'
    ])

    done(h, taskId)
  })

  it('SpeechScheduler smoothly handles hold and release with chunked streaming', () => {
    const spoken: string[] = []
    let stops = 0
    const scheduler = new SpeechScheduler({
      speak: (t) => spoken.push(t),
      stop: () => stops++
    })

    const streamId = 'stream-1'
    scheduler.open(streamId, 'reply')

    // Hold the stream
    scheduler.hold(streamId)
    expect(scheduler.isHeld(streamId)).toBe(true)
    expect(scheduler.hasHeld()).toBe(true)

    // Stream chunks into held stream
    scheduler.push(streamId, 'First sentence of the reply. ')
    scheduler.push(streamId, 'Second sentence here. ')
    expect(spoken).toEqual([]) // nothing emitted yet

    // Release the stream
    scheduler.release(streamId)
    expect(scheduler.isHeld(streamId)).toBe(false)
    expect(scheduler.hasHeld()).toBe(false)

    // All buffered pieces must be emitted immediately in order
    expect(spoken).toEqual([
      'First sentence of the reply.',
      'Second sentence here.'
    ])

    // Future chunks pushed after release emit immediately
    scheduler.push(streamId, 'Third sentence live. ')
    expect(spoken).toEqual([
      'First sentence of the reply.',
      'Second sentence here.',
      'Third sentence live.'
    ])

    scheduler.close(streamId)
  })

  it('endTurn safely releases held stream so speakable text is never dropped', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')

    h.stt.results.set('c1', 'Quick question')
    await h.engine.ingestAudio('c1')
    await flush()

    const taskId = h.chat.last().opts.taskId!

    // Held due to activity start
    h.engine.activity({ phase: 'start' })

    delta(h, taskId, 'Here is the quick answer for you.')

    // Still held
    expect(h.runtime.spoken).toEqual([])

    // Turn finishes before activity end or watchdog
    done(h, taskId)

    // endTurn must release held text so it is spoken, not dropped
    expect(h.runtime.spoken).toEqual(['Here is the quick answer for you.'])
  })
})

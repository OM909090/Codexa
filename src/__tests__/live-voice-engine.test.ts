import { describe, expect, it } from 'vitest'
import type { AgentEvent, VoiceState, WorkspaceId } from '@shared/types'
import { defaultSettings } from '../shared/settings'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { InMemoryLiveTaskPersistence, TaskStore } from '../main/live/TaskStore'
import { LiveVoiceEngine, type SpeechRuntimePort, type SpeechToTextPort } from '../main/voice/LiveVoiceEngine'
import type { RuntimeHooks } from '../main/voice/runtime/types'
import type { PluginRegistry } from '../main/voice/plugins/PluginRegistry'
import type { ChatStartOptions, IChatService, IConfigService, IProviderService, ProviderStreamEvent } from '../main/contracts'

/**
 * THE LIVE VOICE ENGINE — the mic/speaker end of the live runtime.
 *
 *  • An utterance is answered the moment it is transcribed: there is no
 *    "wait for more speech" window any more.
 *  • While the owner keeps talking the reply is HELD, never spoken over them;
 *    their next words supersede it, and if what they made was only noise (or a
 *    too-short blip), the held reply plays.
 *  • Talking over the assistant stops its voice at once, and what it had already
 *    said is handed on so the conversation records it.
 *  • The Stop button drops the spoken turn, never the background tasks.
 *  • Spoken turns run as the live main assistant of the workspace the owner is
 *    in (WhatsApp → the assistant; Telegram → its own voice conversation).
 *  • Background tasks' news is spoken in the next natural gap.
 */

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

/** STT whose results the test releases, so ordering can be exercised. */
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

/** Say something: a clip whose transcript is `text`, delivered at once. */
async function utter(h: Harness, audio: string, text: string): Promise<void> {
  h.stt.results.set(audio, text)
  await h.engine.ingestAudio(audio)
  await flush()
}

describe('LiveVoiceEngine', () => {
  it('answers the moment an utterance is transcribed, as the live main assistant', async () => {
    const h = harness()
    h.engine.enterIslandMode('code')
    await utter(h, 'c1', 'what changed in the build script')
    expect(h.chat.calls).toHaveLength(1)
    const call = h.chat.last()
    expect(call.workspace).toBe('code')
    expect(call.text).toBe('what changed in the build script')
    expect(call.opts).toMatchObject({ voice: true, island: true, live: 'main' })
    expect(call.opts.taskId).toBeTruthy()
    // The reply starts speaking at its first natural break, not at the end.
    delta(h, call.opts.taskId!, 'Two things changed. The first is')
    expect(h.runtime.spoken).toEqual(['Two things changed.'])
    done(h, call.opts.taskId!)
    expect(h.runtime.spoken).toEqual(['Two things changed.', 'The first is'])
  })

  it('holds the reply while the owner keeps talking; their next words take over', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'book a table')
    const first = h.chat.last().opts.taskId!
    h.engine.activity({ phase: 'start' }) // they are still going
    delta(h, first, 'Okay, booking a table for tonight. ')
    expect(h.runtime.spoken).toEqual([]) // never spoken over them
    await utter(h, 'c2', 'for four people at eight')
    h.engine.activity({ phase: 'end', kept: true })
    expect(h.chat.calls).toHaveLength(2)
    const second = h.chat.last()
    expect(second.text).toBe('for four people at eight')
    expect(second.opts.interruptedReply).toBeUndefined() // the first reply was never heard
    // The superseded reply stays silent, even if more of it arrives.
    delta(h, first, 'Anything else?')
    done(h, first)
    delta(h, second.opts.taskId!, 'Done — a table for four at eight. ')
    expect(h.runtime.spoken).toEqual(['Done — a table for four at eight.'])
  })

  it('a blip that never became words releases the held reply', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'what time is it in Tokyo')
    const id = h.chat.last().opts.taskId!
    h.engine.activity({ phase: 'start' })
    delta(h, id, 'It is nine in the evening there. ')
    expect(h.runtime.spoken).toEqual([])
    h.engine.activity({ phase: 'end', kept: false })
    expect(h.runtime.spoken).toEqual(['It is nine in the evening there.'])
  })

  it('noise, or its own voice through the mic, is not the owner — the held reply plays', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'tell me a fact about octopuses')
    const id = h.chat.last().opts.taskId!
    delta(h, id, 'Octopuses have three hearts and blue blood. ')
    expect(h.runtime.spoken).toEqual(['Octopuses have three hearts and blue blood.'])
    // The owner (or the room) makes a sound; the clip is still being transcribed
    // when the VAD reports the end — the order the renderer guarantees.
    h.engine.activity({ phase: 'start' })
    delta(h, id, 'They can also change colour. ')
    const pending = h.engine.ingestAudio('c2')
    h.engine.activity({ phase: 'end', kept: true })
    await flush()
    expect(h.runtime.spoken).toHaveLength(1) // still held: a clip is in flight
    // …and it is the assistant's own sentence coming back through the mic.
    h.stt.resolve('c2', 'Octopuses have three hearts and blue blood.')
    await pending
    await flush()
    expect(h.chat.calls).toHaveLength(1) // never became a turn
    expect(h.runtime.spoken).toEqual(['Octopuses have three hearts and blue blood.', 'They can also change colour.'])
  })

  it('talking over the assistant stops its voice at once and hands on what it had said', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'how is the weather')
    const id = h.chat.last().opts.taskId!
    delta(h, id, 'Today is sunny and warm, with a light breeze. ')
    h.runtime.hooks.onClipEmitted?.(1200)
    expect(h.engine.state().status).toBe('speaking')
    const before = h.runtime.interrupts
    h.engine.activity({ phase: 'start', duringPlayback: true })
    expect(h.runtime.interrupts).toBe(before + 1)
    expect(h.engine.state().status).not.toBe('speaking')
    delta(h, id, 'Tomorrow will be rainy. ')
    // The opening clause went out early; nothing after the cut is spoken.
    expect(h.runtime.spoken).toEqual(['Today is sunny and warm,', 'with a light breeze.'])
    await utter(h, 'c2', 'wait, what about Sunday')
    const next = h.chat.last()
    expect(next.text).toBe('wait, what about Sunday')
    expect(next.opts.interruptedReply).toBe('Today is sunny and warm, with a light breeze.')
  })

  it('does NOT discard a long reply when the VAD reports speech while audio is only QUEUED', async () => {
    // THE REGRESSION. `stopAudio()` used to fire on `runtime.busy()`, which is
    // true for the whole generate-ahead BACKLOG (queued or synthesizing), not
    // for playback. So any VAD `start` — the owner's own first syllable, a cough,
    // a desk bump, TTS bleed — called `runtime.interrupt()`, which wipes the
    // queue and tells the renderer to flush. A long reply was cut off after its
    // first chunks even though the cloud TTS had already returned the remaining
    // audio, and the engine returned to listening.
    //
    // The fix: only real playback evidence stops audio. Here the runtime is
    // `busy` (a deep synthesis backlog) but NOTHING is audible, and the segment
    // did not pass the barge-in gate — so the reply must survive intact.
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'give me the full market update')
    const id = h.chat.last().opts.taskId!
    // Synthesis is running AHEAD of playback: the reply is being chunked and
    // clips are queued/synthesizing, but none has left the speaker yet — so
    // nothing is audible. This is the normal state of a long reply for most of
    // its duration, and it is exactly what `busy()` reported.
    delta(h, id, 'Markets opened higher today. ')
    h.runtime.queued = true
    expect(h.engine.state().status).not.toBe('speaking')

    // The owner (or the room) makes a sound that is NOT a barge-in.
    const before = h.runtime.interrupts
    h.engine.activity({ phase: 'start', duringPlayback: false })

    expect(h.runtime.interrupts, 'a queued backlog is not playback — it must not be flushed').toBe(before)

    // The whole reply still reaches the speaker.
    h.engine.activity({ phase: 'end', kept: false })
    delta(h, id, 'The second session ran higher still. ')
    expect(h.runtime.spoken).toEqual(['Markets opened higher today.', 'The second session ran higher still.'])
  })

  it('a genuine barge-in during playback still stops everything immediately', async () => {
    // The counterpart: `duringPlayback` (a segment that cleared the
    // sustained-speech gate while we were audible) MUST still cut the voice, or
    // the fix above would have broken the real interrupt.
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'read me the long update')
    const id = h.chat.last().opts.taskId!
    delta(h, id, 'Here is the long update. ')
    h.runtime.hooks.onClipEmitted?.(1200)
    h.runtime.queued = true
    const before = h.runtime.interrupts
    h.engine.activity({ phase: 'start', duringPlayback: true })
    expect(h.runtime.interrupts).toBe(before + 1)
    delta(h, id, 'Anything after the cut. ')
    expect(h.runtime.spoken).toEqual(['Here is the long update.'])
  })

  it('the Stop button silences and drops the spoken turn — background tasks keep running', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'research laptops for me')
    const call = h.chat.last()
    const task = h.store.create({
      taskId: 'T1',
      ordinal: 1,
      conversationKey: `assistant#${'ws:assistant-00000000-0000-0000-0000-000000000001'}`,
      workspace: 'assistant',
      title: 'laptop research',
      goal: 'compare laptops',
      grants: [],
      root: '/tmp/x',
      createdAt: 1
    })
    h.engine.bargeIn()
    expect(h.chat.cancelled).toEqual([call.opts.taskId])
    expect(h.runtime.interrupts).toBeGreaterThan(0)
    expect(h.store.view(task.taskId)!.status).toBe('running')
  })

  it('runs where the owner is: WhatsApp → the assistant, Telegram → its own voice conversation', async () => {
    const h = harness({ welcome: true })
    h.engine.enterIslandMode('whatsapp')
    await flush()
    const welcome = h.chat.last()
    expect(welcome.workspace).toBe('assistant')
    expect(welcome.opts).toMatchObject({ hidden: true, live: 'main' })
    await h.engine.stop()
    h.engine.enterIslandMode('telegram')
    await flush()
    expect(h.chat.last()).toMatchObject({ workspace: 'telegram', opts: { conversationId: 'voice', live: 'main' } })
  })

  it('shows thinking while a turn works, speaking when audible, and counts working tasks', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'start a search')
    const id = h.chat.last().opts.taskId!
    expect(h.engine.state()).toMatchObject({ status: 'listening', thinking: true, island: true })
    const key = `assistant#${'ws:assistant-00000000-0000-0000-0000-000000000001'}`
    h.store.create({ taskId: 'T1', ordinal: 1, conversationKey: key, workspace: 'assistant', title: 'search', goal: 'g', grants: [], root: '/x', createdAt: 1 })
    h.store.append('T1', { type: 'PHASE', phase: 'exploring' })
    expect(h.engine.state().tasks).toBe(1)
    delta(h, id, 'Started it. ')
    h.runtime.hooks.onClipEmitted?.(600)
    expect(h.engine.state().status).toBe('speaking')
    done(h, id)
    h.engine.onPlaybackIdle()
    expect(h.engine.state()).toMatchObject({ status: 'listening', continuous: true, tasks: 1 })
    expect(h.engine.state().thinking).toBeUndefined()
  })

  it('speaks a finished background task in the next gap, and records it in the conversation', async () => {
    const h = harness({ narration: 'Your laptop research is done — the ThinkPad came out on top.' })
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'compare laptops in the background')
    const id = h.chat.last().opts.taskId!
    delta(h, id, 'On it. ')
    done(h, id)
    h.engine.onPlaybackIdle()
    const key = `assistant#${'ws:assistant-00000000-0000-0000-0000-000000000001'}`
    h.store.create({ taskId: 'T1', ordinal: 1, conversationKey: key, workspace: 'assistant', title: 'laptops', goal: 'g', grants: [], root: '/x', createdAt: 1 })
    h.store.append('T1', { type: 'COMPLETED', report: 'ThinkPad X1 wins on battery and keyboard.' })
    await flush()
    await flush()
    expect(h.runtime.spoken.join(' ')).toMatch(/ThinkPad came out on top/)
    expect(h.appended).toContainEqual(
      expect.objectContaining({ source: 'voice-narration', content: expect.stringMatching(/ThinkPad/) })
    )
  })

  it('stop ends the session: nothing spoken or started from a late transcription', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')
    const pending = h.engine.ingestAudio('late')
    await h.engine.stop()
    h.stt.resolve('late', 'open my calendar')
    await pending
    await flush()
    expect(h.chat.calls).toHaveLength(0)
    expect(h.engine.state().status).toBe('idle')
  })

  it('keeps a held reply suppressed when activity(end, kept:true) arrives before voice:audio over IPC', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'book a flight')
    const first = h.chat.last().opts.taskId!
    h.engine.activity({ phase: 'start' })
    delta(h, first, 'Sure, booking a flight to Paris. ')
    expect(h.runtime.spoken).toEqual([])
    // Simulate the real IPC race: tiny activity(end) arrives BEFORE the large base64 WAV clip.
    h.engine.activity({ phase: 'end', kept: true })
    expect(h.runtime.spoken).toEqual([]) // must remain held while waiting for the clip
    const pending = h.engine.ingestAudio('c2')
    expect(h.runtime.spoken).toEqual([]) // still held during STT
    h.stt.resolve('c2', 'actually make it London')
    await pending
    await flush()
    expect(h.chat.calls).toHaveLength(2)
    expect(h.chat.last().text).toBe('actually make it London')
    expect(h.runtime.spoken).toEqual([]) // first reply was superseded, never leaked
  })

  it('stays speaking between multi-sentence clips when playback drains while synthesis is still busy', async () => {
    const h = harness()
    h.engine.enterIslandMode('assistant')
    await utter(h, 'c1', 'give me a two-part answer')
    const id = h.chat.last().opts.taskId!
    delta(h, id, 'First part. Second part. ')
    h.runtime.queued = true
    h.runtime.hooks.onClipEmitted?.(800)
    expect(h.engine.state().status).toBe('speaking')

    // Renderer finishes clip 1 while clip 2 is still synthesizing in VoiceRuntime.
    h.engine.onPlaybackIdle()
    expect(h.engine.state().status).toBe('speaking')

    // Next clip arrives and finishes; once runtime is no longer busy, playback idle reopens mic.
    h.runtime.hooks.onClipEmitted?.(700)
    h.runtime.queued = false
    done(h, id)
    h.engine.onPlaybackIdle()
    expect(h.engine.state().status).toBe('listening')

    // Also verify the fallback case: clip 2 returns null and pump drains after playback already idled.
    h.runtime.queued = true
    h.runtime.hooks.onClipEmitted?.(500)
    expect(h.engine.state().status).toBe('speaking')
    h.engine.onPlaybackIdle()
    expect(h.engine.state().status).toBe('speaking')
    h.runtime.queued = false
    h.runtime.hooks.onDrained?.()
    expect(h.engine.state().status).toBe('listening')
  })
})


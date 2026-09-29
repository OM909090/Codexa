import { describe, expect, it } from 'vitest'
import { ChatService } from '../main/chat/ChatService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import type { IOrchestrator, RunOptions, SessionPersistence } from '../main/contracts'
import type { SessionEntry, SessionMessage } from '@shared/ipc'

/**
 * MULTI-SESSION ISOLATION inside one workspace.
 *
 * THE BUG: every desktop send arrives without a `conversationId`, so the
 * conversation key collapsed to the bare workspace id — ONE single-flight slot,
 * ONE memory window and ONE orchestrator scope for ALL of a workspace's sessions.
 * Starting a second session and prompting it therefore superseded, cancelled and
 * quiesced the run still going in the first one ("previous one stops"), and its
 * prompt landed in the first session's memory window.
 *
 * THE FIX: on a multi-session workspace the key is scoped to the SESSION, so
 * sessions run independently. The single-session channels (telegram/whatsapp,
 * whose bridges key per chat/contact) and the permanent voice conversation keep
 * their established keys.
 */
function harness(): {
  chat: ChatService
  sessions: SessionService
  memory: MemoryService
  bus: import('../main/core/EventBus').EventBus
  isSuperseded: (taskId: string) => boolean
  finish: (taskId: string) => void
  memKeyOf: (taskId: string) => string | undefined
} {
  const bus = new EventBus()
  const sessions = new SessionService(null, bus, null)
  const memory = new MemoryService(null)
  const predicates = new Map<string, () => boolean>()
  const resolvers = new Map<string, () => void>()
  const memKeys = new Map<string, string>()

  const orchestrator: IOrchestrator = {
    run: (opts: RunOptions) => {
      predicates.set(opts.taskId, () => opts.isSuperseded?.() ?? false)
      // `memoryKey` is optional on RunOptions; ChatService always supplies it, and
      // the assertions below verify exactly which key each turn received.
      memKeys.set(opts.taskId, opts.memoryKey ?? '')
      // Stay pending so the run is genuinely in flight for the whole test.
      return new Promise<void>((resolve) => resolvers.set(opts.taskId, resolve))
    }
  }

  return {
    chat: new ChatService(orchestrator, memory, sessions, bus),
    sessions,
    memory,
    bus,
    isSuperseded: (taskId) => predicates.get(taskId)?.() ?? false,
    finish: (taskId) => resolvers.get(taskId)?.(),
    memKeyOf: (taskId) => memKeys.get(taskId)
  }
}

describe('multi-session isolation within a workspace', () => {
  it('a prompt in a NEW session does not supersede the run in the previous session', async () => {
    const h = harness()

    // Session A is running.
    const a = await h.chat.start('code', 'long running task in session A')
    expect(h.isSuperseded(a.taskId)).toBe(false)

    // The user clicks "New chat" (this is what `session:new` does) and prompts it.
    h.sessions.create('code')
    const b = await h.chat.start('code', 'unrelated task in session B')

    // THE REGRESSION THIS LOCKS DOWN: session A must keep running.
    expect(h.isSuperseded(a.taskId)).toBe(false)
    expect(h.chat.isTaskActive(a.taskId)).toBe(true)
    expect(h.isSuperseded(b.taskId)).toBe(false)
    expect(b.taskId).not.toBe(a.taskId)

    h.finish(a.taskId)
    h.finish(b.taskId)
  })

  it('gives each session its OWN memory scope, so prompts do not cross over', async () => {
    const h = harness()
    const a = await h.chat.start('code', 'prompt A')
    h.sessions.create('code')
    const b = await h.chat.start('code', 'prompt B')

    const keyA = h.memKeyOf(a.taskId)
    const keyB = h.memKeyOf(b.taskId)
    expect(keyA).toBeTruthy()
    expect(keyB).toBeTruthy()
    expect(keyA).not.toBe(keyB)

    // Each window holds only its own prompt.
    expect(h.memory.recall(keyA!).map((m) => m.content)).toEqual(['prompt A'])
    expect(h.memory.recall(keyB!).map((m) => m.content)).toEqual(['prompt B'])

    h.finish(a.taskId)
    h.finish(b.taskId)
  })

  it('keeps the key STABLE across turns of the same session (so a resend still supersedes)', async () => {
    const h = harness()
    // First turn: the workspace has no session yet, so the session is created
    // during key derivation. The second turn must derive the SAME key — deriving it
    // from the active session alone made turn 1 key on the bare workspace and turn
    // 2 on the session, so a resend could not take over its predecessor.
    const first = await h.chat.start('code', 'first')
    const second = await h.chat.start('code', 'resend')

    expect(h.memKeyOf(first.taskId)).toBe(h.memKeyOf(second.taskId))
    // Same conversation ⇒ the newer prompt DOES supersede the older run.
    expect(h.isSuperseded(first.taskId)).toBe(true)
    expect(h.isSuperseded(second.taskId)).toBe(false)

    h.finish(first.taskId)
    h.finish(second.taskId)
  })

  it('leaves a single-session channel on its bridge-scoped key', async () => {
    const h = harness()
    // The Telegram bridge scopes by chat id; that must not be re-keyed by session.
    const t = await h.chat.start('telegram', 'from the device', { conversationId: '42' })
    expect(h.memKeyOf(t.taskId)).toBe('telegram#42')
    h.finish(t.taskId)
  })

  it('keys a caller-named conversation by its id (no special voice alias)', async () => {
    const h = harness()
    const v = await h.chat.start('assistant', 'spoken turn', { conversationId: 'voice' })
    expect(h.memKeyOf(v.taskId)).toBe('assistant#voice')
    h.finish(v.taskId)
  })

  it('does not wipe a RUNNING session context when a new session is created', async () => {
    const h = harness()
    const a = await h.chat.start('code', 'remember this')
    const keyA = h.memKeyOf(a.taskId)!
    expect(h.memory.recall(keyA)).toHaveLength(1)

    // Creating a session used to synchronously reset the shared workspace scope —
    // destroying the live context of whichever session was still running.
    h.sessions.create('code')

    expect(h.memory.recall(keyA).map((m) => m.content)).toEqual(['remember this'])
    h.finish(a.taskId)
  })

  it('reopens a LEGACY Content Studio session (ws:studio-*) into its own Assistant scope', async () => {
    // The studio workspace was retired. Its persisted rows were relabelled to
    // `assistant` (DB v31) but kept their immutable `ws:studio-<uuid>` ids, so
    // reopening one must rehydrate `assistant#<id>` — the scope its migrated
    // working memory now lives under — instead of being skipped as an unknown
    // workspace and continuing from an empty window.
    const legacyId = 'ws:studio-40f94234-7ab6-40e8-bed7-6045bb6901c6'
    const entry: SessionEntry = { id: legacyId, title: 'Old reel brief', workspace: 'assistant', createdAt: 1 }
    const transcript: SessionMessage[] = [
      { role: 'user', content: 'make a reel about the release' },
      { role: 'assistant', content: 'rendered release-reel.mp4' }
    ]
    const bindings: Array<[string, string]> = []
    const store = {
      getSession: (id: string) => (id === legacyId ? entry : undefined),
      listMessages: (id: string) => (id === legacyId ? transcript : []),
      getUsage: () => ({ inputTokens: 0, outputTokens: 0 }),
      bindConversation: (key: string, sessionId: string) => void bindings.push([key, sessionId]),
      sessionForConversation: () => undefined,
      latestForWorkspace: () => undefined
    } as unknown as SessionPersistence
    const bus = new EventBus()
    const sessions = new SessionService(null, bus, store)
    const memory = new MemoryService(null)
    const orchestrator: IOrchestrator = { run: () => Promise.resolve() }
    new ChatService(orchestrator, memory, sessions, bus)

    await sessions.restore(legacyId)

    expect(memory.recall(`assistant#${legacyId}`).map((m) => m.content)).toEqual([
      'make a reel about the release',
      'rendered release-reel.mp4'
    ])
    expect(bindings).toContainEqual([`assistant#${legacyId}`, legacyId])
  })

  it('an event for an unknown task never mutates the active session (no workspace fallback)', async () => {
    const h = harness()
    // Session B is workspace-active; a stray tool_call for a task bound to
    // nothing must not land on it. The old workspace-active fallback bumped the
    // active session's toolCount for work it never ran.
    const b = await h.chat.start('code', 'session B prompt')
    const toolCountOf = (): number =>
      h.sessions.listState().find((e) => e.workspace === 'code')?.toolCount ?? -1
    expect(toolCountOf()).toBe(0)

    h.bus.emit('agent:event', {
      type: 'tool_call',
      taskId: 'ghost-task',
      workspace: 'code',
      toolId: 'x',
      name: 'read_file',
      input: {}
    })
    expect(toolCountOf()).toBe(0)

    // …while a BOUND task still attributes to its own session.
    h.bus.emit('agent:event', {
      type: 'tool_call',
      taskId: b.taskId,
      workspace: 'code',
      toolId: 'y',
      name: 'read_file',
      input: {}
    })
    expect(toolCountOf()).toBe(1)
    h.finish(b.taskId)
  })
})

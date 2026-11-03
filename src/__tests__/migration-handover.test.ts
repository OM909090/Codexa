import { describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { ChatService } from '../main/chat/ChatService'
import { summarizeMigration } from '../main/chat/migrationSummarizer'
import { buildMigrationDigest } from '../main/chat/migrationDigest'
import { buildRestored, parseMigrationNote } from '../renderer/main/lib/restoreTimeline'
import type { AgentEvent, ChatMessage } from '@shared/types'
import type { SessionMessage } from '@shared/ipc'

/**
 * THE MIGRATION — carrying an earlier session into the working one.
 *
 * The owner picks a past session and expects its WORK to travel: the session's
 * context goes to the model, the model writes the handover, and the handover
 * lands in the working session's context — live, with the agent reporting it.
 *
 * Before this, the migration was a mechanical digest (the prompts, the files
 * touched, the last answers) injected as a note. It could not say what the
 * work MEANT, and it was invisible until the session was reloaded.
 *
 * The deterministic digest stays as the FALLBACK: a migration must never be
 * able to fail outright.
 */

const SOURCE = 'ws:code-old'
const WORKING = 'ws:code-working'

const sourceMessages: ChatMessage[] = [
  { role: 'user', content: 'add a migration for the sessions table' },
  { role: 'assistant', content: 'Working on it now.' },
  { role: 'user', content: 'also update the docs' }
]

/** A session service double with only what `migrate` touches. */
function fakeSessions(): {
  messages: (id: string) => SessionMessage[]
  append: (sessionId: string, message: ChatMessage, source?: string) => { sessionId: string; id: number }
  sessionForConversation: () => string
  latestForWorkspace: () => string
  appended: Array<{ sessionId: string; content: string; source?: string }>
} {
  const appended: Array<{ sessionId: string; content: string; source?: string }> = []
  return {
    appended,
    messages: (id: string) =>
      id === SOURCE
        ? sourceMessages.map((m) => ({ role: m.role, content: m.content ?? '' }))
        : id === WORKING
          ? []
          : [],
    append: (sessionId: string, message: ChatMessage, source?: string) => {
      appended.push({ sessionId, content: message.content ?? '', ...(source ? { source } : {}) })
      return { sessionId, id: appended.length }
    },
    sessionForConversation: () => WORKING,
    latestForWorkspace: () => WORKING
  }
}

function harness(summarize?: (input: { title: string; messages: ChatMessage[] }, signal: AbortSignal) => Promise<
  { ok: true; summary: string; model?: string } | { ok: false; reason: string }
>): {
  chat: ChatService
  memory: MemoryService
  bus: EventBus
  appended: Array<{ sessionId: string; content: string; source?: string }>
} {
  const bus = new EventBus()
  const memory = new MemoryService(null)
  const sessions = fakeSessions()
  const chat = new ChatService(
    { run: async () => undefined } as never,
    memory,
    sessions as never,
    bus,
    undefined,
    undefined,
    undefined,
    summarize as never
  )
  return { chat, memory, bus, appended: sessions.appended }
}

describe('the model writes the handover', () => {
  const provider = (events: Array<{ type: string; text?: string; message?: string }>): any => ({
    modelVision: () => 'unknown' as const,
    contextWindowFor: () => 200_000,
    listModels: async () => [],
    stream: async function* () {
      for (const ev of events) yield ev
    }
  })

  it('returns the handover the model wrote', async () => {
    const out = await summarizeMigration(
      provider([
        { type: 'text', text: '**Goal:** ship the sessions migration\n\n**What was done:** wrote the migration' }
      ]),
      { title: 'old session', messages: sourceMessages },
      new AbortController().signal
    )
    expect(out.ok).toBe(true)
    if (!out.ok) throw new Error('unreachable')
    expect(out.summary).toContain('ship the sessions migration')
  })

  it('reports WHY it could not write one (so the fallback is a decision, not a crash)', async () => {
    const out = await summarizeMigration(
      provider([{ type: 'error', message: 'provider exploded' }]),
      { title: 'old session', messages: sourceMessages },
      new AbortController().signal
    )
    expect(out.ok).toBe(false)
    if (out.ok) throw new Error('unreachable')
    expect(out.reason).toContain('provider exploded')
  })

  it('refuses a session with nothing to summarize', async () => {
    const out = await summarizeMigration(provider([]), { title: 'empty', messages: [] }, new AbortController().signal)
    expect(out.ok).toBe(false)
  })

  it('gives the model the owner\'s own requests (the thing that must survive)', async () => {
    let seen = ''
    const spy = {
      modelVision: () => 'unknown' as const,
      contextWindowFor: () => 200_000,
      listModels: async () => [],
      stream: async function* (messages: ChatMessage[]) {
        seen = messages.map((m) => m.content).join('\n')
        yield { type: 'text', text: '**Goal:** x' }
      }
    }
    await summarizeMigration(spy as any, { title: 'old', messages: sourceMessages }, new AbortController().signal)
    expect(seen).toContain('add a migration for the sessions table')
    expect(seen).toContain('also update the docs')
  })
})

describe('the migration injects the handover into the working session', () => {
  it('uses the MODEL\'s summary when there is one', async () => {
    const { chat, memory, bus, appended } = harness(async () => ({
      ok: true,
      summary: '**Goal:** ship the sessions migration',
      model: 'test-model'
    }))
    const res = await chat.migrate!(SOURCE, 'code', 'the old one')
    expect(res.ok).toBe(true)
    // The transcript row.
    expect(appended).toHaveLength(1)
    expect(appended[0]?.sessionId).toBe(WORKING)
    expect(appended[0]?.content).toContain('ship the sessions migration')
    expect(appended[0]?.content).toContain('the old one')
    // The LIVE memory window — this is what the next turn's model reads.
    const recalled = memory.recall('code')
    expect(recalled.length).toBeGreaterThan(0)
    expect(JSON.stringify(recalled)).toContain('ship the sessions migration')
    // And the owner SEES it, live.
    const events: AgentEvent[] = []
    bus.on('agent:event', (e: unknown) => {
      events.push(e as AgentEvent)
    })
    await chat.migrate!(SOURCE, 'code', 'the old one')
    const migrated = events.find((e) => e.type === 'migrated_session')
    expect(migrated).toBeDefined()
    if (migrated?.type !== 'migrated_session') throw new Error('unreachable')
    expect(migrated.text).toContain('ship the sessions migration')
    expect(migrated.source).toBe('model')
  })

  it('falls back to the deterministic digest when the model cannot write one', async () => {
    const { chat, appended } = harness(async () => ({ ok: false, reason: 'the provider is down' }))
    const res = await chat.migrate!(SOURCE, 'code', 'the old one')
    expect(res.ok).toBe(true)
    const digest = buildMigrationDigest(sourceMessages, 'the old one')
    expect(appended[0]?.content).toContain('What was asked:')
    expect(appended[0]?.content).toContain('add a migration for the sessions table')
    expect(digest).toContain('add a migration for the sessions table')
    // The provenance is recorded, so a restored transcript shows the same.
    expect(appended[0]?.source).toBe('migrated-session-digest')
  })

  it('uses the deterministic digest when no summarizer is wired at all', async () => {
    const { chat, appended } = harness()
    const res = await chat.migrate!(SOURCE, 'code', 'the old one')
    expect(res.ok).toBe(true)
    expect(appended[0]?.content).toContain('What was asked:')
    expect(appended[0]?.source).toBe('migrated-session-digest')
  })

  it('refuses a migration into the session it came from', async () => {
    const { chat } = harness(async () => ({ ok: true, summary: 'x' }))
    const res = await chat.migrate!(WORKING, 'code', 'same')
    expect(res.ok).toBe(false)
  })
})

describe('the restored transcript shows the handover as its own block', () => {
  it('parses the note into its title and body', () => {
    const note = [
      '**Migrated from the earlier session "the old one"** — context only, not a new request from the owner.',
      '',
      '**Goal:** ship the sessions migration',
      '',
      "Treat the above as background: the owner's CURRENT request takes priority."
    ].join('\n')
    const parsed = parseMigrationNote(note)
    expect(parsed.title).toBe('the old one')
    expect(parsed.text).toContain('ship the sessions migration')
    // The instruction to the model is not shown to the owner.
    expect(parsed.text).not.toContain('Treat the above as background')
  })

  it('a migrated note is a labelled block, not a turn the owner started', () => {
    const messages: SessionMessage[] = [
      { role: 'user', content: 'carry the old session over', createdAt: 1 },
      { role: 'assistant', content: 'done', createdAt: 2 },
      {
        role: 'user',
        content:
          '**Migrated from the earlier session "the old one"** — context only, not a new request from the owner.\n\n' +
          '**Goal:** ship the sessions migration\n\n' +
          "Treat the above as background: the owner's CURRENT request takes priority.",
        createdAt: 3,
        source: 'migrated-session'
      }
    ]
    const tasks = buildRestored(messages, 'code', () => 'id')
    // It did NOT start a new task.
    expect(tasks).toHaveLength(1)
    const item = tasks[0]?.items.find((i) => i.kind === 'migration')
    expect(item).toBeDefined()
    if (item?.kind !== 'migration') throw new Error('unreachable')
    expect(item.title).toBe('the old one')
    expect(item.text).toContain('ship the sessions migration')
    expect(item.source).toBe('model')
  })

  it('a fallback handover is marked as such', () => {
    const messages: SessionMessage[] = [
      {
        role: 'user',
        content: '**Migrated from the earlier session "old"** — context only.\n\nWhat was asked:\n- do it',
        createdAt: 1,
        source: 'migrated-session-digest'
      }
    ]
    const tasks = buildRestored(messages, 'code', () => 'id')
    const item = tasks[0]?.items.find((i) => i.kind === 'migration')
    if (item?.kind !== 'migration') throw new Error('unreachable')
    expect(item.source).toBe('digest')
  })
})

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventBus } from '../main/core/EventBus'
import { SessionService } from '../main/chat/SessionService'
import { ChatService } from '../main/chat/ChatService'
import { MemoryService } from '../main/memory/MemoryService'
import { WhatsAppMasterSessionDirectory } from '../main/services/whatsapp/master/masterSessionDirectory'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import {
  isMasterConversation,
  isMasterScopeKey,
  isOwnerPrivilegedInput,
  WA_MASTER_CONVERSATION_ID,
  waMasterConversationId,
  waMasterSessionIdFromConversation
} from '../shared/waMaster'
import { dispatchDecision, isChatConversation } from '../main/agent/capabilities/whatsappDispatch'
import type { IChatService, IOrchestrator, RunOptions, SessionPersistence } from '../main/contracts'
import type { SessionEntry, SessionMessage, UsageStats, UsageSummary } from '../shared/ipc'
import type { WorkspaceId } from '../shared/types'
import { FakeChat, makeConfig, openTempDb, tick } from './whatsapp-master-fixture'
import { SessionRepository } from '../main/db/repositories/SessionRepository'
import { MessageRepository } from '../main/db/repositories/MessageRepository'

const zero: UsageSummary = { inputTokens: 0, outputTokens: 0, costUsd: 0 }

/** In-memory SessionPersistence fake that also models durable conversation bindings. */
function makeSessionStore(): SessionPersistence {
  const entries = new Map<string, SessionEntry>()
  const msgs = new Map<string, SessionMessage[]>()
  const bindings = new Map<string, { sessionId: string; workspace: WorkspaceId; updatedAt: number }>()
  let seq = 0
  const touch = (): number => ++seq
  return {
    insertSession(s) {
      entries.set(s.id, {
        id: s.id,
        title: s.title,
        workspace: s.workspace,
        createdAt: s.createdAt,
        ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
        ...(s.agentId ? { agentId: s.agentId } : {}),
        ...(s.agentRole ? { agentRole: s.agentRole } : {})
      })
    },
    listRecent(limit) {
      return [...entries.values()]
        .filter((s) => !s.parentSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit)
    },
    listChildren(parentSessionId) {
      return [...entries.values()].filter((s) => s.parentSessionId === parentSessionId)
    },
    childIds(parentSessionId) {
      return [...entries.values()].filter((s) => s.parentSessionId === parentSessionId).map((s) => s.id)
    },
    latestForWorkspace(workspace) {
      return [...entries.values()]
        .filter((s) => s.workspace === workspace && !s.parentSessionId)
        .sort((a, b) => b.createdAt - a.createdAt)[0]?.id
    },
    sessionForConversation(key) {
      return bindings.get(key)?.sessionId
    },
    conversationForSession(sessionId) {
      let best: { key: string; updatedAt: number } | undefined
      for (const [key, b] of bindings) {
        if (b.sessionId !== sessionId) continue
        if (!best || b.updatedAt > best.updatedAt) best = { key, updatedAt: b.updatedAt }
      }
      return best?.key
    },
    listConversationSessions(workspace, keyPrefix) {
      const rows = []
      for (const [key, b] of bindings) {
        if (b.workspace !== workspace || !key.startsWith(keyPrefix)) continue
        const entry = entries.get(b.sessionId)
        if (!entry) continue
        const list = msgs.get(entry.id) ?? []
        const lastAt = list.reduce((m, x) => Math.max(m, x.createdAt ?? 0), entry.createdAt)
        rows.push({
          conversationKey: key,
          sessionId: entry.id,
          workspace: b.workspace,
          updatedAt: b.updatedAt,
          messageCount: list.length,
          lastActivityAt: lastAt,
          session: { ...entry }
        })
      }
      return rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    },
    setTitle(id, title) {
      const e = entries.get(id)
      if (e) entries.set(id, { ...e, title })
    },
    bindConversation(key, sessionId, workspace) {
      bindings.set(key, { sessionId, workspace, updatedAt: touch() })
    },
    getSession(id) {
      return entries.get(id)
    },
    insertMessage(m) {
      const list = msgs.get(m.sessionId) ?? []
      list.push({ role: m.role, content: m.content, createdAt: Date.now(), ...(m.meta ? { meta: m.meta } : {}) } as SessionMessage)
      msgs.set(m.sessionId, list)
      return list.length
    },
    listMessages(sessionId) {
      return [...(msgs.get(sessionId) ?? [])]
    },
    deleteSession(id) {
      entries.delete(id)
      msgs.delete(id)
      for (const [key, b] of [...bindings]) if (b.sessionId === id) bindings.delete(key)
    },
    clearMessages(id) {
      msgs.delete(id)
    },
    renameSession(id, title) {
      const e = entries.get(id)
      if (e) entries.set(id, { ...e, ...(title ? { customTitle: title } : { customTitle: undefined }) })
    },
    upsertUsage() {},
    recordUsageEvent() {},
    sumUsage() {
      return { ...zero }
    },
    getUsage() {
      return { ...zero }
    },
    lastTurn() {
      return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
    },
    usageStats(): UsageStats {
      return {
        allTime: { ...zero },
        currentMonth: { month: '2026-01', inputTokens: 0, outputTokens: 0, costUsd: 0, byWorkspace: [] },
        months: []
      }
    }
  }
}

function setup(): {
  bus: EventBus
  sessions: SessionService
  store: SessionPersistence
  dir: WhatsAppMasterSessionDirectory
  folder: string
} {
  const bus = new EventBus()
  const store = makeSessionStore()
  const sessions = new SessionService(null, bus, store)
  const folder = mkdtempSync(path.join(os.tmpdir(), 'codexa-master-sessions-'))
  const dir = new WhatsAppMasterSessionDirectory({ session: () => sessions, masterFolder: () => folder })
  return { bus, sessions, store, dir, folder }
}

describe('SessionRepository — real SQLite directory queries', () => {
  it('supports conversationForSession, listConversationSessions, setTitle and cascade on delete', () => {
    const t = openTempDb()
    try {
      const repo = new SessionRepository(t.db)
      const msgs = new MessageRepository(t.db)
      const sid = 'ws:whatsapp-test-master-1'
      const key = `whatsapp#${waMasterConversationId(sid)}`
      repo.insert({ id: sid, title: 'Master X', workspace: 'whatsapp', createdAt: 100 })
      repo.bindConversation(key, sid, 'whatsapp')
      expect(repo.sessionForConversation(key)).toBe(sid)
      expect(repo.conversationForSession(sid)).toBe(key)
      msgs.insert({ sessionId: sid, role: 'user', content: 'hello' })
      const rows = repo.listConversationSessions('whatsapp', 'whatsapp#wa-master')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.sessionId).toBe(sid)
      expect(rows[0]!.messageCount).toBe(1)
      expect(rows[0]!.session.title).toBe('Master X')
      expect(rows[0]!.conversationKey).toBe(key)
      repo.setTitle(sid, 'Renamed')
      expect(repo.get(sid)?.title).toBe('Renamed')
      repo.delete(sid)
      expect(repo.get(sid)).toBeUndefined()
      expect(repo.sessionForConversation(key)).toBeUndefined()
    } finally {
      t.close()
    }
  })
})

describe('WhatsApp Master identity helpers accept scoped session conversations', () => {
  it('recognises legacy and session-scoped master conversations and privileges uniformly', () => {
    expect(isMasterConversation('wa-master')).toBe(true)
    expect(isMasterConversation('wa-master:ws:whatsapp-123')).toBe(true)
    expect(isMasterConversation('wa-master:relay-abc')).toBe(true)
    expect(isMasterConversation('15550000001@s.whatsapp.net')).toBe(false)
    expect(isMasterConversation('relay')).toBe(false)
    expect(waMasterSessionIdFromConversation('wa-master:ws:whatsapp-123')).toBe('ws:whatsapp-123')
    expect(isMasterScopeKey('whatsapp#wa-master:ws:whatsapp-123')).toBe(true)
    expect(isMasterScopeKey('whatsapp#15550000001@s.whatsapp.net')).toBe(false)
    expect(isOwnerPrivilegedInput({ __scope: 'whatsapp#wa-master:ws:whatsapp-123' })).toBe(true)
    expect(isOwnerPrivilegedInput({ __conversationId: 'wa-master:ws:whatsapp-123' })).toBe(true)
    expect(isOwnerPrivilegedInput({ __conversationId: 'wa-master:ws:whatsapp-123', __ownerRelay: false })).toBe(true)
    expect(isChatConversation('wa-master:ws:whatsapp-123')).toBe(false)
    // Master tools work in every master session; direct messaging stays withheld there.
    expect(dispatchDecision('wa_master_search', 'whatsapp', 'wa-master:ws:whatsapp-123').ok).toBe(true)
    expect(dispatchDecision('whatsapp_send_message', 'whatsapp', 'wa-master:ws:whatsapp-123').ok).toBe(false)
    expect(dispatchDecision('wa_master_search', 'whatsapp', '15550000001@s.whatsapp.net').ok).toBe(false)
  })
})

describe('WhatsApp Master sessions — real SessionService directory', () => {
  it('creates real whatsapp sessions with their own scoped conversation bindings and context', async () => {
    const { sessions, dir } = setup()
    const initial = await dir.list()
    expect(initial).toHaveLength(1) // fresh install: one default Master Console
    const a = await dir.create('Project A')
    const b = await dir.create('Project B')
    expect(a.id.startsWith('ws:whatsapp-')).toBe(true)
    expect(b.id.startsWith('ws:whatsapp-')).toBe(true)
    expect(a.id).not.toBe(b.id)

    // Each session is a real row owned by the whatsapp workspace, with its own conversation key.
    expect(sessions.workspaceForSession(a.id)).toBe('whatsapp')
    expect(await dir.conversationIdFor(a.id)).toBe(waMasterConversationId(a.id))
    expect(await dir.conversationIdFor(b.id)).toBe(waMasterConversationId(b.id))
    expect(sessions.sessionForConversation(`whatsapp#${waMasterConversationId(a.id)}`)).toBe(a.id)

    sessions.append(a.id, { role: 'user', content: 'alpha-only-context' })
    sessions.append(b.id, { role: 'user', content: 'beta-only-context' })
    const loadedA = await dir.load(a.id)
    const loadedB = await dir.load(b.id)
    expect(loadedA.messages.map((m) => m.content)).toEqual(['alpha-only-context'])
    expect(loadedB.messages.map((m) => m.content)).toEqual(['beta-only-context'])
    expect((await dir.load(a.id)).session?.messageCount).toBe(1)

    const listed = await dir.list()
    expect(listed.map((e) => e.id)).toContain(a.id)
    expect(listed.map((e) => e.id)).toContain(b.id)

    expect(await dir.delete(a.id)).toBe(true)
    expect(await dir.isMasterSession(a.id)).toBe(false)
    expect((await dir.list()).some((e) => e.id === a.id)).toBe(false)
    expect(await dir.delete(a.id)).toBe(false)
  })

  it('auto-titles a brand-new session from its first message only', async () => {
    const { sessions, dir } = setup()
    const created = await dir.create()
    expect(created.title).toBe('New Master Session')
    await dir.maybeAutoTitle(created.id, 'Plan the launch')
    expect((await dir.list()).find((e) => e.id === created.id)?.title).toBe('Plan the launch')
    sessions.append(created.id, { role: 'user', content: 'later' })
    await dir.maybeAutoTitle(created.id, 'Should not overwrite')
    expect((await dir.list()).find((e) => e.id === created.id)?.title).toBe('Plan the launch')
  })

  it('migrates legacy sessions.json master sessions into real sessions once', async () => {
    const bus = new EventBus()
    const store = makeSessionStore()
    const sessions = new SessionService(null, bus, store)
    const folder = mkdtempSync(path.join(os.tmpdir(), 'codexa-master-migrate-'))
    mkdirSync(path.join(folder, 'sessions'), { recursive: true })
    const manifest = [
      { id: WA_MASTER_CONVERSATION_ID, title: 'Master Console', createdAt: 1000, updatedAt: 2000, messageCount: 1 },
      { id: 'ws:wa-master-old-1', title: 'Old Project', createdAt: 1500, updatedAt: 2500, messageCount: 1 }
    ]
    writeFileSync(path.join(folder, 'sessions.json'), JSON.stringify(manifest))
    writeFileSync(
      path.join(folder, 'sessions', `${WA_MASTER_CONVERSATION_ID}.json`),
      JSON.stringify([{ role: 'user', content: 'legacy default message', createdAt: 1000 }])
    )
    writeFileSync(
      path.join(folder, 'sessions', 'ws_wa-master-old-1.json'),
      JSON.stringify([{ role: 'user', content: 'legacy project message', createdAt: 1500 }])
    )
    const dir = new WhatsAppMasterSessionDirectory({ session: () => sessions, masterFolder: () => folder })
    const list = await dir.list()
    expect(list).toHaveLength(2)
    const titles = list.map((e) => e.title).sort()
    expect(titles).toEqual(['Master Console', 'Old Project'])
    const old = list.find((e) => e.title === 'Old Project')!
    expect(old.id.startsWith('ws:whatsapp-')).toBe(true)
    expect((await dir.load(old.id)).messages.map((m) => m.content)).toEqual(['legacy project message'])
    const def = list.find((e) => e.title === 'Master Console')!
    expect((await dir.load(def.id)).messages.map((m) => m.content)).toEqual(['legacy default message'])
    // The manifest is archived; a second directory instance does not duplicate sessions.
    await expect(fs.access(path.join(folder, 'sessions.json'))).rejects.toBeTruthy()
    const dir2 = new WhatsAppMasterSessionDirectory({ session: () => sessions, masterFolder: () => folder })
    expect(await dir2.list()).toHaveLength(2)
  })

  it('reuses one stable per-origin relay master session and isolates different origins', async () => {
    const { dir, sessions } = setup()
    const one = await dir.ensureRelaySession('assistant:ws:assistant-session-1')
    const again = await dir.ensureRelaySession('assistant:ws:assistant-session-1')
    const other = await dir.ensureRelaySession('code:ws:code-session-2')
    expect(again.sessionId).toBe(one.sessionId)
    expect(again.conversationId).toBe(one.conversationId)
    expect(other.sessionId).not.toBe(one.sessionId)
    expect(other.conversationId).not.toBe(one.conversationId)
    expect(sessions.workspaceForSession(one.sessionId)).toBe('whatsapp')
    expect(await dir.isMasterSession(one.sessionId)).toBe(true)
    expect(await dir.delete(one.sessionId)).toBe(true)
    // After deletion the next relay creates a fresh session with the same conversation id.
    const recreated = await dir.ensureRelaySession('assistant:ws:assistant-session-1')
    expect(recreated.sessionId).not.toBe(one.sessionId)
    expect(recreated.conversationId).toBe(one.conversationId)
  })
})

describe('ChatService — explicit master-session conversations are isolated', () => {
  function harness(): {
    chat: ChatService
    sessions: SessionService
    memory: MemoryService
    memKeys: Map<string, string>
    finishAll: () => void
    bus: EventBus
  } {
    const bus = new EventBus()
    const store = makeSessionStore()
    const sessions = new SessionService(null, bus, store)
    const memory = new MemoryService(null)
    const resolvers = new Map<string, () => void>()
    const memKeys = new Map<string, string>()
    const orchestrator: IOrchestrator = {
      run: (opts: RunOptions) => {
        memKeys.set(opts.taskId, opts.memoryKey ?? '')
        return new Promise<void>((resolve) => resolvers.set(opts.taskId, resolve))
      }
    }
    return {
      chat: new ChatService(orchestrator, memory, sessions, bus),
      sessions,
      memory,
      memKeys,
      bus,
      finishAll: () => {
        for (const resolve of resolvers.values()) resolve()
      }
    }
  }

  it('scopes each master session to its own session row + memory key, and a new session starts fresh', async () => {
    const h = harness()
    const a = h.sessions.create('whatsapp', { title: 'A' }).sessionId
    const b = h.sessions.create('whatsapp', { title: 'B' }).sessionId
    h.sessions.bindConversation(`whatsapp#${waMasterConversationId(a)}`, a, 'whatsapp')
    h.sessions.bindConversation(`whatsapp#${waMasterConversationId(b)}`, b, 'whatsapp')

    const resA = await h.chat.start('whatsapp', 'prompt for A', { conversationId: waMasterConversationId(a), displayText: 'prompt for A' })
    const resB = await h.chat.start('whatsapp', 'prompt for B', { conversationId: waMasterConversationId(b), displayText: 'prompt for B' })
    expect(resA.sessionId).toBe(a)
    expect(resB.sessionId).toBe(b)
    expect(h.memKeys.get(resA.taskId)).toBe(`whatsapp#${waMasterConversationId(a)}`)
    expect(h.memKeys.get(resB.taskId)).toBe(`whatsapp#${waMasterConversationId(b)}`)
    expect(h.memKeys.get(resA.taskId)).not.toBe(h.memKeys.get(resB.taskId))
    expect(h.memory.recall(`whatsapp#${waMasterConversationId(a)}`).map((m) => m.content)).toEqual(['prompt for A'])
    expect(h.memory.recall(`whatsapp#${waMasterConversationId(b)}`).map((m) => m.content)).toEqual(['prompt for B'])
    h.finishAll()
    await tick()
  })

  it('an explicit sessionId without conversationId never collapses a whatsapp session to the bare workspace key', async () => {
    const h = harness()
    const a = h.sessions.create('whatsapp', { title: 'Master A' }).sessionId
    h.sessions.bindConversation(`whatsapp#${waMasterConversationId(a)}`, a, 'whatsapp')
    const res = await h.chat.start('whatsapp', 'targeted turn', { sessionId: a, displayText: 'targeted turn' })
    expect(res.sessionId).toBe(a)
    expect(h.memKeys.get(res.taskId)).toBe(`whatsapp#${waMasterConversationId(a)}`)
    expect(h.memKeys.get(res.taskId)).not.toBe('whatsapp')
    h.finishAll()
    await tick()
  })
})

describe('WhatsAppBridge.masterChat — real per-session conversation, no reset/carryover', () => {
  let bus: EventBus
  let sessions: SessionService
  let folder: string
  beforeEach(() => {
    bus = new EventBus()
    sessions = new SessionService(null, bus, makeSessionStore())
    folder = mkdtempSync(path.join(os.tmpdir(), 'codexa-master-chat-'))
  })
  afterEach(() => {
    void folder
  })

  it('runs the master turn in the selected real session conversation and starts a new session fresh', async () => {
    const chat = new FakeChat(bus, () => ({ outcome: 'done', text: 'ok' }))
    const bridge = new WhatsAppBridge(
      makeConfig(),
      chat as unknown as IChatService,
      bus,
      null,
      undefined,
      { session: sessions, chatDir: () => folder }
    )
    const a = await bridge.createMasterSession('Alpha')
    const b = await bridge.createMasterSession('Beta')
    const runA = await bridge.masterChat('hello alpha', undefined, a.id)
    expect(runA.sessionId).toBe(a.id)
    expect(chat.starts.at(-1)?.conversationId).toBe(waMasterConversationId(a.id))
    expect(chat.starts.at(-1)?.ownerRelay).toBe(true)
    const runB = await bridge.masterChat('hello beta', undefined, b.id)
    expect(runB.sessionId).toBe(b.id)
    expect(chat.starts.at(-1)?.conversationId).toBe(waMasterConversationId(b.id))
    expect(chat.starts.at(-1)?.conversationId).not.toBe(waMasterConversationId(a.id))
    // No resetConversation / carryover handoff path is used any more.
    expect(chat.resets).toHaveLength(0)
    // Session metadata persists per session and is listed by the shared SessionService.
    const listed = await bridge.listMasterSessions()
    expect(listed.map((e) => e.id)).toContain(a.id)
    expect(listed.map((e) => e.id)).toContain(b.id)
    await expect(bridge.masterChat('bad', undefined, 'ws:whatsapp-does-not-exist')).rejects.toThrow(/Unknown WhatsApp Master session/)
  })

  it('runMasterTask targets an explicit master session or a stable per-origin relay session', async () => {
    const chat = new FakeChat(bus, () => ({ outcome: 'done', text: 'relay done' }))
    const bridge = new WhatsAppBridge(
      makeConfig(),
      chat as unknown as IChatService,
      bus,
      null,
      undefined,
      { session: sessions, chatDir: () => folder }
    )
    const explicit = await bridge.createMasterSession('Relay Target')
    const runExplicit = await bridge.runMasterTask('do work', {
      displayText: 'relay',
      sessionId: explicit.id,
      originKey: 'assistant:session-1'
    })
    expect(await runExplicit.started).toBeTruthy()
    expect(chat.starts.at(-1)?.conversationId).toBe(waMasterConversationId(explicit.id))

    const r1 = await bridge.runMasterTask('first relay', { displayText: 'r1', originKey: 'code:session-9' })
    const conv1 = chat.starts.at(-1)?.conversationId
    await r1.done
    const r2 = await bridge.runMasterTask('second relay', { displayText: 'r2', originKey: 'code:session-9' })
    const conv2 = chat.starts.at(-1)?.conversationId
    await r2.done
    expect(conv1).toBeTruthy()
    expect(conv2).toBe(conv1)
    expect(conv1).not.toBe(WA_MASTER_CONVERSATION_ID)
    expect(conv1?.startsWith('wa-master:')).toBe(true)
  })
})

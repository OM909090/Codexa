import { describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventBus } from '../main/core/EventBus'
import { AgentCommService } from '../main/agent/AgentCommService'
import { createAgentCommTools } from '../main/agent/tools/builtin/AgentCommTools'
import { waMasterConversationId } from '../shared/waMaster'
import type { IChatService, ISessionService } from '../main/contracts'
import type { SessionEntry, SessionMessage } from '../shared/ipc'
import type { AgentEvent, WorkspaceId } from '../shared/types'

const tick = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Minimal in-memory session directory for session-addressed relay tests. */
class FakeSessions {
  private seq = 0
  private clock = 0
  readonly entries = new Map<string, SessionEntry>()
  readonly msgs = new Map<string, SessionMessage[]>()
  readonly bindings = new Map<string, { sessionId: string; workspace: WorkspaceId; updatedAt: number }>()
  private readonly active = new Map<WorkspaceId, string>()

  create(workspace: WorkspaceId, opts?: { title?: string }): { sessionId: string } {
    const id = `ws:${workspace}-${++this.seq}`
    this.entries.set(id, { id, title: opts?.title ?? 'New session', workspace, createdAt: Date.now() })
    this.active.set(workspace, id)
    return { sessionId: id }
  }
  workspaceForSession(id: string): WorkspaceId | undefined {
    return this.entries.get(id)?.workspace
  }
  conversationForSession(id: string): string | undefined {
    let best: { key: string; updatedAt: number } | undefined
    for (const [key, b] of this.bindings) {
      if (b.sessionId !== id) continue
      if (!best || b.updatedAt > best.updatedAt) best = { key, updatedAt: b.updatedAt }
    }
    return best?.key
  }
  sessionForConversation(key: string): string | undefined {
    return this.bindings.get(key)?.sessionId
  }
  bindConversation(key: string, sessionId: string, workspace: WorkspaceId): void {
    this.bindings.set(key, { sessionId, workspace, updatedAt: ++this.clock })
  }
  list(limit = 100): SessionEntry[] {
    return [...this.entries.values()].slice(0, limit)
  }
  messages(id: string): SessionMessage[] {
    return [...(this.msgs.get(id) ?? [])]
  }
  activeFor(ws: WorkspaceId): string | undefined {
    return this.active.get(ws)
  }
  append(id: string, role: 'user' | 'assistant', content: string): void {
    const list = this.msgs.get(id) ?? []
    list.push({ role, content, createdAt: Date.now() })
    this.msgs.set(id, list)
  }
}

interface StartRecord {
  workspace: string
  text: string
  conversationId?: string
  sessionId?: string
}

function recordingChat(bus: EventBus, starts: StartRecord[], reply: (ws: string) => string = () => 'ok'): IChatService {
  let seq = 0
  const chat = {
    async start(workspace: string, text: string, opts?: { conversationId?: string; sessionId?: string }): Promise<{ taskId: string; conversationKey: string; sessionId: string }> {
      const taskId = `task-${++seq}`
      starts.push({
        workspace,
        text,
        ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
        ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {})
      })
      setTimeout(() => {
        bus.emit('agent:event', { type: 'text_delta', taskId, workspace, text: reply(workspace) } as AgentEvent)
        bus.emit('agent:event', { type: 'done', taskId, workspace, reason: 'end_turn' } as AgentEvent)
      }, 0)
      return { taskId, conversationKey: `${workspace}#test`, sessionId: opts?.sessionId ?? '' }
    },
    cancel() {},
    cancelWorkspace() {},
    isTaskActive() {
      return false
    },
    clearSessionMemory() {},
    resetConversation() {
      return 'reset'
    }
  }
  return chat as unknown as IChatService
}

function setup() {
  const bus = new EventBus()
  const sessions = new FakeSessions()
  const starts: StartRecord[] = []
  const chat = recordingChat(bus, starts, (ws) => (ws === 'code' ? 'code result' : 'ok'))
  const comm = new AgentCommService(chat, bus, undefined, null, undefined, undefined, sessions as unknown as ISessionService)
  return { bus, sessions, starts, chat, comm }
}

describe('AgentCommService — session-addressed relays', () => {
  it('reuses ONE stable per-origin relay session for repeated assistant → code relays', async () => {
    const { sessions, starts, comm } = setup()
    const origin = sessions.create('assistant', { title: 'Origin' }).sessionId
    sessions.bindConversation(`assistant#${origin}`, origin, 'assistant')
    const before = sessions.list().filter((s) => s.workspace === 'code').length

    const one = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 't1', fromSession: origin, toWorkspace: 'code', intent: 'first task' })
    const two = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 't2', fromSession: origin, toWorkspace: 'code', intent: 'second task' })
    expect(one.status).toBe('sent')
    expect(one.sessionId).toBeTruthy()
    expect(one.response).toContain(`Target session: ${one.sessionId}`)
    expect(two.sessionId).toBe(one.sessionId)
    await tick(50) // the second relay queues behind the first until it finishes
    const createdCode = sessions.list().filter((s) => s.workspace === 'code')
    expect(createdCode.length).toBe(before + 1)
    const codeStarts = starts.filter((s) => s.workspace === 'code')
    expect(codeStarts).toHaveLength(2)
    expect(codeStarts[0]!.sessionId).toBe(one.sessionId)
    expect(codeStarts[1]!.sessionId).toBe(one.sessionId)
    expect(codeStarts[0]!.conversationId).toBe(codeStarts[1]!.conversationId)
    expect(codeStarts[0]!.conversationId?.startsWith('relay:')).toBe(true)

    // A different origin session gets its own peer session.
    const origin2 = sessions.create('assistant', { title: 'Origin 2' }).sessionId
    sessions.bindConversation(`assistant#${origin2}`, origin2, 'assistant')
    const three = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 't3', fromSession: origin2, toWorkspace: 'code', intent: 'other' })
    expect(three.sessionId).not.toBe(one.sessionId)
    await tick(40)
  })

  it('delivers into an explicit existing session id and refuses invalid / cross-workspace ids', async () => {
    const { sessions, starts, comm } = setup()
    const codeSid = sessions.create('code', { title: 'Chosen' }).sessionId
    sessions.bindConversation(`code#${codeSid}`, codeSid, 'code')

    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 't1', toWorkspace: 'code', toSession: codeSid, intent: 'work here' })
    expect(res.status).toBe('sent')
    expect(res.sessionId).toBe(codeSid)
    expect(starts.at(-1)?.sessionId).toBe(codeSid)
    expect(starts.at(-1)?.conversationId).toBe(codeSid)
    expect(sessions.list().filter((s) => s.workspace === 'code')).toHaveLength(1)

    const bad = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 't2', toWorkspace: 'code', toSession: 'ws:code-missing', intent: 'x' })
    expect(bad.status).toBe('declined')
    expect(bad.error).toMatch(/not a valid session/)
    const cross = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 't3', toWorkspace: 'code', toSession: 'ws:assistant-1', intent: 'x' })
    expect(cross.status).toBe('declined')
    await tick(20)
  })

  it('newProject opens a fresh real session and returns its id for reuse via toSession', async () => {
    const { sessions, starts, comm } = setup()
    const fresh = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 't1', toWorkspace: 'code', newProject: true, intent: 'new project' })
    expect(fresh.status).toBe('sent')
    expect(fresh.response).toContain('(new)')
    const freshId = fresh.sessionId!
    expect(freshId.startsWith('ws:code-')).toBe(true)
    expect(starts.at(-1)?.sessionId).toBe(freshId)
    const again = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 't2', toWorkspace: 'code', toSession: freshId, intent: 'follow up' })
    expect(again.sessionId).toBe(freshId)
    expect(sessions.list().filter((s) => s.workspace === 'code')).toHaveLength(1)
    await tick(30)
  })

  it('report-backs target the originating WORKSPACE SESSION directly (fromSession → toSession)', async () => {
    const { sessions, starts, comm } = setup()
    const origin = sessions.create('assistant', { title: 'Origin' }).sessionId
    sessions.bindConversation(`assistant#${origin}`, origin, 'assistant')
    const target = sessions.create('code', { title: 'Peer' }).sessionId
    sessions.bindConversation(`code#${target}`, target, 'code')
    const res = await comm.relay({
      fromWorkspace: 'assistant',
      fromTaskId: 'task-origin',
      fromSession: origin,
      fromConversation: origin,
      toWorkspace: 'code',
      toSession: target,
      intent: 'compute result'
    })
    expect(res.status).toBe('sent')
    await tick(60)
    const assistantStart = starts.find((s) => s.workspace === 'assistant')
    expect(assistantStart).toBeTruthy()
    expect(assistantStart!.sessionId).toBe(origin)
    expect(assistantStart!.conversationId).toBe(origin)
    expect(assistantStart!.text).toContain('code result')
    expect(assistantStart!.text).toContain('The code agent finished the task you sent it')
  })
})

describe('AgentCommService — WhatsApp master session routing', () => {
  function setupGateway() {
    const bus = new EventBus()
    const sessions = new FakeSessions()
    const starts: StartRecord[] = []
    const chat = recordingChat(bus, starts)
    const submit = vi.fn(async (_req: Record<string, unknown>) => ({
      kind: 'running' as const,
      relay: { id: 'rly_1', status: 'routed' },
      finished: Promise.resolve({ id: 'rly_1', status: 'completed', result: 'relayed result', artifacts: [] })
    }))
    const comm = new AgentCommService(
      chat,
      bus,
      undefined,
      null,
      undefined,
      { submit } as never,
      sessions as unknown as ISessionService
    )
    return { bus, sessions, starts, submit, comm }
  }

  it('accepts a real WhatsApp MASTER session id and passes targetSessionId + fromSession to the gateway', async () => {
    const { sessions, submit, comm } = setupGateway()
    const origin = sessions.create('assistant', { title: 'Origin' }).sessionId
    const master = sessions.create('whatsapp', { title: 'Master' }).sessionId
    sessions.bindConversation(`whatsapp#${waMasterConversationId(master)}`, master, 'whatsapp')

    const res = await comm.relay({
      fromWorkspace: 'assistant',
      fromTaskId: 't1',
      fromSession: origin,
      toWorkspace: 'whatsapp',
      toSession: master,
      intent: 'get the invoice file from Ana'
    })
    expect(res.status).toBe('sent')
    expect(res.sessionId).toBe(master)
    expect(res.response).toContain(`Target session: ${master}`)
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ targetSessionId: master, fromSession: origin, fromWorkspace: 'assistant' })
    )
    await tick(20)
  })

  it('default WhatsApp relay carries fromSession (per-origin relay session is chosen by the gateway)', async () => {
    const { sessions, submit, comm } = setupGateway()
    const origin = sessions.create('assistant', { title: 'Origin' }).sessionId
    await comm.relay({
      fromWorkspace: 'assistant',
      fromTaskId: 't1',
      fromSession: origin,
      toWorkspace: 'whatsapp',
      intent: 'search WhatsApp for the contract'
    })
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ fromSession: origin }))
    const arg = submit.mock.calls[0]![0]
    expect(arg.targetSessionId).toBeUndefined()
    await tick(20)
  })

  it('refuses toSession that is not a WhatsApp MASTER session (contact chat sessions are not sid-addressable)', async () => {
    const { sessions, comm } = setupGateway()
    const contact = sessions.create('whatsapp', { title: 'Contact' }).sessionId
    sessions.bindConversation('whatsapp#15550000001@s.whatsapp.net', contact, 'whatsapp')
    const res = await comm.relay({
      fromWorkspace: 'assistant',
      fromTaskId: 't1',
      toWorkspace: 'whatsapp',
      toSession: contact,
      intent: 'x'
    })
    expect(res.status).toBe('declined')
    expect(res.error).toMatch(/not a valid session of the whatsapp workspace/)
  })

  it('newProject on WhatsApp creates a real master session and binds the scoped conversation key', async () => {
    const { sessions, submit, comm } = setupGateway()
    const res = await comm.relay({ fromWorkspace: 'assistant', fromTaskId: 't1', toWorkspace: 'whatsapp', newProject: true, intent: 'new master thread' })
    expect(res.status).toBe('sent')
    const sid = res.sessionId!
    expect(sid.startsWith('ws:whatsapp-')).toBe(true)
    expect(sessions.workspaceForSession(sid)).toBe('whatsapp')
    expect(sessions.sessionForConversation(`whatsapp#${waMasterConversationId(sid)}`)).toBe(sid)
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ targetSessionId: sid }))
    await tick(20)
  })

  it('WhatsApp relay artifacts (e.g. media fetched via wa_master_get_media) return as relay files to the requester', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codexa-relay-artifact-'))
    const file = path.join(dir, 'invoice.png')
    await fs.writeFile(file, Buffer.from('89504e470d0a1a0a', 'hex'))
    const bus = new EventBus()
    const sessions = new FakeSessions()
    const starts: StartRecord[] = []
    const chat = recordingChat(bus, starts)
    const origin = sessions.create('assistant', { title: 'Origin' }).sessionId
    sessions.bindConversation(`assistant#${origin}`, origin, 'assistant')
    const submit = vi.fn(async () => ({
      kind: 'running' as const,
      relay: { id: 'rly_media', status: 'routed' },
      finished: Promise.resolve({ id: 'rly_media', status: 'completed', result: 'Got the invoice', artifacts: [file] })
    }))
    const comm = new AgentCommService(
      chat,
      bus,
      undefined,
      null,
      undefined,
      { submit } as never,
      sessions as unknown as ISessionService
    )
    await comm.relay({
      fromWorkspace: 'assistant',
      fromTaskId: 't-art',
      fromSession: origin,
      toWorkspace: 'whatsapp',
      intent: 'find the invoice file and send it back'
    })
    await tick(60)
    const assistantStart = starts.find((s) => s.workspace === 'assistant')
    expect(assistantStart).toBeTruthy()
    expect(assistantStart!.sessionId).toBe(origin)
    expect(assistantStart!.text).toContain('invoice.png')
    expect(assistantStart!.text).toContain('produced 1 file(s)')
    await fs.rm(dir, { recursive: true, force: true })
  })
})

describe('AgentCommService — session discovery + message_agent fromSession threading', () => {
  it('lists real sessions per workspace and only master sessions for whatsapp', async () => {
    const { sessions, comm } = setup()
    const a = sessions.create('assistant', { title: 'Work' }).sessionId
    const master = sessions.create('whatsapp', { title: 'Master A' }).sessionId
    sessions.bindConversation(`whatsapp#${waMasterConversationId(master)}`, master, 'whatsapp')
    const contact = sessions.create('whatsapp', { title: 'Contact' }).sessionId
    sessions.bindConversation('whatsapp#15550000001@s.whatsapp.net', contact, 'whatsapp')
    sessions.append(master, 'user', 'hello')
    sessions.append(a, 'user', 'hi')

    const assist = await comm.listWorkspaceSessions('assistant')
    expect(assist.map((s) => s.id)).toContain(a)
    expect(assist.find((s) => s.id === a)?.messageCount).toBe(1)
    const wa = await comm.listWorkspaceSessions('whatsapp')
    expect(wa.map((s) => s.id)).toEqual([master])
    expect(wa[0]!.master).toBe(true)
    expect(wa.some((s) => s.id === contact)).toBe(false)
  })

  it('message_agent threads the trusted __sessionId as fromSession and list_workspace_sessions formats ids', async () => {
    const relay = vi.fn(async () => ({ id: 'r1', status: 'sent', response: 'ok' }))
    const listWorkspaceSessions = vi.fn(async () => [
      { id: 'ws:code-1', title: 'Alpha', createdAt: 1, updatedAt: 2, messageCount: 3, active: true }
    ])
    const tools = createAgentCommTools({ relay, recent: () => [], listWorkspaceSessions } as never)
    const messageAgent = tools.find((t) => t.name === 'message_agent')!
    const listTool = tools.find((t) => t.name === 'list_workspace_sessions')!
    await messageAgent.run(
      {
        __workspace: 'assistant',
        __taskId: 'task-1',
        __conversationId: 'ws:assistant-9',
        __sessionId: 'ws:assistant-9',
        to: 'code',
        message: 'do it',
        toSession: 'ws:code-1'
      },
      new AbortController().signal
    )
    expect(relay).toHaveBeenCalledWith(
      expect.objectContaining({ fromWorkspace: 'assistant', fromSession: 'ws:assistant-9', toWorkspace: 'code', toSession: 'ws:code-1' }),
      expect.any(AbortSignal)
    )
    const listed = await listTool.run({ workspace: 'code' }, new AbortController().signal)
    expect(listed.text).toContain('ws:code-1')
    expect(listed.text).toContain('[active]')
    expect(listed.text).toContain('Alpha')
  })
})

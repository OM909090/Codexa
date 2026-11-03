/**
 * THE AGENT'S DOOR INTO THE PHONE.
 *
 * The security property under test is impersonation. A tool that accepts
 * `workspaceId` and `agentId` as MODEL-SUPPLIED arguments is a cross-workspace
 * data-leak waiting to happen: an agent in one workspace could ring the owner and
 * be handed another workspace's context. So the schema deliberately exposes
 * neither, the orchestrator injects the turn's real identity, and these tests
 * prove a model cannot get around that by simply passing different ids.
 *
 * The second property is behavioural honesty: an agent that is refused a call is
 * told WHY and told not to retry, because a call tool that answers "no" teaches
 * the model to call again in a loop until the owner's phone rings continuously.
 */
import { describe, it, expect } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EventBus } from '../main/core/EventBus'
import { createCallTools } from '../main/agent/tools/builtin/CallTools'
import { CallRepository } from '../main/calls/CallRepository'
import { CallOrchestrator, DEFAULT_CALL_POLICY, type AgentDirectory, type CallPolicy } from '../main/calls/CallOrchestrator'
import type { DatabaseService } from '../main/core/DatabaseService'
import type { Tool } from '../main/agent/types'
import type { ResolvedAgent } from '../main/calls/CallOrchestrator'

function ddl(table: string): string {
  const SRC = readFileSync(fileURLToPath(new URL('../main/core/DatabaseService.ts', import.meta.url)), 'utf8')
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = SRC.indexOf(head)
  if (start < 0) throw new Error(`no DDL for ${table}`)
  let depth = 0
  let out = ''
  for (let i = start; i < SRC.length; i++) {
    if (SRC.startsWith('--', i)) {
      i = SRC.indexOf('\n', i)
      out += '\n'
      continue
    }
    const ch = SRC[i]!
    out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error('unterminated DDL')
}

function openDb(): DatabaseService {
  const db = new DatabaseSync(':memory:')
  for (const t of ['call_devices', 'calls', 'call_events', 'call_transcripts']) db.exec(ddl(t))
  return { raw: db } as unknown as DatabaseService
}

const AGENTS: Record<string, ResolvedAgent> = {
  code_agent: { agentId: 'code_agent', workspace: 'code', displayName: 'Code agent', availability: 'available' },
  assist_agent: { agentId: 'assist_agent', workspace: 'assistant', displayName: 'Assistant', availability: 'available' }
}

const directory: AgentDirectory = {
  resolve: (ws, id) => {
    const a = AGENTS[id]
    return a && a.workspace === ws ? a : null
  },
  availability: (_ws, id) => AGENTS[id]?.availability ?? 'unreachable',
  workspaces: () => [],
  listAgents: () => []
}

function harness(policy: Partial<CallPolicy> = {}): {
  tool: Tool
  repo: CallRepository
  bus: EventBus
} {
  const repo = new CallRepository(openDb())
  repo.upsertDevice({
    deviceId: 'dev_1',
    label: 'Om Pixel',
    platform: 'android',
    pushToken: 'fcm',
    pushTokenAt: 1,
    revokedAt: null,
    createdAt: 1,
    lastSeenAt: 1
  })
  const bus = new EventBus()
  const orch = new CallOrchestrator(bus, repo, directory, {
    async ring() {
      return true
    },
    async cancelRing() {},
    async connect() {
      return null
    }
  }, { ...DEFAULT_CALL_POLICY, ...policy })
  const [tool] = createCallTools(bus, orch)
  return { tool: tool!, repo, bus }
}

/** The injected turn context the orchestrator adds to every tool call. */
const TURN = { __workspace: 'code', __taskId: 'task_77', __sessionId: 'sess_9' }

describe('request_human_voice_call — the schema cannot express impersonation', () => {
  it('does NOT expose workspaceId or sessionId as model-supplied arguments', () => {
    // The single most important assertion in this file: if these were in the
    // schema, the model could fill them in and the orchestrator would have no way
    // to tell an injected value from an invented one.
    const { tool } = harness()
    const props = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>)
    expect(props).not.toContain('workspaceId')
    expect(props).not.toContain('sessionId')
    expect(props).not.toContain('taskId')
  })

  it('uses the INJECTED workspace even when the model invents a different one', async () => {
    const { tool, repo } = harness()
    await tool.run({ ...TURN, workspaceId: 'whatsapp', sessionId: 'forged', summary: 'Approve this?' }, new AbortController().signal)
    // The call belongs to the turn that is actually running.
    const calls = repo.listCalls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.workspace).toBe('code')
    expect(calls[0]?.sessionId).toBe('sess_9')
    expect(calls[0]?.taskId).toBe('task_77')
  })

  it('refuses when the model names an agent belonging to ANOTHER workspace', async () => {
    const { tool, repo } = harness()
    const res = await tool.run({ ...TURN, agentId: 'assist_agent', summary: 'Approve this?' }, new AbortController().signal)
    expect(res.isError).toBe(true)
    expect(repo.listCalls()).toEqual([])
  })

  it('refuses a device the model names that is not paired', async () => {
    const { tool, repo } = harness()
    const res = await tool.run({ ...TURN, deviceId: 'attacker_phone', summary: 'Approve this?' }, new AbortController().signal)
    expect(res.isError).toBe(true)
    expect(repo.listCalls()).toEqual([])
  })

  it('places the call and links it to the running task', async () => {
    const { tool, repo } = harness()
    const res = await tool.run({ ...TURN, summary: 'Approve dropping obsolete rows?' }, new AbortController().signal)
    expect(res.isError).toBeUndefined()
    const call = repo.listCalls()[0]
    expect(call?.taskId).toBe('task_77')
    expect(call?.sessionId).toBe('sess_9')
    expect(call?.direction).toBe('agent_to_user')
    expect(call?.callerType).toBe('agent')
  })

  it('tells the agent not to assume an answer', async () => {
    // The tool returns IMMEDIATELY — the phone is ringing, nobody has spoken.
    // An agent told "call placed" and nothing else will carry on as if answered.
    const { tool } = harness()
    const res = await tool.run({ ...TURN, summary: 'Approve?' }, new AbortController().signal)
    expect(res.text).toMatch(/do NOT assume an answer/i)
  })
})

describe('a refused call is explained, not just denied', () => {
  it('names quiet hours and tells the agent to carry on', async () => {
    const { tool } = harness({ quietHours: { start: 0, end: 24 } })
    const res = await tool.run({ ...TURN, summary: 'Approve?', priority: 'urgent' }, new AbortController().signal)
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/quiet hours/i)
    expect(res.text).toMatch(/do not retry/i)
  })

  it('explains that no phone is paired', async () => {
    const repo = new CallRepository(openDb())
    const bus = new EventBus()
    const orch = new CallOrchestrator(bus, repo, directory, {
      async ring() { return true },
      async cancelRing() {},
      async connect() { return null }
    }, DEFAULT_CALL_POLICY)
    const [tool] = createCallTools(bus, orch)
    const res = await tool!.run({ ...TURN, summary: 'Approve?' }, new AbortController().signal)
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/pair/i)
  })

  it('reports a disabled call policy rather than pretending to ring', async () => {
    const { tool } = harness({ agentCallsEnabled: false })
    const res = await tool.run({ ...TURN, summary: 'Approve?' }, new AbortController().signal)
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/turned off/i)
  })
})

describe('the tool owns nothing about the phone connection', () => {
  it('holds no FCM client, socket or media handle — only the orchestrator', () => {
    // The spec's design rule, asserted structurally: if a future change adds a
    // push client or socket here, an agent turn could then take delivery down
    // with it and this test is what should stop that.
    const { tool } = harness()
    const src = JSON.stringify(tool)
    expect(src).not.toMatch(/firebase|fcm|apns|pushToken|webRTCPeer|RTCPeer/i)
    // The tool's only outward dependency is the orchestrator it was built with.
    expect(tool.name).toBe('request_human_voice_call')
    // Owner surfaces (assistant/code) plus WhatsApp: any person, group, or agent
    // reaching the owner there can pull him into a call for any reason. The tool
    // never answers from anyone's words — only the owner on the phone decides.
    expect(tool.workspaces).toEqual(['assistant', 'code', 'whatsapp'])
  })

  it('is long-running and not parallel-safe — it mutates call state', async () => {
    // Two concurrent calls from one turn would fight over the concurrency limit
    // and could ring the phone twice.
    const { tool } = harness()
    expect(tool.longRunning).toBe(true)
    expect(tool.parallelSafe ?? false).toBe(false)
  })

  it('is never approval-gated itself', () => {
    // Calling a human is not a destructive action, and gating it would mean the
    // owner must approve a call just to be called — and the approval prompt is
    // exactly what a call replaces.
    const { tool } = harness()
    expect(tool.destructive).toBe(false)
  })
})
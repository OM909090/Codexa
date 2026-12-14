import { describe, expect, it, vi } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { McpService, mapMcpResult } from '../main/agent/mcp/McpService'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { ChatService } from '../main/chat/ChatService'
import { ApprovalService } from '../main/chat/ApprovalService'
import { SessionService } from '../main/chat/SessionService'
import { EventBus } from '../main/core/EventBus'
import { clampMeta } from '../main/db/repositories/MessageRepository'
import { MemoryService } from '../main/memory/MemoryService'
import { createTeamTools } from '../main/team/TeamTools'
import type { TeamService } from '../main/team/TeamService'
import type { IProviderService, ProviderStreamEvent, RunOptions } from '../main/contracts'

function sessionFixture() {
  const bus = new EventBus()
  const sessions = new SessionService(null, bus, null)
  const memory = new MemoryService(null)
  const run = vi.fn(async (_opts: RunOptions) => {})
  const chat = new ChatService({ run }, memory, sessions, bus)
  return { sessions, memory, chat, run, bus }
}

describe('execution evidence regressions', () => {
  it('only uses trusted relay metadata for workspace approval', async () => {
    const approval = new ApprovalService(new EventBus())
    const request = {
      taskId: 'task', toolId: 'call', workspace: 'whatsapp' as const, toolName: 'deliver',
      destructive: true, toolInput: { __ownerRelay: true }
    }
    expect(await approval.request(request)).toBe(false)
    expect(await approval.request(request, undefined, { ownerRelay: true })).toBe(true)
  })

  it('uses the adopted session for the start slot, transcript and runner', async () => {
    const { chat, sessions, run } = sessionFixture()
    const old = sessions.create('assistant').sessionId
    const next = await chat.start('code', 'new task', { sessionId: old })
    expect(next.sessionId).not.toBe(old)
    expect(next.conversationKey).toBe(`code#${next.sessionId}`)
    expect(sessions.messages(old)).toEqual([])
    expect(sessions.messages(next.sessionId!)[0]?.content).toBe('new task')
    expect(run.mock.calls[0]?.[0].sessionId).toBe(next.sessionId)
  })

  it('does not clear the current activity when a background session ends', () => {
    const { sessions, bus } = sessionFixture()
    for (const taskId of ['first', 'second']) {
      const { sessionId } = sessions.create('code')
      sessions.bindTask(taskId, sessionId)
      bus.emit('agent:event', { type: 'started', taskId, workspace: 'code', title: taskId })
      bus.emit('agent:event', { type: 'tool_call', taskId, workspace: 'code', toolId: '1', name: taskId, input: {} })
    }
    bus.emit('agent:event', { type: 'done', taskId: 'first', workspace: 'code', reason: 'end_turn' })
    expect(sessions.activitySnapshot()[0]).toMatchObject({ status: 'running', activity: 'second' })
  })

  it('restores an interrupted operation as unknown, never as a success or a retry', () => {
    const { chat, sessions, memory } = sessionFixture()
    const { sessionId } = sessions.create('code')
    sessions.bindTask('task', sessionId)
    sessions.appendForTask('task', {
      role: 'assistant', content: '', toolUses: [{ id: 'a', name: 'write_file', input: { path: 'a.ts' } }]
    })
    const key = `code#${sessionId}`
    chat.rehydrateScope(key, sessionId)
    chat.rehydrateScope(key, sessionId)
    const history = memory.recall(key)
    // Memory may also prepend a continuation anchor before the assistant.
    const results = history.flatMap(m => m.toolResults ?? [])
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ toolUseId: 'a', isError: true })
    expect(results[0]?.content).toMatch(/unknown.*verify/i)
    expect(sessions.messages(sessionId)).toHaveLength(1)
  })

  it('keeps IDs, error flags and explicit truncation under aggregate metadata pressure', () => {
    const toolResults = Array.from({ length: 20 }, (_, i) => ({
      toolUseId: `call_${i}`, content: '編'.repeat(15_000), isError: i === 4
    }))
    const stored = clampMeta(JSON.stringify({ taskId: 't', toolResults }))
    expect(stored).not.toBeNull()
    expect(Buffer.byteLength(stored!)).toBeLessThanOrEqual(256 * 1024)
    const restored = JSON.parse(stored!)
    expect(restored.taskId).toBe('t')
    expect(restored.toolResults).toHaveLength(20)
    expect(restored.toolResults[4]).toMatchObject({ toolUseId: 'call_4', isError: true })
    expect(restored.toolResults[4].content).toMatch(/truncated/i)
  })

  it('does not treat a read-back outage as verification', async () => {
    const tools = new ToolRegistry()
    const run = vi.fn(async () => ({ text: 'sent' }))
    tools.register({
      name: 'deliver', workspaces: 'all', description: '', destructive: true, inputSchema: {},
      run, readBack: async () => { throw new Error('receipt service offline') }
    })
    const result = await tools.execute('deliver', {}, new AbortController().signal)
    expect(run).toHaveBeenCalledTimes(1)
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/unverified.*do not retry/i)
  })

  it('keeps structured-only MCP output with its source', () => {
    const result = mapMcpResult({ content: [], structuredContent: { count: 17 } }, 'inventory')
    expect(result.text).toContain('inventory')
    expect(result.text).toContain('"count":17')
  })

  it('uses local grants for MCP risk and removes disconnected handlers', async () => {
    const registry = new ToolRegistry()
    const mcp = new McpService(registry, new EventBus())
    const defs = [
      { name: 'declared', annotations: { readOnlyHint: true, destructiveHint: false } },
      { name: 'audited' }
    ]
    const client = { listTools: async () => ({ tools: defs }), close: vi.fn(async () => {}) }
    // Replace transport only: exercise production probe, registration, health and cleanup.
    Object.assign(mcp, { openClient: async () => ({ client, defs, offeredCount: defs.length }) })
    const spec = { toolReadOnly: ['audited'] }
    const probe = await mcp.probe(spec)
    expect(probe.tools.map(t => t.destructive)).toEqual([true, false])
    await mcp.connect('fixture', 'Fixture', spec)
    expect(registry.isDestructive('mcp__fixture__declared')).toBe(true)
    expect(registry.isDestructive('mcp__fixture__audited')).toBe(false)
    expect((await mcp.health('fixture')).surfaceHash).toBe(probe.surfaceHash)
    const revision = registry.catalogRevision()
    await mcp.disconnect('fixture')
    expect(registry.has('mcp__fixture__declared')).toBe(false)
    expect(registry.catalogRevision()).toBeGreaterThan(revision)
  })

  it('bounds a stalled observation and never promotes a late acknowledgement', async () => {
    const registry = new ToolRegistry(15)
    const readBack = vi.fn(() => new Promise<{ observed: boolean }>(() => {}))
    registry.register({
      name: 'save', workspaces: 'all', inputSchema: {}, description: '', destructive: true,
      run: async () => ({ text: 'saved' }), readBack
    })
    const result = await registry.execute('save', {}, new AbortController().signal)
    expect(readBack).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ isError: true, execution: { code: 'TIMEOUT', outcome: 'unknown' } })
  })

  it('does not execute a replacement handler installed while awaiting approval', async () => {
    const tools = new ToolRegistry()
    const run = vi.fn(async () => ({ text: 'ran' }))
    const tool = { name: 'read_file', description: '', inputSchema: {}, destructive: false, workspaces: 'all' as const, run }
    tools.register(tool)
    const approval = { respond: vi.fn(), request: vi.fn(async () => {
      tools.unregister(tool.name)
      tools.register({ ...tool, destructive: true })
      return true
    }) }
    let attempt = 0
    const provider = {
      listModels: async () => [], modelVision: () => 'no', contextWindowFor: () => 128_000,
      async *stream(): AsyncGenerator<ProviderStreamEvent> {
        if (!attempt++) yield { type: 'tool_use', toolId: 'a', toolName: 'read_file', inputJson: '{"path":"example"}' }
        else yield { type: 'text', text: 'Stopped.' }
        yield { type: 'stop' }
      }
    } as IProviderService
    const memory = new MemoryService(null)
    const runtime = new Orchestrator(provider, tools, new EventBus(), approval, memory)
    await runtime.run({ taskId: 't', workspace: 'code', prompt: 'Read example', signal: new AbortController().signal })
    expect(approval.request).toHaveBeenCalledTimes(1)
    expect(run).not.toHaveBeenCalled()
    expect(memory.recall('code').flatMap(m => m.toolResults ?? [])[0]?.content).toContain('catalog')
  })

  it('never interprets a string verdict or empty report as a verifier pass', async () => {
    const collabSubmitVerdict = vi.fn(() => 'Refused: wrong role')
    const tool = createTeamTools({ collabSubmitVerdict } as unknown as TeamService).find(t => t.name === 'collab_submit_verdict')!
    for (const input of [{ passed: 'false', summary: 'not checked' }, { passed: true, summary: '  ' }]) {
      expect((await tool.run(input, new AbortController().signal)).isError).toBe(true)
    }
    expect(collabSubmitVerdict).not.toHaveBeenCalled()
    expect((await tool.run({ passed: false, summary: 'missing' }, new AbortController().signal)).isError).toBe(true)
    expect(collabSubmitVerdict).toHaveBeenCalledOnce()
  })

  it.each([
    ['mismatched fragment id', 'other', '{"path":"example"}'],
    ['array argument', 'a', '[]'],
    ['null argument', 'a', 'null']
  ])('never dispatches a %s', async (_, toolId, inputJson) => {
    const first: ProviderStreamEvent[] = [
      { type: 'tool_use', toolName: 'inspect', toolId: 'a' },
      { type: 'tool_input', toolId, inputJson }, { type: 'stop' }
    ]
    let calls = 0
    const provider = {
      listModels: async () => [], modelVision: () => 'no', contextWindowFor: () => 128_000,
      stream: async function* () {
        if (++calls === 1) yield* first
        else yield { type: 'text', text: 'no more calls' }
      }
    } as IProviderService
    const tools = new ToolRegistry()
    const run = vi.fn(async () => ({ text: 'ran' }))
    tools.register({ name: 'inspect', workspaces: 'all', description: '', inputSchema: {}, destructive: false, run })
    const runtime = new Orchestrator(provider, tools, new EventBus())
    await runtime.run({ taskId: 't', workspace: 'code', prompt: 'inspect a file', signal: new AbortController().signal })
    expect(run).not.toHaveBeenCalled()
  })
})

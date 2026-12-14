import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@shared/types'
import { BATCH_READS, CODE_BATCH, batchDefinition, runCodeBatch } from '../main/agent/codeMode'
import { Orchestrator } from '../main/agent/Orchestrator'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { createFileTools } from '../main/agent/tools/builtin/FileTools'
import { createSearchTools } from '../main/agent/tools/builtin/SearchTools'
import { EventBus } from '../main/core/EventBus'
import { MemoryService } from '../main/memory/MemoryService'
import { sanitizeWireToolSchema } from '../main/provider/gateway'
import { estimateMessageTokens, estimateToolTokens } from '../main/provider/TokenService'
import type { IProviderService, ProviderStreamEvent } from '../main/contracts'

const operations = [
  { tool: 'list_dir' },
  { tool: 'read_file', path: 'app.ts' },
  { tool: 'search_files', query: 'greeting', mode: 'content' }
]

async function exercise(mode: 'sequential' | 'parallel' | 'batch' | 'denied' | 'disabled') {
  const root = mkdtempSync(join(tmpdir(), 'codexa-reads-'))
  try {
    writeFileSync(join(root, 'app.ts'), 'export const greeting = "hello"')
    writeFileSync(join(root, 'view.ts'), 'import { greeting } from "./app"')
    const registry = new ToolRegistry()
    registry.registerAll([...createFileTools(() => root), ...createSearchTools(() => root)])
    const execute = vi.spyOn(registry, 'execute')
    const memory = new MemoryService(null)
    const budget: number[] = []
    const payloads: number[] = []
    const offered: boolean[] = []
    const singles = operations.map(({ tool, ...args }) => ({ name: tool, input: args }))
    const responses = mode === 'sequential' ? singles.map(op => [op]) :
      mode === 'parallel' ? [singles] : [[{ name: CODE_BATCH, input: { operations } }]]
    const provider = {
      listModels: async () => [], modelVision: () => 'no', contextWindowFor: () => 128_000,
      async *stream(messages: ChatMessage[], tools: unknown[]): AsyncGenerator<ProviderStreamEvent> {
        const turn = budget.length
        budget.push(messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0) + estimateToolTokens(tools))
        payloads.push(Buffer.byteLength(JSON.stringify({ messages, tools })))
        offered.push(tools.includes(batchDefinition))
        const calls = responses[turn]
        if (!calls) yield { type: 'text', text: 'Finished inspection.' }
        else for (const [i, op] of calls.entries()) {
          yield { type: 'tool_use', toolId: `call_${turn}_${i}`, toolName: op.name, inputJson: JSON.stringify(op.input) }
        }
        yield { type: 'stop' }
      }
    } as IProviderService
    const approval = { respond: vi.fn(), request: vi.fn(async ({ toolName }) => mode !== 'denied' || toolName !== 'read_file') }
    const runtime = new Orchestrator(provider, registry, new EventBus(), approval, memory)
    const start = performance.now()
    await runtime.run({
      workspace: 'code', taskId: 'inspect', prompt: 'Inspect the project tree, app.ts and references to greeting.',
      signal: new AbortController().signal, codeMode: mode === 'batch' || mode === 'denied'
    })
    const results = memory.recall('code').flatMap(m => m.toolResults ?? [])
    return {
      metrics: {
        requests: budget.length, estimatedInput: budget.reduce((a, b) => a + b, 0),
        inputBytes: payloads.reduce((a, b) => a + b, 0), resultBytes: Buffer.byteLength(JSON.stringify(results)),
        elapsedMs: Math.round(performance.now() - start)
      },
      results, offered, calls: execute.mock.calls.map(([name]) => name),
      approvals: approval.request.mock.calls.map(([request]) => request.toolName)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('Code Mode: declarative composition through normal tool dispatch', () => {
  it('keeps the operation enum visible after provider schema normalization', () => {
    const wire = sanitizeWireToolSchema(batchDefinition.function.parameters)
    expect(wire).toMatchObject({ properties: { operations: { items: { properties: { tool: { enum: BATCH_READS } } } } } })
  })

  it('compares equivalent sequential, parallel and composed inspections on real files', async () => {
    const sequential = await exercise('sequential')
    const parallel = await exercise('parallel')
    const batch = await exercise('batch')
    expect(batch.offered[0]).toBe(true)
    expect(batch.calls).toEqual(BATCH_READS)
    expect(batch.results).toHaveLength(1)
    expect(batch.results[0]?.execution?.outcome).toBe('reported')
    const results = JSON.parse(batch.results[0]!.content).results
    expect(results.map((r: { output: string }) => r.output)).toEqual(sequential.results.map(r => r.content))
    expect(parallel.results.map(r => r.content)).toEqual(sequential.results.map(r => r.content))
    expect(results[2].output).toContain('view.ts')
    expect(batch.metrics.requests).toBe(2)
    expect(parallel.metrics.requests).toBe(2)
    expect(sequential.metrics.requests).toBe(4)
    console.info('Code Mode fixture', JSON.stringify({
      sequential: sequential.metrics, parallel: parallel.metrics, batch: batch.metrics,
      batchSchemaEstimate: estimateToolTokens([batchDefinition])
    }))
  })

  it('runs approval per operation and reports partial failure in order', async () => {
    const batch = await exercise('denied')
    expect(batch.approvals).toEqual([CODE_BATCH, ...BATCH_READS])
    expect(batch.calls).toEqual(['list_dir', 'search_files'])
    expect(batch.results[0]?.isError).toBe(true)
    const results = JSON.parse(batch.results[0]!.content).results
    expect(results.map((r: { status: string }) => r.status)).toEqual(['ok', 'error', 'ok'])
  })

  it('cannot invoke a hidden batch when the toggle is off', async () => {
    const disabled = await exercise('disabled')
    expect(disabled.offered).not.toContain(true)
    expect(disabled.calls).toHaveLength(0)
    expect(disabled.results[0]?.isError).toBe(true)
  })

  it('validates the whole plan before any operation', async () => {
    const dispatch = vi.fn(async () => ({ text: '' }))
    for (const op of [{ tool: 'write_file' }, { tool: 'read_file' }, { tool: 'list_dir', extra: true }, { tool: CODE_BATCH }]) {
      const result = await runCodeBatch('a', { operations: [operations[0], op] }, new AbortController().signal, dispatch)
      expect(result.isError).toBe(true)
    }
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('cancels a pending read, accounts for remaining operations, and bounds output', async () => {
    const controller = new AbortController()
    const result = await runCodeBatch('x', { operations }, controller.signal, async id => {
      if (id === 'x:1') return { text: 'a'.repeat(100_000) }
      controller.abort()
      return new Promise<never>(() => {})
    })
    expect(result.text.length).toBeLessThan(17_000)
    expect(JSON.parse(result.text).results).toMatchObject([
      { status: 'ok', truncated: true }, { status: 'cancelled' }, { status: 'skipped' }
    ])
  })
})

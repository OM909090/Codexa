import { describe, expect, it, vi } from 'vitest'
import { SubAgentService } from '../main/agent/SubAgentService'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService, IToolRegistry } from '../main/contracts'
import type { AppError, ChatMessage } from '@shared/types'

function limits(maxSteps = 4) {
  return {
    subAgentMaxParallel: 4,
    subAgentMaxSteps: maxSteps,
    subAgentInterventionMs: 10,
    subAgentTokenBudget: 1_000_000
  }
}

function tools(): IToolRegistry {
  return {
    listFor: () => [{ type: 'function', function: { name: 'read_file', description: 'read', parameters: {} } }],
    has: () => true,
    execute: async () => ({ text: 'ok' })
  }
}

describe('SubAgentService safety', () => {
  it('fails a dependency cycle instead of force-running it out of order', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'text' as const, text: 'should not run' }
      yield { type: 'stop' as const }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as IProviderService
    const service = new SubAgentService(provider, tools(), new EventBus(), () => '/tmp', undefined, undefined, undefined, () => limits())

    const batch = await service.spawnBatchDetailed(
      'parent',
      'code',
      [
        { id: 'a', role: 'A', task: 'first', dependsOn: ['b'] },
        { id: 'b', role: 'B', task: 'second', dependsOn: ['a'] }
      ],
      new AbortController().signal
    )

    expect(stream).not.toHaveBeenCalled()
    expect(batch.results.every((result) => result.status === 'failed')).toBe(true)
    expect(batch.results[0]?.error).toContain('dependency')
  })

  it('fails a node with an unknown dependency instead of ignoring the typo', async () => {
    const stream = vi.fn(async function* () {
      yield { type: 'stop' as const }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as IProviderService
    const service = new SubAgentService(provider, tools(), new EventBus(), () => '/tmp', undefined, undefined, undefined, () => limits())

    const batch = await service.spawnBatchDetailed(
      'parent',
      'code',
      [{ id: 'a', role: 'A', task: 'first', dependsOn: ['missing'] }],
      new AbortController().signal
    )

    expect(stream).not.toHaveBeenCalled()
    expect(batch.results[0]?.status).toBe('failed')
    expect(batch.results[0]?.error).toContain('missing')
  })

  it('reports step exhaustion as failed partial work, never completed', async () => {
    const provider = {
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000,
      stream: async function* () {
        yield { type: 'tool_use' as const, toolId: 't1', toolName: 'read_file' }
        yield { type: 'tool_input' as const, toolId: 't1', inputJson: '{"path":"a.ts"}' }
        yield { type: 'stop' as const }
      }
    } as IProviderService
    const service = new SubAgentService(provider, tools(), new EventBus(), () => '/tmp', undefined, undefined, undefined, () => limits(1))

    const batch = await service.spawnBatchDetailed(
      'parent',
      'code',
      [{ id: 'a', role: 'A', task: 'never-ending task' }],
      new AbortController().signal
    )

    expect(batch.results[0]?.status).toBe('failed')
    expect(batch.results[0]?.error).toContain('step limit')
  })

  it('forwards tool-result images into the next provider turn', async () => {
    const image = 'data:image/png;base64,SHOT'
    let followUp: ChatMessage[] | undefined
    let turn = 0
    const stream = vi.fn(async function* (messages: ChatMessage[]) {
      turn++
      if (turn === 1) {
        yield { type: 'tool_use' as const, toolId: 'shot-1', toolName: 'desktop_screenshot' }
        yield { type: 'tool_input' as const, toolId: 'shot-1', inputJson: '{}' }
        yield { type: 'stop' as const }
        return
      }
      followUp = structuredClone(messages)
      yield { type: 'text' as const, text: 'Screenshot reviewed.' }
      yield { type: 'stop' as const }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'yes' as const,
      contextWindowFor: () => 128_000
    } as IProviderService
    const execute = vi.fn(async () => ({ text: 'captured', images: [image] }))
    const registry: IToolRegistry = {
      listFor: () => [{ type: 'function', function: { name: 'desktop_screenshot', description: 'capture', parameters: {} } }],
      has: () => true,
      execute
    }
    const service = new SubAgentService(provider, registry, new EventBus(), () => '/tmp', undefined, undefined, undefined, () => limits())

    const batch = await service.spawnBatchDetailed(
      'parent',
      'code',
      [{ id: 'a', role: 'A', task: 'inspect the screenshot' }],
      new AbortController().signal
    )

    expect(batch.results[0]?.status).toBe('completed')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(followUp?.at(-1)?.toolResults?.[0]?.images).toEqual([image])
  })

  // ── §2.17 / Property 14 — parent audits + acts on failed subagents ──────────
  // When a subagent ends `failed` the parent must AUDIT the batch and ACT:
  // either re-dispatch the failed node (it runs again) or, if it stays failed,
  // escalate loudly via the error contract (`app:error` code
  // 'subagent.batch_failed'). Today `supervise()` only appends a warning
  // string — no re-dispatch, no `reportError` — so these fail pre-fix.

  it('re-dispatches a failed subagent that then succeeds on retry (no escalation)', async () => {
    // First turn errors → the subagent fails; the retry turn succeeds. A
    // stateful mock distinguishes the original dispatch from the re-dispatch.
    let calls = 0
    const stream = vi.fn(async function* () {
      calls++
      if (calls === 1) {
        yield { type: 'error' as const, message: 'transient failure' }
      } else {
        yield { type: 'text' as const, text: 'recovered on retry' }
        yield { type: 'stop' as const }
      }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as IProviderService
    const bus = new EventBus()
    const escalations: AppError[] = []
    bus.on('app:error', (e) => escalations.push(e as AppError))
    const service = new SubAgentService(provider, tools(), bus, () => '/tmp', undefined, undefined, undefined, () => limits())

    const batch = await service.spawnBatchDetailed(
      'parent',
      'code',
      [{ id: 'a', role: 'A', task: 'do the thing' }],
      new AbortController().signal
    )

    // Parent AUDITED + RE-DISPATCHED: the node ran again and flipped to completed.
    expect(stream.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(batch.results[0]?.status).toBe('completed')
    // A successful re-dispatch must NOT escalate.
    expect(escalations.some((e) => e.code === 'subagent.batch_failed')).toBe(false)
  })

  it('escalates loudly (subagent.batch_failed) when a subagent keeps failing after the bounded retry', async () => {
    // Every turn errors → the retry is exhausted → the parent escalates.
    const stream = vi.fn(async function* () {
      yield { type: 'error' as const, message: 'permanent failure' }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as IProviderService
    const bus = new EventBus()
    const escalations: AppError[] = []
    bus.on('app:error', (e) => escalations.push(e as AppError))
    const service = new SubAgentService(provider, tools(), bus, () => '/tmp', undefined, undefined, undefined, () => limits())

    const batch = await service.spawnBatchDetailed(
      'parent',
      'code',
      [{ id: 'a', role: 'A', task: 'always fails' }],
      new AbortController().signal
    )

    // Bounded retry exhausted → still failed → loud escalation over the error contract.
    expect(batch.results[0]?.status).toBe('failed')
    const escalation = escalations.find((e) => e.code === 'subagent.batch_failed')
    expect(escalation).toBeDefined()
    expect(escalation?.source).toBe('subagent')
    expect(escalation?.severity).toBe('warning')
    // The node was re-dispatched at least once before escalating.
    expect(stream.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

// ── Property 15 (Preservation) — the ¬C(X) counterpart to Property 14 ────────
// A batch in which every subagent COMPLETES must leave the audit/retry loop
// (task 5.2) completely inert: no re-dispatch, no `subagent.batch_failed`
// escalation. This sits beside the Property 14 tests above so the failure path
// (audit acts) and the success path (audit is a no-op) are pinned together.
//
// **Validates: Requirements 3.10, 3.16**  **Properties: 15**
describe('SubAgentService — Property 15 preservation: all-completed batch → audit is inert', () => {
  it('an all-completing dependency chain never re-dispatches and never escalates', async () => {
    // Each subagent completes in one turn (text + stop, no tool calls).
    const stream = vi.fn(async function* () {
      yield { type: 'text' as const, text: 'done' }
      yield { type: 'stop' as const }
    })
    const provider = {
      stream,
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000
    } as IProviderService
    const bus = new EventBus()
    const escalations: AppError[] = []
    bus.on('app:error', (e) => escalations.push(e as AppError))
    const service = new SubAgentService(provider, tools(), bus, () => '/tmp', undefined, undefined, undefined, () => limits())

    const batch = await service.spawnBatchDetailed(
      'parent',
      'code',
      [
        { id: 'a', role: 'A', task: 'first' },
        { id: 'b', role: 'B', task: 'second', dependsOn: ['a'] },
        { id: 'c', role: 'C', task: 'third', dependsOn: ['a', 'b'] }
      ],
      new AbortController().signal
    )

    // Every node completed …
    expect(batch.results.every((r) => r.status === 'completed')).toBe(true)
    // … the 5.2 audit/retry loop is INERT: exactly one dispatch per node (3),
    //    no re-dispatch …
    expect(stream.mock.calls.length).toBe(3)
    // … and no loud escalation over the error contract.
    expect(escalations.some((e) => e.code === 'subagent.batch_failed')).toBe(false)
    // The aggregate still reports all-completed.
    expect(batch.text).toContain('3 completed, 0 failed')
  })
})

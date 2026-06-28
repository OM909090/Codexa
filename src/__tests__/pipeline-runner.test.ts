import { describe, it, expect } from 'vitest'
import { PipelineRunner } from '../main/agent/core/PipelineRunner'
import { BUILTIN_PIPELINES } from '../main/agent/core/BuiltinPipelines'
import type { SubAgentManager, SubAgentResult } from '../main/agent/core/SubAgentManager'
import type { AgentEvent, EventScope } from '@shared/types'

describe('PipelineRunner', () => {
  it('exposes the web-saas-v1 pipeline with all 10 stages', () => {
    const pipeline = BUILTIN_PIPELINES.find((p) => p.id === 'web-saas-v1')
    expect(pipeline).toBeDefined()
    const stages = pipeline!.stages.map((s) => s.id)
    expect(stages).toEqual(['architect', 'db', 'auth', 'api', 'billing', 'ui', 'tests', 'review', 'qa', 'deploy'])
  })

  it('runs stages topologically and emits pipeline events', async () => {
    const fakeManager = makeFakeManager(['stage 1 done', 'stage 2 done', 'stage 3 done'])
    const events: AgentEvent[] = []
    const scope: EventScope = { workspace: 'code', sessionId: 'ws:code' }
    const runner = new PipelineRunner(fakeManager as never, null, (e) => events.push(e), scope, '/tmp')
    runner.run({
      id: 'test',
      name: 'test',
      description: '',
      stages: [
        { id: 'a', name: 'A', role: 'coder', dependsOn: [], taskTemplate: '{brief}' },
        { id: 'b', name: 'B', role: 'coder', dependsOn: ['a'], taskTemplate: '{prior}' },
        { id: 'c', name: 'C', role: 'coder', dependsOn: ['b'], taskTemplate: '{prior}' }
      ]
    }, 'brief', 'task-1')

    // wait until the runner reports done
    await waitFor(() => events.some((e) => e.type === 'pipeline' && (e as { status: string }).status === 'done'), 2000)

    const stageStarted = events.filter((e) => e.type === 'pipeline' && (e as { status: string }).status === 'stage_started')
    const stageDone = events.filter((e) => e.type === 'pipeline' && (e as { status: string }).status === 'stage_done')
    expect(stageStarted).toHaveLength(3)
    expect(stageDone).toHaveLength(3)
    // ordering: a, b, c
    const order = stageStarted.map((e) => (e as { stageId?: string }).stageId)
    expect(order).toEqual(['a', 'b', 'c'])
  })

  it('retries a failing stage and gives up after maxRetries', async () => {
    const fakeManager = makeFakeManager([], new Error('boom'))
    const events: AgentEvent[] = []
    const scope: EventScope = { workspace: 'code', sessionId: 'ws:code' }
    const runner = new PipelineRunner(fakeManager as never, null, (e) => events.push(e), scope, '/tmp')
    void runner.run({
      id: 'test',
      name: 'test',
      description: '',
      stages: [{ id: 'a', name: 'A', role: 'coder', dependsOn: [], taskTemplate: '{brief}', maxRetries: 1 }]
    }, 'brief', 'task-1')
    await waitFor(() => events.some((e) => e.type === 'pipeline' && (e as { status: string }).status === 'failed'), 2000)
    const failed = events.find((e) => e.type === 'pipeline' && (e as { status: string }).status === 'failed')
    expect(failed).toBeDefined()
  })
})

function makeFakeManager(successResults: string[], failure?: Error): Partial<SubAgentManager> {
  let calls = 0
  return {
    async spawn(): Promise<SubAgentResult> {
      calls++
      if (failure) return { agentId: 'x', role: 'coder', success: false, result: '', error: failure.message, steps: 0 }
      const idx = Math.min(calls - 1, successResults.length - 1)
      return { agentId: 'x', role: 'coder', success: true, result: successResults[idx] ?? 'ok', steps: 1 }
    }
  }
}

async function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now()
  while (!pred() && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 10))
  }
  if (!pred()) throw new Error('Timed out waiting for condition')
}

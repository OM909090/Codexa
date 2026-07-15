/**
 * Property 3 — Bug Condition (EXPLORATION test, task 2.1).
 *
 * Tool failures are distinctly surfaced (bugfix.md §1.2 / §2.2).
 *
 * ┌─ WHY THIS TEST FAILS TODAY (that failure is the SUCCESS condition) ───────┐
 * │ When a tool returns `{ isError: true }`, `Orchestrator.handleToolCall`     │
 * │ emits ONLY an inline `agent:event` of type `tool_result` with             │
 * │ `isError: true`. The orchestrator's `emit()` funnels everything onto the   │
 * │ single `agent:event` bus key — there is NO distinct `tool:failed` bus      │
 * │ event. So a tool failure is indistinguishable from a success on any view   │
 * │ other than the originating timeline (defect 1.2).                          │
 * │                                                                            │
 * │ This test asserts the DESIRED behavior (Property 3): a typed `tool:failed` │
 * │ event on the bus (shape = `ToolFailure`) IN ADDITION to the inline row.    │
 * │ It FAILS today because no such event is ever emitted. Task 2.3 adds the    │
 * │ emit; task 2.5 re-runs THIS SAME test and it flips to passing. Do NOT      │
 * │ touch product code to make it pass here.                                   │
 * └────────────────────────────────────────────────────────────────────────────┘
 *
 * Validates: Requirements 2.2, 2.1
 */
import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'
import type { AgentEvent, ToolFailure } from '@shared/types'

/**
 * A provider that replays a distinct scripted turn on each `stream()` call:
 * turn 0 requests `failing_tool`, turn 1 ends the run cleanly.
 */
function scriptedProvider(turns: ProviderStreamEvent[][]): IProviderService {
  let idx = 0
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: (): AsyncIterable<ProviderStreamEvent> => {
      const seq = turns[idx] ?? [{ type: 'stop' as const }]
      idx += 1
      return (async function* () {
        for (const e of seq) yield e
      })()
    }
  } as IProviderService
}

/** A tool registry whose one tool always fails with `isError: true`. */
function failingToolRegistry(): IToolRegistry {
  return {
    listFor: () => [{ type: 'function', function: { name: 'failing_tool', description: 'always fails', parameters: {} } }],
    has: (name: string) => name === 'failing_tool',
    execute: async () => ({ text: 'boom: the tool failed deliberately', isError: true })
  }
}

describe('Orchestrator tool-failure surfacing (Property 3 — bug condition, expected to FAIL today)', () => {
  it('emits a distinct tool:failed bus event alongside the inline tool_result row', async () => {
    const bus = new EventBus()
    const agentEvents: AgentEvent[] = []
    const toolFailures: ToolFailure[] = []
    bus.on('agent:event', (e: unknown) => agentEvents.push(e as AgentEvent))
    bus.on('tool:failed', (f: unknown) => toolFailures.push(f as ToolFailure))

    const provider = scriptedProvider([
      // Turn 0: the model calls the failing tool.
      [
        { type: 'tool_use', toolId: 'call_1', toolName: 'failing_tool' },
        { type: 'tool_input', toolId: 'call_1', inputJson: '{}' },
        { type: 'stop' }
      ],
      // Turn 1: the model finishes (no more tool calls).
      [{ type: 'text', text: 'done' }, { type: 'stop' }]
    ])

    const orch = new Orchestrator(provider, failingToolRegistry(), bus)
    await orch.run({ taskId: 't1', workspace: 'assistant', prompt: 'go', signal: new AbortController().signal })

    // Current-behavior anchor (PASSES today): the failure DOES appear as an
    // inline `tool_result` row with isError — this is the ONLY signal today.
    const inlineErrorRow = agentEvents.find(
      (e): e is Extract<AgentEvent, { type: 'tool_result' }> => e.type === 'tool_result' && e.isError === true
    )
    expect(inlineErrorRow).toBeDefined()
    expect(inlineErrorRow?.toolId).toBe('call_1')

    // DESIRED (fixed) behavior — Property 3. FAILS today: no `tool:failed`
    // event is ever emitted, so this array is empty. Counterexample: the only
    // signal is the inline tool_result row above; the global tool:failed
    // channel receives nothing.
    expect(toolFailures).toHaveLength(1)
    const failure = toolFailures[0]!
    expect(failure.taskId).toBe('t1')
    expect(failure.workspace).toBe('assistant')
    expect(failure.toolId).toBe('call_1')
    expect(failure.name).toBe('failing_tool')
    expect(typeof failure.message).toBe('string')
    expect(typeof failure.at).toBe('number')
  })
})

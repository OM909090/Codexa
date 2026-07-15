/**
 * Property 1 — Bug Condition (EXPLORATION test, task 2.1).
 *
 * Extended abnormal-stop reason taxonomy (bugfix.md §1.4 / §2.4).
 *
 * ┌─ WHY THESE TESTS FAIL TODAY (that failure is the SUCCESS condition) ──────┐
 * │ The `AgentEvent 'done'` union already carries the extended reasons        │
 * │ (`context_exhausted | rate_limited | tool_failure | model_error |         │
 * │  crashed`) — task 1.1 widened the *type*. But `Orchestrator.run` still    │
 * │ funnels EVERY stop through `doneWith(reason: EpisodeOutcome)`, the narrow │
 * │ legacy set (`end_turn | cancelled | error | max_steps`). So:              │
 * │   • a provider stream `error` (rate-limit / model error) → `'error'`      │
 * │   • the token/context budget stop                        → `'max_steps'`  │
 * │   • a thrown exception in the run loop                    → `'error'`      │
 * │ Every distinct abnormal cause collapses to a generic reason. These tests  │
 * │ assert the DESIRED specific reason, so each FAILS on the unfixed code —   │
 * │ confirming defect 1.4. Task 2.2 sets the specific reasons; task 2.5       │
 * │ re-runs THESE SAME tests and they flip to passing. Do NOT touch product   │
 * │ code to make them pass here.                                              │
 * └───────────────────────────────────────────────────────────────────────────┘
 *
 * Validates: Requirements 2.4, 2.1
 */
import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'
import type { AgentEvent } from '@shared/types'

type DoneEvent = Extract<AgentEvent, { type: 'done' }>

/** A provider whose single streamed turn replays `events`, then ends. */
function providerFor(events: ProviderStreamEvent[]): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      for (const e of events) yield e
    }
  } as IProviderService
}

/** A tool registry that offers/executes nothing — the stop paths under test
 *  return before any tool is dispatched. */
function noTools(): IToolRegistry {
  return { listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }
}

/** Run one Orchestrator task to completion and return every `agent:event`. */
async function runTask(provider: IProviderService, tools: IToolRegistry = noTools()): Promise<AgentEvent[]> {
  const bus = new EventBus()
  const events: AgentEvent[] = []
  bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
  const orch = new Orchestrator(provider, tools, bus)
  await orch.run({ taskId: 't1', workspace: 'assistant', prompt: 'hi', signal: new AbortController().signal })
  return events
}

/** Extract the terminal `done` reason from a captured event stream. */
function doneReason(events: AgentEvent[]): DoneEvent['reason'] | undefined {
  return (events.find((e) => e.type === 'done') as DoneEvent | undefined)?.reason
}

describe('Orchestrator abnormal-stop taxonomy (Property 1 — bug condition, expected to FAIL today)', () => {
  it('classifies a rate-limit provider stream error as done.reason = "rate_limited"', async () => {
    // A provider stream `error` whose message is a classic HTTP 429 / rate-limit.
    const events = await runTask(
      providerFor([{ type: 'error', message: 'HTTP 429 Too Many Requests: rate limit exceeded, retry later' }])
    )

    // DESIRED (fixed) behavior. FAILS today — the Orchestrator collapses every
    // provider stream error to the generic 'error'. Counterexample: the actual
    // reason emitted is 'error'.
    expect(doneReason(events)).toBe('rate_limited')
  })

  it('classifies a generic provider stream error as done.reason = "model_error"', async () => {
    const events = await runTask(
      providerFor([{ type: 'error', message: 'Internal server error (500) from upstream model' }])
    )

    // DESIRED (fixed) behavior. FAILS today — actual reason emitted is 'error'.
    expect(doneReason(events)).toBe('model_error')
  })

  it('classifies a token/context-budget stop as done.reason = "context_exhausted"', async () => {
    // One turn that reports usage far above the run's hard token budget
    // (DEFAULT_MAX_TOKENS = 2_000_000) AND requests a tool, so the run hits the
    // pre-tool budget check and stops.
    const events = await runTask(
      providerFor([
        { type: 'usage', usage: { inputTokens: 2_500_000, outputTokens: 0 } },
        { type: 'tool_use', toolId: 'call_1', toolName: 'read_file' },
        { type: 'tool_input', toolId: 'call_1', inputJson: '{"path":"a.ts"}' },
        { type: 'stop' }
      ])
    )

    // DESIRED (fixed) behavior. FAILS today — a budget stop collapses to the
    // generic 'max_steps'. Counterexample: the actual reason emitted is
    // 'max_steps'.
    expect(doneReason(events)).toBe('context_exhausted')
  })

  it('classifies a thrown run-loop exception as done.reason = "crashed"', async () => {
    // A provider whose stream throws — an unexpected crash inside the run loop.
    const crashing = {
      listModels: async () => [],
      modelVision: () => 'no' as const,
      contextWindowFor: () => 128_000,
      stream: async function* (): AsyncGenerator<ProviderStreamEvent> {
        throw new Error('unexpected boom while streaming')
      }
    } as IProviderService

    const events = await runTask(crashing)

    // DESIRED (fixed) behavior. FAILS today — a caught run-loop exception
    // collapses to the generic 'error'. Counterexample: the actual reason
    // emitted is 'error'.
    expect(doneReason(events)).toBe('crashed')
  })
})

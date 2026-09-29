import { describe, expect, it } from 'vitest'
import { Orchestrator } from '../main/agent/Orchestrator'
import { EventBus } from '../main/core/EventBus'
import type { IProviderService, IToolRegistry, ProviderStreamEvent } from '../main/contracts'
import type { AgentEvent } from '@shared/types'

/**
 * A TURN THAT PRODUCED NOTHING IS NOT A COMPLETED TURN
 * ────────────────────────────────────────────────────
 * The run loop ended a step with:
 *
 *     if (calls.length === 0) return 'end_turn'   // (only step 0 was guarded)
 *
 * `end_turn` is the SUCCESS reason. So a turn with no tool call and no visible
 * answer — an empty/dropped completion, a gateway returning an empty `choices`
 * array, or a thinking model that emitted only a thinking block — was reported
 * as a successfully completed task. On any step AFTER the first this passed
 * straight through, so an intermittent empty reply mid-task (a proxy dropping a
 * response) silently ended a long run: the "auto-stopped mid-work" symptom.
 *
 * The discriminator is VISIBLE TEXT, not the step index: a real completion
 * always carries a final answer. A no-tool / no-text turn is treated as a STALL
 * — re-requested in place a bounded number of times (transient drops clear and
 * the agent keeps going), and only a PERSISTENT empty stops, with a clear
 * terminal error rather than a false `end_turn`.
 *
 * Separately, exhausting the step ceiling returned `'max_steps'` and emitted
 * NOTHING into the timeline, so a run cut off mid-task looked identical to one
 * that finished — even though the ceiling is a setting the user can raise.
 */

type DoneEvent = Extract<AgentEvent, { type: 'done' }>

function providerFor(perTurn: ProviderStreamEvent[]): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      for (const e of perTurn) yield e
    }
  } as IProviderService
}

function noTools(): IToolRegistry {
  return { listFor: () => [], has: () => false, execute: async () => ({ text: '' }) }
}

async function runTask(
  provider: IProviderService,
  opts: { tools?: IToolRegistry; maxSteps?: number } = {}
): Promise<AgentEvent[]> {
  const bus = new EventBus()
  const events: AgentEvent[] = []
  bus.on('agent:event', (e: unknown) => events.push(e as AgentEvent))
  // `getLimits` is the 12th constructor parameter (provider, tools, bus, approval,
  // memory, identity, getCwd, knowledge, episodes, persistTurn, getSkillContext,
  // getLimits). Named here because passing it positionally in the wrong slot fails
  // SILENTLY — the orchestrator just falls back to DEFAULT_MAX_STEPS (500), which
  // is exactly what happened while writing this test.
  const getLimits =
    opts.maxSteps === undefined
      ? undefined
      : () => ({ maxSteps: opts.maxSteps as number, tokenBudget: 0, maxParallel: 1 })
  const orch = new Orchestrator(
    provider,
    opts.tools ?? noTools(),
    bus,
    undefined, // approval
    undefined, // memory
    undefined, // identity
    undefined, // getCwd
    undefined, // knowledge
    undefined, // episodes
    undefined, // persistTurn
    undefined, // getSkillContext
    getLimits as never
  )
  await orch.run({ taskId: 't1', workspace: 'assistant', prompt: 'hi', signal: new AbortController().signal })
  return events
}

const reasonOf = (events: AgentEvent[]): DoneEvent['reason'] | undefined =>
  (events.find((e) => e.type === 'done') as DoneEvent | undefined)?.reason

const noticesIn = (events: AgentEvent[]): string[] =>
  events.filter((e): e is Extract<AgentEvent, { type: 'notice' }> => e.type === 'notice').map((e) => e.text)

const errorsIn = (events: AgentEvent[]): string[] =>
  events.filter((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error').map((e) => e.message)

describe('an EMPTY first turn is reported as a failure, not a success', () => {
  it('a stream with only `stop` does not report end_turn', async () => {
    // The exact shape a gateway produces for an empty/filtered completion. The
    // loop retries an empty turn in place; when it persists (this provider always
    // replays `stop`) the run stops with a terminal `error`, never `end_turn`.
    const events = await runTask(providerFor([{ type: 'stop' }]))
    expect(reasonOf(events)).not.toBe('end_turn')
    expect(reasonOf(events)).toBe('error')
  })

  it('tells the user WHAT happened and what to do', async () => {
    const events = await runTask(providerFor([{ type: 'stop' }]))
    const msg = errorsIn(events).join(' ')
    expect(msg).toMatch(/empty response/i)
    // Actionable, not just a code.
    expect(msg).toMatch(/rejected or filtered|switch model/i)
  })

  it('a turn with TEXT is still a normal completion', async () => {
    // The fix must not turn ordinary short answers into errors.
    const events = await runTask(providerFor([{ type: 'text', text: 'Yes.' }, { type: 'stop' }]))
    expect(reasonOf(events)).toBe('end_turn')
    expect(errorsIn(events)).toEqual([])
  })

  it('a turn with ONLY reasoning (no answer, no tool) is a stall, not a completion', async () => {
    // A thinking model that emits a thinking block but NO visible answer and NO
    // tool call has neither acted nor answered — in an agentic loop that is a
    // stall (the "auto-stopped mid-work" symptom), not a finished turn. Visible
    // text is the discriminator, so reasoning alone does not end the task: the
    // empty turn is retried and then stops with a terminal `error`.
    const events = await runTask(providerFor([{ type: 'reasoning', text: 'thinking…' }, { type: 'stop' }]))
    expect(reasonOf(events)).not.toBe('end_turn')
    expect(reasonOf(events)).toBe('error')
  })

  it('whitespace-only text still counts as empty', async () => {
    const events = await runTask(providerFor([{ type: 'text', text: '   \n\t ' }, { type: 'stop' }]))
    expect(reasonOf(events)).toBe('error')
  })

  it('does NOT double-report when the stream already errored', async () => {
    // A provider error is its own, more specific diagnosis — the empty-turn check
    // must not overwrite it with a vaguer one.
    const events = await runTask(
      providerFor([{ type: 'error', message: 'HTTP 429 Too Many Requests: rate limit' }])
    )
    expect(reasonOf(events)).toBe('rate_limited')
    expect(errorsIn(events).join(' ')).not.toMatch(/empty response/i)
  })
})

describe('hitting the step ceiling says so', () => {
  it('emits a warn notice naming the limit and that the task is incomplete', async () => {
    // A provider that always asks for a tool keeps the loop going until the
    // ceiling, which is the runaway case the limit exists for.
    const tools: IToolRegistry = {
      listFor: () => [],
      has: () => true,
      execute: async () => ({ text: 'ok' })
    }
    const looping = providerFor([
      { type: 'tool_use', toolId: 'c1', toolName: 'noop' },
      { type: 'tool_input', toolId: 'c1', inputJson: '{}' },
      { type: 'stop' }
    ])
    const events = await runTask(looping, { tools, maxSteps: 2 })

    expect(reasonOf(events)).toBe('max_steps')
    const notice = noticesIn(events).find((t) => /maximum of 2 steps/i.test(t))
    expect(notice).toBeDefined()
    // The two things the user needs: it is unfinished, and the limit is theirs.
    expect(notice).toMatch(/INCOMPLETE/i)
    expect(notice).toMatch(/Settings/i)
  })

  it('a normal completion emits no such notice', async () => {
    const events = await runTask(providerFor([{ type: 'text', text: 'done' }, { type: 'stop' }]), { maxSteps: 50 })
    expect(reasonOf(events)).toBe('end_turn')
    expect(noticesIn(events).filter((t) => /maximum of/i.test(t))).toEqual([])
  })
})

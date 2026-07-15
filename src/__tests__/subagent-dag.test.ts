import { describe, it, expect, vi } from 'vitest'
import { normalizeSpecs } from '../main/agent/tools/builtin/SubAgentTools'
import { SubAgentService } from '../main/agent/SubAgentService'
import { EventBus } from '../main/core/EventBus'
import { OperationalLimits } from '@shared/settings'
import type { IProviderService, IToolRegistry, SubAgentSpec } from '../main/contracts'
import type { AgentEvent, AppError } from '@shared/types'

/**
 * Coverage for the S13 fix: the `spawn_subagents` tool must pass through the
 * caller-supplied `id` and `dependsOn` so the scheduler can build a real DAG
 * (previously these were dropped, making dependency ordering unreachable).
 */
describe('normalizeSpecs — subagent DAG (S13)', () => {
  it('passes through id and dependsOn', () => {
    const specs = normalizeSpecs([
      { id: 'mapper', role: 'Mapper', task: 'map the module' },
      { id: 'analyzer', role: 'Analyzer', task: 'analyze it', dependsOn: ['mapper'] }
    ])
    expect(specs).toHaveLength(2)
    expect(specs[0]?.id).toBe('mapper')
    expect(specs[1]?.id).toBe('analyzer')
    expect(specs[1]?.dependsOn).toEqual(['mapper'])
  })

  it('drops non-string / empty deps and caps the list', () => {
    const specs = normalizeSpecs([
      { id: 'x', task: 't', dependsOn: ['a', '', 3, 'b', null, 'c'] }
    ])
    expect(specs[0]?.dependsOn).toEqual(['a', 'b', 'c'])
  })

  it('leaves id/dependsOn undefined when absent (back-compat)', () => {
    const specs = normalizeSpecs([{ role: 'R', task: 't' }])
    expect(specs[0]?.id).toBeUndefined()
    expect(specs[0]?.dependsOn).toBeUndefined()
  })

  it('still rejects entries without a task', () => {
    const specs = normalizeSpecs([{ id: 'a' }, { task: '   ' }, { task: 'ok' }])
    expect(specs).toHaveLength(1)
    expect(specs[0]?.task).toBe('ok')
  })
})

/**
 * Property 15 (Preservation) — All-completed batches + the DAG scheduler +
 * the cumulative token budget are UNCHANGED.
 *
 * **Validates: Requirements 3.10, 3.16**  **Properties: 15**
 *
 * This is the ¬C(X) counterpart to Property 14 (task 5.2's audit/retry). The
 * 5.2 fix added a bounded audit/retry loop *around* {@link SubAgentService.schedule}
 * (and 5.3/5.4 added optional persistence + attribution + model auto-select).
 * Property 15 pins the invariant that NONE of those additions change behavior
 * for a batch in which every subagent completes:
 *   • every node ends `completed`;
 *   • the aggregate string reports all-completed;
 *   • the audit/retry loop is INERT — each node's provider stream is invoked
 *     exactly ONCE (no re-dispatch) and no `subagent.batch_failed` escalation
 *     is raised over the error contract;
 *   • `dependsOn` order is respected — a dependent is never `spawned` before its
 *     upstream has `completed` (asserted via the observed bus-event order);
 *   • the cumulative per-parent `subAgentTokenBudget` is still enforced, and the
 *     production DEFAULT (4,000,000) is unchanged.
 *
 * The real {@link SubAgentService} runs against fake provider/tools (same shape
 * as `subagent-safety.test.ts` / `subagent-results.test.ts`). No persistence
 * store is injected — the batch runs fully in-memory exactly as the aggregate/
 * scheduling path does in production (better-sqlite3 can't load headlessly).
 */

type FakeLimits = {
  subAgentMaxParallel: number
  subAgentMaxSteps: number
  subAgentInterventionMs: number
  subAgentTokenBudget: number
}
// The `subAgentTokenBudget` default mirrors the PRODUCTION default in
// `OperationalLimits` (asserted below), so this harness tracks the real
// default budget semantics rather than an ad-hoc value.
function limits(over: Partial<FakeLimits> = {}): FakeLimits {
  return {
    subAgentMaxParallel: 4,
    subAgentMaxSteps: 60,
    subAgentInterventionMs: 10,
    subAgentTokenBudget: 4_000_000,
    ...over
  }
}

function tools(): IToolRegistry {
  return {
    listFor: () => [{ type: 'function', function: { name: 'read_file', description: 'read', parameters: {} } }],
    has: () => true,
    execute: async () => ({ text: 'ok' })
  }
}

/** A provider whose subagent turn COMPLETES immediately (text + usage, no tool
 *  calls) — so each node runs exactly one turn (one `stream` call) and settles
 *  `completed`. Returns the `vi.fn` so the test can count invocations. */
function completingProvider(usage: { inputTokens: number; outputTokens: number } = { inputTokens: 100, outputTokens: 100 }) {
  const stream = vi.fn(async function* () {
    yield { type: 'text' as const, text: 'did the work' }
    yield { type: 'usage' as const, usage }
    yield { type: 'stop' as const }
  })
  const provider = {
    stream,
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000
  } as unknown as IProviderService
  return { provider, stream }
}

/** A provider that NEVER completes on its own: every turn issues the same tool
 *  call + reports `usagePerTurn` tokens, so only the token budget (or the step
 *  ceiling) can stop it. Used to prove the cumulative budget is still enforced. */
function loopingProvider(usagePerTurn: number) {
  const inputTokens = Math.floor(usagePerTurn / 2)
  const outputTokens = usagePerTurn - inputTokens
  const stream = vi.fn(async function* () {
    yield { type: 'tool_use' as const, toolId: 't1', toolName: 'read_file' }
    yield { type: 'tool_input' as const, toolId: 't1', inputJson: '{"path":"a.ts"}' }
    yield { type: 'usage' as const, usage: { inputTokens, outputTokens } }
    yield { type: 'stop' as const }
  })
  const provider = {
    stream,
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000
  } as unknown as IProviderService
  return { provider, stream }
}

// Deterministic seeded PRNG (mulberry32) — property-style domain coverage
// without a PBT dependency (fast-check is not installed), mirroring the pattern
// used across this repo's suites. Same seed → same sequence → reproducible.
function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1))
}

/**
 * A random ACYCLIC batch: node `i` (id `n{i}`, task `t-{i}`) may depend only on
 * EARLIER-indexed nodes (`n0..n{i-1}`), which guarantees the graph is a DAG and
 * every declared dependency id is known.
 */
function randomAcyclicBatch(rng: () => number): SubAgentSpec[] {
  const n = randInt(rng, 1, 6)
  const specs: SubAgentSpec[] = []
  for (let i = 0; i < n; i++) {
    const dependsOn: string[] = []
    for (let j = 0; j < i; j++) if (rng() < 0.4) dependsOn.push(`n${j}`)
    specs.push({ id: `n${i}`, role: `R${i}`, task: `t-${i}`, ...(dependsOn.length ? { dependsOn } : {}) })
  }
  return specs
}

interface SubEvent { seq: number; title: string; status: string }
/** Record subagent `agent:event`s (in emission order) + any `app:error`. */
function track(bus: EventBus): { subEvents: SubEvent[]; errors: AppError[] } {
  const subEvents: SubEvent[] = []
  const errors: AppError[] = []
  let seq = 0
  bus.on('agent:event', (e) => {
    const ev = e as AgentEvent
    if (ev.type === 'subagent') subEvents.push({ seq: seq++, title: ev.title, status: ev.status })
  })
  bus.on('app:error', (e) => errors.push(e as AppError))
  return { subEvents, errors }
}

describe('Property 15 — preservation: all-completed batches + DAG scheduler + token budget unchanged', () => {
  it('the production subAgentTokenBudget default is 4,000,000 (unchanged)', () => {
    // Requirement 3.10 pins the default; assert it against the real schema so a
    // future default change is caught here rather than silently drifting.
    expect(OperationalLimits.parse({}).subAgentTokenBudget).toBe(4_000_000)
  })

  it('random all-succeeding acyclic DAG batches: every node completes, aggregate is all-completed, the audit is a NO-OP (one dispatch/node, no escalation), and dependsOn order is respected', async () => {
    for (let iter = 0; iter < 40; iter++) {
      const rng = makeRng(0x15a9 + iter * 2654435761)
      const specs = randomAcyclicBatch(rng)
      const n = specs.length
      const bus = new EventBus()
      const { subEvents, errors } = track(bus)
      const { provider, stream } = completingProvider()
      const service = new SubAgentService(provider, tools(), bus, () => '/tmp', undefined, undefined, undefined, () => limits())

      const { text, results } = await service.spawnBatchDetailed(`p-${iter}`, 'code', specs, new AbortController().signal)

      // Every node ends `completed`.
      expect(results, `iter ${iter}: result count`).toHaveLength(n)
      expect(results.every((r) => r.status === 'completed'), `iter ${iter}: all completed`).toBe(true)
      // The aggregate reflects all-completed.
      expect(text, `iter ${iter}: aggregate`).toContain(`${n} completed, 0 failed`)
      // Audit/retry is INERT: exactly one provider stream per node — no re-dispatch.
      expect(stream.mock.calls.length, `iter ${iter}: one dispatch per node`).toBe(n)
      // No loud escalation for an all-completed batch.
      expect(errors.some((e) => e.code === 'subagent.batch_failed'), `iter ${iter}: no escalation`).toBe(false)

      // dependsOn ORDER: a dependent's first `spawned` event comes strictly
      // AFTER each upstream's `completed` event (observed dispatch/finish order).
      const spawnedSeq = new Map<string, number>()
      const completedSeq = new Map<string, number>()
      for (const ev of subEvents) {
        if (!/^t-\d+$/.test(ev.title)) continue // skip the Supervisor row
        if (ev.status === 'spawned' && !spawnedSeq.has(ev.title)) spawnedSeq.set(ev.title, ev.seq)
        if (ev.status === 'completed') completedSeq.set(ev.title, ev.seq)
      }
      for (const spec of specs) {
        const title = `t-${spec.id!.slice(1)}` // id 'n{i}' → task/title 't-{i}'
        for (const dep of spec.dependsOn ?? []) {
          const depTitle = `t-${dep.slice(1)}`
          expect(spawnedSeq.get(title), `iter ${iter}: ${title} spawned`).toBeDefined()
          expect(completedSeq.get(depTitle), `iter ${iter}: ${depTitle} completed`).toBeDefined()
          expect(
            spawnedSeq.get(title)!,
            `iter ${iter}: ${title} must start after ${depTitle} completed`
          ).toBeGreaterThan(completedSeq.get(depTitle)!)
        }
      }
    }
  })

  it('a linear chain a→b→c runs strictly in dependency order and completes (deterministic)', async () => {
    const bus = new EventBus()
    const { subEvents, errors } = track(bus)
    const { provider, stream } = completingProvider()
    const service = new SubAgentService(provider, tools(), bus, () => '/tmp', undefined, undefined, undefined, () => limits())

    const { text, results } = await service.spawnBatchDetailed(
      'p-chain',
      'code',
      [
        { id: 'n0', role: 'R0', task: 't-0' },
        { id: 'n1', role: 'R1', task: 't-1', dependsOn: ['n0'] },
        { id: 'n2', role: 'R2', task: 't-2', dependsOn: ['n1'] }
      ],
      new AbortController().signal
    )

    expect(results.every((r) => r.status === 'completed')).toBe(true)
    expect(text).toContain('3 completed, 0 failed')
    expect(stream.mock.calls.length).toBe(3) // one dispatch each, no retry
    expect(errors.some((e) => e.code === 'subagent.batch_failed')).toBe(false)

    // The completion order is exactly t-0, t-1, t-2.
    const completions = subEvents.filter((e) => e.status === 'completed' && /^t-\d+$/.test(e.title)).map((e) => e.title)
    expect(completions).toEqual(['t-0', 't-1', 't-2'])
  })

  it('the default 4,000,000 budget never prematurely stops a modest-usage batch', async () => {
    const bus = new EventBus()
    const { errors } = track(bus)
    // Real per-turn usage, but far under the 4,000,000 default → must complete.
    const { provider } = completingProvider({ inputTokens: 5_000, outputTokens: 5_000 })
    const service = new SubAgentService(provider, tools(), bus, () => '/tmp', undefined, undefined, undefined, () => limits())

    const { results } = await service.spawnBatchDetailed(
      'p-default-budget',
      'code',
      [
        { id: 'n0', role: 'R0', task: 't-0' },
        { id: 'n1', role: 'R1', task: 't-1' },
        { id: 'n2', role: 'R2', task: 't-2' }
      ],
      new AbortController().signal
    )

    expect(results.every((r) => r.status === 'completed')).toBe(true)
    expect(results.some((r) => /token budget/i.test(r.summary))).toBe(false)
    expect(errors.some((e) => e.code === 'subagent.batch_failed')).toBe(false)
  })

  it('enforces the cumulative token budget: a subagent whose usage exceeds the budget is stopped, not run unboundedly', async () => {
    const bus = new EventBus()
    const { provider, stream } = loopingProvider(1200) // 1200 tokens per turn
    const service = new SubAgentService(
      provider,
      tools(),
      bus,
      () => '/tmp',
      undefined,
      undefined,
      undefined,
      () => limits({ subAgentTokenBudget: 1000, subAgentMaxSteps: 40 })
    )

    const { results } = await service.spawnBatchDetailed(
      'p-budget',
      'code',
      [{ id: 'a', role: 'A', task: 'loops forever' }],
      new AbortController().signal
    )

    // The first turn (1200 tokens) exceeds the 1000 budget, so the NEXT step
    // stops the subagent before another provider turn — one stream call, well
    // under the 40-step ceiling (without the budget it would loop to 40).
    expect(stream.mock.calls.length).toBe(1)
    expect(stream.mock.calls.length).toBeLessThan(40)
    expect(results[0]?.status).toBe('failed')
    expect(results[0]?.summary).toMatch(/token budget/i)
  })

  it('property: for random (budget, usage) the batch stops at the first turn cumulative usage reaches the budget — bounded by budget, not the step ceiling', async () => {
    for (let iter = 0; iter < 30; iter++) {
      const rng = makeRng(0xb0d9e7 + iter * 2654435761)
      const budget = randInt(rng, 500, 5000)
      const usagePerTurn = randInt(rng, 200, 2000)
      const bus = new EventBus()
      const { provider, stream } = loopingProvider(usagePerTurn)
      const service = new SubAgentService(
        provider,
        tools(),
        bus,
        () => '/tmp',
        undefined,
        undefined,
        undefined,
        () => limits({ subAgentTokenBudget: budget, subAgentMaxSteps: 40 })
      )

      const { results } = await service.spawnBatchDetailed(
        `pb-${iter}`,
        'code',
        [{ id: 'a', role: 'A', task: 'loops' }],
        new AbortController().signal
      )

      // Stops at the first step where cumulative usage (turns * usagePerTurn)
      // reaches the budget → ceil(budget / usagePerTurn) turns.
      const expectedCalls = Math.ceil(budget / usagePerTurn)
      expect(stream.mock.calls.length, `iter ${iter}: budget ${budget}/usage ${usagePerTurn}`).toBe(expectedCalls)
      expect(stream.mock.calls.length, `iter ${iter}: budget stops before the 40-step ceiling`).toBeLessThan(40)
      expect(results[0]?.status).toBe('failed')
      expect(results[0]?.summary, `iter ${iter}`).toMatch(/token budget/i)
    }
  })
})

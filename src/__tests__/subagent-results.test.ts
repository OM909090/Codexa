import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SubAgentService } from '../main/agent/SubAgentService'
import { OrchestrationService } from '../main/agent/OrchestrationService'
import { EventBus } from '../main/core/EventBus'
import type {
  IProviderService,
  ISubAgentService,
  IToolRegistry,
  SubAgentPersistence,
  SubAgentResultRecord,
  SubAgentRunResult,
  SubAgentSpec
} from '../main/contracts'
import type { AgentEvent, WorkspaceId } from '@shared/types'
import type { OrchEvent } from '@shared/orchestration'

/**
 * Property 16 (Bug Condition) — Per-subagent results are persisted AND swarm
 * events are attributable to a bindable chat task id.
 *
 * **Validates: Requirements 2.18, 2.19**  **Properties: 16**
 *
 * ── The two halves of the defect (bugfix.md §1.18 / §1.19) ──────────────────
 *   (a) 1.18 — a completed `spawn_subagents` batch persists ONLY an aggregate
 *       summary string (+ an episode); each subagent's individual result is
 *       lost, so parent↔swarm coordination / later audit is impossible.
 *   (b) 1.19 — a swarm run started from the UI keys its subagent `agent:event`s
 *       by the throwaway `run.id`, so they attach to no chat task the UI can
 *       bind to.
 *
 * ── Why a faithful fake `SubAgentPersistence` (part a) ──────────────────────
 * The production store is `SubAgentResultsRepository` over better-sqlite3, whose
 * native binding is compiled against Electron's ABI (`npm run rebuild`) and
 * therefore cannot load under the plain-node vitest runner. Per the task's
 * headless-fallback rule (same as `artifact-history.test.ts` for 5.1), this
 * suite drives the REAL {@link SubAgentService} against a FAITHFUL in-memory
 * {@link FakeSubAgentStore} that mirrors the repository contract byte-for-byte
 * (insert one row per result keyed by parentTaskId; `listByParent` returns them
 * in insertion order). The live SQLite round-trip is covered STRUCTURALLY by
 * `npm run typecheck` + `npm run build` over the repository + adapter.
 *
 * F (unfixed): only the aggregate string is retained — {@link NaiveAggregateOnly}
 * reproduces it, and `listByParent` would be empty.
 * F′ (fixed): each `SubAgentRunResult` is persisted, keyed by the parent task id.
 */

// ── shared fakes ─────────────────────────────────────────────────────────────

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

/** A provider whose subagent turn completes immediately (text, no tool calls). */
function completingProvider(): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      yield { type: 'text' as const, text: 'did the work' }
      yield { type: 'stop' as const }
    }
  } as IProviderService
}

/** A provider that errors every turn → the subagent (and its bounded retry) fails. */
function failingProvider(): IProviderService {
  return {
    listModels: async () => [],
    modelVision: () => 'no' as const,
    contextWindowFor: () => 128_000,
    stream: async function* () {
      yield { type: 'error' as const, message: 'permanent failure' }
    }
  } as IProviderService
}

/**
 * Faithful in-memory {@link SubAgentPersistence} mirroring
 * `SubAgentResultsRepository`: one row per inserted result, keyed by
 * parentTaskId, returned by `listByParent` in insertion order.
 */
class FakeSubAgentStore implements SubAgentPersistence {
  readonly rows: SubAgentResultRecord[] = []
  private seq = 0

  insert(result: {
    parentTaskId: string
    subAgentId: string
    role: string
    title: string
    status: 'completed' | 'failed'
    summary: string
    filesTouched: string[]
    error?: string
  }): void {
    this.rows.push({
      id: `row_${++this.seq}`,
      parentTaskId: result.parentTaskId,
      subAgentId: result.subAgentId,
      role: result.role,
      title: result.title,
      status: result.status,
      summary: result.summary,
      // Round-trip through JSON like the real repo (files_touched is a JSON column).
      filesTouched: JSON.parse(JSON.stringify(result.filesTouched ?? [])) as string[],
      ...(result.error !== undefined ? { error: result.error } : {}),
      createdAt: Date.now()
    })
  }

  listByParent(parentTaskId: string): SubAgentResultRecord[] {
    return this.rows.filter((r) => r.parentTaskId === parentTaskId).map((r) => ({ ...r }))
  }
}

/** The ORIGINAL (unfixed) behavior: only an aggregate string is retained — no
 *  per-subagent surface exists at all. Documents the F counterexample. */
class NaiveAggregateOnly {
  aggregate = ''
  record(text: string): void {
    this.aggregate = text
  }
}

// Deterministic seeded PRNG (mulberry32) for light property-style coverage
// without a PBT dependency — mirrors the pattern used across this repo's suites.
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

describe('Property 16a — per-subagent results are persisted keyed by the parent task id', () => {
  it('persists EACH subagent result (not just the aggregate) keyed by the parent task id', async () => {
    const store = new FakeSubAgentStore()
    const service = new SubAgentService(
      completingProvider(),
      tools(),
      new EventBus(),
      () => '/tmp',
      undefined,
      undefined,
      undefined,
      () => limits(),
      undefined,
      store
    )
    const parentTaskId = 'parent-abc'

    const aggregate = await service.spawnBatch(
      parentTaskId,
      'code',
      [
        { id: 'a', role: 'Mapper', task: 'map module A' },
        { id: 'b', role: 'Analyzer', task: 'analyze module B' }
      ],
      new AbortController().signal
    )

    // The aggregate string is STILL produced (unchanged) …
    expect(aggregate).toContain('Dispatched')
    expect(aggregate).toContain('2 completed')

    // … AND each subagent's individual result is now persisted, keyed by parent.
    const persisted = store.listByParent(parentTaskId)
    expect(persisted).toHaveLength(2)
    expect(persisted.every((r) => r.parentTaskId === parentTaskId)).toBe(true)
    expect(persisted.every((r) => r.status === 'completed')).toBe(true)
    // Per-node identity is retained (role + a non-empty summary + a runtime id).
    expect(persisted.map((r) => r.role).sort()).toEqual(['Analyzer', 'Mapper'])
    expect(persisted.every((r) => typeof r.summary === 'string' && r.summary.length > 0)).toBe(true)
    expect(persisted.every((r) => typeof r.subAgentId === 'string' && r.subAgentId.length > 0)).toBe(true)
    expect(persisted.every((r) => Array.isArray(r.filesTouched))).toBe(true)

    // F (counterexample): the ORIGINAL code kept only the aggregate string —
    // there was no per-subagent surface, so a later audit could not recover the
    // individual outcomes. This is exactly the confirmed defect (1.18) F′ closes.
    const naive = new NaiveAggregateOnly()
    naive.record(aggregate)
    expect('listByParent' in naive).toBe(false)
    expect(naive.aggregate).toContain('Dispatched')
  })

  it('persists the FINAL (post-audit) failed result when a subagent stays failed', async () => {
    const store = new FakeSubAgentStore()
    const bus = new EventBus()
    const service = new SubAgentService(
      failingProvider(),
      tools(),
      bus,
      () => '/tmp',
      undefined,
      undefined,
      undefined,
      () => limits(),
      undefined,
      store
    )

    await service.spawnBatch('parent-fail', 'code', [{ id: 'a', role: 'Fixer', task: 'always fails' }], new AbortController().signal)

    const persisted = store.listByParent('parent-fail')
    expect(persisted).toHaveLength(1)
    // The persisted record reflects the FINAL outcome after the bounded retry.
    expect(persisted[0]?.status).toBe('failed')
    expect(persisted[0]?.error).toBeTruthy()
    expect(persisted[0]?.role).toBe('Fixer')
  })

  it('degrades to a no-op when no persistence store is injected (aggregate unchanged)', async () => {
    // No 10th arg → store is undefined → persistence is a no-op, batch still runs.
    const service = new SubAgentService(
      completingProvider(),
      tools(),
      new EventBus(),
      () => '/tmp',
      undefined,
      undefined,
      undefined,
      () => limits()
    )

    const aggregate = await service.spawnBatch('p', 'code', [{ id: 'a', role: 'A', task: 't' }], new AbortController().signal)
    expect(aggregate).toContain('Dispatched')
    expect(aggregate).toContain('1 completed')
  })

  it('keeps spawnBatchDetailed returning per-node results AND persists them (additive)', async () => {
    const store = new FakeSubAgentStore()
    const service = new SubAgentService(
      completingProvider(),
      tools(),
      new EventBus(),
      () => '/tmp',
      undefined,
      undefined,
      undefined,
      () => limits(),
      undefined,
      store
    )

    const { text, results } = await service.spawnBatchDetailed(
      'parent-detailed',
      'code',
      [{ id: 'a', role: 'A', task: 't1' }, { id: 'b', role: 'B', task: 't2' }],
      new AbortController().signal
    )

    // spawnBatchDetailed still returns the structured per-node results …
    expect(text).toContain('Dispatched')
    expect(results).toHaveLength(2)
    expect(results.every((r: SubAgentRunResult) => r.status === 'completed')).toBe(true)
    // … and the same two results were persisted (no double-persist from the wrapper).
    expect(store.listByParent('parent-detailed')).toHaveLength(2)
  })

  it('persists exactly one row per subagent for random batch sizes (property-style)', async () => {
    for (let iter = 0; iter < 12; iter++) {
      const rng = makeRng(0x5163 + iter * 2654435761)
      const store = new FakeSubAgentStore()
      const service = new SubAgentService(
        completingProvider(),
        tools(),
        new EventBus(),
        () => '/tmp',
        undefined,
        undefined,
        undefined,
        () => limits(),
        undefined,
        store
      )
      const n = randInt(rng, 1, 5)
      const parentTaskId = `p-${iter}`
      const specs: SubAgentSpec[] = Array.from({ length: n }, (_, i) => ({ id: `a${i}`, role: `R${i}`, task: `task ${i}` }))

      await service.spawnBatch(parentTaskId, 'code', specs, new AbortController().signal)

      const persisted = store.listByParent(parentTaskId)
      expect(persisted, `iter ${iter}: ${n} subagents → ${n} persisted rows`).toHaveLength(n)
      expect(persisted.every((r) => r.parentTaskId === parentTaskId)).toBe(true)
      // A different parent id sees none of these rows (keyed isolation).
      expect(store.listByParent(`other-${iter}`)).toHaveLength(0)
    }
  })
})

// ── Part (b): swarm event attribution (§2.19 / defect 1.19) ──────────────────

/**
 * A fake {@link ISubAgentService} that records the `parentTaskId` each wave is
 * dispatched with AND emits a `subagent` `agent:event` keyed by that id —
 * faithfully mirroring the real {@link SubAgentService.emit}, which stamps the
 * parentTaskId onto every event's `taskId`. This lets us assert what task id a
 * UI-initiated swarm attributes its subagent progress to, without running real
 * LLM subagents.
 */
class RecordingSubAgents implements ISubAgentService {
  readonly parentTaskIds: string[] = []
  constructor(private readonly bus: EventBus) {}

  async spawnBatch(parentTaskId: string, workspace: WorkspaceId, specs: SubAgentSpec[], _signal: AbortSignal): Promise<string> {
    this.parentTaskIds.push(parentTaskId)
    const ev: AgentEvent = {
      type: 'subagent',
      taskId: parentTaskId, // ← the attribution under test
      workspace,
      subAgentId: `sa_${this.parentTaskIds.length}`,
      role: specs[0]?.role ?? 'Worker',
      title: 'subagent wave',
      status: 'completed'
    }
    this.bus.emit('agent:event', ev)
    return 'ok'
  }

  async spawnBatchDetailed(
    parentTaskId: string,
    workspace: WorkspaceId,
    specs: SubAgentSpec[],
    signal: AbortSignal
  ): Promise<{ text: string; results: SubAgentRunResult[] }> {
    const text = await this.spawnBatch(parentTaskId, workspace, specs, signal)
    return {
      text,
      results: specs.map((s, i) => ({ id: s.id ?? `a${i}`, status: 'completed' as const, summary: 'ok', filesTouched: [] }))
    }
  }

  prompt(): boolean {
    return false
  }
}

/** Resolve once the orchestration run finishes (or reject on timeout). */
function waitForOrchDone(bus: EventBus, runId: string, timeoutMs = 12_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error('orchestration run did not finish in time'))
    }, timeoutMs)
    const off = bus.on('orchestration:event', (ev) => {
      const e = ev as OrchEvent
      if (e.type === 'done' && e.runId === runId) {
        clearTimeout(timer)
        off()
        resolve()
      }
    })
  })
}

describe('Property 16b — a UI-initiated swarm attributes subagent events to a bindable chat task id', () => {
  it('keys subagent agent:events to a minted chat task id, not the throwaway run.id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orch-attr-'))
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1\n')
    writeFileSync(join(dir, 'src', 'b.ts'), 'export const b = 2\n')
    try {
      const bus = new EventBus()
      const events: AgentEvent[] = []
      bus.on('agent:event', (e) => events.push(e as AgentEvent))
      const subs = new RecordingSubAgents(bus)
      const orch = new OrchestrationService(bus, () => dir, subs, null, null)

      // The UI entry point (IPC `orchestration:start`). `deep` triggers the
      // mapping + analysis waves that dispatch subagents.
      const run = await orch.start('audit the modules', { deep: true })
      await waitForOrchDone(bus, run.id)

      // Subagents were dispatched by the run …
      expect(subs.parentTaskIds.length).toBeGreaterThan(0)
      const attributedTo = subs.parentTaskIds[0]!
      // … every wave used ONE stable attribution key …
      expect(subs.parentTaskIds.every((k) => k === attributedTo)).toBe(true)
      // F′: it is NOT the throwaway run id, and NOT in the `orch_…` id space.
      expect(attributedTo).not.toBe(run.id)
      expect(attributedTo.startsWith('orch_')).toBe(false)
      // It is a bindable chat task id — a UUID, the same space ChatService mints.
      expect(attributedTo).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)

      // The subagent agent:events themselves carry that same bindable task id
      // (so the UI can bind subagent progress under a task, not a run id — F).
      const subEvents = events.filter((e) => e.type === 'subagent')
      expect(subEvents.length).toBeGreaterThan(0)
      expect(subEvents.every((e) => e.taskId === attributedTo)).toBe(true)
      expect(subEvents.every((e) => e.taskId !== run.id)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 20_000)
})

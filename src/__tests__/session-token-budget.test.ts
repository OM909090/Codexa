import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ContextLedger, type LedgerParts } from '../main/agent/context/contextLedger'
import type { ContextStatePersistence, MessageRef, PersistedContextLedger } from '../main/contracts'
import type { ContextState } from '@shared/types'

/**
 * Session-level cumulative token budget (limits.sessionTokenBudget).
 *
 * Covers the durable accounting the Orchestrator charges against — the
 * ContextLedger's per-session spent total — plus the wiring that makes it
 * real: the settings default, the shared fresh-input charge site, the
 * run-start refusal, and the team-member attribution to the parent session.
 *
 * What is charged (fresh input + output, cache reads excluded) is decided at
 * the Orchestrator's charge site, which shares ONE computed `freshInput`
 * value with the per-run TokenBudget — so the ledger tests below charge
 * pre-computed fresh values and the wiring test pins the shared call site.
 *
 * NOT run here (no `node_modules` in this copy): `vitest run
 * src/__tests__/session-token-budget.test.ts` once dependencies are installed.
 */

const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

const PARTS: LedgerParts = {
  workspace: 'assistant',
  overheadTokens: 1000,
  historyTokens: 2000,
  usableContext: 100_000,
  contextWindow: 200_000,
  compactionThreshold: 85_000
}

/** Map-backed ContextStatePersistence: the restart-survival stand-in. */
class FakeContextStore implements ContextStatePersistence {
  private rows = new Map<string, { sessionId?: string; ledger?: string; snapshot?: string; watermark?: MessageRef | null }>()

  getWatermark(scope: string): MessageRef | null {
    return this.rows.get(scope)?.watermark ?? null
  }
  setWatermark(scope: string, ref: MessageRef): void {
    const row = this.rows.get(scope) ?? {}
    row.watermark = ref
    this.rows.set(scope, row)
  }
  clearWatermark(scope: string): void {
    const row = this.rows.get(scope)
    if (row) row.watermark = null
  }
  getLedger(scope: string): PersistedContextLedger | null {
    const raw = this.rows.get(scope)?.ledger
    if (!raw) return null
    return JSON.parse(raw) as PersistedContextLedger
  }
  saveLedger(scope: string, sessionId: string | undefined, ledger: PersistedContextLedger, snapshot: ContextState | null): void {
    const row = this.rows.get(scope) ?? {}
    if (sessionId) row.sessionId = sessionId
    row.ledger = JSON.stringify(ledger)
    if (snapshot) row.snapshot = JSON.stringify(snapshot)
    this.rows.set(scope, row)
  }
  snapshotForSession(sessionId: string): ContextState | null {
    for (const row of this.rows.values()) {
      if (row.sessionId === sessionId && row.snapshot) return JSON.parse(row.snapshot) as ContextState
    }
    return null
  }
  snapshotForScope(scope: string): ContextState | null {
    const raw = this.rows.get(scope)?.snapshot
    return raw ? (JSON.parse(raw) as ContextState) : null
  }
  deleteScope(scope: string): void {
    this.rows.delete(scope)
  }
  deleteBySession(sessionId: string): void {
    for (const [scope, row] of this.rows) {
      if (row.sessionId === sessionId) this.rows.delete(scope)
    }
  }
}

const SCOPE = 'assistant#ws:assistant-00000000-0000-0000-0000-000000000001'
const SESSION = 'ws:assistant-00000000-0000-0000-0000-000000000001'

describe('session token budget — ledger accounting', () => {
  it('accumulates fresh input + output across charges in one session', () => {
    const ledger = new ContextLedger(null)
    expect(ledger.chargeSessionBudget(SCOPE, SESSION, 1000, 500)).toBe(1500)
    expect(ledger.chargeSessionBudget(SCOPE, SESSION, 2000, 0)).toBe(3500)
    expect(ledger.sessionSpent(SCOPE, SESSION)).toBe(3500)
  })

  it('charges are floored at zero (negative / NaN-ish inputs cannot reduce the total)', () => {
    const ledger = new ContextLedger(null)
    ledger.chargeSessionBudget(SCOPE, SESSION, 100, 50)
    expect(ledger.chargeSessionBudget(SCOPE, SESSION, -500, -50)).toBe(150)
  })

  it('a new session on the same scope starts at zero', () => {
    const ledger = new ContextLedger(null)
    ledger.chargeSessionBudget(SCOPE, SESSION, 1000, 0)
    const other = 'ws:assistant-00000000-0000-0000-0000-000000000002'
    expect(ledger.chargeSessionBudget(SCOPE, other, 10, 0)).toBe(10)
    expect(ledger.sessionSpent(SCOPE, other)).toBe(10)
    expect(ledger.sessionSpent(SCOPE, SESSION)).toBe(0)
  })

  it('measure() resets the total when the scope is rebound to another session', () => {
    const ledger = new ContextLedger(null)
    ledger.chargeSessionBudget(SCOPE, SESSION, 500, 0)
    expect(ledger.sessionSpent(SCOPE, SESSION)).toBe(500)
    const other = 'ws:assistant-00000000-0000-0000-0000-000000000002'
    ledger.measure(SCOPE, PARTS, other)
    expect(ledger.sessionSpent(SCOPE, other)).toBe(0)
    expect(ledger.sessionSpent(SCOPE, SESSION)).toBe(0)
  })

  it('the 80% warning re-arms when the budget value changes', () => {
    const ledger = new ContextLedger(null)
    expect(ledger.sessionWarnedFor(SCOPE, 20_000_000)).toBe(false)
    ledger.markSessionWarned(SCOPE, 20_000_000)
    expect(ledger.sessionWarnedFor(SCOPE, 20_000_000)).toBe(true)
    // Raising the limit re-arms the warning at the new 80% line.
    expect(ledger.sessionWarnedFor(SCOPE, 40_000_000)).toBe(false)
  })

  it('scopeForSession finds the in-memory entry bound to a session, else derives the scope key', () => {
    const ledger = new ContextLedger(null)
    ledger.measure(SCOPE, PARTS, SESSION)
    expect(ledger.scopeForSession(SESSION, 'assistant')).toBe(SCOPE)
    expect(ledger.scopeForSession('ws:code-00000000-0000-0000-0000-000000000099', 'code')).toBe(
      'code#ws:code-00000000-0000-0000-0000-000000000099'
    )
  })

  it('the spent total and the warning marker survive a restart (new ledger over the same store)', () => {
    const store = new FakeContextStore()
    const before = new ContextLedger(store)
    before.chargeSessionBudget(SCOPE, SESSION, 12_000_000, 500_000)
    before.markSessionWarned(SCOPE, 20_000_000)
    before.persist(SCOPE, SESSION)

    const after = new ContextLedger(store)
    expect(after.sessionSpent(SCOPE, SESSION)).toBe(12_500_000)
    expect(after.sessionWarnedFor(SCOPE, 20_000_000)).toBe(true)
    // …and keeps accumulating from the restored total, it does not restart.
    expect(after.chargeSessionBudget(SCOPE, SESSION, 1000, 0)).toBe(12_501_000)
  })

  it('forget drops the budget with the scope', () => {
    const ledger = new ContextLedger(null)
    ledger.chargeSessionBudget(SCOPE, SESSION, 1000, 0)
    ledger.forget(SCOPE)
    expect(ledger.sessionSpent(SCOPE, SESSION)).toBe(0)
  })

  it('measure() attaches spent vs budget to the ContextState reading (and nothing when unlimited)', () => {
    const ledger = new ContextLedger(null)
    ledger.chargeSessionBudget(SCOPE, SESSION, 7000, 0)
    const state = ledger.measure(SCOPE, PARTS, SESSION, { spent: 7000, budget: 20_000_000 })
    expect(state.sessionTokensSpent).toBe(7000)
    expect(state.sessionTokenBudget).toBe(20_000_000)
    expect(state.sessionBudgetExhausted).toBe(false)

    const spent = ledger.measure(SCOPE, PARTS, SESSION, { spent: 20_000_000, budget: 20_000_000 })
    expect(spent.sessionBudgetExhausted).toBe(true)

    const unlimited = ledger.measure(SCOPE, PARTS, SESSION)
    expect(unlimited.sessionTokensSpent).toBeUndefined()
    expect(unlimited.sessionTokenBudget).toBeUndefined()
    expect(unlimited.sessionBudgetExhausted).toBeUndefined()
  })
})

describe('session token budget — wiring', () => {
  it('settings default is 20M (10x the 2M per-run fallback ceiling), 0 = unlimited', () => {
    const settings = src('../shared/settings.ts')
    expect(settings).toContain('sessionTokenBudget: z.number().int().min(0).default(20_000_000)')
    expect(settings).toContain('0 = UNLIMITED (no session ceiling')
  })

  it('the Orchestrator charges the session budget with the SAME fresh value as the per-run budget', () => {
    const orch = src('../main/agent/Orchestrator.ts')
    expect(orch).toContain('const freshInput = Math.max(0, turn.tokenUsage.input - turn.tokenUsage.cached)')
    expect(orch).toContain('tokenBudget.add(freshInput, turn.tokenUsage.output)')
    expect(orch).toContain('chargeSessionBudget(freshInput, turn.tokenUsage.output)')
  })

  it('the Orchestrator refuses a spent session before assembly, classified context_exhausted', () => {
    const orch = src('../main/agent/Orchestrator.ts')
    expect(orch).toContain('Session token budget exhausted')
    expect(orch).toContain("this.finish(taskId, workspace, 'context_exhausted')")
    // Loop-top + pre-tool checks reuse the per-run check points.
    expect(orch).toContain('if (sessionBudgetExceeded())')
  })

  it('the Orchestrator warns once at 80% and never auto-resumes a spent session budget', () => {
    const orch = src('../main/agent/Orchestrator.ts')
    expect(orch).toContain('Session token budget 80% used')
    expect(orch).toContain("Not auto-resuming: the session's token budget is spent")
  })

  it('the context_breakdown event and ContextState carry spent vs budget', () => {
    const types = src('../shared/types.ts')
    expect(types).toContain('sessionTokensSpent?: number')
    expect(types).toContain('sessionTokenBudget?: number')
    expect(types).toContain('sessionBudgetExhausted?: boolean')
  })

  it('team members charge their parent session (TeamService passes both ids)', () => {
    const teams = src('../main/team/TeamService.ts')
    expect(teams).toContain('parentSessionId: rec.t.parentSessionId')
    expect(teams).toContain('parentMemKey: rec.t.parentMemKey')
    const contracts = src('../main/contracts.ts')
    expect(contracts).toContain('parentSessionId?: string')
    expect(contracts).toContain('parentMemKey?: string')
  })
})

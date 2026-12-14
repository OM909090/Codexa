import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ContextStateRepository } from '../main/db/repositories/ContextStateRepository'
import { UsageRepository } from '../main/db/repositories/UsageRepository'
import { MessageRepository } from '../main/db/repositories/MessageRepository'
import type { DatabaseService } from '../main/core/DatabaseService'
import type { ContextState } from '../shared/types'

/**
 * Schema v32 — the `context_state` table (compaction watermark, meter ledger,
 * last reading) and `usage_events.purpose`.
 *
 * Runs the SHIPPED DDL (extracted from DatabaseService.ts, not a copy) against
 * node:sqlite — better-sqlite3 is built for Electron's ABI and cannot load under
 * vitest — and drives the real repositories through a `raw` handle with the same
 * prepare/run/get/all surface.
 */

const SRC = readFileSync(fileURLToPath(new URL('../main/core/DatabaseService.ts', import.meta.url)), 'utf8')

/** The `CREATE TABLE IF NOT EXISTS <table> (…);` statement as shipped (comment-aware). */
function ddl(table: string): string {
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = SRC.indexOf(head)
  if (start < 0) throw new Error(`no DDL for ${table}`)
  let depth = 0
  let out = ''
  for (let i = start; i < SRC.length; i++) {
    if (SRC.startsWith('--', i)) {
      i = SRC.indexOf('\n', i)
      out += '\n'
      continue
    }
    const ch = SRC[i]!
    out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error(`unterminated DDL for ${table}`)
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

function open(): { db: DatabaseSync; svc: DatabaseService } {
  const db = new DatabaseSync(':memory:')
  for (const t of ['sessions', 'messages', 'usage', 'usage_events', 'context_state']) db.exec(ddl(t))
  // Seed fixture sessions referenced by the repository tests so the v44
  // foreign-key constraints on messages/usage/usage_events/context_state hold.
  for (const id of ['ws:telegram-1', 'ws:assistant-1', 'ws:assistant-2', 's']) {
    db.prepare(`INSERT INTO sessions (id, title, workspace, created_at) VALUES (?, ?, 'assistant', 1)`).run(id, id)
  }
  // The v15 + v32 additive columns, exactly as the migration adds them.
  addColumnIfMissing(db, 'usage_events', 'model', 'TEXT')
  addColumnIfMissing(db, 'usage_events', 'cached_tokens', 'INTEGER DEFAULT 0')
  addColumnIfMissing(db, 'usage_events', 'reasoning_tokens', 'INTEGER DEFAULT 0')
  addColumnIfMissing(db, 'usage_events', 'latency_ms', 'INTEGER DEFAULT 0')
  addColumnIfMissing(db, 'usage_events', 'purpose', 'TEXT')
  addColumnIfMissing(db, 'usage_events', 'estimated', 'INTEGER')
  return { db, svc: { raw: db } as unknown as DatabaseService }
}

const snapshot = (scope: string, contextTokens: number): ContextState => ({
  workspace: 'assistant',
  scope,
  contextTokens,
  estimatedTokens: contextTokens,
  overheadTokens: 10_000,
  historyTokens: contextTokens - 10_000,
  usableContext: 166_000,
  contextWindow: 200_000,
  compactionThreshold: 141_100,
  calibration: 1,
  calibrated: false,
  lastInputTokens: 0,
  peakContextTokens: contextTokens,
  compactions: 0,
  at: 1
})

describe('schema v32 migration', () => {
  it('ships the context_state table, its session index and the usage purpose column', () => {
    // v32 introduced these; later versions are additive on top of them.
    const version = Number(/const SCHEMA_VERSION = (\d+)/.exec(SRC)?.[1])
    expect(version).toBeGreaterThanOrEqual(32)
    expect(SRC).toMatch(/CREATE INDEX IF NOT EXISTS idx_context_state_session ON context_state \(session_id, updated_at\)/)
    expect(SRC).toMatch(/addColumnIfMissing\('usage_events', 'purpose', 'TEXT'\)/)
  })
})

describe('ContextStateRepository', () => {
  it('round-trips the watermark and never lets a ledger write clobber it', () => {
    const { svc } = open()
    const repo = new ContextStateRepository(svc)
    expect(repo.getWatermark('telegram')).toBeNull()
    repo.setWatermark('telegram', { sessionId: 'ws:telegram-1', id: 42 })
    repo.saveLedger(
      'telegram',
      'ws:telegram-1',
      { calibration: 1.1, calibrated: true, samples: 3, peakContextTokens: 90_000, compactions: 1 },
      snapshot('telegram', 50_000)
    )
    expect(repo.getWatermark('telegram')).toEqual({ sessionId: 'ws:telegram-1', id: 42 })
    expect(repo.getLedger('telegram')).toMatchObject({ calibration: 1.1, compactions: 1 })
    repo.clearWatermark('telegram')
    expect(repo.getWatermark('telegram')).toBeNull()
    // …and clearing the watermark leaves the ledger alone.
    expect(repo.getLedger('telegram')?.samples).toBe(3)
  })

  it('serves the newest reading for a session, keeps a snapshot when a later write omits it', () => {
    const { svc } = open()
    const repo = new ContextStateRepository(svc)
    const ledger = { calibration: 1, calibrated: false, samples: 0, peakContextTokens: 0, compactions: 0 }
    repo.saveLedger('telegram', 'ws:telegram-1', ledger, snapshot('telegram', 10_000))
    repo.saveLedger('telegram#99', 'ws:telegram-1', ledger, snapshot('telegram#99', 20_000))
    expect(repo.snapshotForSession('ws:telegram-1')?.scope).toBeDefined()
    expect(repo.snapshotForScope('telegram')?.contextTokens).toBe(10_000)
    repo.saveLedger('telegram', undefined, { ...ledger, samples: 1 }, null)
    expect(repo.snapshotForScope('telegram')?.contextTokens).toBe(10_000)
  })

  it('deleteBySession removes every row that describes the deleted session', () => {
    const { svc } = open()
    const repo = new ContextStateRepository(svc)
    const ledger = { calibration: 1, calibrated: false, samples: 0, peakContextTokens: 0, compactions: 0 }
    repo.saveLedger('a', 'ws:assistant-1', ledger, snapshot('a', 1))
    repo.setWatermark('b', { sessionId: 'ws:assistant-1', id: 5 })
    repo.saveLedger('c', 'ws:assistant-2', ledger, snapshot('c', 1))
    repo.deleteBySession('ws:assistant-1')
    expect(repo.getLedger('a')).toBeNull()
    expect(repo.getWatermark('b')).toBeNull()
    expect(repo.getLedger('c')).not.toBeNull()
  })

  it('reads a corrupt JSON column as absent instead of throwing', () => {
    const { db, svc } = open()
    db.prepare(`INSERT INTO context_state (scope, ledger, snapshot, updated_at) VALUES ('x', '{nope', '[1', 1)`).run()
    const repo = new ContextStateRepository(svc)
    expect(repo.getLedger('x')).toBeNull()
    expect(repo.snapshotForScope('x')).toBeNull()
  })
})

describe('MessageRepository returns the durable row id', () => {
  it('insert() returns messages.id and listBySession() carries it', () => {
    const { svc } = open()
    const repo = new MessageRepository(svc)
    const a = repo.insert({ sessionId: 's', role: 'user', content: 'one' })
    const b = repo.insert({ sessionId: 's', role: 'assistant', content: 'two' })
    expect(b).toBeGreaterThan(a)
    expect(repo.listBySession('s').map((m) => m.id)).toEqual([a, b])
  })
})

describe('UsageRepository.lastTurn skips the compaction summarizer', () => {
  it('keeps legacy, measured and estimated usage distinct in the durable ledger', () => {
    const { db, svc } = open()
    const repo = new UsageRepository(svc)
    for (const estimated of [undefined, false, true]) {
      repo.insertEvent({ sessionId: 's', workspace: 'code', estimated, inputTokens: 12, outputTokens: 3 })
    }
    expect(db.prepare('SELECT estimated FROM usage_events ORDER BY id').all().map(r => r.estimated)).toEqual([null, 0, 1])
  })

  it('seeds the gauge from the last TURN, not the summarizer call that followed it', () => {
    const { svc } = open()
    const repo = new UsageRepository(svc)
    repo.insertEvent({ sessionId: 's', workspace: 'assistant', inputTokens: 90_000, outputTokens: 10, createdAt: 1 })
    // The summarizer sends the EVICTED transcript — bigger than the live context.
    repo.insertEvent({ sessionId: 's', workspace: 'assistant', inputTokens: 150_000, outputTokens: 900, createdAt: 2, purpose: 'compaction' })
    const last = repo.lastTurn('s')
    expect(last.inputTokens).toBe(90_000)
    expect(last.peakInputTokens).toBe(90_000)
    // …while it still counts toward the cumulative ledger.
    const total = (svc.raw.prepare('SELECT SUM(input_tokens) AS n FROM usage_events').get() as { n: number }).n
    expect(total).toBe(240_000)
  })
})

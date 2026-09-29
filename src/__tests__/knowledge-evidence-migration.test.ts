import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * MIGRATION SAFETY for the evidence columns.
 *
 * A bad additive migration is the one change in this phase that can DAMAGE
 * existing data, so it is tested against a database populated in the PRE-migration
 * shape: the exact `kg_*` DDL as it shipped before, with real rows and provenance.
 * The migration must add the columns, backfill sensible values, preserve every
 * existing row verbatim, and be safely re-runnable.
 *
 * The SQL under test mirrors `DatabaseService`'s additive block. It is duplicated
 * here rather than booting the whole service because `DatabaseService` pulls in
 * Electron's `app` for paths; the value being protected is the SQL itself.
 */

/** The pre-migration schema, exactly as it existed before this phase. */
const LEGACY_SCHEMA = `
  CREATE TABLE kg_nodes (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, norm_name TEXT NOT NULL,
    summary TEXT, scope TEXT NOT NULL DEFAULT 'global', owner_private INTEGER NOT NULL DEFAULT 0,
    confidence REAL NOT NULL DEFAULT 1.0, props TEXT, mention_count INTEGER NOT NULL DEFAULT 1,
    valid_from INTEGER, valid_to INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    invalidated_at INTEGER
  );
  CREATE TABLE kg_edges (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL, rel TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'global', owner_private INTEGER NOT NULL DEFAULT 0,
    confidence REAL NOT NULL DEFAULT 1.0, weight REAL NOT NULL DEFAULT 1.0, props TEXT,
    valid_from INTEGER, valid_to INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    invalidated_at INTEGER
  );
  CREATE TABLE kg_node_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT, edge_id TEXT,
    source_kind TEXT NOT NULL, source_ref TEXT NOT NULL, session_id TEXT, workspace TEXT,
    quote TEXT, created_at INTEGER NOT NULL
  );
`

const T0 = 1_700_000_000_000

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>
  if (cols.some((c) => c.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

/** The additive migration under test (mirrors DatabaseService). */
function migrate(db: DatabaseSync): void {
  for (const table of ['kg_nodes', 'kg_edges']) {
    addColumnIfMissing(db, table, 'verified_at', 'INTEGER')
    addColumnIfMissing(db, table, 'evidence_count', 'INTEGER NOT NULL DEFAULT 0')
    addColumnIfMissing(db, table, 'superseded_by', 'TEXT')
  }
  addColumnIfMissing(db, 'kg_nodes', 'conflict_count', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'kg_node_sources', 'source_tier', 'INTEGER NOT NULL DEFAULT 2')
  addColumnIfMissing(db, 'kg_node_sources', 'verified_at', 'INTEGER')
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kg_nodes_verified ON kg_nodes (verified_at)`)
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_kg_nodes_superseded ON kg_nodes (superseded_by)
       WHERE superseded_by IS NOT NULL`
  )
  db.exec(`UPDATE kg_nodes SET verified_at = updated_at WHERE verified_at IS NULL`)
  db.exec(`UPDATE kg_edges SET verified_at = updated_at WHERE verified_at IS NULL`)
  db.exec(
    `UPDATE kg_nodes SET evidence_count = (
       SELECT COUNT(*) FROM kg_node_sources s WHERE s.node_id = kg_nodes.id
     ) WHERE evidence_count = 0`
  )
}

describe('evidence column migration', () => {
  let dir: string
  let db: DatabaseSync

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'codexa-kg-mig-'))
    db = new DatabaseSync(path.join(dir, 'test.db'))
    db.exec(LEGACY_SCHEMA)
    // A populated pre-migration graph: two nodes (one with 3 sources, one with
    // none), one edge, and an already-invalidated node.
    db.prepare(
      `INSERT INTO kg_nodes (id,type,name,norm_name,summary,scope,owner_private,confidence,props,mention_count,valid_from,valid_to,created_at,updated_at,invalidated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run('n1', 'file', 'browser config', 'browser config', 'endpoint', 'global', 0, 0.6, '{"path":"/a"}', 3, T0, null, T0, T0 + 5000, null)
    db.prepare(
      `INSERT INTO kg_nodes (id,type,name,norm_name,summary,scope,owner_private,confidence,props,mention_count,valid_from,valid_to,created_at,updated_at,invalidated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run('n2', 'person', 'Om', 'om', null, 'global', 1, 1.0, null, 9, T0, null, T0, T0 + 9000, null)
    db.prepare(
      `INSERT INTO kg_nodes (id,type,name,norm_name,summary,scope,owner_private,confidence,props,mention_count,valid_from,valid_to,created_at,updated_at,invalidated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run('n3', 'fact', 'old style', 'old style', null, 'global', 1, 0.65, '{"style":"concise"}', 1, T0, null, T0, T0 + 1000, T0 + 1000)
    db.prepare(
      `INSERT INTO kg_edges (id,source_id,target_id,rel,scope,owner_private,confidence,weight,props,valid_from,valid_to,created_at,updated_at,invalidated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run('e1', 'n2', 'n1', 'WORKS_ON', 'global', 0, 1.0, 4.0, null, null, null, T0, T0 + 7000, null)
    for (const [i, kind] of ['tool_call', 'message', 'message'].entries()) {
      db.prepare(
        `INSERT INTO kg_node_sources (node_id,edge_id,source_kind,source_ref,session_id,workspace,quote,created_at)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run('n1', null, kind, `ref${i}`, 's1', 'code', null, T0 + i)
    }
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('adds every evidence column', () => {
    migrate(db)
    const nodeCols = (db.prepare('PRAGMA table_info(kg_nodes)').all() as unknown as Array<{ name: string }>).map((c) => c.name)
    expect(nodeCols).toContain('verified_at')
    expect(nodeCols).toContain('evidence_count')
    expect(nodeCols).toContain('superseded_by')
    expect(nodeCols).toContain('conflict_count')
    const edgeCols = (db.prepare('PRAGMA table_info(kg_edges)').all() as unknown as Array<{ name: string }>).map((c) => c.name)
    expect(edgeCols).toContain('verified_at')
    expect(edgeCols).toContain('evidence_count')
    const srcCols = (db.prepare('PRAGMA table_info(kg_node_sources)').all() as unknown as Array<{ name: string }>).map((c) => c.name)
    expect(srcCols).toContain('source_tier')
  })

  it('PRESERVES every pre-existing row and value', () => {
    migrate(db)
    // The migration must be purely additive — no data loss is the hard requirement.
    expect((db.prepare('SELECT COUNT(*) n FROM kg_nodes').get() as { n: number }).n).toBe(3)
    expect((db.prepare('SELECT COUNT(*) n FROM kg_edges').get() as { n: number }).n).toBe(1)
    expect((db.prepare('SELECT COUNT(*) n FROM kg_node_sources').get() as { n: number }).n).toBe(3)
    const n1 = db.prepare('SELECT * FROM kg_nodes WHERE id = ?').get('n1') as Record<string, unknown>
    expect(n1.confidence).toBe(0.6)
    expect(n1.mention_count).toBe(3)
    expect(n1.props).toBe('{"path":"/a"}')
    expect(n1.updated_at).toBe(T0 + 5000)
    // An already-invalidated node stays invalidated.
    const n3 = db.prepare('SELECT * FROM kg_nodes WHERE id = ?').get('n3') as Record<string, unknown>
    expect(n3.invalidated_at).toBe(T0 + 1000)
  })

  it('backfills verified_at from updated_at so old facts are not all "never verified"', () => {
    migrate(db)
    const n1 = db.prepare('SELECT verified_at FROM kg_nodes WHERE id = ?').get('n1') as { verified_at: number }
    expect(n1.verified_at).toBe(T0 + 5000)
    const e1 = db.prepare('SELECT verified_at FROM kg_edges WHERE id = ?').get('e1') as { verified_at: number }
    expect(e1.verified_at).toBe(T0 + 7000)
  })

  it('backfills evidence_count from the provenance rows that already exist', () => {
    migrate(db)
    const n1 = db.prepare('SELECT evidence_count FROM kg_nodes WHERE id = ?').get('n1') as { evidence_count: number }
    expect(n1.evidence_count).toBe(3)
    // A node with no provenance stays at 0 rather than being invented.
    const n2 = db.prepare('SELECT evidence_count FROM kg_nodes WHERE id = ?').get('n2') as { evidence_count: number }
    expect(n2.evidence_count).toBe(0)
  })

  it('defaults source_tier to the conservative conversational tier', () => {
    migrate(db)
    const rows = db.prepare('SELECT source_tier FROM kg_node_sources').all() as Array<{ source_tier: number }>
    // Existing rows must NOT be silently promoted to "observed" (tier 0).
    for (const r of rows) expect(r.source_tier).toBe(2)
  })

  it('is idempotent — re-running changes nothing', () => {
    migrate(db)
    // Simulate post-migration activity, then migrate again (as a later boot would).
    db.prepare('UPDATE kg_nodes SET verified_at = ?, evidence_count = ? WHERE id = ?').run(T0 + 99_000, 7, 'n1')
    migrate(db)
    migrate(db)
    const n1 = db.prepare('SELECT verified_at, evidence_count FROM kg_nodes WHERE id = ?').get('n1') as {
      verified_at: number
      evidence_count: number
    }
    // The backfill must not clobber real post-migration values.
    expect(n1.verified_at).toBe(T0 + 99_000)
    expect(n1.evidence_count).toBe(7)
    expect((db.prepare('SELECT COUNT(*) n FROM kg_nodes').get() as { n: number }).n).toBe(3)
  })

  it('supports the new supersession write (valid_to + superseded_by)', () => {
    migrate(db)
    const now = T0 + 50_000
    db.prepare(
      `UPDATE kg_nodes SET invalidated_at = @now, updated_at = @now,
         valid_to = COALESCE(valid_to, @now),
         superseded_by = COALESCE(@supersededBy, superseded_by)
       WHERE id = @id AND invalidated_at IS NULL`
    ).run({ now, id: 'n1', supersededBy: 'n2' } as never)
    const n1 = db.prepare('SELECT valid_to, superseded_by FROM kg_nodes WHERE id = ?').get('n1') as {
      valid_to: number
      superseded_by: string
    }
    // `valid_to` was previously declared but NEVER written — this is the fix.
    expect(n1.valid_to).toBe(now)
    expect(n1.superseded_by).toBe('n2')
  })

  it('supports assigning confidence DOWNWARD (the ratchet is gone)', () => {
    migrate(db)
    db.prepare(
      `UPDATE kg_nodes SET confidence = COALESCE(@confidence, confidence) WHERE id = @id`
    ).run({ confidence: 0.2, id: 'n2' } as never)
    const n2 = db.prepare('SELECT confidence FROM kg_nodes WHERE id = ?').get('n2') as { confidence: number }
    expect(n2.confidence).toBe(0.2)
  })

  it('leaves confidence untouched when the caller has no opinion (NULL)', () => {
    migrate(db)
    db.prepare(
      `UPDATE kg_nodes SET confidence = COALESCE(@confidence, confidence) WHERE id = @id`
    ).run({ confidence: null, id: 'n1' } as never)
    const n1 = db.prepare('SELECT confidence FROM kg_nodes WHERE id = ?').get('n1') as { confidence: number }
    expect(n1.confidence).toBe(0.6)
  })

  // ── conflict_count is now WRITTEN (Phase 4) ────────────────────────────────
  /** Mirrors `KnowledgeRepository.bumpConflictStmt`. */
  const bumpConflict = (id: string, priorCount: number, now: number): void => {
    db.prepare(
      `UPDATE kg_nodes SET
         conflict_count = MAX(COALESCE(conflict_count, 0), @priorCount) + 1,
         updated_at = @now
       WHERE id = @id`
    ).run({ id, priorCount, now } as never)
  }
  const conflictOf = (id: string): number =>
    (db.prepare('SELECT conflict_count FROM kg_nodes WHERE id = ?').get(id) as { conflict_count: number }).conflict_count

  it('carries the superseded node instability FORWARD onto its replacement', () => {
    migrate(db)
    // n3 (the invalidated 'concise' style) already flip-flopped twice.
    db.prepare('UPDATE kg_nodes SET conflict_count = 2 WHERE id = ?').run('n3')

    bumpConflict('n2', conflictOf('n3'), T0 + 60_000)

    // The LIVE value inherits the history and adds this swap — instability
    // belongs on the value whose trustworthiness is in question.
    expect(conflictOf('n2')).toBe(3)
  })

  it('keeps climbing across an A→B→A→B flip-flop instead of resetting', () => {
    migrate(db)
    let a = 0
    let b = 0
    for (let i = 0; i < 4; i += 1) {
      // Alternate which node is the successor, carrying the other's count over.
      if (i % 2 === 0) {
        bumpConflict('n1', b, T0 + i)
        a = conflictOf('n1')
      } else {
        bumpConflict('n2', a, T0 + i)
        b = conflictOf('n2')
      }
    }
    // MAX() means the count tracks the SLOT's total churn, not one node's.
    expect(Math.max(a, b)).toBe(4)
  })

  it('starts from zero on a legacy row that predates the column', () => {
    migrate(db)
    // Backfilled rows are NOT NULL DEFAULT 0, so the first bump lands on 1.
    expect(conflictOf('n1')).toBe(0)
    bumpConflict('n1', 0, T0 + 70_000)
    expect(conflictOf('n1')).toBe(1)
  })
})

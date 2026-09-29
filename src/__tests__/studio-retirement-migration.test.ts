import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { retireStudioWorkspace, STUDIO_RETIREMENT_STATEMENTS } from '../main/core/migrations/retireStudioWorkspace'
import { parseSessionWorkspace } from '@shared/types'

/**
 * Schema v31: the Content Studio workspace was retired. Its rows must be
 * RELABELLED to the Assistant, never deleted, and the migration must survive the
 * shapes a real install has: unique keys that collide, and tables an older
 * install never created.
 *
 * Runs the shipped SQL against node:sqlite (better-sqlite3 is built for
 * Electron's ABI and cannot load under vitest). The tables carry the same
 * primary keys and unique indexes as the production schema, since those are
 * what make the relabel collide.
 */
const SCHEMA = `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT);
  CREATE TABLE conversation_sessions (conversation_key TEXT PRIMARY KEY, session_id TEXT, workspace TEXT);
  CREATE TABLE kg_node_sources (
    id INTEGER PRIMARY KEY, node_id TEXT, edge_id TEXT, source_kind TEXT NOT NULL, source_ref TEXT NOT NULL, workspace TEXT
  );
  CREATE UNIQUE INDEX idx_kg_srcs_unique
    ON kg_node_sources (COALESCE(node_id, ''), COALESCE(edge_id, ''), source_kind, source_ref);
  CREATE TABLE episodes (id TEXT PRIMARY KEY, workspace TEXT, scope TEXT);
  CREATE TABLE usage_events (id INTEGER PRIMARY KEY, workspace TEXT, input_tokens INTEGER);
  CREATE TABLE agent_comm (id TEXT PRIMARY KEY, from_workspace TEXT, to_workspace TEXT);
  CREATE TABLE kg_nodes (id TEXT PRIMARY KEY, name TEXT, scope TEXT);
  CREATE TABLE kg_edges (id TEXT PRIMARY KEY, scope TEXT);
  CREATE TABLE embeddings (key TEXT PRIMARY KEY, scope TEXT);
  CREATE TABLE working_memory (scope TEXT PRIMARY KEY, data TEXT);
`
// working_notes and kg_extract_state are deliberately absent, as on an older install.

const LEGACY = 'ws:studio-40f94234-7ab6-40e8-bed7-6045bb6901c6'

function seeded(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  db.exec(`
    INSERT INTO sessions VALUES ('${LEGACY}', 'studio', 'Old reel'), ('ws:code-1', 'code', 'Build');
    INSERT INTO conversation_sessions VALUES
      ('studio', '${LEGACY}', 'studio'),
      ('assistant', 'ws:assistant-1', 'assistant'),
      ('studio#${LEGACY}', '${LEGACY}', 'studio');
    INSERT INTO kg_node_sources (node_id, edge_id, source_kind, source_ref, workspace)
      VALUES ('n1', NULL, 'session', '${LEGACY}', 'studio');
    INSERT INTO episodes VALUES ('e1', 'studio', 'studio#${LEGACY}'), ('e2', 'code', 'code');
    INSERT INTO usage_events (workspace, input_tokens) VALUES ('studio', 10), ('studio', 20), ('assistant', 5);
    INSERT INTO agent_comm VALUES ('r1', 'telegram', 'studio'), ('r2', 'studio', 'code');
    INSERT INTO kg_nodes VALUES ('n1', 'reel', 'studio'), ('n2', 'lookalike', 'studios'), ('n3', 'dash', 'studio-x');
    INSERT INTO kg_edges VALUES ('x1', 'studio#${LEGACY}');
    INSERT INTO embeddings VALUES ('kg:n1', 'studio');
    INSERT INTO working_memory VALUES
      ('studio#relay', 'studio relay lane'),
      ('assistant#relay', 'assistant relay lane'),
      ('studio#${LEGACY}', 'legacy window');
  `)
  return db
}

const col = (db: DatabaseSync, sql: string): unknown[] =>
  (db.prepare(sql).all() as Array<Record<string, unknown>>).map((r) => Object.values(r)[0])

describe('v31 studio retirement migration', () => {
  it('relabels workspace columns and scope keys to the assistant', () => {
    const db = seeded()
    retireStudioWorkspace(db)

    expect(col(db, `SELECT workspace FROM sessions WHERE id = '${LEGACY}'`)).toEqual(['assistant'])
    expect(col(db, `SELECT workspace FROM kg_node_sources`)).toEqual(['assistant'])
    expect(col(db, `SELECT workspace FROM usage_events ORDER BY id`)).toEqual(['assistant', 'assistant', 'assistant'])
    expect(col(db, `SELECT to_workspace FROM agent_comm WHERE id = 'r1'`)).toEqual(['assistant'])
    expect(col(db, `SELECT from_workspace FROM agent_comm WHERE id = 'r2'`)).toEqual(['assistant'])
    // A bare scope and a `studio#<rest>` scope keep their tail.
    expect(col(db, `SELECT scope FROM kg_nodes WHERE id = 'n1'`)).toEqual(['assistant'])
    expect(col(db, `SELECT scope FROM episodes WHERE id = 'e1'`)).toEqual([`assistant#${LEGACY}`])
    expect(col(db, `SELECT scope FROM kg_edges`)).toEqual([`assistant#${LEGACY}`])
    expect(col(db, `SELECT conversation_key FROM conversation_sessions WHERE session_id = '${LEGACY}' ORDER BY 1`))
      .toEqual([`assistant#${LEGACY}`, 'studio'])
    expect(col(db, `SELECT data FROM working_memory WHERE scope = 'assistant#${LEGACY}'`)).toEqual(['legacy window'])
  })

  it('keeps session ids unchanged, and the legacy id still resolves to the assistant', () => {
    const db = seeded()
    retireStudioWorkspace(db)
    expect(col(db, `SELECT id FROM sessions ORDER BY id`)).toEqual(['ws:code-1', LEGACY])
    expect(parseSessionWorkspace(LEGACY)).toBe('assistant')
  })

  it('leaves a row in place (never deletes, never fails) when its relabel would collide', () => {
    const db = seeded()
    const before = col(db, `SELECT count(*) FROM working_memory`)[0]
    retireStudioWorkspace(db)
    // `studio#relay` → `assistant#relay` collides with the existing assistant
    // lane: OR IGNORE keeps both rows as they were.
    expect(col(db, `SELECT data FROM working_memory WHERE scope = 'assistant#relay'`)).toEqual(['assistant relay lane'])
    expect(col(db, `SELECT data FROM working_memory WHERE scope = 'studio#relay'`)).toEqual(['studio relay lane'])
    expect(col(db, `SELECT count(*) FROM working_memory`)[0]).toBe(before)
    // Same for the bare `studio` conversation key vs the existing `assistant` key.
    expect(col(db, `SELECT session_id FROM conversation_sessions WHERE conversation_key = 'assistant'`)).toEqual(['ws:assistant-1'])
  })

  it('does not touch values that merely look similar', () => {
    const db = seeded()
    retireStudioWorkspace(db)
    expect(col(db, `SELECT scope FROM kg_nodes WHERE id IN ('n2', 'n3') ORDER BY id`)).toEqual(['studios', 'studio-x'])
    expect(col(db, `SELECT workspace FROM sessions WHERE id = 'ws:code-1'`)).toEqual(['code'])
  })

  it('skips tables an older install never created, and still runs every other statement', () => {
    const db = seeded()
    const skipped: string[] = []
    retireStudioWorkspace(db, (sql) => skipped.push(sql))
    expect(skipped).toHaveLength(2)
    expect(skipped.some((s) => s.includes('working_notes'))).toBe(true)
    expect(skipped.some((s) => s.includes('kg_extract_state'))).toBe(true)
    // The statement after a skipped one still ran.
    expect(col(db, `SELECT scope FROM embeddings`)).toEqual(['assistant'])
  })

  it('is idempotent: a second run changes nothing', () => {
    const db = seeded()
    const first = retireStudioWorkspace(db)
    expect(first).toBeGreaterThan(0)
    expect(retireStudioWorkspace(db)).toBe(0)
  })

  it('never deletes rows', () => {
    const db = seeded()
    const tables = ['sessions', 'conversation_sessions', 'kg_node_sources', 'episodes', 'usage_events', 'agent_comm', 'kg_nodes', 'kg_edges', 'embeddings', 'working_memory']
    const counts = (): number[] => tables.map((t) => Number(col(db, `SELECT count(*) FROM ${t}`)[0]))
    const before = counts()
    retireStudioWorkspace(db)
    expect(counts()).toEqual(before)
    expect(STUDIO_RETIREMENT_STATEMENTS.every((s) => /^UPDATE OR IGNORE /.test(s))).toBe(true)
  })
})

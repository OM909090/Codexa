import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * MIGRATION SAFETY for the v29 MCP discovery schema.
 *
 * A bad additive migration is the one change here that can DAMAGE existing data,
 * so it is tested against a database populated in the PRE-migration shape: the
 * `marketplace` table as it shipped, with a real installed row. The migration must
 * add the new tables and columns, preserve every existing row verbatim, default
 * sensibly, and be safely re-runnable.
 *
 * The SQL mirrors `DatabaseService`'s additive block; it is duplicated here rather
 * than booting the service because `DatabaseService` pulls in Electron's `app` for
 * paths, and `better-sqlite3` is built for Electron's ABI (unusable under vitest).
 * The value being protected is the SQL itself.
 */

/** `marketplace` exactly as it existed before v29 (with the v-earlier `body`). */
const LEGACY_SCHEMA = `
  CREATE TABLE marketplace (
    id           TEXT PRIMARY KEY,
    type         TEXT NOT NULL,
    name         TEXT NOT NULL,
    description  TEXT,
    source       TEXT,
    install_json TEXT,
    enabled      INTEGER NOT NULL DEFAULT 1,
    installed_at INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    body         TEXT
  );
`
const T0 = 1_700_000_000_000

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>
  if (cols.some((c) => c.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

/** The v29 additive migration under test (mirrors DatabaseService). */
function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_registry (
      name          TEXT PRIMARY KEY,
      version       TEXT,
      status        TEXT NOT NULL DEFAULT 'active',
      publisher     TEXT,
      description   TEXT,
      repository_url TEXT,
      website_url   TEXT,
      packages_json TEXT,
      remotes_json  TEXT,
      updated_at    INTEGER,
      synced_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_registry_status ON mcp_registry (status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_mcp_registry_publisher ON mcp_registry (publisher);
    CREATE TABLE IF NOT EXISTS mcp_registry_sync (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      last_synced_at INTEGER,
      high_water_at INTEGER,
      last_error    TEXT,
      server_count  INTEGER NOT NULL DEFAULT 0
    );
  `)
  addColumnIfMissing(db, 'marketplace', 'health_state', "TEXT NOT NULL DEFAULT 'ok'")
  addColumnIfMissing(db, 'marketplace', 'last_ok_at', 'INTEGER')
  addColumnIfMissing(db, 'marketplace', 'last_error', 'TEXT')
  addColumnIfMissing(db, 'marketplace', 'error_count', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'marketplace', 'call_count', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'marketplace', 'p50_latency_ms', 'INTEGER')
  addColumnIfMissing(db, 'marketplace', 'tool_surface_hash', 'TEXT')
  addColumnIfMissing(db, 'marketplace', 'risk_score', 'REAL')
  addColumnIfMissing(db, 'marketplace', 'risk_band', 'TEXT')
  addColumnIfMissing(db, 'marketplace', 'pinned_version', 'TEXT')
}

describe('v29 MCP discovery migration', () => {
  let dir: string
  let db: DatabaseSync

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'codexa-mcp-mig-'))
    db = new DatabaseSync(path.join(dir, 'test.db'))
    db.exec(LEGACY_SCHEMA)
    db.prepare(
      `INSERT INTO marketplace (id, type, name, description, source, install_json, enabled, installed_at, updated_at, body)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(
      'mcp.filesystem',
      'mcp',
      'Filesystem',
      'Local files',
      'catalog',
      '{"mcp":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","."]}}',
      1,
      T0,
      T0 + 100,
      null
    )
    db.prepare(
      `INSERT INTO marketplace (id, type, name, description, source, install_json, enabled, installed_at, updated_at, body)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run('skill.a', 'skill', 'A Skill', 'desc', 'clawhub:a', '{}', 1, T0, T0, '# body')
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const cols = (table: string): string[] =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>).map((c) => c.name)

  it('creates the registry mirror and its sync table', () => {
    migrate(db)
    const tables = (
      db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as unknown as Array<{ name: string }>
    ).map((t) => t.name)
    expect(tables).toContain('mcp_registry')
    expect(tables).toContain('mcp_registry_sync')
    expect(cols('mcp_registry')).toEqual(
      expect.arrayContaining(['name', 'version', 'status', 'publisher', 'packages_json', 'remotes_json', 'synced_at'])
    )
  })

  it('adds every health + provenance column to marketplace', () => {
    migrate(db)
    expect(cols('marketplace')).toEqual(
      expect.arrayContaining([
        'health_state',
        'last_ok_at',
        'last_error',
        'error_count',
        'call_count',
        'p50_latency_ms',
        'tool_surface_hash',
        'risk_score',
        'risk_band',
        'pinned_version'
      ])
    )
  })

  it('PRESERVES every pre-existing marketplace row and value', () => {
    migrate(db)
    const fs = db.prepare(`SELECT * FROM marketplace WHERE id = 'mcp.filesystem'`).get() as Record<string, unknown>
    expect(fs.name).toBe('Filesystem')
    expect(fs.description).toBe('Local files')
    expect(fs.source).toBe('catalog')
    expect(fs.enabled).toBe(1)
    expect(fs.installed_at).toBe(T0)
    expect(String(fs.install_json)).toContain('server-filesystem')
    const skill = db.prepare(`SELECT body FROM marketplace WHERE id = 'skill.a'`).get() as { body: string }
    expect(skill.body).toBe('# body')
    expect((db.prepare('SELECT COUNT(*) AS n FROM marketplace').get() as { n: number }).n).toBe(2)
  })

  it("defaults an existing install to health 'ok' rather than NULL", () => {
    migrate(db)
    // NULL would read as "unknown" everywhere and make an existing, working server
    // look suspect on the first boot after upgrading.
    const row = db.prepare(`SELECT health_state, error_count, call_count FROM marketplace WHERE id = 'mcp.filesystem'`).get() as {
      health_state: string
      error_count: number
      call_count: number
    }
    expect(row.health_state).toBe('ok')
    expect(row.error_count).toBe(0)
    expect(row.call_count).toBe(0)
  })

  it('leaves approval provenance NULL for a pre-existing install (it was never probed)', () => {
    migrate(db)
    const row = db.prepare(`SELECT tool_surface_hash, risk_score, pinned_version FROM marketplace WHERE id = 'mcp.filesystem'`).get() as Record<string, unknown>
    // Fabricating a surface hash here would defeat drift detection: the first real
    // health check must be free to record the truth, not confirm a made-up baseline.
    expect(row.tool_surface_hash).toBeNull()
    expect(row.risk_score).toBeNull()
    expect(row.pinned_version).toBeNull()
  })

  it('is idempotent — re-running changes nothing', () => {
    migrate(db)
    const before = db.prepare('SELECT * FROM marketplace ORDER BY id').all()
    const colsBefore = cols('marketplace')
    migrate(db)
    migrate(db)
    expect(db.prepare('SELECT * FROM marketplace ORDER BY id').all()).toEqual(before)
    expect(cols('marketplace')).toEqual(colsBefore)
  })

  it('enforces the single-row invariant on the sync table', () => {
    migrate(db)
    db.prepare(`INSERT INTO mcp_registry_sync (id, server_count) VALUES (1, 5)`).run()
    // The CHECK is what keeps "the high-water mark" singular; a second row would
    // make incremental sync read a mark that may not be the latest.
    expect(() => db.prepare(`INSERT INTO mcp_registry_sync (id, server_count) VALUES (2, 9)`).run()).toThrow()
  })

  it('supports the sync upsert without moving the high-water mark backward', () => {
    migrate(db)
    const upsert = (highWater: number | null, count: number): void => {
      db.prepare(
        `INSERT INTO mcp_registry_sync (id, last_synced_at, high_water_at, last_error, server_count)
         VALUES (1, @lastSyncedAt, @highWaterAt, @lastError, @serverCount)
         ON CONFLICT(id) DO UPDATE SET
           last_synced_at = excluded.last_synced_at,
           high_water_at = MAX(COALESCE(mcp_registry_sync.high_water_at, 0), COALESCE(excluded.high_water_at, 0)),
           last_error = excluded.last_error,
           server_count = excluded.server_count`
      ).run({ lastSyncedAt: T0, highWaterAt: highWater, lastError: null, serverCount: count } as never)
    }
    upsert(T0 + 5000, 10)
    upsert(T0 + 1000, 11) // an older page must NOT rewind the mark
    upsert(null, 12) // a failed sync must not erase it
    const row = db.prepare('SELECT high_water_at, server_count FROM mcp_registry_sync WHERE id = 1').get() as {
      high_water_at: number
      server_count: number
    }
    expect(row.high_water_at).toBe(T0 + 5000)
    expect(row.server_count).toBe(12)
  })

  it('excludes deleted entries from a browse query but keeps the row', () => {
    migrate(db)
    const ins = db.prepare(
      `INSERT INTO mcp_registry (name, version, status, publisher, description, packages_json, remotes_json, updated_at, synced_at)
       VALUES (?,?,?,?,?,?,?,?,?)`
    )
    ins.run('io.x/good', '1.0.0', 'active', 'io.x', 'ok', '[]', '[]', T0 + 2, T0)
    ins.run('io.x/bad', '1.0.0', 'deleted', 'io.x', 'spam', '[]', '[]', T0 + 1, T0)

    const browsable = (
      db.prepare(`SELECT name FROM mcp_registry WHERE status != 'deleted' ORDER BY updated_at DESC`).all() as unknown as Array<{ name: string }>
    ).map((r) => r.name)
    expect(browsable).toEqual(['io.x/good'])
    // The row is RETAINED so an already-installed server whose status flipped can
    // still be found and quarantined.
    expect((db.prepare('SELECT COUNT(*) AS n FROM mcp_registry').get() as { n: number }).n).toBe(2)
  })
})

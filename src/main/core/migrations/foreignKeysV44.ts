/**
 * Schema v44 foreign-key migration (BUG-057).
 *
 * Adds explicit `REFERENCES ... ON DELETE CASCADE` / `ON DELETE SET NULL`
 * constraints to the 17 tables that previously stored logical foreign keys
 * without SQLite enforcement:
 *   sessions          ← messages, episodes, usage, usage_events, context_state
 *   live_tasks        ← live_task_events
 *   call_devices      ← calls
 *   calls             ← call_events, call_transcripts
 *   whatsapp_contacts ← whatsapp_messages, whatsapp_reactions
 *   ukg_ml_books      ← ukg_ml_chapters
 *   ukg_ml_chapters   ← ukg_ml_entries
 *   ukg_ml_entries    ← ukg_ml_branches
 *   ukg_sources       ← ukg_ingest_queue, ukg_assets, ukg_dead_letters
 *
 * Runs orphan cleanup BEFORE rebuilding each table that lacks its expected FK,
 * preserves every existing column by name intersection, and recreates every
 * index from `sqlite_master` so upgrades from v43 or earlier are lossless.
 *
 * Callers MUST disable `PRAGMA foreign_keys = OFF` outside the enclosing
 * transaction before calling `applyForeignKeysV44` and re-enable
 * `PRAGMA foreign_keys = ON` after the transaction commits.
 */

export interface SqliteMigrationHandle {
  exec(sql: string): unknown
  prepare(sql: string): {
    all(...params: unknown[]): unknown[]
  }
}

interface TableFkSpec {
  table: string
  fkColumn: string
  parentTable: string
  parentColumn: string
  onDelete: 'CASCADE' | 'SET NULL'
  /** Column/constraint body inside `CREATE TABLE <name> ( ... )`. */
  bodySql: string
}

const SAFE_IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/** Ordered child-first within each hierarchy for orphan cleanup; rebuilt safely
 *  using create-copy-drop-rename (so parent tables are never renamed away). */
export const V44_FK_TABLE_SPECS: readonly TableFkSpec[] = [
  {
    table: 'messages',
    fkColumn: 'session_id',
    parentTable: 'sessions',
    parentColumn: 'id',
    onDelete: 'CASCADE',
    bodySql: `
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT,
      content TEXT,
      meta TEXT,
      created_at INTEGER
    `
  },
  {
    table: 'episodes',
    fkColumn: 'session_id',
    parentTable: 'sessions',
    parentColumn: 'id',
    onDelete: 'SET NULL',
    bodySql: `
      id            TEXT PRIMARY KEY,
      session_id    TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      workspace     TEXT,
      scope         TEXT,
      goal          TEXT,
      started_at    INTEGER,
      ended_at      INTEGER,
      outcome       TEXT,
      step_count    INTEGER DEFAULT 0,
      tools_used    TEXT,
      files_touched TEXT,
      errors        TEXT,
      summary       TEXT,
      created_at    INTEGER
    `
  },
  {
    table: 'usage',
    fkColumn: 'session_id',
    parentTable: 'sessions',
    parentColumn: 'id',
    onDelete: 'CASCADE',
    bodySql: `
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cost_usd REAL DEFAULT 0,
      updated_at INTEGER
    `
  },
  {
    table: 'usage_events',
    fkColumn: 'session_id',
    parentTable: 'sessions',
    parentColumn: 'id',
    onDelete: 'SET NULL',
    bodySql: `
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      workspace TEXT,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cost_usd REAL DEFAULT 0,
      model TEXT,
      cached_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0,
      latency_ms INTEGER DEFAULT 0,
      purpose TEXT,
      created_at INTEGER
    `
  },
  {
    table: 'context_state',
    fkColumn: 'session_id',
    parentTable: 'sessions',
    parentColumn: 'id',
    onDelete: 'CASCADE',
    bodySql: `
      scope             TEXT PRIMARY KEY,
      session_id        TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      watermark_session TEXT,
      watermark_id      INTEGER,
      ledger            TEXT,
      snapshot          TEXT,
      updated_at        INTEGER
    `
  },
  {
    table: 'live_task_events',
    fkColumn: 'task_id',
    parentTable: 'live_tasks',
    parentColumn: 'task_id',
    onDelete: 'CASCADE',
    bodySql: `
      seq              INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id          TEXT NOT NULL REFERENCES live_tasks(task_id) ON DELETE CASCADE,
      conversation_key TEXT NOT NULL,
      at               INTEGER NOT NULL,
      type             TEXT NOT NULL,
      payload          TEXT NOT NULL
    `
  },
  {
    table: 'call_events',
    fkColumn: 'call_id',
    parentTable: 'calls',
    parentColumn: 'call_id',
    onDelete: 'CASCADE',
    bodySql: `
      seq          INTEGER PRIMARY KEY AUTOINCREMENT,
      call_id      TEXT NOT NULL REFERENCES calls(call_id) ON DELETE CASCADE,
      at           INTEGER NOT NULL,
      type         TEXT NOT NULL,
      from_status  TEXT,
      to_status    TEXT,
      payload      TEXT NOT NULL
    `
  },
  {
    table: 'call_transcripts',
    fkColumn: 'call_id',
    parentTable: 'calls',
    parentColumn: 'call_id',
    onDelete: 'CASCADE',
    bodySql: `
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      call_id  TEXT NOT NULL REFERENCES calls(call_id) ON DELETE CASCADE,
      at       INTEGER NOT NULL,
      speaker  TEXT NOT NULL,
      kind     TEXT NOT NULL,
      text     TEXT NOT NULL
    `
  },
  {
    table: 'calls',
    fkColumn: 'device_id',
    parentTable: 'call_devices',
    parentColumn: 'device_id',
    onDelete: 'SET NULL',
    bodySql: `
      call_id             TEXT PRIMARY KEY,
      correlation_id      TEXT NOT NULL,
      direction           TEXT NOT NULL,
      caller_type         TEXT NOT NULL,
      caller_identity     TEXT NOT NULL,
      recipient_type      TEXT NOT NULL,
      recipient_identity  TEXT NOT NULL,
      workspace           TEXT NOT NULL,
      agent_id            TEXT,
      session_id          TEXT,
      task_id             TEXT,
      device_id           TEXT REFERENCES call_devices(device_id) ON DELETE SET NULL,
      purpose_summary     TEXT NOT NULL,
      purpose_detail      TEXT,
      requested_priority  TEXT NOT NULL DEFAULT 'normal',
      effective_priority  TEXT NOT NULL DEFAULT 'normal',
      status              TEXT NOT NULL,
      end_reason          TEXT,
      detail              TEXT,
      created_at          INTEGER NOT NULL,
      ringing_at          INTEGER,
      answered_at         INTEGER,
      ended_at            INTEGER,
      updated_at          INTEGER NOT NULL
    `
  },
  {
    table: 'whatsapp_messages',
    fkColumn: 'jid',
    parentTable: 'whatsapp_contacts',
    parentColumn: 'jid',
    onDelete: 'CASCADE',
    bodySql: `
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jid TEXT REFERENCES whatsapp_contacts(jid) ON DELETE CASCADE,
      direction TEXT,
      text TEXT,
      created_at INTEGER,
      wa_id TEXT,
      sender_jid TEXT,
      sender_name TEXT,
      author_kind TEXT DEFAULT 'unknown',
      quoted_id TEXT,
      quoted_text TEXT,
      quoted_sender TEXT
    `
  },
  {
    table: 'whatsapp_reactions',
    fkColumn: 'chat_jid',
    parentTable: 'whatsapp_contacts',
    parentColumn: 'jid',
    onDelete: 'CASCADE',
    bodySql: `
      message_id TEXT NOT NULL,
      chat_jid TEXT NOT NULL REFERENCES whatsapp_contacts(jid) ON DELETE CASCADE,
      sender TEXT NOT NULL,
      emoji TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      PRIMARY KEY (message_id, sender)
    `
  },
  {
    table: 'ukg_ml_branches',
    fkColumn: 'base_entry_id',
    parentTable: 'ukg_ml_entries',
    parentColumn: 'id',
    onDelete: 'CASCADE',
    bodySql: `
      id             TEXT PRIMARY KEY,
      scope          TEXT NOT NULL,
      base_entry_id  TEXT NOT NULL REFERENCES ukg_ml_entries(id) ON DELETE CASCADE,
      title          TEXT NOT NULL,
      rationale      TEXT,
      status         TEXT NOT NULL DEFAULT 'open',
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    `
  },
  {
    table: 'ukg_ml_entries',
    fkColumn: 'chapter_id',
    parentTable: 'ukg_ml_chapters',
    parentColumn: 'id',
    onDelete: 'CASCADE',
    bodySql: `
      id            TEXT PRIMARY KEY,
      chapter_id    TEXT NOT NULL REFERENCES ukg_ml_chapters(id) ON DELETE CASCADE,
      title         TEXT NOT NULL,
      detail        TEXT,
      record_kind   TEXT NOT NULL DEFAULT 'note',
      record_ref    TEXT NOT NULL DEFAULT '',
      provenance    TEXT,
      confidence    REAL NOT NULL DEFAULT 1.0,
      importance    REAL NOT NULL DEFAULT 0.5,
      is_current    INTEGER NOT NULL DEFAULT 1,
      superseded_by TEXT,
      verified_at   INTEGER,
      branch_id     TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    `
  },
  {
    table: 'ukg_ml_chapters',
    fkColumn: 'book_id',
    parentTable: 'ukg_ml_books',
    parentColumn: 'id',
    onDelete: 'CASCADE',
    bodySql: `
      id           TEXT PRIMARY KEY,
      book_id      TEXT NOT NULL REFERENCES ukg_ml_books(id) ON DELETE CASCADE,
      slug         TEXT NOT NULL,
      title        TEXT NOT NULL,
      summary      TEXT,
      ordinal      INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    `
  },
  {
    table: 'ukg_ingest_queue',
    fkColumn: 'source_id',
    parentTable: 'ukg_sources',
    parentColumn: 'source_id',
    onDelete: 'CASCADE',
    bodySql: `
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id     TEXT NOT NULL REFERENCES ukg_sources(source_id) ON DELETE CASCADE,
      job_kind      TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending',
      attempts      INTEGER NOT NULL DEFAULT 0,
      next_run_at   INTEGER NOT NULL,
      last_error    TEXT,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    `
  },
  {
    table: 'ukg_assets',
    fkColumn: 'source_id',
    parentTable: 'ukg_sources',
    parentColumn: 'source_id',
    onDelete: 'SET NULL',
    bodySql: `
      asset_id         TEXT PRIMARY KEY,
      filename         TEXT,
      mime             TEXT,
      size_bytes       INTEGER,
      content_hash     TEXT NOT NULL,
      storage_ref      TEXT NOT NULL,
      source_id        TEXT REFERENCES ukg_sources(source_id) ON DELETE SET NULL,
      workspace        TEXT,
      session_id       TEXT,
      contact_id       TEXT,
      group_id         TEXT,
      captured_at      INTEGER,
      extraction_status TEXT NOT NULL DEFAULT 'pending',
      ocr_text_ref     TEXT,
      caption          TEXT,
      transcript_ref   TEXT,
      embedding_status TEXT NOT NULL DEFAULT 'pending',
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    `
  },
  {
    table: 'ukg_dead_letters',
    fkColumn: 'source_id',
    parentTable: 'ukg_sources',
    parentColumn: 'source_id',
    onDelete: 'SET NULL',
    bodySql: `
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id   TEXT REFERENCES ukg_sources(source_id) ON DELETE SET NULL,
      job_kind    TEXT,
      reason      TEXT,
      attempts    INTEGER NOT NULL DEFAULT 1,
      created_at  INTEGER NOT NULL
    `
  }
]

function tableExists(db: SqliteMigrationHandle, name: string): boolean {
  const rows = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .all(name)
  return rows.length > 0
}

function hasExpectedFk(db: SqliteMigrationHandle, spec: TableFkSpec): boolean {
  const fks = db.prepare(`PRAGMA foreign_key_list(${spec.table})`).all() as Array<{
    table: string
    from: string
    to: string
    on_delete?: string
  }>
  return fks.some(
    (fk) =>
      fk.table === spec.parentTable &&
      fk.from === spec.fkColumn &&
      (fk.on_delete ?? '').toUpperCase() === spec.onDelete
  )
}

function tableColumns(db: SqliteMigrationHandle, table: string): string[] {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return cols.map((c) => c.name)
}

function tableIndexDdls(db: SqliteMigrationHandle, table: string): string[] {
  const rows = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`)
    .all(table) as Array<{ sql: string }>
  return rows.map((r) => r.sql)
}

/**
 * Clean orphaned rows and rebuild any of the 17 v44 tables that do not yet
 * enforce their foreign-key constraint.
 *
 * Idempotent: tables that already have the expected FK are untouched.
 */
export function applyForeignKeysV44(db: SqliteMigrationHandle): { cleaned: number; rebuilt: string[] } {
  let cleaned = 0
  const rebuilt: string[] = []

  // Step 1: Clean up orphans in child-first order (repeat cascade cleanup on
  // multi-level hierarchies like ukg_ml_books → chapters → entries → branches).
  const cleanupOrder: readonly TableFkSpec[] = [
    // Deepest children first for hierarchies:
    ...V44_FK_TABLE_SPECS.filter((s) => s.table === 'ukg_ml_chapters'),
    ...V44_FK_TABLE_SPECS.filter((s) => s.table === 'ukg_ml_entries'),
    ...V44_FK_TABLE_SPECS.filter((s) => s.table === 'ukg_ml_branches'),
    ...V44_FK_TABLE_SPECS.filter((s) => s.table === 'calls'),
    ...V44_FK_TABLE_SPECS.filter((s) => s.table === 'call_events' || s.table === 'call_transcripts'),
    ...V44_FK_TABLE_SPECS.filter(
      (s) =>
        s.table !== 'ukg_ml_chapters' &&
        s.table !== 'ukg_ml_entries' &&
        s.table !== 'ukg_ml_branches' &&
        s.table !== 'calls' &&
        s.table !== 'call_events' &&
        s.table !== 'call_transcripts'
    )
  ]

  for (const spec of cleanupOrder) {
    if (!tableExists(db, spec.table) || !tableExists(db, spec.parentTable)) continue
    if (!SAFE_IDENT.test(spec.table) || !SAFE_IDENT.test(spec.fkColumn) || !SAFE_IDENT.test(spec.parentTable) || !SAFE_IDENT.test(spec.parentColumn)) {
      continue
    }
    const orphanCountRows = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM ${spec.table}
         WHERE ${spec.fkColumn} IS NOT NULL
           AND ${spec.fkColumn} NOT IN (SELECT ${spec.parentColumn} FROM ${spec.parentTable})`
      )
      .all() as Array<{ cnt: number }>
    const orphanCount = Number(orphanCountRows[0]?.cnt ?? 0)
    if (orphanCount > 0) {
      cleaned += orphanCount
      if (spec.onDelete === 'CASCADE') {
        db.exec(
          `DELETE FROM ${spec.table}
           WHERE ${spec.fkColumn} IS NOT NULL
             AND ${spec.fkColumn} NOT IN (SELECT ${spec.parentColumn} FROM ${spec.parentTable})`
        )
      } else {
        db.exec(
          `UPDATE ${spec.table}
           SET ${spec.fkColumn} = NULL
           WHERE ${spec.fkColumn} IS NOT NULL
             AND ${spec.fkColumn} NOT IN (SELECT ${spec.parentColumn} FROM ${spec.parentTable})`
        )
      }
    }
  }

  // Step 2: Rebuild every table missing its expected FK using the safe
  // create-copy-drop-rename pattern so parent tables are never renamed away.
  for (const spec of V44_FK_TABLE_SPECS) {
    if (!tableExists(db, spec.table)) continue
    if (hasExpectedFk(db, spec)) continue

    const tmpTable = `${spec.table}__v44_new`
    const indexSqls = tableIndexDdls(db, spec.table)
    const oldCols = tableColumns(db, spec.table)

    db.exec(`DROP TABLE IF EXISTS ${tmpTable}`)
    db.exec(`CREATE TABLE ${tmpTable} (${spec.bodySql})`)

    const newColSet = new Set(tableColumns(db, tmpTable))
    const sharedCols = oldCols.filter((c) => newColSet.has(c))
    if (sharedCols.length > 0) {
      const colList = sharedCols.join(', ')
      db.exec(`INSERT INTO ${tmpTable} (${colList}) SELECT ${colList} FROM ${spec.table}`)
    }

    db.exec(`DROP TABLE ${spec.table}`)
    db.exec(`ALTER TABLE ${tmpTable} RENAME TO ${spec.table}`)

    for (const idxSql of indexSqls) {
      db.exec(idxSql)
    }
    rebuilt.push(spec.table)
  }

  return { cleaned, rebuilt }
}

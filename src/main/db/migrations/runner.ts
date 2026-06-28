import type Database from 'better-sqlite3'

interface Migration {
  id: string
  description: string
  up: (db: Database.Database) => void
}

const MIGRATIONS: Migration[] = [
  {
    id: '001_initial',
    description: 'Create initial schema',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id          TEXT PRIMARY KEY,
          title       TEXT,
          workspace   TEXT NOT NULL DEFAULT 'assistant',
          platform    TEXT NOT NULL DEFAULT 'desktop',
          model       TEXT,
          created_at  INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          id           TEXT PRIMARY KEY,
          session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role         TEXT NOT NULL,
          content_json TEXT NOT NULL,
          created_at   INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
        CREATE INDEX IF NOT EXISTS idx_messages_session_time ON messages(session_id, created_at);
        CREATE TABLE IF NOT EXISTS todos (
          id          TEXT PRIMARY KEY,
          session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          text        TEXT NOT NULL,
          status      TEXT NOT NULL DEFAULT 'pending',
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_todos_session ON todos(session_id);
        CREATE TABLE IF NOT EXISTS pipeline_runs (
          id          TEXT PRIMARY KEY,
          pipeline_id TEXT NOT NULL,
          status      TEXT NOT NULL DEFAULT 'running',
          brief       TEXT,
          started_at  INTEGER NOT NULL,
          finished_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_pipeline_runs_started ON pipeline_runs(started_at DESC);
        CREATE TABLE IF NOT EXISTS usage (
          session_id    TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
          input_tokens  INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd      REAL NOT NULL DEFAULT 0,
          updated_at    INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_index (
          id          TEXT PRIMARY KEY,
          name        TEXT NOT NULL,
          exec        TEXT NOT NULL,
          icon        TEXT,
          categories  TEXT,
          source      TEXT NOT NULL,
          updated_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_app_index_name ON app_index(name);
        CREATE TABLE IF NOT EXISTS long_term_memory (
          id          TEXT PRIMARY KEY,
          session_id  TEXT,
          type        TEXT NOT NULL,
          content     TEXT NOT NULL,
          tags        TEXT,
          importance  INTEGER NOT NULL DEFAULT 3,
          created_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ltm_session ON long_term_memory(session_id);
        CREATE INDEX IF NOT EXISTS idx_ltm_content ON long_term_memory(content);
        CREATE TABLE IF NOT EXISTS workspace_state (
          key         TEXT PRIMARY KEY,
          value       TEXT NOT NULL,
          updated_at  INTEGER NOT NULL
        );
      `)
      try {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS long_term_memory_fts
          USING fts5(content, tags, content='long_term_memory', content_rowid='rowid');
        `)
      } catch { /* FTS5 not available — LIKE fallback */ }
    }
  },
  {
    id: '002_add_platform_column',
    description: 'Add platform column to sessions',
    up: (db) => {
      try {
        const cols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
        if (!cols.find((c) => c.name === 'platform')) {
          db.exec("ALTER TABLE sessions ADD COLUMN platform TEXT NOT NULL DEFAULT 'desktop'")
        }
      } catch { /* ignore */ }
    }
  }
]

export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `)

  const applied = new Set(
    (db.prepare('SELECT id FROM _migrations').all() as Array<{ id: string }>).map((r) => r.id)
  )

  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue
    console.log(`[migrations] Running ${m.id}: ${m.description}`)
    m.up(db)
    db.prepare('INSERT INTO _migrations (id, applied_at) VALUES (?, ?)').run(m.id, Date.now())
    console.log(`[migrations] ${m.id} complete`)
  }
}

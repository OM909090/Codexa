import { mkdirSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import Database from 'better-sqlite3'
import { createLogger } from '@shared/logger'
import type { IDatabaseService } from '../contracts'

const log = createLogger('db')

/** Table/column identifier allow-list for `addColumnIfMissing` (defense in
 *  depth against future callers passing dynamic input into raw SQL DDL —
 *  identifiers can't be parameterized in better-sqlite3). */
const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/**
 * SQLite-backed persistence for the main process, wrapping `better-sqlite3`.
 *
 * On construction it opens (creating the parent directory if needed)
 * `~/.config/codexa/codexa.db` and runs idempotent `CREATE TABLE IF NOT EXISTS`
 * migrations. Repositories never open their own connection — they take this
 * service and operate over the shared handle exposed by the `raw` getter.
 */
export class DatabaseService implements IDatabaseService {
  readonly path: string
  private readonly db: Database.Database

  constructor() {
    const dir = dirname(join(homedir(), '.config', 'codexa', 'codexa.db'))
    this.path = join(homedir(), '.config', 'codexa', 'codexa.db')
    // Restrictive perms on the config dir + db file: this database persists
    // chat transcripts, WhatsApp/Telegram message history, and knowledge-graph
    // facts (which can include secrets a user pasted) — it should never be
    // world/group-readable regardless of the process umask.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch { /* best-effort on pre-existing dirs */ }

    this.db = new Database(this.path)
    try { chmodSync(this.path, 0o600) } catch (err) { log.warn('could not chmod db file', err) }
    // WAL mode creates -wal/-shm sidecar files that also hold live data.
    try {
      chmodSync(`${this.path}-wal`, 0o600)
    } catch { /* file may not exist yet */ }
    try {
      chmodSync(`${this.path}-shm`, 0o600)
    } catch { /* file may not exist yet */ }
    // Pragmas: WAL for concurrent reads + durable-enough writes, FK enforcement.
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('busy_timeout = 5000')
    // Re-chmod after WAL mode creates the sidecar files (they don't exist
    // until the first write under WAL).
    try { chmodSync(`${this.path}-wal`, 0o600) } catch { /* may not exist yet */ }
    try { chmodSync(`${this.path}-shm`, 0o600) } catch { /* may not exist yet */ }

    this.migrate()
    log.info('opened database', this.path)
  }

  /**
   * The underlying better-sqlite3 handle. Exposed so repositories can prepare
   * statements against the shared connection.
   */
  get raw(): Database.Database {
    return this.db
  }

  close(): void {
    this.db.close()
  }

  /**
   * Incremental, idempotent schema setup, versioned via `PRAGMA user_version`.
   *
   * The legacy 0→1 step drops the chat tables once (they had an incompatible
   * shape in the previous app). Every later step is purely additive — new
   * tables are created with `IF NOT EXISTS` so upgrading NEVER wipes the
   * persisted chat history, WhatsApp threads, or token usage. This is what lets
   * conversations and contacts survive an app restart/upgrade.
   */
  private migrate(): void {
    const SCHEMA_VERSION = 9
    const current = this.db.pragma('user_version', { simple: true }) as number

    // All schema mutations run in ONE transaction so a mid-migration failure
    // rolls back cleanly instead of leaving a half-applied schema stamped at
    // the OLD user_version. (The FTS create below keeps its own try/catch so a
    // missing fts5 build is swallowed and never rolls back the rest.)
    const migrateTxn = this.db.transaction(() => {
    // 0 → 1: legacy/incompatible chat tables are dropped exactly once.
    if (current < 1) {
      log.warn('migrating db schema to v1 (dropping legacy chat tables)')
      this.db.exec(`
        DROP TABLE IF EXISTS messages;
        DROP TABLE IF EXISTS sessions;
        DROP TABLE IF EXISTS usage;
      `)
    }
    // Additive DDL only needs to run while actually upgrading. Once the
    // database is stamped at the current version, re-running dozens of
    // `CREATE ... IF NOT EXISTS` / `PRAGMA table_info` statements on every
    // launch is pure overhead — skip it. (Statements remain idempotent, so
    // this is a startup-cost optimization, not a correctness change.)
    if (current < SCHEMA_VERSION) {
      log.info(`migrating db schema ${current} → ${SCHEMA_VERSION} (additive)`)

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        workspace TEXT,
        platform TEXT,
        created_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        role TEXT,
        content TEXT,
        meta TEXT,
        created_at INTEGER
      );

      -- Episodic memory: one row per completed agent task (v6, additive). Lets
      -- the agent recall what it did, learn from failures, and avoid repeating
      -- mistakes across sessions/workspaces. Built deterministically from the
      -- task trail (no LLM). Purely additive — never touches existing history.
      CREATE TABLE IF NOT EXISTS episodes (
        id            TEXT PRIMARY KEY,
        session_id    TEXT,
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
      );

      CREATE TABLE IF NOT EXISTS usage (
        session_id TEXT PRIMARY KEY,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cost_usd REAL DEFAULT 0,
        updated_at INTEGER
      );

      -- Append-only usage ledger: one row per usage delta, stamped with the
      -- workspace and wall-clock time so totals can be bucketed precisely by
      -- calendar month and split per workspace. The cumulative usage table
      -- above still powers all-time/per-session totals; this ledger is purely
      -- additive (fresh installs and upgrades both get it via IF NOT EXISTS),
      -- so no historical data is ever lost.
      CREATE TABLE IF NOT EXISTS usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        workspace TEXT,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cost_usd REAL DEFAULT 0,
        created_at INTEGER
      );

      -- WhatsApp contact registry (survives restart so a relink is not needed
      -- just to repopulate the contact list).
      CREATE TABLE IF NOT EXISTS whatsapp_contacts (
        jid TEXT PRIMARY KEY,
        name TEXT,
        status TEXT,
        phone TEXT,
        country TEXT,
        flag TEXT,
        paused INTEGER DEFAULT 0,
        last_active_at INTEGER,
        updated_at INTEGER
      );

      -- WhatsApp per-thread message log (so a conversation reopens with its
      -- history instead of an empty pane after a restart).
      CREATE TABLE IF NOT EXISTS whatsapp_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jid TEXT,
        direction TEXT,
        text TEXT,
        created_at INTEGER
      );

      -- Shared artifact store (v7, additive): the durable hand-off surface for
      -- subagents. Instead of dumping large text between agents, work is written
      -- once as a named artifact (latest version kept) and referenced by name,
      -- scoped to the conversation. Purely additive — never touches history.
      CREATE TABLE IF NOT EXISTS artifacts (
        id         TEXT PRIMARY KEY,
        scope      TEXT NOT NULL,
        workspace  TEXT,
        name       TEXT NOT NULL,
        kind       TEXT,
        content    TEXT,
        producer   TEXT,
        version    INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages (session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions (created_at);
      CREATE INDEX IF NOT EXISTS idx_episodes_ws ON episodes (workspace, ended_at);
      CREATE INDEX IF NOT EXISTS idx_episodes_outcome ON episodes (workspace, outcome, ended_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_scope_name ON artifacts (scope, name);
      CREATE INDEX IF NOT EXISTS idx_artifacts_scope ON artifacts (scope, updated_at);

      -- Marketplace registry (v8, additive): installed MCP servers + skills.
      -- Metadata store only — installing an MCP server records its launch spec
      -- here; enabling it connects on demand (lazy). Skills store their prompt
      -- addon. Purely additive, never touches chat history.
      CREATE TABLE IF NOT EXISTS marketplace (
        id           TEXT PRIMARY KEY,
        type         TEXT NOT NULL,
        name         TEXT NOT NULL,
        description  TEXT,
        source       TEXT,
        install_json TEXT,
        enabled      INTEGER NOT NULL DEFAULT 1,
        installed_at INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_marketplace_type ON marketplace (type, enabled);
      CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events (created_at);
      CREATE INDEX IF NOT EXISTS idx_usage_events_ws ON usage_events (workspace, created_at);
      CREATE INDEX IF NOT EXISTS idx_wa_messages_jid ON whatsapp_messages (jid, id);
      CREATE INDEX IF NOT EXISTS idx_wa_contacts_active ON whatsapp_contacts (last_active_at);

      -- ── Knowledge graph (v5, additive) ───────────────────────────────────
      -- A local, cross-session property graph derived from everything already
      -- stored (sessions, messages, contacts, identity memories, tool calls).
      -- Purely additive: CREATE ... IF NOT EXISTS, no drops, so upgrading never
      -- touches chat history, WhatsApp threads, or usage. See KG-PLAN §3.4.
      CREATE TABLE IF NOT EXISTS kg_nodes (
        id             TEXT PRIMARY KEY,
        type           TEXT NOT NULL,
        name           TEXT NOT NULL,
        norm_name      TEXT NOT NULL,
        summary        TEXT,
        scope          TEXT NOT NULL DEFAULT 'global',
        owner_private  INTEGER NOT NULL DEFAULT 0,
        confidence     REAL NOT NULL DEFAULT 1.0,
        props          TEXT,
        mention_count  INTEGER NOT NULL DEFAULT 1,
        valid_from     INTEGER,
        valid_to       INTEGER,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL,
        invalidated_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS kg_edges (
        id             TEXT PRIMARY KEY,
        source_id      TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
        target_id      TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
        rel            TEXT NOT NULL,
        scope          TEXT NOT NULL DEFAULT 'global',
        owner_private  INTEGER NOT NULL DEFAULT 0,
        confidence     REAL NOT NULL DEFAULT 1.0,
        weight         REAL NOT NULL DEFAULT 1.0,
        props          TEXT,
        valid_from     INTEGER,
        valid_to       INTEGER,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL,
        invalidated_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS kg_node_sources (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id      TEXT REFERENCES kg_nodes(id) ON DELETE CASCADE,
        edge_id      TEXT REFERENCES kg_edges(id) ON DELETE CASCADE,
        source_kind  TEXT NOT NULL,
        source_ref   TEXT NOT NULL,
        session_id   TEXT,
        workspace    TEXT,
        quote        TEXT,
        created_at   INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kg_extract_state (
        scope              TEXT PRIMARY KEY,
        last_message_id    INTEGER NOT NULL DEFAULT 0,
        last_wa_message_id INTEGER NOT NULL DEFAULT 0,
        updated_at         INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_kg_nodes_type     ON kg_nodes (type);
      CREATE INDEX IF NOT EXISTS idx_kg_nodes_scope    ON kg_nodes (scope);
      CREATE INDEX IF NOT EXISTS idx_kg_nodes_normname ON kg_nodes (type, norm_name);
      CREATE INDEX IF NOT EXISTS idx_kg_nodes_live     ON kg_nodes (invalidated_at);
      CREATE INDEX IF NOT EXISTS idx_kg_edges_source   ON kg_edges (source_id);
      CREATE INDEX IF NOT EXISTS idx_kg_edges_target   ON kg_edges (target_id);
      CREATE INDEX IF NOT EXISTS idx_kg_edges_rel      ON kg_edges (rel);
      CREATE INDEX IF NOT EXISTS idx_kg_srcs_node      ON kg_node_sources (node_id);
      CREATE INDEX IF NOT EXISTS idx_kg_srcs_edge      ON kg_node_sources (edge_id);
      CREATE INDEX IF NOT EXISTS idx_kg_srcs_workspace ON kg_node_sources (workspace);
    `)

    // 2 → 3: add the `paused` column to pre-existing whatsapp_contacts tables
    // (CREATE TABLE IF NOT EXISTS above only adds it for fresh installs). Guard
    // against re-adding it so the migration stays idempotent.
    this.addColumnIfMissing('whatsapp_contacts', 'paused', 'INTEGER DEFAULT 0')

    // 5 → 6: add the `meta` column to pre-existing messages tables so the tool
    // trail (assistant tool_use blocks + compact tool_result blocks) persists
    // alongside each turn. Additive + guarded — existing rows keep NULL meta and
    // load as plain text (back-compat).
    this.addColumnIfMissing('messages', 'meta', 'TEXT')

    // Full-text search over node names/summaries for the UI + lexical retrieval.
    // FTS5 is usually compiled into better-sqlite3, but guard it: if the virtual
    // table can't be created, the repository transparently falls back to LIKE.
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS kg_nodes_fts USING fts5(
          name, summary, node_id UNINDEXED
        );
      `)
    } catch (err) {
      log.warn('kg_nodes_fts unavailable (fts5 not compiled in); using LIKE fallback', err)
    }

    // 8 → 9: multi-agent orchestration knowledge base (v9, additive). One
    // run row per Swarm analysis over a project root, plus its slices,
    // dependency edges, and findings. Purely additive — a run is a disposable
    // snapshot the user can clear at will; nothing here touches chat history.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orch_runs (
        id            TEXT PRIMARY KEY,
        workspace     TEXT,
        root          TEXT,
        goal          TEXT,
        phase         TEXT,
        total_files   INTEGER DEFAULT 0,
        total_loc     INTEGER DEFAULT 0,
        slice_count   INTEGER DEFAULT 0,
        finding_count INTEGER DEFAULT 0,
        report        TEXT,
        created_at    INTEGER,
        updated_at    INTEGER
      );

      CREATE TABLE IF NOT EXISTS orch_slices (
        id         TEXT PRIMARY KEY,
        run_id     TEXT,
        name       TEXT,
        path       TEXT,
        file_count INTEGER DEFAULT 0,
        loc        INTEGER DEFAULT 0,
        fan_in     INTEGER DEFAULT 0,
        status     TEXT,
        summary    TEXT
      );

      CREATE TABLE IF NOT EXISTS orch_edges (
        run_id TEXT,
        src    TEXT,
        dst    TEXT,
        weight INTEGER DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS orch_findings (
        id         TEXT PRIMARY KEY,
        run_id     TEXT,
        slice_id   TEXT,
        severity   TEXT,
        category   TEXT,
        title      TEXT,
        file       TEXT,
        line       INTEGER,
        status     TEXT,
        created_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_orch_slices_run   ON orch_slices (run_id);
      CREATE INDEX IF NOT EXISTS idx_orch_edges_run    ON orch_edges (run_id);
      CREATE INDEX IF NOT EXISTS idx_orch_findings_run ON orch_findings (run_id);
    `)

      this.db.pragma(`user_version = ${SCHEMA_VERSION}`)
    }
    })
    migrateTxn()
  }

  /**
   * Add a column to a table only when it isn't already present (idempotent).
   * `table`/`column` are only ever called with hardcoded literals today, but
   * SQL identifiers can't be parameterized in better-sqlite3 — this assertion
   * is defense-in-depth against a future caller accidentally passing dynamic
   * input into raw DDL.
   */
  private addColumnIfMissing(table: string, column: string, definition: string): void {
    if (!SAFE_IDENTIFIER_RE.test(table) || !SAFE_IDENTIFIER_RE.test(column)) {
      log.error(`refusing unsafe identifier in migration: ${table}.${column}`)
      return
    }
    try {
      const cols = this.db.pragma(`table_info(${table})`) as Array<{ name: string }>
      if (cols.some((c) => c.name === column)) return
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
      log.info(`migrated: added ${table}.${column}`)
    } catch (err) {
      log.error(`failed to add column ${table}.${column}`, err)
    }
  }
}

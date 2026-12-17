import { mkdirSync, renameSync } from 'node:fs'
import { basename } from 'node:path'
import { report } from './ErrorReporter'
import Database from 'better-sqlite3'
import { createLogger } from '@shared/logger'
import { dataDir, dbFile, chmodIfPosix } from './paths'
import type { IDatabaseService } from '../contracts'
import { retireStudioWorkspace as relabelStudioRows } from './migrations/retireStudioWorkspace'
import { applyForeignKeysV44 } from './migrations/foreignKeysV44'

const log = createLogger('db')

/**
 * Complete list of expected core tables verified by `hasCoreTables()` on boot
 * so partial migration failures in any subsystem trigger idempotent self-heal.
 */
export const EXPECTED_CORE_TABLES: readonly string[] = [
  'sessions',
  'messages',
  'conversation_sessions',
  'episodes',
  'working_memory',
  'working_notes',
  'context_state',
  'live_tasks',
  'live_task_events',
  'call_devices',
  'calls',
  'call_events',
  'call_transcripts',
  'recipes',
  'embeddings',
  'profile',
  'usage',
  'usage_events',
  'whatsapp_contacts',
  'whatsapp_messages',
  'whatsapp_reactions',
  'whatsapp_outbox',
  'whatsapp_dead_letters',
  'artifacts',
  'artifact_versions',
  'marketplace',
  'mcp_registry',
  'mcp_registry_sync',
  'kg_nodes',
  'kg_edges',
  'kg_node_sources',
  'kg_extract_state',
  'agent_comm',
  'ukg_sources',
  'ukg_ingest_queue',
  'ukg_ingest_cursors',
  'ukg_dead_letters',
  'ukg_assets',
  'ukg_ml_books',
  'ukg_ml_chapters',
  'ukg_ml_entries',
  'ukg_ml_branches',
  'ukg_ml_revisions',
  'ukg_embed_jobs',
  'telegram_outbox',
  'task_workspaces',
  'wa_capture_cursor',
  'wa_workers',
  'wa_instructions',
  'wa_worker_tasks',
  'wa_relays',
  'wa_master_events'
]

/** Table/column identifier allow-list for `addColumnIfMissing` (defense in
 *  depth against future callers passing dynamic input into raw SQL DDL —
 *  identifiers can't be parameterized in better-sqlite3). */
const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/**
 * Report a failed permission tightening on the database or one of its sidecars.
 * A not-yet-created sidecar (ENOENT) is expected and ignored; anything else
 * means the file may remain readable by other users on the machine, which is a
 * genuine exposure and must never be silent — the database persists chat
 * transcripts, WhatsApp/Telegram history, and knowledge-graph facts.
 */
function warnPerms(target: string, err: unknown): void {
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return
  log.warn(`could not restrict permissions on ${target} — it may be readable by other users`, err)
}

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
    const dir = dataDir()
    this.path = dbFile()
    // Restrictive perms on the config dir + db file: this database persists
    // chat transcripts, WhatsApp/Telegram message history, and knowledge-graph
    // facts (which can include secrets a user pasted) — it should never be
    // world/group-readable regardless of the process umask.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // A failed chmod means the directory holding transcripts, message history
    // and knowledge-graph facts may stay group/world-readable. That is a real
    // exposure, so it is never swallowed — even though it must not abort boot.
    try { chmodIfPosix(dir, 0o700) } catch (err) { warnPerms(dir, err) }

    // Opening the handle can fail (corrupt file, WAL lock held by another
    // process, unreadable path). Without a guard the raw better-sqlite3 error
    // would propagate up and crash the entire main process during boot. Wrap
    // it so the failure surfaces as a clear, actionable message; behavior is
    // otherwise identical (a working DB opens exactly as before).
    try {
      this.db = new Database(this.path)
      // Set busy_timeout BEFORE quick_check(1) so transient lock contention
      // during startup waits instead of throwing SQLITE_BUSY and risking a
      // false-positive corruption quarantine.
      this.db.pragma('busy_timeout = 5000')
      // INTEGRITY CHECK on open. A file that opens fine can still be corrupt —
      // SQLite only notices when it reaches a damaged page, which may be hours
      // later, mid-write, in a repository call that has no way to recover.
      // `quick_check` is a bounded structural check (not the full
      // `integrity_check` page scan), so it costs milliseconds on a healthy file.
      this.assertIntegrityOrQuarantine()
    } catch (err) {
      // DISTINGUISH corruption from an environment failure. Both used to produce
      // the same message and the same `suggestedAction`, so a user with a wrong-ABI
      // native binding was told to delete their database — and a user with a genuinely
      // corrupt database was left with a file that bricked every subsequent boot,
      // with no backup taken. `ConfigService` and the scheduler both quarantine their
      // corrupt state files; the database, the most valuable of the three, did not.
      const message = err instanceof Error ? err.message : String(err)
      const corrupt = /malformed|not a database|corrupt|encrypted/i.test(message)
      if (corrupt) {
        // The handle may already be OPEN (the file opened, then failed quick_check).
        // Close it before moving the file: renaming an open database leaves this
        // connection writing (and checkpointing its WAL) into the quarantined copy,
        // and on Windows the rename itself fails while the handle is held.
        const opened = (this as unknown as { db?: Database.Database }).db
        if (opened?.open) {
          try {
            opened.close()
          } catch (closeErr) {
            log.warn('could not close the corrupt database before moving it aside:', closeErr)
          }
        }
        const moved = this.quarantineCorruptFile()
        if (moved) {
          log.error(`database at ${this.path} is corrupt — moved aside to ${moved}; starting with a fresh database`)
          try {
            this.db = new Database(this.path)
            this.db.pragma('busy_timeout = 5000')
          } catch (retryErr) {
            log.error(`database at ${this.path} is corrupt and fresh creation failed:`, retryErr)
            throw new Error(
              `Database (${basename(this.path)}) is corrupt and a fresh one could not be created: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`
            )
          }
        } else {
          log.error(`database at ${this.path} is corrupt and could not be moved aside:`, err)
          throw new Error(
            `Database (${basename(this.path)}) is corrupt and could not be moved aside. Move or delete it manually, then restart.`
          )
        }
      } else {
        // NOT corruption: a locked WAL, an unreadable path, or — most commonly — a
        // better-sqlite3 built for the wrong ABI. Deleting the database would not
        // help and would lose data, so say what this actually is.
        log.error('failed to open database', this.path, err)
        throw new Error(
          `Failed to open database (${basename(this.path)}): ${message}. ` +
            'This is usually a native-module problem rather than a damaged file — try `npm run rebuild` before touching the database.'
        )
      }
    }
    try { chmodIfPosix(this.path, 0o600) } catch (err) { log.warn('could not chmod db file', err) }
    // WAL mode creates -wal/-shm sidecar files that also hold live data.
    // The WAL/SHM sidecars hold live data too. They may legitimately not exist
    // yet (ENOENT — WAL mode hasn't created them), which `warnPerms` ignores;
    // any other failure is a permissions exposure and is reported.
    try {
      chmodIfPosix(`${this.path}-wal`, 0o600)
    } catch (err) { warnPerms(`${this.path}-wal`, err) }
    try {
      chmodIfPosix(`${this.path}-shm`, 0o600)
    } catch (err) { warnPerms(`${this.path}-shm`, err) }
    // Pragmas: WAL for concurrent reads + balanced durability/throughput, FK enforcement.
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma('wal_autocheckpoint = 1000')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('busy_timeout = 5000')
    // Re-chmod after WAL mode creates the sidecar files (they don't exist
    // until the first write under WAL).
    try { chmodIfPosix(`${this.path}-wal`, 0o600) } catch (err) { warnPerms(`${this.path}-wal`, err) }
    try { chmodIfPosix(`${this.path}-shm`, 0o600) } catch (err) { warnPerms(`${this.path}-shm`, err) }

    this.migrate()
    log.info('opened database', this.path)
  }

  /**
   * Throw when the open database fails a structural check.
   *
   * `PRAGMA quick_check` returns the single row `ok` on a healthy file. It is the
   * bounded variant of `integrity_check` (it skips the full page scan), so this is
   * cheap enough to run on every boot — which is the point: corruption discovered at
   * open time can be quarantined, while corruption discovered mid-write cannot.
   */
  private assertIntegrityOrQuarantine(): void {
    const rows = this.db.pragma('quick_check(1)') as Array<Record<string, unknown>>
    const first = rows[0]
    const verdict = first ? String(Object.values(first)[0] ?? '') : ''
    if (verdict.toLowerCase() !== 'ok') {
      throw new Error(`database failed its integrity check: ${verdict || 'unknown'} (file is malformed)`)
    }
  }

  /**
   * Move a corrupt database file (and its WAL/SHM sidecars) aside, returning the
   * new path or null when it could not be moved.
   *
   * Renamed rather than deleted: the file holds the user's entire chat history,
   * message archive and knowledge graph, and even a damaged SQLite file is often
   * substantially recoverable with `.recover`. Silently destroying it would be the
   * worst possible response to corruption. Mirrors `ConfigService.backupCorrupt`.
   */
  private quarantineCorruptFile(): string | null {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = `${this.path}.corrupt-${stamp}`
    try {
      renameSync(this.path, target)
    } catch (err) {
      log.error('could not move the corrupt database aside; its contents may be unrecoverable:', err)
      return null
    }
    // Sidecars belong to the old file; leaving them (including a rollback
    // `-journal` from a crashed non-WAL session) would corrupt the fresh DB.
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try {
        renameSync(`${this.path}${suffix}`, `${target}${suffix}`)
      } catch (err) {
        // Normally ENOENT (no WAL/journal yet). Anything else is worth a line
        // but must not stop the recovery.
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          log.warn(`could not move ${this.path}${suffix} aside:`, err)
        }
      }
    }
    return target
  }

  /**
   * Are the tables every boot depends on present?
   *
   * A representative subset, not an exhaustive list: if these exist the additive
   * DDL has run to completion at least once, and if any is missing the schema is
   * incomplete regardless of what `user_version` claims. Kept cheap — one query
   * against `sqlite_master`.
   */
  private hasCoreTables(): boolean {
    try {
      const placeholders = EXPECTED_CORE_TABLES.map(() => '?').join(', ')
      const rows = this.db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${placeholders})`)
        .all(...EXPECTED_CORE_TABLES) as Array<{ name: string }>
      return rows.length === EXPECTED_CORE_TABLES.length
    } catch (err) {
      // If we cannot even read sqlite_master, assume incomplete and let the
      // idempotent DDL run — the safe direction.
      log.warn('could not inspect the schema; assuming it needs the additive DDL:', err)
      return false
    }
  }

  /**
   * The underlying better-sqlite3 handle. Exposed so repositories can prepare
   * statements against the shared connection.
   */
  get raw(): Database.Database {
    return this.db
  }

  close(): void {
    if (this.db.open) {
      try {
        this.db.pragma('wal_checkpoint(TRUNCATE)')
      } catch (err) {
        log.debug('wal_checkpoint(TRUNCATE) on close skipped:', err)
      }
      this.db.close()
    }
  }

  /**
   * Relabel every persisted `studio` workspace/scope value to `assistant`
   * (schema v31). Nothing is deleted; see `migrations/retireStudioWorkspace`.
   */
  private retireStudioWorkspace(): void {
    const changed = relabelStudioRows(this.db, (sql, err) =>
      log.debug('studio retirement step skipped', { sql, err })
    )
    if (changed > 0) log.info(`retired the Content Studio workspace: ${changed} row(s) now belong to the Assistant`)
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
    // 27: adds the three hot-path indexes the audit found missing
    // (messages(session_id, created_at), sessions(workspace, created_at),
    // usage_events(session_id)). The shared `IF NOT EXISTS` block only runs when the
    // version is behind, so the bump is what applies them to an existing install.
    // 28: CHILD SESSIONS — `sessions.parent_session_id/agent_id/agent_role`, so
    // a delegated task has a real (nested) session identity that survives a restart.
    // 29: MCP CAPABILITY DISCOVERY — the `mcp_registry` + `mcp_registry_sync`
    // cache (so discovery is offline-capable and the registry is never a live
    // dependency of an agent turn) plus per-install health/provenance columns on
    // `marketplace` (health_state, error_count, tool_surface_hash, pinned_version,
    // risk_score/band) so a server's behaviour and the terms it was approved under
    // survive a restart.
    // 30: STRUCTURED NOTES — the `working_notes` table (one row per scope), the
    // agent's durable free-form scratchpad written via `update_notes` and pinned
    // back into every turn as a volatile block. A SEPARATE table (not a column on
    // `working_memory`) so clearing an emptied PLAN never wipes the NOTES that
    // share a scope — the two are independent working-memory lanes.
    // 31: the built-in Content Studio workspace was retired; its persisted rows
    // are relabelled to `assistant` (see retireStudioWorkspace).
    // 32: LIVE-CONTEXT LEDGER — the `context_state` table (compaction watermark,
    // meter calibration and last reading per scope) and `usage_events.purpose`
    // (marks the compaction summarizer's calls so they never seed the gauge).
    // 33: LIVE RUNTIME — `live_tasks` (one row per delegated background task) and
    // `live_task_events` (the append-only event log each task view folds from),
    // so a voice session's tasks, findings and open questions survive a restart.
    // 34: VOICE CALLS — `call_devices` (paired phones), `calls` (one row per
    // call, status denormalized from `call_events`), `call_events` (the
    // append-only lifecycle log) and `call_transcripts`. The transcript table
    // carries an explicit `kind` column because a VERBATIM transcript, a
    // generated summary, an explicit user decision, an inferred preference and
    // an unresolved question are five DIFFERENT things — and a model-generated
    // summary must never be readable as user approval.
    // 35: UNIFIED KNOWLEDGE (v35, additive). Canonical durable source store +
    // ingestion queue/cursors/dead-letters, asset registry, memory-book index,
    // and embedding-job queue for the unified KG/memory-book/multimodal/cloud
    // embeddings architecture. All tables are new; no existing table is
    // altered, so upgrading never touches chat history or the existing graph.
    // 40: REMOVE THE RETIRED MULTI-AGENT ORCHESTRATION TABLES. The swarm runtime
    // and the earlier orchestration snapshot store behind it are gone from the
    // codebase; their tables are DROPPED here (`swarm_runs`, `swarm_agents`,
    // `swarm_doc`, `swarm_messages`, `swarm_trace`, `subagent_results`, and
    // `orch_runs`/`orch_slices`/`orch_edges`/`orch_findings`). Child sessions
    // were excluded from every list path, so they were already unreachable;
    // dropping removes the dead rows cleanly. Nothing else is touched — chat
    // history, KG, episodes and usage are preserved.
    // 42: SESSION METADATA — durable pin / archive / rename for sessions
    // (`sessions.custom_title/pinned/archived`). `custom_title` is a display
    // override only: the agent's auto-titling writes `title`, never this
    // column, so a rename can never be clobbered by the next turn. `pinned` /
    // `archived` are 0/1 flags (default 0); old rows read as unpinned and
    // unarchived (back-compat). (v41 was the WhatsApp master–worker system.)
    // 43: WHATSAPP QUOTES + REACTIONS — quoted replies and reaction chips
    // survive a restart. `whatsapp_messages` gains `quoted_id/quoted_text/
    // quoted_sender` (the message a reply quotes + who wrote it) and the new
    // `whatsapp_reactions` table holds one row per (message, reacting sender),
    // so a sender switching emoji overwrites their row and removing it deletes
    // the row. Old rows read NULL/empty for the quote and no reactions —
    // back-compat; the Go bridge's `messages.db` gets the same columns/table
    // from its own migration (see `NewMessageStore` in main.go).
    // 44: REFERENTIAL INTEGRITY — add FOREIGN KEY constraints (ON DELETE
    // CASCADE / SET NULL) across 17 child tables (`messages`, `episodes`,
    // `usage`, `usage_events`, `context_state`, `live_task_events`, `calls`,
    // `call_events`, `call_transcripts`, `whatsapp_messages`,
    // `whatsapp_reactions`, `ukg_ml_chapters`, `ukg_ml_entries`,
    // `ukg_ml_branches`, `ukg_ingest_queue`, `ukg_assets`, `ukg_dead_letters`)
    // and clean up orphaned rows via versioned table-rebuild migration.
    // 45: SCHEMA HYGIENE & SYNC — add kg_nodes_fts sync triggers, add
    // idx_calls_status_created covering index, drop redundant idx_messages_session
    // (shadowed by idx_messages_session_created), and stop creating deprecated
    // ukg_memory_index on fresh installs.
    // 46: nullable usage provenance. Historical rows have no reliable source tag.
    const SCHEMA_VERSION = 47
    /**
     * Schema version the one-off post-migration VACUUM belongs to.
     *
     * The v17 migration deleted a large number of `kg_node_sources` rows, so the
     * file needed compacting once. Any database already at 17 or above has been
     * compacted, so it must NOT be rewritten again — bumping SCHEMA_VERSION for an
     * unrelated reason should not cost the user a full-file VACUUM on boot.
     */
    const VACUUM_UPTO = 17
    const current = this.db.pragma('user_version', { simple: true }) as number
    const needsFkRebuildV44 = current > 0 && current < 44
    // SQLite requires foreign_keys = OFF outside the transaction when rebuilding
    // tables in place; restored immediately in `finally` below.
    if (needsFkRebuildV44) this.db.pragma('foreign_keys = OFF')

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
    // SELF-HEAL: the additive DDL runs when upgrading OR when a table is missing.
    //
    // The version stamp was treated as proof that the schema matches. It is not:
    // `user_version` is a single integer, and once it reads `SCHEMA_VERSION` the
    // entire `CREATE TABLE IF NOT EXISTS` block was skipped forever. A table lost
    // to a partial migration, a failed VACUUM, a restored-from-backup file or a
    // manual `DROP` was therefore never recreated — every query against it failed
    // for the life of the install, and the only recovery was deleting the database.
    //
    // `IF NOT EXISTS` makes the block idempotent by construction, so running it
    // when something is missing costs one extra pass and restores the schema.
    const schemaComplete = this.hasCoreTables()
    if (current < SCHEMA_VERSION || !schemaComplete) {
      if (schemaComplete) log.info(`migrating db schema ${current} → ${SCHEMA_VERSION} (additive)`)
      else log.warn('database is missing expected tables — re-running the additive schema to self-heal')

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
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT,
        content TEXT,
        meta TEXT,
        created_at INTEGER
      );

      -- Logical conversation → durable session mapping (v10). Workspaces such
      -- as WhatsApp have one isolated conversation per remote JID; keeping this
      -- mapping only in ChatService made every contact start a new agent session
      -- after an app restart even though the transcript was still on disk.
      CREATE TABLE IF NOT EXISTS conversation_sessions (
        conversation_key TEXT PRIMARY KEY,
        session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        workspace        TEXT NOT NULL,
        updated_at       INTEGER NOT NULL
      );

      -- Episodic memory: one row per completed agent task (v6, additive). Lets
      -- the agent recall what it did, learn from failures, and avoid repeating
      -- mistakes across sessions/workspaces. Built deterministically from the
      -- task trail (no LLM). Purely additive — never touches existing history.
      CREATE TABLE IF NOT EXISTS episodes (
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
      );

      -- Tier-1 working memory (v20, additive): the agent's CURRENT PLAN — its
      -- write_todos checklist — per conversation scope, so the plan survives a
      -- restart and is re-pinned into the next turn instead of evaporating.
      -- Overwrite semantics (one row per scope). Purely additive — empty on
      -- upgrade, never touches existing history.
      CREATE TABLE IF NOT EXISTS working_memory (
        scope      TEXT PRIMARY KEY,
        plan       TEXT,
        updated_at INTEGER
      );

      -- Structured NOTES (v30, additive): the agent's durable free-form
      -- scratchpad — its update_notes memory-file — per conversation scope, so
      -- decisions/state it chose to record survive a compaction/restart and are
      -- re-pinned into the next turn as a volatile block. Overwrite semantics
      -- (one row per scope). Kept in its OWN table rather than a working_memory
      -- column so clearing an emptied plan never wipes the notes for that scope.
      -- Purely additive — empty on upgrade, never touches existing history.
      CREATE TABLE IF NOT EXISTS working_notes (
        scope      TEXT PRIMARY KEY,
        notes      TEXT,
        updated_at INTEGER
      );

      -- LIVE-CONTEXT LEDGER (v32, additive), one row per conversation scope:
      --   • watermark_*: the last transcript row (messages.id) already folded
      --     into the session summary. A restored conversation replays ONLY the
      --     rows after it, so a compaction survives a restart / workspace switch
      --     instead of the whole transcript being re-sent (and re-compacted).
      --   • ledger: the calibration (real ÷ estimated input), peak and
      --     compaction count behind the context meter.
      --   • snapshot: the last ContextState reading, so a restored session's
      --     gauge shows what it showed when it was last used.
      -- session_id is the session the scope was bound to when last written; a
      -- deleted session's rows are removed with it.
      CREATE TABLE IF NOT EXISTS context_state (
        scope             TEXT PRIMARY KEY,
        session_id        TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        watermark_session TEXT,
        watermark_id      INTEGER,
        ledger            TEXT,
        snapshot          TEXT,
        updated_at        INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_context_state_session ON context_state (session_id, updated_at);

      -- LIVE RUNTIME (v33, additive). A voice session's main assistant delegates
      -- work to sandboxed background tasks that report STRUCTURED events; the
      -- conversation is built from those events, never from a worker's prose.
      --   • live_tasks: one row per task. status is denormalized from the event
      --     log (written in the same step as each status-moving event), ordinal
      --     is the per-conversation "task 3" handle, seen_seq/told_seq are the
      --     main assistant's watermarks (what it has seen / already told the
      --     owner), so nothing is announced twice across a restart.
      --   • live_task_events: the append-only log (seq is global and monotonic).
      CREATE TABLE IF NOT EXISTS live_tasks (
        task_id           TEXT PRIMARY KEY,
        ordinal           INTEGER NOT NULL,
        conversation_key  TEXT NOT NULL,
        workspace         TEXT NOT NULL,
        title             TEXT NOT NULL,
        goal              TEXT NOT NULL,
        status            TEXT NOT NULL,
        session_id        TEXT,
        parent_session_id TEXT,
        grants            TEXT,
        root              TEXT NOT NULL,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL,
        seen_seq          INTEGER NOT NULL DEFAULT 0,
        told_seq          INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_live_tasks_conversation ON live_tasks (conversation_key, created_at);
      CREATE INDEX IF NOT EXISTS idx_live_tasks_status ON live_tasks (status);
      CREATE TABLE IF NOT EXISTS live_task_events (
        seq              INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id          TEXT NOT NULL REFERENCES live_tasks(task_id) ON DELETE CASCADE,
        conversation_key TEXT NOT NULL,
        at               INTEGER NOT NULL,
        type             TEXT NOT NULL,
        payload          TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_live_task_events_task ON live_task_events (task_id, seq);
      CREATE INDEX IF NOT EXISTS idx_live_task_events_conversation ON live_task_events (conversation_key, seq);

      -- VOICE CALLS (v34, additive). Two-way agent↔owner calling. Everything is
      -- additive and empty on upgrade; no existing table is touched.
      --   • call_devices: paired phones. push_token is the FCM registration
      --     token — a credential, so it is never logged and never leaves the main
      --     process except over the authenticated mobile API.
      --   • calls: one row per call. status is denormalized from call_events
      --     (written in the same step as each status-moving event) so a history
      --     list never has to fold the log. workspace is the authorization
      --     boundary for the whole call. requested_priority is what the AGENT
      --     asked for and effective_priority is what POLICY granted; they are
      --     separate columns precisely so an agent that calls everything URGENT
      --     cannot rewrite the record of what it was actually allowed to do.
      --   • call_events: the append-only lifecycle trail (seq monotonic).
      --   • call_transcripts: the kind column separates what was SAID from what
      --     was DECIDED. Only 'decision' rows are ever read back as an instruction.
      CREATE TABLE IF NOT EXISTS call_devices (
        device_id       TEXT PRIMARY KEY,
        label           TEXT NOT NULL,
        platform        TEXT NOT NULL DEFAULT 'android',
        push_token      TEXT,
        push_token_at   INTEGER,
        revoked_at      INTEGER,
        created_at      INTEGER NOT NULL,
        last_seen_at    INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_call_devices_live ON call_devices (revoked_at, last_seen_at);
      CREATE TABLE IF NOT EXISTS calls (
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
      );
      CREATE INDEX IF NOT EXISTS idx_calls_workspace ON calls (workspace, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_calls_status ON calls (status);
      CREATE INDEX IF NOT EXISTS idx_calls_status_created ON calls (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_calls_correlation ON calls (correlation_id);
      CREATE INDEX IF NOT EXISTS idx_calls_device ON calls (device_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS call_events (
        seq          INTEGER PRIMARY KEY AUTOINCREMENT,
        call_id      TEXT NOT NULL REFERENCES calls(call_id) ON DELETE CASCADE,
        at           INTEGER NOT NULL,
        type         TEXT NOT NULL,
        from_status  TEXT,
        to_status    TEXT,
        payload      TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_call_events_call ON call_events (call_id, seq);
      CREATE TABLE IF NOT EXISTS call_transcripts (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        call_id  TEXT NOT NULL REFERENCES calls(call_id) ON DELETE CASCADE,
        at       INTEGER NOT NULL,
        speaker  TEXT NOT NULL,
        kind     TEXT NOT NULL,
        text     TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_call_transcripts_call ON call_transcripts (call_id, at);

      -- Tier-4 procedural memory (v21, additive): reusable, named PROCEDURES
      -- ("recipes") the agent saves and re-runs — an ordered step list keyed by
      -- (scope, norm_name) with overwrite semantics. Purely additive — empty on
      -- upgrade, never touches existing history. The UNIQUE(scope, norm_name)
      -- index below is what the upsert's ON CONFLICT target requires.
      CREATE TABLE IF NOT EXISTS recipes (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        norm_name   TEXT NOT NULL,
        description TEXT,
        steps       TEXT,
        tags        TEXT,
        scope       TEXT NOT NULL DEFAULT 'global',
        use_count   INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_recipes_scope_name ON recipes (scope, norm_name);
      CREATE INDEX IF NOT EXISTS idx_recipes_scope_rank ON recipes (scope, use_count, updated_at);

      -- Fully-offline semantic recall (v24, additive): a LOCAL embedding vector
      -- cache for memory rows (knowledge nodes, ...), keyed by "kind:id". The
      -- vector is a raw Float32 BLOB; the model column records which local
      -- embedder produced it so a model change invalidates cleanly, and
      -- text_hash skips re-embedding unchanged text. Purely additive + optional
      -- — empty and unused unless the owner enables semantic recall + installs a
      -- local model. NEVER holds anything derived from a cloud/provider embedding.
      CREATE TABLE IF NOT EXISTS embeddings (
        key        TEXT PRIMARY KEY,
        scope      TEXT,
        model      TEXT NOT NULL,
        dim        INTEGER NOT NULL,
        vec        BLOB NOT NULL,
        text_hash  TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_embeddings_scope ON embeddings (scope);

      -- Tier-2 long-term profile (v22, additive): frequency-counted shell
      -- command stems + owner coding-style notes ("how you work"), keyed by
      -- (scope, kind, norm) with count-on-conflict. Purely additive — empty on
      -- upgrade, never touches existing history. The UNIQUE index below is the
      -- upsert's ON CONFLICT target.
      CREATE TABLE IF NOT EXISTS profile (
        id          TEXT PRIMARY KEY,
        scope       TEXT NOT NULL DEFAULT 'global',
        kind        TEXT NOT NULL,
        text        TEXT NOT NULL,
        norm        TEXT NOT NULL,
        count       INTEGER NOT NULL DEFAULT 1,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_profile_scope_kind_norm ON profile (scope, kind, norm);
      CREATE INDEX IF NOT EXISTS idx_profile_rank ON profile (scope, kind, count, updated_at);

      CREATE TABLE IF NOT EXISTS usage (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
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
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        workspace TEXT,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cost_usd REAL DEFAULT 0,
        -- v15: per-call metrics. model attributes the row to a specific model
        -- (per-model distribution); cached/reasoning are provider-conditional
        -- token dimensions; latency_ms is the response generation time. All
        -- additive — old rows read model=NULL and 0 for the numeric columns.
        model TEXT,
        cached_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0,
        latency_ms INTEGER DEFAULT 0,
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
        quarantined INTEGER DEFAULT 0,
        last_active_at INTEGER,
        updated_at INTEGER,
        kind TEXT DEFAULT 'dm',
        lid TEXT,
        display TEXT,
        participant_count INTEGER
      );

      -- WhatsApp per-thread message log (so a conversation reopens with its
      -- history instead of an empty pane after a restart).
      CREATE TABLE IF NOT EXISTS whatsapp_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jid TEXT REFERENCES whatsapp_contacts(jid) ON DELETE CASCADE,
        direction TEXT,
        text TEXT,
        created_at INTEGER,
        -- v23: the WhatsApp message id (key.id). Lets inbound + offline/history-
        -- synced messages dedup by id so a reconnect re-sync neither duplicates
        -- the chat log nor re-triggers a reply. NULL for outbound/agent sends
        -- (SQLite treats NULLs as distinct in a UNIQUE index, so they never
        -- collide). See idx_wa_messages_waid.
        wa_id TEXT,
        -- v43: the message this one quotes (WhatsApp "reply") + who wrote it.
        -- NULL/'' on old rows and non-replies (back-compat).
        quoted_id TEXT,
        quoted_text TEXT,
        quoted_sender TEXT
      );

      -- WhatsApp reactions (v43, additive): one row per (message, reacting
      -- sender) — a sender switching emoji overwrites their row, removing it
      -- deletes the row, so the table always holds the CURRENT chips. The
      -- desktop aggregates per emoji at read time. PRIMARY KEY (message_id,
      -- sender): WhatsApp message ids are globally unique, so no chat is
      -- needed in the key; chat_jid is carried for chat-scoped reads/deletes.
      CREATE TABLE IF NOT EXISTS whatsapp_reactions (
        message_id TEXT NOT NULL,
        chat_jid TEXT NOT NULL REFERENCES whatsapp_contacts(jid) ON DELETE CASCADE,
        sender TEXT NOT NULL,
        emoji TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        PRIMARY KEY (message_id, sender)
      );
      CREATE INDEX IF NOT EXISTS idx_wa_reactions_chat ON whatsapp_reactions (chat_jid, message_id);

      -- Durable unsent replies for the unattended WhatsApp bridge (v10).
      -- A process restart or machine reboot must not erase messages produced
      -- while the socket was reconnecting.
      CREATE TABLE IF NOT EXISTS whatsapp_outbox (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        jid        TEXT NOT NULL,
        text       TEXT NOT NULL,
        position   INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      -- Inbound dead-letter store (v11, section 2.12). An inbound WhatsApp turn
      -- that crashes or times out before producing a reply is captured here
      -- (with a bounded attempts counter) IN ADDITION to the Phase-1 apology, so
      -- no inbound message is silently lost and a later retry can be capped.
      -- Purely additive — empty on upgrade, never touches existing history.
      CREATE TABLE IF NOT EXISTS whatsapp_dead_letters (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        jid        TEXT NOT NULL,
        text       TEXT NOT NULL,
        reason     TEXT,
        attempts   INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      -- Shared artifact store (v7, additive): the durable hand-off surface for
      -- helper agents. Instead of dumping large text between agents, work is written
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

      -- Artifact version history (v12, section 2.16). When a (scope,name)
      -- artifact is overwritten, its current head row is copied here BEFORE the
      -- head is updated (version+1), so no prior version is silently lost. The
      -- artifacts head row is the active artifact; these are the superseded ones
      -- (lifecycle draft -> active -> versioned -> archived). FK to artifacts(id)
      -- ON DELETE CASCADE so deleting a head takes its history with it. Purely
      -- additive -- empty on upgrade, never touches existing rows.
      CREATE TABLE IF NOT EXISTS artifact_versions (
        id            TEXT PRIMARY KEY,
        artifact_id   TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
        scope         TEXT NOT NULL,
        name          TEXT NOT NULL,
        version       INTEGER NOT NULL,
        content       TEXT,
        producer      TEXT,
        superseded_at INTEGER NOT NULL
      );


      DROP INDEX IF EXISTS idx_messages_session;
      CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions (created_at);
      CREATE INDEX IF NOT EXISTS idx_conversation_sessions_session ON conversation_sessions (session_id);
      -- Added after the audit. Each one backs a query that ran on a hot path with
      -- no usable index, so SQLite fell back to a full table scan that got slower
      -- with every stored turn.
      --   • messages(session_id, created_at): MessageRepository.listBySession reads
      --     a transcript ORDERED BY created_at. The session_id-only index above
      --     could not serve the sort, so every history load did a filesort.
      --   • sessions(workspace, created_at): the session list is per-workspace and
      --     newest-first; only a bare created_at index existed.
      --   • usage_events(session_id): UsageRepository aggregates a session's spend.
      CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages (session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_ws_created ON sessions (workspace, created_at);
      CREATE INDEX IF NOT EXISTS idx_usage_events_session ON usage_events (session_id);
      CREATE INDEX IF NOT EXISTS idx_episodes_ws ON episodes (workspace, ended_at);
      CREATE INDEX IF NOT EXISTS idx_episodes_outcome ON episodes (workspace, outcome, ended_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_scope_name ON artifacts (scope, name);
      CREATE INDEX IF NOT EXISTS idx_artifacts_scope ON artifacts (scope, updated_at);
      CREATE INDEX IF NOT EXISTS idx_artifact_versions_scope_name ON artifact_versions (scope, name, version);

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

      -- MCP registry cache (v29, additive): a local mirror of the official MCP
      -- registry so capability discovery is instant AND works offline.
      --
      -- The registry gives no uptime or durability guarantee, so it cannot be a
      -- live dependency of an agent turn — discovery reads this table and only
      -- refreshes it in the background. The status column is deliberately stored
      -- rather than assumed: it is MUTABLE upstream, and a server whose status
      -- flips to 'deleted' (the registry's signal for spam/malware/illegal
      -- content) must be quarantined on the next sync, not silently kept running.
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
        -- Registry's own updated_at (drives the incremental updated_since sync).
        updated_at    INTEGER,
        -- When WE last wrote this row.
        synced_at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_registry_status ON mcp_registry (status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_mcp_registry_publisher ON mcp_registry (publisher);

      -- Sync bookkeeping: one row, holding the high-water mark for incremental
      -- updated_since requests plus the last outcome (so a persistently failing
      -- sync is diagnosable instead of just looking like an empty registry).
      CREATE TABLE IF NOT EXISTS mcp_registry_sync (
        id            INTEGER PRIMARY KEY CHECK (id = 1),
        last_synced_at INTEGER,
        high_water_at INTEGER,
        last_error    TEXT,
        server_count  INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events (created_at);
      CREATE INDEX IF NOT EXISTS idx_usage_events_ws ON usage_events (workspace, created_at);
      CREATE INDEX IF NOT EXISTS idx_wa_messages_jid ON whatsapp_messages (jid, id);
      CREATE INDEX IF NOT EXISTS idx_wa_contacts_active ON whatsapp_contacts (last_active_at);
      CREATE INDEX IF NOT EXISTS idx_wa_outbox_jid ON whatsapp_outbox (jid, position, id);
      CREATE INDEX IF NOT EXISTS idx_wa_dead_letters_jid ON whatsapp_dead_letters (jid, id);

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

    // Corrupted-session quarantine (Requirement 2.11): add the `quarantined`
    // marker to pre-existing whatsapp_contacts tables. Additive + guarded so
    // old rows load as not-quarantined (default 0) — back-compat preserved.
    this.addColumnIfMissing('whatsapp_contacts', 'quarantined', 'INTEGER DEFAULT 0')

    // WhatsApp group support + LID→phone identity + resolved display label
    // (this WhatsApp overhaul). Additive + guarded so pre-existing contact rows
    // load as 1:1 DMs ('dm') with no LID/display/participant data — full
    // back-compat. Groups and LID-addressed contacts populate these on re-sync.
    this.addColumnIfMissing('whatsapp_contacts', 'kind', "TEXT DEFAULT 'dm'")
    this.addColumnIfMissing('whatsapp_contacts', 'lid', 'TEXT')
    this.addColumnIfMissing('whatsapp_contacts', 'display', 'TEXT')
    this.addColumnIfMissing('whatsapp_contacts', 'participant_count', 'INTEGER')

    // 5 → 6: add the `meta` column to pre-existing messages tables so the tool
    // trail (assistant tool_use blocks + compact tool_result blocks) persists
    // alongside each turn. Additive + guarded — existing rows keep NULL meta and
    // load as plain text (back-compat).
    this.addColumnIfMissing('messages', 'meta', 'TEXT')

    // 27 → 28: CHILD SESSIONS. A delegated task is no longer an anonymous
    // in-memory record — it owns a real session row parented to the master
    // session that launched it, so it can be navigated into, resumed, and
    // restored after a restart.
    //
    // `parent_session_id` is what keeps this from leaking everywhere else: the
    // sidebar, `latestForWorkspace`, and the boot restore all filter on
    // `parent_session_id IS NULL`, so a workspace still has exactly ONE top-level
    // session and a busy child can never win the "resume this on restart" race
    // against the master that owns it.
    //
    // Deliberately NOT a foreign key with ON DELETE CASCADE via ALTER TABLE:
    // SQLite cannot add a constraint to an existing table, and faking it by
    // rebuilding `sessions` would put every user's chat history through a
    // copy-and-swap for a nullable pointer. Deleting a master instead cascades in
    // `SessionService.deleteSession`, which already owns the multi-table cleanup.
    this.addColumnIfMissing('sessions', 'parent_session_id', 'TEXT')
    // The delegated task's id within its run, and its role label. Stored on the
    // session so the drill-in breadcrumb and the resume path can identify the
    // agent WITHOUT a live run in memory — which is exactly the post-restart case.
    this.addColumnIfMissing('sessions', 'agent_id', 'TEXT')
    this.addColumnIfMissing('sessions', 'agent_role', 'TEXT')
    // Partial index: only child rows are indexed, so the common
    // `parent_session_id IS NULL` scan for top-level sessions pays nothing for it.
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_sessions_parent
         ON sessions (parent_session_id, created_at)
         WHERE parent_session_id IS NOT NULL`
    )

    // 22 → 23: add wa_id (the WhatsApp message id) to pre-existing
    // whatsapp_messages tables so inbound + offline/history-synced messages can
    // dedup by id. Additive + guarded; old rows load with wa_id=NULL. The unique
    // index is created below, AFTER the column is guaranteed to exist.
    this.addColumnIfMissing('whatsapp_messages', 'wa_id', 'TEXT')
    // UNIQUE(jid, wa_id): non-null wa_ids dedup per thread; NULLs (outbound /
    // agent sends, and legacy rows) are distinct in SQLite so they never
    // collide. This is the ON CONFLICT target for the deduped inbound insert.
    //
    // NOT swallowed, and dedup FIRST.
    //
    // This index is the `ON CONFLICT(jid, wa_id)` target for WhatsAppRepository's
    // inbound insert, which is PREPARED in that repository's constructor during
    // boot — OUTSIDE this migration's error handling. Warning-and-continuing was
    // therefore the worst available outcome: the schema version got stamped as
    // migrated while the index was absent, so every subsequent launch threw on the
    // prepare and the migration never ran again. Permanently unbootable, silently.
    //
    // The one realistic reason creation fails is duplicate (jid, wa_id) rows from
    // before this index existed, so those are collapsed first — keeping the
    // lowest rowid per pair, which is the earliest copy. After that the create
    // cannot fail for that reason, and anything else it throws SHOULD abort the
    // migration so the version is not stamped and the boot handler surfaces it.
    const deduped = this.db
      .prepare(
        `DELETE FROM whatsapp_messages
          WHERE wa_id IS NOT NULL
            AND rowid NOT IN (
              SELECT MIN(rowid) FROM whatsapp_messages WHERE wa_id IS NOT NULL GROUP BY jid, wa_id
            )`
      )
      .run()
    if (deduped.changes > 0) {
      log.warn(`collapsed ${deduped.changes} duplicate whatsapp_messages row(s) before adding idx_wa_messages_waid`)
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_messages_waid ON whatsapp_messages (jid, wa_id)')

    // 14 → 15: per-call usage metrics on the append-only usage_events ledger —
    // model attribution + cached/reasoning token dimensions + response latency.
    // Additive + guarded so existing installs keep their usage history; old rows
    // load with model=NULL and 0 for the numeric columns (degrade gracefully).
    this.addColumnIfMissing('usage_events', 'model', 'TEXT')
    this.addColumnIfMissing('usage_events', 'cached_tokens', 'INTEGER DEFAULT 0')
    this.addColumnIfMissing('usage_events', 'reasoning_tokens', 'INTEGER DEFAULT 0')
    this.addColumnIfMissing('usage_events', 'latency_ms', 'INTEGER DEFAULT 0')
    this.addColumnIfMissing('usage_events', 'estimated', 'INTEGER')

    // 24 → 25: the FULL SKILL.md body gets its own column, deliberately kept OUT
    // of `install_json`.
    //
    // WHY A SEPARATE COLUMN: skill bodies used to be truncated to 1600 chars at
    // install time (destroying the skill permanently). Storing them whole is the
    // fix — but `install_json` is deserialized by `MarketplaceRepository.list()`,
    // which runs on a PER-TURN hot path. Folding 100+ full markdown bodies into
    // that blob would mean parsing hundreds of KB of JSON on every agent turn.
    // A dedicated column lets `list()` select metadata only and load a body
    // on demand — the storage-layer mirror of the progressive-disclosure the
    // agent-facing skill tools use. Additive + guarded, so existing installs keep
    // their registry untouched.
    this.addColumnIfMissing('marketplace', 'body', 'TEXT')

    // ── MCP health + provenance (v29, additive) ───────────────────────────────
    // McpService tracked `callCount`/`lastCallAt` in memory only, so every
    // observation of how a server actually BEHAVES was lost on restart: a server
    // that failed every call for a week looked identical, at boot, to one that had
    // never been touched. Without persistence there is nothing to quarantine on.
    //
    //   health_state      — ok | degraded | quarantined. A quarantined server is
    //                       not reconnected, so the agent stops being offered
    //                       tools that always fail.
    //   error_count       — CONSECUTIVE failures, for the circuit breaker.
    //   tool_surface_hash — what the owner APPROVED. A later connect whose surface
    //                       differs means the server gained or changed tools, which
    //                       is a permission change and must be re-approved rather
    //                       than silently accepted.
    //   pinned_version    — the exact artifact that was approved.
    //   risk_score/band   — recorded at approval so the decision stays auditable
    //                       even after the registry entry changes underneath it.
    //
    // Kept on `marketplace` (like `body`) rather than a sibling table because these
    // are per-install facts, and the columns are cheap — but note `list()` is a
    // per-turn hot path with an explicit column list, so they are read only by the
    // health/discovery paths that ask for them.
    this.addColumnIfMissing('marketplace', 'health_state', "TEXT NOT NULL DEFAULT 'ok'")
    this.addColumnIfMissing('marketplace', 'last_ok_at', 'INTEGER')
    this.addColumnIfMissing('marketplace', 'last_error', 'TEXT')
    this.addColumnIfMissing('marketplace', 'error_count', 'INTEGER NOT NULL DEFAULT 0')
    this.addColumnIfMissing('marketplace', 'call_count', 'INTEGER NOT NULL DEFAULT 0')
    this.addColumnIfMissing('marketplace', 'p50_latency_ms', 'INTEGER')
    this.addColumnIfMissing('marketplace', 'tool_surface_hash', 'TEXT')
    this.addColumnIfMissing('marketplace', 'risk_score', 'REAL')
    this.addColumnIfMissing('marketplace', 'risk_band', 'TEXT')
    this.addColumnIfMissing('marketplace', 'pinned_version', 'TEXT')

    // ── Evidence-grounded knowledge (additive) ────────────────────────────────
    // The graph already stored `confidence`, but it was a MAX() ratchet: it could
    // only ever rise, so a fact learned wrongly at high confidence stayed
    // authoritative forever. And it had no notion of WHEN a belief was last
    // confirmed — `updated_at` looks like that but is refreshed by every idle
    // re-mirror, so it cannot distinguish "re-verified today" from "touched by a
    // background pass". These columns make the stored evidence trustworthy:
    //
    //   verified_at    — last time this was actually CONFIRMED against a source
    //                    (a real observation or an explicit agent verification),
    //                    never bumped by a no-op re-mirror. This is what lets the
    //                    agent say "that came from a config file three weeks ago,
    //                    let me re-check" instead of trusting it blindly.
    //   evidence_count — how many DISTINCT sources corroborate it (log-damped
    //                    into confidence, so a re-mirror loop cannot inflate it).
    //   superseded_by  — the node that REPLACED this one, so an invalidated fact
    //                    remains auditable and the successor is discoverable.
    //   conflict_count — how often this slot has flip-flopped; a value that keeps
    //                    changing is unstable and should not read as certain.
    //
    // Backfilled below so existing graphs get sensible values rather than NULLs.
    for (const table of ['kg_nodes', 'kg_edges']) {
      this.addColumnIfMissing(table, 'verified_at', 'INTEGER')
      this.addColumnIfMissing(table, 'evidence_count', 'INTEGER NOT NULL DEFAULT 0')
      this.addColumnIfMissing(table, 'superseded_by', 'TEXT')
    }
    this.addColumnIfMissing('kg_nodes', 'conflict_count', 'INTEGER NOT NULL DEFAULT 0')
    // Provenance rows carry their own tier + confirmation time so a source's
    // QUALITY is queryable, not just its existence.
    this.addColumnIfMissing('kg_node_sources', 'source_tier', 'INTEGER NOT NULL DEFAULT 2')
    this.addColumnIfMissing('kg_node_sources', 'verified_at', 'INTEGER')
    try {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_kg_nodes_verified ON kg_nodes (verified_at)`)
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_kg_nodes_superseded ON kg_nodes (superseded_by)
           WHERE superseded_by IS NOT NULL`
      )
    } catch (err) {
      log.warn('could not create knowledge evidence indexes', err)
    }
    // One-time backfill. Seeding `verified_at` from `updated_at` is deliberately
    // OPTIMISTIC: it is the best evidence an existing row has, and the alternative
    // (NULL) would make every pre-migration fact read as never-verified and
    // therefore permanently stale. `evidence_count` is derived from the
    // provenance rows that already exist. Both run only where the column is still
    // unset, so this is idempotent and cannot clobber post-migration writes.
    try {
      this.db.exec(`UPDATE kg_nodes SET verified_at = updated_at WHERE verified_at IS NULL`)
      this.db.exec(`UPDATE kg_edges SET verified_at = updated_at WHERE verified_at IS NULL`)
      this.db.exec(
        `UPDATE kg_nodes SET evidence_count = (
           SELECT COUNT(*) FROM kg_node_sources s WHERE s.node_id = kg_nodes.id
         ) WHERE evidence_count = 0`
      )
    } catch (err) {
      // A failed backfill leaves usable NULL/0 values (treated as "unknown"), so
      // it must not roll back the whole upgrade — but it is loud, because it
      // explains why confidence looks flat on this install.
      log.warn('knowledge evidence backfill failed (values will read as unknown)', err)
    }
    // Index the model column for the per-model distribution aggregate. Created
    // AFTER the column is guaranteed to exist (fresh installs via CREATE TABLE;
    // existing installs via the addColumnIfMissing above), so an upgrade never
    // references a not-yet-added column inside the migration transaction.
    try {
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_usage_events_model ON usage_events (model, created_at)')
    } catch (err) {
      log.warn('could not create idx_usage_events_model', err)
    }

    // The semantic-retrieval vector store (memory_embeddings) was removed along
    // with the embeddings layer. Drop it if present so an upgraded install
    // reclaims the space — it only ever held a regenerable vector cache of
    // message text, never unique data, so this is safe. Idempotent; a no-op on a
    // fresh install that never had the table.
    try {
      this.db.exec('DROP TABLE IF EXISTS memory_embeddings')
    } catch (err) {
      log.warn('could not drop deprecated memory_embeddings table', err)
    }

    // Full-text search over node names/summaries for the UI + lexical retrieval.
    // FTS5 is usually compiled into better-sqlite3, but guard it: if the virtual
    // table can't be created, the repository transparently falls back to LIKE.
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS kg_nodes_fts USING fts5(
          name, summary, node_id UNINDEXED
        );
        CREATE TRIGGER IF NOT EXISTS trg_kg_nodes_fts_ai
          AFTER INSERT ON kg_nodes WHEN NEW.valid_to IS NULL
        BEGIN
          DELETE FROM kg_nodes_fts WHERE node_id = NEW.id;
          INSERT INTO kg_nodes_fts (name, summary, node_id)
            VALUES (NEW.name, COALESCE(NEW.summary, ''), NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_kg_nodes_fts_au
          AFTER UPDATE OF name, summary, valid_to ON kg_nodes
        BEGIN
          DELETE FROM kg_nodes_fts WHERE node_id = OLD.id;
          INSERT INTO kg_nodes_fts (name, summary, node_id)
            SELECT NEW.name, COALESCE(NEW.summary, ''), NEW.id
            WHERE NEW.valid_to IS NULL;
        END;
        CREATE TRIGGER IF NOT EXISTS trg_kg_nodes_fts_ad
          AFTER DELETE ON kg_nodes
        BEGIN
          DELETE FROM kg_nodes_fts WHERE node_id = OLD.id;
        END;
      `)
    } catch (err) {
      log.warn('kg_nodes_fts unavailable (fts5 not compiled in); using LIKE fallback', err)
    }

    // 16 → 17: knowledge-graph provenance uniqueness. The idle extractor
    // re-mirrors unchanged entities every pass, so kg_node_sources had grown
    // ~400× with byte-identical rows (one per pass per contact/memory). Collapse
    // to a single row per distinct source (keep the earliest = first-seen), then
    // add a UNIQUE index so future inserts (now INSERT OR IGNORE) are idempotent.
    // Cleanup only — no node/edge/fact data is touched. NULL node_id/edge_id are
    // coalesced to '' so the (exactly one of node/edge is set) rows dedupe too.
    //
    // The DELETE is gated on `current < 17`, unlike the index beside it. It is a
    // one-off backfill: the UNIQUE index below makes future inserts idempotent, so
    // once it has run there is nothing left to collapse — but the statement itself
    // is a full self-join over the whole provenance table, and it was re-executing
    // on EVERY version bump. The CREATE stays unconditional (IF NOT EXISTS makes it
    // free) so a database that somehow lacks the index still gets it.
    if (current < 17) {
      this.db.exec(`
        DELETE FROM kg_node_sources
         WHERE id NOT IN (
           SELECT MIN(id) FROM kg_node_sources
           GROUP BY COALESCE(node_id, ''), COALESCE(edge_id, ''), source_kind, source_ref
         );
      `)
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_kg_srcs_unique
        ON kg_node_sources (COALESCE(node_id, ''), COALESCE(edge_id, ''), source_kind, source_ref);
    `)

    // 17 → 18: inter-agent communication log (agent network). One row per relay
    // between workspace agents (who asked whom, when, and the response/outcome)
    // so the network's traffic survives a restart instead of living only in the
    // AgentCommService in-memory ring. Purely additive — empty on upgrade, never
    // touches chat history. `id` is the relay correlation id, so the dispatch
    // ('sent') row and its settled state ('responded'/'failed'/…) are the SAME
    // row (upserted by the repository).
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_comm (
        id              TEXT PRIMARY KEY,
        from_workspace  TEXT NOT NULL,
        to_workspace    TEXT NOT NULL,
        to_conversation TEXT,
        intent          TEXT NOT NULL,
        provenance      TEXT,
        status          TEXT NOT NULL,
        response        TEXT,
        error           TEXT,
        created_at      INTEGER NOT NULL,
        resolved_at     INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_agent_comm_created ON agent_comm (created_at);
    `)

    // 25 → 28: RETIRED in v40 — the swarm DDL (25→26) and its v28 session_id
    // link were removed with the runtime; the v40 step below drops the tables
    // from existing installs.
      // 39 → 40: DROP THE RETIRED ORCHESTRATION TABLES. The old multi-agent
      // runtime (and the even older orchestration snapshot store behind it) is
      // gone from the codebase; leaving its tables behind would be a schema that
      // only exists to confuse. `DROP TABLE IF EXISTS` is safe in both
      // directions — on a fresh install these never existed, so it is a no-op.
      if (current < 40) {
        this.db.exec(`
          DROP TABLE IF EXISTS swarm_trace;
          DROP TABLE IF EXISTS swarm_messages;
          DROP TABLE IF EXISTS swarm_doc;
          DROP TABLE IF EXISTS swarm_agents;
          DROP TABLE IF EXISTS swarm_runs;
          DROP TABLE IF EXISTS subagent_results;
          DROP TABLE IF EXISTS orch_findings;
          DROP TABLE IF EXISTS orch_edges;
          DROP TABLE IF EXISTS orch_slices;
          DROP TABLE IF EXISTS orch_runs;
        `)
      }

      // 30 → 31: RETIRE THE CONTENT STUDIO WORKSPACE. Its rows are relabelled to
      // `assistant` (never deleted): the conversations, knowledge, episodes and
      // usage stay reachable from the Assistant. Session IDS keep their
      // `ws:studio-` prefix — they key messages, usage and provenance — and
      // `parseSessionWorkspace` maps that legacy prefix to `assistant`.
      if (current < 31) this.retireStudioWorkspace()

      // 31 → 32: tag the compaction SUMMARIZER's own calls in the usage ledger.
      // They are real spend (they stay in every total) but not conversation
      // turns, so the last-turn/peak reads that seed the context gauge skip them.
      this.addColumnIfMissing('usage_events', 'purpose', 'TEXT')

      // 34 → 35: UNIFIED KNOWLEDGE. Canonical source-event store, ingestion
      // queue/cursors/dead-letters, asset registry, memory-book index, and
      // embedding-job queue. All tables are NEW (CREATE IF NOT EXISTS) — no
      // existing table is altered, so upgrading never touches chat history,
      // WhatsApp threads, usage, or the existing graph.
      this.db.exec(`
      -- Canonical durable source events: the COMPLETE original event/message,
      -- archived BEFORE any retrieval-time truncation. The graph holds derived
      -- facts; this table is the only place the original survives.
      CREATE TABLE IF NOT EXISTS ukg_sources (
        source_id       TEXT PRIMARY KEY,
        event_id        TEXT,
        workspace       TEXT NOT NULL,
        session_id      TEXT,
        conversation_id TEXT,
        source_channel  TEXT NOT NULL,
        source_type     TEXT NOT NULL,
        speaker_id      TEXT,
        speaker_type    TEXT,
        speaker_name    TEXT,
        contact_id      TEXT,
        group_id        TEXT,
        parent_message_id TEXT,
        reply_to_message_id TEXT,
        timestamp       INTEGER NOT NULL,
        sequence_number INTEGER,
        content_format  TEXT,
        content         TEXT NOT NULL,
        content_ref     TEXT,
        content_hash    TEXT NOT NULL,
        attachment_ids  TEXT,
        ingestion_status TEXT NOT NULL DEFAULT 'archived',
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ukg_sources_event ON ukg_sources (event_id) WHERE event_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_ukg_sources_session ON ukg_sources (session_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_ukg_sources_scope ON ukg_sources (workspace, contact_id, group_id, timestamp);
      CREATE INDEX IF NOT EXISTS idx_ukg_sources_status ON ukg_sources (ingestion_status, created_at);
      CREATE INDEX IF NOT EXISTS idx_ukg_sources_hash ON ukg_sources (content_hash);

      -- Unified ingestion queue: one row per pending index job, with retry
      -- backoff. Decouples source persistence from embedding/indexing so a
      -- cloud embedding outage never loses a message.
      CREATE TABLE IF NOT EXISTS ukg_ingest_queue (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id     TEXT NOT NULL REFERENCES ukg_sources(source_id) ON DELETE CASCADE,
        job_kind      TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'pending',
        attempts      INTEGER NOT NULL DEFAULT 0,
        next_run_at   INTEGER NOT NULL,
        last_error    TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ukg_queue_status ON ukg_ingest_queue (status, next_run_at);

      -- Durable per-scope ingestion cursors (never advance past unprocessed rows).
      CREATE TABLE IF NOT EXISTS ukg_ingest_cursors (
        scope           TEXT PRIMARY KEY,
        last_source_seq INTEGER NOT NULL DEFAULT 0,
        updated_at      INTEGER NOT NULL
      );

      -- Dead-letter records for permanently failing ingestion jobs.
      CREATE TABLE IF NOT EXISTS ukg_dead_letters (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id   TEXT REFERENCES ukg_sources(source_id) ON DELETE SET NULL,
        job_kind    TEXT,
        reason      TEXT,
        attempts    INTEGER NOT NULL DEFAULT 1,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ukg_dead_source ON ukg_dead_letters (source_id);

      -- Multimodal asset registry: original media references, hashes, and
      -- extraction status. Binaries stay in the secure file layer; graph rows
      -- reference assets by id, never inline them.
      CREATE TABLE IF NOT EXISTS ukg_assets (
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
      );
      CREATE INDEX IF NOT EXISTS idx_ukg_assets_source ON ukg_assets (source_id);
      CREATE INDEX IF NOT EXISTS idx_ukg_assets_scope ON ukg_assets (workspace, contact_id, group_id);
      CREATE INDEX IF NOT EXISTS idx_ukg_assets_hash ON ukg_assets (content_hash);

      -- Deprecated flat ukg_memory_index table is no longer created on fresh
      -- installs (replaced by ukg_ml_* memory library below). Legacy installs
      -- that already have ukg_memory_index remain readable for migration.

      -- MEMORY LIBRARY (v36) — books -> chapters -> entries.
      --
      -- Replaces the flat ukg_memory_index navigation table above, which could
      -- only ever file a fact under one of a FIXED set of categories and had no
      -- hierarchy above it. On the real database that model had already degraded:
      -- of 708 rows, 497 sat in the 'note' fallback and dozens more in ad-hoc
      -- categories (voice-rule, secret, shipped-reel) that were not part of
      -- the declared union at all — a flat list an agent could not extend.
      --
      -- The library model is agent-extensible: an agent may create a book, add a
      -- chapter to it, and file facts under that chapter, so organization grows
      -- with the evidence instead of being capped by an enum. The old table is
      -- LEFT IN PLACE (unused, no longer read or written) so this migration is
      -- reversible without a restore; phase 2 drops it once the hierarchy has
      -- proven itself on real use.
      CREATE TABLE IF NOT EXISTS ukg_ml_books (
        id           TEXT PRIMARY KEY,
        scope        TEXT NOT NULL,
        slug         TEXT NOT NULL,
        title        TEXT NOT NULL,
        kind         TEXT NOT NULL DEFAULT 'topic',
        summary      TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ukg_ml_books_slug ON ukg_ml_books (scope, slug);
      CREATE INDEX IF NOT EXISTS idx_ukg_ml_books_scope ON ukg_ml_books (scope, updated_at);

      CREATE TABLE IF NOT EXISTS ukg_ml_chapters (
        id           TEXT PRIMARY KEY,
        book_id      TEXT NOT NULL REFERENCES ukg_ml_books(id) ON DELETE CASCADE,
        slug         TEXT NOT NULL,
        title        TEXT NOT NULL,
        summary      TEXT,
        ordinal      INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ukg_ml_chapters_slug ON ukg_ml_chapters (book_id, slug);
      CREATE INDEX IF NOT EXISTS idx_ukg_ml_chapters_book ON ukg_ml_chapters (book_id, ordinal);

      CREATE TABLE IF NOT EXISTS ukg_ml_entries (
        id            TEXT PRIMARY KEY,
        chapter_id    TEXT NOT NULL REFERENCES ukg_ml_chapters(id) ON DELETE CASCADE,
        title         TEXT NOT NULL,
        detail        TEXT,
        record_kind   TEXT NOT NULL DEFAULT 'note',
        record_ref    TEXT NOT NULL DEFAULT '',
        provenance    TEXT,
        confidence    REAL NOT NULL DEFAULT 1.0,
        importance    REAL NOT NULL DEFAULT 0.5,
        -- Superseded entries are kept, never deleted: the history is the point.
        is_current    INTEGER NOT NULL DEFAULT 1,
        superseded_by TEXT,
        verified_at   INTEGER,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ukg_ml_entries_chapter
        ON ukg_ml_entries (chapter_id, is_current, updated_at);

      -- BRANCHES — a genuine alternative line of evidence, held open for review.
      --
      -- A contradiction is NOT the same as a correction. "The project moved to
      -- SQLite" supersedes the old value (supersede_fact, history kept). But
      -- "one source says PostgreSQL, another says SQLite, and you cannot tell
      -- which is newer" is not a correction — flattening it would silently pick
      -- a winner. That is a branch: the canonical entry stays current and true
      -- as far as we know, and the competing reading is recorded beside it,
      -- unresolved, until an agent or the owner settles it.
      --
      -- Branches are deliberately NOT created for ordinary edits — a routine
      -- update is a revision, not a fork. The status column moves open ->
      -- resolved (the branch won and was promoted) or -> discarded (it lost).
      CREATE TABLE IF NOT EXISTS ukg_ml_branches (
        id             TEXT PRIMARY KEY,
        scope          TEXT NOT NULL,
        base_entry_id  TEXT NOT NULL REFERENCES ukg_ml_entries(id) ON DELETE CASCADE,
        title          TEXT NOT NULL,
        rationale      TEXT,
        status         TEXT NOT NULL DEFAULT 'open',
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ukg_ml_branches_scope ON ukg_ml_branches (scope, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_ukg_ml_branches_base ON ukg_ml_branches (base_entry_id, status);

      -- Entries carrying a branch live inside it. A NULL branch_id is an ordinary
      -- entry on the canonical line of the story. The column is added through the
      -- idempotent helper below, not inline DDL — a bare ALTER would fail on the
      -- self-heal re-run.

      -- Every mutation the agents make to the library, with before/after, so a
      -- wrong reorganization is inspectable and recoverable without a restore.
      CREATE TABLE IF NOT EXISTS ukg_ml_revisions (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        scope        TEXT NOT NULL,
        target_kind  TEXT NOT NULL,
        target_id    TEXT NOT NULL,
        op           TEXT NOT NULL,
        before_json  TEXT,
        after_json   TEXT,
        reason       TEXT,
        created_at   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ukg_ml_revisions_target
        ON ukg_ml_revisions (target_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_ukg_ml_revisions_scope
        ON ukg_ml_revisions (scope, created_at);

      -- Embedding jobs: versioned re-embed/index work per provider+model+dim.
      -- Tracks provider, model, dimension, content hash, and status so
      -- incompatible vector spaces are never mixed in one index.
      CREATE TABLE IF NOT EXISTS ukg_embed_jobs (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        record_kind   TEXT NOT NULL,
        record_ref    TEXT NOT NULL,
        provider      TEXT NOT NULL,
        model         TEXT NOT NULL,
        dim           INTEGER NOT NULL,
        content_hash  TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'pending',
        attempts      INTEGER NOT NULL DEFAULT 0,
        next_run_at   INTEGER NOT NULL,
        last_error    TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ukg_embed_unique
        ON ukg_embed_jobs (record_kind, record_ref, provider, model, dim);
      CREATE INDEX IF NOT EXISTS idx_ukg_embed_status ON ukg_embed_jobs (status, next_run_at);

      -- Telegram's relay outbox (v38, additive). The WhatsApp bridge has a
      -- durable outbox; Telegram's was in-memory only, so a restart mid-outage
      -- silently dropped replies that had already exhausted their retries.
      -- Chat ids are numeric Telegram ids (not contacts), so a per-chat FIFO
      -- queue is keyed by chat_id. Purely additive — empty on upgrade.
      CREATE TABLE IF NOT EXISTS telegram_outbox (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id    TEXT NOT NULL,
        text       TEXT NOT NULL,
        position   INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_telegram_outbox_chat_id ON telegram_outbox (chat_id, position, id);

      -- Agent workspace allocations (v37, additive): one row per coding task
      -- that received a dedicated Git worktree for parallel agent isolation.
      -- Persisted so worktree state survives an app restart and the integration
      -- pipeline can inspect what each agent produced.
      CREATE TABLE IF NOT EXISTS task_workspaces (
        id                TEXT PRIMARY KEY,
        task_id           TEXT NOT NULL,
        agent_id          TEXT NOT NULL DEFAULT '',
        repository_root   TEXT NOT NULL,
        worktree_path     TEXT NOT NULL,
        branch_name       TEXT NOT NULL,
        base_commit       TEXT NOT NULL DEFAULT '',
        head_commit       TEXT NOT NULL DEFAULT '',
        allowed_paths     TEXT NOT NULL DEFAULT '',
        restricted_paths  TEXT NOT NULL DEFAULT '',
        status            TEXT NOT NULL DEFAULT 'pending',
        created_at        TEXT NOT NULL,
        last_activity_at  TEXT NOT NULL,
        validation_status TEXT NOT NULL DEFAULT 'unknown',
        notes             TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_task_workspaces_task_id
        ON task_workspaces (task_id);
      CREATE INDEX IF NOT EXISTS idx_task_workspaces_status
        ON task_workspaces (status);
      `)

      // The library tables now exist, so the branch column can be added. This runs
      // AFTER the DDL on purpose: `addColumnIfMissing` rethrows on failure so a
      // half-applied schema is never stamped as migrated, and calling it before
      // ukg_ml_entries exists would roll back the whole upgrade on a fresh
      // install. An entry filed inside a BRANCH (a contested alternative reading)
      // rather than on its canonical line; NULL means an ordinary entry.
      this.addColumnIfMissing('ukg_ml_entries', 'branch_id', 'TEXT')
      // 38 -> 39: WHATSAPP PROXY ATTRIBUTION (spec .kiro/specs/whatsapp-proxy §2.1).
      // `whatsapp_messages` previously stored the sender implicitly (agent vs owner
      // via `origin`, everyone else via the `text` prefix) — the proxy could not tell
      // its own sends from the owner's phone-typed words on legacy rows, and group
      // member server (@lid vs @s.whatsapp.net) was re-guessed per turn. These columns
      // record the fact once, at write time, so restart rehydration is exact.
      this.addColumnIfMissing('whatsapp_messages', 'sender_jid', 'TEXT')
      this.addColumnIfMissing('whatsapp_messages', 'sender_name', 'TEXT')
      this.addColumnIfMissing('whatsapp_messages', 'author_kind', "TEXT DEFAULT 'unknown'")
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_wa_messages_author
           ON whatsapp_messages (jid, author_kind)`
      )
      // Group roster (subject + participant JSON) persisted so member resolution and
      // cards survive restart without a network round-trip.
      this.addColumnIfMissing('whatsapp_contacts', 'roster_json', 'TEXT')
      // Extraction high-water mark for the deterministic capture pass (§2.4). One row
      // per thread; replay on boot only touches rows past the cursor.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wa_capture_cursor (
          jid        TEXT PRIMARY KEY,
          last_wa_id TEXT,
          last_ts    INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `)
      // 40 -> 41: WHATSAPP MASTER–WORKER SYSTEM. One durable worker per chat
      // (UNIQUE jid — concurrent first messages cannot create two), the master's
      // append-only versioned instruction log (global and per-worker scopes kept
      // apart by scope_key, so a global change can never overwrite a worker's
      // own line), master-assigned worker tasks (also held replies awaiting the
      // owner), typed relay envelopes from other workspaces (UNIQUE idempotency
      // key — a retried request returns the existing relay instead of sending
      // twice) and the activity timeline. All additive.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS wa_workers (
          id                  TEXT PRIMARY KEY,
          jid                 TEXT NOT NULL UNIQUE,
          kind                TEXT NOT NULL DEFAULT 'dm',
          display_name        TEXT NOT NULL DEFAULT '',
          status              TEXT NOT NULL DEFAULT 'initializing',
          status_detail       TEXT NOT NULL DEFAULT '',
          paused              INTEGER NOT NULL DEFAULT 0,
          created_at          INTEGER NOT NULL,
          updated_at          INTEGER NOT NULL,
          last_active_at      INTEGER,
          last_inbound_at     INTEGER,
          last_inbound_text   TEXT,
          last_outbound_at    INTEGER,
          last_response       TEXT,
          last_decision       TEXT,
          history_messages    INTEGER NOT NULL DEFAULT 0,
          hydrated_at         INTEGER,
          turns               INTEGER NOT NULL DEFAULT 0,
          error_count         INTEGER NOT NULL DEFAULT 0,
          consecutive_errors  INTEGER NOT NULL DEFAULT 0,
          last_error          TEXT,
          last_error_at       INTEGER,
          current_task_id     TEXT,
          global_version_seen INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_wa_workers_status ON wa_workers (status);
        CREATE TABLE IF NOT EXISTS wa_instructions (
          id         TEXT PRIMARY KEY,
          scope_key  TEXT NOT NULL,
          version    INTEGER NOT NULL,
          action     TEXT NOT NULL DEFAULT 'add',
          target_id  TEXT,
          text       TEXT NOT NULL DEFAULT '',
          author     TEXT NOT NULL DEFAULT 'owner',
          origin     TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          UNIQUE (scope_key, version)
        );
        CREATE TABLE IF NOT EXISTS wa_worker_tasks (
          id              TEXT PRIMARY KEY,
          worker_jid      TEXT NOT NULL,
          relay_id        TEXT,
          kind            TEXT NOT NULL DEFAULT 'message',
          instruction     TEXT NOT NULL,
          status          TEXT NOT NULL DEFAULT 'pending',
          priority        TEXT NOT NULL DEFAULT 'normal',
          origin          TEXT NOT NULL DEFAULT 'master',
          approval_reason TEXT,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL,
          started_at      INTEGER,
          finished_at     INTEGER,
          result          TEXT,
          error           TEXT,
          agent_task_id   TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_wa_worker_tasks_worker ON wa_worker_tasks (worker_jid, status);
        CREATE TABLE IF NOT EXISTS wa_relays (
          id                TEXT PRIMARY KEY,
          idempotency_key   TEXT NOT NULL UNIQUE,
          from_workspace    TEXT NOT NULL,
          from_session      TEXT,
          from_task_id      TEXT,
          requested_by      TEXT NOT NULL DEFAULT 'owner',
          recipient_jid     TEXT,
          recipient_name    TEXT,
          task_type         TEXT NOT NULL DEFAULT 'message',
          instruction       TEXT NOT NULL,
          context           TEXT NOT NULL DEFAULT '',
          files_json        TEXT NOT NULL DEFAULT '[]',
          priority          TEXT NOT NULL DEFAULT 'normal',
          requires_approval INTEGER NOT NULL DEFAULT 0,
          approval_reason   TEXT,
          status            TEXT NOT NULL DEFAULT 'created',
          worker_id         TEXT,
          route             TEXT,
          agent_task_id     TEXT,
          comm_id           TEXT,
          target_session    TEXT,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL,
          result            TEXT,
          error             TEXT,
          sends_json        TEXT NOT NULL DEFAULT '[]'
        );
        CREATE INDEX IF NOT EXISTS idx_wa_relays_status ON wa_relays (status, updated_at);
        CREATE INDEX IF NOT EXISTS idx_wa_relays_task ON wa_relays (agent_task_id);
        CREATE TABLE IF NOT EXISTS wa_master_events (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          at         INTEGER NOT NULL,
          kind       TEXT NOT NULL,
          worker_jid TEXT,
          relay_id   TEXT,
          task_id    TEXT,
          detail     TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_wa_master_events_worker ON wa_master_events (worker_jid, id);
      `)
      // 41 → 42: SESSION METADATA. Durable pin / archive / rename for sessions
      // (see the v42 history note above). Additive + guarded, so existing rows
      // load as unpinned/unarchived with no display override — full back-compat.
      // Runs inside migrateTxn but outside the version guard, like the other
      // addColumnIfMissing calls, so fresh installs get the columns too.
      this.addColumnIfMissing('sessions', 'custom_title', 'TEXT')
      this.addColumnIfMissing('sessions', 'pinned', 'INTEGER NOT NULL DEFAULT 0')
      this.addColumnIfMissing('sessions', 'archived', 'INTEGER NOT NULL DEFAULT 0')
      // 42 → 43: WHATSAPP QUOTES. Same additive + guarded pattern: existing
      // rows load with NULL/empty quote (back-compat), new rows carry the
      // quoted reference. The `whatsapp_reactions` table above is created by
      // the IF NOT EXISTS DDL, so no ALTER is needed for it.
      this.addColumnIfMissing('whatsapp_messages', 'quoted_id', 'TEXT')
      this.addColumnIfMissing('whatsapp_messages', 'quoted_text', 'TEXT')
      this.addColumnIfMissing('whatsapp_messages', 'quoted_sender', 'TEXT')
      // 43 → 44: REFERENTIAL INTEGRITY — clean orphans and rebuild any legacy
      // table missing its foreign-key constraint so parent deletes cascade or
      // nullify cleanly without leaving orphaned rows.
      if (needsFkRebuildV44) {
        const res = applyForeignKeysV44(this.db)
        if (res.rebuilt.length > 0 || res.cleaned > 0) {
          log.info(
            `migrated v44 foreign keys: rebuilt ${res.rebuilt.length} table(s), cleaned ${res.cleaned} orphaned reference(s)`
          )
        }
      }
      // 46 → 47: relay target master session (nullable; absent ⇒ stable
      // per-origin relay master session).
      this.addColumnIfMissing('wa_relays', 'target_session', 'TEXT')
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`)
    }
    })
    try {
      migrateTxn()
    } finally {
      if (needsFkRebuildV44) this.db.pragma('foreign_keys = ON')
    }

    // v17 dedups a large number of kg_node_sources rows; VACUUM ONCE (outside
    // the transaction — VACUUM cannot run inside one) to reclaim the freed pages
    // so the file actually shrinks (verified ~73 MB → ~6 MB on a real DB).
    // Best-effort + guarded: a VACUUM failure (locked db / low disk) must never
    // brick boot, and it runs only on the boot that actually upgraded.
    //
    // Gated on `< VACUUM_UPTO`, NOT on `< SCHEMA_VERSION`. The latter is true on
    // EVERY version bump, so this full single-threaded rewrite of the entire
    // database file ran during boot after every release — seconds of unexplained
    // startup freeze on a large db, for a one-off v17 cleanup that had long since
    // happened.
    if (current < VACUUM_UPTO) {
      try {
        this.db.exec('VACUUM')
        log.info('post-migration VACUUM complete')
      } catch (err) {
        log.warn('post-migration VACUUM skipped', err)
      }
    }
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
      // A column that did not get added must NOT leave the schema partially
      // migrated while the version stamp advances: every later query touching it
      // would fail far from here with no hint of the cause, and — because
      // user_version now matches — the upgrade would NEVER be retried, which can
      // strand the app in a permanent boot crash. Rethrow so the enclosing
      // `migrateTxn` transaction ROLLS BACK: user_version stays at the old value
      // and the upgrade is retried on the next launch (the documented rollback
      // invariant). A caught boot failure degrades to no persistence rather than
      // a half-applied schema.
      report({
        code: 'db.migration_column_failed',
        source: 'database',
        severity: 'error',
        userMessage: `A database upgrade step failed (${table}.${column}). Some features may not work correctly.`,
        suggestedAction: 'Restarting will retry the upgrade; if it persists the database file may need to be reset.',
        error: err,
        recoverable: false
      })
      throw err
    }
  }
}

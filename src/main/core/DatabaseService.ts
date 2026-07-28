import { mkdirSync, chmodSync } from 'node:fs'
import { report } from './ErrorReporter'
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
    const dir = dirname(join(homedir(), '.config', 'codexa', 'codexa.db'))
    this.path = join(homedir(), '.config', 'codexa', 'codexa.db')
    // Restrictive perms on the config dir + db file: this database persists
    // chat transcripts, WhatsApp/Telegram message history, and knowledge-graph
    // facts (which can include secrets a user pasted) — it should never be
    // world/group-readable regardless of the process umask.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // A failed chmod means the directory holding transcripts, message history
    // and knowledge-graph facts may stay group/world-readable. That is a real
    // exposure, so it is never swallowed — even though it must not abort boot.
    try { chmodSync(dir, 0o700) } catch (err) { warnPerms(dir, err) }

    // Opening the handle can fail (corrupt file, WAL lock held by another
    // process, unreadable path). Without a guard the raw better-sqlite3 error
    // would propagate up and crash the entire main process during boot. Wrap
    // it so the failure surfaces as a clear, actionable message; behavior is
    // otherwise identical (a working DB opens exactly as before).
    try {
      this.db = new Database(this.path)
    } catch (err) {
      log.error('failed to open database', this.path, err)
      throw new Error(
        `Failed to open database at ${this.path}: ${err instanceof Error ? err.message : String(err)}`
      )
    }
    try { chmodSync(this.path, 0o600) } catch (err) { log.warn('could not chmod db file', err) }
    // WAL mode creates -wal/-shm sidecar files that also hold live data.
    // The WAL/SHM sidecars hold live data too. They may legitimately not exist
    // yet (ENOENT — WAL mode hasn't created them), which `warnPerms` ignores;
    // any other failure is a permissions exposure and is reported.
    try {
      chmodSync(`${this.path}-wal`, 0o600)
    } catch (err) { warnPerms(`${this.path}-wal`, err) }
    try {
      chmodSync(`${this.path}-shm`, 0o600)
    } catch (err) { warnPerms(`${this.path}-shm`, err) }
    // Pragmas: WAL for concurrent reads + durable-enough writes, FK enforcement.
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.db.pragma('busy_timeout = 5000')
    // Re-chmod after WAL mode creates the sidecar files (they don't exist
    // until the first write under WAL).
    try { chmodSync(`${this.path}-wal`, 0o600) } catch (err) { warnPerms(`${this.path}-wal`, err) }
    try { chmodSync(`${this.path}-shm`, 0o600) } catch (err) { warnPerms(`${this.path}-shm`, err) }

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
    const SCHEMA_VERSION = 25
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
        jid TEXT,
        direction TEXT,
        text TEXT,
        created_at INTEGER,
        -- v23: the WhatsApp message id (key.id). Lets inbound + offline/history-
        -- synced messages dedup by id so a reconnect re-sync neither duplicates
        -- the chat log nor re-triggers a reply. NULL for outbound/agent sends
        -- (SQLite treats NULLs as distinct in a UNIQUE index, so they never
        -- collide). See idx_wa_messages_waid.
        wa_id TEXT
      );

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

      -- Per-subagent results (v13, section 2.18). One row per subagent's FINAL
      -- outcome from a settled spawn_subagents batch, keyed by parent_task_id so
      -- a parent's individual per-node results survive beyond the aggregate
      -- summary string and can be audited later. files_touched holds a JSON
      -- array. Purely additive -- empty on upgrade; the aggregate summary +
      -- spawnBatchDetailed results are unchanged (this store is in ADDITION).
      CREATE TABLE IF NOT EXISTS subagent_results (
        id             TEXT PRIMARY KEY,
        parent_task_id TEXT NOT NULL,
        sub_agent_id   TEXT NOT NULL,
        role           TEXT,
        title          TEXT,
        status         TEXT,
        summary        TEXT,
        files_touched  TEXT,
        error          TEXT,
        created_at     INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages (session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_created ON sessions (created_at);
      CREATE INDEX IF NOT EXISTS idx_conversation_sessions_session ON conversation_sessions (session_id);
      CREATE INDEX IF NOT EXISTS idx_episodes_ws ON episodes (workspace, ended_at);
      CREATE INDEX IF NOT EXISTS idx_episodes_outcome ON episodes (workspace, outcome, ended_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_scope_name ON artifacts (scope, name);
      CREATE INDEX IF NOT EXISTS idx_artifacts_scope ON artifacts (scope, updated_at);
      CREATE INDEX IF NOT EXISTS idx_artifact_versions_scope_name ON artifact_versions (scope, name, version);
      CREATE INDEX IF NOT EXISTS idx_subagent_results_parent ON subagent_results (parent_task_id, id);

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

    // 22 → 23: add wa_id (the WhatsApp message id) to pre-existing
    // whatsapp_messages tables so inbound + offline/history-synced messages can
    // dedup by id. Additive + guarded; old rows load with wa_id=NULL. The unique
    // index is created below, AFTER the column is guaranteed to exist.
    this.addColumnIfMissing('whatsapp_messages', 'wa_id', 'TEXT')
    try {
      // UNIQUE(jid, wa_id): non-null wa_ids dedup per thread; NULLs (outbound /
      // agent sends, and legacy rows) are distinct in SQLite so they never
      // collide. This is the ON CONFLICT target for the deduped inbound insert.
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_messages_waid ON whatsapp_messages (jid, wa_id)')
    } catch (err) {
      log.warn('could not create idx_wa_messages_waid', err)
    }

    // 14 → 15: per-call usage metrics on the append-only usage_events ledger —
    // model attribution + cached/reasoning token dimensions + response latency.
    // Additive + guarded so existing installs keep their usage history; old rows
    // load with model=NULL and 0 for the numeric columns (degrade gracefully).
    this.addColumnIfMissing('usage_events', 'model', 'TEXT')
    this.addColumnIfMissing('usage_events', 'cached_tokens', 'INTEGER DEFAULT 0')
    this.addColumnIfMissing('usage_events', 'reasoning_tokens', 'INTEGER DEFAULT 0')
    this.addColumnIfMissing('usage_events', 'latency_ms', 'INTEGER DEFAULT 0')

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
      -- Composite lookup/dedupe index on the edge identity tuple. Intentionally
      -- NON-unique: OrchestrationRepository.saveEdges does a plain INSERT (no
      -- OR IGNORE / UPSERT) after DELETE-by-run, so a run legitimately may hold
      -- repeated (run_id,src,dst) tuples with different weights — a UNIQUE index
      -- would throw and break existing inserts. See CROSS_TERRITORY_NEEDS for
      -- the UNIQUE/PK gap that requires a repository-side OR IGNORE change first.
      CREATE INDEX IF NOT EXISTS idx_orch_edges_run_src_dst ON orch_edges (run_id, src, dst);
      CREATE INDEX IF NOT EXISTS idx_orch_findings_run ON orch_findings (run_id);
      -- orch_runs.latestRun() sorts by created_at; per-workspace filtering and
      -- the workspace column both benefit from this composite index.
      CREATE INDEX IF NOT EXISTS idx_orch_runs_workspace ON orch_runs (workspace, created_at);
    `)

    // 16 → 17: knowledge-graph provenance uniqueness. The idle extractor
    // re-mirrors unchanged entities every pass, so kg_node_sources had grown
    // ~400× with byte-identical rows (one per pass per contact/memory). Collapse
    // to a single row per distinct source (keep the earliest = first-seen), then
    // add a UNIQUE index so future inserts (now INSERT OR IGNORE) are idempotent.
    // Cleanup only — no node/edge/fact data is touched. NULL node_id/edge_id are
    // coalesced to '' so the (exactly one of node/edge is set) rows dedupe too.
    this.db.exec(`
      DELETE FROM kg_node_sources
       WHERE id NOT IN (
         SELECT MIN(id) FROM kg_node_sources
         GROUP BY COALESCE(node_id, ''), COALESCE(edge_id, ''), source_kind, source_ref
       );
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

      this.db.pragma(`user_version = ${SCHEMA_VERSION}`)
    }
    })
    migrateTxn()

    // v17 dedups a large number of kg_node_sources rows; VACUUM ONCE (outside
    // the transaction — VACUUM cannot run inside one) to reclaim the freed pages
    // so the file actually shrinks (verified ~73 MB → ~6 MB on a real DB).
    // Best-effort + guarded: a VACUUM failure (locked db / low disk) must never
    // brick boot, and it runs only on the boot that actually upgraded.
    if (current < SCHEMA_VERSION) {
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

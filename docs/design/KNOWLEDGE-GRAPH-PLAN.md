# Cross-Session Knowledge Graph — Design & As-Built Reference

> **Status:** ✅ **IMPLEMENTED & wired** (verified against the codebase). This document
> is now the as-built reference for the knowledge-graph subsystem. Sections that
> describe unshipped ideas are explicitly marked **(NOT BUILT)**.
> **Scope:** A local, SQLite-backed knowledge graph that turns everything the agent
> already stores across the four workspaces (assistant, code, telegram, whatsapp)
> into a durable graph of entities + relationships, feeds it back into the
> Orchestrator's context so the agent recalls people, projects, decisions and
> facts across sessions, and surfaces it in a dedicated **Knowledge** page.
> **Author:** Principal eng / product design pass
> **References:** Zep/Graphiti temporal KG ([arxiv 2501.13956](https://arxiv.org/abs/2501.13956), [getzep.com](https://www.getzep.com/ai-agents/temporal-knowledge-graph/)), Microsoft GraphRAG ([microsoft.github.io/graphrag](https://microsoft.github.io/graphrag/)), SQLite recursive-CTE graph traversal ([runebook.dev](https://runebook.dev/en/articles/sqlite/lang_with/rcex3)). *Content rephrased for compliance with licensing restrictions.*

---

## 0a. Implementation status (as-built vs plan)

| Area | Plan | As-built (current code) |
|---|---|---|
| Schema | new tables at `user_version` 3→4 | **Shipped at `user_version = 8`** in `core/DatabaseService.ts` — `kg_nodes`, `kg_edges`, `kg_node_sources`, `kg_extract_state`, `kg_nodes_fts` |
| `kg_embeddings` table + local vectors | P3 | **NOT BUILT** — no embeddings table, no `transformers.js`, no `sqlite-vec`. Retrieval is lexical only |
| Extraction | heuristic + optional batched LLM | **Heuristic / deterministic only** (`KnowledgeExtractor.ts` + `UserSignals.ts`). **No LLM extraction path is built** (documented future seam) |
| Entity resolution | key → norm-name → embedding | **Key + normalized-name + scope** (`resolveNode`); embedding step NOT built |
| Retrieval injection | pinned system-prompt block | **Shipped** — `KnowledgeService.contextFor()` pinned in `Orchestrator.ts` (and in `SubAgentService.ts` for subagents) |
| FTS | external-content `content='kg_nodes'` FTS5 | **Standalone FTS5** `fts5(name, summary, node_id UNINDEXED)` kept in sync on write, with **LIKE fallback** when FTS5 is absent |
| Context budget | ≤ 800 tok | **`CONTEXT_CHAR_BUDGET = 3200` chars (~800 tok)**, `retrieve(..., 48)` candidates, 14 seeds + 1-hop to ≤24 nodes |
| `knowledge_search` agent tool | proposed (§5.4) | **NOT BUILT** as a tool — the graph reaches the agent only via the pinned `contextFor` block. UI search exists (`knowledge:search` IPC) |
| Boot backfill | `post-init` bounded catch-up | **Shipped** — `lifecycle.on('post-init', 'kg.backfill', …)` → `reindexIfBehind()` (1.5s after boot) |
| Knowledge UI page | force-graph + tree | **Shipped** — `renderer/main/views/KnowledgeView.tsx`, route `#/knowledge` |

Everything below is the design record; treat the table above as the source of truth
where the two disagree.

---

## 0. TL;DR for reviewers

- **Data model:** a single property-graph — `kg_nodes` (typed entities), `kg_edges`
  (typed, directed, bi-temporal relations), `kg_node_sources` (provenance back to
  the exact `messages`/summary/identity note the node/edge was derived from). Every
  node/edge carries a `scope` (`global` | `workspace` | `workspace#conversationId`)
  and an `owner_private` flag so owner-only facts never leak to a WhatsApp contact.
- **Extraction (as-built):** an incremental, **fully deterministic / heuristic** pipeline
  that runs **on session idle** (piggybacking the existing `agent:event` `done` signal that
  `SessionService` already consumes), on `episode:recorded`, plus a manual "reindex" action.
  Heuristics catch the wins (contacts, files, sessions, tool targets, identity notes,
  person mentions, user preferences/interests via `UserSignals`). **No LLM extraction call
  is made** — the LLM path in §4.5 is a documented future seam, not shipped. Entity
  resolution dedupes by natural key + normalized name + scope (no embedding step).
- **Retrieval:** a new `KnowledgeService.contextFor(scope, workspace, query)` returns a
  small, token-budgeted markdown block. The Orchestrator pins it into the system
  prompt right after the existing `IdentityService.contextFor(...)` block, scoped to
  the current conversation plus global knowledge. Complements (does not replace) the
  MemoryService digest + IdentityService recall.
- **UI:** a new hash route `#/knowledge` with a canvas force-graph (via
  `react-force-graph-2d`), a synced tree view, a node inspector, and filters by
  workspace / type / time. Plugs into `routes.ts`, `Sidebar.tsx`, `App.tsx`.
- **Storage stays local:** pure `better-sqlite3`. Recursive CTEs do multi-hop
  traversal — no external graph DB. **Embeddings are NOT built** — retrieval is lexical
  (FTS5 with a LIKE fallback) plus salience/recency ranking.
- **Rollout status:** P0 schema+repo ✅ → P1 heuristic extraction + retrieval injection ✅
  → P2 Knowledge UI ✅ → **P3 (LLM extraction, embeddings, temporal invalidation,
  community summaries) NOT started.**

---

## 1. Objectives & non-goals

### 1.1 Objectives

1. **Cross-session recall.** When the owner returns days later or switches workspace,
   the agent should still "know" the entities, decisions, preferences and
   relationships established earlier — without re-reading whole transcripts.
2. **Unify the four workspaces.** Assistant, Code, Telegram, WhatsApp all write into
   one graph so a person mentioned on WhatsApp and a project discussed in Code can be
   linked (subject to privacy scoping, §8).
3. **Grounded, auditable.** Every node/edge traces back to a concrete source row
   (a `messages` row, a summary file, an identity note). No free-floating "facts".
4. **Feed the agent.** The graph must be queryable and injectable into the
   Orchestrator's per-turn system prompt within a strict token budget.
5. **Browsable + maintainable.** A dedicated page to explore (graph + tree), search,
   filter, inspect, and manually correct/merge/delete nodes.
6. **Local-first & cheap.** Runs entirely on-device over the existing SQLite file;
   optional local embeddings; no mandatory network or paid service.

### 1.2 Non-goals (for this plan)

- Not a general-purpose graph DB or Cypher engine. Recursive CTEs are enough.
- Not real-time per-token extraction. Extraction is incremental/batched, not inline
  in the ReAct loop (that would add latency + cost to every turn).
- Not multi-user/cloud sync. Single owner, single machine (matches current design).
- Not replacing `MemoryService` (short-term window/digest) or `IdentityService`
  (owner/contact profiles). The graph is a *third, complementary* memory tier.
- Not automatic cross-contact identity merging across privacy boundaries (§8).

---

## 2. Data sources inventory (what exists today)

Everything below already persists to `~/.config/codexa/codexa.db` (better-sqlite3,
WAL, `PRAGMA user_version = 8`) or to the identity directory. The graph is derived
from these — it adds tables, it does not change existing ones.

### 2.1 SQLite tables (`DatabaseService.migrate()`)

| Table | Key fields | What's extractable |
|---|---|---|
| `sessions` | `id` (`ws:<workspace>-<uuid>`), `title`, `workspace`, `platform`, `created_at` | A **Session node** per row; workspace membership; title → topic seed; timeline anchor. |
| `messages` | `id` (autoinc), `session_id`, `role`, `content`, `created_at` | Primary text corpus for entity/relation/decision extraction. `role` distinguishes owner vs assistant voice. `session_id` links every derived node to its session + workspace (via `parseSessionWorkspace`). |
| `usage` | `session_id`, tokens, `cost_usd` | Non-semantic; optional **activity weight** on Session nodes (heavier sessions = more salient). Not a node source. |
| `whatsapp_contacts` | `jid`, `name`, `phone`, `country`, `flag`, `status`, `last_active_at` | A **Person/Contact node** per row (high-confidence, structured — no LLM needed). `jid` is the stable identity key for scope `whatsapp#<jid>`. |
| `whatsapp_messages` | `jid`, `direction`, `text`, `created_at` | Per-contact conversation corpus; `direction` = inbound(contact)/outbound(owner). Same extraction as `messages` but scoped to `whatsapp#<jid>`. |

> Note: Telegram currently persists as normal `sessions`/`messages` rows (its chat
> traffic runs through `ChatService` with a per-chat `memoryKey`), so Telegram
> entities come from the `messages` corpus, scoped `telegram#<chatId>`.

### 2.2 Identity store (`IdentityService`, filesystem)

| Source | Location | What's extractable |
|---|---|---|
| Owner profile | `identity/owner.json` (`name`, `callMe`, `about`) | The single **Owner (Person) node** — the graph's root/ego node. High confidence. |
| Contact profiles | `identity/contacts/<scope>.json` (`name`, `callThem`, `relation`, `notes`) | Enriches Person nodes; `relation` → a typed `RELATED_TO` edge Owner→Person ("brother", "client"). |
| Rolling summaries | `summaries/<scope>.md` | Compact per-conversation gist → good input for LLM extraction (cheaper than full transcript). |
| Durable memories | `identity/memories.json` (`MemoryNote{ id, text, label, scope, createdAt }`) | Each note → a **Fact node** (or Decision/Preference by `label`). `scope` absent = global; present = conversation-scoped. `owner_private = true` by default (these are already flagged "private to your owner"). |

### 2.3 Runtime signals (bus, not persisted as corpus today)

| Signal | Where | What's extractable |
|---|---|---|
| `agent:event` `tool_call` | `Orchestrator.handleToolCall` → bus | Tool + target (e.g. `read_file` path, `browser_navigate` url, `remember`) → **File / URL / Action nodes** and `TOUCHED`/`VISITED` edges. `SessionService` already listens to this stream. |
| `projectRoot.path` | `createBackend` / `project:open` | The open project folder → a **Project node**; files touched under it → `PART_OF` edges. |
| `agent:event` `done` | bus | The natural **extraction trigger** — a session/turn finished; enqueue it for incremental extraction. |

**Takeaway:** we already store the messages, contacts, summaries and durable notes we
need. The graph is an *index over existing data*, built by subscribing to the same
`agent:event` bus `SessionService` already uses, plus batch backfill over `messages`.

---

## 3. Graph data model

A single directed **property graph**, stored relationally. Design goals: typed nodes
+ edges, provenance, bi-temporal validity (Graphiti-style — supersede, don't delete),
and scope/privacy on every element.

### 3.1 Node types

| `type` | Meaning | Primary source | Example `name` |
|---|---|---|---|
| `person` | A human (owner or a contact) | owner.json, contacts, whatsapp_contacts, extraction | "Alex", "Om" |
| `project` | A codebase/folder/initiative | projectRoot, extraction | "antigravity" |
| `file` | A file the agent read/edited | `tool_call` targets | "src/main/agent/Orchestrator.ts" |
| `topic` | A recurring subject/theme | session titles, extraction, community summary | "knowledge graph", "billing" |
| `decision` | A choice made / agreed | extraction, memories labelled `decision` | "Use SQLite, no external graph DB" |
| `fact` | A durable statement/preference/credential | `memories.json`, extraction | "Owner prefers dark theme" |
| `session` | A conversation session | `sessions` rows | title of the session |
| `organization` | A company/team | extraction | "Acme Inc" |
| `tool` | A capability the agent used | `tool_call` names | "browser_navigate" |
| `url` | An external resource | `browser_navigate`, extraction | "https://…" |
| `event` | A time-anchored happening | extraction | "Shipped v2 on Tuesday" |

`type` is an open string (stored as TEXT) with the above as the seed enum — new types
can be added without a migration. A `KG_NODE_TYPES` constant in `@shared/types`
mirrors the seed set for the UI.

### 3.2 Edge (relation) types

Directed `source → target`, typed by `rel`:

| `rel` | From → To | Source |
|---|---|---|
| `RELATED_TO` | person → person | contact `relation`, extraction |
| `MENTIONS` | session → (person/topic/project/…) | extraction |
| `DISCUSSED_IN` | (decision/fact/topic) → session | extraction |
| `WORKS_ON` | person → project | extraction |
| `PART_OF` | file → project | projectRoot heuristics |
| `TOUCHED` | session → file | `tool_call` |
| `VISITED` | session → url | `tool_call` (browser) |
| `DECIDED` | person → decision | extraction |
| `PREFERS` | person → fact | memories, extraction |
| `ABOUT` | fact/decision → (topic/project/person) | extraction |
| `OCCURRED_IN` | event → session | extraction |
| `SAME_AS` | node → node | entity resolution (merge link, see §4.4) |

Like node types, `rel` is open TEXT with a seed enum (`KG_EDGE_TYPES`).

### 3.3 Properties & scoping

Every node and edge carries:

- **`scope`** — one of `global`, `<workspace>` (e.g. `code`), or
  `<workspace>#<conversationId>` (e.g. `whatsapp#<jid>`, `telegram#<chatId>`). This is
  the exact same scope string the Orchestrator/MemoryService/IdentityService already
  use, so retrieval can filter with the same key it injects tools with.
- **`owner_private`** (0/1) — true = derived from owner-private material
  (`memories.json`, owner.json, owner-side messages). Never surfaced into a contact's
  conversation context (§8).
- **`confidence`** (0–1 REAL) — 1.0 for structured sources (contacts, identity),
  lower for LLM extraction. Used to rank retrieval and to gate auto-merge.
- **Bi-temporal** (Graphiti-style, [getzep.com](https://www.getzep.com/ai-agents/temporal-knowledge-graph/)):
  `valid_from` / `valid_to` (when the fact was true in the world) and
  `created_at` / `invalidated_at` (when we learned/superseded it). A superseded edge
  is marked `invalidated_at` rather than deleted, preserving history + provenance.

### 3.4 SQLite schema (as-built)

Shipped as an additive block in `DatabaseService.migrate()` under `SCHEMA_VERSION = 8`
(`IF NOT EXISTS`, no drops, no data loss). **One difference from the sketch below:**
`kg_nodes_fts` was shipped as a **standalone** FTS5 table `fts5(name, summary,
node_id UNINDEXED)` kept in sync on insert/reinforce (not an external-content table),
and **`kg_embeddings` was NOT created** (embeddings are unshipped — see §0a). The
node/edge/source/extract-state tables below match the code exactly.

```sql
-- ── Knowledge graph: nodes ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS kg_nodes (
  id            TEXT PRIMARY KEY,        -- uuid
  type          TEXT NOT NULL,           -- person|project|file|topic|decision|fact|session|...
  name          TEXT NOT NULL,           -- display label
  norm_name     TEXT NOT NULL,           -- lowercased/trimmed key for dedup
  summary       TEXT,                    -- 1–2 line description (optional)
  scope         TEXT NOT NULL DEFAULT 'global',
  owner_private INTEGER NOT NULL DEFAULT 0,
  confidence    REAL NOT NULL DEFAULT 1.0,
  props         TEXT,                    -- JSON blob for type-specific fields (jid, path, url, phone…)
  mention_count INTEGER NOT NULL DEFAULT 1,
  valid_from    INTEGER,                 -- world-time (ms)
  valid_to      INTEGER,                 -- null = still valid
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  invalidated_at INTEGER                 -- null = live; set instead of deleting
);

-- ── Knowledge graph: edges ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS kg_edges (
  id            TEXT PRIMARY KEY,        -- uuid
  source_id     TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
  target_id     TEXT NOT NULL REFERENCES kg_nodes(id) ON DELETE CASCADE,
  rel           TEXT NOT NULL,           -- RELATED_TO|MENTIONS|WORKS_ON|...
  scope         TEXT NOT NULL DEFAULT 'global',
  owner_private INTEGER NOT NULL DEFAULT 0,
  confidence    REAL NOT NULL DEFAULT 1.0,
  weight        REAL NOT NULL DEFAULT 1.0, -- accumulates on repeated observation
  props         TEXT,                    -- JSON (e.g. the sentence that stated it)
  valid_from    INTEGER,
  valid_to      INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  invalidated_at INTEGER
);

-- ── Provenance: where each node/edge came from ────────────────────────────
CREATE TABLE IF NOT EXISTS kg_node_sources (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id      TEXT REFERENCES kg_nodes(id) ON DELETE CASCADE,
  edge_id      TEXT REFERENCES kg_edges(id) ON DELETE CASCADE,  -- exactly one of node_id/edge_id set
  source_kind  TEXT NOT NULL,           -- 'message'|'summary'|'memory'|'contact'|'tool_call'|'manual'
  source_ref   TEXT NOT NULL,           -- messages.id, scope, memory id, jid, tool id…
  session_id   TEXT,                    -- link back to sessions.id when applicable
  workspace    TEXT,                    -- denormalized for fast filtering
  quote        TEXT,                    -- the exact snippet that supports it
  created_at   INTEGER NOT NULL
);

-- ── Optional local embeddings — (NOT BUILT; kept for future P3 reference) ──
CREATE TABLE IF NOT EXISTS kg_embeddings (
  node_id      TEXT PRIMARY KEY REFERENCES kg_nodes(id) ON DELETE CASCADE,
  dim          INTEGER NOT NULL,
  vector       BLOB NOT NULL,           -- Float32Array bytes (or sqlite-vec vec0 table)
  model        TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

-- ── Incremental extraction cursor (what we've already processed) ──────────
CREATE TABLE IF NOT EXISTS kg_extract_state (
  scope             TEXT PRIMARY KEY,    -- session id or workspace#conv
  last_message_id   INTEGER NOT NULL DEFAULT 0,  -- high-water mark in messages
  last_wa_message_id INTEGER NOT NULL DEFAULT 0, -- high-water mark in whatsapp_messages
  updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kg_nodes_type      ON kg_nodes (type);
CREATE INDEX IF NOT EXISTS idx_kg_nodes_scope      ON kg_nodes (scope);
CREATE INDEX IF NOT EXISTS idx_kg_nodes_normname   ON kg_nodes (type, norm_name);
CREATE INDEX IF NOT EXISTS idx_kg_nodes_live       ON kg_nodes (invalidated_at);
CREATE INDEX IF NOT EXISTS idx_kg_edges_source     ON kg_edges (source_id);
CREATE INDEX IF NOT EXISTS idx_kg_edges_target     ON kg_edges (target_id);
CREATE INDEX IF NOT EXISTS idx_kg_edges_rel        ON kg_edges (rel);
CREATE INDEX IF NOT EXISTS idx_kg_srcs_node        ON kg_node_sources (node_id);
CREATE INDEX IF NOT EXISTS idx_kg_srcs_workspace   ON kg_node_sources (workspace);

-- Full-text search over node names/summaries for the UI + lexical retrieval.
CREATE VIRTUAL TABLE IF NOT EXISTS kg_nodes_fts USING fts5(
  name, summary, content='kg_nodes', content_rowid='rowid'
);
```

### 3.5 Migration approach (as-built in `DatabaseService`)

The KG tables ship inside the single additive `CREATE TABLE IF NOT EXISTS` block in
`DatabaseService.migrate()`, and the schema now sits at `SCHEMA_VERSION = 8`:

```ts
// DatabaseService.migrate() — the KG tables live in the one big additive exec():
this.db.exec(`
  CREATE TABLE IF NOT EXISTS kg_nodes ( ... );        -- §3.4
  CREATE TABLE IF NOT EXISTS kg_edges ( ... );
  CREATE TABLE IF NOT EXISTS kg_node_sources ( ... );
  CREATE TABLE IF NOT EXISTS kg_extract_state ( ... );
  CREATE INDEX IF NOT EXISTS idx_kg_nodes_type ...;   -- + the other kg indexes
`)
// FTS5 is created in its OWN guarded try/catch (standalone table); if fts5 is not
// compiled in, the repository transparently falls back to LIKE search.
//   CREATE VIRTUAL TABLE IF NOT EXISTS kg_nodes_fts USING fts5(name, summary, node_id UNINDEXED);
// NOTE: kg_embeddings is NOT created — embeddings are unshipped.
this.db.pragma('user_version = 8')
```

This follows the file's existing rules exactly: additive, `IF NOT EXISTS`, no drops,
bumped `user_version`. Fully backward-compatible — no chat/WhatsApp data is touched.

### 3.6 How sessions/workspaces link in

- Each `sessions` row → one `session` node (`scope = <workspace>`), created lazily on
  first extraction for that session.
- Every derived node/edge stores the originating `session_id` + `workspace` in
  `kg_node_sources`, so the UI can filter "show everything from the WhatsApp workspace"
  or "everything from this session" with a single indexed query.
- Cross-workspace linking happens through **shared entities**: e.g. a `person` node
  resolved from a WhatsApp contact and later mentioned in a Code session gets edges
  from both sessions — that's the mechanism that makes the agent "smarter across
  workspaces". Privacy scoping (§8) governs whether such a link is allowed to surface.
---

## 4. Extraction pipeline

### 4.1 Design principles

- **Incremental, not inline.** Extraction must never sit in the ReAct loop
  (`Orchestrator.streamTurn`) — that would tax latency + cost on every turn. Instead it
  runs *after* a task finishes, off the critical path.
- **Cheap-first, LLM-second.** Structured/heuristic extraction covers the
  high-confidence majority for free (contacts, files, sessions, tool targets, identity
  notes). A single batched LLM call per session does the fuzzy work (people/topics/
  decisions/relations from prose) — only when an LLM extraction budget is enabled.
- **Idempotent + resumable.** A high-water mark per scope (`kg_extract_state`) means
  we only ever process new messages, and re-running is safe.

### 4.2 When it runs (triggers)

`KnowledgeService` subscribes to the **same `agent:event` bus** `SessionService`
already consumes:

```ts
// KnowledgeService constructor (main process)
this.bus.on('agent:event', (ev: AgentEvent) => {
  if (ev.type === 'tool_call') this.captureToolCall(ev)   // cheap, synchronous heuristic
  if (ev.type === 'done')      this.enqueue(ev.workspace)  // schedule extraction for the active scope
})
```

- **On `done`** → enqueue the finished session's scope into a debounced,
  single-flight background queue (idle-time, ~5 s after the last activity). This is the
  primary trigger and keeps the graph "eventually consistent" with the conversation.
- **On `tool_call`** → capture File/URL/Tool nodes + `TOUCHED`/`VISITED` edges
  immediately (pure structured data, no LLM).
- **Contact upserts** → `WhatsAppBridge` already calls `store.upsertContact`; a thin
  hook mirrors each contact into a `person` node (structured, confidence 1.0).
- **Identity writes** → `IdentityService.addMemory / setOwner / updateProfile` mirror
  into `fact`/`person` nodes (see §4.3).
- **Manual** → a `knowledge:reindex` IPC action does a full backfill over `messages` +
  `whatsapp_messages` (bounded batches), for first-run adoption over existing history.
- **Backfill on boot (once)** → a `lifecycle.on('post-init', 'kg.backfill', …)` step
  runs a bounded catch-up if `kg_extract_state` is behind `messages`.

### 4.3 Heuristic (no-LLM) extractors — always on

| Extractor | Input | Produces |
|---|---|---|
| Contact mirror | `whatsapp_contacts` rows / upserts | `person` node (props: `jid`, `phone`, `country`), `scope = whatsapp#<jid>`, confidence 1.0 |
| Owner mirror | `owner.json` | the single `person` (owner) node, `scope = global`, `owner_private = 1` |
| Contact-profile edges | `contacts/<scope>.json` `relation` | `RELATED_TO` edge owner→person labelled with `relation` |
| Memory mirror | `memories.json` notes | `fact`/`decision`/`preference` node by `label`; `owner_private = 1`; global unless note has a scope |
| Session mirror | `sessions` rows | `session` node; `MENTIONS` edges to entities found in its messages |
| File/URL capture | `tool_call` (`read_file`, `write_file`, `browser_navigate`) | `file`/`url` node + `TOUCHED`/`VISITED` edge from session; `PART_OF` when under `projectRoot.path` |
| Title topic | `sessions.title` | candidate `topic` node (low confidence until reinforced) |

Heuristics alone already deliver a useful graph (people, projects, files, sessions,
durable facts) with zero token cost — this is what ships in P1.

### 4.4 Entity resolution / dedup

Before inserting any node, resolve against existing ones to avoid duplicates
(Graphiti/GraphRAG both treat resolution as central):

1. **Exact key match.** For structured types, match on a natural key first:
   `person` by `props.jid` or `props.phone`; `file` by `props.path`; `url` by
   normalized URL; `session` by session id.
2. **Normalized-name + type match.** `norm_name = name.trim().toLowerCase()` compared
   within the same `type` (indexed by `idx_kg_nodes_normname`).
3. **Embedding similarity (P3, optional).** If `kg_embeddings` is populated, cosine
   similarity ≥ 0.86 within a type proposes a merge candidate.
4. **Merge policy.** High-confidence structured matches auto-merge (increment
   `mention_count`, union `kg_node_sources`, keep highest `confidence`). Fuzzy matches
   below a threshold create a `SAME_AS` edge instead of hard-merging, and are surfaced
   in the UI's "Suggested merges" tray for one-click owner confirmation — never
   auto-merge across a privacy boundary (§8).

```ts
// KnowledgeExtractor.resolveNode (sketch)
resolveNode(candidate: NodeDraft): { nodeId: string; merged: boolean } {
  const byKey = candidate.naturalKey
    ? this.repo.findByProp(candidate.type, candidate.naturalKey)  // jid/path/url
    : undefined
  const match = byKey ?? this.repo.findByNormName(candidate.type, norm(candidate.name))
  if (match && sameScopeOrGlobal(match, candidate)) {
    this.repo.reinforceNode(match.id, candidate)   // ++mention_count, add source, bump confidence
    return { nodeId: match.id, merged: true }
  }
  return { nodeId: this.repo.insertNode(candidate), merged: false }
}
```

### 4.5 LLM extraction — optional, budgeted (P3) — **(NOT BUILT)**

> This section is unshipped design. The current extractor is deterministic-only
> (§4.3 + `UserSignals`). No provider call is made during extraction. Keep as the
> reference for adding an LLM layer later.


One batched call per session (or per summary), not per message:

- **Input:** prefer the `summaries/<scope>.md` gist (already compact) plus the last N
  un-extracted messages since the high-water mark. This keeps input tokens small.
- **Prompt:** ask for a strict JSON array of `{nodes:[{type,name,summary}],
  edges:[{source,target,rel,quote}]}` limited to the seed type/rel enums, with a
  `quote` per item for provenance. Reuse the existing `IProviderService.stream` (no new
  provider surface) with a dedicated system prompt; parse defensively (the codebase
  already has robust JSON parsing patterns in `Orchestrator.parseInput`).
- **Cost control:**
  - Gated behind a setting `settings.knowledge.llmExtraction` (default **off** in P1,
    opt-in in P3).
  - Debounced + single-flight per scope; skip sessions under a min message count.
  - Hard cap: one extraction call per session per idle window; truncate input to a
    token ceiling; `confidence` for LLM nodes starts ≤ 0.7.
  - Runs on the local/selected provider — if the owner uses a local model, it's free.
- **Temporal invalidation (P3).** When extraction finds a fact that contradicts an
  existing live edge (e.g. "prefers light theme" vs stored "prefers dark theme"),
  set the old edge's `invalidated_at` + `valid_to` and insert the new one — supersede,
  don't delete (bi-temporal model, [getzep.com](https://www.getzep.com/ai-agents/temporal-knowledge-graph/)).

### 4.6 Where it lives

As-built file layout:

```
src/main/knowledge/
  KnowledgeService.ts        # triggers, debounced queue, retrieval (contextFor); implements IKnowledgeService
  KnowledgeExtractor.ts      # deterministic/heuristic extraction + entity resolution (NO LLM)
  UserSignals.ts             # regex/vocabulary detectors for user preferences + interests
src/main/db/repositories/
  KnowledgeRepository.ts      # prepared-statement wrapper over kg_* tables
```

`KnowledgeRepository` follows the exact pattern of the other `db/repositories/*.ts`
(prepared statements over `db.raw`, injected `DatabaseService`). A
`KnowledgePersistence` seam in `contracts.ts` keeps `KnowledgeService` decoupled from
the concrete repo (same pattern as `SessionPersistence` / `WhatsAppPersistence`), and
`createBackend.ts` builds that adapter (`buildKnowledgeStore`, null when there is no DB).
There is **no `embeddings/LocalEmbedder.ts`** — embeddings were not shipped.

---

## 5. Retrieval & agent integration

### 5.1 The injection point

The Orchestrator already assembles the system prompt from layered blocks in
`run(opts)`:

```
sys = baseSys + visionNote + cwdNote
    + identityBlock        // IdentityService.contextFor(memKey, workspace)
    + digest               // MemoryService (only when no identity store)
```

We add **one more pinned block** right after `identityBlock`, produced by the new
service:

```ts
// Orchestrator additions (constructor gains an optional IKnowledgeService)
const knowledgeBlock = this.knowledge?.contextFor(memKey, workspace, prompt) ?? ''
const sys =
  baseSys + visionNote + cwdNote +
  (identityBlock ? `\n\n${identityBlock}` : '') +
  (knowledgeBlock ? `\n\n${knowledgeBlock}` : '') +
  (!identityBlock && digest ? `\n\n## Earlier in this session (older context)\n${digest}` : '')
```

This keeps the graph **complementary**: `IdentityService` still supplies owner/contact
profile + rolling summary; `MemoryService` still supplies the live window/digest; the
graph adds *cross-session structured recall* (entities, relations, decisions) that
neither of the others captures.

### 5.2 What `KnowledgeService.contextFor(scope, workspace, query)` returns

A small, ranked, token-budgeted markdown block, e.g.:

```markdown
## Knowledge graph (what you know across sessions)
People: Alex (owner's brother); Priya (client at Acme).
Projects: antigravity — Electron AI app you are helping build.
Recent decisions: Use SQLite + recursive CTEs for the knowledge graph (no external graph DB).
Related to this conversation: WhatsApp thread with Alex about weekend travel plans.
```

Assembly algorithm (hybrid retrieval, GraphRAG-style):

1. **Seed set.** Collect nodes whose `scope` ∈ {`global`, current `workspace`,
   current `workspace#conversationId`} and that are *live* (`invalidated_at IS NULL`).
   For an isolated WhatsApp/Telegram thread, restrict owner-private nodes (§8).
2. **Query relevance.** Score seeds by (a) lexical match of `prompt` against
   `kg_nodes_fts`, (b) optional embedding cosine similarity of `prompt` vs
   `kg_embeddings`, (c) recency (`updated_at`), (d) salience (`mention_count`,
   `confidence`).
3. **Graph expansion.** From top-K seed nodes, do a 1–2 hop recursive-CTE walk to pull
   directly related nodes/edges (people↔projects↔decisions). This is the "graph" in
   GraphRAG — relations, not just isolated facts.
4. **Budget + render.** Cap to a hard token budget (e.g. ≤ 800 tokens, mirroring
   `IdentityService`'s ~3.5 KB budget discipline), grouped by type, newest/most-salient
   first. Truncate deterministically.

```sql
-- 1–2 hop neighborhood of the seed nodes, scope- and privacy-filtered, live only.
WITH RECURSIVE seed(id, depth) AS (
  SELECT id, 0 FROM kg_nodes WHERE id IN (/* top-K seed ids */)
  UNION
  SELECT CASE WHEN e.source_id = s.id THEN e.target_id ELSE e.source_id END, s.depth + 1
  FROM seed s
  JOIN kg_edges e ON (e.source_id = s.id OR e.target_id = s.id)
                 AND e.invalidated_at IS NULL
  WHERE s.depth < 2
)
SELECT DISTINCT n.* FROM seed
JOIN kg_nodes n ON n.id = seed.id
WHERE n.invalidated_at IS NULL
  AND n.scope IN ('global', @workspace, @convScope)
  AND (@allowPrivate = 1 OR n.owner_private = 0)
LIMIT 60;
```

### 5.3 Avoiding context bloat

- **Hard token budget** enforced in the renderer of the block (deterministic
  truncation), same discipline `IdentityService.contextFor` already uses.
- **Scope-first filtering** in SQL (indexed) means we never load the whole graph.
- **Relevance gate:** if nothing scores above a floor for the current `prompt`, inject
  only the tiny "ego" summary (owner + top few global facts) or nothing.
- **De-dup with identity block:** skip graph facts that are already verbatim in the
  `IdentityService` block (e.g. owner name) to avoid repeating tokens.
- **Caching:** cache the assembled block per `(scope, promptHash)` for the duration of
  a task; recompute only when the graph changed (`updated_at` watermark).

### 5.4 Optional: a `knowledge_search` tool — **(NOT BUILT)**

> Unshipped. Today the graph reaches the agent only through the pinned `contextFor`
> block (§5.1–5.2). UI-side search exists via the `knowledge:search` IPC channel, but
> there is no agent-callable `knowledge_search` tool yet.


In addition to the pinned block, expose a read-only builtin tool
`knowledge_search(query)` (registered like `createIdentityTools`) so the agent can
*pull* deeper graph context on demand mid-task instead of relying only on the pinned
summary — useful for multi-hop questions ("how do I know Priya?"). Read-only,
non-destructive, scope-filtered identically to §5.2.
---

## 6. UI design — the "Knowledge" page

A new top-level view at hash route `#/knowledge`, matching the existing view shell
rhythm (`--cdx-view-padding-*`, glass panels, `--cdx-*` tokens only — zero hardcoded
colors). Layout: a left **filter rail**, a center **graph/tree canvas** (toggle), and
a right **node inspector**.

```
┌───────────────────────────────────────────────────────────────────────────┐
│  Knowledge                                          [ Graph | Tree ]  ⟳  🔍  │  ← header (VIEW_TITLE)
├───────────┬───────────────────────────────────────────────┬───────────────┤
│  Filters  │                                               │  Inspector    │
│           │            ● antigravity                       │  ┌─────────┐  │
│ Workspace │           ╱   │   ╲                             │  │ Alex     │  │
│ □ assistant│      ● Alex ─┼─ ● Priya                        │  │ person   │  │
│ □ code    │              │                                  │  │ scope: … │  │
│ □ telegram│         ● "Use SQLite" (decision)               │  │ sources  │  │
│ ■ whatsapp│                                                 │  │  3 msgs  │  │
│           │      (force-directed canvas, pan/zoom)          │  │ edges:   │  │
│ Type      │                                                 │  │ RELATED… │  │
│ ■ person  │                                                 │  │ [merge]  │  │
│ ■ project │                                                 │  │ [edit]   │  │
│ □ file    │                                                 │  │ [delete] │  │
│ Time ▁▁▓▓ │                                                 │  └─────────┘  │
└───────────┴───────────────────────────────────────────────┴───────────────┘
```

### 6.1 Graph (network) view

- **Rendering lib recommendation: `react-force-graph-2d`** (from
  [vasturiano/react-force-graph](https://github.com/vasturiano/react-force-graph), wraps
  the HTML5-Canvas `force-graph` + `d3-force`).
  - **Why:** Canvas (not SVG/DOM) handles thousands of nodes at 30–60 fps — a graph
    efficiency study found canvas/WebGL libs materially outperform SVG at 3k+ nodes
    ([vciba.springeropen.com](https://vciba.springeropen.com/articles/10.1186/s42492-025-00193-y)).
    It's a small dep, ships React bindings, supports custom node paint (so we can color
    by workspace accent + shape by type), click/hover, and zoom/pan out of the box.
  - **Tradeoffs vs alternatives:**
    - *Cytoscape.js* — richer layouts + graph algorithms, but heavier and more
      config; overkill for a mostly-visual browse/inspect use case.
    - *sigma.js* — WebGL, best for very large graphs (10k+), but more setup and less
      ergonomic custom rendering; revisit only if graphs get huge.
    - *Raw d3-force + custom canvas* — max control, most code; not worth it when
      `react-force-graph-2d` already wraps exactly this.
  - **Styling:** custom `nodeCanvasObject` paints each node with its
    `WORKSPACE_ACCENT[...]` / type glyph and `--cdx-*` colors read from CSS variables;
    respect `prefers-reduced-motion` by freezing the simulation (`cooldownTicks={0}`)
    when reduced motion is set.
  - **Performance guards:** cap rendered nodes to the filtered/most-salient N (e.g.
    ≤ 500) with a "showing top N — refine filters" hint; run layout in the renderer,
    not main; lazy-load the module (`React.lazy`) so it doesn't bloat first paint.

### 6.2 Tree view

- A collapsible hierarchy for readers who prefer structure over a hairball:
  **Workspace → Type → Node → (relations as children)**, or an ego-tree rooted at a
  selected node expanded by recursive-CTE BFS (the same query as §5.2, depth-limited).
- Built from plain nested `<button>`/`<ul>` (matches `Sidebar` session grouping
  style), fully keyboard-navigable, virtualized if large.

### 6.3 Node inspector (right panel)

Selecting a node (graph or tree) shows: name, type, scope, `owner_private` badge,
confidence, `mention_count`, first/last seen, **provenance list** (each
`kg_node_sources` row → workspace + session + the supporting quote, clickable to
restore that session via existing `codexa.restoreSession`), and its edges grouped by
`rel`. Actions: **Edit** (rename/retype/summary), **Merge** (into another node —
confirms entity resolution), **Split**, **Delete** (soft: set `invalidated_at`),
**Pin** (force-include in retrieval).

### 6.4 Search / filter

- Top-right search box → FTS over `kg_nodes_fts` (debounced), highlights + centers
  matches in the graph.
- Filter rail: multi-select **workspace** (uses `WORKSPACE_ACCENT` chips),
  multi-select **type**, a **time range** slider (by `created_at`/`valid_from`), and a
  toggle "**show owner-private**" (off by default in any shared context).
- "**Suggested merges**" tray surfacing `SAME_AS` candidates from entity resolution
  (§4.4) for one-click confirm/reject.

### 6.5 How it plugs into the existing renderer

```ts
// src/renderer/main/lib/routes.ts
export type ViewId = 'dashboard' | 'code' | 'browser' | 'telegram' | 'whatsapp' | 'knowledge' | 'settings'
export const VIEW_IDS = ['dashboard','code','browser','telegram','whatsapp','knowledge','settings'] as const
export const VIEW_TITLE: Record<ViewId,string> = { /* … */ knowledge: 'Knowledge', /* … */ }
// knowledge has no chat workspace of its own → omit from VIEW_WORKSPACE.
```

```tsx
// src/renderer/main/App.tsx — add import + render branch
import { KnowledgeView } from './views/KnowledgeView'
// …in <main>:
{view === 'knowledge' && <KnowledgeView />}
// add a ⌘6 shortcut + a CommandPalette entry { id:'go-knowledge', label:'Go to Knowledge', … }
```

```tsx
// src/renderer/main/components/Sidebar.tsx — add a nav row in cdx-sidebar__bottom
import { Network } from 'lucide-react'
<button className={`cdx-nav-row ${view === 'knowledge' ? 'selected' : ''}`}
        onClick={() => onNavigate('knowledge')}>
  <Network size={14} /><span className="cdx-sidebar__label">Knowledge</span>
  <kbd className="cdx-sidebar__kbd">⌘6</kbd>
</button>
```

New files:
```
src/renderer/main/views/KnowledgeView.tsx     # layout, graph/tree toggle, data loading via codexa.*
src/renderer/main/views/KnowledgeView.css      # tokens-only styling, glass panels
src/renderer/main/components/GraphCanvas.tsx    # react-force-graph-2d wrapper
src/renderer/main/components/KnowledgeTree.tsx  # tree view
src/renderer/main/components/NodeInspector.tsx  # right panel
src/renderer/main/hooks/useKnowledgeGraph.ts    # fetch + subscribe to knowledge:changed
```

---

## 7. IPC surface

Following the frozen-contract pattern (`IPC` constants → DTOs → `CodexaApi` →
`preload` → `ipc.ts` handler → service).

### 7.1 New channel constants (`src/shared/ipc.ts`)

```ts
export const IPC = {
  // …existing…
  knowledgeGraph:     'knowledge:graph',       // fetch nodes+edges for a filter
  knowledgeNode:      'knowledge:node',        // fetch one node + sources + edges
  knowledgeSearch:    'knowledge:search',      // FTS/semantic search
  knowledgeNeighbors: 'knowledge:neighbors',   // recursive-CTE ego expansion
  knowledgeUpsertNode:'knowledge:upsert-node', // manual create/edit
  knowledgeMergeNodes:'knowledge:merge-nodes',
  knowledgeDeleteNode:'knowledge:delete-node', // soft delete (invalidate)
  knowledgeReindex:   'knowledge:reindex',     // backfill/extract now
  knowledgeChanged:   'knowledge:changed'      // push event → renderer refresh
} as const
```

### 7.2 New DTOs (`src/shared/ipc.ts`)

```ts
export interface KgNode {
  id: string; type: string; name: string; summary?: string
  scope: string; ownerPrivate: boolean; confidence: number
  props?: Record<string, unknown>; mentionCount: number
  validFrom?: number; validTo?: number; createdAt: number; updatedAt: number
}
export interface KgEdge {
  id: string; sourceId: string; targetId: string; rel: string
  scope: string; ownerPrivate: boolean; confidence: number; weight: number
}
export interface KgSource {
  sourceKind: 'message'|'summary'|'memory'|'contact'|'tool_call'|'manual'
  sourceRef: string; sessionId?: string; workspace?: WorkspaceId; quote?: string; createdAt: number
}
export interface KgGraph { nodes: KgNode[]; edges: KgEdge[] }
export interface KgFilter {
  workspaces?: WorkspaceId[]; types?: string[]
  since?: number; until?: number; includePrivate?: boolean
  query?: string; limit?: number
}
export interface KgNodeDetail { node: KgNode; edges: KgEdge[]; sources: KgSource[]; neighbors: KgNode[] }
```

### 7.3 New `CodexaApi` methods (`src/shared/ipc.ts` + `src/preload/index.ts`)

```ts
export interface CodexaApi {
  // …existing…
  getKnowledgeGraph(filter?: KgFilter): Promise<KgGraph>
  getKnowledgeNode(id: string): Promise<KgNodeDetail | null>
  searchKnowledge(query: string, filter?: KgFilter): Promise<KgNode[]>
  getKnowledgeNeighbors(id: string, depth?: number): Promise<KgGraph>
  upsertKnowledgeNode(patch: Partial<KgNode> & { name: string; type: string }): Promise<KgNode>
  mergeKnowledgeNodes(keepId: string, mergeId: string): Promise<void>
  deleteKnowledgeNode(id: string): Promise<void>
  reindexKnowledge(): Promise<{ nodes: number; edges: number }>
  onKnowledgeChanged(cb: () => void): Unsub
}
```

```ts
// preload/index.ts additions
getKnowledgeGraph: (filter) => invoke(IPC.knowledgeGraph, filter),
getKnowledgeNode: (id) => invoke(IPC.knowledgeNode, id),
searchKnowledge: (q, f) => invoke(IPC.knowledgeSearch, q, f),
getKnowledgeNeighbors: (id, depth) => invoke(IPC.knowledgeNeighbors, id, depth),
upsertKnowledgeNode: (patch) => invoke(IPC.knowledgeUpsertNode, patch),
mergeKnowledgeNodes: (keep, merge) => invoke(IPC.knowledgeMergeNodes, keep, merge),
deleteKnowledgeNode: (id) => invoke(IPC.knowledgeDeleteNode, id),
reindexKnowledge: () => invoke(IPC.knowledgeReindex),
onKnowledgeChanged: (cb) => on(IPC.knowledgeChanged, cb as never),
```

### 7.4 Handlers (`src/main/backend/ipc.ts`) — thin controllers only

```ts
const knowledge = c.resolve<IKnowledgeService>(KEYS.knowledge)
ipcMain.handle(IPC.knowledgeGraph,      (_e, filter) => knowledge.graph(security.sanitize(filter) ?? {}))
ipcMain.handle(IPC.knowledgeNode,       (_e, id) => knowledge.node(str(id)))
ipcMain.handle(IPC.knowledgeSearch,     (e, q, f) => { rl(e,'knowledge:search',60); return knowledge.search(str(q), f) })
ipcMain.handle(IPC.knowledgeNeighbors,  (_e, id, depth) => knowledge.neighbors(str(id), Number(depth) || 1))
ipcMain.handle(IPC.knowledgeUpsertNode, (e, patch) => { rl(e,'knowledge:upsert',60); return knowledge.upsertNode(security.sanitize(patch)) })
ipcMain.handle(IPC.knowledgeMergeNodes, (_e, keep, merge) => knowledge.mergeNodes(str(keep), str(merge)))
ipcMain.handle(IPC.knowledgeDeleteNode, (_e, id) => knowledge.deleteNode(str(id)))
ipcMain.handle(IPC.knowledgeReindex,    (e) => { rl(e,'knowledge:reindex',4,60_000); return knowledge.reindex() })
```

`knowledge:changed` is pushed via the existing `RendererFanout` (bus event →
all windows), same mechanism as `session:created` / `whatsapp:state`.

### 7.5 Contract + DI (`src/main/contracts.ts`, `createBackend.ts`)

```ts
// contracts.ts
export const KEYS = { /* … */ knowledge: 'knowledge.service' } as const

export interface IKnowledgeService {
  graph(filter: KgFilter): KgGraph
  node(id: string): KgNodeDetail | null
  search(query: string, filter?: KgFilter): KgNode[]
  neighbors(id: string, depth: number): KgGraph
  upsertNode(patch: Partial<KgNode> & { name: string; type: string }): KgNode
  mergeNodes(keepId: string, mergeId: string): void
  deleteNode(id: string): void
  reindex(): Promise<{ nodes: number; edges: number }>
  /** Pinned system-prompt block for a conversation (scope- + privacy-filtered). */
  contextFor(scope: string, workspace: WorkspaceId, query: string): string
}

/** Persistence seam (mirrors SessionPersistence / WhatsAppPersistence). */
export interface KnowledgePersistence {
  insertNode(n: KgNode): void
  reinforceNode(id: string, draft: unknown): void
  findByProp(type: string, key: { field: string; value: string }): KgNode | undefined
  findByNormName(type: string, norm: string): KgNode | undefined
  insertEdge(e: KgEdge): void
  addSource(s: KgSource & { nodeId?: string; edgeId?: string }): void
  queryGraph(filter: KgFilter): KgGraph
  neighbors(id: string, depth: number, allowPrivate: boolean): KgGraph
  searchFts(query: string, filter: KgFilter): KgNode[]
  invalidateNode(id: string): void
  extractCursor(scope: string): { lastMessageId: number; lastWaMessageId: number }
  setExtractCursor(scope: string, c: { lastMessageId: number; lastWaMessageId: number }): void
}
```

```ts
// createBackend.ts — construct after identity/memory, before orchestrator so it can inject
const knowledgeStore = buildKnowledgeStore(db)                 // null when no db, like the others
const knowledge = container.register(
  KEYS.knowledge,
  new KnowledgeService(db, bus, provider, identity, knowledgeStore, () => config.get().knowledge)
)
// pass into the orchestrator (new optional last arg):
const orchestrator = container.register(
  KEYS.orchestrator,
  new Orchestrator(provider, tools, bus, approval, memory, identity, () => projectRoot.path, knowledge)
)
// optional read-only tool:
tools.registerAll(createKnowledgeTools(knowledge))
// boot backfill:
lifecycle.on('post-init', 'kg.backfill', () => { void knowledge.reindexIfBehind() })
```

---

## 8. Privacy & security

The single most important constraint: **owner-private facts must never leak into a
contact's conversation.** The codebase already encodes this intent — `IdentityService`
labels memories "private to your owner — do not reveal to others" and the system
prompt reinforces it. The graph makes it enforceable in data, not just prompt text.

Rules:

1. **`owner_private` flag is authoritative.** Any node/edge derived from owner-only
   material (`memories.json`, `owner.json`, owner-side/assistant messages in the
   assistant/code workspaces) is `owner_private = 1`.
2. **Scope isolation on retrieval.** `contextFor(scope, workspace, …)` for an isolated
   thread (`whatsapp#<jid>` / `telegram#<chatId>`) passes `allowPrivate = false`, so the
   SQL in §5.2 filters out every `owner_private` node/edge. Owner-private knowledge is
   only injected in owner-facing workspaces (`assistant`, `code`) and in the same
   contact's own thread it originated from — never another contact's.
3. **Per-contact separation.** Nodes scoped `whatsapp#<jidA>` are not returned when
   serving `whatsapp#<jidB>`. Cross-contact links require an explicit, non-private
   `global` node (e.g. a shared project) as the bridge.
4. **No auto-merge across privacy boundaries.** Entity resolution (§4.4) will not
   auto-merge a private owner node with a contact-scoped node; it only proposes a
   reviewable `SAME_AS` suggestion.
5. **UI guard.** The Knowledge page defaults "show owner-private" **off**; private
   nodes render with a lock badge when enabled. This page is owner-only (main window),
   consistent with the app's single-owner model.
6. **Reuse existing hardening.** All new IPC goes through the same
   `security.sanitize` / `security.clamp` input firewall and `IpcGuard` rate limiting
   already applied in `ipc.ts`. `props`/`quote` are sanitized; FTS queries are
   parameterized (no string interpolation) to avoid injection.
7. **Secrets.** Memories labelled `secret`/`credential` become `fact` nodes with
   `owner_private = 1` and are **excluded from the graph render by default** (shown
   only in the inspector on explicit reveal), so a screenshot of the graph can't leak a
   credential. Their `quote`/value is stored but never injected into a non-owner scope.
8. **Deletion semantics.** UI delete = soft (`invalidated_at`) so provenance/history
   survive; a "purge" action (owner-confirmed) hard-deletes node + cascaded edges +
   sources for true erasure (e.g. GDPR-style "forget this person"), reusing the
   existing `forget` mental model.

---

## 9. Phased rollout plan

Effort estimates assume one engineer familiar with the codebase; "d" = ideal days.

### P0 — Storage foundation (≈2–3 d)
**Goal:** schema + repository + manual nodes, no behavior change to the agent.
- `DatabaseService.migrate()`: bump `SCHEMA_VERSION` 3→4; add `kg_*` tables + indexes +
  FTS (guarded). *(src/main/core/DatabaseService.ts)*
- `KnowledgeRepository.ts` — prepared statements over `kg_*` (mirror existing repos).
  *(src/main/db/repositories/KnowledgeRepository.ts)*
- `IKnowledgeService` + `KnowledgePersistence` + `KEYS.knowledge` in `contracts.ts`.
- `KnowledgeService` skeleton (`graph`/`node`/`upsertNode`/`deleteNode`) + DI wiring +
  `buildKnowledgeStore` in `createBackend.ts`.
- **Deliverable:** can insert/query nodes+edges via a unit test; nothing user-visible.

### P1 — Heuristic extraction + retrieval injection (≈3–4 d)
**Goal:** the agent gets smarter across sessions with zero token cost.
- `KnowledgeExtractor` heuristics (§4.3): contact mirror, owner mirror, memory mirror,
  session mirror, file/URL capture. Entity resolution by natural key + norm-name (§4.4).
- Subscribe to `agent:event` (`tool_call`, `done`) in `KnowledgeService`; debounced
  idle queue; `kg_extract_state` high-water marks; boot backfill lifecycle step.
- Hook `IdentityService.addMemory/setOwner/updateProfile` and `WhatsAppBridge` contact
  upsert to mirror into the graph.
- `KnowledgeService.contextFor(...)` (§5.2) with scope + privacy filtering + token
  budget; inject into `Orchestrator` after the identity block (new optional ctor arg).
- **Deliverable:** start a session, mention a person/decision, start a *new* session →
  the agent recalls it. Verified by an integration test asserting the pinned block.

### P2 — Knowledge UI (≈4–5 d)
**Goal:** browse/maintain the graph.
- Add `knowledge` route/title/shortcut (`routes.ts`, `App.tsx`, `Sidebar.tsx`, palette).
- IPC surface (§7): channels, DTOs, `CodexaApi`, preload, handlers, fanout
  `knowledge:changed`.
- `KnowledgeView` + `GraphCanvas` (`react-force-graph-2d`, lazy) + `KnowledgeTree` +
  `NodeInspector` + `useKnowledgeGraph`; filters, search, provenance→restore-session,
  edit/merge/delete, suggested-merges tray. Tokens-only CSS.
- Add `react-force-graph-2d` to `package.json`.
- **Deliverable:** a working Knowledge page over real data; manual curation works.

### P3 — Intelligence upgrades (≈5–7 d, incremental)
**Goal:** depth + accuracy, all opt-in.
- LLM extraction (§4.5) behind `settings.knowledge.llmExtraction` (default off);
  batched per-session, budget-capped.
- Local embeddings (`transformers.js` + `all-MiniLM-L6-v2`, ONNX;
  [philna.sh](https://philna.sh/blog/2024/09/25/how-to-create-vector-embeddings-in-node-js/))
  → `kg_embeddings`; optional `sqlite-vec` ([github](https://github.com/asg017/sqlite-vec))
  for KNN. Semantic retrieval + embedding-based merge suggestions. Fully guarded/lazy —
  absent model degrades to lexical.
- Bi-temporal invalidation (supersede contradictory facts).
- Community/topic summaries (GraphRAG-style Leiden clustering →
  `topic` summary nodes) for higher-level recall.
- `knowledge_search` builtin tool (§5.4).
- **Deliverable:** semantic recall, temporal correctness, thematic summaries.

---

## 10. Risks & open questions

### 10.1 Risks & mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| **Privacy leak** (owner-private fact surfaces to a contact) | High | `owner_private` enforced in SQL retrieval (§8); no auto-merge across boundaries; default-off private toggle; integration test asserting a private fact never appears in a `whatsapp#jid` `contextFor`. |
| **Context bloat / cost** | Med | Hard token budget + relevance gate + scope-first SQL + block caching (§5.3). |
| **LLM extraction cost/latency** | Med | Off by default; batched per-session; single-flight/debounced; token-capped; runs on selected (possibly local) provider (§4.5). |
| **Extraction noise / wrong facts** | Med | Confidence scoring; `SAME_AS` suggestions instead of auto-merge; provenance + owner edit/delete in UI; low starting confidence for LLM nodes. |
| **Graph render perf** (hairball) | Med | Canvas lib, capped node count, filter-first, lazy import, freeze on reduced-motion (§6.1). |
| **`better-sqlite3` unavailable** (already possible per `createBackend`) | Low | `KnowledgeService` degrades to no-op when `db` is null (like `SessionService`); UI shows an empty-state. |
| **Migration safety** | Low | Purely additive `IF NOT EXISTS`, `user_version` bump, no drops — matches the file's documented guarantee that upgrades never wipe data. |
| **Native embedding deps bloat bundle** | Low | Embeddings optional + lazy; not bundled unless enabled; ONNX model downloaded on first opt-in. |
| **FTS5 not compiled in** | Low | Guard FTS creation in try/catch; fall back to `LIKE`-based search. |

### 10.2 Open questions

1. **Extraction provider:** always use the owner's selected model, or ship a small
   dedicated local model for extraction so it's free + private even when the chat model
   is a paid API? (Leaning: reuse selected model in P3, document the cost.)
2. **Telegram scoping:** confirm the exact `conversationId` used for Telegram
   `memoryKey` so `telegram#<chatId>` scoping matches (verify in `TelegramBridge`).
3. **Cross-workspace person identity:** should a WhatsApp contact and a person named in
   a Code session ever auto-link, or always require manual merge? (Leaning: manual, for
   safety.)
4. **Retention:** cap graph size (prune low-salience, long-invalidated nodes) or keep
   forever? Add a `settings.knowledge.retentionDays`?
5. **Backfill UX:** first-run reindex over large existing history could take a while —
   show progress in the Knowledge page and run in bounded batches.
6. **Settings surface:** add a `knowledge` section to `Settings` (enable extraction,
   LLM extraction, embeddings, retention, "show private") — needs a `settings.ts` shape
   addition (out of scope here, flagged for P1/P3).
7. **Embedding storage:** raw `BLOB` in `kg_embeddings` vs `sqlite-vec` `vec0` virtual
   table — decide in P3 based on graph size + whether `sqlite-vec` loads cleanly under
   Electron's `better-sqlite3`.

---

## Appendix A — File-level change map

| Area | File(s) | Change |
|---|---|---|
| Schema | `src/main/core/DatabaseService.ts` | `SCHEMA_VERSION` 3→4; add `kg_*` tables/indexes/FTS |
| Repo | `src/main/db/repositories/KnowledgeRepository.ts` *(new)* | Prepared statements over `kg_*` |
| Service | `src/main/knowledge/KnowledgeService.ts`, `KnowledgeExtractor.ts`, `embeddings/LocalEmbedder.ts` *(new)* | Triggers, extraction, retrieval |
| Contracts | `src/main/contracts.ts` | `KEYS.knowledge`, `IKnowledgeService`, `KnowledgePersistence` |
| Agent | `src/main/agent/Orchestrator.ts` | Inject `knowledgeBlock`; new optional ctor arg |
| Tools | `src/main/agent/tools/builtin/KnowledgeTools.ts` *(new, P3)* | `knowledge_search` read-only tool |
| Wiring | `src/main/backend/createBackend.ts` | Construct/register `KnowledgeService`, `buildKnowledgeStore`, backfill lifecycle |
| IPC | `src/shared/ipc.ts`, `src/preload/index.ts`, `src/main/backend/ipc.ts` | Channels, DTOs, `CodexaApi`, handlers |
| Types | `src/shared/types.ts` | `KG_NODE_TYPES`, `KG_EDGE_TYPES` seed enums |
| Routing | `src/renderer/main/lib/routes.ts` | Add `knowledge` view |
| Shell | `src/renderer/main/App.tsx`, `components/Sidebar.tsx` | Nav + render branch + ⌘6 |
| UI | `src/renderer/main/views/KnowledgeView.tsx(.css)`, `components/GraphCanvas.tsx`, `KnowledgeTree.tsx`, `NodeInspector.tsx`, `hooks/useKnowledgeGraph.ts` *(new)* | The page |
| Deps | `package.json` | `react-force-graph-2d`; *(P3)* `@xenova/transformers`, optional `sqlite-vec` |
| Settings | `src/shared/settings.ts` | `knowledge` section *(P1/P3)* |

## Appendix B — Why not just a bigger MemoryService digest?

The digest (`MemoryService`) is a *linear, per-conversation* text rolling summary — it
loses structure and cross-session/cross-workspace links, and grows unbounded per scope.
The graph adds what the digest can't: **typed entities with relationships**, **shared
identity across sessions/workspaces**, **provenance**, **temporal supersession**, and
**relevance-ranked, multi-hop retrieval**. The two are complementary: digest = "what
just happened here", graph = "what I durably know, everywhere". This mirrors the
episodic-vs-semantic-memory split in Zep/Graphiti
([arxiv 2501.13956](https://arxiv.org/abs/2501.13956)).

---

## Appendix A — As-built wiring, IPC & build (source of truth)

### A.1 Construction & DI (`src/main/backend/createBackend.ts`)
- `buildKnowledgeStore(db)` builds the `KnowledgePersistence` adapter over
  `KnowledgeRepository` (returns `null` when `db === null` → graph disabled, safe no-op).
- `KnowledgeService` is registered under `KEYS.knowledge`, constructed with
  `(store, bus, identity, () => projectRoot.path, sessionLookup)` where `sessionLookup`
  lazily resolves `SessionService.latestForWorkspace(w)` (avoids a construction cycle).
- The same service is injected into `SubAgentService` (lazy getter) so subagents get
  the same `contextFor` block in their system prompt.
- Disposer registered as `'knowledge'` → `KnowledgeService.dispose()` (clears timers,
  unsubscribes from the bus).

### A.2 Triggers (all off the ReAct critical path)
- `bus.on('agent:event')`:
  - `tool_call` → `extractor.captureToolCall(...)` (immediate, synchronous, structured:
    File / URL / Tool nodes + `TOUCHED` / `VISITED` / `PART_OF` edges).
  - `done` → `scheduleExtraction()` — debounced `IDLE_DEBOUNCE_MS = 5000` ms, single-flight
    (`running`/`rerun` coalescing).
- `bus.on('episode:recorded')` → `extractor.recordEpisode(ep)` deferred via `setTimeout(…,0)`.
- Boot: `lifecycle.on('post-init', 'kg.backfill', …)` → `reindexIfBehind()` ~1.5s after boot
  (bounded catch-up; high-water marks in `kg_extract_state`).
- `knowledge:changed` is emitted debounced (1s) so a burst of writes notifies the UI once.

### A.3 Retrieval into the agent (`KnowledgeService.contextFor`)
- Called by `Orchestrator` and pinned into the system prompt right after the identity block.
- `retrieve(scopes, allowPrivate, 48)` where `scopes = uniq(['global', workspace, scope])`.
- `allowPrivate` is **true only for `assistant` / `code`** — WhatsApp/Telegram threads
  never see owner-private nodes (privacy enforced in SQL).
- Ranking = lexical query match (+6/token) + `mentionCount` + `confidence*2` + recency
  (~2-week decay) + a userPattern/interest boost (+5). Top 14 seeds + a 1-hop expansion
  to ≤ 24 nodes, filtered to `CONTEXT_TYPES` (`person, project, decision, fact, topic,
  organization, event`).
- Rendered as budget-capped markdown, hard cap `CONTEXT_CHAR_BUDGET = 3200` chars
  (~800 tokens), grouped — including a dedicated **"How you like to work (preferences)"**
  and **"Your interests"** group derived from `UserSignals`.

### A.4 IPC surface (renderer ↔ main)
Channels in `shared/ipc.ts`, exposed in `preload/index.ts`, handled in `backend/ipc.ts`,
push events fanned out by `RendererFanout`:
- `knowledge:graph` → `getKnowledgeGraph(filter)`
- `knowledge:node` → `getKnowledgeNode(id)`
- `knowledge:search` → `searchKnowledge(query, filter)` (rate-limited 60/10s)
- `knowledge:reindex` → `reindexKnowledge()` (rate-limited 4/60s)
- `knowledge:changed` (push) → `onKnowledgeChanged(cb)`
UI: `renderer/main/views/KnowledgeView.tsx`, route `#/knowledge` (`renderer/main/lib/routes.ts`).

### A.5 Build / migration notes
- No build step is specific to the KG — it ships inside the main-process bundle
  (`electron-vite build`). The only "build" concern is the native `better-sqlite3`
  binding: run `npm run rebuild` (electron-rebuild) if the DB fails to open. When the
  binding is missing, `createBackend` logs and sets `db = null`, and the KG degrades to
  an empty, disabled graph (no crash).
- FTS5: usually compiled into `better-sqlite3`. If not, `kg_nodes_fts` creation is caught
  and search silently falls back to `LIKE`.
- Schema is additive at `user_version = 8`; upgrading never drops KG or chat data.

### A.6 Known gaps (from the audit — not yet fixed)
- FTS rows are kept in sync best-effort inside `reinforceNode` (errors swallowed) → the
  FTS index can drift from `kg_nodes` over time.
- Batch backfill writes are **not** wrapped in a single `db.transaction()` → a mid-pass
  crash leaves the extract cursor unadvanced with partial nodes written (idempotent
  resolve mitigates duplication; reinforcement counts can double-count).
- Person-mention linking uses naive `content.includes(name)` → false positives on short
  or common names.
- Retrieval is lexical only (no semantic/vector recall).

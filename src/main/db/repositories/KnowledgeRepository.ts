import { randomUUID } from 'node:crypto'
import type { Statement } from 'better-sqlite3'
import type { KgNode, KgEdge, KgSource, KgGraph, KgFilter, KgStats } from '@shared/ipc'
import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type {
  KgNodeDraft,
  KgEdgeDraft,
  KgSourceDraft,
  KgExtractState,
  KgSourceSession,
  KgSourceMessage,
  KgSourceContact
} from '../../contracts'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'
import { createLogger } from '@shared/logger'

const log = createLogger('kg:repo')

/** Row shape as stored in `kg_nodes`. */
interface NodeRow {
  id: string
  type: string
  name: string
  norm_name: string
  summary: string | null
  scope: string
  owner_private: number
  confidence: number
  props: string | null
  mention_count: number
  valid_from: number | null
  valid_to: number | null
  created_at: number
  updated_at: number
  invalidated_at: number | null
}

/** Row shape as stored in `kg_edges`. */
interface EdgeRow {
  id: string
  source_id: string
  target_id: string
  rel: string
  scope: string
  owner_private: number
  confidence: number
  weight: number
  props: string | null
  created_at: number
  updated_at: number
  invalidated_at: number | null
}

interface SourceRow {
  source_kind: string
  source_ref: string
  session_id: string | null
  workspace: string | null
  quote: string | null
  created_at: number
}

/** Normalize a display name to a dedup key. */
export function normName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ')
}

/**
 * Prepared-statement wrapper over the `kg_*` tables (mirrors the db/repositories
 * pattern). Owns entity-resolution lookups, graph/neighborhood queries, FTS
 * search (with a LIKE fallback when fts5 is absent), and the incremental
 * extraction cursors. All statements are prepared once against the shared
 * connection from {@link DatabaseService}. Never blocks the agent loop — reads
 * and writes are synchronous better-sqlite3 calls invoked off the ReAct path.
 */
export class KnowledgeRepository {
  private readonly db: DatabaseService['raw']
  private readonly ftsAvailable: boolean

  private readonly insertNodeStmt: Statement
  private readonly reinforceNodeStmt: Statement
  private readonly getNodeStmt: Statement
  private readonly findNormStmt: Statement
  private readonly findNormScopeStmt: Statement
  private readonly insertEdgeStmt: Statement
  private readonly reinforceEdgeStmt: Statement
  private readonly findEdgeStmt: Statement
  private readonly insertSourceStmt: Statement
  private readonly sourcesStmt: Statement
  private readonly edgesForNodeStmt: Statement
  private readonly statsStmt: Statement
  private readonly countEdgesStmt: Statement
  private readonly personNodesStmt: Statement
  private readonly getExtractStmt: Statement
  private readonly setExtractStmt: Statement
  private readonly insertFtsStmt: Statement | null
  private readonly deleteFtsStmt: Statement | null
  private readonly findByPropStmt: Statement
  private readonly invalidateNodeStmt: Statement
  // Node + FTS insert wrapped as one transaction (see insertNode). The FTS write
  // stays best-effort INSIDE the transaction, so a missing/failed index row
  // never discards the authoritative node row.
  private readonly insertNodeTx: (p: {
    node: Record<string, unknown>
    name: string
    summary: string
    id: string
  }) => void

  constructor(dbService: DatabaseService) {
    this.db = dbService.raw
    this.ftsAvailable = this.detectFts()

    this.insertNodeStmt = this.db.prepare(
      `INSERT INTO kg_nodes
         (id, type, name, norm_name, summary, scope, owner_private, confidence, props,
          mention_count, valid_from, valid_to, created_at, updated_at, invalidated_at)
       VALUES
         (@id, @type, @name, @normName, @summary, @scope, @ownerPrivate, @confidence, @props,
          1, @validFrom, NULL, @createdAt, @updatedAt, NULL)`
    )
    this.reinforceNodeStmt = this.db.prepare(
      `UPDATE kg_nodes SET
         mention_count = mention_count + 1,
         updated_at = @updatedAt,
         confidence = MAX(confidence, @confidence),
         summary = COALESCE(@summary, summary),
         props = COALESCE(@props, props)
       WHERE id = @id`
    )
    this.getNodeStmt = this.db.prepare(`SELECT * FROM kg_nodes WHERE id = ?`)
    // `field` is bound as a parameter to `'$.' || ?`, never concatenated into
    // the SQL text — fully parameterized json path lookup.
    this.findByPropStmt = this.db.prepare(
      `SELECT * FROM kg_nodes
       WHERE type = ? AND invalidated_at IS NULL AND json_extract(props, '$.' || ?) = ?
       LIMIT 1`
    )
    this.findNormStmt = this.db.prepare(
      `SELECT * FROM kg_nodes WHERE type = ? AND norm_name = ? AND invalidated_at IS NULL LIMIT 1`
    )
    this.findNormScopeStmt = this.db.prepare(
      `SELECT * FROM kg_nodes
       WHERE type = ? AND norm_name = ? AND invalidated_at IS NULL
         AND scope IN ('global', ?)
       ORDER BY (scope = 'global') DESC LIMIT 1`
    )
    this.insertEdgeStmt = this.db.prepare(
      `INSERT INTO kg_edges
         (id, source_id, target_id, rel, scope, owner_private, confidence, weight, props,
          valid_from, valid_to, created_at, updated_at, invalidated_at)
       VALUES
         (@id, @sourceId, @targetId, @rel, @scope, @ownerPrivate, @confidence, 1.0, @props,
          NULL, NULL, @createdAt, @updatedAt, NULL)`
    )
    this.reinforceEdgeStmt = this.db.prepare(
      `UPDATE kg_edges SET weight = weight + 1.0, updated_at = @updatedAt WHERE id = @id`
    )
    this.findEdgeStmt = this.db.prepare(
      `SELECT * FROM kg_edges
       WHERE source_id = ? AND target_id = ? AND rel = ? AND invalidated_at IS NULL LIMIT 1`
    )
    this.insertSourceStmt = this.db.prepare(
      // OR IGNORE: a repeated idle extraction pass re-mirrors unchanged entities,
      // so without this every pass appended an IDENTICAL provenance row (the
      // table had grown ~400×, one dup per pass per contact/memory). The v17
      // UNIQUE index on (COALESCE(node_id,''), COALESCE(edge_id,''), source_kind,
      // source_ref) turns a duplicate into a no-op — exactly one row per distinct
      // source, so provenance stays unique and the DB stops bloating.
      `INSERT OR IGNORE INTO kg_node_sources
         (node_id, edge_id, source_kind, source_ref, session_id, workspace, quote, created_at)
       VALUES (@nodeId, @edgeId, @sourceKind, @sourceRef, @sessionId, @workspace, @quote, @createdAt)`
    )
    this.sourcesStmt = this.db.prepare(
      `SELECT source_kind, source_ref, session_id, workspace, quote, created_at
       FROM kg_node_sources WHERE node_id = ? ORDER BY created_at DESC LIMIT 50`
    )
    this.edgesForNodeStmt = this.db.prepare(
      `SELECT * FROM kg_edges
       WHERE (source_id = ? OR target_id = ?) AND invalidated_at IS NULL`
    )
    this.statsStmt = this.db.prepare(
      `SELECT type, COUNT(*) AS n FROM kg_nodes WHERE invalidated_at IS NULL GROUP BY type`
    )
    this.countEdgesStmt = this.db.prepare(
      `SELECT COUNT(*) AS n FROM kg_edges WHERE invalidated_at IS NULL`
    )
    this.personNodesStmt = this.db.prepare(
      `SELECT * FROM kg_nodes WHERE type = 'person' AND invalidated_at IS NULL`
    )
    this.getExtractStmt = this.db.prepare(`SELECT * FROM kg_extract_state WHERE scope = ?`)
    this.setExtractStmt = this.db.prepare(
      `INSERT INTO kg_extract_state (scope, last_message_id, last_wa_message_id, updated_at)
       VALUES (@scope, @lastMessageId, @lastWaMessageId, @updatedAt)
       ON CONFLICT(scope) DO UPDATE SET
         last_message_id = excluded.last_message_id,
         last_wa_message_id = excluded.last_wa_message_id,
         updated_at = excluded.updated_at`
    )

    if (this.ftsAvailable) {
      this.insertFtsStmt = this.db.prepare(
        `INSERT INTO kg_nodes_fts (name, summary, node_id) VALUES (?, ?, ?)`
      )
      this.deleteFtsStmt = this.db.prepare(`DELETE FROM kg_nodes_fts WHERE node_id = ?`)
    } else {
      this.insertFtsStmt = null
      this.deleteFtsStmt = null
    }

    // Prepared once (was re-prepared on every call). Named params so the two
    // timestamps bind explicitly.
    this.invalidateNodeStmt = this.db.prepare(
      `UPDATE kg_nodes SET invalidated_at = @now, updated_at = @now WHERE id = @id AND invalidated_at IS NULL`
    )
    // Node row + FTS index row committed together. The FTS insert is caught
    // inside the transaction so an index failure logs but never rolls back (or
    // discards) the authoritative node row.
    this.insertNodeTx = this.db.transaction(
      (p: { node: Record<string, unknown>; name: string; summary: string; id: string }) => {
        this.insertNodeStmt.run(p.node)
        try {
          this.insertFtsStmt?.run(p.name, p.summary, p.id)
        } catch (err) {
          log.warn('fts insert failed', err)
        }
      }
    )
  }

  private detectFts(): boolean {
    try {
      this.db.prepare(`SELECT count(*) FROM kg_nodes_fts`).get()
      return true
    } catch (err) {
      // No fts5 → every knowledge search silently degrades to a LIKE scan for
      // the whole process lifetime. That is a real capability loss and used to
      // be completely invisible, so it is announced once here at startup.
      log.warn('kg_nodes_fts unavailable — knowledge search will use the slower LIKE fallback:', err)
      return false
    }
  }

  // ── writes + entity resolution ─────────────────────────────────────────────
  insertNode(draft: KgNodeDraft): string {
    const id = randomUUID()
    const now = Date.now()
    // Node + FTS written in ONE transaction (FTS best-effort inside it).
    this.insertNodeTx({
      node: {
        id,
        type: draft.type,
        name: draft.name,
        normName: normName(draft.name),
        summary: draft.summary ?? null,
        scope: draft.scope,
        ownerPrivate: draft.ownerPrivate ? 1 : 0,
        confidence: draft.confidence,
        props: draft.props ? JSON.stringify(draft.props) : null,
        validFrom: draft.validFrom ?? now,
        createdAt: now,
        updatedAt: now
      },
      name: draft.name,
      summary: draft.summary ?? '',
      id
    })
    return id
  }

  reinforceNode(id: string, opts?: { confidence?: number; summary?: string; props?: Record<string, unknown> }): void {
    // MERGE new props into the existing blob rather than REPLACING it — the old
    // `props = COALESCE(@props, props)` overwrote the whole object on every
    // reinforce, dropping fields set at other call sites (e.g. an interest's
    // accumulated mentions). Read-merge-write in JS avoids depending on the
    // SQLite json_patch extension.
    let mergedProps: string | null = null
    if (opts?.props) {
      const existing = this.getNodeStmt.get(id) as NodeRow | undefined
      const prev = parseProps(existing?.props ?? null) ?? {}
      mergedProps = JSON.stringify({ ...prev, ...opts.props })
    }
    this.reinforceNodeStmt.run({
      id,
      updatedAt: Date.now(),
      confidence: opts?.confidence ?? 0,
      summary: opts?.summary ?? null,
      props: mergedProps
    })
    if (opts?.summary && this.ftsAvailable) {
      // Keep the FTS row roughly in sync (best-effort; skip on missing name).
      const row = this.getNodeStmt.get(id) as NodeRow | undefined
      if (row) {
        try {
          this.deleteFtsStmt?.run(id)
          this.insertFtsStmt?.run(row.name, row.summary ?? '', id)
        } catch (err) {
          // The node row is authoritative; a stale index entry only degrades
          // search. Traceable now instead of a search that quietly goes stale.
          corruptRow('kg_nodes_fts refresh', err, undefined)
        }
      }
    }
  }

  /**
   * Temporal supersession: mark a live node invalidated (don't delete — keep
   * history + provenance, Graphiti-style). Retrieval/graph queries already
   * filter `invalidated_at IS NULL`, so a superseded fact stops surfacing while
   * its sources remain auditable. No-op if already invalidated. Also drops its
   * FTS row so search doesn't return stale facts.
   */
  invalidateNode(id: string): void {
    const now = Date.now()
    this.invalidateNodeStmt.run({ now, id })
    if (this.ftsAvailable) {
      // A failed delete leaves a SUPERSEDED fact searchable — the one case where
      // a stale index row is a correctness problem, not just a performance one.
      try { this.deleteFtsStmt?.run(id) } catch (err) { corruptRow('kg_nodes_fts delete (invalidate)', err, undefined) }
    }
  }

  getNode(id: string): KgNode | undefined {
    const row = this.getNodeStmt.get(id) as NodeRow | undefined
    return row ? toNode(row) : undefined
  }

  findByProp(type: string, field: string, value: string): KgNode | undefined {
    // `field` is supplied by our own extractors (jid/path/url), never the model.
    // The json path is built with `||` concatenation and `field` is bound as a
    // normal parameter — no string interpolation into the SQL text at all — so
    // this is fully parameterized rather than relying on the regex sanitize as
    // the only defense (kept below as a cheap extra belt-and-braces check).
    const safe = field.replace(/[^a-zA-Z0-9_]/g, '')
    if (!safe) return undefined
    const row = this.findByPropStmt.get(type, safe, value) as NodeRow | undefined
    return row ? toNode(row) : undefined
  }

  findByNormName(type: string, norm: string, scope?: string): KgNode | undefined {
    const row = (
      scope ? this.findNormScopeStmt.get(type, norm, scope) : this.findNormStmt.get(type, norm)
    ) as NodeRow | undefined
    return row ? toNode(row) : undefined
  }

  insertEdge(draft: KgEdgeDraft): string {
    const id = randomUUID()
    const now = Date.now()
    this.insertEdgeStmt.run({
      id,
      sourceId: draft.sourceId,
      targetId: draft.targetId,
      rel: draft.rel,
      scope: draft.scope,
      ownerPrivate: draft.ownerPrivate ? 1 : 0,
      confidence: draft.confidence ?? 1.0,
      props: draft.props ? JSON.stringify(draft.props) : null,
      createdAt: now,
      updatedAt: now
    })
    return id
  }

  reinforceEdge(id: string): void {
    this.reinforceEdgeStmt.run({ id, updatedAt: Date.now() })
  }

  findEdge(sourceId: string, targetId: string, rel: string): KgEdge | undefined {
    const row = this.findEdgeStmt.get(sourceId, targetId, rel) as EdgeRow | undefined
    return row ? toEdge(row) : undefined
  }

  addSource(draft: KgSourceDraft): void {
    this.insertSourceStmt.run({
      nodeId: draft.nodeId ?? null,
      edgeId: draft.edgeId ?? null,
      sourceKind: draft.sourceKind,
      sourceRef: draft.sourceRef,
      sessionId: draft.sessionId ?? null,
      workspace: draft.workspace ?? null,
      quote: draft.quote ?? null,
      createdAt: Date.now()
    })
  }

  // ── reads for the UI ────────────────────────────────────────────────────────
  sources(nodeId: string): KgSource[] {
    const rows = this.sourcesStmt.all(nodeId) as SourceRow[]
    return rows.map(toSource)
  }

  edgesForNode(nodeId: string): KgEdge[] {
    const rows = this.edgesForNodeStmt.all(nodeId, nodeId) as EdgeRow[]
    return rows.map(toEdge)
  }

  neighborNodes(nodeId: string): KgNode[] {
    const edges = this.edgesForNodeStmt.all(nodeId, nodeId) as EdgeRow[]
    const ids = new Set<string>()
    for (const e of edges) ids.add(e.source_id === nodeId ? e.target_id : e.source_id)
    return this.nodesByIds([...ids])
  }

  /** Filtered node set + the live edges strictly between the returned nodes. */
  graph(filter: KgFilter): KgGraph {
    const clauses: string[] = ['invalidated_at IS NULL']
    const params: unknown[] = []
    if (filter.types && filter.types.length > 0) {
      clauses.push(`type IN (${filter.types.map(() => '?').join(',')})`)
      params.push(...filter.types)
    }
    if (filter.workspaces && filter.workspaces.length > 0) {
      // A node belongs to a workspace when its scope is that workspace or begins
      // `workspace#…`. `global` nodes are always included so cross-workspace
      // bridges (shared projects/people) still render.
      const ors: string[] = [`scope = 'global'`]
      for (const w of filter.workspaces) {
        ors.push(`scope = ?`)
        ors.push(`scope LIKE ?`)
        params.push(w, `${w}#%`)
      }
      clauses.push(`(${ors.join(' OR ')})`)
    }
    if (!filter.includePrivate) clauses.push('owner_private = 0')
    if (typeof filter.since === 'number') { clauses.push('created_at >= ?'); params.push(filter.since) }
    if (typeof filter.until === 'number') { clauses.push('created_at <= ?'); params.push(filter.until) }

    const limit = clampLimit(filter.limit, 500)
    // Select connectivity-first: rank by node DEGREE (live edge count) so the
    // connective mesh — sessions↔files↔tasks↔people — is kept and the graph
    // reads as a connected web, not isolated dots. Ties break on recency then
    // salience so brand-new active nodes (a fresh session that already touched
    // files/tools) surface immediately instead of being buried under old,
    // high-mention-but-isolated entity nodes (the reason new work "wasn't
    // mapping"). A correlated degree subquery keeps this a single query.
    const nodeRows = this.db
      .prepare(
        `SELECT * FROM kg_nodes WHERE ${clauses.join(' AND ')}
         ORDER BY (
           SELECT COUNT(*) FROM kg_edges e
           WHERE e.invalidated_at IS NULL
             AND (e.source_id = kg_nodes.id OR e.target_id = kg_nodes.id)
         ) DESC, updated_at DESC, mention_count DESC
         LIMIT ?`
      )
      .all(...params, limit) as NodeRow[]

    const nodes = nodeRows.map(toNode)
    const edges = this.edgesBetween(nodes.map((n) => n.id))
    return { nodes, edges }
  }

  neighborhood(nodeId: string, hops: number, allowPrivate: boolean): KgGraph {
    const depth = Math.max(1, Math.min(3, Math.floor(hops)))
    const rows = this.db
      .prepare(
        `WITH RECURSIVE seed(id, depth) AS (
           SELECT ?, 0
           UNION
           SELECT CASE WHEN e.source_id = s.id THEN e.target_id ELSE e.source_id END, s.depth + 1
           FROM seed s
           JOIN kg_edges e ON (e.source_id = s.id OR e.target_id = s.id) AND e.invalidated_at IS NULL
           WHERE s.depth < ?
         )
         SELECT DISTINCT n.* FROM seed
         JOIN kg_nodes n ON n.id = seed.id
         WHERE n.invalidated_at IS NULL AND (? = 1 OR n.owner_private = 0)
         LIMIT 120`
      )
      .all(nodeId, depth, allowPrivate ? 1 : 0) as NodeRow[]
    const nodes = rows.map(toNode)
    const edges = this.edgesBetween(nodes.map((n) => n.id))
    return { nodes, edges }
  }

  search(query: string, filter: KgFilter): KgNode[] {
    const limit = clampLimit(filter.limit, 50)
    const trimmed = query.trim()
    if (!trimmed) return []
    // Optional type filter (person/project/decision/fact/…) lets the caller ask
    // precisely for one kind of node. Over-fetch more candidates when it's set
    // so post-filtering still fills the requested limit.
    const typeSet = filter.types && filter.types.length > 0 ? new Set(filter.types) : null
    const fetch = typeSet ? limit * 6 : limit * 2
    const ids = this.ftsAvailable ? this.ftsMatch(trimmed, fetch) : null
    let rows: NodeRow[]
    if (ids && ids.length > 0) {
      rows = this.nodeRowsByIds(ids)
    } else if (ids && ids.length === 0 && this.ftsAvailable) {
      rows = []
    } else {
      const like = `%${trimmed.replace(/[%_]/g, (m) => `\\${m}`)}%`
      rows = this.db
        .prepare(
          `SELECT * FROM kg_nodes
           WHERE invalidated_at IS NULL AND (name LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')
           ORDER BY mention_count DESC LIMIT ?`
        )
        .all(like, like, fetch) as NodeRow[]
    }
    const filtered = rows.filter(
      (r) => (filter.includePrivate ? true : r.owner_private === 0) && (!typeSet || typeSet.has(r.type))
    )
    return filtered.slice(0, limit).map(toNode)
  }

  stats(): KgStats {
    const byTypeRows = this.statsStmt.all() as Array<{ type: string; n: number }>
    const byType: Record<string, number> = {}
    let total = 0
    for (const r of byTypeRows) {
      byType[r.type] = r.n
      total += r.n
    }
    const edgeRow = this.countEdgesStmt.get() as { n: number } | undefined
    return { nodes: total, edges: edgeRow?.n ?? 0, byType }
  }

  /** Scope- + privacy-filtered live nodes for the agent context block. When
   *  `types` is given, filter to those node types IN SQL — otherwise high-churn
   *  structural nodes (file/tool/session, reinforced on every tool call) crowd
   *  out the facts/preferences/people the context block actually wants, so the
   *  limited window returns mostly rows the caller then discards. */
  retrieve(scopes: string[], allowPrivate: boolean, limit: number, types?: string[]): KgNode[] {
    if (scopes.length === 0) return []
    const placeholders = scopes.map(() => '?').join(',')
    const priv = allowPrivate ? '' : ' AND owner_private = 0'
    const typeList = types && types.length > 0 ? types : null
    const typeClause = typeList ? ` AND type IN (${typeList.map(() => '?').join(',')})` : ''
    const rows = this.db
      .prepare(
        `SELECT * FROM kg_nodes
         WHERE invalidated_at IS NULL AND scope IN (${placeholders})${priv}${typeClause}
         ORDER BY mention_count DESC, confidence DESC, updated_at DESC
         LIMIT ?`
      )
      .all(...scopes, ...(typeList ?? []), clampLimit(limit, 60)) as NodeRow[]
    return rows.map(toNode)
  }

  personNodes(): KgNode[] {
    return (this.personNodesStmt.all() as NodeRow[]).map(toNode)
  }

  /** Recent live `task` nodes for the given scopes (episode enrichment). */
  recentTaskNodes(scopes: string[], limit: number): KgNode[] {
    if (scopes.length === 0) return []
    const placeholders = scopes.map(() => '?').join(',')
    const rows = this.db
      .prepare(
        `SELECT * FROM kg_nodes
         WHERE type = 'task' AND invalidated_at IS NULL AND scope IN (${placeholders})
         ORDER BY updated_at DESC LIMIT ?`
      )
      .all(...scopes, clampLimit(limit, 40)) as NodeRow[]
    return rows.map(toNode)
  }

  // ── extraction cursors ──────────────────────────────────────────────────────
  getExtractState(scope: string): KgExtractState {
    const row = this.getExtractStmt.get(scope) as
      | { last_message_id: number; last_wa_message_id: number }
      | undefined
    return {
      lastMessageId: row?.last_message_id ?? 0,
      lastWaMessageId: row?.last_wa_message_id ?? 0
    }
  }

  setExtractState(scope: string, state: KgExtractState): void {
    this.setExtractStmt.run({
      scope,
      lastMessageId: state.lastMessageId,
      lastWaMessageId: state.lastWaMessageId,
      updatedAt: Date.now()
    })
  }

  // ── read-only corpus projections (existing tables) ──────────────────────────
  listSessions(limit: number): KgSourceSession[] {
    const rows = this.db
      .prepare(`SELECT id, title, workspace, created_at FROM sessions ORDER BY created_at DESC LIMIT ?`)
      .all(clampLimit(limit, 200)) as Array<{ id: string; title: string | null; workspace: string | null; created_at: number | null }>
    return rows.map((r) => ({
      id: r.id,
      title: r.title ?? '',
      workspace: isWorkspaceId(r.workspace) ? r.workspace : 'assistant',
      createdAt: r.created_at ?? 0
    }))
  }

  messagesForSessionAfter(sessionId: string, afterId: number, limit: number): KgSourceMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, role, content, created_at FROM messages
         WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?`
      )
      .all(sessionId, afterId, clampLimit(limit, 400)) as Array<{
      id: number
      session_id: string | null
      role: string | null
      content: string | null
      created_at: number | null
    }>
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id ?? sessionId,
      role: r.role ?? 'assistant',
      content: r.content ?? '',
      createdAt: r.created_at ?? 0
    }))
  }

  listSourceContacts(): KgSourceContact[] {
    try {
      const rows = this.db
        .prepare(`SELECT jid, name, phone, country, last_active_at FROM whatsapp_contacts`)
        .all() as Array<{ jid: string; name: string | null; phone: string | null; country: string | null; last_active_at: number | null }>
      return rows.map((r) => ({
        jid: r.jid,
        name: r.name ?? r.jid,
        phone: r.phone ?? undefined,
        country: r.country ?? undefined,
        lastActiveAt: r.last_active_at ?? undefined
      }))
    } catch (err) {
      // The whatsapp_contacts table may legitimately not exist yet (the bridge
      // has never run). Recorded so a genuine query fault isn't mistaken for
      // "the user has no contacts", which silently empties the person graph.
      return corruptRow('whatsapp_contacts projection', err, [])
    }
  }

  // ── internal helpers ────────────────────────────────────────────────────────
  private ftsMatch(query: string, limit: number): string[] | null {
    const tokens = query
      .toLowerCase()
      .split(/[^a-z0-9]+/i)
      .filter((t) => t.length >= 2)
      .slice(0, 8)
    if (tokens.length === 0) return []
    const match = tokens.map((t) => `${t}*`).join(' OR ')
    try {
      const rows = this.db
        .prepare(`SELECT node_id FROM kg_nodes_fts WHERE kg_nodes_fts MATCH ? LIMIT ?`)
        .all(match, limit) as Array<{ node_id: string }>
      return rows.map((r) => r.node_id)
    } catch (err) {
      // Return null (NOT []) so a transient FTS fault is distinguishable from a
      // genuine "no matches": the caller then falls back to the LIKE search
      // instead of silently reporting zero results.
      log.warn('fts match failed; falling back to LIKE', err)
      return null
    }
  }

  private nodeRowsByIds(ids: string[]): NodeRow[] {
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(',')
    return this.db
      .prepare(`SELECT * FROM kg_nodes WHERE id IN (${placeholders}) AND invalidated_at IS NULL`)
      .all(...ids) as NodeRow[]
  }

  private nodesByIds(ids: string[]): KgNode[] {
    return this.nodeRowsByIds(ids).map(toNode)
  }

  /** Live edges whose endpoints are both within `ids`. */
  private edgesBetween(ids: string[]): KgEdge[] {
    if (ids.length === 0) return []
    const placeholders = ids.map(() => '?').join(',')
    const rows = this.db
      .prepare(
        `SELECT * FROM kg_edges
         WHERE invalidated_at IS NULL
           AND source_id IN (${placeholders}) AND target_id IN (${placeholders})`
      )
      .all(...ids, ...ids) as EdgeRow[]
    return rows.map(toEdge)
  }
}

function clampLimit(v: number | undefined, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return fallback
  return Math.min(Math.floor(v), 2000)
}

function parseProps(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  } catch (err) {
    // `props` carries the natural key, privacy markers and userPattern flags —
    // losing it silently makes a node un-dedupable and un-classifiable.
    return corruptRow('kg_nodes.props', err, undefined)
  }
}

function toNode(row: NodeRow): KgNode {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    summary: row.summary ?? undefined,
    scope: row.scope,
    ownerPrivate: row.owner_private === 1,
    confidence: row.confidence,
    props: parseProps(row.props),
    mentionCount: row.mention_count,
    validFrom: row.valid_from ?? undefined,
    validTo: row.valid_to ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function toEdge(row: EdgeRow): KgEdge {
  return {
    id: row.id,
    sourceId: row.source_id,
    targetId: row.target_id,
    rel: row.rel,
    scope: row.scope,
    ownerPrivate: row.owner_private === 1,
    confidence: row.confidence,
    weight: row.weight
  }
}

function toSource(row: SourceRow): KgSource {
  return {
    sourceKind: row.source_kind as KgSource['sourceKind'],
    sourceRef: row.source_ref,
    sessionId: row.session_id ?? undefined,
    workspace: (isWorkspaceId(row.workspace) ? row.workspace : undefined) as WorkspaceId | undefined,
    quote: row.quote ?? undefined,
    createdAt: row.created_at
  }
}

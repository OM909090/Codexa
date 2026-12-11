import { randomUUID } from 'node:crypto'
import type { Statement } from 'better-sqlite3'
import type { KgNode, KgEdge, KgSource, KgGraph, KgFilter, KgStats } from '@shared/ipc'
import { isWorkspaceId } from '@shared/types'
import { SQLITE_MAX_VARIABLES, chunkForSqlite, placeholders } from '../sqlChunk'
import type {
  KgNodeDraft,
  KgEdgeDraft,
  KgSourceDraft,
  KgExtractState,
  KgSourceSession,
  KgSourceMessage,
  KgSourceContact,
  KgSourceWhatsAppMessage
} from '../../contracts'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'
import { kgQueryTokens, rankKgNodes } from '../../knowledge/rank'
import { mergeProps } from '../../knowledge/slots'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'

const log = createLogger('kg:repo')

/**
 * Candidate pool the degree ranking in {@link KnowledgeRepository.graph} sorts.
 *
 * The degree sort is a correlated subquery, so it costs two edge-table scans per
 * row it examines. Applied to the whole node table it made the Knowledge view
 * block the main process for seconds on a mature graph. Ranking a bounded, recent
 * pool gives the same visible ordering for a view that can only render `limit`
 * nodes anyway.
 */
const CANDIDATE_POOL = 4_000

/**
 * Ceiling on person nodes loaded for contact resolution.
 *
 * The query behind it runs per inbound message; unbounded, it read every person
 * ever extracted (with full summaries) each time.
 */
const MAX_PERSON_NODES = 2_000

/**
 * Rows {@link KnowledgeRepository.retrieve} must never spend its window on.
 *
 * `retrieve` exists for ONE consumer — the agent context block — and that
 * consumer unconditionally discards three kinds of node after the fact:
 * secret-flagged ones, the owner ego node (`props.owner`), and the durable-memory
 * mirrors (`props.memoryId`, already injected by the identity block). Those were
 * filtered in JS AFTER the SQL LIMIT, and they sort to the front (confidence 1.0,
 * re-mirrored every pass): past ~48 memories the window filled entirely with rows
 * the caller then dropped, so the whole knowledge block came back EMPTY. Excluding
 * them here — the same "push the filter into SQL" fix as the `types` clause —
 * leaves the visible output identical while keeping the window usable.
 *
 * `json_extract` throws on malformed JSON, and `props` is free-form text that
 * `parseProps` already treats as possibly-corrupt, so the CASE guarantees the
 * validity check is evaluated first and a bad blob is simply kept.
 */
const NEVER_IN_CONTEXT_SQL = `CASE WHEN props IS NOT NULL AND json_valid(props) THEN
             COALESCE(json_extract(props, '$.sensitive'), 0) <> 1
         AND COALESCE(json_extract(props, '$.owner'), 0) <> 1
         AND json_extract(props, '$.memoryId') IS NULL
       ELSE 1 END`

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
  // ── evidence columns (additive migration; NULL/0 on pre-migration rows) ──
  verified_at: number | null
  evidence_count: number
  superseded_by: string | null
  conflict_count: number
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
  verified_at: number | null
  evidence_count: number
  superseded_by: string | null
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

  /** Guards {@link ensureFtsPopulated} so the probe+backfill runs at most once. */
  private ftsBackfillChecked = false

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
  private readonly bumpConflictStmt: Statement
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
      // A brand-new node was just observed, so it starts VERIFIED as of now with
      // one unit of evidence. Seeding `verified_at` here (rather than leaving it
      // NULL) is what keeps a fresh fact from reading as never-confirmed.
      `INSERT INTO kg_nodes
         (id, type, name, norm_name, summary, scope, owner_private, confidence, props,
          mention_count, valid_from, valid_to, created_at, updated_at, invalidated_at,
          verified_at, evidence_count, superseded_by, conflict_count)
       VALUES
         (@id, @type, @name, @normName, @summary, @scope, @ownerPrivate, @confidence, @props,
          1, @validFrom, NULL, @createdAt, @updatedAt, NULL,
          @updatedAt, 1, NULL, 0)`
    )
    // `@mention` is 1 or 0 — see reinforceNode. It was a hardcoded `+ 1`, but
    // the idle extractor re-mirrors every unchanged entity (owner, each durable
    // memory, each WhatsApp contact, the project, every recent session) on EVERY
    // pass, so salience grew purely with uptime instead of with mentions: after
    // enough passes everything ranked equally "important" and mention_count —
    // which orders retrieve() and feeds the contextFor score — stopped carrying
    // signal. Same problem the INSERT OR IGNORE on kg_node_sources below fixed
    // for provenance rows. `updated_at` still refreshes unconditionally, so
    // recency ordering is unaffected.
    // `owner_private` is RATCHETED with MAX, never assigned. Privacy is
    // monotonic: a node that has ever been marked owner-private must stay
    // private for the rest of its life. Previously this UPDATE did not touch
    // the column at all, so a node first created public (e.g. a WhatsApp
    // contact mirrored with no profile detail => ownerPrivate: false) stayed
    // readable from external surfaces forever after it was LATER enriched with
    // private profile detail — resolveNode's natural-key match short-circuits
    // to reinforce, so the second, private draft never reached an INSERT.
    // MAX (not assignment) also means a later public re-mirror can never
    // DOWNGRADE a node that some other call site marked private.
    // CONFIDENCE IS ASSIGNED, NOT RATCHETED.
    //
    // This used to be `confidence = MAX(confidence, @confidence)`, which meant
    // confidence could only ever RISE: a fact learned wrongly at high confidence
    // stayed authoritative for the rest of the graph's life, and there was no way
    // to express "this looks weaker than it did" short of invalidating the node
    // outright. The caller now derives the value from EVIDENCE (source tier ×
    // log-damped corroboration × recency × conflict penalty — see
    // `knowledge/evidence.ts`), so it must be able to move DOWN as well as up.
    //
    // `COALESCE(@confidence, confidence)` keeps it optional: a caller that has no
    // opinion (a pure summary/props touch) passes NULL and leaves it alone,
    // instead of being forced to invent a number.
    //
    // `verified_at` advances ONLY on a substantive reinforcement (@verifiedAt is
    // NULL otherwise). That is the whole reason it exists: `updated_at` is bumped
    // by every idle re-mirror, so it cannot answer "when was this last actually
    // confirmed?" — and answering that wrongly is what makes an agent trust a
    // three-week-old config value as if it had just read it.
    //
    // `owner_private` stays a MAX ratchet — privacy is monotonic by design and a
    // later public re-mirror must never downgrade it.
    this.reinforceNodeStmt = this.db.prepare(
      `UPDATE kg_nodes SET
         mention_count = mention_count + @mention,
         evidence_count = evidence_count + @evidence,
         updated_at = @updatedAt,
         verified_at = COALESCE(@verifiedAt, verified_at),
         confidence = COALESCE(@confidence, confidence),
         owner_private = MAX(owner_private, @ownerPrivate),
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
          valid_from, valid_to, created_at, updated_at, invalidated_at,
          verified_at, evidence_count, superseded_by)
       VALUES
         (@id, @sourceId, @targetId, @rel, @scope, @ownerPrivate, @confidence, 1.0, @props,
          NULL, NULL, @createdAt, @updatedAt, NULL,
          @updatedAt, 1, NULL)`
    )
    // Edge confidence was NEVER updated after insert — only `weight` grew — so
    // relationship trust was unmeasurable: a relation asserted once in passing and
    // one observed fifty times were indistinguishable on confidence. Now an edge
    // accrues evidence and re-verification exactly like a node, with the same
    // optional-assignment semantics (NULL ⇒ leave alone).
    this.reinforceEdgeStmt = this.db.prepare(
      `UPDATE kg_edges SET
         weight = weight + 1.0,
         evidence_count = evidence_count + @evidence,
         updated_at = @updatedAt,
         verified_at = COALESCE(@verifiedAt, verified_at),
         confidence = COALESCE(@confidence, confidence)
       WHERE id = @id`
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
    // BOUNDED. This was an unbounded `SELECT *` over every person node, and it
    // feeds contact resolution on a per-message path — so a graph that had
    // accumulated thousands of people loaded all of them, with full summaries, on
    // every lookup. Ordered by mention count so the cap keeps the people actually
    // worth resolving against.
    this.personNodesStmt = this.db.prepare(
      `SELECT * FROM kg_nodes
        WHERE type = 'person' AND invalidated_at IS NULL
        ORDER BY mention_count DESC, updated_at DESC
        LIMIT ${MAX_PERSON_NODES}`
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
    // Supersession now records the FULL story, not just "gone":
    //   • `valid_to`      — when the fact stopped being true. The column existed
    //                       from the start but was never written by any code path,
    //                       so bitemporal validity was pure scaffolding.
    //   • `superseded_by` — WHICH node replaced it, so the successor is
    //                       discoverable from the corpse instead of the old fact
    //                       simply vanishing from every query.
    // Both are optional (`COALESCE`), because a plain invalidation with no known
    // successor is still legitimate.
    this.invalidateNodeStmt = this.db.prepare(
      `UPDATE kg_nodes SET
         invalidated_at = @now,
         updated_at = @now,
         valid_to = COALESCE(valid_to, @now),
         superseded_by = COALESCE(@supersededBy, superseded_by)
       WHERE id = @id AND invalidated_at IS NULL`
    )
    // Carry the superseded node's instability forward onto its replacement and add
    // this swap. `MAX(...)` keeps the higher of the two histories so an A→B→A→B
    // flip-flop keeps climbing instead of resetting each time the value returns.
    this.bumpConflictStmt = this.db.prepare(
      `UPDATE kg_nodes SET
         conflict_count = MAX(COALESCE(conflict_count, 0), @priorCount) + 1,
         updated_at = @now
       WHERE id = @id`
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
      // `LIMIT 0` — this only needs to know whether the virtual table can be
      // queried at all. `count(*)` on an FTS5 table is a FULL SCAN of the index,
      // and this runs in the constructor during BOOT, so on a large graph the app
      // paid a complete FTS traversal before the first window appeared.
      this.db.prepare(`SELECT node_id FROM kg_nodes_fts LIMIT 0`).all()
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

  reinforceNode(
    id: string,
    opts?: {
      confidence?: number
      summary?: string
      props?: Record<string, unknown>
      ownerPrivate?: boolean
      /** New distinct sources this reinforcement adds (drives corroboration). */
      evidence?: number
      /** True when this reinforcement CONFIRMED the fact against a source, which
       *  is what advances `verified_at`. A no-op re-mirror must pass false. */
      verified?: boolean
    }
  ): void {
    // Read the row ONCE: it feeds both the props merge and the mention decision.
    const existing = this.getNodeStmt.get(id) as NodeRow | undefined
    // MERGE new props into the existing blob rather than REPLACING it — the old
    // `props = COALESCE(@props, props)` overwrote the whole object on every
    // reinforce, dropping fields set at other call sites (e.g. an interest's
    // accumulated mentions). Read-merge-write in JS avoids depending on the
    // SQLite json_patch extension.
    let mergedProps: string | null = null
    if (opts?.props) {
      const prev = parseProps(existing?.props ?? null) ?? {}
      // `{ ...prev, ...next }` was last-writer-wins: a new value for a key the
      // node already had silently ERASED the old one, so the graph could not say
      // what a fact used to claim and the agent could not answer "what
      // contradicts this?". `mergeProps` keeps a bounded per-key trail instead.
      mergedProps = JSON.stringify(mergeProps(prev, opts.props))
    }
    // Count a MENTION only when this reinforcement actually carries something
    // new (higher confidence, a different summary, or changed props). A repeated
    // background pass re-asserting byte-identical data is a no-op re-mirror, not
    // a mention — counting it inflated every long-lived node's salience in
    // lockstep and flattened the ranking (see reinforceNodeStmt).
    const substantive = Boolean(existing && isSubstantiveReinforce(existing, opts, mergedProps))
    const mention = substantive ? 1 : 0
    const now = Date.now()
    // `verified_at` moves ONLY when the caller says this reinforcement actually
    // confirmed the fact AND it carried something new. A background pass
    // re-asserting byte-identical data is not a verification — treating it as one
    // would make every fact look permanently fresh and defeat staleness entirely.
    const verifiedAt = substantive && opts?.verified ? now : null
    this.reinforceNodeStmt.run({
      id,
      mention,
      evidence: Math.max(0, Math.floor(opts?.evidence ?? 0)),
      verifiedAt,
      updatedAt: now,
      // NULL (not 0) means "no opinion — leave the stored value alone". Passing 0
      // here would erase the existing confidence on every summary-only touch.
      confidence: typeof opts?.confidence === 'number' ? opts.confidence : null,
      // 0 is the identity value for the MAX ratchet: omitting ownerPrivate (or
      // passing false) leaves whatever privacy the row already had untouched.
      ownerPrivate: opts?.ownerPrivate ? 1 : 0,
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
  invalidateNode(id: string, supersededBy?: string): void {
    const now = Date.now()
    // Read the outgoing row BEFORE invalidating, so its accumulated instability
    // can be carried forward to whatever replaced it.
    const prior = supersededBy ? (this.getNodeStmt.get(id) as NodeRow | undefined) : undefined
    this.invalidateNodeStmt.run({ now, id, supersededBy: supersededBy ?? null })
    // `conflict_count` existed in the schema and was read by `confidenceFor`, but
    // NOTHING incremented it — so a slot that flip-flopped weekly scored exactly
    // as confidently as one asserted once. Instability belongs on the LIVE value
    // (that is the value whose trustworthiness is in question), so the count
    // travels forward to the successor and grows with each swap.
    if (supersededBy && supersededBy !== id) {
      this.bumpConflictStmt.run({ id: supersededBy, priorCount: prior?.conflict_count ?? 0, now })
    }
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

  reinforceEdge(id: string, opts?: { confidence?: number; evidence?: number; verified?: boolean }): void {
    const now = Date.now()
    this.reinforceEdgeStmt.run({
      id,
      updatedAt: now,
      evidence: Math.max(0, Math.floor(opts?.evidence ?? 0)),
      verifiedAt: opts?.verified ? now : null,
      confidence: typeof opts?.confidence === 'number' ? opts.confidence : null
    })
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
        ors.push(`scope LIKE ? ESCAPE '\\'`)
        params.push(w, `${w.replace(/[\\%_]/g, (m) => `\\${m}`)}#%`)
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
    // mapping").
    //
    // PRE-FILTERED by recency first. The degree ranking is a CORRELATED subquery,
    // so SQLite evaluated it once per matching row BEFORE applying the LIMIT —
    // two full edge-table scans per candidate node. On a mature graph that meant
    // tens of thousands of scans for a 500-row result, and the Knowledge view
    // locked the main process while it ran. Ranking a bounded recent candidate set
    // instead keeps the same ordering for everything the view can actually show:
    // the degree sort is now over at most CANDIDATE_POOL rows.
    const pool = Math.max(limit, Math.min(CANDIDATE_POOL, limit * 4))
    const nodeRows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM kg_nodes WHERE ${clauses.join(' AND ')}
           ORDER BY updated_at DESC, mention_count DESC
           LIMIT ?
         ) AS c
         ORDER BY (
           SELECT COUNT(*) FROM kg_edges e
           WHERE e.invalidated_at IS NULL
             AND (e.source_id = c.id OR e.target_id = c.id)
         ) DESC, c.updated_at DESC, c.mention_count DESC
         LIMIT ?`
      )
      .all(...params, pool, limit) as NodeRow[]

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

  /** Cheap "does the FTS index contain anything at all?" probe (one row, no scan). */
  private ftsHasRows(): boolean {
    if (!this.ftsAvailable) return false
    try {
      return this.db.prepare(`SELECT 1 FROM kg_nodes_fts LIMIT 1`).get() !== undefined
    } catch (err) {
      log.warn('could not probe kg_nodes_fts', err)
      return false
    }
  }

  /**
   * Backfill `kg_nodes_fts` from `kg_nodes` when the index is EMPTY but the graph
   * is not. Runs at most once per process and is a no-op on a healthy install.
   *
   * Why this is needed: the schema step is
   * `CREATE VIRTUAL TABLE IF NOT EXISTS kg_nodes_fts …`, and only `insertNode` /
   * `reinforceNode` ever write index rows. So on any install that already had
   * knowledge before the FTS table was introduced, the index was created EMPTY
   * and nothing ever populated it — every existing node was permanently
   * unsearchable. Paired with `search()`'s short-circuit on an empty match, the
   * entire knowledge-search feature returned nothing, forever, with no error:
   * a capability the UI and the agent's tool description both claim to have.
   *
   * Deliberately LAZY (first search, not the constructor) because the constructor
   * runs during boot and this is a full table traversal on a large graph.
   */
  private ensureFtsPopulated(): void {
    if (this.ftsBackfillChecked || !this.ftsAvailable) return
    this.ftsBackfillChecked = true
    try {
      // Both probes are single-row, so the healthy case costs almost nothing.
      const hasNodes = this.db.prepare(`SELECT 1 FROM kg_nodes WHERE invalidated_at IS NULL LIMIT 1`).get() !== undefined
      if (!hasNodes || this.ftsHasRows()) return
      const rows = this.db
        .prepare(`SELECT id, name, summary FROM kg_nodes WHERE invalidated_at IS NULL`)
        .all() as Array<{ id: string; name: string; summary: string | null }>
      if (rows.length === 0) return
      const insert = this.insertFtsStmt
      if (!insert) return
      // One transaction: either the index becomes usable or it stays empty and
      // `search()` keeps using the LIKE fallback. No half-built index.
      this.db.transaction(() => {
        for (const r of rows) insert.run(r.name, r.summary ?? '', r.id)
      })()
      log.info(`backfilled kg_nodes_fts with ${rows.length} existing nodes (index was empty)`)
    } catch (err) {
      // Non-fatal: an un-backfilled index means search uses the slower LIKE path,
      // which is correct, just slower. Loud because it explains that slowness.
      log.warn('kg_nodes_fts backfill failed — knowledge search will use the LIKE fallback:', err)
    }
  }

  search(query: string, filter: KgFilter): KgNode[] {
    const limit = clampLimit(filter.limit, 50)
    const trimmed = query.trim()
    if (!trimmed) return []
    // Optional type filter (person/project/decision/fact/…) lets the caller ask
    // precisely for one kind of node. Over-fetch a generous candidate pool (the
    // relevance re-rank below picks the winners); a type filter narrows
    // post-fetch, so over-fetch more when it is set.
    const typeSet = filter.types && filter.types.length > 0 ? new Set(filter.types) : null
    const fetch = Math.max(30, typeSet ? limit * 8 : limit * 4)
    // SCOPE GATE — enforced in SQL on BOTH candidate paths.
    //
    // This method had no scope concept whatsoever, which is how an external
    // whatsapp thread could read the owner's graph: `owner_private = 0` is not a
    // containment boundary, because session-title topics, the project node (with
    // its absolute path), file nodes and url nodes are all written NON-private.
    // Omitting `scopes`/`scopePrefixes` still means "every scope", so the owner
    // paths keep their existing recall unchanged.
    const scope = this.scopeClause(filter.scopes, filter.scopePrefixes)
    // Populate the FTS index if this is an UPGRADED install whose index was
    // created empty (see ensureFtsPopulated). Done lazily on first search rather
    // than in the constructor so it never lands on the boot path.
    this.ensureFtsPopulated()
    const ids = this.ftsAvailable ? this.ftsMatch(trimmed, fetch) : null
    let rows: NodeRow[]
    if (ids && ids.length > 0) {
      rows = this.nodeRowsByIds(ids, scope)
    } else if (ids && ids.length === 0 && this.ftsAvailable && this.ftsHasRows()) {
      // A POPULATED index that matched nothing is a genuine "no results" — do not
      // follow it with a LIKE scan that would surface substring noise.
      //
      // The `ftsHasRows()` guard is the difference between that and a DEAD index.
      // Without it, an EMPTY index (every upgraded install, before the backfill
      // above existed) made this branch return [] for every query, so knowledge
      // search was silently and permanently broken while appearing to work.
      rows = []
    } else {
      rows = this.likeSearch(trimmed, fetch, scope)
    }
    const filtered = rows.filter(
      (r) => (filter.includePrivate ? true : r.owner_private === 0) && (!typeSet || typeSet.has(r.type))
    )
    // Relevance-rank the candidates (most query-relevant first; zero-hit noise
    // dropped) rather than returning them in arbitrary rowid order — the fix for
    // search_knowledge surfacing unrelated nodes.
    return rankKgNodes(filtered.map(toNode), trimmed, limit)
  }

  /**
   * Build the SQL scope predicate shared by every scoped read.
   *
   * Returns `null` when the caller placed no scope restriction (owner-trusted),
   * so the query is emitted exactly as before. Otherwise it matches an exact
   * scope OR one of the given prefixes. An EMPTY `scopes` array with no prefixes
   * is a deliberate "match nothing" — it means the caller asked for a restriction
   * and supplied none, which must fail CLOSED rather than opening everything.
   */
  private scopeClause(
    scopes?: string[],
    prefixes?: string[]
  ): { sql: string; params: unknown[] } | null {
    if (!scopes && !prefixes) return null
    const ors: string[] = []
    const params: unknown[] = []
    if (scopes && scopes.length > 0) {
      ors.push(`scope IN (${scopes.map(() => '?').join(',')})`)
      params.push(...scopes)
    }
    for (const prefix of prefixes ?? []) {
      ors.push(`scope LIKE ? ESCAPE '\\'`)
      params.push(`${prefix.replace(/[%_\\]/g, (m) => `\\${m}`)}%`)
    }
    // Fail closed: a restriction was requested but nothing can satisfy it.
    if (ors.length === 0) return { sql: '0', params: [] }
    return { sql: `(${ors.join(' OR ')})`, params }
  }

  /** LIKE-based candidate search (the fts fallback). Matches ANY meaningful
   *  query token in name/summary — the old code matched only the WHOLE phrase as
   *  one substring, which almost never hit for a multi-word query. rankRows then
   *  refines these candidates into relevance order. */
  private likeSearch(query: string, limit: number, scope?: { sql: string; params: unknown[] } | null): NodeRow[] {
    const tokens = kgQueryTokens(query)
    const terms = tokens.length > 0 ? tokens : [query.trim().toLowerCase()]
    const ors: string[] = []
    const params: unknown[] = []
    for (const t of terms) {
      const like = `%${t.replace(/[%_\\]/g, (m) => `\\${m}`)}%`
      ors.push(`name LIKE ? ESCAPE '\\'`, `summary LIKE ? ESCAPE '\\'`)
      params.push(like, like)
    }
    const scopeSql = scope ? ` AND ${scope.sql}` : ''
    return this.db
      .prepare(
        `SELECT * FROM kg_nodes
         WHERE invalidated_at IS NULL AND (${ors.join(' OR ')})${scopeSql}
         ORDER BY mention_count DESC LIMIT ?`
      )
      .all(...params, ...(scope?.params ?? []), limit) as NodeRow[]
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

  /**
   * Exact count of live nodes in ONE scope — the per-chat knowledge count the
   * WhatsApp Memory panel shows (`whatsapp#<jid>`). A plain COUNT(*) on the
   * existing table, no new store: `graph()` cannot answer this (it ignores
   * `scopes` and caps at 500) and `retrieve()` caps at 60 and excludes
   * structural nodes. Invalidated (superseded) nodes do not count.
   */
  countForScope(scope: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM kg_nodes WHERE invalidated_at IS NULL AND scope = ?`)
      .get(scope) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }

  /** Scope- + privacy-filtered live nodes for the agent context block. When
   *  `types` is given, filter to those node types IN SQL — otherwise high-churn
   *  structural nodes (file/tool/session, reinforced on every tool call) crowd
   *  out the facts/preferences/people the context block actually wants, so the
   *  limited window returns mostly rows the caller then discards. */
  retrieve(scopes: string[], allowPrivate: boolean, limit: number, types?: string[], scopePrefixes?: string[]): KgNode[] {
    const prefixes = scopePrefixes && scopePrefixes.length > 0 ? scopePrefixes : null
    if (scopes.length === 0 && !prefixes) return []
    const priv = allowPrivate ? '' : ' AND owner_private = 0'
    const typeList = types && types.length > 0 ? types : null
    const typeClause = typeList ? ` AND type IN (${typeList.map(() => '?').join(',')})` : ''
    // Scope match = exact membership OR optional PREFIX patterns. The prefixes
    // are how an OWNER surface reaches per-contact WhatsApp scopes
    // (`whatsapp#<jid>`), which are never enumerable as exact strings. This is a
    // ONE-DIRECTIONAL widening: only the owner-recall caller passes prefixes; an
    // external (whatsapp) surface never does, so the reverse leak stays blocked.
    const scopeOrs: string[] = []
    const scopeParams: unknown[] = []
    if (scopes.length > 0) {
      scopeOrs.push(`scope IN (${scopes.map(() => '?').join(',')})`)
      scopeParams.push(...scopes)
    }
    for (const prefix of prefixes ?? []) {
      scopeOrs.push(`scope LIKE ? ESCAPE '\\'`)
      scopeParams.push(`${prefix.replace(/[%_\\]/g, (m) => `\\${m}`)}%`)
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM kg_nodes
         WHERE invalidated_at IS NULL AND (${scopeOrs.join(' OR ')})${priv}${typeClause}
           AND ${NEVER_IN_CONTEXT_SQL}
         ORDER BY mention_count DESC, confidence DESC, updated_at DESC
         LIMIT ?`
      )
      .all(...scopeParams, ...(typeList ?? []), clampLimit(limit, 60)) as NodeRow[]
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
    // `meta` is selected too: it carries the TOOL TRAIL (which tools ran and what
    // they returned). Reading only `content` meant every tool call and every tool
    // RESULT was invisible to both the knowledge extractor and the fabric ingestor —
    // so the knowledge base recorded what was SAID but never what was actually DONE
    // or FOUND, which is most of the signal in an agent session.
    const rows = this.db
      .prepare(
        `SELECT id, session_id, role, content, meta, created_at FROM messages
         WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?`
      )
      .all(sessionId, afterId, clampLimit(limit, 400)) as Array<{
      id: number
      session_id: string | null
      role: string | null
      content: string | null
      meta: string | null
      created_at: number | null
    }>
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id ?? sessionId,
      role: r.role ?? 'assistant',
      content: appendToolTrail(r.content ?? '', r.meta),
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

  /**
   * WhatsApp per-thread messages after a row id (the WhatsApp KG cursor, §8 E1).
   *
   * Repairs the dead `last_wa_message_id` cursor: previously NOTHING ever read
   * `whatsapp_messages`, so contact chatter never reached the graph through this
   * path and the cursor was carried forward unchanged forever. Now each pass
   * scans rows after the stored cursor and advances it to the max id seen.
   * Bounded; empty (not throwing) when the table is missing.
   */
  whatsappMessagesAfter(afterId: number, limit: number): KgSourceWhatsAppMessage[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT id, jid, direction, text, created_at, wa_id FROM whatsapp_messages
           WHERE id > ? ORDER BY id ASC LIMIT ?`
        )
        .all(afterId, clampLimit(limit, 400)) as Array<{
        id: number
        jid: string | null
        direction: string | null
        text: string | null
        created_at: number | null
        wa_id: string | null
      }>
      return rows.map((r) => ({
        id: r.id,
        jid: r.jid ?? '',
        direction: r.direction ?? 'inbound',
        text: r.text ?? '',
        createdAt: r.created_at ?? 0,
        ...(r.wa_id ? { waId: r.wa_id } : {}),
      }))
    } catch (err) {
      return corruptRow('whatsapp_messages projection', err, [])
    }
  }

  // ── internal helpers ────────────────────────────────────────────────────────

  private ftsMatch(query: string, limit: number): string[] | null {
    const tokens = kgQueryTokens(query)
    if (tokens.length === 0) return []
    const match = tokens.map((t) => `${t}*`).join(' OR ')
    // ORDER BY rank = FTS5 bm25 relevance, so the fetched candidate pool is the
    // most relevant rows (not an arbitrary rowid slice) before the JS re-rank
    // refines it. Falls back to an unordered match if `rank` is unsupported.
    try {
      const rows = this.db
        .prepare(`SELECT node_id FROM kg_nodes_fts WHERE kg_nodes_fts MATCH ? ORDER BY rank LIMIT ?`)
        .all(match, limit) as Array<{ node_id: string }>
      return rows.map((r) => r.node_id)
    } catch (rankErr) {
      log.warn('fts rank ordering unsupported; retrying unordered', rankErr)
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
  }

  /**
   * Node rows for `ids`, chunked under SQLite's bound-variable ceiling.
   *
   * Same latent crash as {@link edgesBetween}: the caller's id set is unbounded
   * (it comes from a neighbourhood walk / a vector-search candidate list), and a
   * single `IN (…)` list of 1000+ ids throws rather than returning rows.
   */
  private nodeRowsByIds(ids: string[], scope?: { sql: string; params: unknown[] } | null): NodeRow[] {
    if (ids.length === 0) return []
    const fixed = scope?.params?.length ?? 0
    if (ids.length <= 500 && ids.length + fixed <= SQLITE_MAX_VARIABLES) return this.nodeRowsByIdsChunk(ids, scope)
    const out: NodeRow[] = []
    const seen = new Set<string>()
    for (const chunk of chunkForSqlite(ids, fixed, 1)) {
      for (const row of this.nodeRowsByIdsChunk(chunk, scope)) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        out.push(row)
      }
    }
    return out
  }

  private nodeRowsByIdsChunk(ids: string[], scope?: { sql: string; params: unknown[] } | null): NodeRow[] {
    if (ids.length === 0) return []
    const ph = placeholders(ids.length)
    const scopeSql = scope ? ` AND ${scope.sql}` : ''
    return this.db
      .prepare(`SELECT * FROM kg_nodes WHERE id IN (${ph}) AND invalidated_at IS NULL${scopeSql}`)
      .all(...ids, ...(scope?.params ?? [])) as NodeRow[]
  }

  private nodesByIds(ids: string[]): KgNode[] {
    return this.nodeRowsByIds(ids).map(toNode)
  }

  /**
   * Live edges whose endpoints are both within `ids`.
   *
   * CHUNKED, because this statement binds `ids` TWICE (once per `IN` list). With
   * `graph()`'s own limit of 500 nodes that is exactly 1000 bound variables —
   * one over SQLite's compiled-in `SQLITE_MAX_VARIABLE_NUMBER` of 999. The
   * knowledge-graph view therefore threw `SQLITE_ERROR: too many SQL variables`
   * on any graph large enough to reach the limit, which is the graph a user is
   * most likely to want to look at.
   *
   * A row can appear in more than one chunk pair, so results are de-duplicated by
   * edge id rather than concatenated.
   */
  private edgesBetween(ids: string[]): KgEdge[] {
    if (ids.length === 0) return []
    const byId = new Map<string, KgEdge>()
    // `repeats: 2` tells the budgeter this list is bound twice per statement.
    for (const chunk of chunkForSqlite(ids, 0, 2)) {
      const ph = placeholders(chunk.length)
      const rows = this.db
        .prepare(
          `SELECT * FROM kg_edges
           WHERE invalidated_at IS NULL
             AND source_id IN (${ph}) AND target_id IN (${ph})`
        )
        .all(...chunk, ...chunk) as EdgeRow[]
      for (const row of rows) {
        const edge = toEdge(row)
        byId.set(edge.id, edge)
      }
    }
    // Chunking splits the id set, so an edge whose endpoints landed in DIFFERENT
    // chunks is missed by the pairwise queries above. Recover those with a second
    // pass that filters in JS: fetch every live edge touching any id, then keep
    // the ones whose BOTH endpoints are in the set.
    if (ids.length > 1) {
      const wanted = new Set(ids)
      for (const chunk of chunkForSqlite(ids, 0, 1)) {
        const ph = placeholders(chunk.length)
        const rows = this.db
          .prepare(`SELECT * FROM kg_edges WHERE invalidated_at IS NULL AND source_id IN (${ph})`)
          .all(...chunk) as EdgeRow[]
        for (const row of rows) {
          const edge = toEdge(row)
          if (wanted.has(edge.targetId)) byId.set(edge.id, edge)
        }
      }
    }
    return [...byId.values()]
  }
  /**
   * Sweep-invalidate every live node + edge scoped to `scope` — the
   * forget-contact path. Keeps history (nothing is deleted) but every node
   * and edge this contact's work produced stops surfacing; sources remain
   * auditable. Returns the number of nodes invalidated.
   *
   * Why a sweep and not a delete: matches the temporal-supersession model
   * used everywhere else in the KG (invalidated_at IS NULL). Sources stay
   * for the audit trail.
   */
  invalidateScope(scope: string): number {
    if (!scope?.trim()) return 0
    const now = Date.now()
    const nodeSweep = this.db.prepare(
      `UPDATE kg_nodes SET invalidated_at = @now, updated_at = @now,
         valid_to = COALESCE(valid_to, @now)
       WHERE invalidated_at IS NULL AND scope = @scope`
    )
    const edgeSweep = this.db.prepare(
      `UPDATE kg_edges SET invalidated_at = @now, updated_at = @now
       WHERE invalidated_at IS NULL AND scope = @scope`
    )
    const extractWipe = this.db.prepare(`DELETE FROM kg_extract_state WHERE scope = @scope`)
    // ONE transaction: a failure between the sweeps used to leave the nodes
    // invalidated with their edges (or the extraction cursor) still live, so the
    // next pass re-learned half of what was just forgotten.
    const n = this.db.transaction((): number => {
      const changed = nodeSweep.run({ now, scope }).changes
      edgeSweep.run({ now, scope })
      extractWipe.run({ scope })
      return changed
    })()
    // Drop FTS rows so search doesn't return stale facts.
    if (this.ftsAvailable && this.deleteFtsStmt) {
      const ids = this.db
        .prepare(`SELECT id FROM kg_nodes WHERE scope = @scope AND invalidated_at = @now`)
        .all({ scope, now }) as Array<{ id: string }>
      for (const row of ids) {
        // Best-effort: evicting a stale FTS row can only ever be a correctness win.
        try { this.deleteFtsStmt.run(row.id) } catch (err) { swallow(err, 'kg.fts_evict_failed', { id: row.id }) }
      }
    }
    return n
  }

}


function clampLimit(v: number | undefined, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return fallback
  return Math.min(Math.floor(v), 2000)
}

/**
 * Does this reinforcement actually add information to the stored row?
 *
 * True when it raises confidence, supplies a different summary, or changes the
 * props blob. False for a byte-identical re-assertion — which is what every
 * background extraction pass produces for the entities it re-mirrors unchanged,
 * and the reason `mention_count` must not be bumped for it.
 */
function isSubstantiveReinforce(
  row: NodeRow,
  opts: { confidence?: number; summary?: string } | undefined,
  mergedProps: string | null
): boolean {
  if (typeof opts?.confidence === 'number' && opts.confidence > row.confidence) return true
  if (opts?.summary !== undefined && opts.summary !== (row.summary ?? undefined)) return true
  if (mergedProps !== null && mergedProps !== (row.props ?? null)) return true
  return false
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
    updatedAt: row.updated_at,
    verifiedAt: row.verified_at ?? undefined,
    evidenceCount: row.evidence_count ?? 0,
    supersededBy: row.superseded_by ?? undefined,
    conflictCount: row.conflict_count ?? 0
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
    workspace: (isWorkspaceId(row.workspace) ? row.workspace : undefined),
    quote: row.quote ?? undefined,
    createdAt: row.created_at
  }
}

/** Max characters of a single tool RESULT folded into the ingested text. Enough to
 *  carry the finding (a path, a value, an error) without letting one 500k build log
 *  dominate the knowledge base. */
const TOOL_RESULT_CHARS = 1_200
/** Max tool entries folded per message, so a long ReAct step stays bounded. */
const MAX_TOOL_ENTRIES = 12

/**
 * Fold a message's TOOL TRAIL into its ingestable text.
 *
 * The transcript row stores prose in `content` and the tool calls/results in the
 * `meta` JSON. Ingesting only `content` left the knowledge base blind to what the
 * agent actually did — no tool names, no outputs, no discovered values — which is
 * exactly the "my KB only has prompts" gap. This renders the trail compactly and
 * appends it, so one read path feeds both the extractor and the fabric.
 *
 * Defensive by construction: unparseable/absent meta returns the original content
 * unchanged, because this sits on the knowledge READ path and must never throw.
 */
function appendToolTrail(content: string, meta: string | null): string {
  if (!meta) return content
  let parsed: unknown
  try {
    parsed = JSON.parse(meta)
  } catch (err) {
    // A corrupt meta blob must never break the knowledge READ path; the prose is
    // still ingestable on its own.
    return corruptRow('messages.meta', err, content)
  }
  if (!parsed || typeof parsed !== 'object') return content
  const o = parsed as { toolUses?: unknown; toolResults?: unknown }
  const lines: string[] = []
  if (Array.isArray(o.toolUses)) {
    for (const use of o.toolUses.slice(0, MAX_TOOL_ENTRIES)) {
      const u = use as { name?: unknown; input?: unknown }
      const name = typeof u?.name === 'string' ? u.name : ''
      if (!name) continue
      // A circular/unserializable tool input is not worth failing over — the tool
      // NAME is the signal; the arguments are a bonus.
      let args = ''
      try {
        args = u.input ? ` ${JSON.stringify(u.input).slice(0, 300)}` : ''
      } catch (err) {
        void err
        args = ''
      }
      lines.push(`[tool] ${name}${args}`)
    }
  }
  if (Array.isArray(o.toolResults)) {
    for (const res of o.toolResults.slice(0, MAX_TOOL_ENTRIES)) {
      const r = res as { content?: unknown; isError?: unknown }
      const text = typeof r?.content === 'string' ? r.content : r?.content == null ? '' : String(r.content)
      const clean = text.trim().replace(/\s+/g, ' ').slice(0, TOOL_RESULT_CHARS)
      if (clean) lines.push(`[tool result${r?.isError ? ' (error)' : ''}] ${clean}`)
    }
  }
  if (lines.length === 0) return content
  return content.trim() ? `${content}\n${lines.join('\n')}` : lines.join('\n')
}

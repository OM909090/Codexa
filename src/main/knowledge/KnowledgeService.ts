import { createLogger } from '@shared/logger'
import { report } from '../core/ErrorReporter'
import { OWNER_WORKSPACE_IDS, isOwnerWorkspace, type AgentEvent, type WorkspaceId } from '@shared/types'
import type { KgFilter, KgGraph, KgNode, KgNodeDetail, KgStats } from '@shared/ipc'
import type {
  IEmbeddingService,
  IEventBus,
  IIdentityService,
  IKnowledgeService,
  KgSearchHit,
  KnowledgePersistence,
  KnowledgeReadOptions,
  KnowledgeSearchOptions
} from '../contracts'
import { KnowledgeExtractor } from './KnowledgeExtractor'
import { confidenceFor, evidenceParts } from './evidence'
import { lexicalScore, rankFused } from './fuse'
import { kgQueryTokens } from './rank'
import { tokenService } from '../provider/TokenService'
import { cosine } from '../memory/embedding/vectorMath'
import { embedQueryWithin } from '../memory/embedding/embedWithin'

const log = createLogger('kg:service')

/** Deadline for an explicit search's query embedding (a tool call is waiting). */
const SEARCH_EMBED_DEADLINE_MS = 4_000
/** Cached knowledge vectors scanned by the vector-first branch per search. */
const VECTOR_SCAN_LIMIT = 8_000

/** Debounce window after the last `done` before an idle extraction runs. */
const IDLE_DEBOUNCE_MS = 5_000
/** Node types worth pinning into the agent's system prompt (structural/noisy
 *  types like session/tool/file/url are excluded from the block, kept for UI). */
const CONTEXT_TYPES = new Set(['person', 'project', 'decision', 'fact', 'topic', 'organization', 'event'])
/** Token budget for the injected knowledge block (via the shared TokenService). */
const CONTEXT_TOKEN_BUDGET = 800
// The semantic term's weight now lives in `fuse.ts` (DEFAULT_WEIGHTS.semantic),
// alongside every other signal, instead of being a magic multiplier applied to a
// raw cosine here. That is the point of normalized fusion: all six weights are
// visible and tunable in ONE place rather than scattered as scale factors.

/**
 * The OWNER's own workspaces. All of these are the same person, so
 * cross-workspace recall unions their scopes: work done in `code` is part of
 * "what I did" when asked from `assistant`, and vice versa.
 *
 * `whatsapp` is deliberately ABSENT — it is an external contact surface, and its
 * knowledge must never be folded into the owner's recall (nor the reverse).
 */
const OWNER_WORKSPACE_SCOPES: readonly string[] = OWNER_WORKSPACE_IDS

/**
 * External scope PREFIXES an OWNER surface may additionally PULL knowledge from.
 *
 * WhatsApp contact/thread nodes are scoped `whatsapp#<jid>` (per-contact), so
 * they cannot be listed as exact scopes — a prefix match is the only way to
 * reach them. This is a deliberate ONE-DIRECTIONAL widening (Option B): the
 * OWNER can recall what was learned about their own contacts, while the reverse —
 * a WhatsApp contact reading the owner's knowledge — stays blocked, because an
 * external surface never runs cross-workspace recall and so never gets these.
 */
const OWNER_EXTERNAL_RECALL_PREFIXES: string[] = ['whatsapp#']

// The owner/external predicate is `isOwnerWorkspace` from @shared/types — the
// SINGLE definition used by every gate (this service, KnowledgeTools, the
// profile and recipe services). It deliberately excludes `whatsapp`.

/**
 * Scope predicate for an EXTERNAL surface: its own workspace scope, plus its own
 * per-conversation scopes (`whatsapp#<jid>`). Notably NOT `'global'` — that is
 * the owner's cross-workspace store.
 *
 * Mirrors the `scopes` / `scopePrefixes` pair `searchSemantic` hands to SQL, in
 * predicate form, so the direct-id read in {@link KnowledgeService.node} applies
 * exactly the same boundary as search. An unknown/empty workspace fails CLOSED.
 */
function scopeVisibilityFor(workspace: string): (scope: string) => boolean {
  const ws = (workspace ?? '').trim()
  if (!ws) return () => false
  const prefix = `${ws}#`
  return (scope: string) => scope === ws || scope.startsWith(prefix)
}

/**
 * Candidate pool size for semantic re-ranking.
 *
 * Larger than the injected block's 48 because this path is EXPLICIT (the agent
 * asked) and its cost is one local embedding plus a synchronous vector read — not
 * per-turn prompt tokens. A wide pool is the whole point: it is what lets the
 * embedding surface a node that shares no keywords with the query.
 */
const SEMANTIC_CANDIDATE_POOL = 240

/**
 * Max nodes the VECTOR-FIRST branch may nominate. Bounded because each one costs
 * a `getNode` lookup, and because the branch exists to surface the handful of
 * genuinely-similar items the word-based stages missed — not to flood the pool.
 */
const VECTOR_FIRST_LIMIT = 24

/**
 * Node types that are never a knowledge-RECALL target — structural chrome (a
 * chat `session` row). They are not in `search_knowledge`'s documented type list,
 * yet they dominate the salience pool, so they are dropped from search results.
 * The always-on context block already excludes them via CONTEXT_TYPES.
 */
const SEARCH_NOISE_TYPES: ReadonlySet<string> = new Set(['session'])

/**
 * Minimum cosine for a SEMANTIC-only match to count as relevant in
 * {@link KnowledgeService.searchSemantic}'s floor. Below this the vector
 * similarity is indistinguishable from noise, so it must not, on its own, admit
 * a node the query shares no words with. Sized for the local sentence-embedding
 * model: genuinely related short texts land well above it, unrelated ones below.
 */
const SEMANTIC_MATCH_FLOOR = 0.28

/** Resolves the active session id for a workspace (backed by SessionService). */
type SessionLookup = (workspace: WorkspaceId) => string | undefined

/**
 * The knowledge domain's public service. It:
 *  • subscribes to the shared `agent:event` bus — capturing File/URL/Tool nodes
 *    the instant a `tool_call` fires, and scheduling a debounced, single-flight
 *    extraction pass on `done` (never in the ReAct loop);
 *  • runs a bounded catch-up backfill on boot ({@link reindexIfBehind});
 *  • serves the Knowledge page (graph / node / search / reindex); and
 *  • assembles the token-budgeted {@link contextFor} block the Orchestrator pins
 *    into the system prompt right after the identity block.
 *
 * Degrades to a safe no-op when there is no database (store === null), exactly
 * like SessionService.
 */
export class KnowledgeService implements IKnowledgeService {
  private readonly extractor: KnowledgeExtractor | null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private rerun = false
  private unsub: (() => void) | null = null

  constructor(
    private readonly store: KnowledgePersistence | null,
    private readonly bus: IEventBus,
    identity: IIdentityService,
    getProjectRoot: () => string,
    private readonly sessionLookup: SessionLookup,
    /** Optional LOCAL semantic-recall service. Absent/inert ⇒ pure lexical. */
    private readonly embeddings?: IEmbeddingService | null
  ) {
    this.extractor = store ? new KnowledgeExtractor({ store, identity, getProjectRoot }) : null
    if (!store) {
      log.warn('no database; knowledge graph disabled (empty graph)')
      return
    }
    this.unsub = this.bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent))
    // NOTE: finished tasks are NOT mirrored into the graph as task/error/outcome
    // nodes anymore. That was a second copy of data EpisodeService already owns
    // (its episodes table drives the "past experience" prompt block), and those
    // node types were never surfaced in contextFor — pure duplication + churn.
    // Experience recall now lives solely in EpisodeService; the graph keeps the
    // semantic entities (people/projects/facts/topics/…) it is actually good at.
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.unsub?.()
    this.unsub = null
  }

  // ── bus-driven triggers (off the critical path) ─────────────────────────────
  private onAgentEvent(ev: AgentEvent): void {
    if (!this.extractor) return
    if (ev.type === 'tool_call') {
      // Immediate, cheap, synchronous structured capture.
      try {
        const sessionId = this.sessionLookup(ev.workspace)
        const changed = this.extractor.captureToolCall({
          name: ev.name,
          input: ev.input,
          workspace: ev.workspace,
          sessionId
        })
        if (changed) this.scheduleChanged()
      } catch (err) {
        // Runs on EVERY tool call, so a toast here would be unusable. Reported
        // without notification: it lands in the log, the metrics counters and the
        // diagnostics drawer, where a persistent failure reads as
        // 'knowledge.capture_failed x214' instead of nothing at all.
        report({
          code: 'knowledge.capture_failed',
          source: 'knowledge',
          severity: 'warning',
          userMessage: 'A tool call could not be recorded in the knowledge graph.',
          error: err,
          recoverable: true,
          notify: false
        })
      }
    } else if (ev.type === 'done') {
      // Debounced, single-flight idle extraction for the just-finished work.
      this.scheduleExtraction()
    }
  }

  private scheduleExtraction(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      void this.runPass()
    }, IDLE_DEBOUNCE_MS)
  }

  /** Debounced `knowledge:changed` so a burst of tool calls emits once. */
  private changedTimer: ReturnType<typeof setTimeout> | null = null
  private scheduleChanged(): void {
    if (this.changedTimer) return
    this.changedTimer = setTimeout(() => {
      this.changedTimer = null
      this.bus.emit('knowledge:changed')
    }, 1_000)
  }

  /** Single-flight extraction pass; coalesces overlapping requests. */
  private async runPass(): Promise<void> {
    if (!this.extractor) return
    if (this.running) {
      this.rerun = true
      return
    }
    this.running = true
    try {
      // `backfill()` is now genuinely async: it yields to the event loop between
      // chunks of its synchronous better-sqlite3 work so a large boot catch-up
      // can't freeze the window (see KnowledgeExtractor.yieldToEventLoop). The
      // old `Promise.resolve().then(...)` wrapper only deferred by a microtask —
      // which still blocked the main thread for the whole pass — so it's gone.
      const changed = await this.extractor.backfill()
      if (changed) this.bus.emit('knowledge:changed')
    } catch (err) {
      report({
        code: 'knowledge.extraction_failed',
        source: 'knowledge',
        severity: 'warning',
        userMessage: 'A knowledge-graph extraction pass failed — recall may be incomplete.',
        error: err,
        recoverable: true,
        notify: false
      })
    } finally {
      this.running = false
      if (this.rerun) {
        this.rerun = false
        this.scheduleExtraction()
      }
    }
  }

  // ── lifecycle backfill ──────────────────────────────────────────────────────
  async reindexIfBehind(): Promise<void> {
    if (!this.extractor) return
    await this.runPass()
  }

  // ── IKnowledgeService (UI + agent) ──────────────────────────────────────────
  graph(filter: KgFilter): { graph: KgGraph; stats: KgStats } {
    if (!this.store) return { graph: { nodes: [], edges: [] }, stats: { nodes: 0, edges: 0, byType: {} } }
    return { graph: this.store.graph(filter), stats: this.store.stats() }
  }

  /**
   * Live knowledge-graph node count for ONE exact scope (`whatsapp#<jid>`) —
   * the WhatsApp Memory panel's per-chat count (Item 4 (a)). Null when there
   * is no database, or when the store predates the count query — the panel
   * keeps its '—' in that case rather than showing an invented number.
   */
  countForScope(scope: string): number | null {
    if (!this.store) return null
    const n = this.store.countForScope?.(scope)
    return typeof n === 'number' ? n : null
  }

  node(id: string, opts?: KnowledgeReadOptions): KgNodeDetail | null {
    if (!this.store) return null
    const node = this.store.getNode(id)
    if (!node) return null
    // SCOPE BOUNDARY on the DIRECT-ID read. `searchSemantic` gates scope in SQL,
    // but this lookup is a plain `SELECT * FROM kg_nodes WHERE id = ?`, so it was
    // the way around that gate: `knowledge_neighbors(id)` on an external contact
    // surface could read ANY node by id. `ownerPrivate` alone does not contain it
    // — session-title topics, the project node (absolute path), file nodes and
    // url nodes are all written NON-private (see searchSemantic).
    //
    // `opts` omitted = an OWNER caller (the Knowledge UI over IPC, which is the
    // owner's own inspector) and stays unrestricted. Untrusted callers — the
    // agent tools — pass their workspace, and an EXTERNAL one is confined to its
    // own scopes. Neighbors and edges are filtered on the same rule, so a
    // visible node can't be used as a hop into an invisible one.
    // Gate on the PRESENCE of `opts`, not on a truthy `opts.workspace`: an
    // untrusted caller that could not resolve its own workspace must fail CLOSED
    // (scopeVisibilityFor('') matches nothing), never silently widen to the whole
    // graph. Same direction `allowsPrivate` already takes in the tool layer.
    if (opts && !isOwnerWorkspace(opts.workspace ?? '')) {
      // EXACT conversation scope when the caller carries one: the permitted
      // set is exactly {workspace, conversationScope} — a `whatsapp#` PREFIX
      // would admit every contact's nodes to any thread that knows an id,
      // which is the leak this gate exists to close. The permitted set
      // mirrors `searchSemantic`'s exact-scope rule, so the direct-id read
      // and search agree about what an external surface may see.
      //
      // Callers that carry NO conversation scope keep the legacy prefix gate
      // (scopeVisibilityFor); every production agent-tool caller threads its
      // scope (see KnowledgeTools), so a scope-less external read is a
      // misconfiguration, not a supported path — and the existing tests pin
      // that fallback rather than silently widening it further.
      const conversationScope = (opts.scope ?? '').trim()
      const visible = conversationScope
        ? (s: string) => s === (opts.workspace ?? '') || s === conversationScope
        : scopeVisibilityFor(opts.workspace ?? '')
      if (!visible(node.scope)) return null
      return {
        node,
        // An edge is only shown when BOTH endpoints are visible, so the shape of
        // the owner's graph doesn't leak through dangling relations.
        edges: this.store.edgesForNode(id).filter((e) => visible(e.scope)),
        // Provenance rows quote source text and cite message/session ids from
        // whatever conversation produced the node — never exposed off-surface.
        sources: [],
        neighbors: this.store.neighborNodes(id).filter((n) => visible(n.scope))
      }
    }
    return {
      node,
      edges: this.store.edgesForNode(id),
      sources: this.store.sources(id),
      neighbors: this.store.neighborNodes(id)
    }
  }

  search(query: string, filter?: KgFilter): KgNode[] {
    if (!this.store) return []
    return this.store.search(query, filter ?? {})
  }

  /**
   * Re-verify or refute ONE fact — the write half of evidence-grounded recall.
   *
   * Until now the graph was PUSH-only from the agent's perspective: it could read
   * a fact and see that the fact was stale, but had no way to act on that. So the
   * only available behaviours were "trust it anyway" or "ignore it", and a wrong
   * fact stayed wrong forever. This closes the loop:
   *
   *   search_knowledge → sees `stale 18d` → checks the real source → verify()
   *
   * `confirmed` stamps `verified_at` (resetting decay) and records a tier-0
   * `manual` source, so the confirmation itself becomes auditable provenance.
   * `refuted` supersedes the node — `invalidated_at` + `valid_to` + optionally
   * `superseded_by` — which keeps it and its sources readable as history while
   * removing it from every live query.
   *
   * OWNER-ONLY, and deliberately so: a WhatsApp contact must not be able to
   * invalidate the owner's knowledge (memory poisoning). Scope is re-checked
   * against the node itself, so a contact cannot refute a fact it cannot even see.
   */
  verify(
    id: string,
    outcome: 'confirmed' | 'refuted',
    opts: { workspace?: WorkspaceId; note?: string; supersededBy?: string } = {}
  ): { ok: boolean; detail: string } {
    if (!this.store) return { ok: false, detail: 'Knowledge is unavailable (no database).' }
    // Fail CLOSED on an unresolvable/external caller, matching every other gate.
    if (!isOwnerWorkspace(opts.workspace ?? '')) {
      return { ok: false, detail: 'Verifying knowledge is only available on your own surfaces.' }
    }
    const node = this.store.getNode(id)
    if (!node) return { ok: false, detail: `No knowledge node with id "${id}".` }

    if (outcome === 'refuted') {
      this.store.invalidateNode(id, opts.supersededBy)
      log.info('knowledge refuted', { id, type: node.type, supersededBy: opts.supersededBy })
      return {
        ok: true,
        detail:
          `Marked "${node.name}" as no longer true. It is removed from future recall but kept as history ` +
          `${opts.supersededBy ? 'and linked to its replacement' : '(no replacement recorded)'}.`
      }
    }

    // CONFIRMED: stamp verification + add the confirmation as its own provenance
    // row, so "who says so?" has an answer that includes this check.
    this.store.addSource({
      nodeId: id,
      sourceKind: 'manual',
      sourceRef: `verify:${opts.workspace ?? 'owner'}`,
      ...(opts.note ? { quote: opts.note.slice(0, 200) } : {})
    })
    // Recompute confidence from the (now fresher) evidence rather than nudging a
    // number: a confirmation resets recency, which is what should raise trust.
    const sources = this.store.sources(id)
    const confidence = confidenceFor(
      { type: node.type, props: node.props, verifiedAt: Date.now(), evidenceCount: (node.evidenceCount ?? 0) + 1, conflictCount: node.conflictCount },
      sources
    )
    this.store.reinforceNode(id, { confidence, evidence: 1, verified: true })
    log.info('knowledge confirmed', { id, type: node.type, confidence: Number(confidence.toFixed(2)) })
    return {
      ok: true,
      detail: `Confirmed "${node.name}" — re-verified now, confidence ${confidence.toFixed(2)}.`
    }
  }

  /**
   * HYBRID RAG over the knowledge graph — see {@link IKnowledgeService.searchSemantic}.
   *
   * Pipeline (each stage is bounded, and any stage may contribute nothing):
   *
   *   query
   *     ├─ LEXICAL   store.search(FTS, every scope)      → precise keyword hits
   *     └─ POOL      store.retrieve(owner scopes)        → salient/recent nodes
   *          ↓ merge + privacy/secret filter + dedupe
   *        EMBED query (LOCAL model, offline)
   *          ↓ read cached node vectors
   *        RANK  lexical + salience + recency + cosine   (shared {@link rankNodes})
   *          ↓
   *        top-K   (+ background vector-cache fill)
   *
   * The two-source candidate pool is what makes this a real RAG rather than a
   * re-sort of FTS output: `retrieve` contributes nodes the query shares NO
   * keywords with, which only the embedding can match. Cross-workspace by default
   * on owner surfaces, so "what have I done about X" spans every workspace.
   */
  async searchSemantic(query: string, opts: KnowledgeSearchOptions = {}): Promise<KgNode[]> {
    return (await this.searchSemanticScored(query, opts)).map((h) => h.node)
  }

  /**
   * The scored form of {@link searchSemantic}: identical pipeline and floor, but
   * each surviving node keeps the query-relevance the ranker computed for it.
   *
   * This exists because the cross-store gateway had no per-candidate relevance to
   * compare a graph hit against a recipe/profile row, so it fell back to
   * frequency and surfaced "most-used" instead of "most-relevant". Exposing the
   * score — the greater of lexical overlap and cosine, both already computed here
   * — lets the gateway rank on real relevance. `searchSemantic` stays the node-
   * only wrapper so every existing caller is byte-for-byte unaffected.
   */
  async searchSemanticScored(query: string, opts: KnowledgeSearchOptions = {}): Promise<KgSearchHit[]> {
    if (!this.store) return []
    const q = (query ?? '').trim()
    if (!q) return []
    const limit = Math.max(1, Math.min(50, opts.limit ?? 8))
    const types = opts.types && opts.types.length > 0 ? opts.types : undefined
    const allowPrivate = opts.allowPrivate === true
    // An EXTERNAL surface is never widened beyond its own scope, whatever the
    // caller passes — cross-workspace recall is an owner-only capability.
    const crossWorkspace = allowPrivate && (opts.crossWorkspace ?? true)

    // ── SCOPE BOUNDARY — computed ONCE and applied to BOTH stages below.
    //
    // This is the fix for a real disclosure. `contextFor` (the always-on PUSH
    // block) was hardened to isolate scopes, but this PULL path was not:
    //   • stage 1 called `store.search()`, which had NO scope filter at all; and
    //   • stage 2's non-cross-workspace branch still hardcoded `'global'`.
    // `allowPrivate: false` did not contain it, because a large amount of owner
    // data is written NON-private — session-title topics, the project node
    // (summary/props carry its ABSOLUTE PATH), file nodes (source paths), url
    // nodes (browsing history) and interest topics. So a WhatsApp contact could
    // prompt-inject the agent into calling `search_knowledge` and read all of it.
    //
    // OWNER (crossWorkspace): lexical stays UNRESTRICTED on purpose — it is how
    // conversation-specific scopes like `code#<id>` are reachable at all, and the
    // owner is entitled to every scope. The pool uses the owner scope list plus
    // the one-directional per-contact prefix.
    //
    // EXTERNAL (an individual contact surface): its OWN workspace scope plus its
    // OWN conversation scope, as EXACT values with NO prefix widening and NO
    // `'global'`. Exactly the pair `contextFor` uses for whatsapp, deliberately:
    // a `whatsapp#` PREFIX would let contact A read contact B's nodes, which is
    // a different leak in the same family. A missing workspace fails CLOSED (an
    // empty scope list matches nothing) rather than silently widening.
    const ownScopes = uniq([opts.workspace, opts.scope].filter((s): s is string => !!s))
    const scopes = crossWorkspace ? uniq(['global', ...OWNER_WORKSPACE_SCOPES]) : ownScopes
    // Owner surfaces ALSO recall per-contact WhatsApp knowledge (`whatsapp#<jid>`)
    // via a scope-prefix match — one-directional (see OWNER_EXTERNAL_RECALL_PREFIXES).
    // An external surface gets NO prefixes at all.
    const scopePrefixes = crossWorkspace ? OWNER_EXTERNAL_RECALL_PREFIXES : []

    // ── (1) Lexical recall. Unrestricted for the owner (so `code#<id>` and other
    // conversation scopes are reachable); scope-gated for an external surface.
    let lexicalHits: KgNode[] = []
    try {
      lexicalHits = this.store.search(q, {
        includePrivate: allowPrivate,
        limit: Math.max(40, limit * 4),
        ...(types ? { types } : {}),
        ...(crossWorkspace ? {} : { scopes, scopePrefixes })
      })
    } catch (err) {
      log.debug('semantic search: lexical stage failed', err)
    }

    // ── (2) Broad candidate pool for the embedding to re-rank.
    let pool: KgNode[] = []
    try {
      pool = this.store.retrieve(scopes, allowPrivate, SEMANTIC_CANDIDATE_POOL, types ? [...types] : undefined, scopePrefixes)
    } catch (err) {
      log.debug('semantic search: pool stage failed', err)
    }

    // ── (2b) VECTOR-FIRST candidates. Stages 1 and 2 both select by WORDS or by
    // salience, so a node that matches the query's MEANING while sharing none of
    // its keywords — and which is not salient enough to fall inside the pool
    // window — was unreachable. That is precisely what embeddings exist to fix,
    // and it is why semantic recall behaved like a re-ranker rather than a
    // retriever. This branch lets cosine nominate its OWN candidates.
    //
    // The vector scan is SCOPE-GATED in SQL with the same scopes/prefixes as the
    // stages above; otherwise it would be a way around the scope boundary, since
    // `embeddings` holds vectors for every workspace in one table.
    //
    // The query is embedded ONCE here and reused by the ranking stage below —
    // a local embed is a round-trip to the Python worker, so doing it twice per
    // search would be pure latency.
    // Semantic recall is an enhancement: a slow/unavailable local model degrades
    // to lexical ranking within a bounded wait instead of stalling the lookup.
    const queryVector = await embedQueryWithin(this.embeddings, q, SEARCH_EMBED_DEADLINE_MS)
    const vectorHits: KgNode[] = []
    if (queryVector && this.embeddings?.enabled() && typeof this.embeddings.scopedVectors === 'function') {
      try {
        const qv = queryVector
        {
          // `kg:` only — episode vectors share the table and must not crowd
          // knowledge vectors out of the scan window as the store grows.
          const visible = this.embeddings.scopedVectors(scopes, scopePrefixes, VECTOR_SCAN_LIMIT, 'kg:')
          const scored: Array<{ id: string; sim: number }> = []
          for (const [key, vec] of visible) {
            // Only knowledge-node vectors participate here; `ep:` (episode) keys
            // share the table and belong to a different retrieval path.
            if (!key.startsWith('kg:')) continue
            const sim = cosine(qv, vec)
            if (sim >= SEMANTIC_MATCH_FLOOR) scored.push({ id: key.slice(3), sim })
          }
          scored.sort((a, b) => b.sim - a.sim)
          for (const { id } of scored.slice(0, VECTOR_FIRST_LIMIT)) {
            const n = this.store.getNode(id)
            // Re-check liveness + privacy: the vector cache can outlive an
            // invalidated node, and a stale vector must not resurrect a
            // superseded fact.
            if (n && !n.validTo && (allowPrivate || !n.ownerPrivate)) vectorHits.push(n)
          }
        }
      } catch (err) {
        // Purely additive: a failure here costs the extra candidates, nothing more.
        log.debug('semantic search: vector-first stage failed', err)
      }
    }

    // Merge + apply the SAME privacy/secret gate the injected block uses.
    const byId = new Map<string, KgNode>()
    for (const n of [...lexicalHits, ...pool, ...vectorHits]) {
      if (!allowPrivate && n.ownerPrivate) continue
      if (isSensitive(n)) continue
      byId.set(n.id, n)
    }
    // Drop structural chrome (a chat `session` row) — never a recall target, and
    // the biggest source of the "search returned unrelated nodes" noise.
    const candidates = [...byId.values()].filter((n) => !SEARCH_NOISE_TYPES.has(n.type))
    if (candidates.length === 0) return []

    // ── (3) Rank. The query vector was already computed above (stage 2b) and is
    // reused here, so the LOCAL model is invoked exactly once per search.
    const keys = candidates.map((n) => `kg:${n.id}`)
    const vecByKey = queryVector ? this.embeddings?.getVectors(keys) ?? null : null

    // ── (4) Rank with the shared scorer, then fill the cache in background.
    const ranked = rankNodes(candidates, q, queryVector, vecByKey)
    if (queryVector) this.fillVectorCache(candidates, vecByKey)

    // ── (5) RELEVANCE FLOOR. rankNodes always returns something — it also scores
    // salience + recency — which is correct for the always-on context block but
    // WRONG for an explicit search: without a floor the broad salience/recency
    // pool (step 2) leaks in as "matches" whenever the query truly matches
    // nothing (the "search_knowledge returns unrelated sessions/topics" bug). A
    // node earns a result slot only if it ACTUALLY matches — a lexical token hit,
    // or a real semantic similarity when a vector is available. If nothing clears
    // the bar the tool honestly reports "no knowledge found" instead of noise.
    // (The context block deliberately keeps NO floor — it wants salient fillers.)
    const tokens = kgQueryTokens(q)
    const relevant = ranked.filter(({ n }) => isRelevantHit(n, tokens, queryVector, vecByKey, q))
    return relevant.slice(0, limit).map((r) => ({ node: r.n, relevance: queryRelevance(r.n, q, queryVector, vecByKey) }))
  }

  /**
   * Queue LOCAL embeddings for candidate nodes that have none yet.
   *
   * Fire-and-forget and bounded by the embedding service itself, so the vector
   * index builds itself out of real queries instead of needing a separate
   * whole-graph indexing pass. Never awaited: the caller is on a retrieval path.
   */
  private fillVectorCache(nodes: KgNode[], vecByKey: Map<string, Float32Array> | null): void {
    if (!this.embeddings?.enabled()) return
    const missing = nodes
      .filter((n) => !vecByKey?.has(`kg:${n.id}`))
      .map((n) => ({ key: `kg:${n.id}`, scope: n.scope, text: `${n.name} ${n.summary ?? ''}`.trim() }))
      .filter((e) => e.text.length > 0)
    if (missing.length === 0) return
    void Promise.resolve(this.embeddings.cacheVectors(missing)).catch((err) => {
      log.debug('semantic search: vector cache fill failed', err)
    })
  }

  async reindex(): Promise<KgStats> {
    if (!this.store || !this.extractor) return { nodes: 0, edges: 0, byType: {} }
    await this.runPass()
    return this.store.stats()
  }

  contextFor(scope: string, workspace: WorkspaceId, query: string, queryVector?: Float32Array): string {
    if (!this.store) return ''
    // Owner surfaces (assistant/code/telegram — all the owner) may see owner-
    // private knowledge; the external whatsapp surface (a different person)
    // must never — enforced in SQL (§8).
    const allowPrivate = isOwnerWorkspace(workspace)
    // `allowPrivate` gates nodes explicitly MARKED private, but the 'global'
    // scope is the cross-workspace store of what was learned from the owner's own
    // usage — interests, projects, tooling — and most of it is not marked private
    // because on an owner surface it does not need to be. Including it for the
    // external whatsapp surface put the owner's profile into a CONTACT's system
    // prompt ("Your interests: Python, Docker…"). An external conversation sees
    // only its own workspace + thread scope; the privacy boundary is the scope
    // set, not just the private flag.
    // Owner surfaces recall across ALL owner workspaces, not just the current one:
    // work done in `code` is part of "what I have done" when asked from
    // `assistant`, and a decision made in a Telegram thread still applies while
    // coding. The candidate limit + token budget below are unchanged, so this
    // widens WHICH nodes compete for the block rather than making it bigger.
    // `whatsapp` (an external contact) keeps its own narrow scope — see
    // OWNER_WORKSPACE_SCOPES.
    const scopes = allowPrivate
      ? uniq(['global', ...OWNER_WORKSPACE_SCOPES, workspace, scope])
      : uniq([workspace, scope])
    // Filter to context-worthy types IN SQL so the limited window isn't
    // dominated by high-churn structural nodes (file/tool/session) that render()
    // would only discard — the reason the block used to come back near-empty on
    // an active install.
    const candidates = this.store.retrieve(scopes, allowPrivate, 48, [...CONTEXT_TYPES])
    if (candidates.length === 0) return ''

    const eligible = candidates.filter((n) => CONTEXT_TYPES.has(n.type) && !isSensitive(n) && !dupedByIdentity(n))
    if (eligible.length === 0) return ''

    // OPTIONAL local semantic layer: when the caller supplied a query vector
    // (semantic recall on + local model loaded), read the cached node vectors
    // SYNCHRONOUSLY and blend a cosine boost into the lexical score below. Absent
    // ⇒ vecByKey stays null and ranking is exactly the prior lexical behavior.
    const useEmbeddings = !!queryVector && !!this.embeddings?.enabled()
    const vecByKey = useEmbeddings ? this.embeddings!.getVectors(eligible.map((n) => `kg:${n.id}`)) : null

    // Rank: query relevance (lexical) dominates, then salience + recency, plus
    // the optional semantic term.
    const scored = rankNodes(eligible, query, queryVector, vecByKey)

    if (scored.length === 0) return ''

    // Fill/refresh the LOCAL vector cache for these candidates in the background
    // (bounded + skips unchanged text) so the semantic boost improves over the
    // next turns. Fire-and-forget — never blocks this synchronous path.
    if (useEmbeddings) {
      const missing = eligible
        .filter((n) => !vecByKey?.has(`kg:${n.id}`))
        .map((n) => ({ key: `kg:${n.id}`, scope: n.scope, text: `${n.name} ${n.summary ?? ''}`.trim() }))
      if (missing.length > 0) void this.embeddings!.cacheVectors(missing)
    }

    // Take the top seeds, then a light 1-hop expansion so relations (not just
    // isolated facts) come through — bounded + privacy-filtered.
    const chosen = new Map<string, KgNode>()
    for (const { n } of scored.slice(0, 14)) chosen.set(n.id, n)
    for (const { n } of scored.slice(0, 5)) {
      const hood = this.store.neighborhood(n.id, 1, allowPrivate)
      for (const nb of hood.nodes) {
        if (chosen.size >= 24) break
        if (!CONTEXT_TYPES.has(nb.type)) continue
        if (isSensitive(nb) || dupedByIdentity(nb)) continue
        if (!chosen.has(nb.id)) chosen.set(nb.id, nb)
      }
    }

    // EXTERNAL surfaces only: split the chosen set into query-RELEVANT hits
    // and salient BACKGROUND, so the model can tell a filler from an answer.
    // The injected block deliberately keeps NO relevance floor (it wants
    // salient fillers), so without the split a high-mention but unrelated node
    // read exactly like a query-matched one. Owner surfaces keep the old
    // single-list render — the floor/split is an external-surface guard, not
    // an owner recall change. With no query there is nothing to match against,
    // so everything stays one list.
    let background: KgNode[] | undefined
    let relevant = [...chosen.values()]
    if (!allowPrivate && query.trim()) {
      const tokens = kgQueryTokens(query)
      const rel: KgNode[] = []
      const bg: KgNode[] = []
      for (const n of chosen.values()) {
        if (isRelevantHit(n, tokens, queryVector, vecByKey, query)) rel.push(n)
        else bg.push(n)
      }
      if (bg.length > 0) {
        relevant = rel
        background = bg
      }
    }

    return this.render(relevant, background)
  }

  /** Deterministic, budget-capped markdown grouped by type. */
  private render(nodes: KgNode[], background?: KgNode[]): string {
    // Split learned user preferences/strategies out of generic facts so the
    // agent clearly sees HOW THE USER LIKES TO WORK and can adapt (JARVIS-like).
    const isUserPattern = (n: KgNode): boolean => n.type === 'fact' && n.props?.userPattern === true
    const isInterest = (n: KgNode): boolean => n.type === 'topic' && n.props?.interest === true

    const groups: Array<{ label: string; match: (n: KgNode) => boolean }> = [
      { label: 'How you like to work (preferences)', match: isUserPattern },
      { label: 'Your interests', match: isInterest },
      { label: 'People', match: (n) => n.type === 'person' },
      { label: 'Projects', match: (n) => n.type === 'project' },
      { label: 'Organizations', match: (n) => n.type === 'organization' },
      { label: 'Recent decisions', match: (n) => n.type === 'decision' },
      { label: 'Facts you know', match: (n) => n.type === 'fact' && !isUserPattern(n) },
      { label: 'Topics', match: (n) => n.type === 'topic' && !isInterest(n) },
      { label: 'Events', match: (n) => n.type === 'event' }
    ]
    const header = '## Knowledge graph (what you know across sessions)'
    const lines: string[] = [header]
    let used = tokenService.countText(header)

    // With a background set (external surfaces only — see contextFor), label
    // the two halves explicitly: the first list answered THIS turn's query,
    // the second is salient context that did not match it. Without a
    // background set the output is byte-identical to the old single list.
    const hasBackground = !!background && background.length > 0
    if (hasBackground && nodes.length > 0) {
      const label = 'Relevant to this turn:'
      lines.push(label)
      used += tokenService.countText(label)
    }
    const first = this.appendGroups(nodes, groups, lines, used)
    used = first.used
    if (hasBackground && !first.exhausted) {
      const label = 'Salient background (not query-matched):'
      const labelCost = tokenService.countText(label)
      if (used + labelCost <= CONTEXT_TOKEN_BUDGET) {
        lines.push(label)
        used += labelCost
        used = this.appendGroups(background as KgNode[], groups, lines, used).used
      }
    }

    return lines.length > 1 ? lines.join('\n') : ''
  }

  /**
   * Append the type-grouped lines for one node set, honouring the shared
   * {@link CONTEXT_TOKEN_BUDGET}. `exhausted` is true when the budget ran out
   * mid-list (the caller then skips any further section). Each entry carries
   * its evidence fragments (`conf 0.65`, `stale 18d`, `×4` — see
   * {@link evidenceParts}) so the agent can weigh and cite what it recalls;
   * the fragments carry no quoted text, so they are safe on external surfaces
   * where provenance sources stay suppressed. Summaries are shortened to 60
   * chars when evidence fragments are appended, keeping the block inside its
   * 800-token budget; entries with no evidence signal render exactly as
   * before.
   */
  private appendGroups(
    nodes: KgNode[],
    groups: Array<{ label: string; match: (n: KgNode) => boolean }>,
    lines: string[],
    used: number
  ): { used: number; exhausted: boolean } {
    for (const g of groups) {
      const items = nodes
        .filter((n) => g.match(n))
        .sort((a, b) => b.mentionCount - a.mentionCount)
      if (items.length === 0) continue
      const rendered: string[] = []
      for (const n of items) {
        const parts = evidenceParts(n)
        let entry = n.name
        if (n.summary && n.summary.length <= 90) {
          const summary =
            parts.length > 0 && n.summary.length > 60 ? `${n.summary.slice(0, 59)}…` : n.summary
          entry = `${n.name} (${summary})`
        }
        if (parts.length > 0) entry += ` (${parts.join(' · ')})`
        rendered.push(entry)
      }
      const line = `${g.label}: ${rendered.join('; ')}.`
      const cost = tokenService.countText(line)
      if (used + cost > CONTEXT_TOKEN_BUDGET) {
        // Truncate this group to fit the remaining token budget, then stop.
        const remaining = CONTEXT_TOKEN_BUDGET - used - tokenService.countText(`${g.label}: .`)
        if (remaining > 8) lines.push(`${g.label}: ${truncateList(rendered, remaining)}.`)
        return { used, exhausted: true }
      }
      lines.push(line)
      used += cost
    }
    return { used, exhausted: false }
  }
  /**
   * Tear down everything the proxy learned about a scope (`whatsapp#<jid>`) and
   * any other scope exactly matching this string. Keeps history — nodes are
   * marked invalidated, not deleted. Returns the node count invalidated.
   */
  forgetScope(scope: string): number {
    if (!this.store) return 0
    const s = (scope ?? '').trim()
    if (!s) return 0
    try {
      // The sweep is part of the persistence contract (optional, so a minimal
      // double may omit it — in which case there is nothing to forget).
      if (typeof this.store.invalidateScope === 'function') {
        return this.store.invalidateScope(s)
      }
      log.warn('forgetScope: the knowledge store does not support scope invalidation', { scope: s })
      return 0
    } catch (err) {
      log.warn('forgetScope failed', { scope, err: err instanceof Error ? err.message : String(err) })
      return 0
    }
  }
}

function uniq(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))]
}

/**
 * The ONE ranking function both retrieval paths share — the per-turn injected
 * block ({@link KnowledgeService.contextFor}) and the agent's on-demand RAG
 * ({@link KnowledgeService.searchSemantic}).
 *
 * Shared deliberately: when the pinned block and the searchable index disagree
 * about what is "most relevant", the agent gets a different answer depending on
 * how it asked, which is exactly the kind of inconsistency that makes recall feel
 * unreliable. Score terms:
 *   • lexical  — query token hits on name/summary (dominant signal)
 *   • salience — mentionCount + confidence (how established the node is)
 *   • recency  — ~2-week linear decay
 *   • pattern  — learned preferences/interests, which describe HOW to work
 *   • semantic — cosine(query, node) when a LOCAL vector is available
 */
export function rankNodes(
  nodes: KgNode[],
  query: string,
  queryVector?: Float32Array,
  vecByKey?: Map<string, Float32Array> | null
): Array<{ n: KgNode; score: number }> {
  // Delegates to the ONE normalized scorer (`fuse.ts`). The previous inline
  // formula summed incommensurate raw magnitudes — lexical ≤48, cosine ≤12,
  // recency ≤3, and `mentionCount` UNBOUNDED — so a node mentioned 200 times
  // scored 200 and no amount of relevance, semantic similarity or confidence
  // could outrank sheer repetition. Signals are now each normalized to [0,1] and
  // weighted, so importance is decided by the weights alone.
  //
  // `userPattern`/`interest` is no longer a flat +5 bonus. Those nodes are
  // long-lived by half-life (see `halfLifeDaysFor`), so they now hold their
  // recency score for months instead of being force-boosted past more relevant
  // matches — the same intent, expressed through a signal rather than a thumb on
  // the scale.
  // A KgNode already satisfies FusableItem (name/summary/type/props/confidence/
  // mentionCount/verifiedAt/updatedAt), so it is passed through with a
  // back-reference rather than being copied and looked up again.
  // `pattern` (userPattern/interest) is carried as its own normalized signal in
  // fuse.ts rather than the old flat +5 bonus, so a learned preference is still
  // pinned but can no longer outrank a genuinely relevant match.
  const items = nodes.map((n) => ({ ...n, node: n }))
  const ranked = rankFused(items, query, (item) => {
    if (!vecByKey || !queryVector) return undefined
    const vec = vecByKey.get(`kg:${item.node.id}`)
    return vec ? cosine(queryVector, vec) : undefined
  })
  // Project back to the historical `{ n, score }` shape so every existing caller
  // (contextFor, searchSemantic, tests) is unaffected by the internals changing.
  return ranked.map((r) => ({ n: r.item.node, score: r.score }))
}

/**
 * Does a node TRULY match the query — a lexical token hit on its name/summary,
 * or (when a query + node vector are both present) a semantic similarity at or
 * above {@link SEMANTIC_MATCH_FLOOR}? This is the gate {@link KnowledgeService.searchSemantic}
 * applies AFTER ranking so only real matches are returned, never salient-but-
 * unrelated pool fillers. Exported for direct unit testing.
 *
 * Multi-token queries need a STRONGER signal than one shared word: either the
 * whole query as a phrase, 2+ distinct token hits, or the cosine floor. A big
 * graph holds thousands of nodes, and any single common token ("project",
 * "voice", "model") matches hundreds of them — letting one token admit a node
 * is exactly how unrelated fillers crowded out the close, meaningful matches.
 * Single-token queries keep the old behavior (one hit is all there is).
 */
export function isRelevantHit(
  n: KgNode,
  tokens: string[],
  queryVector?: Float32Array,
  vecByKey?: Map<string, Float32Array> | null,
  query?: string
): boolean {
  const hay = `${n.name} ${n.summary ?? ''}`.toLowerCase()
  if (tokens.length <= 1) {
    if (tokens.some((t) => hay.includes(t))) return true
  } else {
    const q = (query ?? '').trim().toLowerCase()
    // The whole query as a contiguous phrase is the strongest lexical signal.
    if (q.length > 0 && hay.includes(q)) return true
    let hits = 0
    for (const t of tokens) {
      if (hay.includes(t) && ++hits >= 2) return true
    }
  }
  if (queryVector && vecByKey) {
    const vec = vecByKey.get(`kg:${n.id}`)
    if (vec && cosine(queryVector, vec) >= SEMANTIC_MATCH_FLOOR) return true
  }
  return false
}

/**
 * A node's relevance TO THE QUERY in [0,1]: the greater of its lexical token
 * overlap and (when a vector is present) its cosine similarity.
 *
 * This is the number a cross-store ranker needs — how well this node answers the
 * query — as opposed to the fused score (which folds in salience/recency and is
 * what let frequency masquerade as relevance). It only runs on nodes that
 * already passed {@link isRelevantHit}, so it is always > 0.
 */
export function queryRelevance(
  n: KgNode,
  query: string,
  queryVector?: Float32Array,
  vecByKey?: Map<string, Float32Array> | null
): number {
  const lex = lexicalScore(n.name, n.summary, query)
  let sem = 0
  if (queryVector && vecByKey) {
    const vec = vecByKey.get(`kg:${n.id}`)
    if (vec) sem = Math.max(0, cosine(queryVector, vec))
  }
  return Math.max(lex, sem)
}

/** Owner-private, secret-flagged nodes never enter the prompt block. */
function isSensitive(n: KgNode): boolean {
  return n.props?.sensitive === true
}

/**
 * Nodes already injected by IdentityService (the owner person node and the
 * durable-memory mirror facts). Excluding them here removes the biggest
 * knowledge/identity overlap — the same owner + "things to remember" were being
 * pinned by both blocks every turn.
 */
function dupedByIdentity(n: KgNode): boolean {
  return n.props?.owner === true || n.props?.memoryId !== undefined
}

/** Greedily join list items while staying within a TOKEN budget. */
function truncateList(items: string[], tokenBudget: number): string {
  const out: string[] = []
  let used = 0
  for (const it of items) {
    const cost = tokenService.countText(`${it}; `)
    if (used + cost > tokenBudget) break
    out.push(it)
    used += cost
  }
  return out.join('; ')
}

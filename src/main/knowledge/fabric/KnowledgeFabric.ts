import { createLogger } from '@shared/logger'
import { OWNER_WORKSPACE_IDS, isWorkspaceId } from '@shared/types'
import type { KgNode } from '@shared/ipc'
import type { KnowledgeFabricSettings } from '@shared/settings'
import type {
  FabricBackend,
  FabricBackendStatus,
  FabricHit,
  FabricRetrieveOptions,
  FabricRetrieveResult,
  GraphInsertOutcome,
  IEmbeddingService,
  IKnowledgeFabric,
  IKnowledgeService,
  ILightRagBackend,
  IQdrantBackend,
  IngestDoc,
  KgSearchHit,
  KnowledgeFabricStatus,
  VectorIndexOutcome
} from '../../contracts'
import { evidenceParts } from '../evidence'
import { encodeSparse } from './sparse'
import { embedQueryWithin, QUERY_EMBED_DEADLINE_MS } from '../../memory/embedding/embedWithin'

const log = createLogger('kg:fabric')

/** Reciprocal-Rank-Fusion constant. 60 is the value from the original RRF paper
 *  and Qdrant's own default — it damps the tail so a rank-1 hit dominates without
 *  a rank-8 hit being worthless. */
const RRF_K = 60

/** Owner cross-workspace scope prefix (per-contact WhatsApp knowledge the owner
 *  may recall) — mirrors KnowledgeService.OWNER_EXTERNAL_RECALL_PREFIXES. */
const OWNER_EXTERNAL_PREFIXES = ['whatsapp#']

function uniq(xs: Array<string | undefined>): string[] {
  return [...new Set(xs.filter((x): x is string => !!x))]
}

/** Outcome of the (bounded) LightRAG synthesis leg. `timeout` = exceeded the
 *  budget; `skipped` = deliberately not run (an external, non-owner surface). */
type GraphLegResult = { answer: string; status: 'consulted' | 'unavailable' | 'timeout' | 'skipped' }

/**
 * THE KNOWLEDGE FABRIC — the orchestrator behind the Knowledge Gateway that
 * realizes the LightRAG + Qdrant + SQLite architecture:
 *
 *     ingest(doc) ─┬─► Qdrant   (dense bge-small + sparse hashed-BM25)
 *                  ├─► LightRAG (graph entities + relationships)
 *                  └─► SQLite   (already written by KnowledgeExtractor)
 *
 *     retrieve(q) ─┬─► SQLite  searchSemanticScored  ─┐
 *                  ├─► Qdrant  hybrid RRF            ─┼─► RRF fuse ─► FabricHit[]
 *                  └─► LightRAG graph query          ─┘   (+ graph answer)
 *
 * Every hit carries its datetime / session / workspace / provenance so the answer
 * the agent gets is grounded and auditable — the "structure the data so recall is
 * meaningful" requirement. The fabric is failure-safe end to end: a disabled or
 * unreachable Qdrant/LightRAG simply drops out of the fusion and the SQLite graph
 * answers alone, so the gateway door never dead-ends.
 */
export class KnowledgeFabric implements IKnowledgeFabric {
  constructor(
    private readonly cfg: () => KnowledgeFabricSettings,
    private readonly qdrant: IQdrantBackend | null,
    private readonly lightrag: ILightRagBackend | null,
    private readonly embeddings: IEmbeddingService | null,
    private readonly knowledge: IKnowledgeService | null
  ) {}

  enabled(): boolean {
    try {
      return this.cfg().enabled === true
    } catch (err) {
      log.debug('fabric enabled config read failed', err)
      return false
    }
  }

  /** The vector leg can run: fabric on, a Qdrant URL configured, and semantic
   *  recall (the local embedder) switched on. */
  vectorIngestEnabled(): boolean {
    if (!this.enabled() || !this.qdrant || !this.embeddings) return false
    try {
      if (!this.cfg().qdrant.url?.trim()) return false
      return this.embeddings.enabled()
    } catch (err) {
      log.debug('fabric vectorIngestEnabled config read failed', err)
      return false
    }
  }

  /** The graph leg can run: fabric on, LightRAG present, graph ingest on. The
   *  COSTLY leg (it runs on the owner's LLM) — Qdrant vectors are unaffected. */
  graphIngestEnabled(): boolean {
    if (!this.enabled() || !this.lightrag) return false
    try {
      return this.cfg().lightrag.ingest !== false
    } catch (err) {
      log.debug('fabric graphIngestEnabled config read failed', err)
      return false
    }
  }

  // ── ingest legs (driven by KnowledgeFabricIngestor) ─────────────────────────

  /**
   * Embed ALL texts through the local embedder (BACKGROUND priority — it yields
   * to any interactive query) and upsert them into Qdrant in bounded batches.
   * Returns a classified outcome so the ingestor advances its vector cursor only
   * when the content actually landed. Never throws.
   */
  async indexVectors(docs: IngestDoc[]): Promise<VectorIndexOutcome> {
    if (!this.vectorIngestEnabled() || !this.qdrant || !this.embeddings) return { status: 'disabled' }
    const items = docs
      .map((doc) => ({ doc, text: (doc.text ?? '').trim() }))
      .filter((d) => d.doc.id && d.text.length > 0)
    if (items.length === 0) return { status: 'indexed', count: 0 }
    try {
      if (!(await this.qdrant.ensureReady())) {
        return { status: 'unavailable', reason: this.qdrant.status?.().lastError ?? 'Qdrant is not reachable' }
      }
      const vecs = await this.embeddings.embed(
        items.map((i) => i.text),
        { priority: 'background' }
      )
      if (!vecs || vecs.length !== items.length) {
        const s = this.embeddings.status?.()
        return { status: 'unavailable', reason: s?.lastError ?? 'the local embedder is unavailable' }
      }
      const points = items.flatMap((it, i) => {
        const dense = vecs[i]
        return dense ? [{ doc: it.doc, dense, sparse: encodeSparse(it.text) }] : []
      })
      const res = await this.qdrant.upsert(points)
      if (res && res.ok === false) return { status: 'unavailable', reason: res.reason ?? 'Qdrant upsert failed' }
      return { status: 'indexed', count: points.length }
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Graph-ingest one doc into LightRAG, classified. Never throws. */
  async insertGraph(doc: IngestDoc): Promise<GraphInsertOutcome> {
    if (!this.graphIngestEnabled() || !this.lightrag) return { status: 'disabled' }
    const text = (doc.text ?? '').trim()
    if (!doc.id || !text) return { status: 'rejected', reason: 'empty document' }
    try {
      const outcome = await this.lightrag.insert(doc)
      // A legacy backend resolving `void` succeeded (it threw on failure).
      return outcome ?? { status: 'inserted' }
    } catch (err) {
      return { status: 'unavailable', reason: err instanceof Error ? err.message : String(err) }
    }
  }

  status(): KnowledgeFabricStatus {
    const off: FabricBackendStatus = { configured: false, state: 'off' }
    return {
      enabled: this.enabled(),
      qdrant: this.qdrant?.status?.() ?? off,
      lightrag: this.lightrag?.status?.() ?? off,
      ...(this.embeddings?.status ? { embeddings: this.embeddings.status() } : {})
    }
  }

  // ── retrieve (fuse all three backends) ──────────────────────────────────────
  async retrieve(query: string, opts: FabricRetrieveOptions = {}): Promise<FabricRetrieveResult> {
    const q = (query ?? '').trim()
    const limit = Math.max(1, Math.min(30, Math.floor(opts.limit ?? 8)))
    if (!q) return { query: q, hits: [], consulted: [], unavailable: [] }

    const owner = opts.allowPrivate === true
    const scopes = owner ? uniq(['global', ...OWNER_WORKSPACE_IDS]) : uniq([opts.workspace, opts.scope])
    const scopePrefixes = owner ? OWNER_EXTERNAL_PREFIXES : []
    const types = opts.types && opts.types.length > 0 ? opts.types : undefined

    const consulted: FabricBackend[] = []
    const unavailable: FabricBackend[] = []

    // Embed the query ONCE (dense) + encode sparse ONCE; reused by the vector leg.
    // INTERACTIVE priority with a hard deadline: an indexing backlog or a cold
    // model must not stall the agent's lookup — sparse + SQLite still answer.
    const dense = await embedQueryWithin(this.embeddings, q, QUERY_EMBED_DEADLINE_MS)
    const sparse = encodeSparse(q)

    // LightRAG's graph store is NOT scope-partitioned (it builds one graph over
    // everything ingested), so its synthesized answer could fold owner knowledge
    // into a reply on an EXTERNAL surface. Run the graph leg for OWNER surfaces
    // ONLY; an external surface stays confined to the scope-gated SQLite + Qdrant
    // legs. This mirrors the owner/external boundary every other recall path uses.
    // The SQLite + Qdrant legs are millisecond-fast; the LightRAG leg does an LLM
    // SYNTHESIS through the bridge (the owner's connected model), which can be
    // slower than the ReAct tool timeout for a high-reasoning model. So BOUND it:
    // the structured, ranked evidence (the primary value) always returns fast, and
    // the graph synthesis is folded in only if it lands within the budget —
    // otherwise it is reported as skipped rather than dragging the whole query into
    // the 30s tool timeout (the reported `knowledge query timed out` failure).
    const graphPromise: Promise<GraphLegResult> = owner
      ? withTimeout(this.graphLeg(q), this.graphBudgetMs(), { answer: '', status: 'timeout' })
      : Promise.resolve<GraphLegResult>({ answer: '', status: 'skipped' })

    const [sqliteHits, vectorHits, graph] = await Promise.all([
      this.sqliteLeg(q, limit, opts, consulted, unavailable),
      this.vectorLeg({ dense, sparse, limit, scopes, scopePrefixes, types, allowPrivate: owner }, consulted, unavailable),
      graphPromise
    ])
    if (graph.status === 'consulted') consulted.push('graphrag')
    else if (graph.status !== 'skipped') unavailable.push('graphrag')

    // RRF-fuse the two RANKED point lists (SQLite + Qdrant). LightRAG contributes a
    // synthesized ANSWER rather than points, so it is surfaced separately.
    const hits = rrfFuse([sqliteHits, vectorHits], limit)
    return { query: q, hits, answer: graph.answer || undefined, consulted, unavailable }
  }

  private async sqliteLeg(
    q: string,
    limit: number,
    opts: FabricRetrieveOptions,
    consulted: FabricBackend[],
    unavailable: FabricBackend[]
  ): Promise<FabricHit[]> {
    const svc = this.knowledge
    if (!svc || typeof svc.searchSemanticScored !== 'function') {
      unavailable.push('sqlite')
      return []
    }
    try {
      const hits = await svc.searchSemanticScored(q, {
        limit,
        allowPrivate: opts.allowPrivate === true,
        ...(opts.workspace ? { workspace: opts.workspace } : {}),
        ...(opts.scope ? { scope: opts.scope } : {}),
        ...(opts.types && opts.types.length > 0 ? { types: opts.types } : {})
      })
      consulted.push('sqlite')
      return hits.map(sqliteHitToFabric)
    } catch (err) {
      log.debug('fabric sqlite leg failed', err)
      unavailable.push('sqlite')
      return []
    }
  }

  private async vectorLeg(
    args: {
      dense?: Float32Array
      sparse: { indices: number[]; values: number[] }
      limit: number
      scopes: string[]
      scopePrefixes: string[]
      types?: string[]
      allowPrivate: boolean
    },
    consulted: FabricBackend[],
    unavailable: FabricBackend[]
  ): Promise<FabricHit[]> {
    if (!this.qdrant) {
      unavailable.push('vector')
      return []
    }
    try {
      const hits = await this.qdrant.search({
        ...(args.dense ? { dense: args.dense } : {}),
        sparse: args.sparse,
        limit: args.limit,
        scopes: args.scopes,
        scopePrefixes: args.scopePrefixes,
        ...(args.types ? { types: args.types } : {}),
        allowPrivate: args.allowPrivate
      })
      if (this.qdrant.available()) consulted.push('vector')
      else unavailable.push('vector')
      return hits
    } catch (err) {
      log.debug('fabric vector leg failed', err)
      unavailable.push('vector')
      return []
    }
  }

  /** LightRAG synthesis leg. Returns a STATUS instead of mutating the shared
   *  arrays, so `retrieve` can decide consulted/unavailable AFTER bounding it
   *  with a timeout (a late-resolving leg must not mutate arrays already used). */
  private async graphLeg(q: string): Promise<GraphLegResult> {
    if (!this.lightrag) return { answer: '', status: 'unavailable' }
    try {
      const res = await this.lightrag.query(q)
      return { answer: res.answer, status: this.lightrag.available() ? 'consulted' : 'unavailable' }
    } catch (err) {
      log.debug('fabric graph leg failed', err)
      return { answer: '', status: 'unavailable' }
    }
  }

  /** Budget for the LightRAG synthesis leg: the configured query timeout + a
   *  small margin, so `retrieve` always resolves BELOW the ReAct tool timeout. */
  private graphBudgetMs(): number {
    try {
      return Math.max(2_000, (this.cfg().lightrag.queryTimeoutMs ?? 20_000) + 2_000)
    } catch (err) {
      log.debug('fabric graphBudgetMs config read failed', err)
      return 22_000
    }
  }

  dispose(): void {
    this.qdrant?.dispose()
    this.lightrag?.dispose()
  }
}

/**
 * Resolve `p`, or `fallback` if it doesn't settle within `ms` (never rejects).
 * Bounds the slow LightRAG synthesis so the structured recall it accompanies is
 * never held hostage to an LLM call that outlives the ReAct tool timeout.
 */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(fallback)
      }
    }, ms)
    p.then(
      (v) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(v)
        }
      },
      () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(fallback)
        }
      }
    )
  })
}

/** Map one SQLite knowledge hit to the normalized fabric hit shape. */
function sqliteHitToFabric(h: KgSearchHit): FabricHit {
  const n: KgNode = h.node
  const base = (n.scope ?? '').split('#')[0]
  const workspace = isWorkspaceId(base) ? (base) : undefined
  const prov = evidenceParts(n).join(' · ')
  return {
    id: n.id,
    title: n.name,
    ...(n.summary ? { snippet: n.summary } : {}),
    backend: 'sqlite',
    score: Math.max(0, Math.min(1, h.relevance)),
    type: n.type,
    ...(workspace ? { workspace } : {}),
    scope: n.scope,
    when: n.verifiedAt ?? n.updatedAt,
    ...(prov ? { provenance: prov } : {})
  }
}

/** Dedup key across backends: the stable id (KG-mirrored docs share the node id),
 *  falling back to a normalized title for docs with no SQLite counterpart. */
function dedupKey(hit: FabricHit): string {
  if (hit.id) return `id:${hit.id}`
  return `t:${(hit.title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`
}

/**
 * Fuse ranked per-backend lists with Reciprocal Rank Fusion. RRF ranks by
 * POSITION, not raw score, so a cosine (Qdrant) and a lexical-overlap relevance
 * (SQLite) — which live on different scales — combine without one drowning the
 * other. A doc present in BOTH lists accrues both contributions (corroboration),
 * and the richer copy (higher raw score / more fields) is kept for rendering.
 */
function rrfFuse(lists: FabricHit[][], limit: number): FabricHit[] {
  const byKey = new Map<string, { hit: FabricHit; rrf: number; backends: Set<FabricBackend> }>()
  for (const list of lists) {
    list.forEach((hit, i) => {
      const key = dedupKey(hit)
      const inc = 1 / (RRF_K + i + 1)
      const cur = byKey.get(key)
      if (cur) {
        cur.rrf += inc
        cur.backends.add(hit.backend)
        // Keep whichever copy has the higher raw relevance for the rendered fields.
        if ((hit.score ?? 0) > (cur.hit.score ?? 0)) cur.hit = { ...hit }
      } else {
        byKey.set(key, { hit: { ...hit }, rrf: inc, backends: new Set([hit.backend]) })
      }
    })
  }
  const arr = [...byKey.values()]
  if (arr.length === 0) return []
  const max = Math.max(...arr.map((a) => a.rrf), 1e-9)
  arr.sort((a, b) => b.rrf - a.rrf)
  // Report the fused, normalized relevance in [0,1] so it is comparable to the
  // gateway's other scores. `backends.size > 1` is corroboration (two independent
  // stores agreed); we fold it into a small boost rather than a new field.
  return arr.slice(0, limit).map(({ hit, rrf, backends }) => {
    const corroboration = backends.size > 1 ? 1.1 : 1
    return { ...hit, score: Math.max(0, Math.min(1, (rrf / max) * corroboration)) }
  })
}

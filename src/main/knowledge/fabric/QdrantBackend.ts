import { createHash } from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { KnowledgeFabricSettings } from '@shared/settings'
import type { FabricBackendStatus, FabricHit, FabricSparseVector, IQdrantBackend, IngestDoc } from '../../contracts'
import { report } from '../../core/ErrorReporter'
import { assertPublicHost, createPinnedFetch } from '../../security/SafeFetch'

const log = createLogger('kg:qdrant')

/** Named vectors on each point: one DENSE (semantic) + one SPARSE (lexical). */
const DENSE = 'dense'
const SPARSE = 'sparse'

/** Snippet length stored in the payload (enough to render, not the whole doc). */
const SNIPPET_CHARS = 1000

/**
 * The SLICE of the `@qdrant/js-client-rest` surface this backend uses. Declared
 * locally so the module is loaded via a NON-LITERAL dynamic import — which keeps
 * both `tsc --noEmit` and the electron-vite main build green whether or not the
 * package is installed yet (it is an OPTIONAL runtime dependency, pulled in by
 * `npm run setup:knowledge-fabric`). When absent, {@link QdrantBackend} simply
 * reports itself unavailable and the fabric falls back to the SQLite graph.
 */
interface QdrantPoint {
  id: string | number
  score?: number
  payload?: Record<string, unknown> | null
}
interface QdrantQueryResponse {
  points?: QdrantPoint[]
}
interface QdrantCollectionInfo {
  points_count?: number | null
  config?: { params?: { vectors?: unknown } }
}
interface QdrantClientLike {
  getCollections(): Promise<{ collections?: Array<{ name: string }> }>
  getCollection?(name: string): Promise<QdrantCollectionInfo>
  createCollection(name: string, cfg: Record<string, unknown>): Promise<unknown>
  createPayloadIndex?(name: string, cfg: Record<string, unknown>): Promise<unknown>
  upsert(name: string, body: Record<string, unknown>): Promise<unknown>
  query(name: string, body: Record<string, unknown>): Promise<QdrantQueryResponse>
  delete(name: string, body: Record<string, unknown>): Promise<unknown>
}

/** Points per upsert request (bounds the request body at ~1–2 MB). */
const UPSERT_BATCH = 64
/** Reconnect spacing after a failed connect: 10s, 20s, 40s … 5 min. */
const RECONNECT_BASE_MS = 10_000
const RECONNECT_MAX_MS = 5 * 60_000

/** The dense vector size a collection was created with, when it can be read. */
function denseSizeOf(info: QdrantCollectionInfo | undefined): number | undefined {
  const vectors = info?.config?.params?.vectors as Record<string, { size?: unknown }> | { size?: unknown } | undefined
  if (!vectors || typeof vectors !== 'object') return undefined
  const named = (vectors as Record<string, { size?: unknown }>)[DENSE]
  const size = named?.size ?? (vectors as { size?: unknown }).size
  return typeof size === 'number' ? size : undefined
}

/** Loopback host predicate — the same rule McpService applies to local servers. */
function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
}

/**
 * A Qdrant point id must be an unsigned integer or a UUID — our doc ids are
 * arbitrary strings (`msg:123`, a KG uuid, `doc:/abs/path`). Map deterministically
 * to a UUID-shaped id (SHA-1 → 8-4-4-4-12) so the SAME doc always upserts to the
 * SAME point (idempotent re-ingest), and keep the original in `payload.docId`.
 */
function pointId(id: string): string {
  const hex = createHash('sha1').update(id).digest('hex') // 40 hex chars
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * QDRANT hybrid-vector backend for the knowledge fabric.
 *
 * Stores one point per knowledge document with BOTH a dense vector (Codexa's
 * local bge-small embedding — semantic) and a sparse vector (the offline hashed
 * BM25 encoder — lexical), plus a rich payload (workspace / scope / session /
 * type / timestamps / provenance / owner-private flag) so a hit can be scope-
 * filtered and rendered WITH its datetime + origin. Retrieval fuses the two with
 * Qdrant's server-side Reciprocal Rank Fusion (Query API, ≥ v1.10).
 *
 * Purely LOCAL: the default endpoint is loopback (127.0.0.1:6333); a non-loopback
 * URL is forced through the same https + public-address firewall as every other
 * outbound connection. Every method is failure-safe — an unreachable server, a
 * missing client package, or a query error degrades to empty/no-op and fires the
 * one-time `knowledge.fabric_unavailable` diagnostic, so the fabric transparently
 * falls back to the SQLite graph and the agent is never broken by it.
 */
export class QdrantBackend implements IQdrantBackend {
  private client: QdrantClientLike | null = null
  /** Fingerprint of url|apiKey|collection|embedDim used to build `this.client`. */
  private clientConfigKey = ''
  private ready = false
  private readyPromise: Promise<boolean> | null = null
  private notified = false
  private lastError: string | undefined
  private reconnectDelayMs = 0
  private nextConnectAt = 0
  /** Set when the existing collection's dense size differs from `embedDim`:
   *  writes would all fail, so the vector leg is held off with a clear reason. */
  private dimMismatch: string | undefined
  private upserted = 0

  constructor(
    private readonly cfg: () => KnowledgeFabricSettings,
    private readonly now: () => number = Date.now
  ) {}

  private configFingerprint(conf: KnowledgeFabricSettings): string {
    return [
      conf.enabled ? '1' : '0',
      conf.qdrant.url?.trim() ?? '',
      conf.qdrant.apiKey ?? '',
      conf.qdrant.collection ?? '',
      String(conf.embedDim ?? '')
    ].join('\0')
  }

  private invalidateIfConfigChanged(): KnowledgeFabricSettings | null {
    let conf: KnowledgeFabricSettings
    try {
      conf = this.cfg()
    } catch (err) {
      log.debug('qdrant config read failed', err)
      return null
    }
    const key = this.configFingerprint(conf)
    if (this.clientConfigKey && key !== this.clientConfigKey) {
      log.info('qdrant configuration changed — invalidating cached client')
      this.client = null
      this.ready = false
      this.dimMismatch = undefined
      this.lastError = undefined
      this.reconnectDelayMs = 0
      this.nextConnectAt = 0
      this.notified = false
      this.clientConfigKey = ''
    }
    return conf
  }

  available(): boolean {
    this.invalidateIfConfigChanged()
    return this.ready && !this.dimMismatch
  }

  status(): FabricBackendStatus {
    const conf = this.invalidateIfConfigChanged()
    const configured = !!conf?.enabled && !!conf.qdrant.url?.trim()
    const t = this.now()
    let state: FabricBackendStatus['state']
    if (!configured) state = 'off'
    else if (this.dimMismatch) state = 'unavailable'
    else if (this.ready) state = 'ready'
    else if (this.readyPromise) state = 'connecting'
    else if (this.nextConnectAt > t) state = 'backoff'
    else if (this.lastError) state = 'unavailable'
    else state = 'off'
    const lastError = this.dimMismatch ?? this.lastError
    return {
      configured,
      state,
      detail: conf ? `${conf.qdrant.url} · ${conf.qdrant.collection}` : undefined,
      ...(lastError ? { lastError } : {}),
      ...(this.nextConnectAt > t ? { retryAt: this.nextConnectAt } : {}),
      extra: { upserted: this.upserted }
    }
  }

  async ensureReady(): Promise<boolean> {
    this.invalidateIfConfigChanged()
    if (this.ready) return !this.dimMismatch
    // Don't hammer an unreachable server: every ingest pass and every query
    // used to re-attempt the connect (and re-fire the toast path).
    if (this.now() < this.nextConnectAt) return false
    // Single-flight: concurrent ingests/queries on boot must share one connect.
    if (!this.readyPromise) this.readyPromise = this.connect().finally(() => (this.readyPromise = null))
    return this.readyPromise
  }

  private async connect(): Promise<boolean> {
    const conf = this.cfg()
    const url = conf.qdrant.url?.trim()
    if (!url) return false
    const cfgKey = this.configFingerprint(conf)
    try {
      const parsed = new URL(url)
      const loopback = isLoopback(parsed.hostname)
      if (!loopback) {
        // A remote Qdrant must be https AND resolve to a public address (the same
        // DNS-rebinding firewall SafeFetch/McpService use); loopback is trusted.
        if (parsed.protocol !== 'https:') throw new Error('non-loopback Qdrant url must be https')
        await assertPublicHost(parsed.hostname)
      }
      // `string`-typed (NOT a string literal) specifier ⇒ tsc types `import()` as
      // `any` and does not try to resolve the module, and the bundler leaves it as
      // a runtime import — so this compiles + builds even before the optional
      // `@qdrant/js-client-rest` package is installed.
      const spec: string = '@qdrant/js-client-rest'
      const mod = (await import(spec)) as {
        QdrantClient: new (o: {
          url: string
          apiKey?: string
          checkCompatibility?: boolean
          fetch?: typeof fetch
        }) => QdrantClientLike
      }
      // Pass a SafeFetch-backed pinned-DNS fetch so every subsequent Qdrant REST
      // request pins its socket to a validated public IP (closes DNS-rebinding TOCTOU).
      const pinnedFetch = createPinnedFetch({ allowLoopback: loopback })
      const client = new mod.QdrantClient({
        url,
        ...(conf.qdrant.apiKey ? { apiKey: conf.qdrant.apiKey } : {}),
        checkCompatibility: false,
        fetch: pinnedFetch
      })
      await this.ensureCollection(client, conf)
      this.client = client
      this.clientConfigKey = cfgKey
      this.ready = true
      if (this.lastError || this.notified) log.info('qdrant reachable again')
      this.lastError = undefined
      this.reconnectDelayMs = 0
      this.nextConnectAt = 0
      log.info('qdrant ready', { url, collection: conf.qdrant.collection })
      return !this.dimMismatch
    } catch (err) {
      this.ready = false
      this.client = null
      this.clientConfigKey = ''
      this.lastError = err instanceof Error ? err.message : String(err)
      this.reconnectDelayMs = Math.min(RECONNECT_MAX_MS, this.reconnectDelayMs > 0 ? this.reconnectDelayMs * 2 : RECONNECT_BASE_MS)
      this.nextConnectAt = this.now() + this.reconnectDelayMs
      this.noteUnavailable(err)
      return false
    }
  }

  private async ensureCollection(client: QdrantClientLike, conf: KnowledgeFabricSettings): Promise<void> {
    const name = conf.qdrant.collection
    const cols = await client.getCollections()
    const exists = (cols.collections ?? []).some((c) => c.name === name)
    this.dimMismatch = undefined
    if (exists) {
      // A collection created for a different embedder rejects every upsert with
      // a dimension error. Detect it once, up front, and say so clearly instead
      // of failing each write in the background forever.
      if (typeof client.getCollection === 'function') {
        try {
          const size = denseSizeOf(await client.getCollection(name))
          if (size !== undefined && size !== conf.embedDim) {
            this.dimMismatch =
              `Qdrant collection "${name}" stores ${size}-dim vectors but the local embedder produces ${conf.embedDim}. ` +
              'Point knowledgeFabric.qdrant.collection at a new collection name to re-index.'
            log.warn(this.dimMismatch)
          }
        } catch (err) {
          log.debug('qdrant collection info unavailable', err)
        }
      }
      await this.ensurePayloadIndexes(client, name)
      return
    }
    await client.createCollection(name, {
      // Named dense vector so a point can also carry the named sparse vector.
      vectors: { [DENSE]: { size: conf.embedDim, distance: 'Cosine' } },
      sparse_vectors: { [SPARSE]: {} }
    })
    log.info('qdrant collection created', { name, dim: conf.embedDim })
    await this.ensurePayloadIndexes(client, name)
  }

  /** Keyword indexes on the fields every query filters by, so filtered search
   *  stays fast as the collection grows. Idempotent; best-effort. */
  private async ensurePayloadIndexes(client: QdrantClientLike, name: string): Promise<void> {
    if (typeof client.createPayloadIndex !== 'function') return
    for (const field of ['scope', 'type', 'workspace']) {
      try {
        await client.createPayloadIndex(name, { field_name: field, field_schema: 'keyword', wait: false })
      } catch (err) {
        log.debug('qdrant payload index skipped', { field, err: err instanceof Error ? err.message : String(err) })
      }
    }
    try {
      await client.createPayloadIndex(name, { field_name: 'ownerPrivate', field_schema: 'bool', wait: false })
    } catch (err) {
      log.debug('qdrant payload index skipped', { field: 'ownerPrivate', err: err instanceof Error ? err.message : String(err) })
    }
  }

  async upsert(
    points: Array<{ doc: IngestDoc; dense: Float32Array; sparse: FabricSparseVector }>
  ): Promise<{ ok: boolean; reason?: string }> {
    if (points.length === 0) return { ok: true }
    if (!(await this.ensureReady()) || !this.client) {
      return { ok: false, reason: this.dimMismatch ?? this.lastError ?? 'Qdrant is not reachable' }
    }
    const conf = this.cfg()
    const bad = points.find((p) => p.dense.length !== conf.embedDim)
    if (bad) {
      return {
        ok: false,
        reason: `embedding has ${bad.dense.length} dimensions but knowledgeFabric.embedDim is ${conf.embedDim}`
      }
    }
    for (let i = 0; i < points.length; i += UPSERT_BATCH) {
      const slice = points.slice(i, i + UPSERT_BATCH)
      try {
        const body = {
          points: slice.map(({ doc, dense, sparse }) => ({
            id: pointId(doc.id),
            vector: {
              [DENSE]: Array.from(dense),
              ...(sparse && sparse.indices.length > 0
                ? { [SPARSE]: { indices: sparse.indices, values: sparse.values } }
                : {})
            },
            payload: buildPayload(doc)
          })),
          // Block until indexed so what was just ingested is immediately
          // searchable (read-your-writes); ingest runs off the ReAct loop.
          wait: true
        }
        await this.client.upsert(conf.qdrant.collection, body)
        this.upserted += slice.length
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        log.warn('qdrant upsert failed', reason)
        this.lastError = `upsert failed: ${reason}`
        // A connection-level failure means the server went away — re-probe.
        if (/ECONNREFUSED|fetch failed|socket|network|timeout/i.test(reason)) this.ready = false
        return { ok: false, reason: this.lastError }
      }
    }
    return { ok: true }
  }

  async search(opts: {
    dense?: Float32Array
    sparse?: FabricSparseVector
    limit: number
    scopes?: string[]
    scopePrefixes?: string[]
    types?: string[]
    allowPrivate?: boolean
  }): Promise<FabricHit[]> {
    if (!(await this.ensureReady()) || !this.client) return []
    const conf = this.cfg()
    const limit = Math.max(1, Math.min(50, opts.limit))
    const filter = buildFilter(opts)
    const denseVec = opts.dense && opts.dense.length > 0 ? opts.dense : null
    const sparseVec = opts.sparse && opts.sparse.indices.length > 0 ? opts.sparse : null
    if (!denseVec && !sparseVec) return []

    try {
      let body: Record<string, unknown>
      const over = Math.max(limit * 3, 30)
      if (denseVec && sparseVec) {
        // HYBRID: two prefetches (each scope-filtered) fused server-side by RRF.
        body = {
          prefetch: [
            { query: Array.from(denseVec), using: DENSE, limit: over, ...(filter ? { filter } : {}) },
            {
              query: { indices: sparseVec.indices, values: sparseVec.values },
              using: SPARSE,
              limit: over,
              ...(filter ? { filter } : {})
            }
          ],
          query: { fusion: 'rrf' },
          limit,
          with_payload: true,
          ...(filter ? { filter } : {})
        }
      } else if (denseVec) {
        body = { query: Array.from(denseVec), using: DENSE, limit, with_payload: true, ...(filter ? { filter } : {}) }
      } else if (sparseVec) {
        body = {
          query: { indices: sparseVec.indices, values: sparseVec.values },
          using: SPARSE,
          limit,
          with_payload: true,
          ...(filter ? { filter } : {})
        }
      } else {
        return []
      }
      const res = await this.client.query(conf.qdrant.collection, body)
      const pts = res.points ?? []
      if (pts.length === 0) return []
      // RRF / cosine scores are not on a fixed [0,1] scale, so normalize by the
      // top score in this batch — enough for the fabric to fuse across backends.
      const max = Math.max(...pts.map((p) => p.score ?? 0), 1e-9)
      return pts.map((p) => hitFromPoint(p, max))
    } catch (err) {
      log.warn('qdrant search failed', err)
      this.ready = false // force a fresh probe next call
      return []
    }
  }

  async delete(ids: string[]): Promise<void> {
    if (ids.length === 0) return
    if (!(await this.ensureReady()) || !this.client) return
    try {
      await this.client.delete(this.cfg().qdrant.collection, { points: ids.map(pointId) })
    } catch (err) {
      log.warn('qdrant delete failed', err)
    }
  }

  dispose(): void {
    this.ready = false
    this.client = null
  }

  private noteUnavailable(err: unknown): void {
    if (this.notified) {
      log.debug('qdrant still unavailable', err)
      return
    }
    this.notified = true
    report({
      code: 'knowledge.fabric_unavailable',
      source: 'knowledge',
      severity: 'warning',
      userMessage: 'The knowledge fabric’s Qdrant backend is unreachable — recall is using the built-in graph.',
      suggestedAction: 'Start a local Qdrant (see: npm run setup:knowledge-fabric) or disable knowledgeFabric.',
      error: err,
      recoverable: true,
      notify: true
    })
  }
}

/** Build the scope/privacy/type filter for a Qdrant query (undefined = none). */
function buildFilter(opts: {
  scopes?: string[]
  types?: string[]
  allowPrivate?: boolean
}): Record<string, unknown> | undefined {
  const must: Array<Record<string, unknown>> = []
  // Owner-private points are only visible to an owner surface. An external
  // surface (allowPrivate !== true) is confined to non-private points.
  if (opts.allowPrivate !== true) must.push({ key: 'ownerPrivate', match: { value: false } })
  // Exact scope membership (owner scopes, or the external surface's own scope).
  // NOTE: prefix scopes (`whatsapp#<jid>`) are intentionally NOT matched here —
  // Qdrant keyword `match` is exact; per-contact recall stays served by the
  // SQLite leg, so nothing leaks and nothing double-counts.
  if (opts.scopes && opts.scopes.length > 0) must.push({ key: 'scope', match: { any: opts.scopes } })
  if (opts.types && opts.types.length > 0) must.push({ key: 'type', match: { any: opts.types } })
  return must.length > 0 ? { must } : undefined
}

/** The payload stored alongside each point — everything a hit needs to render
 *  WITH its datetime, origin (workspace/session) and provenance, and to be
 *  scope/privacy filtered at query time. */
function buildPayload(doc: IngestDoc): Record<string, unknown> {
  const p: Record<string, unknown> = {
    docId: doc.id,
    title: doc.title ?? doc.id,
    text: (doc.text ?? '').slice(0, SNIPPET_CHARS),
    ownerPrivate: doc.ownerPrivate === true
  }
  if (doc.type) p.type = doc.type
  if (doc.workspace) p.workspace = doc.workspace
  if (doc.scope) p.scope = doc.scope
  if (doc.sessionId) p.sessionId = doc.sessionId
  if (typeof doc.createdAt === 'number') p.when = doc.createdAt
  if (typeof doc.verifiedAt === 'number') p.verifiedAt = doc.verifiedAt
  if (doc.provenance) p.provenance = doc.provenance
  return p
}

/** Map a Qdrant result point back to a normalized fabric hit. */
function hitFromPoint(p: QdrantPoint, max: number): FabricHit {
  const pl = (p.payload ?? {})
  const str = (k: string): string | undefined => (typeof pl[k] === 'string' ? (pl[k]) : undefined)
  const num = (k: string): number | undefined => (typeof pl[k] === 'number' ? (pl[k]) : undefined)
  const docId = str('docId') ?? String(p.id)
  return {
    id: docId,
    title: str('title') ?? docId,
    snippet: str('text'),
    backend: 'vector',
    score: Math.min(1, (p.score ?? 0) / max),
    type: str('type'),
    workspace: str('workspace') as FabricHit['workspace'],
    scope: str('scope'),
    sessionId: str('sessionId'),
    when: num('when') ?? num('verifiedAt'),
    provenance: str('provenance')
  }
}

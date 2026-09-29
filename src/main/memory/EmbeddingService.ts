import { createLogger } from '@shared/logger'
import type { EmbedOptions, EmbeddingPersistence, EmbeddingStatus, IEmbeddingService } from '../contracts'
import { LocalEmbedder, DEFAULT_EMBED_MODEL, type LocalEmbedderOptions } from './embedding/localEmbedder'
import { textHash } from './embedding/vectorMath'
import { report } from '../core/ErrorReporter'

const log = createLogger('memory:embeddings')

/** Max NEW vectors computed per {@link EmbeddingService.cacheVectors} call —
 *  bounds background embedding cost so filling the cache never stalls a turn. */
const MAX_CACHE_PER_CALL = 128

/**
 * Fully-OFFLINE semantic-recall service. Owns a lazily-spawned LOCAL embedding
 * model (never the chat provider, never the network beyond a one-time model
 * download) and a SQLite vector cache. It is inert unless BOTH a persistence
 * store is present AND semantic recall is enabled in settings — so by default,
 * and whenever the local model isn't installed, callers get empty results and
 * fall back to their existing lexical retrieval. Every method is failure-safe:
 * it returns null/empty rather than throwing, so the chat is never affected.
 *
 * Scheduling (priorities, deadlines, retries, the circuit breaker) lives in
 * {@link LocalEmbedder}; this layer adds the vector cache and the user-facing
 * diagnostics.
 */
export class EmbeddingService implements IEmbeddingService {
  private readonly model = DEFAULT_EMBED_MODEL
  private embedder: LocalEmbedder | null = null
  /** The "install the model" notice fires once per unavailability episode —
   *  re-armed when the embedder recovers, so a later relapse is visible again. */
  private notifiedUnavailable = false

  constructor(
    private readonly store: EmbeddingPersistence | null,
    private readonly isEnabled: () => boolean,
    private readonly embedderOptions: LocalEmbedderOptions = {}
  ) {}

  /** Semantic recall is active (store present + user-enabled). Does NOT prove the
   *  local model loaded — embed() still degrades to null if it can't. */
  enabled(): boolean {
    if (!this.store) return false
    try {
      return this.isEnabled()
    } catch {
      return false
    }
  }

  private local(): LocalEmbedder {
    return (this.embedder ??= new LocalEmbedder({ model: this.model, ...this.embedderOptions }))
  }

  /** Embed texts → one Float32 vector each, or null when unavailable/failed. */
  async embed(texts: string[], opts: EmbedOptions = {}): Promise<Float32Array[] | null> {
    if (texts.length === 0) return []
    if (!this.enabled()) return null
    const embedder = this.local()
    const out = await embedder.embed(texts, opts)
    if (out) {
      // A successful embed after an unavailability episode re-arms the notice.
      this.notifiedUnavailable = false
      return out
    }
    // Only the "this machine cannot run the model" case earns the loud notice.
    // A transient timeout / breaker trip is recovered automatically and is
    // visible in status(); toasting it would tell the user to install something
    // that is already installed.
    if (embedder.isPermanentlyUnavailable()) this.noteUnavailable(embedder.status().lastError)
    return null
  }

  /** Start the local model ahead of the first query so the first recall of a
   *  session does not pay the cold model load. No-op when disabled. */
  warm(): void {
    if (!this.enabled()) return
    this.local().warm()
  }

  status(): EmbeddingStatus {
    const enabled = this.enabled()
    let cachedVectors: number | undefined
    try {
      cachedVectors = this.store?.count?.()
    } catch {
      cachedVectors = undefined
    }
    if (!enabled) {
      return {
        enabled: false,
        state: 'off',
        model: this.model,
        dim: this.embedder?.dimension ?? 0,
        queuedTexts: 0,
        busy: false,
        consecutiveFailures: 0,
        restarts: 0,
        completedJobs: 0,
        failedJobs: 0,
        ...(cachedVectors !== undefined ? { cachedVectors } : {})
      }
    }
    const s = this.local().status()
    return {
      enabled: true,
      state: s.state,
      model: s.model,
      dim: s.dim,
      queuedTexts: s.queuedTexts,
      busy: s.busy,
      consecutiveFailures: s.consecutiveFailures,
      restarts: s.restarts,
      completedJobs: s.completedJobs,
      failedJobs: s.failedJobs,
      ...(cachedVectors !== undefined ? { cachedVectors } : {}),
      ...(s.lastError ? { lastError: s.lastError } : {}),
      ...(s.retryAt ? { retryAt: s.retryAt } : {})
    }
  }

  /**
   * Fire the loud diagnostic when semantic recall is ENABLED but the LOCAL
   * embedding model cannot run on this machine (fastembed not installed, the
   * model will not load). Without it the feature degrades to lexical recall
   * SILENTLY: the owner turns it on and simply sees no benefit. Still returns
   * null to the caller — the lexical fallback is untouched.
   */
  private noteUnavailable(reason?: string): void {
    if (this.notifiedUnavailable) return
    this.notifiedUnavailable = true
    log.warn('semantic recall unavailable', reason ?? '')
    report({
      code: 'embeddings.unavailable',
      source: 'memory',
      severity: 'warning',
      userMessage:
        'Semantic recall is on, but the local embedding model isn’t available — recall is using the lexical fallback.',
      suggestedAction: 'Install the offline model once with: npm run setup:embeddings (Codexa re-checks automatically).',
      ...(reason ? { error: reason } : {}),
      recoverable: true,
      notify: true
    })
  }

  /** SYNCHRONOUS lookup of cached vectors for `keys` (safe on the query path —
   *  better-sqlite3 reads are synchronous). Missing keys are simply absent. */
  getVectors(keys: string[]): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>()
    if (!this.enabled() || !this.store || keys.length === 0) return out
    try {
      for (const [k, row] of this.store.getMany(keys, this.model)) out.set(k, row.vec)
    } catch (err) {
      log.warn('getVectors failed', err)
    }
    return out
  }

  /**
   * SCOPE-GATED vector scan — the vector-FIRST retrieval branch.
   *
   * `getVectors` can only look up keys the caller already chose, which made
   * semantic recall a re-ranker over a lexically-selected pool. This returns the
   * cached vectors VISIBLE to the given scopes so cosine can nominate candidates
   * of its own. The scope filter is enforced in SQL by the store; an empty scope
   * request returns nothing.
   */
  scopedVectors(
    scopes: readonly string[],
    prefixes: readonly string[] = [],
    limit = 4000,
    keyPrefix?: string
  ): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>()
    if (!this.enabled() || !this.store) return out
    if (typeof this.store.allForScopes !== 'function') return out
    try {
      for (const [k, row] of this.store.allForScopes(this.model, scopes, prefixes, limit, keyPrefix)) out.set(k, row.vec)
    } catch (err) {
      log.warn('scopedVectors failed', err)
    }
    return out
  }

  /** Embed + persist vectors for any items whose text changed or is uncached.
   *  Fire-and-forget from the query path; bounded per call; BACKGROUND priority
   *  so it never delays a user turn's query embedding. */
  async cacheVectors(items: Array<{ key: string; scope: string; text: string }>): Promise<void> {
    if (!this.enabled() || !this.store || items.length === 0) return
    const byKey = new Map<string, { key: string; scope: string; text: string }>()
    for (const it of items) if (it.key && it.text) byKey.set(it.key, it)
    const keys = [...byKey.keys()]
    if (keys.length === 0) return
    let existing: Map<string, { vec: Float32Array; textHash: string | null }>
    try {
      existing = this.store.getMany(keys, this.model)
    } catch {
      return
    }
    const stale: Array<{ key: string; scope: string; text: string; hash: string }> = []
    for (const it of byKey.values()) {
      const hash = textHash(it.text)
      const cur = existing.get(it.key)
      if (!cur || cur.textHash !== hash) stale.push({ ...it, hash })
    }
    if (stale.length === 0) return
    const capped = stale.slice(0, MAX_CACHE_PER_CALL)
    const vecs = await this.embed(
      capped.map((s) => s.text),
      { priority: 'background' }
    )
    if (!vecs) return
    const rows: Array<{ key: string; scope: string; model: string; vec: Float32Array; textHash: string }> = []
    for (let i = 0; i < capped.length; i++) {
      const vec = vecs[i]
      const s = capped[i]!
      if (vec) rows.push({ key: s.key, scope: s.scope, model: this.model, vec, textHash: s.hash })
    }
    try {
      if (typeof this.store.upsertMany === 'function') this.store.upsertMany(rows)
      else for (const r of rows) this.store.upsert(r)
    } catch (err) {
      log.warn('cacheVectors upsert failed', err)
    }
  }

  dispose(): void {
    this.embedder?.dispose()
    this.embedder = null
  }
}

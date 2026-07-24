import { createLogger } from '@shared/logger'
import type { IEmbeddingService, EmbeddingPersistence } from '../contracts'
import { LocalEmbedder, DEFAULT_EMBED_MODEL } from './embedding/localEmbedder'
import { textHash } from './embedding/vectorMath'

const log = createLogger('memory:embeddings')

/** Max texts embedded per {@link EmbeddingService.embed} sub-request (bounds the
 *  worker's response line size). */
const EMBED_CHUNK = 64
/** Max NEW vectors computed per {@link cacheVectors} call — bounds background
 *  embedding cost so filling the cache never stalls a turn. */
const MAX_CACHE_PER_CALL = 128

/**
 * Fully-OFFLINE semantic-recall service. Owns a lazily-spawned LOCAL embedding
 * model (never the chat provider, never the network beyond a one-time model
 * download) and a SQLite vector cache. It is inert unless BOTH a persistence
 * store is present AND semantic recall is enabled in settings — so by default,
 * and whenever the local model isn't installed, callers get empty results and
 * fall back to their existing lexical retrieval. Every method is failure-safe:
 * it returns null/empty rather than throwing, so the chat is never affected.
 */
export class EmbeddingService implements IEmbeddingService {
  private readonly model = DEFAULT_EMBED_MODEL
  private embedder: LocalEmbedder | null = null

  constructor(
    private readonly store: EmbeddingPersistence | null,
    private readonly isEnabled: () => boolean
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

  /** Embed texts → one Float32 vector each, or null when unavailable/failed. */
  async embed(texts: string[]): Promise<Float32Array[] | null> {
    if (texts.length === 0) return []
    if (!this.enabled()) return null
    const embedder = (this.embedder ??= new LocalEmbedder())
    const out: Float32Array[] = []
    for (let i = 0; i < texts.length; i += EMBED_CHUNK) {
      const part = await embedder.embed(texts.slice(i, i + EMBED_CHUNK))
      if (!part) return null
      out.push(...part)
    }
    return out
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

  /** Embed + persist vectors for any items whose text changed or is uncached.
   *  Fire-and-forget from the query path; bounded per call. */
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
    const vecs = await this.embed(capped.map((s) => s.text))
    if (!vecs) return
    for (let i = 0; i < capped.length; i++) {
      const vec = vecs[i]
      const s = capped[i]!
      if (!vec) continue
      try {
        this.store.upsert({ key: s.key, scope: s.scope, model: this.model, vec, textHash: s.hash })
      } catch (err) {
        log.warn('cacheVectors upsert failed', err)
      }
    }
  }

  dispose(): void {
    this.embedder?.dispose()
    this.embedder = null
  }
}

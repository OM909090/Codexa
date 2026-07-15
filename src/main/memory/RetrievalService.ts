import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { RetrievalSettings } from '@shared/settings'
import type {
  IEmbeddingService,
  IRetrievalService,
  RetrievalPersistence,
  RetrievedMemory
} from '../contracts'

const log = createLogger('memory:retrieval')

/** Skip embedding trivial fragments (they retrieve poorly and waste calls). */
const MIN_INDEX_CHARS = 12
/** Truncate a memory before embedding so one huge turn can't dominate. */
const MAX_INDEX_CHARS = 4_000
/** How many recent vectors to score per retrieval (bounded linear scan). */
const CANDIDATE_CAP = 800
/** Retained embeddings per scope (older rows pruned after each index). */
const PRUNE_KEEP = 1_500

/**
 * Semantic retrieval over a conversation's past turns (Req 10). Embeds turns
 * via {@link IEmbeddingService}, stores them in the {@link RetrievalPersistence}
 * vector store, and for the current prompt returns the most relevant prior
 * memories by cosine similarity (bounded by a configurable max count + min
 * score). Every method is fail-safe: on any error, or when embeddings are
 * unavailable / retrieval is disabled, it degrades to a no-op ([] / no writes)
 * so it only ever ADDS context and never blocks or breaks a turn.
 */
export class RetrievalService implements IRetrievalService {
  constructor(
    private readonly embedding: IEmbeddingService,
    private readonly store: RetrievalPersistence | null,
    private readonly getSettings: () => RetrievalSettings
  ) {}

  enabled(): boolean {
    return this.getSettings().enabled && !!this.store && this.embedding.available()
  }

  async index(scope: string, entries: Array<{ role?: string; text: string }>, signal?: AbortSignal): Promise<void> {
    if (!this.enabled() || !this.store) return
    try {
      // Clean, dedup, and cap the batch before spending an embedding call.
      const pending: Array<{ role?: string; text: string; hash: string }> = []
      const seen = new Set<string>()
      for (const e of entries) {
        const text = normalize(e.text)
        if (text.length < MIN_INDEX_CHARS) continue
        const hash = sha1(text)
        if (seen.has(hash)) continue
        seen.add(hash)
        if (this.store.hasHash(scope, hash)) continue
        pending.push({ role: e.role, text, hash })
      }
      if (pending.length === 0) return

      // Indexed content is a 'passage' (vs. a 'query') for asymmetric embedders.
      const vectors = await this.embedding.embed(pending.map((p) => p.text), signal, 'passage')
      if (!vectors || vectors.length !== pending.length) return

      const model = this.getSettings().embedModel
      for (let i = 0; i < pending.length; i++) {
        const p = pending[i]!
        const vec = Float32Array.from(vectors[i]!)
        if (vec.length === 0) continue
        this.store.insert({ scope, kind: 'turn', role: p.role, text: p.text, hash: p.hash, model, vector: vec })
      }
      this.store.pruneScope(scope, PRUNE_KEEP)
    } catch (err) {
      // Never let indexing break a turn — it's a best-effort background write.
      log.warn('index failed (ignored):', errorMessage(err))
    }
  }

  async retrieve(
    scope: string,
    query: string,
    opts?: { limit?: number; minScore?: number },
    signal?: AbortSignal
  ): Promise<RetrievedMemory[]> {
    if (!this.enabled() || !this.store) return []
    const q = normalize(query)
    if (q.length < MIN_INDEX_CHARS) return []

    try {
      const s = this.getSettings()
      const limit = clampInt(opts?.limit ?? s.maxResults, 1, 50)
      const minScore = clampFloat(opts?.minScore ?? s.minScore, 0, 1)

      // The prompt is a 'query' (vs. an indexed 'passage') for asymmetric embedders.
      const embedded = await this.embedding.embed([q], signal, 'query')
      const qvec = embedded?.[0]
      if (!qvec || qvec.length === 0) return []
      const query32 = Float32Array.from(qvec)

      const candidates = this.store.listByScope(scope, CANDIDATE_CAP)
      if (candidates.length === 0) return []

      const qhash = sha1(q)
      const scored: RetrievedMemory[] = []
      for (const c of candidates) {
        // Skip the query's own just-indexed row so we don't retrieve the prompt.
        if (sha1(normalize(c.text)) === qhash) continue
        const score = cosine(query32, c.vector)
        if (score >= minScore) {
          scored.push({ text: c.text, role: c.role, score, createdAt: c.createdAt })
        }
      }
      scored.sort((a, b) => b.score - a.score)
      return scored.slice(0, limit)
    } catch (err) {
      log.warn('retrieve failed (ignored):', errorMessage(err))
      return []
    }
  }
}

/** Cosine similarity of two vectors (0 when either has zero magnitude). */
function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length)
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < n; i++) {
    const x = a[i]!
    const y = b[i]!
    dot += x * y
    na += x * x
    nb += y * y
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom === 0 ? 0 : dot / denom
}

/** Collapse whitespace + trim + cap length so embeddings/hashing are stable. */
function normalize(text: string): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > MAX_INDEX_CHARS ? clean.slice(0, MAX_INDEX_CHARS) : clean
}

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex')
}

function clampInt(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min
  return Math.max(min, Math.min(max, Math.floor(v)))
}

function clampFloat(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min
  return Math.max(min, Math.min(max, v))
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

import { KG_STOPWORDS } from '../rank'

/**
 * OFFLINE SPARSE ENCODER for Qdrant hybrid retrieval.
 *
 * Qdrant's hybrid Query API fuses a DENSE vector (semantic — from Codexa's local
 * `EmbeddingService`, BAAI/bge-small) with a SPARSE vector (lexical — exact term
 * overlap: identifiers, filenames, uncommon words the dense model averages out).
 * A learned sparse model (SPLADE) would need a second Python model + weights;
 * that fights the app's offline-first, zero-extra-model posture. So this is a
 * DETERMINISTIC, dependency-free sparse encoder: a hashed bag-of-words with
 * log-damped term frequencies. It is not SPLADE, but it recovers the lexical half
 * of hybrid search that dense-only misses, and it runs with no model, no network,
 * and no state — the same text always produces the same vector.
 *
 * The vocabulary is a fixed hash space ({@link VOCAB_SIZE}); collisions are rare
 * at this size and, when they happen, only very slightly blur two terms — the
 * dense vector and the RRF rank fusion both dilute any single-dimension noise.
 * Pure + synchronous, so it is exhaustively unit-testable off any DB/worker.
 */

/** A Qdrant sparse vector: parallel `indices` (uint32 dims) + `values` (weights). */
export interface SparseVector {
  indices: number[]
  values: number[]
}

/**
 * Fixed hash-vocabulary size (2^20 ≈ 1,048,576 dimensions). Large enough that
 * term collisions are negligible for a personal knowledge graph, small enough
 * that a Qdrant sparse index over it stays cheap. Never change it on a populated
 * collection without a re-index — every stored sparse vector is keyed to it.
 */
export const VOCAB_SIZE = 1 << 20

/** Longest text worth encoding — beyond this we are hashing a paste, not a note. */
const MAX_CHARS = 20_000
/** Cap on distinct terms in one vector (keeps the payload bounded on a huge doc). */
const MAX_TERMS = 512

/**
 * FNV-1a 32-bit hash, folded into `[0, VOCAB_SIZE)`. Deterministic and fast; the
 * exact function does not matter as long as it is STABLE across runs (a query
 * term must hash to the same dim it did at ingest) and reasonably uniform.
 */
function hashTerm(term: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < term.length; i++) {
    h ^= term.charCodeAt(i)
    // 32-bit FNV prime multiply via shifts (stays within safe integer range).
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0
  }
  return h % VOCAB_SIZE
}

/**
 * Meaningful terms in `text`: lowercased, split on non-alphanumerics, length ≥ 2,
 * with the shared KG stopwords removed so "the/of/how/…" don't dominate the
 * lexical signal (the same set the KG lexical ranker uses, so ingest and query
 * tokenize identically).
 */
export function sparseTokens(text: string): string[] {
  const raw = (text ?? '').slice(0, MAX_CHARS).toLowerCase()
  const out: string[] = []
  for (const tok of raw.split(/[^a-z0-9]+/i)) {
    if (tok.length < 2) continue
    if (KG_STOPWORDS.has(tok)) continue
    out.push(tok)
  }
  return out
}

/**
 * Encode `text` into a Qdrant sparse vector with log-damped term-frequency
 * weights (`1 + ln(tf)`), then L2-normalized so document length does not inflate
 * the dot product a hybrid query fuses. Returns an EMPTY vector (`{indices:[],
 * values:[]}`) for text with no meaningful terms — Qdrant treats that as "no
 * sparse component", which is the correct behaviour (dense still contributes).
 *
 * The SAME function encodes both stored documents and incoming queries, so a
 * term is guaranteed to land in the same dimension on both sides.
 */
export function encodeSparse(text: string): SparseVector {
  const tokens = sparseTokens(text)
  if (tokens.length === 0) return { indices: [], values: [] }

  // Term frequency per hashed dimension (collisions simply accumulate).
  const tf = new Map<number, number>()
  for (const tok of tokens) {
    const dim = hashTerm(tok)
    tf.set(dim, (tf.get(dim) ?? 0) + 1)
  }

  // Highest-frequency terms first, capped, so a pathological doc stays bounded.
  const ranked = [...tf.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_TERMS)

  const indices: number[] = []
  const weights: number[] = []
  let norm = 0
  for (const [dim, freq] of ranked) {
    const w = 1 + Math.log(freq)
    indices.push(dim)
    weights.push(w)
    norm += w * w
  }
  norm = Math.sqrt(norm) || 1
  const values = weights.map((w) => w / norm)
  return { indices, values }
}

/** True when a sparse vector carries no terms (nothing to contribute to fusion). */
export function isEmptySparse(v: SparseVector | null | undefined): boolean {
  return !v || v.indices.length === 0
}

/**
 * Sparse dot product — used only for local unit tests / an in-process lexical
 * fallback score; Qdrant computes this server-side during a hybrid query. Both
 * vectors are already L2-normalized, so the result is a cosine in [0,1].
 */
export function sparseDot(a: SparseVector, b: SparseVector): number {
  if (isEmptySparse(a) || isEmptySparse(b)) return 0
  const map = new Map<number, number>()
  const aLen = Math.min(a.indices.length, a.values.length)
  for (let i = 0; i < aLen; i++) {
    const idx = a.indices[i]
    const val = a.values[i]
    if (idx !== undefined && val !== undefined) map.set(idx, val)
  }
  let sum = 0
  const bLen = Math.min(b.indices.length, b.values.length)
  for (let i = 0; i < bLen; i++) {
    const idx = b.indices[i]
    const val = b.values[i]
    if (idx === undefined || val === undefined) continue
    const w = map.get(idx)
    if (w !== undefined) sum += w * val
  }
  return sum
}

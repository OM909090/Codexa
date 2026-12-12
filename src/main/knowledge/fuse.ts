import { halfLifeDaysFor, recencyFactor } from './evidence'
import { kgQueryTokens } from './rank'

/**
 * THE ONE RETRIEVAL SCORER — normalized multi-signal fusion.
 *
 * ── What was wrong ───────────────────────────────────────────────────────────
 * Retrieval used TWO incompatible rankers in sequence. `rankKgNodes` (in the
 * repository) scored a node out of roughly 10-per-name-hit plus a 40-point
 * exact-name bonus; `KnowledgeService.rankNodes` then re-scored the survivors as
 *
 *     lexical(≤48) + mentionCount(UNBOUNDED) + confidence·2 + recency(≤3)
 *                  + userPattern(5) + cosine·12
 *
 * `mentionCount` entered raw, so a node mentioned 200 times scored 200 — an
 * order of magnitude above every other signal combined. Relevance, semantics and
 * confidence were mathematically incapable of outranking mere repetition, which
 * is why recall favoured whatever the extractor had touched most often. And
 * because the two rankers disagreed about what "best" meant, the same query
 * returned different orderings depending on which path reached it.
 *
 * ── The fix ──────────────────────────────────────────────────────────────────
 * Every signal is normalized into [0,1] BEFORE weighting, so:
 *   • the weights are the only thing that decides importance (they are readable,
 *     tunable, and sum to 1.0 — a score is directly interpretable);
 *   • no single term can dominate, however extreme its raw value;
 *   • scores are COMPARABLE ACROSS STORES, which is what makes cross-store
 *     fusion and dedup possible at all.
 *
 * Pure: no DB, no I/O, no clock except an injected `now`.
 */

/** Mention count treated as "maximally salient" — the log-normalization ceiling. */
const SALIENCE_CEILING = 50

/** Weight of a summary hit relative to a name hit (a name match means more). */
const SUMMARY_HIT_WEIGHT = 0.4

/** Bonus (pre-normalization) for the whole query exactly matching the name. */
const EXACT_NAME_BONUS = 0.35

export interface FusionWeights {
  lexical: number
  semantic: number
  graph: number
  confidence: number
  recency: number
  salience: number
  /** Learned user preferences / interests — see {@link DEFAULT_WEIGHTS}. */
  pattern: number
}

/**
 * Default weights. Lexical leads because an explicit keyword match is the
 * strongest evidence of intent; semantic is close behind so a query that shares
 * no words can still hit. Confidence outranks recency and salience deliberately:
 * a well-evidenced fact should beat a fresh guess or a frequently-touched one.
 */
export const DEFAULT_WEIGHTS: FusionWeights = {
  lexical: 0.3,
  semantic: 0.25,
  graph: 0.1,
  confidence: 0.15,
  recency: 0.1,
  salience: 0.1,
  // A learned preference ("how the owner likes to work") is worth pinning even
  // when it is not query-relevant, because it changes HOW the agent should act
  // rather than answering the question. It was previously a flat +5 bonus in the
  // old scorer; expressing it as a normalized signal keeps that intent while
  // making it small enough that a genuinely relevant match still wins.
  pattern: 0.08
}

/** Every signal already normalized to [0,1]. */
export interface FusedSignals {
  lexical: number
  semantic: number
  graph: number
  confidence: number
  recency: number
  salience: number
  /** 1 when this is a learned user preference/interest, else 0. */
  pattern: number
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0)

/**
 * Does `token` occur in `haystack` as a WHOLE WORD?
 *
 * Both are already lowercased. A word boundary here is "not a letter, digit or
 * underscore", which is what `\b` means — but `\b` cannot be used directly because
 * the token comes from a user query and may contain regex metacharacters (`c++`,
 * `.env`, `f(x)`), so it is escaped first.
 *
 * A token that is ITSELF non-word-ish at its edges (`c++`, `.env`) cannot rely on
 * `\b` at that edge — `\bc\+\+\b` never matches `c++` because there is no word
 * character after the final `+`. Boundaries are therefore applied conditionally,
 * per edge, based on whether that edge is a word character.
 */
const MAX_WORD_REGEX_CACHE = 512
const wordRegexCache = new Map<string, RegExp | null>()

function wordRegexFor(token: string): RegExp | null {
  const cached = wordRegexCache.get(token)
  if (cached !== undefined) return cached
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const left = /^\w/.test(token) ? '\\b' : ''
  const right = /\w$/.test(token) ? '\\b' : ''
  let compiled: RegExp | null
  try {
    compiled = new RegExp(`${left}${escaped}${right}`)
  } catch (err) {
    void err
    compiled = null
  }
  if (wordRegexCache.size >= MAX_WORD_REGEX_CACHE) {
    const oldest = wordRegexCache.keys().next().value
    if (oldest !== undefined) wordRegexCache.delete(oldest)
  }
  wordRegexCache.set(token, compiled)
  return compiled
}

function matchesWord(haystack: string, token: string): boolean {
  if (!haystack || !token) return false
  const re = wordRegexFor(token)
  if (re) return re.test(haystack)
  // A pattern that failed to compile falls back to the substring test
  // rather than dropping the token entirely — degraded precision beats no match.
  return haystack.includes(token)
}

/**
 * Lexical relevance as a RATIO of query tokens matched (not a raw hit count), so
 * a two-word query and an eight-word query produce comparable scores. A name hit
 * counts fully; a summary-only hit counts partially.
 */
export function lexicalScore(name: string, summary: string | undefined, query: string): number {
  const tokens = kgQueryTokens(query)
  if (tokens.length === 0) return 0
  const n = (name ?? '').toLowerCase()
  const s = (summary ?? '').toLowerCase()
  let hit = 0
  for (const t of tokens) {
    // WORD-BOUNDARY matching, not `includes`.
    //
    // A bare substring test made every short token match constantly: `go` hit
    // `google`, `googling` and `goal`; `ai` hit `air`, `said` and `training`; `db`
    // hit `dbus`. Tokens of 2–3 characters are extremely common in real queries
    // ("go module", "ai model", "db schema"), so this was not an edge case — it
    // was the normal path, and it filled the ranked list with unrelated nodes that
    // then displaced genuinely relevant ones under the result cap.
    if (matchesWord(n, t)) hit += 1
    else if (matchesWord(s, t)) hit += SUMMARY_HIT_WEIGHT
  }
  // Reserve headroom for the exact-name bonus instead of adding it on top.
  //
  // Adding it afterwards made it DEAD in the only case it matters: a fully-matched
  // query already scores 1.0, so `1.0 + bonus` clamps straight back to 1.0 and an
  // exact title match ranked identically to a mere substring match. Scaling the
  // ratio into [0, 1-bonus] and reserving the remainder for an exact hit means
  // "kokoro" matching the node NAMED `kokoro` genuinely outranks "kokoro"
  // matching `kokoro tts engine`, which is the precision signal intended.
  const ratio = hit / tokens.length
  const q = (query ?? '').trim().toLowerCase()
  const exact = q.length > 0 && n === q
  return clamp01(ratio * (1 - EXACT_NAME_BONUS) + (exact ? EXACT_NAME_BONUS : 0))
}

/**
 * Salience from mention count, LOG-normalized against {@link SALIENCE_CEILING}.
 *
 * This is the fix for the unbounded term: `log1p(n)/log1p(50)` means 1 mention →
 * 0.18, 5 → 0.46, 50 → 1.0, and 500 → still 1.0. Repetition is a weak positive
 * signal, not an override.
 */
export function salienceScore(mentionCount: number): number {
  const n = Math.max(0, Math.floor(mentionCount || 0))
  return clamp01(Math.log1p(n) / Math.log1p(SALIENCE_CEILING))
}

/** Graph proximity from hop distance: seed 1.0, 1 hop 0.5, 2 hops 0.33. */
export function graphScore(hops: number | undefined): number {
  if (hops === undefined || !Number.isFinite(hops)) return 0
  return clamp01(1 / (1 + Math.max(0, hops)))
}

/** Weighted sum of normalized signals → [0,1]. */
export function fuseScore(sig: FusedSignals, weights: FusionWeights = DEFAULT_WEIGHTS): number {
  const total =
    weights.lexical * clamp01(sig.lexical) +
    weights.semantic * clamp01(sig.semantic) +
    weights.graph * clamp01(sig.graph) +
    weights.confidence * clamp01(sig.confidence) +
    weights.recency * clamp01(sig.recency) +
    weights.salience * clamp01(sig.salience) +
    weights.pattern * clamp01(sig.pattern)
  const sum =
    weights.lexical +
    weights.semantic +
    weights.graph +
    weights.confidence +
    weights.recency +
    weights.salience +
    weights.pattern
  // Normalize by the weight sum so a caller passing custom weights that don't sum
  // to 1 still gets a [0,1] score (keeps scores comparable across call sites).
  return sum > 0 ? clamp01(total / sum) : 0
}

/** The minimum a candidate needs to know about itself to be fused. */
export interface FusableItem {
  name: string
  summary?: string
  mentionCount?: number
  confidence?: number
  /** Last CONFIRMED time; falls back to `updatedAt` when absent. */
  verifiedAt?: number
  updatedAt?: number
  /** Node type, used to pick the decay half-life. */
  type?: string
  props?: Record<string, unknown>
  /** Hop distance from a seed, when this candidate came from graph expansion. */
  hops?: number
}

/**
 * Compute the fused signals for one item. Recency reuses the SAME half-life
 * curve the evidence layer uses for staleness, so "looks stale" and "ranks lower"
 * can never disagree — they are the same function.
 */
export function signalsFor(
  item: FusableItem,
  query: string,
  cosine: number | undefined,
  now = Date.now()
): FusedSignals {
  const stamp = item.verifiedAt ?? item.updatedAt ?? now
  const ageDays = Math.max(0, (now - stamp) / 86_400_000)
  const halfLife = halfLifeDaysFor({ type: item.type ?? 'fact', props: item.props })
  return {
    lexical: lexicalScore(item.name, item.summary, query),
    semantic: cosine === undefined ? 0 : clamp01(Math.max(0, cosine)),
    graph: graphScore(item.hops),
    confidence: clamp01(item.confidence ?? 0),
    recency: recencyFactor(ageDays, halfLife),
    salience: salienceScore(item.mentionCount ?? 0),
    pattern: item.props?.userPattern === true || item.props?.interest === true ? 1 : 0
  }
}

/** Score + rank a candidate list with the shared scorer. Stable on ties. */
export function rankFused<T extends FusableItem>(
  items: T[],
  query: string,
  cosineFor: (item: T) => number | undefined,
  opts: { now?: number; weights?: FusionWeights } = {}
): Array<{ item: T; score: number; signals: FusedSignals }> {
  const now = opts.now ?? Date.now()
  const weights = opts.weights ?? DEFAULT_WEIGHTS
  return items
    .map((item) => {
      const signals = signalsFor(item, query, cosineFor(item), now)
      return { item, score: fuseScore(signals, weights), signals }
    })
    // Deterministic ordering matters for prompt-cache stability: an unstable sort
    // would reshuffle equal-scoring nodes between turns and bust the cached prefix.
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
}

/**
 * Pure relevance ranking for knowledge-graph search.
 *
 * WHY THIS IS ITS OWN MODULE: the SQLite repository can't be exercised under the
 * vitest runner (better-sqlite3 is built against Electron's ABI), yet the RANKING
 * is where `search_knowledge` was going wrong — the pull path returned FTS/LIKE
 * candidates in arbitrary rowid order, over-matched on stopword tokens, and
 * sliced blindly, so it surfaced unrelated nodes. Keeping the ranking pure (no
 * DB, no I/O) lets the repository stay a thin candidate-fetcher while the part
 * that determines what the agent actually SEES is fully unit-tested.
 */

/**
 * Query stopwords dropped before matching + ranking. Without this a natural
 * query like "how do I recall the auth decision" tokenizes to `how, do, the, …`
 * and matches (then arbitrarily slices) huge numbers of loosely related nodes —
 * the "search returns unrelated data" bug. Stripping them leaves the content
 * words that carry the query's intent.
 */
export const KG_STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'for', 'is', 'are', 'was',
  'were', 'be', 'been', 'do', 'does', 'did', 'how', 'what', 'when', 'where', 'who', 'whom', 'why',
  'which', 'with', 'about', 'from', 'by', 'as', 'it', 'its', 'this', 'that', 'these', 'those', 'my',
  'your', 'our', 'me', 'you', 'i', 'we', 'they', 'them', 'he', 'she', 'his', 'her', 'their', 'can',
  'could', 'would', 'should', 'will', 'shall', 'may', 'might', 'get', 'got', 'tell', 'find', 'know',
  'recall', 'remember', 'please', 'want', 'need', 'give', 'show', 'us', 'am', 'if', 'so', 'up'
])

/**
 * Meaningful query tokens: length ≥ 2, stopwords removed, capped at 8. Falls
 * back to the raw tokens when a query is ALL stopwords (so an odd query still
 * searches for something rather than nothing).
 */
export function kgQueryTokens(query: string): string[] {
  const all = (query ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((t) => t.length >= 2)
  const meaningful = all.filter((t) => !KG_STOPWORDS.has(t))
  return (meaningful.length > 0 ? meaningful : all).slice(0, 8)
}

/** Minimal shape the ranker needs — a superset is fine (KgNode satisfies it). */
export interface RankableNode {
  name: string
  summary?: string
  mentionCount: number
  confidence: number
  updatedAt: number
}

/**
 * Relevance-rank candidate nodes for a query, returning the top `limit` most
 * relevant, most-relevant first. Scores each node by how many query tokens hit
 * its NAME (strongest) then summary, with an exact-name bonus, and salience +
 * recency as tiebreakers. Nodes with ZERO token hits are DROPPED (that is the
 * "unrelated" noise) — unless nothing hit at all, in which case the original
 * candidates are kept so a real result set is never emptied. Pure + stable.
 */
export function rankKgNodes<T extends RankableNode>(nodes: T[], query: string, limit: number): T[] {
  const cap = Math.max(0, Math.floor(limit))
  const tokens = kgQueryTokens(query)
  if (tokens.length === 0) return nodes.slice(0, cap)
  const qNorm = (query ?? '').trim().toLowerCase()
  const now = Date.now()
  const scored = nodes.map((n) => {
    const name = (n.name ?? '').toLowerCase()
    const summary = (n.summary ?? '').toLowerCase()
    let hits = 0
    let score = 0
    for (const t of tokens) {
      if (name.includes(t)) {
        score += 10
        hits++
      } else if (summary.includes(t)) {
        score += 4
        hits++
      }
    }
    if (name === qNorm && qNorm.length > 0) score += 40 // exact whole-query name match wins
    score += Math.min(n.mentionCount ?? 0, 12) * 0.5 + (n.confidence ?? 0)
    score += Math.max(0, 2 - (now - (n.updatedAt ?? 0)) / (1000 * 60 * 60 * 24 * 30)) // mild recency
    return { n, score, hits }
  })
  const relevant = scored.filter((s) => s.hits > 0)
  const pool = relevant.length > 0 ? relevant : scored
  // Stable-ish sort: score desc, then name asc for deterministic ties.
  pool.sort((a, b) => b.score - a.score || a.n.name.localeCompare(b.n.name))
  return pool.slice(0, cap).map((s) => s.n)
}

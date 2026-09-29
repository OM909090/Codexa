import { describe, it, expect } from 'vitest'
import { kgQueryTokens, rankKgNodes, type RankableNode } from '../main/knowledge/rank'

/**
 * Knowledge search relevance ranking.
 *
 * The reported bug: `search_knowledge` returned unrelated nodes and results the
 * agent did not ask for. Root cause was in the repository — FTS/LIKE candidates
 * came back in arbitrary rowid order, over-matched on stopword tokens, and were
 * sliced blindly. The ordering + noise-drop now live in this pure ranker, tested
 * here (the SQLite repo can't run under vitest — better-sqlite3 ABI).
 */

const node = (over: Partial<RankableNode> & { name: string }): RankableNode => ({
  summary: '',
  mentionCount: 1,
  confidence: 0.5,
  updatedAt: Date.now(),
  ...over
})

describe('kgQueryTokens — drops stopwords, keeps content words', () => {
  it('strips the stopwords that caused over-matching', () => {
    expect(kgQueryTokens('how do I recall the auth decision')).toEqual(['auth', 'decision'])
  })
  it('keeps a single content word', () => {
    expect(kgQueryTokens('docker')).toEqual(['docker'])
  })
  it('falls back to raw tokens when the query is ALL stopwords', () => {
    // Never return an empty token set for a non-empty query — better to match
    // something than nothing.
    expect(kgQueryTokens('how do you')).toEqual(['how', 'do', 'you'])
  })
  it('ignores 1-char noise and caps at 8 tokens', () => {
    expect(kgQueryTokens('a b cc dd ee ff gg hh ii jj kk')).toHaveLength(8)
  })
})

describe('rankKgNodes — relevance first, unrelated dropped', () => {
  it('ranks the node the query is about ABOVE unrelated high-salience nodes', () => {
    const nodes: RankableNode[] = [
      node({ name: 'Postgres migration', summary: 'unrelated', mentionCount: 99 }),
      node({ name: 'Auth token refresh decision', summary: 'chose rotating refresh tokens', mentionCount: 2 }),
      node({ name: 'Kubernetes rollout', summary: 'unrelated', mentionCount: 50 })
    ]
    const ranked = rankKgNodes(nodes, 'auth decision', 8)
    expect(ranked[0]?.name).toBe('Auth token refresh decision')
  })

  it('DROPS nodes with zero query-token hits (the "unrelated results" bug)', () => {
    const nodes: RankableNode[] = [
      node({ name: 'Auth service', summary: 'login and tokens' }),
      node({ name: 'Weather widget', summary: 'shows the forecast', mentionCount: 100 }),
      node({ name: 'Grocery list', summary: 'milk eggs bread', mentionCount: 100 })
    ]
    const ranked = rankKgNodes(nodes, 'auth', 8)
    expect(ranked.map((n) => n.name)).toEqual(['Auth service'])
  })

  it('prefers a NAME hit over a summary-only hit', () => {
    const nodes: RankableNode[] = [
      node({ name: 'Deploy runbook', summary: 'mentions docker in passing' }),
      node({ name: 'Docker setup', summary: 'unrelated words' })
    ]
    const ranked = rankKgNodes(nodes, 'docker', 8)
    expect(ranked[0]?.name).toBe('Docker setup')
  })

  it('gives an exact whole-query name match the top spot', () => {
    const nodes: RankableNode[] = [
      node({ name: 'Redis', summary: 'redis cache notes about redis clustering', mentionCount: 80 }),
      node({ name: 'Redis clustering', summary: 'a decision about redis' })
    ]
    const ranked = rankKgNodes(nodes, 'Redis', 8)
    expect(ranked[0]?.name).toBe('Redis')
  })

  it('respects the limit and never emits more than asked', () => {
    const nodes = Array.from({ length: 20 }, (_, i) => node({ name: `auth item ${i}` }))
    expect(rankKgNodes(nodes, 'auth', 5)).toHaveLength(5)
  })

  it('keeps candidates when NOTHING hits (never empties a real result set)', () => {
    // If the ranker can't match any token it should not return [] — the caller
    // asked for candidates; degrade to the pre-ranked order instead.
    const nodes: RankableNode[] = [node({ name: 'Alpha' }), node({ name: 'Beta' })]
    const ranked = rankKgNodes(nodes, 'zzz', 8)
    expect(ranked).toHaveLength(2)
  })
})

import { describe, it, expect, vi } from 'vitest'
import { KnowledgeService, rankNodes } from '../main/knowledge/KnowledgeService'
import type { IEmbeddingService, IEventBus, KnowledgePersistence } from '../main/contracts'
import type { KgNode, KgFilter } from '@shared/ipc'

/**
 * KNOWLEDGE-GRAPH RAG
 * ───────────────────
 * `search_knowledge` used to be pure FTS over `store.search`, so the graph — the
 * durable record of everything done in every workspace — was only reachable by
 * exact keyword, and only within the CURRENT workspace's scopes. Two consequences:
 *
 *   • a question worded differently from the stored note found nothing
 *     ("voice pipeline" vs a node named "Kokoro TTS engine"), and
 *   • work done in `code` was invisible when asked from `assistant`.
 *
 * `searchSemantic` fixes both: a two-source candidate pool (lexical FTS + a broad
 * salience/recency pool) re-ranked by a LOCAL embedding, cross-workspace on owner
 * surfaces. These tests pin the retrieval CONTRACT — pool construction, scope
 * union, the privacy boundary, and graceful degradation — with fakes, so no
 * database, embedding model, or Electron runtime is needed.
 */

function node(over: Partial<KgNode> & Pick<KgNode, 'id' | 'name'>): KgNode {
  return {
    type: 'fact',
    summary: '',
    scope: 'global',
    ownerPrivate: false,
    confidence: 1,
    mentionCount: 1,
    createdAt: 0,
    updatedAt: Date.now(),
    ...over
  }
}

/** Records what the service asked the store for, so scoping can be asserted. */
interface StoreSpy {
  store: KnowledgePersistence
  retrieveScopes: string[][]
  searchCalls: Array<{ query: string; filter: KgFilter }>
}

function fakeStore(nodes: KgNode[], opts: { lexical?: KgNode[] } = {}): StoreSpy {
  const retrieveScopes: string[][] = []
  const searchCalls: Array<{ query: string; filter: KgFilter }> = []
  const store = {
    search: (query: string, filter: KgFilter): KgNode[] => {
      searchCalls.push({ query, filter })
      if (opts.lexical) return opts.lexical
      const q = query.toLowerCase()
      return nodes.filter((n) => `${n.name} ${n.summary ?? ''}`.toLowerCase().includes(q))
    },
    retrieve: (scopes: string[], allowPrivate: boolean, _limit?: number, _types?: string[], scopePrefixes?: string[]): KgNode[] => {
      retrieveScopes.push(scopes)
      return nodes
        .filter((n) => scopes.includes(n.scope) || (scopePrefixes ?? []).some((p) => n.scope.startsWith(p)))
        .filter((n) => (allowPrivate ? true : !n.ownerPrivate))
    },
    // Unused by these paths; present to satisfy the contract.
    graph: () => ({ nodes: [], edges: [] }),
    neighborhood: () => ({ nodes: [], edges: [] }),
    stats: () => ({ nodes: 0, edges: 0, byType: {} }),
    getNode: () => undefined,
    insertNode: () => '',
    reinforceNode: () => undefined,
    invalidateNode: () => undefined,
    findByProp: () => undefined,
    findByNormName: () => undefined,
    insertEdge: () => '',
    reinforceEdge: () => undefined,
    findEdge: () => undefined,
    addSource: () => undefined,
    sources: () => [],
    edgesForNode: () => [],
    neighborNodes: () => [],
    personNodes: () => [],
    recentTaskNodes: () => [],
    getExtractState: () => ({}) as never,
    setExtractState: () => undefined,
    listSessions: () => [],
    messagesForSessionAfter: () => [],
    listSourceContacts: () => []
  } as unknown as KnowledgePersistence
  return { store, retrieveScopes, searchCalls }
}

const bus = { on: () => () => undefined, emit: () => undefined } as unknown as IEventBus
const identity = { contextFor: () => '' } as never

/** Embedding double: returns a fixed query vector and a canned vector per key. */
function fakeEmbeddings(vectors: Record<string, number[]>, query: number[] = [1, 0]): IEmbeddingService {
  return {
    enabled: () => true,
    embed: async () => [new Float32Array(query)],
    getVectors: (keys: string[]) => {
      const out = new Map<string, Float32Array>()
      for (const k of keys) if (vectors[k]) out.set(k, new Float32Array(vectors[k]))
      return out
    },
    cacheVectors: vi.fn(async () => undefined),
    dispose: () => undefined
  } as unknown as IEmbeddingService
}

function build(
  spy: StoreSpy,
  embeddings?: IEmbeddingService
): KnowledgeService {
  return new KnowledgeService(spy.store, bus, identity, () => '/tmp', () => undefined, embeddings ?? null)
}

describe('searchSemantic — cross-workspace recall', () => {
  it('unions EVERY owner workspace scope on an owner surface', async () => {
    const spy = fakeStore([node({ id: 'a', name: 'alpha', scope: 'code' })])
    await build(spy).searchSemantic('alpha', { allowPrivate: true, workspace: 'assistant' })
    const scopes = spy.retrieveScopes[0] ?? []
    for (const expected of ['global', 'assistant', 'code', 'telegram']) {
      expect(scopes, expected).toContain(expected)
    }
  })

  it('finds work recorded in ANOTHER workspace (the core ask)', async () => {
    // Asked from `assistant`; the node lives in `code`.
    const spy = fakeStore([node({ id: 'kg1', name: 'voice pipeline refactor', scope: 'code' })])
    const hits = await build(spy).searchSemantic('voice pipeline', {
      allowPrivate: true,
      workspace: 'assistant'
    })
    expect(hits.map((n) => n.id)).toContain('kg1')
  })

  it('NEVER widens scope for an external (whatsapp) surface, even if asked to', async () => {
    const spy = fakeStore([node({ id: 'a', name: 'alpha', scope: 'code' })])
    await build(spy).searchSemantic('alpha', {
      allowPrivate: false,
      workspace: 'whatsapp',
      crossWorkspace: true // explicitly requested — must still be refused
    })
    const scopes = spy.retrieveScopes[0] ?? []
    expect(scopes).not.toContain('code')
    expect(scopes).not.toContain('assistant')
    expect(scopes).toEqual(expect.arrayContaining(['whatsapp']))
  })

  it('excludes owner-private and secret nodes on an external surface', async () => {
    const spy = fakeStore([
      node({ id: 'pub', name: 'shared thing', scope: 'whatsapp' }),
      node({ id: 'priv', name: 'shared secret thing', scope: 'whatsapp', ownerPrivate: true }),
      node({ id: 'sec', name: 'shared token thing', scope: 'whatsapp', props: { sensitive: true } })
    ])
    const hits = await build(spy).searchSemantic('shared', { allowPrivate: false, workspace: 'whatsapp' })
    const ids = hits.map((n) => n.id)
    expect(ids).toContain('pub')
    expect(ids).not.toContain('priv')
    expect(ids).not.toContain('sec')
  })
})

describe('searchSemantic — hybrid retrieval', () => {
  it('surfaces a node the QUERY SHARES NO KEYWORDS WITH, via the embedding', async () => {
    // "deployment" appears nowhere in the node text, so FTS returns nothing; only
    // the semantic pool + cosine can find it. This is the RAG behaviour that a
    // re-sort of FTS output cannot produce.
    const spy = fakeStore([
      node({ id: 'far', name: 'Kokoro TTS engine', scope: 'code', mentionCount: 0, confidence: 0 }),
      node({ id: 'near', name: 'unrelated note', scope: 'code', mentionCount: 0, confidence: 0 })
    ], { lexical: [] })
    const embeddings = fakeEmbeddings(
      { 'kg:far': [1, 0], 'kg:near': [0, 1] }, // 'far' aligns with the query vector
      [1, 0]
    )
    const hits = await build(spy, embeddings).searchSemantic('deployment', {
      allowPrivate: true,
      workspace: 'code'
    })
    expect(hits[0]?.id).toBe('far')
  })

  it('merges lexical hits with the pool and de-duplicates by id', async () => {
    const shared = node({ id: 'dup', name: 'alpha note', scope: 'code' })
    const spy = fakeStore([shared], { lexical: [shared] })
    const hits = await build(spy).searchSemantic('alpha', { allowPrivate: true, workspace: 'code' })
    expect(hits.filter((n) => n.id === 'dup')).toHaveLength(1)
  })

  it('back-fills the LOCAL vector cache for candidates that lack a vector', async () => {
    const spy = fakeStore([node({ id: 'novec', name: 'needs a vector', scope: 'code' })])
    const embeddings = fakeEmbeddings({}) // no cached vectors at all
    await build(spy, embeddings).searchSemantic('needs', { allowPrivate: true, workspace: 'code' })
    expect(embeddings.cacheVectors).toHaveBeenCalled()
    const entries = (embeddings.cacheVectors as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0] as Array<{ key: string }>
    expect(entries.map((e) => e.key)).toContain('kg:novec')
  })

  it('degrades to LEXICAL ranking when semantic recall is disabled', async () => {
    const spy = fakeStore([node({ id: 'a', name: 'alpha note', scope: 'code' })])
    const off = { enabled: () => false } as unknown as IEmbeddingService
    const hits = await build(spy, off).searchSemantic('alpha', { allowPrivate: true, workspace: 'code' })
    expect(hits.map((n) => n.id)).toEqual(['a'])
  })

  it('degrades to LEXICAL ranking when the local model FAILS to embed', async () => {
    const spy = fakeStore([node({ id: 'a', name: 'alpha note', scope: 'code' })])
    const broken = {
      enabled: () => true,
      embed: async () => {
        throw new Error('model not installed')
      },
      getVectors: () => new Map(),
      cacheVectors: async () => undefined
    } as unknown as IEmbeddingService
    const hits = await build(spy, broken).searchSemantic('alpha', { allowPrivate: true, workspace: 'code' })
    expect(hits.map((n) => n.id)).toEqual(['a'])
  })

  it('returns [] for an empty query and respects the limit', async () => {
    const many = Array.from({ length: 30 }, (_, i) => node({ id: `n${i}`, name: `alpha ${i}`, scope: 'code' }))
    const svc = build(fakeStore(many))
    expect(await svc.searchSemantic('   ', { allowPrivate: true })).toEqual([])
    const hits = await svc.searchSemantic('alpha', { allowPrivate: true, workspace: 'code', limit: 3 })
    expect(hits).toHaveLength(3)
  })

  it('is a no-op without a database', async () => {
    const svc = new KnowledgeService(null, bus, identity, () => '/tmp', () => undefined, null)
    expect(await svc.searchSemantic('anything', { allowPrivate: true })).toEqual([])
  })
})

describe('rankNodes — the ranking shared by the pinned block and the RAG path', () => {
  const a = node({ id: 'a', name: 'alpha', mentionCount: 0, confidence: 0, updatedAt: Date.now() })
  const b = node({ id: 'b', name: 'beta', mentionCount: 0, confidence: 0, updatedAt: Date.now() })

  it('ranks a lexical keyword hit above a non-match', () => {
    const ranked = rankNodes([a, b], 'beta')
    expect(ranked[0]?.n.id).toBe('b')
  })

  it('applies the semantic term when a vector is available', () => {
    const vecs = new Map([
      ['kg:a', new Float32Array([1, 0])],
      ['kg:b', new Float32Array([0, 1])]
    ])
    const ranked = rankNodes([a, b], 'no lexical overlap', new Float32Array([1, 0]), vecs)
    expect(ranked[0]?.n.id).toBe('a')
  })

  it('boosts learned user preferences', () => {
    const pref = node({ id: 'p', name: 'gamma', mentionCount: 0, confidence: 0, props: { userPattern: true } })
    const plain = node({ id: 'q', name: 'delta', mentionCount: 0, confidence: 0 })
    expect(rankNodes([plain, pref], 'unrelated')[0]?.n.id).toBe('p')
  })

  it('is deterministic', () => {
    const once = rankNodes([a, b], 'alpha').map((r) => r.n.id)
    expect(rankNodes([a, b], 'alpha').map((r) => r.n.id)).toEqual(once)
  })
})

describe('searchSemantic — relevance floor (kills unrelated salience/recency noise)', () => {
  it('returns [] when NOTHING matches, instead of the salient/recent pool (the reported bug)', async () => {
    // Exactly the failure the user saw: a person-name query returned high-salience
    // chrome ("hi", "New session", the project node, a stray topic) that shares no
    // words with it. With the floor, none clear the bar → an honest empty result.
    const pool = [
      node({ id: 's1', type: 'session', name: 'hi', scope: 'global', mentionCount: 50 }),
      node({ id: 's2', type: 'session', name: 'New session', scope: 'global', mentionCount: 40 }),
      node({ id: 'p', type: 'project', name: 'om', scope: 'global', mentionCount: 99 }),
      node({ id: 't', type: 'topic', name: 'now complete the rest', scope: 'global', mentionCount: 30 })
    ]
    const spy = fakeStore(pool, { lexical: [] })
    const hits = await build(spy).searchSemantic('Sambit Suman Rath', { allowPrivate: true, workspace: 'assistant' })
    expect(hits).toEqual([])
  })

  it('returns the node that DOES match while dropping the salient noise beside it', async () => {
    const spy = fakeStore([
      node({ id: 'person', type: 'person', name: 'Sambit Suman Rath', scope: 'global' }),
      node({ id: 'noise', type: 'topic', name: 'now complete the rest', scope: 'global', mentionCount: 99 })
    ])
    const hits = await build(spy).searchSemantic('Sambit', { allowPrivate: true, workspace: 'assistant' })
    expect(hits.map((n) => n.id)).toEqual(['person'])
  })

  it('excludes structural session nodes even when their title matches the query', async () => {
    const spy = fakeStore([
      node({ id: 'sess', type: 'session', name: 'Sambit chat', scope: 'global' }),
      node({ id: 'per', type: 'person', name: 'Sambit Suman Rath', scope: 'global' })
    ])
    const ids = (await build(spy).searchSemantic('Sambit', { allowPrivate: true, workspace: 'assistant' })).map((n) => n.id)
    expect(ids).toContain('per')
    expect(ids).not.toContain('sess')
  })

  it('keeps a SEMANTIC-only match (no shared keywords) — the floor must not over-filter', async () => {
    // Regression guard the other direction: the floor admits a node the query
    // shares no words with when the embedding says it is genuinely close, so the
    // RAG behaviour still works.
    const spy = fakeStore(
      [node({ id: 'far', type: 'fact', name: 'Kokoro TTS engine', scope: 'code', mentionCount: 0, confidence: 0 })],
      { lexical: [] }
    )
    const embeddings = fakeEmbeddings({ 'kg:far': [1, 0] }, [1, 0]) // cosine 1.0 ≥ floor
    const hits = await build(spy, embeddings).searchSemantic('deployment', { allowPrivate: true, workspace: 'code' })
    expect(hits.map((n) => n.id)).toEqual(['far'])
  })
})

describe('searchSemantic — Option B: owner-directional WhatsApp recall', () => {
  it('an OWNER surface recalls a per-contact whatsapp#<jid> node via the scope prefix', async () => {
    const spy = fakeStore(
      [node({ id: 'c', type: 'person', name: 'Sambit Suman Rath', scope: 'whatsapp#123@s.whatsapp.net' })],
      { lexical: [] } // no lexical hit → must come from the prefixed pool
    )
    const hits = await build(spy).searchSemantic('Sambit', { allowPrivate: true, workspace: 'assistant' })
    expect(hits.map((n) => n.id)).toContain('c')
  })

  it('a WhatsApp (external) surface is NOT widened — it never gets owner scopes or prefixes', async () => {
    const spy = fakeStore(
      [
        node({ id: 'owner', type: 'fact', name: 'owner note', scope: 'assistant' }),
        node({ id: 'mine', type: 'person', name: 'owner note contact', scope: 'whatsapp#999@s.whatsapp.net' })
      ],
      { lexical: [] }
    )
    const hits = await build(spy).searchSemantic('owner note', { allowPrivate: false, workspace: 'whatsapp' })
    // The owner-scope node must never leak into a contact's recall, and the
    // external surface must not gain the cross-contact prefix either.
    expect(hits.map((n) => n.id)).not.toContain('owner')
    expect(hits.map((n) => n.id)).not.toContain('mine')
  })
})

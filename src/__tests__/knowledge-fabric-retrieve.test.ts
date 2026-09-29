import { describe, it, expect } from 'vitest'
import { KnowledgeFabric } from '../main/knowledge/fabric/KnowledgeFabric'
import { KnowledgeFabricSettings } from '@shared/settings'
import type {
  FabricHit,
  IEmbeddingService,
  IKnowledgeService,
  ILightRagBackend,
  IQdrantBackend,
  KgSearchHit
} from '../main/contracts'

/**
 * Regression for the reported "deep knowledge query timed out after 30s".
 *
 * `knowledge_query` fuses SQLite + Qdrant (fast) with a LightRAG LLM SYNTHESIS
 * (slow — it runs on the owner's connected model). The synthesis must be BOUNDED
 * so the structured evidence always returns well under the ReAct tool timeout,
 * instead of the whole tool aborting when the model is slow.
 */

const embeddings: IEmbeddingService = {
  enabled: () => true,
  embed: async (texts) => texts.map(() => new Float32Array([0.1, 0.2, 0.3])),
  getVectors: () => new Map(),
  cacheVectors: async () => {},
  dispose: () => {}
}

/** SQLite leg — returns one hit immediately. */
const knowledge = {
  searchSemanticScored: async (): Promise<KgSearchHit[]> => [
    {
      node: {
        id: 'n1',
        type: 'decision',
        name: 'Use Qdrant for hybrid retrieval',
        summary: 'decided in code',
        scope: 'code',
        ownerPrivate: false,
        confidence: 0.9,
        mentionCount: 2,
        createdAt: 1_690_000_000_000,
        updatedAt: 1_690_000_000_000
      },
      relevance: 0.8
    }
  ]
} as unknown as IKnowledgeService

/** Qdrant leg — returns one hit immediately. */
const qdrant: IQdrantBackend = {
  available: () => true,
  ensureReady: async () => true,
  upsert: async () => {},
  search: async (): Promise<FabricHit[]> => [
    { id: 'v1', title: 'Qdrant hybrid note', backend: 'vector', score: 0.7, scope: 'code', workspace: 'code' }
  ],
  delete: async () => {},
  dispose: () => {}
}

function makeFabric(lightrag: ILightRagBackend, queryTimeoutMs = 1000): KnowledgeFabric {
  const cfg = (): KnowledgeFabricSettings =>
    KnowledgeFabricSettings.parse({ enabled: true, lightrag: { queryTimeoutMs } })
  return new KnowledgeFabric(cfg, qdrant, lightrag, embeddings, knowledge)
}

describe('KnowledgeFabric.retrieve — bounded graph synthesis', () => {
  it('returns structured hits fast when the LightRAG synthesis hangs (no 30s stall)', async () => {
    // A LightRAG whose query never resolves — the pathological slow-model case.
    const hangingLightrag: ILightRagBackend = {
      available: () => true,
      ensureReady: async () => true,
      insert: async () => {},
      query: () => new Promise(() => {}), // never settles
      dispose: () => {}
    }
    const fabric = makeFabric(hangingLightrag, 1000) // budget = max(2000, 3000) = 3000ms
    const started = Date.now()
    const res = await fabric.retrieve('how did we decide on retrieval', { allowPrivate: true, limit: 5 })
    const elapsed = Date.now() - started

    // The whole thing must resolve WELL under the old 30s tool timeout.
    expect(elapsed).toBeLessThan(8_000)
    // Structured evidence still came back (the primary value).
    expect(res.hits.length).toBeGreaterThan(0)
    // The synthesis was skipped, honestly reported, not fabricated.
    expect(res.answer).toBeUndefined()
    expect(res.consulted).toContain('sqlite')
    expect(res.consulted).toContain('vector')
    expect(res.unavailable).toContain('graphrag')
  }, 15_000)

  it('includes the graph synthesis when it lands within budget', async () => {
    const fastLightrag: ILightRagBackend = {
      available: () => true,
      ensureReady: async () => true,
      insert: async () => {},
      query: async () => ({ answer: 'We chose Qdrant for dense+sparse hybrid search.', hits: [] }),
      dispose: () => {}
    }
    const fabric = makeFabric(fastLightrag, 5000)
    const res = await fabric.retrieve('retrieval decision', { allowPrivate: true, limit: 5 })
    expect(res.answer).toContain('Qdrant')
    expect(res.consulted).toContain('graphrag')
    expect(res.hits.length).toBeGreaterThan(0)
  })

  it('never runs the graph synthesis for a non-owner (external) surface', async () => {
    const spyLightrag: ILightRagBackend = {
      available: () => true,
      ensureReady: async () => true,
      insert: async () => {},
      query: async () => {
        throw new Error('graph leg must NOT run for external surfaces')
      },
      dispose: () => {}
    }
    const fabric = makeFabric(spyLightrag)
    const res = await fabric.retrieve('anything', { allowPrivate: false, workspace: 'whatsapp', scope: 'whatsapp#123', limit: 5 })
    expect(res.answer).toBeUndefined()
    expect(res.consulted).not.toContain('graphrag')
  })
})

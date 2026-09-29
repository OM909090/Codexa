import { describe, it, expect, afterAll } from 'vitest'
import { KnowledgeFabricBridge } from '../main/knowledge/fabric/KnowledgeFabricBridge'
import type { IEmbeddingService, IProviderService, ProviderStreamEvent } from '../main/contracts'
import { encodeSparse, sparseDot } from '../main/knowledge/fabric/sparse'

/**
 * Fake provider: streams two text chunks + a usage event, exactly like a real
 * provider turn, so the bridge's accumulation logic is exercised end to end.
 */
const provider: IProviderService = {
  listModels: async () => [],
  modelVision: () => 'unknown',
  contextWindowFor: () => 200_000,
  async *stream(): AsyncIterable<ProviderStreamEvent> {
    yield { type: 'text', text: 'Hello ' }
    yield { type: 'text', text: 'world' }
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } }
    yield { type: 'stop' }
  }
}

/** Fake local embedder: deterministic 3-dim vectors (stands in for bge-small). */
const embeddings: IEmbeddingService = {
  enabled: () => true,
  embed: async (texts: string[]) => texts.map((_, i) => new Float32Array([0.1 + i, 0.2, 0.3])),
  getVectors: () => new Map(),
  cacheVectors: async () => {},
  dispose: () => {}
}

const bridge = new KnowledgeFabricBridge(provider, embeddings)

afterAll(() => bridge.dispose())

describe('KnowledgeFabricBridge (Codexa LLM + local embedder for LightRAG)', () => {
  it('starts on loopback and returns a base url + token', async () => {
    const started = await bridge.ensureStarted()
    expect(started).toBeTruthy()
    expect(started!.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    expect(started!.token.length).toBeGreaterThan(16)
  })

  it('/v1/chat/completions accumulates Codexa provider stream into one reply', async () => {
    const { baseUrl, token } = (await bridge.ensureStarted())!
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }] })
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as {
      model: string
      choices: Array<{ message: { role: string; content: string } }>
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
    }
    expect(json.choices[0]!.message.content).toBe('Hello world')
    expect(json.choices[0]!.message.role).toBe('assistant')
    expect(json.model).toBe('test-model')
    expect(json.usage.total_tokens).toBe(7)
  })

  it('/v1/embeddings returns Codexa local-embedder vectors (OpenAI shape)', async () => {
    const { baseUrl, token } = (await bridge.ensureStarted())!
    const res = await fetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'bge-small-en-v1.5', input: ['alpha', 'beta'] })
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { data: Array<{ index: number; embedding: number[] }> }
    expect(json.data).toHaveLength(2)
    expect(json.data[0]!.embedding).toHaveLength(3)
    expect(json.data[1]!.embedding[0]).toBeCloseTo(1.1) // 0.1 + index(1)
  })

  it('rejects requests without the bearer token (401)', async () => {
    const { baseUrl } = (await bridge.ensureStarted())!
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })
    })
    expect(res.status).toBe(401)
  })

  it('/health is open (no token)', async () => {
    const { baseUrl } = (await bridge.ensureStarted())!
    const origin = new URL(baseUrl).origin
    const res = await fetch(`${origin}/health`)
    expect(res.status).toBe(200)
  })
})

describe('offline sparse encoder (Qdrant lexical half)', () => {
  it('is deterministic and self-similar', () => {
    const a = encodeSparse('WhatsApp reconnect controller stale socket')
    const b = encodeSparse('WhatsApp reconnect controller stale socket')
    expect(a.indices).toEqual(b.indices)
    // L2-normalized ⇒ self dot-product ≈ 1.
    expect(sparseDot(a, a)).toBeCloseTo(1, 5)
  })

  it('scores overlapping text above unrelated text', () => {
    const q = encodeSparse('how did I fix the whatsapp connection')
    const related = encodeSparse('fixed the whatsapp connection by reconnecting the socket')
    const unrelated = encodeSparse('the kokoro voice model synthesizes speech offline')
    expect(sparseDot(q, related)).toBeGreaterThan(sparseDot(q, unrelated))
  })

  it('returns an empty vector for empty/stopword-only text', () => {
    expect(encodeSparse('   ').indices).toHaveLength(0)
    expect(encodeSparse('the a of to').indices).toHaveLength(0)
  })
})

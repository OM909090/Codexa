import { describe, it, expect, afterAll } from 'vitest'
import { QdrantBackend } from '../main/knowledge/fabric/QdrantBackend'
import { encodeSparse } from '../main/knowledge/fabric/sparse'
import { KnowledgeFabricSettings } from '@shared/settings'

/**
 * LIVE integration test for the Qdrant half of the knowledge fabric.
 *
 * It runs ONLY when a real Qdrant is reachable on 127.0.0.1:6333 (checked at
 * import time); otherwise the whole suite self-SKIPS, so it is safe in CI / on a
 * machine without Qdrant. When Qdrant IS up it exercises the REAL QdrantBackend
 * end to end: create the dense+sparse collection, upsert points with full
 * payloads, run a hybrid (dense+sparse RRF) query, and verify ranking, the
 * datetime/workspace/scope payload round-trip, scope filtering, and the
 * owner-private gate.
 */
const QDRANT_URL = 'http://127.0.0.1:6333'
const COLLECTION = `codexa_live_${Date.now()}`

async function qdrantUp(): Promise<boolean> {
  try {
    const res = await fetch(`${QDRANT_URL}/readyz`)
    return res.ok
  } catch {
    return false
  }
}

const up = await qdrantUp()
const suite = up ? describe : describe.skip
if (!up) console.warn('[qdrant.live] Qdrant not reachable on 127.0.0.1:6333 — skipping live fabric test')

/** A 384-dim one-hot dense vector (matches the fabric's embedDim). */
function unit(i: number, dim = 384): Float32Array {
  const v = new Float32Array(dim)
  v[i] = 1
  return v
}

const cfg = (): KnowledgeFabricSettings =>
  KnowledgeFabricSettings.parse({ enabled: true, qdrant: { url: QDRANT_URL, collection: COLLECTION } })

const backend = new QdrantBackend(cfg)

afterAll(async () => {
  backend.dispose()
  // Best-effort teardown of the throwaway collection.
  try {
    await fetch(`${QDRANT_URL}/collections/${COLLECTION}`, { method: 'DELETE' })
  } catch {
    /* ignore */
  }
})

suite('QdrantBackend (live hybrid dense+sparse over a real Qdrant)', () => {
  it('connects + creates the dense+sparse collection', async () => {
    expect(await backend.ensureReady()).toBe(true)
    expect(backend.available()).toBe(true)
  })

  it('upserts points and returns the best hybrid match with full payload', async () => {
    await backend.upsert([
      {
        doc: {
          id: 'a',
          text: 'whatsapp reconnect controller stale socket',
          title: 'WhatsApp reconnect fix',
          type: 'decision',
          workspace: 'code',
          scope: 'code',
          sessionId: 's-183',
          createdAt: 1_690_000_000_000,
          ownerPrivate: false,
          provenance: 'kg:decision'
        },
        dense: unit(0),
        sparse: encodeSparse('whatsapp reconnect controller stale socket')
      },
      {
        doc: {
          id: 'b',
          text: 'kokoro local voice synthesis offline',
          title: 'Kokoro voice',
          type: 'fact',
          workspace: 'assistant',
          scope: 'assistant',
          ownerPrivate: false
        },
        dense: unit(1),
        sparse: encodeSparse('kokoro local voice synthesis offline')
      },
      {
        doc: {
          id: 'c',
          text: 'private owner note about billing credentials',
          title: 'Owner billing note',
          type: 'fact',
          workspace: 'code',
          scope: 'code',
          ownerPrivate: true
        },
        dense: unit(2),
        sparse: encodeSparse('private owner note about billing credentials')
      }
    ])

    const hits = await backend.search({
      dense: unit(0),
      sparse: encodeSparse('whatsapp reconnect controller'),
      limit: 5,
      scopes: ['code', 'assistant', 'global'],
      allowPrivate: true
    })
    expect(hits.length).toBeGreaterThan(0)
    const top = hits[0]!
    expect(top.id).toBe('a')
    expect(top.backend).toBe('vector')
    // datetime / session / workspace / scope round-trip from the payload.
    expect(top.workspace).toBe('code')
    expect(top.scope).toBe('code')
    expect(top.sessionId).toBe('s-183')
    expect(top.when).toBe(1_690_000_000_000)
    expect(top.type).toBe('decision')
    expect(top.score).toBeGreaterThan(0)
  })

  it('honours the scope filter', async () => {
    const hits = await backend.search({
      dense: unit(1),
      sparse: encodeSparse('kokoro voice'),
      limit: 5,
      scopes: ['assistant'],
      allowPrivate: true
    })
    const ids = hits.map((h) => h.id)
    expect(ids).toContain('b')
    expect(ids).not.toContain('a') // 'a' is scope=code, filtered out
  })

  it('hides owner-private points from a non-owner query, shows them to the owner', async () => {
    const external = await backend.search({
      dense: unit(2),
      sparse: encodeSparse('private owner note billing'),
      limit: 5,
      scopes: ['code'],
      allowPrivate: false
    })
    expect(external.map((h) => h.id)).not.toContain('c')

    const owner = await backend.search({
      dense: unit(2),
      sparse: encodeSparse('private owner note billing'),
      limit: 5,
      scopes: ['code'],
      allowPrivate: true
    })
    expect(owner.map((h) => h.id)).toContain('c')
  })

  it('deletes points', async () => {
    await backend.delete(['a', 'b', 'c'])
    const hits = await backend.search({
      dense: unit(0),
      sparse: encodeSparse('whatsapp reconnect controller'),
      limit: 5,
      scopes: ['code', 'assistant', 'global'],
      allowPrivate: true
    })
    expect(hits.map((h) => h.id)).not.toContain('a')
  })
})

import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KnowledgeFabricIngestor,
  migrateCursors,
  type MessageCorpusReader
} from '../main/knowledge/fabric/KnowledgeFabricIngestor'
import {
  classifyLightRagInsert,
  lightRagFileSource,
  lightRagErrorDetail,
  parseRetryAfterMs
} from '../main/knowledge/fabric/LightRagBackend'
import type {
  FabricRetrieveResult,
  GraphInsertOutcome,
  IKnowledgeFabric,
  IngestDoc,
  VectorIndexOutcome
} from '../main/contracts'

/**
 * The content ingestor feeds owner CONVERSATION CONTENT into the fabric
 * (per-message → vector, per-session window → graph), skips the external
 * WhatsApp surface, marks owner docs private, and advances ONE CURSOR PER LEG so
 * a failure in one backend can never stall — or re-run — the other.
 */
class FakeFabric implements IKnowledgeFabric {
  vectorDocs: IngestDoc[] = []
  graphDocs: IngestDoc[] = []
  vectorOutcome: () => VectorIndexOutcome = () => ({ status: 'indexed', count: 0 })
  graphOutcome: (doc: IngestDoc) => GraphInsertOutcome = () => ({ status: 'inserted' })
  enabled(): boolean {
    return true
  }
  vectorIngestEnabled(): boolean {
    return true
  }
  graphIngestEnabled(): boolean {
    return true
  }
  async indexVectors(docs: IngestDoc[]): Promise<VectorIndexOutcome> {
    const out = this.vectorOutcome()
    if (out.status === 'indexed') this.vectorDocs.push(...docs)
    return out.status === 'indexed' ? { status: 'indexed', count: docs.length } : out
  }
  async insertGraph(doc: IngestDoc): Promise<GraphInsertOutcome> {
    const out = this.graphOutcome(doc)
    if (out.status === 'inserted' || out.status === 'duplicate') this.graphDocs.push(doc)
    return out
  }
  async retrieve(): Promise<FabricRetrieveResult> {
    return { query: '', hits: [], consulted: [], unavailable: [] }
  }
  dispose(): void {}
}

const corpus: MessageCorpusReader = {
  listSessions: () => [
    { id: 's-assistant', title: 'AdSense for DevToolHub', workspace: 'assistant', createdAt: 1 },
    { id: 's-wa', title: 'contact chat', workspace: 'whatsapp', createdAt: 2 }
  ],
  messagesForSessionAfter: (sessionId, afterId) => {
    const all =
      sessionId === 's-assistant'
        ? [
            { id: 1, sessionId, role: 'user', content: 'Did we apply for Google AdSense for DevToolHub?', createdAt: 10 },
            { id: 2, sessionId, role: 'assistant', content: 'Yes — DevToolHub was submitted for AdSense review; status pending.', createdAt: 11 },
            { id: 3, sessionId, role: 'user', content: 'ok', createdAt: 12 } // below MIN_CHARS → not a doc, but advances the cursor
          ]
        : sessionId === 's-wa'
          ? [{ id: 5, sessionId, role: 'user', content: 'hello there from an external contact chat', createdAt: 20 }]
          : []
    return all.filter((m) => m.id > afterId)
  }
}

let seq = 0
const newCursorPath = (): string => join(tmpdir(), `codexa-ingest-cursor-${process.pid}-${Date.now()}-${seq++}.json`)
const paths: string[] = []
afterEach(() => {
  for (const p of paths.splice(0)) {
    try {
      if (existsSync(p)) rmSync(p)
    } catch {
      /* ignore */
    }
  }
})

function cursorsAt(p: string): Record<string, { v: number; g: number; gTo?: number }> {
  const raw = JSON.parse(readFileSync(p, 'utf8')) as { version: number; sessions: Record<string, { v: number; g: number; gTo?: number }> }
  expect(raw.version).toBe(2)
  return raw.sessions
}

describe('KnowledgeFabricIngestor', () => {
  it('ingests owner conversation content, skips whatsapp, marks private, advances both cursors', async () => {
    const cursorPath = newCursorPath()
    paths.push(cursorPath)
    const fabric = new FakeFabric()
    const ingestor = new KnowledgeFabricIngestor(fabric, corpus, cursorPath, () => true)
    await ingestor.runPass()

    expect(fabric.vectorDocs.map((d) => d.id).sort()).toEqual(['msg:1', 'msg:2'])
    expect(fabric.vectorDocs.every((d) => d.workspace === 'assistant' && d.ownerPrivate === true)).toBe(true)
    expect(fabric.vectorDocs.some((d) => d.sessionId === 's-wa')).toBe(false)
    expect(fabric.graphDocs.some((d) => d.sessionId === 's-wa')).toBe(false)

    expect(fabric.graphDocs).toHaveLength(1)
    const g = fabric.graphDocs[0]!
    expect(g.text).toContain('DevToolHub')
    expect(g.id).toBe('session:s-assistant:1-3:0')
    // A unique, filename-safe LightRAG identity — never the session title,
    // which is what collided (409) forever.
    expect(g.fileSource).toBe(lightRagFileSource(g.id))
    expect(g.fileSource).not.toContain('AdSense')
    // Deterministic timestamp (the window's), so a retry is byte-identical.
    expect(g.createdAt).toBe(12)

    const cursors = cursorsAt(cursorPath)
    expect(cursors['s-assistant']).toEqual({ v: 3, g: 3 })
    expect(cursors['s-wa']).toBeUndefined()

    const status = ingestor.status()
    expect(status.vector.indexed).toBe(2)
    expect(status.graph.inserted).toBe(1)
  })

  it('treats a LightRAG duplicate as success and a rejected document as skipped (never an infinite retry)', async () => {
    const cursorPath = newCursorPath()
    paths.push(cursorPath)
    const fabric = new FakeFabric()
    fabric.graphOutcome = () => ({ status: 'rejected', reason: 'HTTP 422' })
    const ingestor = new KnowledgeFabricIngestor(fabric, corpus, cursorPath, () => true)
    await ingestor.runPass()
    expect(cursorsAt(cursorPath)['s-assistant']!.g).toBe(3)
    expect(ingestor.status().graph.rejected).toBe(1)

    const cursorPath2 = newCursorPath()
    paths.push(cursorPath2)
    const fabric2 = new FakeFabric()
    fabric2.graphOutcome = () => ({ status: 'duplicate' })
    const ingestor2 = new KnowledgeFabricIngestor(fabric2, corpus, cursorPath2, () => true)
    await ingestor2.runPass()
    expect(cursorsAt(cursorPath2)['s-assistant']!.g).toBe(3)
    expect(ingestor2.status().graph.duplicates).toBe(1)
  })

  it('pauses ONLY the failing leg: a busy LightRAG does not stop vectors, and the graph window is pinned', async () => {
    const cursorPath = newCursorPath()
    paths.push(cursorPath)
    const fabric = new FakeFabric()
    fabric.graphOutcome = () => ({ status: 'busy', reason: 'backlog full', retryAfterMs: 30_000 })
    let now = 1_000_000
    const ingestor = new KnowledgeFabricIngestor(fabric, corpus, cursorPath, () => true, () => now)
    await ingestor.runPass()
    const c = cursorsAt(cursorPath)['s-assistant']!
    expect(c.v).toBe(3) // vectors advanced
    expect(c.g).toBe(0) // graph did not
    expect(c.gTo).toBe(3) // …but its window is pinned for an exact retry
    expect(ingestor.status().graph.pausedUntil).toBeGreaterThan(now)

    // Within the backoff nothing is re-sent.
    now += 20_000
    await ingestor.runPass()
    expect(fabric.graphDocs).toHaveLength(0)

    // After it, the SAME window is retried and completes.
    now += 10 * 60_000
    fabric.graphOutcome = () => ({ status: 'inserted' })
    await ingestor.runPass()
    expect(fabric.graphDocs.map((d) => d.id)).toEqual(['session:s-assistant:1-3:0'])
    expect(cursorsAt(cursorPath)['s-assistant']).toEqual({ v: 3, g: 3 })
  })

  it('does not re-embed messages already indexed when only the graph leg failed', async () => {
    const cursorPath = newCursorPath()
    paths.push(cursorPath)
    const fabric = new FakeFabric()
    fabric.graphOutcome = () => ({ status: 'unavailable', reason: 'LightRAG down' })
    let now = 5_000_000
    const ingestor = new KnowledgeFabricIngestor(fabric, corpus, cursorPath, () => true, () => now)
    await ingestor.runPass()
    expect(fabric.vectorDocs).toHaveLength(2)
    now += 60 * 60_000
    await ingestor.runPass()
    // The second pass re-tried the graph, but did NOT embed msg:1/msg:2 again.
    expect(fabric.vectorDocs).toHaveLength(2)
  })

  it('migrates a v1 cursor file (both legs start at the old position)', async () => {
    expect(migrateCursors({ a: 10, b: 0, c: 'x' })).toEqual({ a: { v: 10, g: 10 } })
    expect(migrateCursors({ version: 2, sessions: { a: { v: 4, g: 2, gTo: 3 } } })).toEqual({ a: { v: 4, g: 2, gTo: 3 } })
    const cursorPath = newCursorPath()
    paths.push(cursorPath)
    writeFileSync(cursorPath, JSON.stringify({ 's-assistant': 3 }))
    const fabric = new FakeFabric()
    const ingestor = new KnowledgeFabricIngestor(fabric, corpus, cursorPath, () => true)
    await ingestor.runPass()
    expect(fabric.vectorDocs).toHaveLength(0)
    expect(fabric.graphDocs).toHaveLength(0)
  })

  it('is a no-op when disabled', async () => {
    const cursorPath = newCursorPath()
    paths.push(cursorPath)
    const fabric = new FakeFabric()
    const ingestor = new KnowledgeFabricIngestor(fabric, corpus, cursorPath, () => false)
    await ingestor.runPass()
    expect(fabric.vectorDocs).toHaveLength(0)
    expect(fabric.graphDocs).toHaveLength(0)
    expect(existsSync(cursorPath)).toBe(false)
  })
})

describe('LightRAG insert classification', () => {
  it('maps the real LightRAG responses to precise outcomes', () => {
    expect(classifyLightRagInsert(200, '')).toEqual({ status: 'inserted' })
    expect(
      classifyLightRagInsert(409, "Document storage already contains 'x.txt' (Status: processed). Delete the existing record before re-inserting.")
    ).toEqual({ status: 'duplicate' })
    expect(classifyLightRagInsert(409, 'Pipeline is busy').status).toBe('busy')
    expect(classifyLightRagInsert(429, 'capacity', 5_000)).toMatchObject({ status: 'busy', retryAfterMs: 5_000 })
    expect(classifyLightRagInsert(503, '').status).toBe('busy')
    expect(classifyLightRagInsert(422, 'text cannot be empty').status).toBe('rejected')
    expect(classifyLightRagInsert(400, 'A valid file_source is required').status).toBe('rejected')
    expect(classifyLightRagInsert(401, '').status).toBe('unavailable')
    expect(classifyLightRagInsert(500, 'boom').status).toBe('unavailable')
  })

  it('builds unique, filename-safe sources that survive LightRAG basename normalization', () => {
    const a = lightRagFileSource('session:ws:assistant-1:1-40:0')
    const b = lightRagFileSource('session:ws:assistant-1:1-40:1')
    expect(a).not.toBe(b)
    for (const s of [a, b, lightRagFileSource('weird/../title\nwith\tcontrol'), lightRagFileSource('')]) {
      expect(s).toMatch(/^codexa_[A-Za-z0-9._-]+\.txt$/)
      expect(s).not.toContain('/')
    }
  })

  it('extracts FastAPI error details and Retry-After values', () => {
    expect(lightRagErrorDetail('{"detail":"Document storage already contains \'x\'"}')).toContain('already contains')
    expect(lightRagErrorDetail('{"detail":[{"msg":"text cannot be empty"}]}')).toBe('text cannot be empty')
    expect(lightRagErrorDetail('plain')).toBe('plain')
    expect(parseRetryAfterMs('30')).toBe(30_000)
    expect(parseRetryAfterMs(null)).toBeUndefined()
  })
})

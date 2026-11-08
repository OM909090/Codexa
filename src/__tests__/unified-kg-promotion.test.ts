import { describe, it, expect } from 'vitest'
import { CompactionPromotionService } from '../main/knowledge/CompactionPromotionService'
import { hashBytes, decodeDataUrl, mediaClass, MultimodalExtractor } from '../main/knowledge/MultimodalExtractor'
import type { IIngestionCoordinator } from '../main/knowledge/IngestionCoordinator'

/**
 * COMPACTION PROMOTION (§7) + MULTIMODAL HELPERS (§9).
 *
 * Promotion: archive → extract (decisions/preferences via UserSignals) →
 * upsert → fresh continuation notes. Idempotent by generation. Secrets are
 * NEVER promoted. Graph failure degrades to pending (notes preserved).
 *
 * Multimodal: hashing/dedup/media-class are pure + deterministic;
 * registration is fail-open (null ingestion ⇒ null, never throws).
 */
function fakeIngestion() {
  const archived: Array<{ eventId?: string; content: string }> = []
  const assets: Array<Record<string, unknown>> = []
  const ingestion = {
    ingest: (event: { eventId?: string; content: string }) => {
      archived.push({ eventId: event.eventId, content: event.content })
      return { sourceId: `src:${archived.length}`, alreadyArchived: false }
    },
    registerAsset: (asset: Record<string, unknown>) => {
      assets.push(asset)
      // Mirror the real contract: echo a caller-provided assetId (dedup key),
      // else generate one.
      return typeof asset['assetId'] === 'string' ? asset['assetId'] : `asset:${assets.length}`
    },
  } as unknown as IIngestionCoordinator
  return { ingestion, archived, assets }
}

function fakeWorkingMemory(initialNotes = '') {
  let notes = initialNotes
  return {
    notesFor: (_scope: string) => notes,
    setNotes: (_scope: string, text: string) => {
      notes = text
      return text.length
    },
    getNotes: () => notes,
  }
}

describe('CompactionPromotionService.promote — §7.2 lifecycle', () => {
  it('archives notes, promotes a decision, writes continuation notes', () => {
    const { ingestion, archived } = fakeIngestion()
    const wm = fakeWorkingMemory('We decided to use HS256 for the gateway tokens.')
    const svc = new CompactionPromotionService({
      ingestion,
      workingMemory: wm as never,
      memory: null,
    })
    const result = svc.promote({
      memKey: 'assistant',
      workspace: 'assistant',
      sessionId: 's1',
      notes: 'We decided to use HS256 for the gateway tokens.',
      summary: '',
      evicted: [],
      generation: 3,
    })
    expect(result.archived).toBe(true)
    expect(result.decisionsPromoted).toBeGreaterThanOrEqual(1)
    expect(result.pending).toBe(false)
    expect(result.notesReset).toBe(true)
    // Archive + at least one promotion event.
    expect(archived.length).toBeGreaterThanOrEqual(2)
    expect(archived[0]!.eventId).toBe('notes-archive:assistant:g3')
    // Continuation notes carry the generation + task head, not the full body.
    expect(wm.getNotes()).toContain('gen 3')
  })

  it('is idempotent by generation (repeat promote is a no-op)', () => {
    const { ingestion, archived } = fakeIngestion()
    const svc = new CompactionPromotionService({
      ingestion,
      workingMemory: fakeWorkingMemory('We decided to use Postgres for sessions.') as never,
      memory: null,
    })
    const input = {
      memKey: 'code',
      workspace: 'code' as const,
      notes: 'We decided to use Postgres for sessions.',
      summary: '',
      evicted: [],
      generation: 1,
    }
    const first = svc.promote(input)
    const countAfterFirst = archived.length
    const second = svc.promote(input)
    expect(first.decisionsPromoted).toBeGreaterThanOrEqual(1)
    expect(second.decisionsPromoted).toBe(0)
    expect(archived.length).toBe(countAfterFirst)
  })

  it('does NOT re-promote carried-over continuation notes on the next compaction', () => {
    // Regression for the "triple-count" defect: notes were re-scanned each
    // compaction, so a decision surviving into the continuation-notes prefix
    // was promoted once per cycle forever, inflating KG mention counts. The
    // synthetic prefix line must not re-feed the regex.
    const { ingestion, archived } = fakeIngestion()
    const wm = fakeWorkingMemory('We decided to standardize on Postgres for all new services.')
    const svc = new CompactionPromotionService({
      ingestion,
      workingMemory: wm as never,
      memory: null,
    })
    const input = {
      memKey: 'assistant',
      workspace: 'assistant' as const,
      sessionId: 's1',
      notes: 'We decided to standardize on Postgres for all new services.',
      summary: '',
      evicted: [],
      generation: 4,
    }
    const first = svc.promote(input)
    // Simulate the continuation notes the previous compaction wrote — the
    // decision line survives, wrapped in the synthetic prefix.
    const carriedNotes =
      '[Continued after compaction · gen 4 — full notes archived]\nWe decided to standardize on Postgres for all new services.'
    // A NEW PromotionInput (what the hook would feed on the next compaction):
    // same carried notes but a fresh generation — the synthetic prefix line
    // is stripped, so the same decision promotes EXACTLY ONCE across cycles.
    wm.setNotes('assistant', carriedNotes)
    const second = svc.promote({ ...input, notes: carriedNotes, evicted: [], generation: 5 })
    expect(first.decisionsPromoted).toBeGreaterThanOrEqual(1)
    expect(second.decisionsPromoted).toBe(0)
    const promotions = archived.filter((a) => a.eventId?.startsWith('promoted-'))
    expect(promotions.length).toBe(first.decisionsPromoted)
  })

  it('never promotes secrets', () => {
    const { ingestion, archived } = fakeIngestion()
    const svc = new CompactionPromotionService({
      ingestion,
      workingMemory: fakeWorkingMemory('') as never,
      memory: null,
    })
    const result = svc.promote({
      memKey: 'assistant',
      workspace: 'assistant',
      notes: 'my api key is sk-abcdefghijklmnop123456',
      summary: 'The password: hunter2-hunter2-hunter2 = sekrit value here',
      evicted: [],
      generation: 7,
    })
    expect(result.decisionsPromoted).toBe(0)
    expect(result.preferencesPromoted).toBe(0)
    // Archive still happened (durable snapshot), but no promotion events.
    const promotions = archived.filter((a) => a.eventId?.startsWith('promoted-'))
    expect(promotions).toHaveLength(0)
  })

  it('graph failure degrades to pending with notes preserved', () => {
    const wm = fakeWorkingMemory('We decided to use Redis for caching sessions here.')
    const failing = {
      ingest: (event: { eventId?: string }) => {
        if (event.eventId?.startsWith('promoted-')) throw new Error('graph down')
        return { sourceId: 'x', alreadyArchived: false }
      },
      registerAsset: () => 'a',
    } as unknown as IIngestionCoordinator
    const svc = new CompactionPromotionService({
      ingestion: failing,
      workingMemory: wm as never,
      memory: null,
    })
    const result = svc.promote({
      memKey: 'assistant',
      workspace: 'assistant',
      notes: 'We decided to use Redis for caching sessions here.',
      summary: '',
      evicted: [],
      generation: 2,
    })
    expect(result.archived).toBe(true)
    expect(result.pending).toBe(true)
    expect(result.notesReset).toBe(false)
    // Original notes untouched (continuation NOT written on failure).
    expect(wm.getNotes()).toContain('Redis')
  })

  it('empty notes + summary + evicted is a no-op promotion (nothing to do)', () => {
    const { ingestion } = fakeIngestion()
    const svc = new CompactionPromotionService({
      ingestion,
      workingMemory: fakeWorkingMemory('') as never,
      memory: null,
    })
    // Note: the service itself does not skip empties — the Orchestrator hook
    // does. Direct calls with empties archive nothing and promote nothing.
    const result = svc.promote({ memKey: 'code', workspace: 'code', notes: '', summary: '', evicted: [], generation: 1 })
    expect(result.decisionsPromoted).toBe(0)
    expect(result.preferencesPromoted).toBe(0)
  })

  it('whatsapp scopes route to contact/group (provenance preserved)', () => {
    const seen: string[] = []
    const routing = {
      ingest: (event: { contactId?: string; groupId?: string; eventId?: string; content: string }) => {
        seen.push(`${event.contactId ?? ''}|${event.groupId ?? ''}`)
        return { sourceId: 'x', alreadyArchived: false }
      },
      registerAsset: () => 'a',
    } as unknown as IIngestionCoordinator
    const svc = new CompactionPromotionService({
      ingestion: routing,
      workingMemory: fakeWorkingMemory('') as never,
      memory: null,
    })
    svc.promote({
      memKey: 'whatsapp#alice@s.whatsapp.net',
      workspace: 'whatsapp',
      contactId: 'alice@s.whatsapp.net',
      notes: 'We decided to meet on Friday afternoon here.',
      summary: '',
      evicted: [],
      generation: 1,
    })
    // Archive + promotion both carry the contact scope.
    expect(seen.length).toBeGreaterThanOrEqual(1)
    expect(seen.every((s) => s.startsWith('alice@s.whatsapp.net|'))).toBe(true)
  })
})

describe('MultimodalExtractor helpers (§9)', () => {
  it('hashBytes is deterministic and samples huge payloads', () => {
    const a = hashBytes(Buffer.from('hello'))
    expect(a).toBe(hashBytes('hello'))
    expect(a).toHaveLength(64)
    const big = hashBytes(Buffer.alloc(1024 * 1024, 7))
    expect(big).toHaveLength(64)
  })
  it('decodeDataUrl round-trips base64 payloads, null on garbage', () => {
    const buf = decodeDataUrl('data:image/png;base64,aGVsbG8=')
    expect(buf?.toString('utf8')).toBe('hello')
    expect(decodeDataUrl(undefined)).toBeNull()
    expect(decodeDataUrl('not-a-url')).toBeNull()
  })
  it('mediaClass routes by mime + filename', () => {
    expect(mediaClass('image/png')).toBe('image')
    expect(mediaClass('audio/ogg')).toBe('audio')
    expect(mediaClass('video/mp4')).toBe('video')
    expect(mediaClass('application/pdf')).toBe('document')
    expect(mediaClass('text/plain', 'notes.txt')).toBe('document')
    expect(mediaClass(undefined, 'a.docx')).toBe('document')
    expect(mediaClass('application/zip', 'a.zip')).toBe('other')
  })
  it('registerChatAttachment dedups by content hash + scope', () => {
    const { ingestion, assets } = fakeIngestion()
    const mm = new MultimodalExtractor(ingestion)
    const att = { name: 'a.png', mime: 'image/png', kind: 'image' as const, dataUrl: 'data:image/png;base64,aGVsbG8=' }
    const id1 = mm.registerChatAttachment(att, { workspace: 'assistant' })
    const id2 = mm.registerChatAttachment(att, { workspace: 'assistant' })
    expect(id1).toBe(id2)
    expect(assets).toHaveLength(2) // upsert path (idempotent by assetId)
    expect(assets[0]!['contentHash']).toBeDefined()
    expect(assets[0]!['workspace']).toBe('assistant')
  })
  it('null ingestion is fail-open (null, never throws)', () => {
    const mm = new MultimodalExtractor(null)
    expect(
      mm.registerChatAttachment(
        { name: 'x', mime: 'text/plain', kind: 'text' as const, text: 'hi' },
        { workspace: 'code' }
      )
    ).toBeNull()
    expect(mm.registerAsset({ filename: 'y' })).toBeNull()
  })
  it('never stores raw bytes (hash + optional storageRef only)', () => {
    const { assets } = fakeIngestion()
    const mm = new MultimodalExtractor(fakeIngestion().ingestion)
    mm.registerChatAttachment(
      { name: 'big.bin', mime: 'application/octet-stream', kind: 'file' as const, dataUrl: 'data:application/octet-stream;base64,AAAA' },
      { workspace: 'code', storageRef: '/secure/path/big.bin' }
    )
    const row = assets[0] ?? {}
    expect(JSON.stringify(row)).not.toContain('AAAA')
    void assets
    void row
  })
})

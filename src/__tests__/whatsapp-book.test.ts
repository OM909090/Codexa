/**
 * Capture pass → MemoryBook bootstrap parity.
 *
 * Pins the contract: when memoryBook is passed to captureFromTurn, every
 * extracted item lands in BOTH identity notes (the unified identity store)
 * AND a scoped memory book under `whatsapp#<jid>`. DM and group JIDs both work
 * — nothing in the bounding scope prevents a group-scoped book bootstrap.
 */
import { describe, it, expect, vi } from 'vitest'
import { captureFromTurn, MAX_FACTS_PER_TURN, type CaptureInput } from '../main/services/whatsapp/capturePass'

function makeProvider(raw: unknown) {
  return {
    stream: vi.fn(async function* () {
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
      yield { type: 'text', text }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 40, costUsd: 0 } }
    })
  } as never
}

function makeIdentity() {
  const written: Array<{ id: string; text: string; label?: string; scope?: string }> = []
  return {
    addMemory(text: string, opts?: { label?: string; scope?: string }) {
      const item = { id: `n-${written.length}`, text, label: opts?.label, scope: opts?.scope }
      written.push(item)
      return item as never
    },
    listMemories(scope?: string) {
      return written.filter((m) => (scope ? m.scope === scope : true)).map((m) => ({
        id: m.id, text: m.text, label: m.label, scope: m.scope, createdAt: 1
      }) as never)
    },
    updateProfile() { return {} as never },
    getProfile() { return undefined },
    getOwner: () => ({ name: 'Om', callMe: 'Om', about: 'owner-secret' } as never)
  } as never
}

interface BookEntryWrite { scope: string; chapterId: string; title: string; provenance?: string | null }
interface BookWrite { bookId: string; title: string; chapterId: string }
function makeBook() {
  const books = new Map<string, { id: string; scope: string; title: string; kind: string }>()
  const entries: BookEntryWrite[] = []
  const chapters = new Map<string, { id: string; bookId: string; title: string }>()
  let count = 0
  const svc = {
    ensureBook(scope: string, title: string, opts?: { kind?: string; summary?: string }) {
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      const id = `bk:${scope}:${slug}`
      if (!books.has(id)) {
        books.set(id, { id, scope, title, kind: opts?.kind ?? 'collection' })
      }
      return books.get(id)! as never
    },
    ensureChapter(bookId: string, title: string) {
      const id = `ch:${bookId}:${title.toLowerCase().replace(/\s+/g, '-')}`
      if (!chapters.has(id)) chapters.set(id, { id, bookId, title })
      return chapters.get(id)! as never
    },
    addEntry(input: { scope: string; chapterId: string; title: string; provenance?: string | null; recordKind?: string; confidence?: number; importance?: number }) {
      entries.push({ scope: input.scope, chapterId: input.chapterId, title: input.title, provenance: input.provenance ?? null })
      return { id: `en:${++count}`, chapterId: input.chapterId, title: input.title, detail: null, recordKind: 'fact', recordRef: null, provenance: input.provenance ?? null, confidence: 0.8, importance: 0.5, isCurrent: true, supersededBy: null, verifiedAt: null, createdAt: 0, updatedAt: 0, scope: input.scope } as never
    },
    // Unused in tests — present so the shape matches IMemoryBookService
    getLibrary: () => ({ scope: '', books: [], loadedAt: 0 }),
    renderIndex: () => '',
    renderSharedProxyIndex: () => '',
    bootstrap: () => null,
    verifyEntry: () => {},
    removeScope: () => {},
    listRevisions: () => []
  }
  return { svc, books, chapters, entries }
}

const USER_LINE = 'Hey, I\'ll be at Bandra office on Friday 2–6pm for the founder meet, bring the pitch deck'
const AGENT_REPLY = 'Noted. I\'ll have the deck ready by Thursday evening.'

function cap(provider: ReturnType<typeof makeProvider>, identity: ReturnType<typeof makeIdentity>, book: ReturnType<typeof makeBook>['svc'], jid: string) {
  const input: CaptureInput = {
    jid,
    userLine: USER_LINE,
    agentReply: AGENT_REPLY,
    provider,
    identity,
    memoryBook: book as never,
    waId: 'w1'
  }
  return captureFromTurn(input)
}

describe('capture pass — memory book bootstrap parity (DM vs group)', () => {
  it('writes every fact into the book under scope whatsapp#<dm-jid>', async () => {
    const provider = makeProvider({
      facts: [{ text: 'Goes to Bandra office Friday', evidence: 'Bandra office', confidence: 0.9, kind: 'person' }]
    })
    const identity = makeIdentity()
    const { svc, entries } = makeBook()
    const res = await cap(provider, identity, svc, '123@s.whatsapp.net')
    expect(res.wrote).toBe(1)
    expect(entries.length).toBe(1)
    expect(entries[0]?.scope).toBe('whatsapp#123@s.whatsapp.net')
    expect(entries[0]?.title).toContain('Bandra office')
  })

  it('writes every fact into the book under scope whatsapp#<group-jid>', async () => {
    const provider = makeProvider({
      facts: [{ text: 'Decided to push Q1 deadline', evidence: 'founder meet', confidence: 0.9, kind: 'commitment' }]
    })
    const identity = makeIdentity()
    const { svc, entries } = makeBook()
    const res = await cap(provider, identity, svc, '456@g.us')
    expect(res.wrote).toBe(1)
    expect(entries.length).toBe(1)
    expect(entries[0]?.scope).toBe('whatsapp#456@g.us')
    expect(entries[0]?.title).toContain('Q1 deadline')
  })

  it('creates the book idempotently on first write only', async () => {
    const provider = makeProvider({
      facts: [{ text: 'Likes concise async', evidence: 'founder meet', confidence: 0.9, kind: 'preference' }]
    })
    const identity = makeIdentity()
    const { svc, books } = makeBook()
    await cap(provider, identity, svc, '123@s.whatsapp.net')
    expect(books.size).toBe(1)
    expect([...books.values()][0]?.title).toContain('preference')
  })

  it('no-op when memoryBook is absent — identity notes still written', async () => {
    const provider = makeProvider({
      facts: [{ text: 'Likes concise replies', evidence: 'founder meet', confidence: 0.9, kind: 'preference' }]
    })
    const identity = makeIdentity()
    const input: CaptureInput = {
      jid: '123@s.whatsapp.net',
      userLine: USER_LINE,
      agentReply: AGENT_REPLY,
      provider,
      identity,
      waId: 'w1'
    }
    const res = await captureFromTurn(input)
    expect(res.wrote).toBe(1)
    // No throw, no crash — memoryBook simply absent.
  })

  it('writes a bounded number of facts per turn (MAX_FACTS_PER_TURN cap)', async () => {
    const provider = makeProvider({
      facts: Array.from({ length: MAX_FACTS_PER_TURN + 2 }, (_, i) => ({
        text: `Fact ${i} relevant to founder meet`,
        evidence: 'founder meet',
        confidence: 0.9,
        kind: 'person'
      }))
    })
    const identity = makeIdentity()
    const { svc, entries } = makeBook()
    await cap(provider, identity, svc, '123@s.whatsapp.net')
    expect(entries.length).toBeLessThanOrEqual(MAX_FACTS_PER_TURN)
  })
})

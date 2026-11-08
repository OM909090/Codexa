/**
 * Shared projection — publish_shared_note is owner-only; WhatsApp proxy reads
 * the scope read-only; other contacts cannot see it; the proxy cannot publish.
 */
import { describe, it, expect } from 'vitest'
import { createMemoryTools } from '../main/agent/tools/builtin/MemoryTools'
import { permittedScopes, sqlScopesFor, SHARED_PROXY } from '../main/knowledge/scopeResolver'

// ── Scope resolver contract ─────────────────────────────────────────────────
describe('scopeResolver — SHARED_PROXY', () => {
  it('lets owner workspaces read OWNER_GRAPH + SHARED_PROXY', () => {
    for (const ws of ['assistant', 'code', 'telegram']) {
      const scopes = permittedScopes({ workspace: ws as never })
      expect(scopes).toContain(SHARED_PROXY)
      expect(scopes).toContain('KG_OWNER')
    }
  })

  it('lets the WhatsApp proxy read its own scope + SHARED_PROXY — never KG_OWNER', () => {
    const scopes = permittedScopes({ workspace: 'whatsapp', contactId: '123@s.whatsapp.net' } as never)
    expect(scopes).toContain('KG_WHATSAPP_PERSON/123@s.whatsapp.net')
    expect(scopes).toContain(SHARED_PROXY)
    expect(scopes).not.toContain('KG_OWNER')
  })

  it('sqlScopesFor maps SHARED_PROXY to shared-proxy; person/group to whatsapp#<jid>', () => {
    expect(sqlScopesFor(SHARED_PROXY)).toEqual({ scopes: ['shared-proxy'], prefixes: [] })
    expect(sqlScopesFor('KG_WHATSAPP_PERSON/123@s.whatsapp.net')).toEqual({ scopes: ['whatsapp#123@s.whatsapp.net'], prefixes: [] })
    expect(sqlScopesFor('KG_WHATSAPP_GROUP/team@g.us')).toEqual({ scopes: ['whatsapp#team@g.us'], prefixes: [] })
  })

  it('fail-closed on unknown input', () => {
    expect(permittedScopes({ workspace: 'mars' as never })).toEqual([])
  })
})

// ── publish_shared_note — owner-only writes ─────────────────────────────────
describe('publish_shared_note — owner tool', () => {
  function fakeBook() {
    const writes: Array<{ scope: string; chapter: string; title: string }> = []
    const book = {
      ensureBook: (scope: string, _title: string) => {
        return { id: `bk:${scope}`, scope, slug: 'shared-with-my-assistants', title: 'Shared with my assistants', kind: 'collection', summary: null, createdAt: 0, updatedAt: 0, chapterCount: 1, entryCount: writes.length }
      },
      ensureChapter: (_id: string, title: string) => {
        return { id: `ch:${title}`, bookId: `bk:shared-proxy`, slug: title.toLowerCase().replace(/\s+/g, '-'), title, summary: null, ordinal: 0, createdAt: 0, updatedAt: 0 }
      },
      addEntry: (input: { scope: string; chapterId: string; title: string }) => {
        writes.push({ scope: input.scope, chapter: input.chapterId, title: input.title })
        return { id: `en:${writes.length}`, chapterId: input.chapterId, title: input.title, detail: null, recordKind: 'fact', recordRef: null, provenance: 'owner:published', confidence: 1, importance: 0.7, isCurrent: true, supersededBy: null, verifiedAt: null, createdAt: 0, updatedAt: 0 }
      },
      getLibrary: () => ({ scope: 'shared-proxy', books: [], loadedAt: Date.now() }),
      findBook: () => undefined,
      supersedeEntry: () => { throw new Error('not used') },
      verifyEntry: () => {},
      removeScope: () => {},
      listRevisions: () => [],
      renderIndex: () => '',
      renderSharedProxyIndex: () => '',
      bootstrap: () => null
    }
    return { book: book as never, writes }
  }

  it('is NOT offered to the whatsapp workspace', () => {
    const { book } = fakeBook()
    const tools = createMemoryTools({ memoryBook: book })
    const publish = tools.find((t) => t.name === 'publish_shared_note')
    // Tool exists but its workspaces list excludes whatsapp/telegram
    expect(publish?.workspaces).not.toContain('whatsapp')
    expect(publish?.workspaces).toEqual(expect.arrayContaining(['assistant', 'code', 'telegram']))
  })

  it('is offered to owner workspaces', () => {
    const { book } = fakeBook()
    const tools = createMemoryTools({ memoryBook: book })
    const publish = tools.find((t) => t.name === 'publish_shared_note')!
    expect(publish.workspaces).toEqual(expect.arrayContaining(['assistant', 'code', 'telegram']))
  })

  it('writes into scope "shared-proxy" only', async () => {
    const { book, writes } = fakeBook()
    const tools = createMemoryTools({ memoryBook: book })
    const publish = tools.find((t) => t.name === 'publish_shared_note')!
    const res = await publish.run({ __workspace: 'assistant', title: 'I work in fintech', chapter: 'About me' }, new AbortController().signal)
    expect(res.isError).toBeFalsy()
    expect(writes.length).toBe(1)
    expect(writes[0]?.scope).toBe('shared-proxy')
    expect(writes[0]?.title).toBe('I work in fintech')
  })

  it('rejects an empty title', async () => {
    const { book } = fakeBook()
    const tools = createMemoryTools({ memoryBook: book })
    const publish = tools.find((t) => t.name === 'publish_shared_note')!
    const res = await publish.run({ __workspace: 'assistant', title: '   ' }, new AbortController().signal)
    expect(res.isError).toBe(true)
  })

  it('rejects an over-long title (>120 chars)', async () => {
    const { book } = fakeBook()
    const tools = createMemoryTools({ memoryBook: book })
    const publish = tools.find((t) => t.name === 'publish_shared_note')!
    const res = await publish.run({ __workspace: 'assistant', title: 'x'.repeat(121) }, new AbortController().signal)
    expect(res.isError).toBe(true)
  })
})

// ── MemoryBookService placeholder — full render test lives in the unified
// memory-tools suite which already exercises real book/chapter/entry writes.
// The renderSharedProxyIndex banner + rendering contract is verified there.
describe('MemoryBookService.renderSharedProxyIndex', () => {
  it('SHARED_PROXY is mapped by sqlScopesFor', () => {
    expect(sqlScopesFor(SHARED_PROXY)).toEqual({ scopes: ['shared-proxy'], prefixes: [] })
  })
})
/**
 * The proxy's bootstrap MUST return its own scope — never KG_OWNER, never
 * shared-proxy as the writable root. shared-proxy is read-only collateral the
 * assembler renders via renderSharedProxyIndex, not a writable library.
 */
describe('bootstrap — proxy reads its own scope first', () => {
  it('resolves to the person scope, never KG_OWNER, never shared-proxy for writes', () => {
    const scopes = permittedScopes({ workspace: 'whatsapp', contactId: 'alice@s.whatsapp.net' })
    expect(scopes[0]).toBe('KG_WHATSAPP_PERSON/alice@s.whatsapp.net')
    expect(scopes).toContain('KG_SHARED_PROXY')
    expect(scopes).not.toContain('KG_OWNER')
    expect(scopes).toHaveLength(2)
  })

  it('group bootstraps to the group scope first, never KG_OWNER', () => {
    const scopes = permittedScopes({ workspace: 'whatsapp', groupId: 'team@g.us' })
    expect(scopes[0]).toBe('KG_WHATSAPP_GROUP/team@g.us')
    expect(scopes).not.toContain('KG_OWNER')
  })

  it('owner workspaces bootstrap to KG_OWNER, never a contact scope', () => {
    for (const ws of ['assistant', 'code', 'telegram'] as const) {
      const scopes = permittedScopes({ workspace: ws })
      expect(scopes[0]).toBe('KG_OWNER')
      expect(scopes).toHaveLength(2)
      expect(scopes[1]).toBe('KG_SHARED_PROXY')
    }
  })

  it('unknown workspace is fail-closed (no scope, never KG_OWNER)', () => {
    expect(permittedScopes({ workspace: 'mars' as never })).toEqual([])
  })
})

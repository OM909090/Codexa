import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { MemoryBookService } from '../main/knowledge/MemoryBookService'
import type { DatabaseService } from '../main/core/DatabaseService'

/**
 * MEMORY LIBRARY MECHANICS — branching, superseding and chapter maintenance,
 * driven end-to-end through the SHIPPED schema.
 *
 * These are the operations that can silently corrupt a memory: superseding must
 * not lose the old value, a branch must not leak contested evidence into the
 * canonical read path, and a split/merge must move entries rather than delete
 * them. Asserting them through fakes would prove nothing about the SQL, so this
 * extracts the real DDL from `DatabaseService.ts` (not a copy) and runs the real
 * service against `node:sqlite` — better-sqlite3 is built for Electron's ABI and
 * cannot load under vitest.
 */

const SRC = readFileSync(fileURLToPath(new URL('../main/core/DatabaseService.ts', import.meta.url)), 'utf8')

/** The `CREATE TABLE IF NOT EXISTS <table> (…);` statement as shipped (comment-aware). */
function ddl(table: string): string {
  const head = `CREATE TABLE IF NOT EXISTS ${table} (`
  const start = SRC.indexOf(head)
  if (start < 0) throw new Error(`no DDL for ${table}`)
  let depth = 0
  let out = ''
  for (let i = start; i < SRC.length; i++) {
    if (SRC.startsWith('--', i)) {
      i = SRC.indexOf('\n', i)
      out += '\n'
      continue
    }
    const ch = SRC[i]!
    out += ch
    if (ch === '(') depth++
    if (ch === ')' && --depth === 0) return `${out};`
  }
  throw new Error(`unterminated DDL for ${table}`)
}

/** Every shipped index for the library tables, so the real ones are exercised. */
function indexes(): string[] {
  return [...SRC.matchAll(/(CREATE (?:UNIQUE )?INDEX IF NOT EXISTS idx_ukg_ml_\w+[\s\S]*?;)/g)].map((m) => m[1]!)
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

function open(): { db: DatabaseSync; svc: DatabaseService } {
  const db = new DatabaseSync(':memory:')
  for (const t of ['ukg_ml_books', 'ukg_ml_chapters', 'ukg_ml_entries', 'ukg_ml_revisions', 'ukg_ml_branches']) {
    db.exec(ddl(t))
  }
  for (const i of indexes()) db.exec(i)
  // The branch column is added by the migration helper AFTER the DDL, in the same
  // transaction — reproduced here so the tests run the real column layout.
  addColumnIfMissing(db, 'ukg_ml_entries', 'branch_id', 'TEXT')
  return { db, svc: { raw: db } as unknown as DatabaseService }
}

const SCOPE = 'KG_OWNER'

/** A book + chapter with one fact, the common starting point for these tests. */
function seed(svc: MemoryBookService, title = 'Project Atlas uses PostgreSQL'): string {
  const book = svc.ensureBook(SCOPE, 'Projects', { kind: 'project' })
  const chapter = svc.ensureChapter(book.id, 'Stack')
  return svc.addEntry({ scope: SCOPE, chapterId: chapter.id, title, importance: 0.8 }).id
}

describe('memory library — superseding', () => {
  it('retires the old fact but KEEPS it, and points at the replacement', () => {
    const { svc } = open()
    const svcBook = new MemoryBookService(svc)
    const id = seed(svcBook)

    const { old, next } = svcBook.supersedeEntry(SCOPE, id, { title: 'Project Atlas uses SQLite' }, 'migrated 12 Oct')

    // The new fact is current; the old one is retired, NOT deleted.
    const chapter = svcBook.getLibrary(SCOPE).books[0]!.chapters[0]!
    expect(chapter.entries.map((e) => e.title)).toEqual(['Project Atlas uses SQLite'])
    expect(old.isCurrent).toBe(false)
    expect(old.supersededBy).toBe(next.id)

    // The retired row is still on disk — that is the whole point of superseding.
    const stillThere = svc.raw
      .prepare('SELECT is_current, superseded_by FROM ukg_ml_entries WHERE id = ?')
      .get(id) as { is_current: number; superseded_by: string }
    expect(stillThere.is_current).toBe(0)
    expect(stillThere.superseded_by).toBe(next.id)
  })

  it('refuses to supersede an entry that does not exist', () => {
    const { svc } = open()
    expect(() => new MemoryBookService(svc).supersedeEntry(SCOPE, 'nope', { title: 'x' })).toThrow(/No memory entry/)
  })
})

describe('memory library — branching contested evidence', () => {
  it('keeps the canonical fact current and hides the competing claim from the read path', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const id = seed(book)

    const { branch } = book.openBranch({
      scope: SCOPE,
      baseEntryId: id,
      title: 'Project Atlas uses MongoDB',
      rationale: 'Two sources disagree; the migration note predates the changelog.'
    })

    // The canonical fact is untouched and still what an agent reads.
    const chapter = book.getLibrary(SCOPE).books[0]!.chapters[0]!
    expect(chapter.entries.map((e) => e.title)).toEqual(['Project Atlas uses PostgreSQL'])
    // The competing claim is NOT in the canonical listing — that is the guarantee
    // a branch exists to provide.
    expect(chapter.entries.some((e) => e.branchId === branch.id)).toBe(false)

    // …but it is retrievable as an open branch, for a human or an agent to judge.
    const openOnes = book.openBranches(SCOPE)
    expect(openOnes).toHaveLength(1)
    expect(openOnes[0]!.base.title).toBe('Project Atlas uses PostgreSQL')
    expect(openOnes[0]!.alternatives.map((a) => a.title)).toEqual(['Project Atlas uses MongoDB'])
  })

  it('promote settles it in favour of the branch and keeps the loser in history', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const id = seed(book)
    const { branch } = book.openBranch({ scope: SCOPE, baseEntryId: id, title: 'Uses MongoDB' })

    book.resolveBranch(SCOPE, branch.id, 'promote')

    const chapter = book.getLibrary(SCOPE).books[0]!.chapters[0]!
    expect(chapter.entries.map((e) => e.title)).toEqual(['Uses MongoDB'])
    // Both versions remain on disk.
    const rows = svc.raw.prepare('SELECT title, is_current FROM ukg_ml_entries').all() as Array<{ title: string; is_current: number }>
    expect(rows).toHaveLength(2)
    expect(rows.filter((r) => r.is_current === 1)).toHaveLength(1)
    expect(book.openBranches(SCOPE)).toHaveLength(0)
  })

  it('discard leaves the canonical fact standing and retires the competing claim', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const id = seed(book)
    const { branch } = book.openBranch({ scope: SCOPE, baseEntryId: id, title: 'Uses MongoDB' })

    book.resolveBranch(SCOPE, branch.id, 'discard')

    const chapter = book.getLibrary(SCOPE).books[0]!.chapters[0]!
    expect(chapter.entries.map((e) => e.title)).toEqual(['Project Atlas uses PostgreSQL'])
    const rows = svc.raw.prepare('SELECT title FROM ukg_ml_entries').all() as Array<{ title: string }>
    expect(rows).toHaveLength(2) // nothing destroyed
  })

  it('refuses to branch an entry that is itself inside a branch', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const id = seed(book)
    const { entry } = book.openBranch({ scope: SCOPE, baseEntryId: id, title: 'Uses MongoDB' })
    expect(() => book.openBranch({ scope: SCOPE, baseEntryId: entry.id, title: 'Uses Redis' })).toThrow(
      /already inside a branch/
    )
  })

  it('cannot settle the same branch twice', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const id = seed(book)
    const { branch } = book.openBranch({ scope: SCOPE, baseEntryId: id, title: 'Uses MongoDB' })
    book.resolveBranch(SCOPE, branch.id, 'discard')
    expect(() => book.resolveBranch(SCOPE, branch.id, 'promote')).toThrow(/already discarded/)
  })
})

describe('memory library — chapter maintenance', () => {
  it('splits by MOVING entries, never deleting them', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const b = book.ensureBook(SCOPE, 'Projects')
    const ch = book.ensureChapter(b.id, 'Stack')
    book.addEntry({ scope: SCOPE, chapterId: ch.id, title: 'uses PostgreSQL' })
    const c = book.addEntry({ scope: SCOPE, chapterId: ch.id, title: 'runs on Fly.io' })

    const r = book.splitChapter(b.id, ch.id, { title: 'Hosting', entryIds: [c.id] })
    expect(r.moved).toBe(1)

    const chapters = book.getLibrary(SCOPE).books[0]!.chapters
    const from = chapters.find((x) => x.id === ch.id)!
    const to = chapters.find((x) => x.id === r.to.id)!
    expect(from.entries.map((e) => e.title)).toEqual(['uses PostgreSQL'])
    expect(to.entries.map((e) => e.title)).toEqual(['runs on Fly.io'])
    // Nothing lost: still two rows overall.
    expect(svc.raw.prepare('SELECT COUNT(*) AS n FROM ukg_ml_entries').get()).toEqual({ n: 2 })
  })

  it('refuses a split that names no current entry of that chapter', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const b = book.ensureBook(SCOPE, 'Projects')
    const ch = book.ensureChapter(b.id, 'Stack')
    expect(() => book.splitChapter(b.id, ch.id, { title: 'X', entryIds: ['ghost'] })).toThrow(/current entries/)
  })

  it('merges chapters by moving every entry into the target', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const b = book.ensureBook(SCOPE, 'Projects')
    const from = book.ensureChapter(b.id, 'Stack')
    const into = book.ensureChapter(b.id, 'Hosting')
    book.addEntry({ scope: SCOPE, chapterId: from.id, title: 'uses PostgreSQL' })
    book.addEntry({ scope: SCOPE, chapterId: into.id, title: 'runs on Fly.io' })

    const r = book.mergeChapters(b.id, from.id, into.id)
    expect(r.moved).toBe(1)
    const target = book.getLibrary(SCOPE).books[0]!.chapters.find((x) => x.id === into.id)!
    expect(target.entries.map((e) => e.title).sort()).toEqual(['runs on Fly.io', 'uses PostgreSQL'])
  })

  it('will not merge a chapter into itself, or across books', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const b1 = book.ensureBook(SCOPE, 'Projects')
    const b2 = book.ensureBook(SCOPE, 'People')
    const c1 = book.ensureChapter(b1.id, 'Stack')
    const c2 = book.ensureChapter(b2.id, 'Contacts')
    expect(() => book.mergeChapters(b1.id, c1.id, c1.id)).toThrow(/into itself/)
    expect(() => book.mergeChapters(b1.id, c1.id, c2.id)).toThrow(/same book/)
  })

  it('rename refuses to collide with an existing chapter title', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const b = book.ensureBook(SCOPE, 'Projects')
    const a = book.ensureChapter(b.id, 'Stack')
    book.ensureChapter(b.id, 'Hosting')
    expect(() => book.renameChapter(b.id, a.id, 'Hosting')).toThrow(/already has a chapter/)
    expect(book.renameChapter(b.id, a.id, 'Data Layer').title).toBe('Data Layer')
  })
})

describe('memory library — isolation and audit', () => {
  it('keeps scopes apart: one scope never sees another scope\'s facts', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const owner = book.ensureBook('KG_OWNER', 'Projects')
    const ch = book.ensureChapter(owner.id, 'Stack')
    book.addEntry({ scope: 'KG_OWNER', chapterId: ch.id, title: 'OWNER SECRET' })

    const alice = book.ensureBook('KG_WHATSAPP_PERSON/alice@s.whatsapp.net', 'Notes')
    const ach = book.ensureChapter(alice.id, 'General')
    book.addEntry({ scope: 'KG_WHATSAPP_PERSON/alice@s.whatsapp.net', chapterId: ach.id, title: 'ALICE FACT' })

    // The TOC shows structure, never facts — so assert isolation on what each
    // scope actually resolves to, and on the rendered index for leakage.
    const aliceFacts = book
      .getLibrary('KG_WHATSAPP_PERSON/alice@s.whatsapp.net')
      .books.flatMap((b) => b.chapters.flatMap((c) => c.entries.map((e) => e.title)))
    expect(aliceFacts).toEqual(['ALICE FACT'])
    expect(book.renderIndex('KG_WHATSAPP_PERSON/alice@s.whatsapp.net')).not.toContain('OWNER SECRET')
    expect(book.renderIndex('KG_OWNER')).not.toContain('ALICE FACT')
    const ownerFacts = book.getLibrary('KG_OWNER').books.flatMap((b) => b.chapters.flatMap((c) => c.entries.map((e) => e.title)))
    expect(ownerFacts).toEqual(['OWNER SECRET'])
  })

  it('NEVER lets WhatsApp content reach the owner scope (privacy)', async () => {
    // This property used to be pinned by the legacy memory-book migration suite
    // (unified-kg-migration.test.ts), which was removed along with the
    // deterministic writers it drove. The property itself is unchanged and
    // still enforced — by the scope the tools derive from the conversation — so
    // it is pinned here against the library that now owns the data.
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const contact = 'KG_WHATSAPP_PERSON/37387774259264@lid'
    const c = book.ensureBook(contact, 'Notes')
    const cc = book.ensureChapter(c.id, 'General')
    book.addEntry({ scope: contact, chapterId: cc.id, title: 'CONTACT PRIVATE DETAIL' })

    // The contact's own scope holds it…
    const contactFacts = book.getLibrary(contact).books.flatMap((b) => b.chapters.flatMap((x) => x.entries.map((e) => e.title)))
    expect(contactFacts).toEqual(['CONTACT PRIVATE DETAIL'])

    // …and the owner scope never does, whatever the title.
    const owner = book.ensureBook('KG_OWNER', 'Notes')
    const oc = book.ensureChapter(owner.id, 'General')
    book.addEntry({ scope: 'KG_OWNER', chapterId: oc.id, title: 'OWNER FACT' })
    const ownerFacts = book.getLibrary('KG_OWNER').books.flatMap((b) => b.chapters.flatMap((x) => x.entries.map((e) => e.title)))
    expect(ownerFacts).toEqual(['OWNER FACT'])
    expect(ownerFacts).not.toContain('CONTACT PRIVATE DETAIL')
  })

  it('a scope wipe clears books, chapters, entries, branches and revisions', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    const id = seed(book)
    book.openBranch({ scope: SCOPE, baseEntryId: id, title: 'Uses MongoDB' })

    book.removeScope(SCOPE)

    for (const t of ['ukg_ml_books', 'ukg_ml_chapters', 'ukg_ml_entries', 'ukg_ml_branches', 'ukg_ml_revisions']) {
      const n = (svc.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n
      expect(n, `${t} must be empty after a privacy wipe`).toBe(0)
    }
  })

  it('exposes NO deterministic writer — the library is agent-written only', () => {
    // The invariant, pinned structurally. The library used to expose
    // `upsertEntry`, `syncFromKg` and the three `index*Memory` helpers, which
    // filed facts in without anyone deciding they belonged there. They are gone
    // as METHODS, so a future contributor cannot quietly re-add a writer and
    // claim it was "just a mirror".
    const { svc } = open()
    const api = new MemoryBookService(svc) as unknown as Record<string, unknown>
    for (const gone of ['upsertEntry', 'syncFromKg', 'indexOwnerMemory', 'indexWhatsAppMemory', 'indexGroupMemory']) {
      expect(api[gone], `${gone} must not exist — the library has one writer: the agent`).toBeUndefined()
    }
    // What IS there: the agent-facing operations.
    for (const kept of ['ensureBook', 'ensureChapter', 'addEntry', 'supersedeEntry', 'openBranch', 'resolveBranch']) {
      expect(typeof api[kept], `${kept} is the agent's interface`).toBe('function')
    }
  })

  it('records a revision for every agent-driven change', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)

    book.ensureBook(SCOPE, 'Projects', { kind: 'project' })
    book.ensureChapter(book.getLibrary(SCOPE).books[0]!.id, 'Stack')
    const revisions = book.listRevisions(SCOPE)
    expect(revisions.length).toBeGreaterThan(0)
    // Every revision names what it touched, so a reorganization stays inspectable.
    expect(revisions[0]!.targetKind).toMatch(/book|chapter|entry/)
    expect(revisions[0]!.createdAt).toBeGreaterThan(0)
  })

  it('caps the injected table of contents and says so, instead of being silently cut', () => {
    const { svc } = open()
    const book = new MemoryBookService(svc)
    for (let i = 0; i < 60; i++) book.ensureBook(SCOPE, `Book ${i}`)
    const toc = book.renderIndex(SCOPE)
    expect(toc).toContain('further book(s) not listed here')
    expect(toc).toContain('read_memory_book')
  })
})
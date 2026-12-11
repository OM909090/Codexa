import { createLogger } from '@shared/logger'
import { clamp01, slugify as baseSlugify } from '@shared/utils'
import type { WorkspaceId } from '@shared/types'
import type { DatabaseService } from '../core/DatabaseService'
import { MemoryLibraryRepository, type BookRow, type BookSummary, type BranchRow, type ChapterRow, type EntryRow } from '../db/repositories/MemoryLibraryRepository'
import { permittedScopes, SHARED_PROXY } from './scopeResolver'
import { report } from '../core/ErrorReporter'

const log = createLogger('knowledge:memory-book')

/**
 * MEMORY LIBRARY SERVICE — the navigational layer the agents maintain themselves.
 *
 * WHAT CHANGED AND WHY
 * ────────────────────
 * This used to be a FLAT index: one `ukg_memory_index` row per fact, filed under
 * one of a fixed 24-value `MemoryBookCategory` union. The enum was the ceiling —
 * an agent could not file "a note about my reading habits" because no such
 * category existed, and the only way to add one was a code change and a release.
 *
 * On the real database that model had visibly decayed: of 708 rows, 497 sat in
 * the `note` fallback and dozens more had spilled into ad-hoc categories
 * (`voice-rule`, `secret`, `shipped-reel`) that were not in the declared union at
 * all — the category column had become free text, and the index had stopped
 * routing anything.
 *
 * The library model replaces it with a hierarchy the agent extends at runtime:
 *
 *   Book        — a durable subject the agent titles (a person, a project, a topic)
 *   Chapter     — a section within a book; created, split, renamed as evidence grows
 *   Entry       — one durable fact, filed under a chapter, with provenance
 *
 * ORGANIZATION IS THE AGENT'S JOB. There is deliberately no background librarian
 * and no scheduled reorganization pass: the agent that just learned something
 * knows why it matters and when a chapter has outgrown itself, and it acts
 * in-band through the memory tools. This service is only the storage those tools
 * sit on — it never invents structure of its own.
 *
 * The old table is left in place, unread, so this migration is reversible without
 * a database restore.
 */

/** Book kinds an agent may declare. Free-form by design, but these are the seeds. */
export const BOOK_KINDS = ['topic', 'person', 'project', 'document', 'decision', 'experience', 'collection'] as const
export type BookKind = (typeof BOOK_KINDS)[number]

/** A book plus its chapters — the shape the tools and renderer work with. */
export interface LibraryBook extends BookSummary {
  chapters: LibraryChapter[]
}

/** A chapter plus its live entries. */
export interface LibraryChapter extends ChapterRow {
  entries: EntryRow[]
}

/** The whole library for one scope. */
export interface MemoryLibrary {
  scope: string
  books: LibraryBook[]
  loadedAt: number
}

/**
 * URL/file-safe slug. Collisions are resolved by the caller (append a short
 * disambiguator), so this only has to be stable and readable — the id, not the
 * slug, is the primary key.
 */
const slugify = (s: string): string => baseSlugify(s, 60, 'untitled')

export interface IMemoryBookService {
  // ── agent-facing writes ────────────────────────────────────────────────────
  /** Find or create a book by title. Idempotent on (scope, slug). */
  ensureBook(scope: string, title: string, opts?: { kind?: BookKind; summary?: string }): BookSummary
  /** Find or create a chapter under a book. Idempotent on (bookId, slug). */
  ensureChapter(bookId: string, title: string, opts?: { summary?: string }): ChapterRow
  /** File one durable fact under a chapter. */
  addEntry(input: {
    scope: string
    chapterId: string
    title: string
    detail?: string
    recordKind?: string
    recordRef?: string
    provenance?: string
    confidence?: number
    importance?: number
  }): EntryRow
  /** Retire an entry in favour of a replacement, keeping both rows. */
  supersedeEntry(scope: string, entryId: string, replacement: { title: string; detail?: string; provenance?: string }, reason?: string): { old: EntryRow; next: EntryRow }
  /** Open a contested alternative reading of a fact, for review. */
  openBranch(input: { scope: string; baseEntryId: string; title: string; detail?: string; rationale?: string; confidence?: number; importance?: number; provenance?: string }): { branch: BranchRow; entry: EntryRow }
  /** Branches still awaiting a decision. */
  openBranches(scope: string): Array<{ branch: BranchRow; base: EntryRow; alternatives: EntryRow[] }>
  /** Settle a branch: the branch was right ('promote') or the canonical entry stands ('discard'). */
  resolveBranch(scope: string, branchId: string, decision: 'promote' | 'discard'): { branch: BranchRow; canonical: EntryRow }
  /** Rename a chapter in place. */
  renameChapter(bookId: string, chapterId: string, title: string): ChapterRow
  /** Move entries into a new chapter beside this one. */
  splitChapter(bookId: string, chapterId: string, opts: { title: string; entryIds: string[]; summary?: string }): { from: ChapterRow; to: ChapterRow; moved: number }
  /** Merge one chapter into another in the same book. */
  mergeChapters(bookId: string, fromChapterId: string, intoChapterId: string): { moved: number; into: ChapterRow }
  /** Resolve a book by title or slug (fuzzy), for tool arguments. */
  findBook(scope: string, nameOrSlug: string): BookSummary | undefined

  // ── reads ──────────────────────────────────────────────────────────────────
  getLibrary(scope: string): MemoryLibrary
  /** The compact table of contents injected into the system prompt. */
  renderIndex(scope: string, opts?: { maxBooks?: number }): string
  /**
   * The owner-published shared projection — a curated slice of the owner's
   * life the WhatsApp proxy may read (never write). Rendered with a provenance
   * banner so the proxy knows this is the OWNER's curated projection, not the
   * owner's raw memory. Empty string when the owner has published nothing.
   */
  renderSharedProxyIndex(): string
  /** Load the appropriate library for a workspace/contact/group. */
  bootstrap(opts: { workspace: WorkspaceId | string; contactId?: string; groupId?: string }): MemoryLibrary | null

  // ── maintenance ────────────────────────────────────────────────────────────
  /**
   * Mark an entry as freshly confirmed (refreshes `verified_at`). Kept as a
   * deliberate part of the service contract: the library is the curated layer,
   * and expiry-salience ranking needs the "last confirmed by the agent/owner"
   * signal to avoid recalling stale facts forever. Not currently bound to an
   * IPC control — verification happens implicitly on re-encounter; this is the
   * explicit owner/agent primitive for the cases that need it.
   */
  verifyEntry(id: string): void
  removeScope(scope: string): void
  listRevisions(scope: string, limit?: number): ReturnType<MemoryLibraryRepository['listRevisions']>

  // ── legacy adapters: REMOVED ──────────────────────────────────────────────
  //
  // This service used to expose deterministic writers — `upsertEntry`,
  // `syncFromKg` and the three `index*Memory` helpers — that filed facts into
  // the library without anyone deciding they belonged there. They are GONE, not
  // merely unused: the library has exactly one writer, the agent, through the
  // memory tools. Removing the methods is what makes that a structural
  // guarantee rather than a convention a future contributor can quietly undo.
  //
  // The knowledge graph is unaffected and keeps its own extraction, evidence and
  // recall — it is the substrate; the library is the curated layer above it.
}

/** Default chapter for entries that arrive without one. */
const DEFAULT_CHAPTER = 'General'

/**
 * How many books the injected table of contents may name.
 *
 * The TOC goes into EVERY turn and competes for the same volatile budget as
 * identity, notes, knowledge and the digest. Left unbounded it is a slow-motion
 * failure: the library grows, the block outgrows its share, and
 * `budgetVolatileBlocks` silently sheds it — leaving the agent with no memory
 * structure at all while the rows are still there. So the TOC is capped and
 * SAYS it is capped, rather than being truncated invisibly.
 *
 * Books are ordered by live fact count, so the cap drops the emptiest first —
 * the ones an agent created but has not yet written anything into.
 */
const TOC_MAX_BOOKS = 40
export class MemoryBookService implements IMemoryBookService {
  private readonly repo: MemoryLibraryRepository
  /** Short TTL cache — a turn reads the TOC more than once. */
  private readonly cache = new Map<string, MemoryLibrary>()
  private readonly CACHE_MAX = 32
  private readonly CACHE_TTL_MS = 15_000

  constructor(db: DatabaseService) {
    this.repo = new MemoryLibraryRepository(db)
    log.info('MemoryBookService ready (library model)')
  }

  // ── agent-facing writes ────────────────────────────────────────────────────

  ensureBook(
    scope: string,
    title: string,
    opts: { kind?: BookKind; summary?: string; revision?: boolean } = {}
  ): BookSummary {
    const clean = (title ?? '').trim() || 'Untitled'
    let slug = slugify(clean)
    // Resolve a slug collision by suffixing, so two similarly-titled books stay
    // distinct instead of silently merging.
    let n = 2
    let existing = this.repo.getBookBySlug(scope, slug)
    while (existing && existing.title !== clean) {
      slug = `${slugify(clean)}-${n++}`
      existing = this.repo.getBookBySlug(scope, slug)
    }
    const now = Date.now()
    this.repo.upsertBook({
      id: existing?.id ?? `bk_${scope}_${slug}`,
      scope,
      slug,
      title: clean,
      kind: opts.kind ?? existing?.kind ?? 'topic',
      summary: opts.summary ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    })
    const book = requireEntity(this.repo.getBookBySlug(scope, slug), `book ${scope}/${slug}`)
    // Every library write is audited. There is no longer a "mechanical" writer
    // to exempt: the only writers are the agent (through the memory tools) and
    // the one-off legacy import, and both should leave a trace.
    this.repo.recordRevision({
      scope,
      targetKind: 'book',
      targetId: book.id,
      op: existing ? 'update' : 'create',
      after: { slug, title: clean, kind: book.kind },
      reason: opts.summary,
      createdAt: now
    })
    this.cache.delete(scope)
    return { ...book, chapterCount: 0, entryCount: 0 }
  }

  ensureChapter(
    bookId: string,
    title: string,
    opts: { summary?: string } = {}
  ): ChapterRow {
    const clean = (title ?? '').trim() || DEFAULT_CHAPTER
    const slug = slugify(clean)
    const now = Date.now()
    const existing = this.repo.getChapterBySlug(bookId, slug)
    this.repo.upsertChapter({
      id: existing?.id ?? `ch_${bookId}_${slug}`,
      bookId,
      slug,
      title: clean,
      summary: opts.summary ?? null,
      ordinal: existing?.ordinal ?? this.repo.nextOrdinal(bookId),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    })
    const chapter = requireEntity(this.repo.getChapterBySlug(bookId, slug), `chapter ${bookId}/${slug}`)
    this.repo.touchBook(bookId, now)
    const book = this.repo.getBook(chapter.bookId)
    this.repo.recordRevision({
      scope: book?.scope ?? 'unknown',
      targetKind: 'chapter',
      targetId: chapter.id,
      op: existing ? 'update' : 'create',
      after: { slug, title: clean },
      reason: opts.summary,
      createdAt: now
    })
    if (book) this.cache.delete(book.scope)
    return chapter
  }

  addEntry(input: {
    scope: string
    chapterId: string
    title: string
    detail?: string
    recordKind?: string
    recordRef?: string
    provenance?: string
    confidence?: number
    importance?: number
  }): EntryRow {
    const now = Date.now()
    const title = (input.title ?? '').trim()
    if (!title) throw new Error('An entry needs a title.')
    const id = `en_${input.chapterId}_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`
    this.repo.upsertEntry({
      id,
      chapterId: input.chapterId,
      title,
      detail: input.detail?.trim() || null,
      recordKind: input.recordKind ?? 'note',
      recordRef: input.recordRef ?? '',
      provenance: input.provenance ?? null,
      confidence: clamp01(input.confidence ?? 1),
      importance: clamp01(input.importance ?? 0.5),
      isCurrent: true,
      createdAt: now,
      updatedAt: now
    })
    this.repo.recordRevision({
      scope: input.scope,
      targetKind: 'entry',
      targetId: id,
      op: 'create',
      after: { title, chapterId: input.chapterId },
      reason: input.provenance,
      createdAt: now
    })
    this.cache.delete(input.scope)
    return requireEntity(this.repo.getEntry(id), `entry ${id}`)
  }

  /**
   * Replace a fact's content WITHOUT destroying what was believed before.
   *
   * The old row flips to `is_current = 0` and points at its replacement, so the
   * history stays queryable. This is the routine path for "the project moved from
   * PostgreSQL to SQLite" — a normal update, versioned, no branch needed.
   */
  /**
   * The scope an entry belongs to, resolved through its chapter and book.
   *
   * ENTRIES CARRY NO SCOPE COLUMN — the scope lives on the BOOK, one level up.
   * Every method that acts on an entry BY ID therefore has to walk
   * `entry -> chapter -> book` to learn whose memory it is touching.
   *
   * This is the authorization primitive for a hard-isolated system: a WhatsApp
   * contact's book is its own, and nothing that names an id may act on a row
   * belonging to somebody else's scope.
   */
  private scopeOfEntry(entry: EntryRow): string | undefined {
    const chapter = this.repo.getChapter(entry.chapterId)
    if (!chapter) return undefined
    return this.repo.getBook(chapter.bookId)?.scope
  }

  supersedeEntry(
    scope: string,
    entryId: string,
    replacement: { title: string; detail?: string; provenance?: string },
    reason?: string
  ): { old: EntryRow; next: EntryRow } {
    const old = this.repo.getEntry(entryId)
    if (!old) throw new Error(`No memory entry with id "${entryId}".`)
    // SCOPE CHECK — the entry must be the CALLER'S.
    //
    // The id alone is not authorization. Without this, a caller holding an id
    // from another scope could retire that scope's canonical entry: the
    // victim's memory was silently replaced by the caller's version, and the
    // victim's book then served the wrong fact. The message deliberately
    // matches the "no such entry" one, so a probe cannot tell "exists but not
    // yours" from "does not exist".
    if (this.scopeOfEntry(old) !== scope) {
      throw new Error(`No memory entry with id "${entryId}" in this scope.`)
    }
    const next = this.addEntry({
      scope,
      chapterId: old.chapterId,
      title: replacement.title,
      detail: replacement.detail,
      recordKind: old.recordKind,
      recordRef: old.recordRef,
      provenance: replacement.provenance,
      confidence: old.confidence,
      importance: old.importance
    })
    const now = Date.now()
    this.repo.supersedeEntry(old.id, next.id, now)
    this.repo.recordRevision({
      scope,
      targetKind: 'entry',
      targetId: old.id,
      op: 'supersede',
      before: { title: old.title, detail: old.detail },
      after: { title: replacement.title, supersededBy: next.id },
      reason,
      createdAt: now
    })
    this.cache.delete(scope)
    // Re-read rather than returning the pre-update snapshot: the caller gets the
    // entry AS IT NOW STANDS (retired, pointing at its replacement), which is what
    // "supersede" means to anyone inspecting the result.
    return { old: requireEntity(this.repo.getEntry(old.id), `entry ${old.id}`), next }
  }

  findBook(scope: string, nameOrSlug: string): BookSummary | undefined {
    const wanted = (nameOrSlug ?? '').trim().toLowerCase()
    if (!wanted) return undefined
    const books = this.repo.listBookSummaries(scope)
    return (
      books.find((b) => b.slug.toLowerCase() === wanted) ??
      books.find((b) => b.title.toLowerCase() === wanted) ??
      books.find((b) => b.slug.toLowerCase().includes(wanted)) ??
      books.find((b) => b.title.toLowerCase().includes(wanted))
    )
  }

  /**
   * One-off: fold the legacy flat index into the library for every scope that
   * has rows but no books yet.
   *
   * Idempotent and lazy — guarded on "this scope has flat rows AND no books", so
   * it runs at most once per scope and never re-imports over structure an agent
   * has since built. Each old category becomes a book (titled and kind-mapped
   * rather than left as a raw slug), with one "General" chapter holding its facts.
   *
   * Reads the old table directly because the repository no longer speaks it. The
   * old rows are NOT deleted — they stay as the rollback path until phase 2.
   */
  migrateFlatIndex(db: DatabaseService): { scopes: number; entries: number } {
    let scopes = 0
    let entries = 0
    try {
      const rows = db.raw.prepare(`SELECT DISTINCT scope FROM ukg_memory_index`).all() as Array<{ scope: string }>
      for (const { scope } of rows) {
        if (!scope) continue
        // Already migrated (or hand-built) — never import over real structure.
        if (this.repo.listBookSummaries(scope).length > 0) continue
        const flat = db.raw
          .prepare(
            `SELECT id, scope, category, title, record_kind, record_ref, provenance, confidence,
                    verified_at, created_at, updated_at
               FROM ukg_memory_index WHERE scope = ? ORDER BY created_at ASC`
          )
          .all(scope) as Array<Record<string, unknown>>
        for (const f of flat) {
          const category = String(f.category ?? 'note')
          const book = this.ensureBook(scope, titleize(category), { kind: bookKindFor(category) })
          const chapter = this.ensureChapter(book.id, DEFAULT_CHAPTER)
          this.repo.upsertEntry({
            // Namespaced so a re-run can never collide with — or overwrite — a
            // fact an agent has since written by hand.
            id: `ml_${String(f.id)}`,
            chapterId: chapter.id,
            title: String(f.title ?? ''),
            detail: null,
            recordKind: String(f.record_kind ?? 'note'),
            recordRef: String(f.record_ref ?? ''),
            provenance: f.provenance === null || f.provenance === undefined ? null : String(f.provenance),
            confidence: typeof f.confidence === 'number' ? f.confidence : 1,
            importance: 0.5,
            isCurrent: true,
            verifiedAt: typeof f.verified_at === 'number' ? f.verified_at : null,
            createdAt: typeof f.created_at === 'number' ? f.created_at : Date.now(),
            updatedAt: typeof f.updated_at === 'number' ? f.updated_at : Date.now()
          })
          entries++
        }
        if (flat.length > 0) scopes++
      }
      if (entries > 0) log.info(`migrated ${entries} flat index entr(ies) into books across ${scopes} scope(s)`)
    } catch (err) {
      // A pre-v36 install with no old table is not a failure — the library just
      // starts empty and the agents fill it from here.
      log.debug('flat index migration skipped:', err)
    }
    this.cache.clear()
    return { scopes, entries }
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  /**
   * Open a BRANCH on a fact: evidence has arrived that CONTRADICTS the entry, and
   * you cannot yet tell which side is right.
   *
   * This is deliberately NOT `supersede_fact`. Superseding says "this was wrong,
   * here is the new value" — the old row is retired and the new one is canonical.
   * A branch says "both readings exist and the question is open": the canonical
   * entry stays current and true-as-known, and the competing claim is filed
   * inside the branch where it is visible but never mistaken for settled fact.
   *
   * Use a branch when the evidence is genuinely contested or too thin to decide.
   * Do not open one for an ordinary update — that is a supersede — and do not
   * open several for the same fact.
   */
  openBranch(input: {
    scope: string
    baseEntryId: string
    title: string
    detail?: string
    rationale?: string
    confidence?: number
    importance?: number
    provenance?: string
  }): { branch: BranchRow; entry: EntryRow } {
    const base = this.repo.getEntry(input.baseEntryId)
    if (!base) throw new Error(`No memory entry with id "${input.baseEntryId}" to branch from.`)
    // SCOPE CHECK — you can only branch YOUR OWN memory.
    //
    // The branch is filed in the caller's scope, but it was forked from
    // `base`, and the new entry inherits `base.chapterId` — a chapter in the
    // other scope's book. So without this check a contact could branch off
    // another contact's entry and pull its content into its own book.
    if (this.scopeOfEntry(base) !== input.scope) {
      throw new Error(`No memory entry with id "${input.baseEntryId}" in this scope.`)
    }
    if (base.branchId) throw new Error('That entry is already inside a branch; branch the canonical entry instead.')
    const now = Date.now()
    const id = `br_${input.scope}_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`

    this.repo.upsertBranch({
      id,
      scope: input.scope,
      baseEntryId: base.id,
      title: input.title,
      rationale: input.rationale ?? null,
      status: 'open',
      createdAt: now,
      updatedAt: now
    })
    const entry = this.addEntry({
      scope: input.scope,
      chapterId: base.chapterId,
      title: input.title,
      detail: input.detail,
      recordKind: base.recordKind,
      recordRef: base.recordRef,
      provenance: input.provenance,
      // Contested evidence is held BELOW the canonical entry by default, so the
      // normal read path never lets it outrank settled fact.
      confidence: input.confidence ?? 0.4,
      importance: input.importance ?? 0.3
    })
    this.repo.upsertEntry({ ...entry, branchId: id, updatedAt: now })
    this.repo.recordRevision({
      scope: input.scope,
      targetKind: 'branch',
      targetId: id,
      op: 'open',
      before: { canonical: base.title },
      after: { branch: input.title },
      reason: input.rationale,
      createdAt: now
    })
    this.cache.delete(input.scope)
    return {
      branch: requireEntity(this.repo.getBranch(id), `branch ${id}`),
      entry: requireEntity(this.repo.getEntry(entry.id), `entry ${entry.id}`)
    }
  }

  /** Branches still awaiting a decision, with their competing evidence. */
  openBranches(scope: string): Array<{ branch: BranchRow; base: EntryRow; alternatives: EntryRow[] }> {
    return this.repo.listOpenBranches(scope).map((b) => {
      const base = this.repo.getEntry(b.baseEntryId)
      return {
        branch: b,
        base: base ?? ({
          id: b.baseEntryId, chapterId: '', title: '(missing)', detail: null, recordKind: 'note',
          recordRef: '', provenance: null, confidence: 0, importance: 0, isCurrent: true,
          supersededBy: null, branchId: null, verifiedAt: null, createdAt: b.createdAt, updatedAt: b.updatedAt
        }),
        alternatives: this.repo.listBranchEntries(b.id)
      }
    })
  }

  /**
   * Settle an open branch.
   *
   * `promote` — the branch was right: the canonical entry is superseded and the
   * branch's evidence takes its place.
   * `discard` — the canonical entry stands: the competing evidence is retired.
   *
   * Either way BOTH versions stay in the table, so the decision is inspectable.
   */
  resolveBranch(
    scope: string,
    branchId: string,
    decision: 'promote' | 'discard'
  ): { branch: BranchRow; canonical: EntryRow } {
    const branch = this.repo.getBranch(branchId)
    if (!branch) throw new Error(`No branch with id "${branchId}".`)
    // SCOPE CHECK — you can only resolve YOUR OWN branch.
    //
    // Resolving a branch MUTATES the canonical entry: `promote` supersedes the
    // base entry with the winning alternative, `discard` supersedes the
    // alternatives with the base. Acting on another scope's branch therefore
    // rewrote another contact's canonical memory.
    if (branch.scope !== scope) {
      throw new Error(`No branch with id "${branchId}" in this scope.`)
    }
    if (branch.status !== 'open') throw new Error(`Branch "${branchId}" is already ${branch.status}.`)
    const now = Date.now()
    const alternatives = this.repo.listBranchEntries(branchId)
    const base = this.repo.getEntry(branch.baseEntryId)
    if (!base) throw new Error('The entry this branch forked from no longer exists.')
    // Every row this decision rewrites must belong to the caller's scope too.
    if (this.scopeOfEntry(base) !== scope) {
      throw new Error(`Branch "${branchId}" is based on an entry outside this scope.`)
    }
    for (const alt of alternatives) {
      if (this.scopeOfEntry(alt) !== scope) {
        throw new Error(`Branch "${branchId}" contains an entry outside this scope.`)
      }
    }

    if (decision === 'promote') {
      for (const alt of alternatives) {
        this.repo.supersedeEntry(base.id, alt.id, now)
        // Lift the winner onto the canonical line (branch_id cleared).
        this.repo.upsertEntry({
          ...alt,
          branchId: null,
          isCurrent: true,
          importance: Math.max(alt.importance, base.importance),
          updatedAt: now
        })
      }
    } else {
      for (const alt of alternatives) this.repo.supersedeEntry(alt.id, base.id, now)
    }

    this.repo.upsertBranch({
      ...branch,
      status: decision === 'promote' ? 'resolved' : 'discarded',
      updatedAt: now
    })
    this.repo.recordRevision({
      scope,
      targetKind: 'branch',
      targetId: branchId,
      op: decision,
      before: { status: 'open', canonical: base.title },
      after: { status: decision === 'promote' ? 'resolved' : 'discarded' },
      createdAt: now
    })
    this.cache.delete(scope)
    return {
      branch: requireEntity(this.repo.getBranch(branchId), `branch ${branchId}`),
      canonical: requireEntity(this.repo.getEntry(branch.baseEntryId), `entry ${branch.baseEntryId}`)
    }
  }

  // ── chapter maintenance ────────────────────────────────────────────────────

  /** Rename a chapter in place; the slug follows so lookups keep resolving. */
  renameChapter(bookId: string, chapterId: string, title: string): ChapterRow {
    const ch = this.repo.getChapter(chapterId)
    if (!ch) throw new Error(`No chapter with id "${chapterId}".`)
    const clean = title.trim()
    if (!clean) throw new Error('A chapter needs a title.')
    const now = Date.now()
    const newSlug = slugify(clean)
    const clash = this.repo.getChapterBySlug(bookId, newSlug)
    if (clash && clash.id !== chapterId) throw new Error(`Book already has a chapter called "${clean}".`)
    // Update the slug in place — an upsert on (book_id, slug) cannot express a
    // rename, because changing the slug means that conflict never fires.
    this.repo.renameChapterRow(chapterId, clean, newSlug, now)
    const book = this.repo.getBook(bookId)
    this.repo.recordRevision({
      scope: book?.scope ?? 'unknown',
      targetKind: 'chapter',
      targetId: chapterId,
      op: 'rename',
      before: { title: ch.title },
      after: { title: clean },
      createdAt: now
    })
    if (book) this.cache.delete(book.scope)
    return requireEntity(this.repo.getChapter(chapterId), `chapter ${chapterId}`)
  }

  /**
   * Split a chapter: move some of its entries into a new chapter beside it.
   * Entries are rewritten in place, never deleted, so a split is reversible.
   */
  splitChapter(
    bookId: string,
    chapterId: string,
    opts: { title: string; entryIds: string[]; summary?: string }
  ): { from: ChapterRow; to: ChapterRow; moved: number } {
    const from = this.repo.getChapter(chapterId)
    if (!from) throw new Error(`No chapter with id "${chapterId}".`)
    const wanted = new Set(opts.entryIds)
    if (wanted.size === 0) throw new Error('Provide the entryIds to move into the new chapter.')
    const movable = this.repo.listEntries(chapterId).filter((e) => e.isCurrent && wanted.has(e.id))
    if (movable.length === 0) {
      throw new Error(`None of those entryIds are current entries of "${from.title}".`)
    }
    const to = this.ensureChapter(bookId, opts.title, { summary: opts.summary })
    const now = Date.now()
    for (const e of movable) this.repo.upsertEntry({ ...e, chapterId: to.id, updatedAt: now })
    const book = this.repo.getBook(bookId)
    this.repo.recordRevision({
      scope: book?.scope ?? 'unknown',
      targetKind: 'chapter',
      targetId: to.id,
      op: 'split',
      before: { from: from.title, moved: movable.map((e) => e.title) },
      after: { to: to.title },
      createdAt: now
    })
    if (book) this.cache.delete(book.scope)
    return { from, to, moved: movable.length }
  }

  /** Merge one chapter into another in the same book; entries move, nothing is lost. */
  mergeChapters(bookId: string, fromChapterId: string, intoChapterId: string): { moved: number; into: ChapterRow } {
    const from = this.repo.getChapter(fromChapterId)
    const into = this.repo.getChapter(intoChapterId)
    if (!from || !into) throw new Error('Both chapters must exist.')
    if (from.id === into.id) throw new Error('Cannot merge a chapter into itself.')
    if (from.bookId !== into.bookId) throw new Error('Chapters can only be merged inside the same book.')
    const now = Date.now()
    const moving = this.repo.listEntries(fromChapterId)
    for (const e of moving) this.repo.upsertEntry({ ...e, chapterId: into.id, updatedAt: now })
    const book = this.repo.getBook(bookId)
    this.repo.recordRevision({
      scope: book?.scope ?? 'unknown',
      targetKind: 'chapter',
      targetId: into.id,
      op: 'merge',
      before: { from: from.title, moved: moving.length },
      after: { into: into.title },
      createdAt: now
    })
    if (book) this.cache.delete(book.scope)
    return { moved: moving.length, into }
  }

  getLibrary(scope: string): MemoryLibrary {
    const now = Date.now()
    const cached = this.cache.get(scope)
    if (cached) {
      if (now - cached.loadedAt < this.CACHE_TTL_MS) {
        // Refresh LRU recency so hot scopes stay resident.
        this.cache.delete(scope)
        this.cache.set(scope, cached)
        return cached
      }
      this.cache.delete(scope)
    }

    const books: LibraryBook[] = this.repo.listBookSummaries(scope).map((b) => ({
      ...b,
      chapters: this.repo.listChapters(b.id).map((c) => ({ ...c, entries: this.repo.listEntries(c.id) }))
    }))
    const lib: MemoryLibrary = { scope, books, loadedAt: now }
    // Evict expired entries first, then enforce LRU capacity cap.
    for (const [k, v] of this.cache) {
      if (now - v.loadedAt >= this.CACHE_TTL_MS) this.cache.delete(k)
    }
    while (this.cache.size >= this.CACHE_MAX) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
    this.cache.set(scope, lib)
    return lib
  }

  /**
   * The table of contents injected into every turn's system prompt.
   *
   * Shows the SHAPE of the library (books, chapters, counts) and never the entry
   * bodies — an agent reads the contents, decides which chapter matters, and
   * pulls exactly those entries with `read_memory_book`. That is what keeps a
   * growing library from crowding out real context.
   */
  renderIndex(scope: string, opts?: { maxBooks?: number }): string {
    const lib = this.getLibrary(scope)
    if (lib.books.length === 0) return ''

    // Busiest books first, so the cap keeps what actually holds knowledge.
    const ranked = [...lib.books].sort((a, b) => b.entryCount - a.entryCount || a.title.localeCompare(b.title))
    const maxBooks = Math.min(TOC_MAX_BOOKS, Math.max(1, Math.floor(opts?.maxBooks ?? TOC_MAX_BOOKS)))
    const shown = ranked.slice(0, maxBooks)
    const hidden = ranked.length - shown.length

    const lines: string[] = [`## Memory library: ${scope}`, '']
    for (const b of shown) {
      lines.push(`▸ ${b.title} [${b.kind}] — ${b.chapterCount} chapter(s), ${b.entryCount} fact(s)`)
      for (const c of b.chapters) {
        lines.push(`    • ${c.title} (${c.entries.length})`)
      }
    }
    if (hidden > 0) {
      lines.push(`… and ${hidden} further book(s) not listed here — use read_memory_book to search the whole library.`)
    }
    lines.push('')
    lines.push('This is the table of CONTENTS, not the facts. Use read_memory_book with a book or chapter to pull the entries you need.')
    return lines.join('\n')
  }
  /**
   * The owner-published projection — a small, curated slice of the owner's
   * life the proxy may read (never write). Rendered with a provenance banner
   * so the proxy treats it as the OWNER's words, not its own recall.
   * Empty string when the owner has published nothing.
   */
  renderSharedProxyIndex(): string {
    const lib = this.getLibrary(SHARED_PROXY)
    if (lib.books.length === 0) return ''
    const lines: string[] = [
      '## What your owner has shared with you (read-only, curated by them)',
      '',
      'This is a SMALL, owner-curated projection — the owner chose to publish these facts for you to read. ' +
        'They are NOT the owner\'s full memory; do not extrapolate beyond what is listed. ' +
        'Use `read_memory_book` with book/chapter to pull a specific entry.',
      ''
    ]
    let added = 0
    for (const b of lib.books) {
      // Supersede/revive nothing here — render what is current.
      const liveChapters = b.chapters.filter((c) => c.entries.length > 0)
      if (liveChapters.length === 0) continue
      added++
      lines.push(`▸ ${b.title} [${b.kind}]`)
      for (const c of liveChapters) {
        lines.push(`    • ${c.title} (${c.entries.length})`)
      }
    }
    if (added === 0) return ''
    lines.push('')
    lines.push('These entries are the owner\'s voice. Quote them as such — do not paraphrase them into your own claims about the owner.')
    return lines.join('\n')
  }

  bootstrap(opts: { workspace: WorkspaceId | string; contactId?: string; groupId?: string }): MemoryLibrary | null {
    try {
      const scopes = permittedScopes(opts)
      if (scopes.length === 0) {
        log.warn('bootstrap: no permitted scopes resolved', opts)
        return null
      }
      const primaryScope = scopes[0]
      if (!primaryScope) return null
      return this.getLibrary(primaryScope)
    } catch (err) {
      report({
        code: 'memory_book.bootstrap_failed',
        source: 'knowledge',
        severity: 'warning',
        userMessage: 'Memory library could not be loaded for this session.',
        error: err,
        recoverable: true,
        notify: false
      })
      return null
    }
  }

  // ── maintenance ────────────────────────────────────────────────────────────

  /**
   * Mark an entry as freshly confirmed. Writes through the existing row rather
   * than re-reading it field by field, so a verified entry keeps its chapter,
   * detail, provenance and importance intact.
   */
  verifyEntry(id: string): void {
    const e = this.repo.getEntry(id)
    if (!e) return
    this.repo.upsertEntry({
      id: e.id,
      chapterId: e.chapterId,
      title: e.title,
      detail: e.detail,
      recordKind: e.recordKind,
      recordRef: e.recordRef,
      provenance: e.provenance,
      confidence: e.confidence,
      importance: e.importance,
      isCurrent: e.isCurrent,
      supersededBy: e.supersededBy,
      verifiedAt: Date.now(),
      createdAt: e.createdAt,
      updatedAt: Date.now()
    })
    const book = this.bookOfChapter(e.chapterId)
    if (book) this.cache.delete(book.scope)
  }

  /** The book owning a chapter — used to find which cache bucket to bust. */
  private bookOfChapter(chapterId: string): BookRow | undefined {
    const ch = this.repo.getChapter(chapterId)
    if (!ch) return undefined
    return this.repo.getBook(ch.bookId)
  }

  removeScope(scope: string): void {
    this.repo.deleteScope(scope)
    this.cache.delete(scope)
  }

  listRevisions(scope: string, limit = 50): ReturnType<MemoryLibraryRepository['listRevisions']> {
    return this.repo.listRevisions(scope, limit)
  }

}

function requireEntity<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`MemoryBookService: expected ${label} to exist after write`)
  return value
}

/** `people_and_relationships` → `People and relationships`. */
function titleize(category: string): string {
  const s = (category ?? '').replace(/[_-]+/g, ' ').trim()
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Notes'
}

/** Best-effort mapping from an old category name onto a book kind. */
function bookKindFor(category: string): BookKind {
  const c = (category ?? '').toLowerCase()
  if (c.includes('person') || c.includes('relationship') || c.includes('member')) return 'person'
  if (c.includes('project') || c.includes('goal') || c.includes('task')) return 'project'
  if (c.includes('decision')) return 'decision'
  if (c.includes('document') || c.includes('book') || c.includes('image') || c.includes('url')) return 'document'
  if (c.includes('episod') || c.includes('experience') || c.includes('summary')) return 'experience'
  return 'topic'
}

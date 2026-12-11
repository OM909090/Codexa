import type { Statement } from 'better-sqlite3'
import type { DatabaseService } from '../../core/DatabaseService'

/**
 * MEMORY LIBRARY REPOSITORY — persistence for the books → chapters → entries
 * hierarchy the agents maintain themselves.
 *
 * Separate from {@link UnifiedSourceRepository} on purpose: that one owns the
 * evidence layer (sources, assets, embedding jobs) and is read on the hot
 * per-turn path, while this one owns the navigational library. Keeping them apart
 * means a library reorganization cannot contend with evidence ingest, and the
 * two can be reasoned about (and rolled back) independently.
 *
 * Every statement is prepared once in the constructor and reused — the agent
 * calls these on the critical path of a turn, and better-sqlite3 is
 * synchronous.
 */

/** A durable container the agent creates and titles (a person, a project, a topic). */
export interface BookRow {
  id: string
  scope: string
  slug: string
  title: string
  kind: string
  summary: string | null
  createdAt: number
  updatedAt: number
}

/** A section within a book. Agents create, split and merge these. */
export interface ChapterRow {
  id: string
  bookId: string
  slug: string
  title: string
  summary: string | null
  ordinal: number
  createdAt: number
  updatedAt: number
}

/** One durable fact filed under a chapter. Never deleted — superseded instead. */
export interface EntryRow {
  id: string
  chapterId: string
  title: string
  detail: string | null
  recordKind: string
  recordRef: string
  provenance: string | null
  confidence: number
  importance: number
  isCurrent: boolean
  supersededBy: string | null
  /** Set when this entry is the COMPETING evidence inside a branch, not canonical. */
  branchId: string | null
  verifiedAt: number | null
  createdAt: number
  updatedAt: number
}

/** An audit row: what changed, to what, and why. */
export interface RevisionRow {
  id: number
  scope: string
  targetKind: string
  targetId: string
  op: string
  beforeJson: string | null
  afterJson: string | null
  reason: string | null
  createdAt: number
}

/**
 * A contested alternative reading of a fact, held open for review.
 *
 * `baseEntryId` is the canonical entry that stays current and true-as-known; the
 * entries filed inside this branch carry the competing evidence. `status` moves
 * open → resolved (the branch won and was promoted) or → discarded (it lost).
 */
export interface BranchRow {
  id: string
  scope: string
  baseEntryId: string
  title: string
  rationale: string | null
  status: string
  createdAt: number
  updatedAt: number
}

/** Books joined with their live entry counts — one query for the whole TOC. */
export interface BookSummary extends BookRow {
  chapterCount: number
  entryCount: number
}

export class MemoryLibraryRepository {
  // ── books ──
  private readonly upsertBookStmt: Statement
  private readonly getBookBySlugStmt: Statement
  private readonly getBookStmt: Statement
  private readonly listBooksStmt: Statement
  private readonly listBookSummariesStmt: Statement
  private readonly touchBookStmt: Statement

  // ── chapters ──
  private readonly upsertChapterStmt: Statement
  private readonly getChapterBySlugStmt: Statement
  private readonly renameChapterStmt: Statement
  private readonly getChapterStmt: Statement
  private readonly listChaptersStmt: Statement
  private readonly nextOrdinalStmt: Statement

  // ── entries ──
  private readonly upsertEntryStmt: Statement
  private readonly getEntryStmt: Statement
  private readonly listEntriesStmt: Statement
  private readonly listBranchEntriesStmt: Statement
  private readonly countChapterEntriesStmt: Statement
  private readonly supersedeEntryStmt: Statement
  private readonly searchEntriesStmt: Statement

  // ── revisions ──
  private readonly insertRevisionStmt: Statement
  private readonly listRevisionsStmt: Statement

  // ── branches ──
  private readonly upsertBranchStmt: Statement
  private readonly getBranchStmt: Statement
  private readonly listBranchesStmt: Statement
  private readonly listAllBranchesStmt: Statement

  // ── scope wipe (privacy) ──
  // Four SEPARATE statements rather than one multi-statement string: parameter
  // binding across statements in a single prepare() is not portable across
  // drivers (node:sqlite, used by the tests, rejects it), and a privacy wipe
  // that silently half-runs is the worst possible failure mode here.
  private readonly delBranchEntriesStmt: Statement
  private readonly delChapterEntriesStmt: Statement
  private readonly delChaptersStmt: Statement
  private readonly delBooksStmt: Statement
  private readonly delBranchesStmt: Statement
  private readonly delRevisionsStmt: Statement

  constructor(db: DatabaseService) {
    const raw = db.raw

    this.upsertBookStmt = raw.prepare(`
      INSERT INTO ukg_ml_books (id, scope, slug, title, kind, summary, created_at, updated_at)
      VALUES (@id, @scope, @slug, @title, @kind, @summary, @createdAt, @updatedAt)
      ON CONFLICT(scope, slug) DO UPDATE SET
        title = excluded.title,
        kind = excluded.kind,
        summary = COALESCE(excluded.summary, ukg_ml_books.summary),
        updated_at = excluded.updated_at
    `)

    this.getBookBySlugStmt = raw.prepare(`SELECT * FROM ukg_ml_books WHERE scope = ? AND slug = ?`)
    this.getBookStmt = raw.prepare(`SELECT * FROM ukg_ml_books WHERE id = ?`)
    this.listBooksStmt = raw.prepare(`SELECT * FROM ukg_ml_books WHERE scope = ? ORDER BY title ASC`)
    this.touchBookStmt = raw.prepare(`UPDATE ukg_ml_books SET updated_at = ? WHERE id = ?`)

    // One query builds the whole table of contents: entry counts are counted only
    // over CURRENT entries, so a chapter padded with superseded history does not
    // look busier than it is.
    this.listBookSummariesStmt = raw.prepare(`
      SELECT b.*,
        (SELECT COUNT(*) FROM ukg_ml_chapters c WHERE c.book_id = b.id) AS chapter_count,
        (SELECT COUNT(*) FROM ukg_ml_entries e
           JOIN ukg_ml_chapters c ON c.id = e.chapter_id
          WHERE c.book_id = b.id AND e.is_current = 1) AS entry_count
      FROM ukg_ml_books b
      WHERE b.scope = ?
      ORDER BY b.updated_at DESC, b.title ASC
    `)

    this.upsertChapterStmt = raw.prepare(`
      INSERT INTO ukg_ml_chapters (id, book_id, slug, title, summary, ordinal, created_at, updated_at)
      VALUES (@id, @bookId, @slug, @title, @summary, @ordinal, @createdAt, @updatedAt)
      ON CONFLICT(book_id, slug) DO UPDATE SET
        title = excluded.title,
        summary = COALESCE(excluded.summary, ukg_ml_chapters.summary),
        ordinal = excluded.ordinal,
        updated_at = excluded.updated_at
    `)
    this.getChapterBySlugStmt = raw.prepare(`SELECT * FROM ukg_ml_chapters WHERE book_id = ? AND slug = ?`)
    // Rename is a separate UPDATE, not an upsert: a rename CHANGES the slug, so
    // the (book_id, slug) conflict never fires and the upsert falls through to an
    // INSERT carrying the existing primary key — a UNIQUE violation. Updating by
    // id directly is the only correct way to move a row's slug.
    this.renameChapterStmt = raw.prepare(
      `UPDATE ukg_ml_chapters SET title = ?, slug = ?, updated_at = ? WHERE id = ?`
    )
    this.getChapterStmt = raw.prepare(`SELECT * FROM ukg_ml_chapters WHERE id = ?`)
    this.listChaptersStmt = raw.prepare(`SELECT * FROM ukg_ml_chapters WHERE book_id = ? ORDER BY ordinal ASC, title ASC`)
    // Ordinals are per-book and assigned by the service; MAX+1 keeps them stable
    // when agents append chapters in the order they discover them.
    this.nextOrdinalStmt = raw.prepare(`SELECT COALESCE(MAX(ordinal), -1) + 1 AS next FROM ukg_ml_chapters WHERE book_id = ?`)

    this.upsertEntryStmt = raw.prepare(`
      INSERT INTO ukg_ml_entries (
        id, chapter_id, title, detail, record_kind, record_ref, provenance,
        confidence, importance, is_current, superseded_by, branch_id, verified_at,
        created_at, updated_at
      ) VALUES (
        @id, @chapterId, @title, @detail, @recordKind, @recordRef, @provenance,
        @confidence, @importance, @isCurrent, @supersededBy, @branchId, @verifiedAt,
        @createdAt, @updatedAt
      )
      ON CONFLICT(id) DO UPDATE SET
        -- chapter_id MUST be updatable: split/merge move entries between
        -- chapters by rewriting them. Without this the move silently no-ops —
        -- the row keeps its old chapter and the restructure appears to succeed.
        chapter_id = excluded.chapter_id,
        title = excluded.title,
        detail = excluded.detail,
        confidence = excluded.confidence,
        importance = excluded.importance,
        is_current = excluded.is_current,
        superseded_by = excluded.superseded_by,
        branch_id = excluded.branch_id,
        verified_at = excluded.verified_at,
        updated_at = excluded.updated_at
    `)
    this.getEntryStmt = raw.prepare(`SELECT * FROM ukg_ml_entries WHERE id = ?`)
    // Canonical listing: branch entries are EXCLUDED. A branch is a contested
    // alternative, so it must never appear as settled fact in the normal read
    // path — it is surfaced only when its status is resolved, or on request.
    this.listEntriesStmt = raw.prepare(
      `SELECT * FROM ukg_ml_entries WHERE chapter_id = ? AND is_current = 1 AND branch_id IS NULL ORDER BY importance DESC, updated_at DESC`
    )
    this.listBranchEntriesStmt = raw.prepare(
      `SELECT * FROM ukg_ml_entries WHERE branch_id = ? AND is_current = 1 ORDER BY created_at ASC`
    )
    this.countChapterEntriesStmt = raw.prepare(
      `SELECT COUNT(*) AS n FROM ukg_ml_entries WHERE chapter_id = ? AND is_current = 1`
    )
    // Superseding never deletes: the old row flips to is_current = 0 and points
    // at its replacement, so the history of what was believed, and when, survives.
    this.supersedeEntryStmt = raw.prepare(
      `UPDATE ukg_ml_entries SET is_current = 0, superseded_by = ?, updated_at = ? WHERE id = ?`
    )
    this.searchEntriesStmt = raw.prepare(`
      SELECT e.* FROM ukg_ml_entries e
      JOIN ukg_ml_chapters c ON c.id = e.chapter_id
      JOIN ukg_ml_books b ON b.id = c.book_id
      WHERE b.scope = ? AND e.is_current = 1
        AND (e.title LIKE ? ESCAPE '\\' OR IFNULL(e.detail, '') LIKE ? ESCAPE '\\')
      ORDER BY e.importance DESC, e.updated_at DESC
      LIMIT ?
    `)

    this.insertRevisionStmt = raw.prepare(`
      INSERT INTO ukg_ml_revisions (scope, target_kind, target_id, op, before_json, after_json, reason, created_at)
      VALUES (@scope, @targetKind, @targetId, @op, @beforeJson, @afterJson, @reason, @createdAt)
    `)
    this.listRevisionsStmt = raw.prepare(`SELECT * FROM ukg_ml_revisions WHERE scope = ? ORDER BY created_at DESC LIMIT ?`)

    // ── branches ──
    this.upsertBranchStmt = raw.prepare(`
      INSERT INTO ukg_ml_branches (id, scope, base_entry_id, title, rationale, status, created_at, updated_at)
      VALUES (@id, @scope, @baseEntryId, @title, @rationale, @status, @createdAt, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        rationale = COALESCE(excluded.rationale, ukg_ml_branches.rationale),
        status = excluded.status,
        updated_at = excluded.updated_at
    `)
    this.getBranchStmt = raw.prepare(`SELECT * FROM ukg_ml_branches WHERE id = ?`)
    // Open branches first — those are the ones an agent should be resolving.
    this.listBranchesStmt = raw.prepare(
      `SELECT * FROM ukg_ml_branches WHERE scope = ? AND status = 'open' ORDER BY created_at ASC LIMIT ?`
    )
    this.listAllBranchesStmt = raw.prepare(`SELECT * FROM ukg_ml_branches WHERE scope = ? ORDER BY created_at DESC LIMIT ?`)

    this.delBranchEntriesStmt = raw.prepare(
      `DELETE FROM ukg_ml_entries WHERE branch_id IN (SELECT id FROM ukg_ml_branches WHERE scope = ?)`
    )
    this.delChapterEntriesStmt = raw.prepare(`
      DELETE FROM ukg_ml_entries WHERE chapter_id IN (
        SELECT c.id FROM ukg_ml_chapters c JOIN ukg_ml_books b ON b.id = c.book_id WHERE b.scope = ?
      )`)
    this.delChaptersStmt = raw.prepare(`DELETE FROM ukg_ml_chapters WHERE book_id IN (SELECT id FROM ukg_ml_books WHERE scope = ?)`)
    this.delBooksStmt = raw.prepare(`DELETE FROM ukg_ml_books WHERE scope = ?`)
    this.delBranchesStmt = raw.prepare(`DELETE FROM ukg_ml_branches WHERE scope = ?`)
    this.delRevisionsStmt = raw.prepare(`DELETE FROM ukg_ml_revisions WHERE scope = ?`)
  }

  // ── books ──────────────────────────────────────────────────────────────────

  upsertBook(b: {
    id: string; scope: string; slug: string; title: string; kind: string
    summary?: string | null; createdAt: number; updatedAt: number
  }): void {
    this.upsertBookStmt.run({ ...b, summary: b.summary ?? null })
  }

  getBookBySlug(scope: string, slug: string): BookRow | undefined {
    return mapBook(this.getBookBySlugStmt.get(scope, slug) as Record<string, unknown> | undefined)
  }

  getBook(id: string): BookRow | undefined {
    return mapBook(this.getBookStmt.get(id) as Record<string, unknown> | undefined)
  }

  listBooks(scope: string): BookRow[] {
    return (this.listBooksStmt.all(scope) as Array<Record<string, unknown>>).map((r) => requireMapped(mapBook(r), 'book'))
  }

  /** Books with their live chapter/entry counts — the table of contents. */
  listBookSummaries(scope: string): BookSummary[] {
    const rows = this.listBookSummariesStmt.all(scope) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      ...requireMapped(mapBook(r), 'book'),
      chapterCount: Number(r.chapter_count ?? 0),
      entryCount: Number(r.entry_count ?? 0)
    }))
  }

  touchBook(id: string, at: number): void {
    this.touchBookStmt.run(at, id)
  }

  // ── chapters ───────────────────────────────────────────────────────────────

  upsertChapter(c: {
    id: string; bookId: string; slug: string; title: string
    summary?: string | null; ordinal: number; createdAt: number; updatedAt: number
  }): void {
    this.upsertChapterStmt.run({ ...c, summary: c.summary ?? null })
  }

  getChapterBySlug(bookId: string, slug: string): ChapterRow | undefined {
    return mapChapter(this.getChapterBySlugStmt.get(bookId, slug) as Record<string, unknown> | undefined)
  }

  getChapter(id: string): ChapterRow | undefined {
    return mapChapter(this.getChapterStmt.get(id) as Record<string, unknown> | undefined)
  }

  /** Retitle a chapter, moving its slug with it. See the statement for why. */
  renameChapterRow(id: string, title: string, slug: string, at: number): void {
    this.renameChapterStmt.run(title, slug, at, id)
  }

  listChapters(bookId: string): ChapterRow[] {
    return (this.listChaptersStmt.all(bookId) as Array<Record<string, unknown>>).map((r) => requireMapped(mapChapter(r), 'chapter'))
  }

  nextOrdinal(bookId: string): number {
    const row = this.nextOrdinalStmt.get(bookId) as { next?: number } | undefined
    return Number(row?.next ?? 0)
  }

  // ── entries ────────────────────────────────────────────────────────────────

  upsertEntry(e: {
    id: string; chapterId: string; title: string; detail?: string | null
    recordKind: string; recordRef: string; provenance?: string | null
    confidence: number; importance: number; isCurrent: boolean
    supersededBy?: string | null; branchId?: string | null; verifiedAt?: number | null
    createdAt: number; updatedAt: number
  }): void {
    // The spread comes FIRST, then the null-coalesced defaults. Reversed, the
    // spread re-introduces the `undefined` the defaults just removed and the
    // driver rejects it ("value cannot be bound to parameter N") — which only
    // happens on the paths that actually omit an optional field.
    this.upsertEntryStmt.run({
      ...e,
      detail: e.detail ?? null,
      provenance: e.provenance ?? null,
      supersededBy: e.supersededBy ?? null,
      branchId: e.branchId ?? null,
      verifiedAt: e.verifiedAt ?? null,
      isCurrent: e.isCurrent ? 1 : 0
    })
  }

  getEntry(id: string): EntryRow | undefined {
    return mapEntry(this.getEntryStmt.get(id) as Record<string, unknown> | undefined)
  }

  listEntries(chapterId: string): EntryRow[] {
    return (this.listEntriesStmt.all(chapterId) as Array<Record<string, unknown>>).map((r) => requireMapped(mapEntry(r), 'entry'))
  }

  countChapterEntries(chapterId: string): number {
    const row = this.countChapterEntriesStmt.get(chapterId) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }

  /** Retire an entry in favour of its replacement; the row itself is kept. */
  supersedeEntry(id: string, supersededBy: string, at: number): void {
    this.supersedeEntryStmt.run(supersededBy, at, id)
  }

  /**
   * Case-insensitive title/detail search across a scope's live entries.
   * Lexical only on purpose — the semantic recall path is `search_memory` /
   * `search_knowledge`, which already rank against the vector and graph stores.
   * This exists so an agent can find "that note about X" without an embedding
   * round-trip.
   */
  searchEntries(scope: string, term: string, limit = 20): EntryRow[] {
    const like = `%${term.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    const rows = this.searchEntriesStmt.all(scope, like, like, limit) as Array<Record<string, unknown>>
    return rows.map((r) => requireMapped(mapEntry(r), 'entry'))
  }

  // ── revisions ──────────────────────────────────────────────────────────────

  recordRevision(r: {
    scope: string; targetKind: string; targetId: string; op: string
    before?: unknown; after?: unknown; reason?: string; createdAt: number
  }): void {
    // Destructure rather than spread: `before`/`after` are the SOURCE values that
    // become before_json/after_json, and a spread would also hand the driver
    // `before`/`after` as named parameters the statement does not declare.
    const { before, after, ...rest } = r
    this.insertRevisionStmt.run({
      ...rest,
      beforeJson: before === undefined ? null : JSON.stringify(before),
      afterJson: after === undefined ? null : JSON.stringify(after),
      reason: rest.reason ?? null
    })
  }

  listRevisions(scope: string, limit = 50): RevisionRow[] {
    const rows = this.listRevisionsStmt.all(scope, limit) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      id: Number(r.id ?? 0),
      scope: String(r.scope),
      targetKind: String(r.target_kind),
      targetId: String(r.target_id),
      op: String(r.op),
      beforeJson: nullableText(r.before_json),
      afterJson: nullableText(r.after_json),
      reason: nullableText(r.reason),
      createdAt: Number(r.created_at ?? 0)
    }))
  }

  // ── branches ────────────────────────────────────────────────────────────────

  upsertBranch(b: {
    id: string; scope: string; baseEntryId: string; title: string
    rationale?: string | null; status: string; createdAt: number; updatedAt: number
  }): void {
    this.upsertBranchStmt.run({ ...b, rationale: b.rationale ?? null })
  }

  getBranch(id: string): BranchRow | undefined {
    return mapBranch(this.getBranchStmt.get(id) as Record<string, unknown> | undefined)
  }

  /** Only branches still awaiting a decision. */
  listOpenBranches(scope: string, limit = 50): BranchRow[] {
    const rows = this.listBranchesStmt.all(scope, limit) as Array<Record<string, unknown>>
    return rows.map((r) => requireMapped(mapBranch(r), 'branch'))
  }

  listAllBranches(scope: string, limit = 100): BranchRow[] {
    const rows = this.listAllBranchesStmt.all(scope, limit) as Array<Record<string, unknown>>
    return rows.map((r) => requireMapped(mapBranch(r), 'branch'))
  }

  /** The competing evidence filed inside one branch. */
  listBranchEntries(branchId: string): EntryRow[] {
    const rows = this.listBranchEntriesStmt.all(branchId) as Array<Record<string, unknown>>
    return rows.map((r) => requireMapped(mapEntry(r), 'entry'))
  }

  /** Wipe every book, chapter, entry and revision for a scope (privacy). */
  deleteScope(scope: string): void {
    // Children first, so no row is ever orphaned by a parent going first.
    this.delBranchEntriesStmt.run(scope)
    this.delChapterEntriesStmt.run(scope)
    this.delChaptersStmt.run(scope)
    this.delBooksStmt.run(scope)
    this.delBranchesStmt.run(scope)
    this.delRevisionsStmt.run(scope)
  }
}

function requireMapped<T>(row: T | undefined, kind: string): T {
  if (row === undefined) throw new Error(`MemoryLibraryRepository: unexpected empty ${kind} row`)
  return row
}

function mapBranch(r: Record<string, unknown> | undefined): BranchRow | undefined {
  if (!r) return undefined
  return {
    id: String(r.id),
    scope: String(r.scope),
    baseEntryId: String(r.base_entry_id),
    title: String(r.title ?? ''),
    rationale: nullableText(r.rationale),
    status: String(r.status ?? 'open'),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0)
  }
}

/**
 * better-sqlite3 hands back column values typed `unknown`, so every nullable text
 * column needs the same three-way treatment. `?? null` alone is not enough: a
 * column that is neither null nor string would flow through untyped.
 */
function nullableText(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v)
}

function mapBook(r: Record<string, unknown> | undefined): BookRow | undefined {
  if (!r) return undefined
  return {
    id: String(r.id),
    scope: String(r.scope),
    slug: String(r.slug),
    title: String(r.title ?? ''),
    kind: String(r.kind ?? 'topic'),
    summary: nullableText(r.summary),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0)
  }
}

function mapChapter(r: Record<string, unknown> | undefined): ChapterRow | undefined {
  if (!r) return undefined
  return {
    id: String(r.id),
    bookId: String(r.book_id),
    slug: String(r.slug),
    title: String(r.title ?? ''),
    summary: nullableText(r.summary),
    ordinal: Number(r.ordinal ?? 0),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0)
  }
}

function mapEntry(r: Record<string, unknown> | undefined): EntryRow | undefined {
  if (!r) return undefined
  return {
    id: String(r.id),
    chapterId: String(r.chapter_id),
    title: String(r.title ?? ''),
    detail: nullableText(r.detail),
    recordKind: String(r.record_kind ?? 'note'),
    recordRef: String(r.record_ref ?? ''),
    provenance: nullableText(r.provenance),
    confidence: typeof r.confidence === 'number' ? r.confidence : 1,
    importance: typeof r.importance === 'number' ? r.importance : 0.5,
    isCurrent: Number(r.is_current ?? 1) === 1,
    supersededBy: nullableText(r.superseded_by),
    branchId: nullableText(r.branch_id),
    verifiedAt: typeof r.verified_at === 'number' ? r.verified_at : null,
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0)
  }
}
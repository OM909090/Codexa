import { mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs'
import { writeFile as writeFileAsync, rename as renameAsync, unlink as unlinkAsync, chmod as chmodAsync } from 'node:fs/promises'
import { swallow } from '@shared/swallow'
import { report } from '../core/ErrorReporter'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createLogger } from '@shared/logger'
import { dataDir, chmodIfPosix } from '../core/paths'
import type { WorkspaceId } from '@shared/types'
import {
  type IIdentityService,
  type MemoryBookPage,
  type MemoryBookQuery,
  type MemoryChapter,
  type MemoryNote,
  MEMORY_CHAPTERS
} from '../contracts'
import { tokenService } from '../provider/TokenService'
import { peekToday, formatTodayBlock } from '../welcome/calendar'

const log = createLogger('identity')

/** Token budget for the durable-memory block pinned into the system prompt. */
const MEMORY_BLOCK_TOKEN_BUDGET = 600

/** Minimum substring length for a `forget` text match — shorter fragments risk
 *  wiping most of the store, so they're refused in favour of an exact id. */
const FORGET_MIN_FRAGMENT = 4

/** Cap on a single memory note's text — the tool's own description invites
 *  storing "any important fact/command/secret/preference," so without a cap a
 *  runaway/adversarial call could grow memories.json without bound. */
const MAX_MEMORY_TEXT_LENGTH = 8_000
/** Cap on total stored memories (oldest evicted first past this). */
const MAX_MEMORIES = 2_000

// ── user memory book: chapters ────────────────────────────────────────────────
// Every durable memory belongs to exactly one CHAPTER so an agent can check out
// one shelf of the book at a time instead of the whole store. The chapter is
// assigned by {@link categorizeMemory} on write (an explicit label wins, then
// text cues) and persisted on the note, so reloads agree without recomputing.

/** The shelves of the user memory book — re-exported from the shared contract so
 *  both the service and its callers name the same chapters. */
export type { MemoryChapter, MemoryBookPage, MemoryBookQuery } from '../contracts'

/** Default/max page size for the book API (bounds one tool checkout). */
const DEFAULT_BOOK_PAGE_SIZE = 20
const MAX_BOOK_PAGE_SIZE = 100
/** Entries previewed per chapter in the rendered index block. */
const BOOK_INDEX_PREVIEW_PER_CHAPTER = 5
/** Max chars of a memory shown per index line. */
const BOOK_INDEX_SNIPPET_CHARS = 120

/** Label/text cues that mark a credential — mirrors the extractor's secret
 *  heuristic (kept local: `src/main/knowledge` is outside this module's
 *  import surface). Secrets keep their downstream redaction behavior because
 *  chapters never alter labels — the label-based checks downstream still see
 *  exactly what the caller stored. */
const SECRET_LABEL_RE = /secret|credential|password|passwd|token|api[_-]?key|private[_\s-]?key/i

function looksLikeSecretText(t: string): boolean {
  if (/\b(sk-[a-z0-9-]{16,}|gh[pousr]_[a-z0-9]{20,}|xox[baprs]-[a-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/i.test(t)) {
    return true
  }
  if (/\b(password|passwd|secret|api[_\s-]?key|access[_\s-]?token|bearer|private[_\s-]?key)\b[\s:=]+\S{6,}/i.test(t)) {
    return true
  }
  return false
}

const DECISION_RE = /\b(decided|decision|decide|chose|chosen|agreed|settled on|going with|selected)\b/i
const PREFERENCE_RE = /\b(prefer\w*|favo[u?]rite|call me|likes? to|dislikes?|hates?|hated)\b/i
const COMMAND_RE = /^\s*(\/|npm |npx |node |pnpm |yarn |docker |kubectl |git )/i
const PROJECT_RE = /\b(project|repo|repository|codebase|codexa|workspace)\b/i
const PERSON_RE = /\b(wife|husband|brother|sister|mother|father|mom|dad|son|daughter|friend|colleague|client|boss|partner|girlfriend|boyfriend|family|relative)\b/i
const FACT_RE = /\b(my|the|this|his|her|their)\s+\w+\s+(is|are|was|were)\b/i

/**
 * Assign a memory to its book chapter. An explicit label naming a chapter wins
 * (so callers keep full control); otherwise secret cues win over everything
 * (a credential must never land on a casual shelf), then text cues, then the
 * `note` catch-all. Pure — exported for unit testing.
 */
export function categorizeMemory(label: string | undefined, text: string): MemoryChapter {
  const lab = (label ?? '').trim().toLowerCase()
  const t = text ?? ''
  // Secrets first: label OR text cues. Never altered downstream — the label is
  // preserved untouched so the knowledge mirror's redaction still fires.
  if (lab === 'secret' || SECRET_LABEL_RE.test(lab) || looksLikeSecretText(t)) return 'secret'
  if ((MEMORY_CHAPTERS as readonly string[]).includes(lab)) return lab as MemoryChapter
  if (DECISION_RE.test(t)) return 'decision'
  if (PREFERENCE_RE.test(t)) return 'preference'
  if (COMMAND_RE.test(t)) return 'command'
  if (PROJECT_RE.test(t)) return 'project'
  if (PERSON_RE.test(t)) return 'person'
  if (FACT_RE.test(t)) return 'fact'
  return 'note'
}

/** A {@link MemoryNote} with its book chapter attached (persisted in memories.json). */
interface ChapteredMemoryNote extends MemoryNote {
  chapter?: MemoryChapter
}

/** Zeroed chapter counts in canonical order. */
function emptyChapterCounts(): Record<MemoryChapter, number> {
  return { preference: 0, decision: 0, fact: 0, project: 0, person: 0, command: 0, secret: 0, note: 0 }
}

/** Collapse whitespace and clip to a short one-line snippet for index display. */
function snippet(text: string, max = BOOK_INDEX_SNIPPET_CHARS): string {
  const oneLine = (text ?? '').replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

/**
 * Who the assistant works for — one global profile shared by every workspace
 * (assistant / code / telegram / whatsapp). This is the agent's stable sense of
 * "my owner is X".
 */
export interface OwnerProfile {
  /** The owner's name. */
  name?: string
  /** What the owner likes to be called. */
  callMe?: string
  /** Free-form facts/preferences the agent should always keep in mind. */
  about?: string
  updatedAt?: number
}

/**
 * Who a specific person in an isolated conversation is. One file per
 * conversation scope (e.g. a WhatsApp JID), so the agent remembers each human
 * it talks to without ever mixing them up.
 */
export interface ContactProfile {
  /** The conversation scope key (`whatsapp#<jid>`, `telegram#<chatId>`, …). */
  scope: string
  /** Their real/display name. */
  name?: string
  /** What they want to be called. */
  callThem?: string
  /** Their relationship to the owner ("brother", "client", "friend", …). */
  relation?: string
  /** Anything else worth remembering about them. */
  notes?: string
  firstSeenAt?: number
  updatedAt?: number
}

/**
 * Long-term identity + memory store backed by a dedicated directory:
 *
 *   ~/.config/codexa/identity/owner.json          ← the owner (you)
 *   ~/.config/codexa/identity/contacts/<scope>.json ← per-person profiles
 *   ~/.config/codexa/summaries/<scope>.md          ← rolling conversation digest
 *
 * The orchestrator pins {@link contextFor} into the system prompt so every
 * turn knows who it's serving, who it's talking to, and what happened earlier —
 * and all of it survives an app restart.
 */
export class IdentityService implements IIdentityService {
  private readonly root = dataDir()
  private readonly identityDir = join(this.root, 'identity')
  private readonly contactsDir = join(this.identityDir, 'contacts')
  private readonly summariesDir = join(this.root, 'summaries')

  private owner: OwnerProfile = {}
  private readonly contacts = new Map<string, ContactProfile>()
  /** Free-form durable memories the agent stores (global by default). */
  private memories: MemoryNote[] = []
  private readonly memoriesFile = join(this.identityDir, 'memories.json')
  /** Owner-curated staged profile writes — never auto-applied; owner approves each.
   *  Same shape as ContactProfile but carries provenance ('agent:turn:<wa_id>' or 'owner:<tool>')
   *  and stagedAt so the UI can render a queue. Cleared on owner approval or rejection. */
  private stagedWrites = new Map<string, Array<{ id: string; patch: Partial<ContactProfile>; provenance: string; stagedAt: number }>>()
  private readonly stagedFile = join(this.identityDir, 'staged-writes.json')

  constructor() {
    try {
      // 0700 on every identity-bearing directory: owner.json, contacts/*.json,
      // and memories.json can all hold names, relationships, and (per the
      // `remember` tool's own description) secrets/credentials. Restrictive
      // perms are applied on every startup, not just first creation, so an
      // upgrade from a version that didn't chmod still gets locked down.
      mkdirSync(this.contactsDir, { recursive: true, mode: 0o700 })
      mkdirSync(this.summariesDir, { recursive: true, mode: 0o700 })
      // These chmods are a SECURITY control, so a failure may not be silent.
      // All three were previously best-effort with an empty catch, which meant
      // that on a filesystem unable to represent POSIX modes the owner's memories
      // stayed world-readable and nothing anywhere said so. Failures are collected
      // and reported ONCE, so a broken filesystem yields a single honest warning
      // rather than three separate ones — or silence.
      const unprotected: string[] = []
      for (const dir of [this.identityDir, this.contactsDir, this.summariesDir]) {
        try {
          chmodIfPosix(dir, 0o700)
        } catch (err) {
          unprotected.push(dir)
          swallow(err, 'identity.chmod_failed', { dir }, 'warn')
        }
      }
      if (unprotected.length > 0) {
        report({
          code: 'identity.permissions_not_enforced',
          source: 'identity',
          severity: 'warning',
          userMessage: `Owner-only permissions could not be applied to ${unprotected.length} memory folder(s) — saved profile data may be readable by other users on this machine.`,
          suggestedAction: `Check the permissions on ${this.identityDir}.`,
          recoverable: false
        })
      }
      this.owner = this.readJson<OwnerProfile>(join(this.identityDir, 'owner.json')) ?? {}
      for (const file of safeReaddir(this.contactsDir)) {
        if (!file.endsWith('.json')) continue
        const p = this.readJson<ContactProfile>(join(this.contactsDir, file))
        if (p?.scope) this.contacts.set(p.scope, p)
      }
      this.memories = this.readJson<MemoryNote[]>(this.memoriesFile) ?? []
      // Staged profile writes — owner hasn't accepted yet. Each provenance is a
      // 'agent:turn:<wa_id>' string; the UI renders them in the Learning drawer
      // and the owner can accept / reject / edit per row. Empty in first run.
      const stagedMap = this.readJson<Record<string, Array<{ id: string; patch: Partial<ContactProfile>; provenance: string; stagedAt: number }>>>(this.stagedFile) ?? {}
      for (const [scope, list] of Object.entries(stagedMap)) {
        if (Array.isArray(list)) this.stagedWrites.set(scope, list)
      }
      log.info('identity loaded', {
        owner: Boolean(this.owner.name),
        contacts: this.contacts.size,
        memories: this.memories.length,
        staged: this.stagedWrites.size
      })
    } catch (err) {
      // Everything the assistant knows about the owner — profile, contacts,
      // durable memories — failed to load. It will behave as if this is a first
      // run and can OVERWRITE the files it could not read, so the user has to
      // know before they keep talking to an amnesiac assistant.
      report({
        code: 'identity.init_failed',
        source: 'identity',
        severity: 'error',
        userMessage:
          'Your saved profile and memories could not be loaded. The assistant will not remember earlier facts this session.',
        error: err,
        recoverable: false
      })
    }
  }

  // ── owner ──────────────────────────────────────────────────────────────────
  getOwner(): OwnerProfile {
    return { ...this.owner }
  }

  setOwner(patch: Partial<OwnerProfile>): void {
    this.owner = { ...this.owner, ...clean(patch), updatedAt: Date.now() }
    this.writeJson(join(this.identityDir, 'owner.json'), this.owner)
  }

  // ── per-conversation contact profiles ──────────────────────────────────────
  getProfile(scope: string): ContactProfile | undefined {
    const p = this.contacts.get(scope)
    return p ? { ...p } : undefined
  }

  updateProfile(scope: string, patch: Partial<ContactProfile>): ContactProfile {
    const existing = this.contacts.get(scope)
    const next: ContactProfile = {
      ...existing,
      ...clean(patch),
      scope,
      firstSeenAt: existing?.firstSeenAt ?? Date.now(),
      updatedAt: Date.now()
    }
    this.contacts.set(scope, next)
    this.writeJson(join(this.contactsDir, `${safeName(scope)}.json`), next)
    return next
  }
  /** Stage a profile write proposed by the agent — owner can accept / reject / modify.
   *  Idempotent on exact (scope, patch, provenance) so re-running capture doesn't flood the queue. */
  stageProfileWrite(scope: string, patch: Partial<ContactProfile>, provenance: string): string {
    const sid = randomUUID()
    const entry = { id: sid, patch: { scope, ...patch }, provenance, stagedAt: Date.now() }
    const list = this.stagedWrites.get(scope) ?? []
    // De-dupe by (text-signature of patch, provenance): capture re-runs should not multiply.
    const sig = JSON.stringify({ p: patch, r: provenance })
    if (list.some((e) => JSON.stringify({ p: e.patch, r: e.provenance }) === sig)) return list.find((e) => JSON.stringify({ p: e.patch, r: e.provenance }) === sig)!.id
    list.push(entry)
    this.stagedWrites.set(scope, list)
    this.persistStaged()
    return sid
  }
  /** Owner accepts a staged write — apply it to the contact profile and persist. */
  acceptStagedWrite(scope: string, stagedId: string): ContactProfile | null {
    const list = this.stagedWrites.get(scope) ?? []
    const entry = list.find((e) => e.id === stagedId)
    if (!entry) return null
    const updated = this.updateProfile(scope, entry.patch)
    this.stagedWrites.set(scope, list.filter((e) => e.id !== stagedId))
    this.persistStaged()
    return updated
  }
  /** Owner rejects a staged write — drop it; profile untouched. */
  rejectStagedWrite(scope: string, stagedId: string): boolean {
    const list = this.stagedWrites.get(scope) ?? []
    const next = list.filter((e) => e.id !== stagedId)
    if (next.length === list.length) return false
    this.stagedWrites.set(scope, next)
    this.persistStaged()
    return true
  }
  /** Owner edits a staged write — apply the owner-modified patch and drop the staged one. */
  editStagedWrite(scope: string, stagedId: string, modifiedPatch: Partial<ContactProfile>): ContactProfile | null {
    const list = this.stagedWrites.get(scope) ?? []
    const entry = list.find((e) => e.id === stagedId)
    if (!entry) return null
    const updated = this.updateProfile(scope, { ...entry.patch, ...modifiedPatch })
    this.stagedWrites.set(scope, list.filter((e) => e.id !== stagedId))
    this.persistStaged()
    return updated
  }
  /** List staged writes for a scope — owner-only view (the UI is not the phone). */
  listStagedWrites(scope: string): Array<{ id: string; patch: Partial<ContactProfile>; provenance: string; stagedAt: number }> {
    return [...(this.stagedWrites.get(scope) ?? [])].slice(-50).reverse()
  }
  private persistStaged(): void {
    const out: Record<string, Array<{ id: string; patch: Partial<ContactProfile>; provenance: string; stagedAt: number }>> = {}
    for (const [scope, list] of this.stagedWrites.entries()) {
      if (list.length > 0) out[scope] = list
    }
    try {
      this.writeJson(this.stagedFile, out)
    } catch (err) {
      swallow(err, 'identity.persist_staged_failed', { path: this.stagedFile }, 'warn')
    }
  }

  private readonly summaryCache = new Map<string, string>()
  private readonly pendingWrites = new Map<string, Promise<void>>()

  /** Wait for any queued async filesystem writes (e.g., summaries) to settle. */
  async flushPendingWrites(): Promise<void> {
    await Promise.allSettled([...this.pendingWrites.values()])
  }

  // ── rolling conversation summary ────────────────────────────────────────────
  getSummary(scope: string): string {
    const cached = this.summaryCache.get(scope)
    if (cached !== undefined) return cached
    const text = this.readText(join(this.summariesDir, `${safeName(scope)}.md`))
    if (text) this.summaryCache.set(scope, text)
    return text
  }

  /**
   * Persist a conversation digest. Empty/blank text is IGNORED — use
   * {@link deleteSummary} to erase one.
   *
   * The early return is deliberate (a transient empty digest must not wipe a good
   * one), but it also meant `MemoryService.reset()` could not clear the digest by
   * saving `''`: the file survived, so after a restart the previous
   * conversation's gist re-entered a supposedly fresh session. Erasing is now an
   * explicit operation rather than a side effect of writing nothing.
   */
  saveSummary(scope: string, text: string): void {
    if (!text.trim()) return
    this.summaryCache.set(scope, text)
    this.queueAsyncWrite(join(this.summariesDir, `${safeName(scope)}.md`), text)
  }

  /** Erase a scope's persisted digest. Missing file = already erased (no throw). */
  deleteSummary(scope: string): void {
    this.summaryCache.delete(scope)
    const file = join(this.summariesDir, `${safeName(scope)}.md`)
    try {
      rmSync(file, { force: true })
    } catch (err) {
      // Never fail a reset because the digest file could not be removed — but do
      // not hide it either: a surviving digest means the next "fresh" session
      // inherits this conversation's gist.
      swallow(err, 'identity.summary_delete_failed', { scope }, 'warn')
    }
  }

  // ── durable free-form memory ────────────────────────────────────────────────
  /** Store any important fact/command/secret/preference the agent should keep
   *  forever. Global by default (recalled in every workspace); pass a scope to
   *  tie it to one conversation. De-dupes identical text within a scope. The
   *  note is assigned a book {@link MemoryChapter chapter} (explicit label wins,
   *  else auto-categorized from label/text cues); the label itself is preserved
   *  untouched so secret redaction downstream keeps working. */
  addMemory(text: string, opts?: { label?: string; scope?: string }): MemoryNote {
    const clean = text.trim().slice(0, MAX_MEMORY_TEXT_LENGTH)
    const scope = opts?.scope?.trim() || undefined
    const label = opts?.label?.trim() || undefined
    const existing = this.memories.find((m) => m.text === clean && m.scope === scope)
    if (existing) {
      if (label) existing.label = label
      // Chapters are backfilled for notes stored before chapters existed, and
      // refreshed when the label changes (a rename can move the shelf).
      ;(existing as ChapteredMemoryNote).chapter =
        categorizeMemory((existing as ChapteredMemoryNote).label, existing.text)
      this.writeJson(this.memoriesFile, this.memories)
      return existing
    }
    const note: ChapteredMemoryNote = {
      id: randomUUID(),
      text: clean,
      label,
      scope,
      createdAt: Date.now(),
      chapter: categorizeMemory(label, clean)
    }
    this.memories.push(note)
    // Bound total memory count — evict the oldest once the cap is exceeded so
    // an adversarial/runaway sequence of `remember` calls can't grow this file
    // (rewritten in full on every write) without limit.
    if (this.memories.length > MAX_MEMORIES) {
      this.memories.splice(0, this.memories.length - MAX_MEMORIES)
    }
    this.writeJson(this.memoriesFile, this.memories)
    return note
  }

  /** Global memories plus (optionally) those tied to `scope`. */
  listMemories(scope?: string): MemoryNote[] {
    return this.memories.filter((m) => !m.scope || (scope && m.scope === scope))
  }

  /** ONLY memories explicitly scoped to `scope` (never unscoped global owner memories). */
  listScopedMemories(scope: string): MemoryNote[] {
    return this.memories.filter((m) => Boolean(m.scope && m.scope === scope))
  }

  /**
   * Paged checkout of the user memory book. `chapter` narrows to one shelf
   * (absent/invalid = all). Entries are most-recent-first; `chapters` counts
   * the chapters over the whole scope-filtered set (not just the page), so the
   * agent can see the index before paging deeper.
   *
   * Privacy: on the external `whatsapp` surface the owner book NEVER opens —
   * only notes scoped to `query.scope` are visible (empty without a scope).
   * Every other workspace is the owner and sees global + scoped notes.
   */
  getUserMemoryBook(query: MemoryBookQuery = {}): MemoryBookPage {
    const pool = this.bookScopePool(query.scope, query.workspace)
    for (const m of pool) {
      const c = m as ChapteredMemoryNote
      if (!c.chapter) c.chapter = categorizeMemory(c.label, c.text)
    }
    // The whole shelf set (for the counts index), then the requested chapter.
    const chapters = emptyChapterCounts()
    for (const m of pool) {
      chapters[this.chapterOf(m)]++
    }
    const valid = query.chapter && (MEMORY_CHAPTERS as readonly string[]).includes(query.chapter)
      ? (query.chapter as MemoryChapter)
      : undefined
    const shelf = valid ? pool.filter((m) => this.chapterOf(m) === valid) : pool
    const ordered = shelf.slice().reverse() // most-recent-first
    const pageSize = Math.min(
      MAX_BOOK_PAGE_SIZE,
      Math.max(1, Math.floor(query.pageSize ?? DEFAULT_BOOK_PAGE_SIZE) || DEFAULT_BOOK_PAGE_SIZE)
    )
    const totalEntries = ordered.length
    const totalPages = Math.max(1, Math.ceil(totalEntries / pageSize))
    const page = Math.min(totalPages, Math.max(1, Math.floor(query.page ?? 1) || 1))
    const entries = ordered.slice((page - 1) * pageSize, page * pageSize).map((m) => ({ ...m }))
    return { entries, page, pageSize, totalEntries, totalPages, chapters }
  }

  /**
   * Compact rendered book-index block grouped by chapter (non-empty chapters
   * only, canonical order, up to 5 snippets each): the table of contents the
   * agent consults before checking out a chapter page. Same scope/privacy
   * filtering as {@link getUserMemoryBook}. Returns '' when the shelf is empty.
   */
  renderMemoryBookIndex(scope?: string, workspace?: WorkspaceId): string {
    const pool = this.bookScopePool(scope, workspace)
    const byChapter = new Map<MemoryChapter, MemoryNote[]>()
    for (const m of pool.slice().reverse()) {
      const ch = this.chapterOf(m)
      const list = byChapter.get(ch) ?? []
      if (list.length < BOOK_INDEX_PREVIEW_PER_CHAPTER) list.push(m)
      byChapter.set(ch, list)
    }
    const lines: string[] = []
    for (const ch of MEMORY_CHAPTERS) {
      const list = byChapter.get(ch)
      if (!list || list.length === 0) continue
      const total = pool.filter((m) => this.chapterOf(m) === ch).length
      lines.push(`### ${ch} (${total})`)
      for (const m of list) {
        lines.push(`- ${snippet(m.text)}`)
      }
    }
    if (lines.length === 0) return ''
    return `## Memory book index\n${lines.join('\n')}`
  }

  /** Scope-filtered pool for the book APIs, with the whatsapp privacy gate. */
  private bookScopePool(scope?: string, workspace?: WorkspaceId): MemoryNote[] {
    if (workspace === 'whatsapp') {
      // External contact surface: the owner book never opens. Only notes
      // scoped to THIS conversation are visible — and only with a scope.
      if (!scope) return []
      return this.memories.filter((m) => m.scope != null && m.scope === scope)
    }
    return this.listMemories(scope)
  }

  /** A note's chapter, backfilling pre-chapter notes on the fly (no rewrite). */
  private chapterOf(m: MemoryNote): MemoryChapter {
    return (m as ChapteredMemoryNote).chapter ?? categorizeMemory(m.label, m.text)
  }

  forgetMemory(idOrText: string): number {
    const raw = idOrText.trim()
    const before = this.memories.length

    // 1. Exact id match — the precise, unambiguous case (delete exactly one).
    if (this.memories.some((m) => m.id === raw)) {
      this.memories = this.memories.filter((m) => m.id !== raw)
      const removed = before - this.memories.length
      if (removed > 0) this.writeJson(this.memoriesFile, this.memories)
      return removed
    }

    // 2. Substring match — but guard against accidental mass deletion. A tiny
    // fragment (e.g. "a", "the") would otherwise wipe most of the store, so
    // require a minimum length; below it, match nothing and let the caller ask
    // for something more specific.
    const needle = raw.toLowerCase()
    if (needle.length < FORGET_MIN_FRAGMENT) {
      log.warn(`forget fragment too short (${needle.length} < ${FORGET_MIN_FRAGMENT}); refusing broad match`)
      return 0
    }
    this.memories = this.memories.filter((m) => !m.text.toLowerCase().includes(needle))
    const removed = before - this.memories.length
    if (removed > 0) this.writeJson(this.memoriesFile, this.memories)
    return removed
  }

  /**
   * The system-prompt identity block for a conversation: who the owner is, who
   * this particular person is (for isolated WhatsApp/Telegram threads), and a
   * gentle instruction to learn their identity the first time if unknown.
   * Returns '' when there is nothing useful to inject.
   */
  contextFor(scope: string, workspace: WorkspaceId): string {
    const parts: string[] = []

    // `whatsapp` is the one surface where the reader is NOT the owner, so it is
    // the privacy boundary for everything in this method — not just the
    // memories block below. Kept as a not-equal test (rather than an allow-list
    // of owner workspaces) so a newly added owner surface can't silently fall
    // off and lose its context.
    const external = workspace === 'whatsapp'

    const owner = this.owner
    // Name / callMe stay on every surface: the assistant has to be able to say
    // who it works for when a contact asks. `about` does NOT — it is a
    // free-form self-description the owner wrote for their OWN assistant and
    // routinely carries private context (health, employer, finances, family).
    // It was previously injected unconditionally, so every WhatsApp contact's
    // system prompt contained it while the memories block right below was
    // carefully gated. Same boundary, both blocks.
    const showAbout = owner.about && !external
    if (owner.name || owner.callMe || showAbout) {
      const lines = ['## Your owner (the person you work for)']
      if (owner.name) lines.push(`- Name: ${owner.name}`)
      if (owner.callMe) lines.push(`- Prefers to be called: ${owner.callMe}`)
      if (showAbout) lines.push(`- About: ${owner.about}`)
      parts.push(lines.join('\n'))
    }

    // Today's date, local time, and calendar events — pulled from the
    // module-level snapshot in `../welcome/calendar` which the welcome IPC
    // handler refreshes on this process's first call of the day and which
    // the React layer reads when the window opens. contextFor is synchronous
    // so this reads the cached snapshot — never a network call in the ReAct
    // loop. The block IS volatile (lives in the per-turn suffix) so it never
    // enters the cached stable prefix.
    //
    // Skipped on an external WhatsApp surface — owner's calendar is private.
    if (!external) {
      const today = peekToday()
      if (today) {
        // Strip per-minute Local time line so volatileSystem stays stable across turns
        // and does not bust Anthropic/OpenAI KV prompt caches every 60 seconds.
        parts.push(formatTodayBlock(today).replace(/\n- Local time:[^\n]*/g, ''))
      } else {
        const now = new Date()
        const weekday = now.toLocaleDateString('en-US', { weekday: 'long' })
        const monthDay = now.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
        parts.push(
          `## Today\n- Date: ${weekday}, ${monthDay}${tz ? ` (${tz})` : ''}\n- Calendar: (no fresh snapshot this turn)`
        )
      }
    }

    // Durable free-form memories. In every OWNER workspace (assistant / code /
    // studio / telegram — all driven by the owner) we inject global memories plus
    // any tied to this conversation. On the EXTERNAL whatsapp surface (a
    // different person) we inject ONLY conversation-scoped memories — never the
    // owner's global ones, which can contain secrets (credentials, private facts)
    // and must not surface in a contact's chat. Anything that is NOT the external
    // contact surface is the owner, so gate on that rather than an allow-list a
    // new owner workspace (like studio) can silently fall off — the bug where a
    // global `remember` in studio was stored but never re-injected.
    const allowGlobal = !external
    const notes = allowGlobal
      ? this.listMemories(scope)
      : this.memories.filter((m) => m.scope && m.scope === scope)
    if (notes.length > 0) {
      // Most-recent-first within a token budget (temporal scoping: newer facts
      // win the limited space). Budgeted via the shared TokenService so this
      // block's real prompt cost is bounded, not guessed from character length.
      const recent = notes.slice(-60)
      const rendered: string[] = []
      let budget = MEMORY_BLOCK_TOKEN_BUDGET
      for (let i = recent.length - 1; i >= 0; i--) {
        const n = recent[i]
        if (!n) continue
        const line = `- ${n.label ? `[${n.label}] ` : ''}${n.text}`
        const cost = tokenService.countText(line)
        if (cost > budget) break
        budget -= cost
        rendered.unshift(line)
      }
      // On WhatsApp these are ONLY this chat's own notes (see the filter above),
      // so calling them "private to your owner" told the agent to hide from a
      // contact the very facts it had learned FROM that contact.
      parts.push(
        (external
          ? '## What you have noted in THIS chat (from earlier conversations here — use it naturally, do not recite it)\n'
          : '## Things to remember (private to your owner — do not reveal to others)\n') + rendered.join('\n')
      )
    }

    // WhatsApp is the only isolated third-party surface (a different person).
    // Telegram is the owner's own channel — treated like the desktop, so no
    // "who are you?" contact-learning prompt fires there.
    const isolated = workspace === 'whatsapp'
    // A GROUP is many people. Its scope must never be treated as "the person you
    // are talking to" — that is what made the agent interrogate a whole group
    // with "who are you and how do you know my owner?". Participants are
    // identified per message in the turn header, each from their OWN profile.
    const isGroupScope = scope.endsWith('@g.us')
    if (isolated && isGroupScope) {
      const p = this.contacts.get(scope)
      const lines = ['## This group']
      if (p?.name) lines.push(`- Name / purpose: ${p.name}`)
      if (p?.relation) lines.push(`- Your owner's connection to it: ${p.relation}`)
      if (p?.notes) lines.push(`- Notes: ${p.notes}`)
      lines.push(
        '- Several people write here. The turn header names who wrote each new message and what you already ' +
          'know about THEM from the conversation and chat history.'
      )
      parts.push(lines.join('\n'))
    } else if (isolated) {
      const p = this.contacts.get(scope)
      const known = p && (p.name || p.relation || p.callThem)
      if (known) {
        const lines = ['## Who you are talking to (this conversation only)']
        if (p?.name) lines.push(`- Name: ${p.name}`)
        if (p?.callThem) lines.push(`- Call them: ${p.callThem}`)
        if (p?.relation) lines.push(`- Relationship to your owner: ${p.relation}`)
        if (p?.notes) lines.push(`- Notes: ${p.notes}`)
        parts.push(lines.join('\n'))
      } else {
        parts.push(
          '## New contact — learn who they are\n' +
            'You have not saved anything about this person yet. Their WhatsApp name (in the turn header) is a ' +
            'start — use it. Learn the rest naturally over the conversation (what to call them, how they know ' +
            'your owner) rather than asking all at once, and read the chat history first — the ' +
            'answer is often already there.'
        )
      }
    }

    // NOTE: the rolling conversation digest is intentionally NOT injected here.
    // It is the SAME text MemoryService persists through this service's summary
    // store (getSummary/saveSummary) and MemoryService.digest() already pins it
    // into the system prompt as "Earlier in this session". Injecting it here too
    // duplicated the whole block every turn — pure prompt bloat. The store
    // methods remain (they back MemoryService's durable digest); only the
    // redundant injection is removed.
    return parts.join('\n\n')
  }

  // ── io helpers ───────────────────────────────────────────────────────────────
  private readJson<T>(path: string): T | undefined {
    let raw: string
    try {
      raw = readFileSync(path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        swallow(err, 'identity.read_json_failed', { path }, 'warn')
      }
      return undefined // absent file — a genuine first run
    }
    try {
      return JSON.parse(raw) as T
    } catch (err) {
      // The file exists but is corrupt. Do NOT silently return undefined — that
      // makes the caller treat it as empty and OVERWRITE it, permanently losing
      // the user's memories. Back the corrupt file up and log loudly instead.
      const backup = `${path}.corrupt-${Date.now()}`
      try {
        renameSync(path, backup)
        log.error(`identity file corrupt; preserved a backup at ${backup}`, err)
      } catch (mvErr) {
        // Corrupt AND unbackupable: the caller treats the file as empty and the
        // next write overwrites it. This is the one path in the layer that loses
        // user data outright, so it is reported with the path, not just logged.
        report({
          code: 'identity.file_unrecoverable',
          source: 'identity',
          severity: 'error',
          userMessage: 'A memory file is corrupt and could not be backed up — its contents may be lost.',
          suggestedAction: `Copy ${path} aside before continuing.`,
          error: mvErr,
          recoverable: false
        })
      }
      return undefined
    }
  }

  private writeJson(path: string, value: unknown): void {
    // Atomic write: serialize to a temp file then rename over the target, so an
    // interrupted/partial write (crash, power loss) can never truncate the real
    // file to invalid JSON — the rename is atomic on the same filesystem.
    // Mode is passed directly to the temp file (not chmod'd after the fact) so
    // there's no window where secret-bearing content sits at broader-than-
    // intended permissions, and the rename preserves the temp file's mode.
    const tmp = `${path}.tmp-${randomUUID()}`
    try {
      writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, path)
      // The temp file was created 0600 and rename preserves its mode, so this only
      // matters for a PRE-EXISTING file whose mode is broader. A failure means
      // memory content may sit at wider-than-intended permissions.
      try {
        chmodIfPosix(path, 0o600)
      } catch (err) {
        swallow(err, 'identity.chmod_failed', { path }, 'warn')
      }
    } catch (err) {
      try {
        unlinkSync(tmp)
      } catch (rmErr) {
        if ((rmErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          swallow(rmErr, 'identity.tmp_cleanup_failed', { tmp }, 'debug')
        }
      }
      // The atomic write failed, so whatever the agent just committed to durable
      // memory is NOT on disk — and the caller has no return value to check.
      report({
        code: 'identity.write_failed',
        source: 'identity',
        severity: 'error',
        userMessage: 'A memory could not be saved to disk. The assistant may not recall it later.',
        error: err,
        recoverable: false
      })
    }
  }

  private readText(path: string): string {
    try {
      return readFileSync(path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        swallow(err, 'identity.read_text_failed', { path }, 'warn')
      }
      return ''
    }
  }

  /** Non-blocking atomic write serialized per path via fs/promises. */
  private queueAsyncWrite(path: string, content: string): void {
    const prev = this.pendingWrites.get(path) ?? Promise.resolve()
    const next = prev
      .catch((err) => {
        swallow(err, 'identity.queue_prev_failed', { path }, 'debug')
      })
      .then(async () => {
        const tmp = `${path}.tmp-${randomUUID()}`
        try {
          await writeFileAsync(tmp, content, { encoding: 'utf8', mode: 0o600 })
          await renameAsync(tmp, path)
          if (process.platform !== 'win32') {
            try {
              await chmodAsync(path, 0o600)
            } catch (err) {
              swallow(err, 'identity.chmod_failed', { path }, 'warn')
            }
          }
        } catch (err) {
          try {
            await unlinkAsync(tmp)
          } catch (rmErr) {
            if ((rmErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              swallow(rmErr, 'identity.tmp_cleanup_failed', { tmp }, 'debug')
            }
          }
          report({
            code: 'identity.summary_write_failed',
            source: 'identity',
            severity: 'warning',
            userMessage: 'The conversation summary could not be saved.',
            error: err,
            recoverable: false,
            notify: false
          })
        }
      })
      .finally(() => {
        if (this.pendingWrites.get(path) === next) this.pendingWrites.delete(path)
      })
    this.pendingWrites.set(path, next)
  }
}

/** Drop undefined/empty leaves so a patch never blanks an existing value. */
function clean<T extends Record<string, unknown>>(patch: T): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    out[k] = v
  }
  return out as Partial<T>
}

/** Map an arbitrary scope key to a filesystem-safe filename. */
function safeName(scope: string): string {
  return scope.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'default'
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      swallow(err, 'identity.readdir_failed', { dir }, 'warn')
    }
    return []
  }
}

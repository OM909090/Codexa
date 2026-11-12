import { promises as fs, realpathSync } from 'node:fs'
import path from 'node:path'
import { isHardIsolatedWorkspace, type WorkspaceId } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { SandboxPolicy } from '../../../core/correlation'
import type { PathValidator } from '../../../security/PathValidator'
import type { Tool } from '../../types'
import { sanitizeSegment } from '../workspaceRoots'
import {
  BATCH_READ_CONCURRENCY,
  BATCH_READ_MAX_FILES,
  batchBudgetReached,
  splitWaves
} from '@shared/batchRead'
import { countLineChanges } from '@shared/lineDiff'
import { checkRevision, revisionOf, staleRevisionError, MISSING_REVISION } from '@shared/fileRevision'
import { checkOwnership, type FileOwnership } from '@shared/fileOwnership'
import { isWithin } from '../../agentWorkspace'

const MAX_READ_BYTES = 10 * 1024 * 1024 // 10 MiB cap on file reads
const MAX_WRITE_BYTES = 10 * 1024 * 1024 // 10 MiB cap on file writes (OOM guard)
const MAX_LIST_ENTRIES = 500
/**
 * The "before" content rides along with the diff so the transcript can show
 * the REAL change (not just the counts) — the renderer cannot read the file
 * itself: by the time the tool-call event reaches it, the write has usually
 * already landed, so a renderer-side read would get the NEW content and the
 * diff would show nothing. Past this size the counts are kept but the text is
 * dropped (a multi-megabyte file is not worth carrying through the event bus).
 */
const MAX_DIFF_BEFORE_BYTES = 256 * 1024

/** The pre-write content for a diff — empty when the file is too large. */
function diffBefore(before: string): string | undefined {
  return Buffer.byteLength(before, 'utf8') > MAX_DIFF_BEFORE_BYTES ? undefined : before
}

/** The post-write content for a diff — the file as it was right after THIS edit. */
function diffAfter(after: string): string | undefined {
  return Buffer.byteLength(after, 'utf8') > MAX_DIFF_BEFORE_BYTES ? undefined : after
}
/** Batch read_file waves/budget/cap live in `@shared/batchRead` (single source
 *  the renderer reconcile path + tests plan against). Re-exported here so the
 *  tool body below reads the SAME numbers, never a drifted copy. */

/**
 * Filesystem tools jailed to the live workspace root (resolved fresh on every
 * call via `getRoot`, so opening a new project folder immediately re-targets
 * the tools). Every path argument is resolved against the root and validated to
 * stay inside it, so the model can never escape the workspace via `..` or an
 * absolute path.
 *
 * Two layers of containment:
 *   1. A lexical jail against `getRoot()` (fast, catches `..`/absolute paths).
 *   2. The shared `PathValidator` firewall (when injected): realpath-resolves
 *      the target so a SYMLINK inside the workspace can't dereference outside
 *      it, and enforces the protected-path blocklist (~/.ssh, ~/.aws, ~/.gnupg,
 *      ~/.config/codexa, …) so credential stores are never read/written even
 *      when the workspace root is the home directory.
 */
/**
 * Called right BEFORE write_file/edit_file writes, so a generation-scoped
 * snapshot of the pre-write file state can be captured (keyed by the run's
 * `__taskId`). Best-effort — an implementation must never throw into the write.
 */
export type FileWriteHook = (info: {
  generationId?: string
  workspace?: WorkspaceId
  absPath: string
  rel?: string
  newContent: string
}) => void | Promise<void>

export function createFileTools(
  getRoot: (ws?: WorkspaceId) => string,
  paths?: PathValidator,
  isFullAccess?: (ws: WorkspaceId) => boolean,
  onFileWrite?: FileWriteHook,
  /** The calling run's sandbox (a live background task), if any. */
  getSandbox?: () => SandboxPolicy | undefined,
  /**
   * The FILE OWNERSHIP scope of the calling run, if any.
   *
   * A concurrent coding task declares which paths it may modify. The check
   * runs HERE — at the tool-execution layer — not in a prompt: a prompt
   * instruction is a request the model can forget or be talked out of, while
   * this is an enforcement. A write outside the scope is REFUSED with a
   * structured message telling the agent to record the dependency instead.
   *
   * Optional ⇒ unrestricted, which preserves the behaviour of every existing
   * task that declares no scope.
   */
  getOwnership?: (input: Record<string, unknown>) => FileOwnership | null | undefined
): Tool[] {
  /** Whether the calling workspace is in Full-Access mode (composer toggle). The
   *  orchestrator injects `__workspace` into every tool input. */
  function fullAccessFor(input: Record<string, unknown>): boolean {
    // A sandboxed run never has Full Access, whatever the workspace toggle says.
    if (getSandbox?.()) return false
    const ws = input.__workspace
    // WhatsApp is HARD-ISOLATED per user: its file tools are ALWAYS jailed to
    // the sender's own per-user folder (see rootFor), so one contact's agent
    // session can never read/write another contact's files or escape to the
    // system — regardless of the global full-access flag. Every OTHER workspace
    // still honors the composer's Full-Access toggle (telegram = owner, full
    // system reach; assistant/code = opt-in).
    if (isHardIsolatedWorkspace(ws)) return false
    return typeof ws === 'string' && isFullAccess ? isFullAccess(ws as WorkspaceId) : false
  }

  /** The calling workspace (from the injected `__workspace`), so each tool
   *  resolves paths against THAT workspace's dedicated data root. */
  function workspaceOf(input: Record<string, unknown>): WorkspaceId | undefined {
    return typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined
  }

  /**
   * Per-user key for user-scoped workspaces. WhatsApp is multi-user, so each
   * sender (the orchestrator injects their id as `__conversationId`) gets their
   * OWN subfolder under the whatsapp root — their files are isolated and the
   * directory itself records WHICH user created them. Empty for single-owner
   * workspaces (assistant/code/telegram = one shared root, telegram being the
   * owner-only bridge with full-system reach).
   */
  function userKeyOf(input: Record<string, unknown>): string {
    if (input.__workspace !== 'whatsapp') return ''
    const id = input.__conversationId
    return typeof id === 'string' ? sanitizeSegment(id) : ''
  }

  /**
   * The base directory for a call: the workspace root, plus a per-user subfolder
   * for user-scoped workspaces (whatsapp). This is the ONE place a workspace's
   * files land — so a whatsapp user's created files always go under their own
   * folder rather than a shared/random location. Relative paths resolve here;
   * Full-Access still lets the owner reach absolute paths outside it.
   */
  function rootFor(input: Record<string, unknown>): string {
    // A sandboxed run resolves relative paths in its own working folder.
    const sandbox = getSandbox?.()
    if (sandbox) return sandbox.root
    const base = getRoot(workspaceOf(input))
    const key = userKeyOf(input)
    return key ? path.join(base, key) : base
  }

  /**
   * Hand the about-to-be-written file to the generation-snapshot hook BEFORE the
   * write lands (so it reads the pre-write content). Keyed by the run's injected
   * `__taskId` so the change can later be reverted as one generation. Best-effort
   * and fully swallowed — snapshotting must never break the agent's real write.
   */
  async function captureBeforeWrite(target: string, newContent: string, input: Record<string, unknown>): Promise<void> {
    if (!onFileWrite) return
    try {
      await onFileWrite({
        generationId: typeof input.__taskId === 'string' ? input.__taskId : undefined,
        workspace: workspaceOf(input),
        absPath: target,
        rel: typeof input.path === 'string' ? input.path : target,
        newContent
      })
    } catch {
      /* snapshot is best-effort — never block or fail the write */
    }
  }

  /**
   * THE SEEN REVISIONS — the content hash of every file this conversation has
   * READ, keyed by (conversation scope, path).
   *
   * WHY A REGISTRY RATHER THAN A PARAMETER
   * ──────────────────────────────────────
   * The obvious design is "read_file returns a revision; the agent passes it
   * back on write". It has two problems. First, it pollutes the returned
   * CONTENT: the bytes a read returns must be byte-identical to the file, so
   * a marker prefix in the text would change what the model sees. Second, it
   * makes the protection OPT-IN: an agent that forgets the parameter gets no
   * protection at all.
   *
   * The registry fixes both. The read RECORDS the revision it served; the
   * write looks up the revision this conversation last saw for that path and
   * compares. The agent does nothing differently — the protection is
   * automatic, and the content stays exactly the file.
   *
   * The scope key matters: two conversations reading the same file each get
   * their own "last seen" revision, so one conversation's read never
   * invalidates another's write.
   */
  const seenRevisions = new Map<string, string>()
  /** How many (scope, path) revisions to remember before evicting the oldest. */
  const MAX_SEEN_REVISIONS = 2000

  /**
   * The conversation scope a tool call belongs to.
   *
   * The orchestrator injects `__scope` (the memory key) into every call, so
   * this is the conversation the call is part of. Absent (a direct call in a
   * test) ⇒ a single shared scope, which is correct: there is only one
   * conversation in play.
   */
  function scopeKeyOf(input: Record<string, unknown> | undefined): string {
    const s = input?.__scope
    return typeof s === 'string' && s ? s : '_default'
  }

  /** Record the revision a read just served. */
  function recordRevision(scope: string, rel: unknown, content: string): void {
    if (typeof rel !== 'string' || !rel) return
    const key = `${scope}\u0000${canonicalRel(rel)}`
    // Refresh the insertion order so the eviction below is least-recently-used.
    seenRevisions.delete(key)
    seenRevisions.set(key, revisionOf(content))
    while (seenRevisions.size > MAX_SEEN_REVISIONS) {
      const oldest = seenRevisions.keys().next()
      if (oldest.done) break
      seenRevisions.delete(oldest.value)
    }
  }

  /**
   * The revision the WRITER believes it is replacing.
   *
   * Two sources, in order:
   *   1. An explicit `expectedRevision` argument — the model may quote it,
   *      and the schema advertises it.
   *   2. The revision this conversation last SAW for the path (the registry
   *      above). This is the default and needs nothing from the model.
   *
   * Returns undefined when neither is available — the write then proceeds
   * unchecked, exactly as before this guard existed.
   */
  function expectedRevisionOf(input: Record<string, unknown>, rel?: unknown): string | undefined {
    const explicit = input.expectedRevision
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
    if (typeof rel !== 'string' || !rel) return undefined
    return seenRevisions.get(`${scopeKeyOf(input)}\u0000${canonicalRel(rel)}`)
  }

  /**
   * The canonical form of a workspace-relative path, used as the registry
   * key. So './src/foo.ts', 'src/foo.ts' and 'src//foo.ts' are ONE entry —
   * the agent is not required to spell the path the same way twice for the
   * guard to recognise it.
   *
   * `..` IS COLLAPSED. It used to be kept, which meant the agent could read
   * `src/foo.ts` and then write `src/../src/foo.ts` and land in a DIFFERENT
   * registry key — so the guard found no recorded revision, concluded there was
   * nothing to be stale against, and let the write through unchecked. The
   * whole point of the guard is defeated by a spelling difference.
   */
  function canonicalRel(rel: string): string {
    const unified = rel.replace(/\\/g, '/')
    const segments: string[] = []
    for (const raw of unified.split('/')) {
      if (raw === '' || raw === '.') continue
      if (raw === '..') {
        if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop()
        else segments.push('..')
        continue
      }
      segments.push(raw)
    }
    return segments.join('/')
  }

  /**
   * Guard a write against a STALE base.
   *
   * Reads the file's CURRENT content, computes its revision and compares it
   * with the revision the writer based its change on. A mismatch means the
   * file changed under the writer, so the write is refused with a structured
   * error and NOTHING is written.
   *
   * Returns null when the write may proceed.
   */
  async function staleRevisionGuard(
    target: string,
    input: Record<string, unknown>,
    label: string
  ): Promise<{ error: string; code: string } | null> {
    const expected = expectedRevisionOf(input, label)
    if (!expected) return null
    let current: string
    let missing = false
    try {
      current = await fs.readFile(target, 'utf8')
    } catch {
      current = ''
      missing = true
    }
    const actual = missing ? MISSING_REVISION : revisionOf(current)
    const check = checkRevision(expected, actual, missing)
    if (check.ok) return null
    const err = staleRevisionError(label, check.expected, check.actual, missing)
    return { error: err.message, code: err.error }
  }

  /**
   * The path RELATIVE TO THE ROOT, with `..` collapsed.
   *
   * The scope check must be enforced against the file the write actually
   * lands on, not against the spelling the model supplied. Resolving first
   * and then taking the relative path is what makes `src/other/../core/x.ts`
   * and `src/core/x.ts` the same path — so a scope cannot be escaped by
   * inserting a `..` segment.
   *
   * A path that climbs ABOVE the root keeps its leading `..` (so it can never
   * match an in-scope pattern) and the tool's own jail refuses it separately.
   */
  function relativeTo(base: string, rel: string): string {
    const resolved = path.resolve(base, rel)
    const relToBase = path.relative(path.resolve(base), resolved)
    // A path outside the root is reported as the absolute path, which no
    // in-scope pattern can match.
    if (relToBase.startsWith('..') || path.isAbsolute(relToBase)) return relToBase
    return relToBase
  }

  /**
   * The ownership scope of the calling run, resolved from its injected ids.
   *
   * The scope is looked up by the run's `__taskId` / `__subAgentId`, so the
   * tool layer does not need to know how scopes are stored.
   */
  function ownershipOf(input: Record<string, unknown>): FileOwnership | null | undefined {
    if (!getOwnership) return undefined
    try {
      return getOwnership(input)
    } catch {
      // A resolver that throws must not break the write: fail OPEN here, the
      // same direction every other best-effort hook in this file takes.
      return undefined
    }
  }

  /**
   * Guard a write against the run's FILE OWNERSHIP scope.
   *
   * Returns null when the write may proceed.
   */
  function ownershipGuard(
    input: Record<string, unknown>,
    relPath: string,
    absPath?: string
  ): { error: string; code: string } | null {
    const scope = ownershipOf(input)
    if (!scope) return null
    // Ownership partitions the PROJECT between team members. A member's own
    // private folder and its team's shared folder are always its to write.
    if (absPath && scope.exemptRoots?.some((r) => isWithin(r, absPath))) return null
    const check = checkOwnership(scope, relPath)
    if (check.allowed) return null
    return {      error: check.message ?? `"${relPath}" is outside your write scope.`,
      code: 'FILE_SCOPE_VIOLATION'
    }
  }

  /**
   * Resolve a user-supplied path. In the default (jailed) mode it must stay
   * inside the workspace root AND pass the PathValidator firewall. In
   * Full-Access mode (`full`) both are lifted, so the agent can reach any path
   * the owner allowed by toggling Full access in the composer.
   */
  function resolveJailed(rel: unknown, baseDir: string, full = false, mode: 'read' | 'write' = 'read'): string {
    if (typeof rel !== 'string' || rel.length === 0) {
      throw new Error('path must be a non-empty string, e.g. "src/index.ts" (an absolute path is allowed in Full-Access mode).')
    }
    const base = path.resolve(baseDir)
    const resolved = path.resolve(base, rel)
    // SANDBOXED RUN (a live background task): the jail is the sandbox's roots, not
    // the workspace root — writes only inside the writable folders, reads also in
    // the extra readable ones — checked on the lexical path AND on its realpath, so
    // a symlink planted inside the sandbox cannot point a write outside it.
    const sandbox = getSandbox?.()
    if (sandbox) {
      const roots = mode === 'write' ? sandbox.writeRoots : [...sandbox.writeRoots, ...sandbox.readRoots]
      const inside = (p: string): boolean => roots.some((r) => isInsideRoot(r, p))
      if (!inside(resolved)) {
        throw new Error(
          mode === 'write'
            ? `path "${rel}" is outside the folders this task may write (${sandbox.writeRoots.join(', ')}). Write inside your working folder.`
            : `path "${rel}" is outside the folders this task may read (${roots.join(', ')}).`
        )
      }
      const real = paths ? paths.validate(resolved) : resolved
      if (!inside(real)) throw new Error(`path "${rel}" resolves outside this task's folders (through a link).`)
      return real
    }
    // Full-Access: no workspace jail, no protected-path firewall.
    if (full) return resolved
    const relToBase = path.relative(base, resolved)
    if (relToBase.startsWith('..') || path.isAbsolute(relToBase)) {
      throw new Error(
        `path "${rel}" escapes the workspace root. Pass a path INSIDE the project, relative to its root ` +
          '(e.g. "src/index.ts"), or turn on "Full access" in the composer to reach outside the workspace.'
      )
    }
    // Defense-in-depth: realpath + protected-path + granted-root firewall.
    // This is what defeats symlink escapes and blocks credential stores; the
    // lexical check above is purely a fast pre-filter. Mirrors FileService.
    if (paths) return paths.validate(resolved)
    return resolved
  }

  /** Read one jailed file, optionally a 1-based [offset, offset+limit) line
   *  range. Returns the text (with a header note when a range was applied). */
  async function readOne(
    rel: unknown,
    baseDir: string,
    offset?: number,
    limit?: number,
    full = false,
    input?: Record<string, unknown>
  ): Promise<string> {
    const target = resolveJailed(rel, baseDir, full)
    const stat = await fs.stat(target)
    if (!stat.isFile()) throw new Error(`"${String(rel)}" is not a file (it may be a directory — use list_dir to list a directory's entries).`)
    if (stat.size > MAX_READ_BYTES) {
      throw new Error(`file "${String(rel)}" is too large (${stat.size} bytes, max ${MAX_READ_BYTES}). Read a line range with offset/limit instead of the whole file.`)
    }
    const content = await fs.readFile(target, 'utf8')
    // The REVISION is RECORDED, not returned. It is computed over the WHOLE
    // file (not the returned slice), so it identifies the exact bytes the
    // agent based its reasoning on — a line-range read still yields a
    // revision that changes when ANY part of the file changes.
    //
    // It is deliberately NOT written into the returned text: the content a
    // read returns must be byte-identical to the file, because callers
    // (and tests) compare it against the file and against each other. A
    // marker prefix would change the file's bytes as seen by the model.
    recordRevision(scopeKeyOf(input), rel, content)
    const hasRange = (typeof offset === 'number' && offset > 0) || (typeof limit === 'number' && limit > 0)
    if (!hasRange) return content
    const lines = content.split('\n')
    const start = Math.max(0, (offset && offset > 0 ? offset : 1) - 1)
    const count = limit && limit > 0 ? limit : lines.length - start
    const slice = lines.slice(start, start + count)
    const shownEnd = start + slice.length
    const note = `[lines ${start + 1}–${shownEnd} of ${lines.length}]`
    return `${note}\n${slice.join('\n')}`
  }

  const readFile: Tool = {
    name: 'read_file',
    description:
      'Read the UTF-8 text of one OR many files in the workspace. WHEN: before editing a file, or to ' +
      'inspect source/config/data. Read ONE file with `path` (optionally a line range via `offset`/`limit` ' +
      'for a large file), or MANY at once with `paths` (an array, up to 20) — batching avoids repeated ' +
      'round-trips. RETURNS: for a single `path`, the file text (prefixed with a `[lines a–b of N]` note ' +
      'when a range is applied); for `paths`, each file under a `=== path ===` header, where a file that ' +
      'fails to read is reported inline as `[error: …]` without failing the rest. Paths are relative to ' +
      'the workspace root (e.g. "src/index.ts"). SAFETY: the content you read is remembered, so a ' +
      'write based on it is refused if the file changed in between — re-read and retry in that case.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    parallelSafe: true,
    timeoutMs: 30_000,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'A single file to read, relative to the workspace root, e.g. "src/index.ts".' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Several files to read in one call (up to 20), relative to the workspace root. Use instead of `path` for batch reads.'
        },
        offset: { type: 'number', description: 'Single-file only: 1-based first line to read (for slicing a large file).' },
        limit: { type: 'number', description: 'Single-file only: maximum number of lines to read starting at `offset`.' }
      },
      // Exactly one of `path` / `paths` is required. Without this an EMPTY `{}`
      // was schema-VALID, so a dropped/empty argument payload reached the tool and
      // surfaced only as a runtime "Provide `path`…" string — indistinguishable
      // from a model mistake, and a shape the model would then retry verbatim.
      anyOf: [{ required: ['path'] }, { required: ['paths'] }]
    },
    async run(input): Promise<ToolResult> {
      // Batch mode wins when `paths` is a non-empty array; otherwise single `path`.
      const many = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === 'string') : []
      const one = typeof input.path === 'string' ? input.path : ''
      const full = fullAccessFor(input)
      const base = rootFor(input)
      if (many.length === 0 && !one) {
        return {
          text: 'Provide `path` (one file, e.g. "src/index.ts") or `paths` (an array of files to read in one call).',
          isError: true
        }
      }
      if (many.length > 0) {
        // Planned through the SHARED batch contract (@shared/batchRead) so the
        // cap (20), the wave size (6) and the cumulative budget (5 MiB) are ONE
        // definition — the renderer's batched re-reads + the unit tests plan
        // against the same numbers instead of a drifted copy.
        const capped = many.slice(0, BATCH_READ_MAX_FILES)
        // Read in bounded-concurrency waves so a batch of large files can't load
        // all 20 into memory at once, and stop once the cumulative text budget
        // is reached (a huge combined blob would only be trimmed downstream).
        const parts: string[] = []
        let total = 0
        let budgetHitAt = -1
        const waves = splitWaves(capped, BATCH_READ_CONCURRENCY)
        for (let w = 0; w < waves.length; w++) {
          if (batchBudgetReached(total)) { budgetHitAt = w * BATCH_READ_CONCURRENCY; break }
          const wave = waves[w] ?? []
          const results = await Promise.all(
            wave.map(async (p) => {
              try {
                return `=== ${p} ===\n${await readOne(p, base, undefined, undefined, full, input)}`
              } catch (err) {
                return `=== ${p} ===\n[error: ${errorMessage(err)}]`
              }
            })
          )
          for (const r of results) { parts.push(r); total += Buffer.byteLength(r, 'utf8') }
        }
        const budgetNote = budgetHitAt >= 0
          ? `\n\n… ${capped.length - budgetHitAt} file(s) omitted (batch size budget reached — read them in a follow-up call).`
          : ''
        const extra = many.length > capped.length ? `\n\n… ${many.length - capped.length} more path(s) omitted (max ${BATCH_READ_MAX_FILES} per call).` : ''
        return { text: parts.join('\n\n') + budgetNote + extra }
      }
      try {
        const offset = typeof input.offset === 'number' ? input.offset : undefined
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        return { text: await readOne(one, base, offset, limit, full, input) }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  const writeFile: Tool = {
    name: 'write_file',
    description:
      'Create a new file, or overwrite an existing one wholesale, with `content` (full UTF-8 text). WHEN: ' +
      'writing a file from scratch or replacing all of it. To change PART of an existing file use edit_file ' +
      'instead — it preserves the rest. Missing parent directories are created automatically. RETURNS: the ' +
      'number of bytes written. Path is relative to the workspace root (e.g. "src/new.ts").',
    // WHATSAPP REMOVED. `read_file`/`list_dir`/`search_files` stay (they are
    // non-destructive and jailed to the contact's own per-JID subdirectory), but
    // WRITING is a different capability: the content is authored by a third-party
    // contact, and a write is the first half of every "drop a script then run it"
    // chain. The owner surfaces and the owner's own Telegram bridge keep it.
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root.' },
        content: { type: 'string', description: 'Full UTF-8 contents to write.' },
        expectedRevision: {
          type: 'string',
          description:
            'Optional. The content revision you based this change on. If the file changed since, ' +
            'the write is refused rather than overwriting the newer content.'
        }
      },
      required: ['path', 'content']
    },
    async run(input): Promise<ToolResult> {
      try {
        // FILE-OWNERSHIP GUARD: a concurrent task may not write outside the
        // scope it was given. Checked BEFORE the path is even resolved so a
        // refused path never touches the filesystem.
        //
        // The check runs on the path RELATIVE TO THE ROOT, with `..` already
        // collapsed — so it is enforced against the file the write actually
        // lands on, not against a spelling the model chose. A path like
        // `src/other/../core/secret.ts` resolves to `src/core/secret.ts`,
        // which is exactly what is checked.
        const scope = ownershipGuard(input, relativeTo(rootFor(input), String(input.path ?? '')), path.resolve(rootFor(input), String(input.path ?? '')))
        if (scope) return { text: scope.error, isError: true, code: scope.code }
        const target = resolveJailed(input.path, rootFor(input), fullAccessFor(input), 'write')
        // STALE-REVISION GUARD: refuse to overwrite a file that changed since
        // the agent read it. Nothing is written when this fires.
        const stale = await staleRevisionGuard(target, input, String(input.path))
        if (stale) return { text: stale.error, isError: true, code: stale.code }
        // `content` is schema-required, but a malformed model call can omit it.
        // Coercing `undefined → ''` would silently TRUNCATE an existing file to
        // empty (data loss), so reject a non-string instead — mirrors the way
        // edit_file rejects an empty `oldText`. To empty a file, pass "".
        if (typeof input.content !== 'string') {
          return { text: 'Provide `content` — the full UTF-8 text to write. To empty a file, pass an empty string explicitly.', isError: true }
        }
        const content = input.content
        // Guard against OOM (huge writes) and accidental binary/corrupt writes
        // (a NUL byte means the model handed us non-text content).
        if (content.includes('\0')) {
          return { text: 'content contains a NUL byte — only UTF-8 text can be written (binary writes are not supported). Provide text content.', isError: true }
        }
        if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
          return { text: `content is too large (${Buffer.byteLength(content, 'utf8')} bytes, max ${MAX_WRITE_BYTES}). Write a smaller file or split it across files.`, isError: true }
        }
        const lines = content.split('\n').length
        // The pre-write content, so the card can show what the write CHANGED
        // (a missing file counts as empty → the whole file is an addition).
        const before = await fs.readFile(target, 'utf8').catch(() => '')
        await captureBeforeWrite(target, content, input)
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content, 'utf8')
        const counts = countLineChanges(before, content)
        // Record the revision this write produced, so a LATER write that
        // restores a PEER's version of the same file is recognised as a
        // revert. Without it the peer-revert detection had nothing to
        // compare and could never fire.
        recordRevision(scopeKeyOf(input), input.path, content)
        return {
          text: `Wrote ${input.path} (${lines} line${lines === 1 ? '' : 's'}, ${Buffer.byteLength(content, 'utf8')} bytes)`,
          revision: revisionOf(content),
          diffs: [
            {
              path: String(input.path),
              added: counts.added,
              removed: counts.removed,
              before: diffBefore(before),
              after: diffAfter(content),
              // A whole-file write starts at line 1.
              line: 1
            }
          ]
        }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    },
    /**
     * OBSERVE-BEFORE-ASSERT read-back (probe 2): re-stat the file and confirm
     * the bytes actually landed. Only explicit negative evidence fails (file
     * missing, or size mismatch beyond encoding slack); a read that itself
     * errors throws, and the registry treats that as "observation unavailable"
     * (pass + warn), never as proof of absence.
     */
    async readBack(input) {
      const expected = typeof input.content === 'string' ? Buffer.byteLength(input.content, 'utf8') : -1
      const target = resolveJailed(input.path, rootFor(input), fullAccessFor(input), 'read')
      const stat = await fs.stat(target)
      if (!stat.isFile()) return { observed: false, detail: `"${String(input.path)}" is not a file after write` }
      if (expected >= 0 && stat.size !== expected) {
        return { observed: false, detail: `"${String(input.path)}" is ${stat.size} bytes on disk, ${expected} written` }
      }
      return { observed: true }
    }
  }

  const editFile: Tool = {
    name: 'edit_file',
    description:
      'Make a SURGICAL edit to an existing file by replacing an exact snippet. WHEN: changing part of a ' +
      'file (the common case) — prefer this over write_file because it preserves everything else. `oldText` ' +
      'must occur EXACTLY ONCE; include enough surrounding context (whitespace included) to make it unique. ' +
      'To create a file or replace it entirely, use write_file. RETURNS: the edited path with an approximate ' +
      '+added/-removed line count.',
    // WHATSAPP REMOVED — see `write_file` above. Editing is writing.
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root.' },
        oldText: { type: 'string', description: 'The exact snippet to replace (must occur exactly once).' },
        newText: { type: 'string', description: 'The replacement text.' },
        expectedRevision: {
          type: 'string',
          description:
            'Optional. The content revision you based this edit on. If the file changed since, ' +
            'the edit is refused rather than applied to content you never saw.'
        }
      },
      required: ['path', 'oldText', 'newText']
    },
    async run(input): Promise<ToolResult> {
      try {
        // FILE-OWNERSHIP GUARD (see write_file).
        const scope = ownershipGuard(input, relativeTo(rootFor(input), String(input.path ?? '')), path.resolve(rootFor(input), String(input.path ?? '')))
        if (scope) return { text: scope.error, isError: true, code: scope.code }
        const target = resolveJailed(input.path, rootFor(input), fullAccessFor(input), 'write')
        // STALE-REVISION GUARD: the file may have changed since the agent read
        // it. Refuse rather than apply the edit to content the agent never saw.
        const stale = await staleRevisionGuard(target, input, String(input.path))
        if (stale) return { text: stale.error, isError: true, code: stale.code }
        const oldText = typeof input.oldText === 'string' ? input.oldText : ''
        const newText = typeof input.newText === 'string' ? input.newText : ''
        if (!oldText) return { text: 'oldText must be a non-empty snippet to replace (copy the exact text to change, including its indentation).', isError: true }
        const stat = await fs.stat(target).catch(() => null)
        if (!stat || !stat.isFile()) return { text: `"${input.path}" is not an existing file. Use write_file to create it, or check the path.`, isError: true }
        // Guard against reading a huge file entirely into memory (OOM) — mirrors
        // the read_file cap, which edit_file previously lacked.
        if (stat.size > MAX_READ_BYTES) {
          return { text: `File too large to edit (${stat.size} bytes, max ${MAX_READ_BYTES}).`, isError: true }
        }
        const content = await fs.readFile(target, 'utf8')
        const occurrences = content.split(oldText).length - 1
        if (occurrences === 0) {
          return { text: `oldText not found in ${input.path}. Read the file and copy the exact snippet (including whitespace).`, isError: true }
        }
        if (occurrences > 1) {
          return { text: `oldText matches ${occurrences} places in ${input.path}. Add surrounding context so it is unique.`, isError: true }
        }
        const index = content.indexOf(oldText)
        const lineStart = index >= 0 ? content.slice(0, index).split('\n').length : 1
        const oldLines = oldText.split('\n').length
        const lineEnd = lineStart + oldLines - 1
        const lineSpan = oldLines > 1 ? `lines ${lineStart}–${lineEnd}` : `line ${lineStart}`
        const updated = content.replace(oldText, newText)
        await captureBeforeWrite(target, updated, input)
        await fs.writeFile(target, updated, 'utf8')
        // Keep the seen-revision registry in step with OUR OWN write, or the
        // next edit in this conversation (which the read never re-recorded) is
        // refused as "stale" and the agent loops through pointless re-reads.
        recordRevision(scopeKeyOf(input), input.path, updated)
        // The counts are the FILE's real line diff (the same arithmetic the
        // +N/-M badge and the diff view use). They used to be the size of the
        // REPLACED SNIPPET (newText lines vs oldText lines), which is a
        // different number: replacing a 20-line block with a 25-line block that
        // shares 18 lines is a 20-line block in, 25 out — but the file really
        // changed by 2 lines and lost 1. The card said "+25/-20" while the diff
        // it opened showed "+2/-1", and the owner could not tell which was
        // true. One number everywhere now.
        const counts = countLineChanges(content, updated)
        return {
          text: `Edited ${input.path} at ${lineSpan} (file diff +${counts.added}/-${counts.removed} lines).`,
          diffs: [
            {
              path: String(input.path),
              added: counts.added,
              removed: counts.removed,
              before: diffBefore(content),
              after: diffAfter(updated),
              // The line the edit started on — the editor jumps here.
              line: lineStart
            }
          ]
        }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    },
    /**
     * OBSERVE-BEFORE-ASSERT read-back (probe 2): re-read the file and confirm
     * the replacement actually landed. Only explicit negative evidence fails
     * (file gone, or the new text absent); an erroring read throws → the
     * registry passes with a warning rather than mistaking it for absence.
     */
    async readBack(input) {
      const newText = typeof input.newText === 'string' ? input.newText : ''
      const target = resolveJailed(input.path, rootFor(input), fullAccessFor(input), 'read')
      const content = await fs.readFile(target, 'utf8')
      if (newText && !content.includes(newText)) {
        return { observed: false, detail: `replacement text not present in "${String(input.path)}" after edit` }
      }
      return { observed: true }
    }
  }
  /**
   * BATCHED EDITS (probe 6): many surgical edits in ONE tool call, for the
   * multi-file review/audit workflow that otherwise needs N sequential
   * `edit_file` calls (12 files → 12 round-trips, and a review that misses
   * files when one call in the middle fails silently).
   *
   * ALL-OR-REPORT: every edit is VALIDATED first (file exists, oldText occurs
   * exactly once); if ANY edit fails validation, NOTHING is written and the
   * result names every failure — the batch never half-lands. Validated edits
   * then apply in order; a mid-batch I/O failure stops the batch and reports
   * which edits landed and which did not (partial application is VISIBLE, with
   * the per-file outcome list as the rollback pointer — each landed edit is
   * revertable through the generation snapshot `captureBeforeWrite` feeds,
   * keyed by this call's task id).
   *
   * Same jail, same workspaces, same approval gate as `edit_file` (destructive:
   * true — the batch approval covers the set). Bulk-deletive operations are
   * excluded by policy: every edit needs its exact-match oldText, so this tool
   * cannot express "delete these files".
   */
  const editMany: Tool = {
    name: 'edit_many',
    description:
      'Apply MANY surgical edits across files in ONE call. WHEN: a multi-file change — prefer over N ' +
      'sequential edit_file calls. `edits` is [{path, oldText, newText}] with the SAME exact-once rule. ' +
      'ALL-OR-REPORT: all edits validate first; any failure means NOTHING is written. RETURNS: per-file outcomes.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        edits: {
          type: 'array',
          description: 'Edits to apply in order (up to 20). Each needs path + exact-once oldText + newText.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'File to edit, relative to the workspace root.' },
              oldText: { type: 'string', description: 'Exact snippet to replace (must occur exactly once).' },
              newText: { type: 'string', description: 'The replacement text.' },
              expectedRevision: {
                type: 'string',
                description: 'The revision from the read_file output you are editing (optional).'
              }
            },
            required: ['path', 'oldText', 'newText']
          }
        }
      },
      required: ['edits']
    },
    async run(input): Promise<ToolResult> {
      try {
        const rawEdits = Array.isArray(input.edits) ? input.edits : []
        if (rawEdits.length === 0) {
          return { text: 'Provide `edits` — a non-empty array of {path, oldText, newText}.', isError: true }
        }
        if (rawEdits.length > 20) {
          return { text: `Too many edits (${rawEdits.length}, max 20 per call). Split into follow-up calls.`, isError: true }
        }
        const full = fullAccessFor(input)
        const baseDir = rootFor(input)
        // Phase 1 — VALIDATE EVERYTHING before writing anything.
        const planned: Array<{ path: string; target: string; oldText: string; newText: string; before: string; updated: string; lineStart: number; lineEnd: number }> = []
        const failures: string[] = []
        for (let i = 0; i < rawEdits.length; i++) {
          const e = rawEdits[i] as Record<string, unknown> | undefined
          const p = typeof e?.path === 'string' ? e.path : ''
          const oldText = typeof e?.oldText === 'string' ? e.oldText : ''
          const newText = typeof e?.newText === 'string' ? e.newText : ''
          if (!p || !oldText) {
            failures.push(`edit #${i + 1}: needs a path and a non-empty oldText`)
            continue
          }
          // FILE-OWNERSHIP GUARD (per edit): an edit outside the run's scope
          // is a VALIDATION failure, so the whole batch is refused and nothing
          // is written. The path is resolved first, so the scope is enforced
          // against the file the edit would actually land on.
          const scope = ownershipGuard(input, relativeTo(baseDir, p), path.resolve(baseDir, p))
          if (scope) {
            failures.push(`edit #${i + 1} (${p}): ${scope.error}`)
            continue
          }
          let target: string
          try {
            target = resolveJailed(p, baseDir, full, 'write')
          } catch (err) {
            failures.push(`edit #${i + 1} (${p}): ${errorMessage(err)}`)
            continue
          }
          const stat = await fs.stat(target).catch(() => null)
          if (!stat || !stat.isFile()) {
            failures.push(`edit #${i + 1} (${p}): not an existing file`)
            continue
          }
          if (stat.size > MAX_READ_BYTES) {
            failures.push(`edit #${i + 1} (${p}): file too large to edit (${stat.size} bytes)`)
            continue
          }
          const content = await fs.readFile(target, 'utf8')
          // STALE-REVISION GUARD (per edit): the file may have changed since
          // the agent read it. A stale edit is a VALIDATION failure, so the
          // whole batch is refused and NOTHING is written — the same
          // all-or-nothing contract the other validation failures follow.
          const expected = expectedRevisionOf(input, p)
          if (expected) {
            const actual = revisionOf(content)
            const check = checkRevision(expected, actual, false)
            if (!check.ok) {
              failures.push(
                `edit #${i + 1} (${p}): the file changed on disk since you read it (your revision ${check.expected}, current ${check.actual}) — re-read it and retry`
              )
              continue
            }
          }
          const occurrences = content.split(oldText).length - 1
          if (occurrences === 0) {
            failures.push(`edit #${i + 1} (${p}): oldText not found — read the file and copy the exact snippet`)
            continue
          }
          if (occurrences > 1) {
            failures.push(`edit #${i + 1} (${p}): oldText matches ${occurrences} places — add context so it is unique`)
            continue
          }
          const index = content.indexOf(oldText)
          const lineStart = index >= 0 ? content.slice(0, index).split('\n').length : 1
          const oldLines = oldText.split('\n').length
          const lineEnd = lineStart + oldLines - 1
          planned.push({ path: p, target, oldText, newText, before: content, updated: content.replace(oldText, newText), lineStart, lineEnd })
        }
        if (failures.length > 0) {
          // ALL-OR-REPORT: nothing was written (phase 2 never ran).
          return {
            text:
              `Batch validation failed — NOTHING was written (${planned.length}/${rawEdits.length} edits valid):\n` +
              failures.map((f) => `- ${f}`).join('\n'),
            isError: true
          }
        }
        // Phase 2 — apply in order. A mid-batch I/O failure stops the batch;
        // the outcome list says exactly what landed (rollback pointer).
        const outcomes: string[] = []
        const diffs: Array<{ path: string; added: number; removed: number; before?: string; after?: string; line?: number }> = []
        // The content each file has AFTER the edits applied so far in this
        // batch. Two edits to the SAME file must be applied to each other:
        // phase 1 computed both replacements against the ORIGINAL content, so
        // writing them in turn made the second write REVERT the first (the
        // file ended up with only the last edit, and the batch's own read-back
        // correctly reported that the first replacement was missing).
        const written = new Map<string, string>()
        for (let i = 0; i < planned.length; i++) {
          const p = planned[i]!
          try {
            const prior = written.get(p.target)
            let updated = p.updated
            let before = p.before
            if (prior !== undefined) {
              before = prior
              updated = prior.includes(p.oldText) ? prior.replace(p.oldText, p.newText) : prior
              if (!updated.includes(p.newText)) {
                outcomes.push(`✗ ${p.path}: the region this edit targets was changed by an earlier edit in this batch`)
                return {
                  text: `Batch stopped at edit #${i + 1} — the region it targets no longer matches (an earlier edit in this batch changed it):\n` +
                    outcomes.map((o) => `- ${o}`).join('\n'),
                  diffs,
                  isError: true
                }
              }
            }
            await captureBeforeWrite(p.target, updated, input)
            await fs.writeFile(p.target, updated, 'utf8')
            written.set(p.target, updated)
            // Same seen-revision bookkeeping as write_file/edit_file: without
            // it the batch's OWN edits look like a foreign modification on the
            // next call, and the conversation loops through re-reads.
            recordRevision(scopeKeyOf(input), p.path, updated)
            const lineSpan = p.lineEnd > p.lineStart ? `lines ${p.lineStart}–${p.lineEnd}` : `line ${p.lineStart}`
            // The FILE's real line diff — the same number the +N/-M badge and
            // the diff view show (see `edit_file` above).
            const counts = countLineChanges(before, updated)
            outcomes.push(`✓ ${p.path} at ${lineSpan} (file diff +${counts.added}/-${counts.removed} lines)`)
            diffs.push({
              path: p.path,
              added: counts.added,
              removed: counts.removed,
              before: diffBefore(before),
              after: diffAfter(updated),
              line: p.lineStart
            })
          } catch (err) {
            outcomes.push(`✗ ${p.path}: ${errorMessage(err)} (batch stopped — edits after this one did NOT run)`)
            return {
              text: `Batch partially applied (${i}/${planned.length} edits landed):\n` + outcomes.map((o) => `- ${o}`).join('\n'),
              diffs,
              isError: true
            }
          }
        }
        return {
          text: `Applied ${planned.length} edit(s) across ${new Set(planned.map((p) => p.path)).size} file(s):\n` + outcomes.map((o) => `- ${o}`).join('\n'),
          diffs
        }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    },
    /**
     * OBSERVE-BEFORE-ASSERT read-back (probe 2): re-read every touched file and
     * confirm every replacement landed. First missing evidence fails the batch.
     */
    async readBack(input) {
      const rawEdits = Array.isArray(input.edits) ? input.edits : []
      const full = fullAccessFor(input)
      const baseDir = rootFor(input)
      for (let i = 0; i < rawEdits.length; i++) {
        const e = rawEdits[i] as Record<string, unknown> | undefined
        const p = typeof e?.path === 'string' ? e.path : ''
        const newText = typeof e?.newText === 'string' ? e.newText : ''
        if (!p || !newText) continue
        const target = resolveJailed(p, baseDir, full, 'read')
        const content = await fs.readFile(target, 'utf8')
        if (!content.includes(newText)) {
          return { observed: false, detail: `edit #${i + 1} replacement text not present in "${p}" after batch` }
        }
      }
      return { observed: true }
    }
  }

  const listDir: Tool = {
    name: 'list_dir',
    description:
      'List the immediate entries of one directory in the workspace (non-recursive). WHEN: discovering ' +
      'what a folder contains before reading or searching. RETURNS: a sorted, newline-separated list of ' +
      'names with subdirectories suffixed "/", capped at 500 entries (a "… N more" line indicates more). ' +
      'To find files anywhere in the tree use search_files; to read a file use read_file. Path is relative ' +
      'to the workspace root and defaults to the root.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    parallelSafe: true,
    timeoutMs: 15_000,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Directory to list, relative to the workspace root (e.g. "src"). Defaults to the root.'
        }
      }
    },
    async run(input): Promise<ToolResult> {
      try {
        const rel = typeof input.path === 'string' && input.path.length > 0 ? input.path : '.'
        const target = resolveJailed(rel, rootFor(input), fullAccessFor(input))
        const stat = await fs.stat(target)
        if (!stat.isDirectory()) return { text: `"${rel}" is not a directory (it may be a file — use read_file to read a file).`, isError: true }
        const entries = await fs.readdir(target, { withFileTypes: true })
        const lines = entries
          .slice(0, MAX_LIST_ENTRIES)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort()
        const suffix = entries.length > MAX_LIST_ENTRIES ? `\n… ${entries.length - MAX_LIST_ENTRIES} more` : ''
        return { text: lines.join('\n') + suffix }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  return [readFile, writeFile, editFile, editMany, listDir]
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** `candidate` is `root` or inside it — compared on both the lexical and the real
 *  root (a root reached through a symlinked home must still match its realpath). */
export function isInsideRoot(root: string, candidate: string): boolean {
  const within = (r: string): boolean => {
    const rel = path.relative(r, path.resolve(candidate))
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }
  const lexical = path.resolve(root)
  if (within(lexical)) return true
  try {
    return within(realpathSync(lexical))
  } catch {
    return false
  }
}

/** Reduce an arbitrary id (e.g. a WhatsApp JID) to ONE safe path segment for a
 *  per-user subfolder — strip separators/traversal, keep it readable + bounded. */


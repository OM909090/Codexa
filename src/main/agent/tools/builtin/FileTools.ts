import { promises as fs, realpathSync } from 'node:fs'
import path from 'node:path'
import { isHardIsolatedWorkspace, type WorkspaceId } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { SandboxPolicy } from '../../../core/correlation'
import type { PathValidator } from '../../../security/PathValidator'
import type { Tool } from '../../types'
import { sanitizeSegment } from '../workspaceRoots'

const MAX_READ_BYTES = 10 * 1024 * 1024 // 10 MiB cap on file reads
const MAX_WRITE_BYTES = 10 * 1024 * 1024 // 10 MiB cap on file writes (OOM guard)
const MAX_LIST_ENTRIES = 500
/** Batch read_file: files read concurrently PER wave (bounds peak memory — a
 *  20-file batch of large files would otherwise load them all at once). */
const BATCH_READ_CONCURRENCY = 6
/** Batch read_file: cumulative decoded-text budget across the whole batch.
 *  Once reached, remaining files are skipped with a note (the orchestrator also
 *  caps the live result, so building a multi-MiB string just to trim it wastes
 *  memory + time). */
const MAX_BATCH_TOTAL_BYTES = 5 * 1024 * 1024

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
  getSandbox?: () => SandboxPolicy | undefined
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
  async function readOne(rel: unknown, baseDir: string, offset?: number, limit?: number, full = false): Promise<string> {
    const target = resolveJailed(rel, baseDir, full)
    const stat = await fs.stat(target)
    if (!stat.isFile()) throw new Error(`"${String(rel)}" is not a file (it may be a directory — use list_dir to list a directory's entries).`)
    if (stat.size > MAX_READ_BYTES) {
      throw new Error(`file "${String(rel)}" is too large (${stat.size} bytes, max ${MAX_READ_BYTES}). Read a line range with offset/limit instead of the whole file.`)
    }
    const content = await fs.readFile(target, 'utf8')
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
      'the workspace root (e.g. "src/index.ts").',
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
        const capped = many.slice(0, 20)
        // Read in bounded-concurrency waves so a batch of large files can't load
        // all 20 into memory at once, and stop once the cumulative text budget
        // is reached (a huge combined blob would only be trimmed downstream).
        const parts: string[] = []
        let total = 0
        let budgetHitAt = -1
        for (let i = 0; i < capped.length; i += BATCH_READ_CONCURRENCY) {
          if (total >= MAX_BATCH_TOTAL_BYTES) { budgetHitAt = i; break }
          const wave = capped.slice(i, i + BATCH_READ_CONCURRENCY)
          const results = await Promise.all(
            wave.map(async (p) => {
              try {
                return `=== ${p} ===\n${await readOne(p, base, undefined, undefined, full)}`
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
        const extra = many.length > capped.length ? `\n\n… ${many.length - capped.length} more path(s) omitted (max 20 per call).` : ''
        return { text: parts.join('\n\n') + budgetNote + extra }
      }
      try {
        const offset = typeof input.offset === 'number' ? input.offset : undefined
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        return { text: await readOne(one, base, offset, limit, full) }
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
        content: { type: 'string', description: 'Full UTF-8 contents to write.' }
      },
      required: ['path', 'content']
    },
    async run(input): Promise<ToolResult> {
      try {
        const target = resolveJailed(input.path, rootFor(input), fullAccessFor(input), 'write')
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
        await captureBeforeWrite(target, content, input)
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content, 'utf8')
        return { text: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${input.path}` }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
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
        newText: { type: 'string', description: 'The replacement text.' }
      },
      required: ['path', 'oldText', 'newText']
    },
    async run(input): Promise<ToolResult> {
      try {
        const target = resolveJailed(input.path, rootFor(input), fullAccessFor(input), 'write')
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
        const updated = content.replace(oldText, newText)
        await captureBeforeWrite(target, updated, input)
        await fs.writeFile(target, updated, 'utf8')
        const added = newText ? newText.split('\n').length : 0
        const removed = oldText.split('\n').length
        return { text: `Edited ${input.path} (~+${added}/-${removed} lines).` }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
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

  return [readFile, writeFile, editFile, listDir]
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


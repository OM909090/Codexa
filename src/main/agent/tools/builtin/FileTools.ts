import { createHash } from 'node:crypto'
import { promises as fs, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isHardIsolatedWorkspace, type WorkspaceId } from '@shared/types'
import { swallow } from '@shared/swallow'
import { errorMessage } from '@shared/utils'
import { isMasterConversation } from '@shared/waMaster'
import type { ToolResult } from '../../../contracts'
import type { SandboxPolicy } from '../../../core/correlation'
import type { PathValidator } from '../../../security/PathValidator'
import type { Tool } from '../../types'
import { sanitizeSegment, workspacesRoot } from '../workspaceRoots'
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
import { sniffImageType } from '../../../provider/image'
import { PDFParse } from 'pdf-parse'
import * as mammoth from 'mammoth'

const MAX_READ_BYTES = 10 * 1024 * 1024 // 10 MiB cap on file reads
const MAX_WRITE_BYTES = 10 * 1024 * 1024 // 10 MiB cap on file writes (OOM guard)
const MAX_LIST_ENTRIES = 500
const MAX_DIFF_BEFORE_BYTES = 256 * 1024
/** Files up to 256 KiB are SHA-256 verified before reporting unchangedSince,
 *  defeating coarse mtimeMs + same-size edits within the same filesystem tick. */
const SMALL_HASH_MAX_BYTES = 256 * 1024

/** Per-scope & global compaction epochs so context compaction immediately
 *  invalidates read-deduplication caches across all FileTools instances. */
let globalCompactionEpoch = 0
const scopeCompactionEpochs = new Map<string, number>()

export function invalidateFileReadCache(scope?: string): void {
  if (scope) {
    scopeCompactionEpochs.set(scope, (scopeCompactionEpochs.get(scope) ?? 0) + 1)
  } else {
    globalCompactionEpoch++
  }
}

/** Split text on CRLF, CR, or LF consistently with Monaco line numbering and
 *  return a `[lines a–b of N]` ranged slice without stray trailing `\r` characters. */
export function sliceLinesNormalized(content: string, offset?: number, limit?: number): string {
  const lines = content.split(/\r\n|\r|\n/)
  const start = Math.max(0, (offset && offset > 0 ? Math.floor(offset) : 1) - 1)
  const count = limit && limit > 0 ? Math.floor(limit) : Math.max(0, lines.length - start)
  const slice = lines.slice(start, start + count)
  const shownEnd = start + slice.length
  const note = `[lines ${start + 1}–${shownEnd} of ${lines.length}]`
  return `${note}\n${slice.join('\n')}`
}

function compactionEpochFor(scope: string): number {
  return globalCompactionEpoch + (scopeCompactionEpochs.get(scope) ?? 0)
}

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
const LIST_DIR_IGNORED = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.venv',
  '.venv-kokoro',
  'venv',
  '__pycache__',
  'out',
  'dist',
  'build',
  'target',
  '.next',
  '.turbo',
  '.cache',
  'coverage'
])

function isInsideSessionArtifacts(absPath: string): boolean {
  const wsRoot = path.resolve(workspacesRoot())
  if (!isWithin(wsRoot, absPath)) return false
  const rel = path.relative(wsRoot, path.resolve(absPath)).replace(/\\/g, '/')
  const parts = rel.split('/').filter(Boolean)
  if (parts.includes('worktree-pool')) return false
  return parts.length >= 2 && parts[1] === 'sessions'
}

function isSpillFile(rootDir: string, candidate: string): boolean {
  if (!rootDir) return false
  const spillDir = path.join(rootDir, '.codexa-tool-outputs')
  if (isInsideRoot(spillDir, candidate)) return true
  if (isInsideRoot(rootDir, candidate)) {
    const parts = path.relative(path.resolve(rootDir), path.resolve(candidate)).replace(/\\/g, '/').split('/')
    return parts.includes('.codexa-tool-outputs')
  }
  return false
}

function diffBefore(before: string): string | undefined {
  return Buffer.byteLength(before, 'utf8') > MAX_DIFF_BEFORE_BYTES ? undefined : before
}

function diffAfter(after: string): string | undefined {
  return Buffer.byteLength(after, 'utf8') > MAX_DIFF_BEFORE_BYTES ? undefined : after
}

function expandHomePath(rel: string): string {
  if (rel === '~') return os.homedir()
  if (rel.startsWith('~/') || rel.startsWith('~\\')) return path.join(os.homedir(), rel.slice(2))
  return rel
}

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
  getSandbox?: () => SandboxPolicy | undefined,
  getOwnership?: (input: Record<string, unknown>) => FileOwnership | null | undefined
): Tool[] {
  function isOwnerPrivilegedWa(input: Record<string, unknown>): boolean {
    if (input.__workspace !== 'whatsapp') return false
    const convId = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
    const scopeKey = typeof input.__scope === 'string' ? input.__scope : ''
    return (
      isMasterConversation(convId) ||
      scopeKey === 'whatsapp#wa-master' ||
      scopeKey.endsWith('#wa-master') ||
      input.__ownerRelay === true
    )
  }

  function fullAccessFor(input: Record<string, unknown>): boolean {
    if (getSandbox?.()) return false
    const ws = input.__workspace
    if (isOwnerPrivilegedWa(input)) return true
    if (isHardIsolatedWorkspace(ws)) return false
    return typeof ws === 'string' && isFullAccess ? isFullAccess(ws as WorkspaceId) : false
  }

  function workspaceOf(input: Record<string, unknown>): WorkspaceId | undefined {
    return typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined
  }

  function userKeyOf(input: Record<string, unknown>): string {
    if (input.__workspace !== 'whatsapp') return ''
    const id = input.__conversationId
    return typeof id === 'string' ? sanitizeSegment(id) : ''
  }

  function rootFor(input: Record<string, unknown>): string {
    const sandbox = getSandbox?.()
    if (sandbox) return sandbox.root
    const base = getRoot(workspaceOf(input))
    const key = userKeyOf(input)
    return key ? path.join(base, key) : base
  }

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
    } catch (err) {
      /* snapshot is best-effort — never block or fail the write */
      swallow(err, 'file_tools.snapshot_before_write_failed', { target }, 'debug')
    }
  }

  const seenRevisions = new Map<string, string>()
  const MAX_SEEN_REVISIONS = 2000

  function scopeKeyOf(input: Record<string, unknown> | undefined): string {
    const s = input?.__scope
    return typeof s === 'string' && s ? s : '_default'
  }

  function recordRevision(scope: string, rel: unknown, content: string): void {
    if (typeof rel !== 'string' || !rel) return
    const key = `${scope}\u0000${canonicalRel(rel)}`
    seenRevisions.delete(key)
    seenRevisions.set(key, revisionOf(content))
    while (seenRevisions.size > MAX_SEEN_REVISIONS) {
      const oldest = seenRevisions.keys().next()
      if (oldest.done) break
      seenRevisions.delete(oldest.value)
    }
  }

  function expectedRevisionOf(input: Record<string, unknown>, rel?: unknown): string | undefined {
    const explicit = input.expectedRevision
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
    if (typeof rel !== 'string' || !rel) return undefined
    return seenRevisions.get(`${scopeKeyOf(input)}\u0000${canonicalRel(rel)}`)
  }

  /**
   * Per-run READ cache (result/file caching, audit R2).
   *
   * Key: `${taskId}\0${scope}\0${canonicalRel(path)}` — scoped to ONE run
   * (the orchestrator injects `__taskId` per run, and `__step` per step), never
   * shared across runs or sessions. The file tools are constructed once per
   * process (see `createBuiltinTools`), so the taskId is what makes this
   * per-run rather than process-global — the same scoping idea as the
   * orchestrator's per-memKey `toolGroups` map.
   *
   * Value: the revision the file had when it was last read in this run, the
   * step that read it, and the stat (size + mtimeMs) the read observed. The
   * cache never stores CONTENT — only revision/step/stat — so it cannot serve
   * stale bytes, only the note that the content the model already holds is
   * still current.
   *
   * A repeat FULL read (no offset/limit) in the same run returns a one-line
   * "unchanged since step N" note instead of re-reading disk and re-sending
   * the content — but ONLY when all three agree:
   *   1. an entry exists for this run/scope/path;
   *   2. the revision in `seenRevisions` still equals the entry's revision
   *      (any write/edit in this run bumps it via `recordRevision`, so a
   *      write invalidates the entry);
   *   3. the file's current size + mtimeMs still equal the entry's (an
   *      external writer changing the file invalidates it).
   *
   * The revision is a content hash, so it cannot be observed without reading —
   * the stat is the cheap pre-check that makes "do not re-read" possible, and
   * the revision is the identity that makes it safe. Any doubt re-reads:
   * unknown revision, missing taskId/step, ranged read, stat mismatch, or
   * revision mismatch all fall through to a fresh disk read. Ranged reads
   * never populate the cache either: a slice is not the full content, so a
   * later full read must not answer "unchanged" for content the model only
   * ever saw in part.
   */
  interface ReadCacheEntry {
    revision: string
    step: number
    size: number
    mtimeMs: number
    sha256?: string
    compactionEpoch: number
  }
  const readCache = new Map<string, ReadCacheEntry>()
  const MAX_READ_CACHE_ENTRIES = 1000

  function readCacheKey(taskId: string, scope: string, rel: string): string {
    return `${taskId}\u0000${scope}\u0000${canonicalRel(rel)}`
  }

  function taskIdOf(input: Record<string, unknown> | undefined): string | undefined {
    const t = input?.__taskId
    return typeof t === 'string' && t ? t : undefined
  }

  function stepOf(input: Record<string, unknown> | undefined): number | undefined {
    const s = input?.__step
    return typeof s === 'number' && Number.isFinite(s) && s > 0 ? Math.floor(s) : undefined
  }

  /** The one-line "unchanged since step N" note, or null to re-read disk. */
  async function unchangedSince(
    input: Record<string, unknown> | undefined,
    rel: unknown,
    target: string,
    stat: { size: number; mtimeMs: number }
  ): Promise<string | null> {
    if (typeof rel !== 'string' || !rel) return null
    const taskId = taskIdOf(input)
    if (!taskId) return null
    const scope = scopeKeyOf(input)
    const cacheKey = readCacheKey(taskId, scope, rel)
    const entry = readCache.get(cacheKey)
    if (!entry) return null
    // Context compaction removes earlier file bodies from the model's window —
    // never tell the model "already in this conversation" after compaction.
    if (entry.compactionEpoch !== compactionEpochFor(scope)) {
      readCache.delete(cacheKey)
      return null
    }
    // The revision the agent last saw for this path (read or write). Unknown
    // ⇒ re-read: the fail-safe direction is always a fresh read, never a guess.
    const currentRevision = seenRevisions.get(`${scope}\u0000${canonicalRel(rel)}`)
    if (!currentRevision || currentRevision !== entry.revision) return null
    if (stat.size !== entry.size || stat.mtimeMs !== entry.mtimeMs) return null
    // For small files, verify content SHA-256 so same-second, same-byte edits
    // cannot spoof an unchanged hit.
    if (stat.size <= SMALL_HASH_MAX_BYTES && entry.sha256) {
      try {
        const bytes = await fs.readFile(target, 'utf8')
        if (sha256Of(bytes) !== entry.sha256) {
          readCache.delete(cacheKey)
          return null
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          swallow(err, 'file_tools.read_cache_hash_failed', { target }, 'debug')
        }
        return null
      }
    }
    return `[unchanged since step ${entry.step}] "${rel}" (revision ${entry.revision}) — content already in this conversation; use the earlier read, or re-read with offset/limit for a specific range.`
  }

  /** Record a full read in the run's cache (called after `recordRevision`,
   *  so the revision stored here is the one just read). */
  function recordReadCache(
    input: Record<string, unknown> | undefined,
    rel: unknown,
    stat: { size: number; mtimeMs: number },
    content: string
  ): void {
    if (typeof rel !== 'string' || !rel) return
    const taskId = taskIdOf(input)
    const step = stepOf(input)
    if (!taskId || step === undefined) return
    const scope = scopeKeyOf(input)
    const revision = seenRevisions.get(`${scope}\u0000${canonicalRel(rel)}`)
    if (!revision) return
    const key = readCacheKey(taskId, scope, rel)
    readCache.delete(key)
    readCache.set(key, {
      revision,
      step,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ...(stat.size <= SMALL_HASH_MAX_BYTES ? { sha256: sha256Of(content) } : {}),
      compactionEpoch: compactionEpochFor(scope)
    })
    while (readCache.size > MAX_READ_CACHE_ENTRIES) {
      const oldest = readCache.keys().next()
      if (oldest.done) break
      readCache.delete(oldest.value)
    }
  }

  function canonicalRel(rel: string): string {
    const unified = expandHomePath(rel).replace(/\\/g, '/')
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
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        current = ''
        missing = true
      } else {
        swallow(err, 'file_tools.stale_revision_read_failed', { target }, 'warn')
        return { error: `Cannot verify file revision for "${label}": ${errorMessage(err)}`, code: 'REVISION_READ_FAILED' }
      }
    }
    const actual = missing ? MISSING_REVISION : revisionOf(current)
    const check = checkRevision(expected, actual, missing)
    if (check.ok) return null
    const err = staleRevisionError(label, check.expected, check.actual, missing)
    return { error: err.message, code: err.error }
  }

  function resolveTargetPath(base: string, rel: string): string {
    return path.resolve(base, expandHomePath(rel))
  }

  function relativeTo(base: string, rel: string): string {
    const resolved = resolveTargetPath(base, rel)
    const relToBase = path.relative(path.resolve(base), resolved)
    if (relToBase.startsWith('..') || path.isAbsolute(relToBase)) return relToBase
    return relToBase
  }

  function ownershipOf(input: Record<string, unknown>): FileOwnership | null | undefined {
    if (!getOwnership) return undefined
    try {
      return getOwnership(input)
    } catch (err) {
      swallow(err, 'file_tools.ownership_lookup_failed', {}, 'warn')
      return undefined
    }
  }

  function ownershipGuard(
    input: Record<string, unknown>,
    relPath: string,
    absPath?: string
  ): { error: string; code: string } | null {
    const scope = ownershipOf(input)
    if (!scope) return null
    // Always exempt the agent's own ~/.codexa/workspaces/<ws>/sessions/* artifact folders,
    // but NEVER exempt worktree-pool/ or arbitrary workspace directories.
    if (absPath) {
      if (scope.exemptRoots?.some((r) => isWithin(r, absPath))) return null
      if (isInsideSessionArtifacts(absPath)) return null
    }
    const check = checkOwnership(scope, relPath)
    if (check.allowed) return null
    return {
      error: check.message ?? `"${relPath}" is outside your write scope.`,
      code: 'FILE_SCOPE_VIOLATION'
    }
  }

  function resolveJailed(
    rel: unknown,
    baseDir: string,
    full = false,
    mode: 'read' | 'write' = 'read',
    input?: Record<string, unknown>
  ): string {
    if (typeof rel !== 'string' || rel.length === 0) {
      throw new Error('path must be a non-empty string, e.g. "src/index.ts" (an absolute path is allowed in Full-Access mode).')
    }
    const expanded = expandHomePath(rel)
    const base = path.resolve(baseDir)
    const resolved = path.resolve(base, expanded)
    const sandbox = getSandbox?.()
    if (sandbox) {
      const roots = mode === 'write' ? sandbox.writeRoots : [...sandbox.writeRoots, ...sandbox.readRoots]
      const inside = (p: string): boolean =>
        roots.some((r) => isInsideRoot(r, p)) ||
        (mode === 'read' && (isSpillFile(sandbox.root, p) || roots.some((r) => isSpillFile(r, p))))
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
    if (full) return resolved

    // Owner workspaces (assistant, code, telegram) and WhatsApp Master may always read/write
    // their own designated ~/.codexa/workspaces/<ws> folder (PRIVATE / SHARED / temp),
    // even when the code workspace's `base` is an external project folder in Ask mode —
    // without allowing jailed workspaces to reach into unrelated workspaces' folders.
    const ws = workspaceOf(input ?? {})
    const isIsolatedWaContact = ws === 'whatsapp' && !isOwnerPrivilegedWa(input ?? {})
    const ownWorkspaceDir = ws ? path.join(workspacesRoot(), ws) : ''
    const insideOwnWorkspaceData =
      !isIsolatedWaContact && Boolean(ownWorkspaceDir) && isInsideRoot(ownWorkspaceDir, resolved)
    const insideSpill =
      mode === 'read' &&
      (isSpillFile(base, resolved) ||
        (!isIsolatedWaContact && Boolean(ownWorkspaceDir) && isSpillFile(ownWorkspaceDir, resolved)))

    const relToBase = path.relative(base, resolved)
    if ((relToBase.startsWith('..') || path.isAbsolute(relToBase)) && !insideOwnWorkspaceData && !insideSpill) {
      throw new Error(
        `path "${rel}" escapes the workspace root. Pass a path INSIDE the project, relative to its root ` +
          '(e.g. "src/index.ts"), or turn on "Full access" in the composer to reach outside the workspace.'
      )
    }
    if (paths) return paths.validate(resolved)
    return resolved
  }

  /**
   * Read one file WITH TYPE CONVERSION, so every agent (typed turns, team
   * members, subagents) can actually consume what it reads:
   *   • images (by MAGIC BYTES, never the extension) → returned as vision
   *     input (`images`), not decoded as UTF-8 garbage;
   *   • PDF / DOCX → converted to extracted TEXT (same libs DocumentService
   *     uses), with offset/limit slicing over the extracted lines;
   *   • genuine binary (NUL bytes / invalid UTF-8 / UTF-16) → refused with the
   *     RIGHT tool named (transcribe_audio for audio, run_command inspection
   *     for archives/executables) instead of dumping bytes into context.
   * SVG stays text (it is XML a developer edits). Text reads keep the
   * revision + per-run unchanged cache exactly as before.
   */
  async function readOneConverted(
    rel: unknown,
    baseDir: string,
    offset?: number,
    limit?: number,
    full = false,
    input?: Record<string, unknown>
  ): Promise<{ text: string; images?: string[] }> {
    const target = resolveJailed(rel, baseDir, full, 'read', input)
    const stat = await fs.stat(target)
    if (!stat.isFile()) throw new Error(`"${String(rel)}" is not a file (it may be a directory — use list_dir to list a directory's entries).`)
    if (stat.size > MAX_READ_BYTES) {
      throw new Error(`file "${String(rel)}" is too large (${stat.size} bytes, max ${MAX_READ_BYTES}). Read a line range with offset/limit instead of the whole file.`)
    }
    const hasRange = (typeof offset === 'number' && offset > 0) || (typeof limit === 'number' && limit > 0)
    // Repeat FULL read in the same run, file provably unchanged since the last
    // read: answer with the one-line note instead of re-reading disk and
    // re-sending the content. Ranged reads always re-read — the note cannot
    // stand in for a slice the model has not seen yet. (Text reads only in
    // effect: converted reads never record a revision, so this never hits
    // for them.)
    if (!hasRange) {
      const unchanged = await unchangedSince(input, rel, target, stat)
      if (unchanged) return { text: unchanged }
    }
    const bytes = await fs.readFile(target)
    const ext = path.extname(target).toLowerCase()
    const name = path.basename(target)
    // Images by magic bytes (the extension lies; content doesn't). Vision
    // models consume the attached image; text-only models get it stripped by
    // the provider preflight with an explanation, never garbage text.
    if (ext !== '.svg') {
      const imageMime = sniffImageType(bytes)
      if (imageMime) {
        return {
          text: `[image "${name}" (${imageMime}, ${bytes.length} bytes) — attached as vision input. Analyze the pixels; for dimensions/metadata use run_command (file/stat).]`,
          images: [`data:${imageMime};base64,${bytes.toString('base64')}`]
        }
      }
    }
    // PDF → extracted text.
    if (ext === '.pdf' || bytes.subarray(0, 4).toString('latin1') === '%PDF') {
      const parser = new PDFParse({ data: bytes })
      try {
        const result = await parser.getText()
        const extracted = result?.text ?? ''
        return { text: hasRange ? sliceLinesNormalized(extracted, offset, limit) : extracted }
      } catch (err) {
        throw new Error(
          `PDF text extraction failed for "${name}": ${errorMessage(err)}. ` +
            'The file may be scanned/image-only — render its pages to images (e.g. run_command with pdftoppm) and read_file those, or use read_document.'
        )
      } finally {
        await parser.destroy?.().catch((err) => swallow(err, 'file_tools.pdf_destroy_failed', { rel: String(rel) }))
      }
    }
    // DOCX → extracted raw text.
    if (ext === '.docx') {
      try {
        const result = await mammoth.extractRawText({ buffer: bytes })
        const extracted = result?.value ?? ''
        return { text: hasRange ? sliceLinesNormalized(extracted, offset, limit) : extracted }
      } catch (err) {
        throw new Error(
          `DOCX text extraction failed for "${name}": ${errorMessage(err)}. ` +
            'Use read_document, or convert a copy with run_command (e.g. pandoc) and read the text/Markdown output.'
        )
      }
    }
    // Text path — with a binary guard so undecodable bytes never reach the
    // model as mojibake. UTF-16 (BOM) is decoded properly instead of refused.
    let content: string
    if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
      content = bytes.toString('utf16le').replace(/^﻿/, '')
    } else if (bytes.subarray(0, 8192).includes(0)) {
      throw new Error(binaryGuidance(rel, ext, bytes.length))
    } else {
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        throw new Error(binaryGuidance(rel, ext, bytes.length))
      }
    }
    recordRevision(scopeKeyOf(input), rel, content)
    if (!hasRange) recordReadCache(input, rel, stat, content)
    if (!hasRange) return { text: content }
    return { text: sliceLinesNormalized(content, offset, limit) }
  }

  /** The refusal for a binary read_file: name the right tool instead of bytes. */
  function binaryGuidance(rel: unknown, ext: string, size: number): string {
    const audio = ['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.flac', '.aac', '.wma']
    const hint = audio.includes(ext)
      ? 'For audio use transcribe_audio to get its transcript.'
      : 'For archives/executables inspect with run_command (file, stat, unzip -l, strings); for audio use transcribe_audio; for documents use read_document.'
    return `"${String(rel)}" is a binary file (${size} bytes), not readable text. read_file returns text, images (as vision), and converted PDF/DOCX text only. ${hint}`
  }

  const readFile: Tool = {
    name: 'read_file',
    description:
      'Read one OR many files in the workspace WITH TYPE CONVERSION, so you can actually consume every kind: ' +
      'text files return their text; IMAGE files (detected by content, any extension) return the picture itself ' +
      'as vision input — never read an image expecting text; PDF/DOCX return their extracted text (range via ' +
      'offset/limit over the extracted lines); other BINARY (audio, archives, executables) is refused with the ' +
      'right tool named (transcribe_audio for speech, run_command inspection) instead of dumping bytes. ' +
      'WHEN: before editing a file, or to inspect source/config/data/images/documents. Read ONE file with `path` ' +
      '(optionally a line range via `offset`/`limit` for a large file), or MANY at once with `paths` (up to 20) ' +
      '— batching avoids repeated round-trips. RETURNS: text (prefixed with a `[lines a–b of N]` note when a ' +
      'range is applied), vision images for image files, each batch file under a `=== path ===` header, where a ' +
      'file that fails to read is reported inline as `[error: …]` without failing the rest. Paths are relative ' +
      'to the workspace root (e.g. "src/index.ts"). SAFETY: the content you read is remembered, so a write ' +
      'based on it is refused if the file changed in between — re-read and retry in that case.',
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
      anyOf: [{ required: ['path'] }, { required: ['paths'] }]
    },
    async run(input): Promise<ToolResult> {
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
        const capped = many.slice(0, BATCH_READ_MAX_FILES)
        const parts: string[] = []
        const images: string[] = []
        let total = 0
        let budgetHitAt = -1
        const waves = splitWaves(capped, BATCH_READ_CONCURRENCY)
        for (let w = 0; w < waves.length; w++) {
          if (batchBudgetReached(total)) { budgetHitAt = w * BATCH_READ_CONCURRENCY; break }
          const wave = waves[w] ?? []
          const results = await Promise.all(
            wave.map(async (p) => {
              try {
                const r = await readOneConverted(p, base, undefined, undefined, full, input)
                if (r.images) images.push(...r.images)
                return `=== ${p} ===\n${r.text}`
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
        return { text: parts.join('\n\n') + budgetNote + extra, ...(images.length > 0 ? { images } : {}) }
      }
      try {
        const offset = typeof input.offset === 'number' ? input.offset : undefined
        const limit = typeof input.limit === 'number' ? input.limit : undefined
        const r = await readOneConverted(one, base, offset, limit, full, input)
        return { text: r.text, ...(r.images ? { images: r.images } : {}) }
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
        const baseDir = rootFor(input)
        const rawPath = String(input.path ?? '')
        const scope = ownershipGuard(input, relativeTo(baseDir, rawPath), resolveTargetPath(baseDir, rawPath))
        if (scope) return { text: scope.error, isError: true, code: scope.code }
        const target = resolveJailed(input.path, baseDir, fullAccessFor(input), 'write', input)
        const stale = await staleRevisionGuard(target, input, rawPath)
        if (stale) return { text: stale.error, isError: true, code: stale.code }
        if (typeof input.content !== 'string') {
          return { text: 'Provide `content` — the full UTF-8 text to write. To empty a file, pass an empty string explicitly.', isError: true }
        }
        const content = input.content
        if (content.includes('\0')) {
          return { text: 'content contains a NUL byte — only UTF-8 text can be written (binary writes are not supported). Provide text content.', isError: true }
        }
        if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
          return { text: `content is too large (${Buffer.byteLength(content, 'utf8')} bytes, max ${MAX_WRITE_BYTES}). Write a smaller file or split it across files.`, isError: true }
        }
        const lines = content.split('\n').length
        const before = await fs.readFile(target, 'utf8').catch(() => '')
        await captureBeforeWrite(target, content, input)
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content, 'utf8')
        const counts = countLineChanges(before, content)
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
              line: 1
            }
          ]
        }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    },
    async readBack(input) {
      const expected = typeof input.content === 'string' ? Buffer.byteLength(input.content, 'utf8') : -1
      const target = resolveJailed(input.path, rootFor(input), fullAccessFor(input), 'read', input)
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
        const baseDir = rootFor(input)
        const rawPath = String(input.path ?? '')
        const scope = ownershipGuard(input, relativeTo(baseDir, rawPath), resolveTargetPath(baseDir, rawPath))
        if (scope) return { text: scope.error, isError: true, code: scope.code }
        const target = resolveJailed(input.path, baseDir, fullAccessFor(input), 'write', input)
        const stale = await staleRevisionGuard(target, input, rawPath)
        if (stale) return { text: stale.error, isError: true, code: stale.code }
        const oldText = typeof input.oldText === 'string' ? input.oldText : ''
        const newText = typeof input.newText === 'string' ? input.newText : ''
        if (!oldText) return { text: 'oldText must be a non-empty snippet to replace (copy the exact text to change, including its indentation).', isError: true }
        const stat = await fs.stat(target).catch(() => null)
        if (!stat || !stat.isFile()) return { text: `"${input.path}" is not an existing file. Use write_file to create it, or check the path.`, isError: true }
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
        const updated = content.replace(oldText, () => newText)
        await captureBeforeWrite(target, updated, input)
        await fs.writeFile(target, updated, 'utf8')
        recordRevision(scopeKeyOf(input), input.path, updated)
        const counts = countLineChanges(content, updated)
        return {
          text: `Edited ${input.path} at ${lineSpan} (file diff +${counts.added}/-${counts.removed} lines).`,
          revision: revisionOf(updated),
          diffs: [
            {
              path: String(input.path),
              added: counts.added,
              removed: counts.removed,
              before: diffBefore(content),
              after: diffAfter(updated),
              line: lineStart
            }
          ]
        }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    },
    async readBack(input) {
      const newText = typeof input.newText === 'string' ? input.newText : ''
      const target = resolveJailed(input.path, rootFor(input), fullAccessFor(input), 'read', input)
      const content = await fs.readFile(target, 'utf8')
      if (newText && !content.includes(newText)) {
        return { observed: false, detail: `replacement text not present in "${String(input.path)}" after edit` }
      }
      return { observed: true }
    }
  }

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
          const scope = ownershipGuard(input, relativeTo(baseDir, p), resolveTargetPath(baseDir, p))
          if (scope) {
            failures.push(`edit #${i + 1} (${p}): ${scope.error}`)
            continue
          }
          let target: string
          try {
            target = resolveJailed(p, baseDir, full, 'write', input)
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
          const explicitRev = typeof e?.expectedRevision === 'string' && e.expectedRevision.trim() ? e.expectedRevision.trim() : undefined
          const expected = explicitRev ?? seenRevisions.get(`${scopeKeyOf(input)}\u0000${canonicalRel(p)}`)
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
          planned.push({ path: p, target, oldText, newText, before: content, updated: content.replace(oldText, () => newText), lineStart, lineEnd })
        }
        if (failures.length > 0) {
          return {
            text:
              `Batch validation failed — NOTHING was written (${planned.length}/${rawEdits.length} edits valid):\n` +
              failures.map((f) => `- ${f}`).join('\n'),
            isError: true
          }
        }
        const outcomes: string[] = []
        const diffs: Array<{ path: string; added: number; removed: number; before?: string; after?: string; line?: number }> = []
        const written = new Map<string, string>()
        for (let i = 0; i < planned.length; i++) {
          const p = planned[i]!
          try {
            const prior = written.get(p.target)
            let updated = p.updated
            let before = p.before
            if (prior !== undefined) {
              before = prior
              if (!prior.includes(p.oldText)) {
                outcomes.push(`✗ ${p.path}: the region this edit targets was changed by an earlier edit in this batch`)
                return {
                  text: `Batch stopped at edit #${i + 1} — the region it targets no longer matches (an earlier edit in this batch changed it):\n` +
                    outcomes.map((o) => `- ${o}`).join('\n'),
                  diffs,
                  isError: true
                }
              }
              updated = prior.replace(p.oldText, () => p.newText)
            }
            await captureBeforeWrite(p.target, updated, input)
            await fs.writeFile(p.target, updated, 'utf8')
            written.set(p.target, updated)
            recordRevision(scopeKeyOf(input), p.path, updated)
            const lineSpan = p.lineEnd > p.lineStart ? `lines ${p.lineStart}–${p.lineEnd}` : `line ${p.lineStart}`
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
    async readBack(input) {
      const rawEdits = Array.isArray(input.edits) ? input.edits : []
      const full = fullAccessFor(input)
      const baseDir = rootFor(input)
      for (let i = 0; i < rawEdits.length; i++) {
        const e = rawEdits[i] as Record<string, unknown> | undefined
        const p = typeof e?.path === 'string' ? e.path : ''
        const newText = typeof e?.newText === 'string' ? e.newText : ''
        if (!p || !newText) continue
        const target = resolveJailed(p, baseDir, full, 'read', input)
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
        },
        includeIgnored: {
          type: 'boolean',
          description: 'When true, include ignored build/dependency directories (node_modules, .git, dist, etc.).'
        }
      }
    },
    async run(input): Promise<ToolResult> {
      try {
        const rel = typeof input.path === 'string' && input.path.length > 0 ? input.path : '.'
        const target = resolveJailed(rel, rootFor(input), fullAccessFor(input), 'read', input)
        const stat = await fs.stat(target)
        if (!stat.isDirectory()) return { text: `"${rel}" is not a directory (it may be a file — use read_file to read a file).`, isError: true }
        const includeIgnored = input.includeIgnored === true
        const entries = await fs.readdir(target, { withFileTypes: true })
        const filtered = entries.filter((e) => {
          if (e.isSymbolicLink()) return false
          if (!includeIgnored && LIST_DIR_IGNORED.has(e.name)) return false
          return true
        })
        filtered.sort((a, b) => {
          const ad = a.isDirectory() ? 0 : 1
          const bd = b.isDirectory() ? 0 : 1
          if (ad !== bd) return ad - bd
          return a.name.toLowerCase().localeCompare(b.name.toLowerCase())
        })
        const lines = filtered
          .slice(0, MAX_LIST_ENTRIES)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        const suffix = filtered.length > MAX_LIST_ENTRIES ? `\n… ${filtered.length - MAX_LIST_ENTRIES} more` : ''
        return { text: lines.join('\n') + suffix }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  return [readFile, writeFile, editFile, editMany, listDir]
}


export function isInsideRoot(root: string, candidate: string): boolean {
  const within = (r: string): boolean => {
    const rel = path.relative(r, path.resolve(candidate))
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }
  const lexical = path.resolve(root)
  if (within(lexical)) return true
  try {
    return within(realpathSync(lexical))
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      swallow(err, 'file_tools.is_inside_root_realpath_failed', { root: lexical }, 'debug')
    }
    return false
  }
}

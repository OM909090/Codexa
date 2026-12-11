import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { WorkspaceId } from '@shared/types'
import type { RevertableGeneration, RevertConflict, RevertResult } from '@shared/ipc'
import type { ReviewDecision } from '@shared/reviewDecisions'
import type { PathValidator } from '../security/PathValidator'

const log = createLogger('generation-snapshots')

/** Ring-buffer ceiling: keep at most this many recent generations on disk. */
const MAX_GENERATIONS = 40
/**
 * Skip capturing a file whose pre-image exceeds this. Mirrors the 10 MiB write
 * cap in FileTools/FileService (a generation can't legitimately produce a larger
 * single file), with headroom — an over-cap pre-image is anomalous, so we record
 * a marker instead of hoarding it.
 */
const MAX_CAPTURE_BYTES = 12 * 1024 * 1024
/** Per-generation total captured-bytes budget. Beyond it, further files in the
 *  SAME generation are not snapshotted and the generation is marked `truncated`
 *  so a later revert can warn it may be incomplete. Bounds pathological runs. */
const MAX_GENERATION_BYTES = 48 * 1024 * 1024

/**
 * What we know about a file's PRE-generation state.
 *
 * The three cases MUST stay distinct. They were previously collapsed into
 * `before: string | null`, where `null` meant BOTH "the generation created this
 * file" (⇒ revert deletes it) AND "we could not read it" (too large, EACCES,
 * EIO). So a generation that overwrote a 20 MB CSV captured `before = null`, and
 * Revert then DELETED the user's pre-existing file and reported success. A
 * sentinel that means "create" must never also mean "unknown".
 */
type BeforeState =
  /** The file did not exist before the generation ⇒ revert DELETES it. */
  | 'absent'
  /** The pre-image was read and is stored in `before` ⇒ revert RESTORES it. */
  | 'captured'
  /** The file existed but could NOT be captured ⇒ revert must REFUSE it. */
  | 'uncapturable'

/** One file a generation touched, with enough state to undo AND redo it. */
interface CapturedFile {
  /** Absolute path on disk. */
  path: string
  /** Path relative to the workspace root at capture time (for display). */
  rel: string
  /**
   * What we know about the pre-generation state. Optional for BACK-COMPAT: a
   * record persisted by an older build has no field, and {@link normalizeRecord}
   * derives it from `before` (null ⇒ 'absent', else 'captured') — the previous
   * semantics, so an existing snapshot keeps behaving exactly as before.
   */
  beforeState?: BeforeState
  /** Why the pre-image could not be captured (only for 'uncapturable'). */
  beforeUnavailableReason?: string
  /** Pre-generation content; `null` when absent OR uncapturable — read `beforeState`. */
  before: string | null
  /** sha256 of `before` ('' when there is no content). */
  beforeHash: string
  /** Content the generation last wrote (for redo); `null` only if never captured. */
  after: string | null
  /** sha256 of `after` — used to detect a post-generation change (a conflict). */
  afterHash: string
  /**
   * REVIEW DECISION for this file — the human's verdict on the agent's edit.
   * Stored alongside the capture so decisions survive app restarts and are
   * attributable to the generation that made them. Absent ⇒ 'pending'.
   */
  review?: ReviewDecision
  /**
   * How `before` is encoded. `'utf8'` is text (the overwhelming majority);
   * `'base64'` is a file whose pre-image was NOT valid UTF-8 (a PNG, zip, .so,
   * sqlite db the agent overwrote with text).
   *
   * Absent ⇒ `'utf8'`, so an older snapshot is read exactly as before.
   *
   * WHY: capture used to `readFile(…, 'utf8')` and restore used
   * `writeFile(…, 'utf8')`. Every byte sequence that is not valid UTF-8 decodes
   * to U+FFFD and re-encodes as `EF BF BD`, so `beforeHash` was computed over
   * the ALREADY-MANGLED string (self-consistent, so no integrity check fired)
   * and Revert wrote garbage over the original binary — silent, unrecoverable
   * corruption reported as success.
   */
  beforeEncoding?: 'utf8' | 'base64'
}

/** Outcome of trying to read a file's pre-generation content. */
type CaptureProbe =
  | { state: 'absent' }
  | { state: 'captured'; content: string; encoding: 'utf8' | 'base64'; bytes: number }
  | { state: 'uncapturable'; reason: string }

interface GenerationRecord {
  generationId: string
  workspace: WorkspaceId
  createdAt: number
  files: Record<string, CapturedFile>
  reverted: boolean
  /** A capture budget was hit — the file set may be incomplete. */
  truncated?: boolean
  /** Running total of captured bytes, to enforce {@link MAX_GENERATION_BYTES}. */
  bytes: number
}

/** Info the file-tool write seam hands us right BEFORE it writes. */
export interface FileWriteCapture {
  /** The agent run id (`__taskId`). Absent ⇒ not an agent generation; ignored. */
  generationId?: string
  workspace?: WorkspaceId
  /** Absolute, already path-validated target the tool is about to write. */
  absPath: string
  /** The path relative to the workspace root the model used (for display). */
  rel?: string
  /** The full new content the tool is about to write. */
  newContent: string
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

/**
 * Does this buffer round-trip losslessly through UTF-8?
 *
 * Decode-then-re-encode and compare bytes. Anything that does not survive the
 * round trip (a PNG, a zip, a .so, an ELF, latin-1 text) must be snapshotted as
 * base64, because `Buffer.toString('utf8')` replaces every invalid sequence with
 * U+FFFD and that loss is unrecoverable. A NUL byte also disqualifies it: NUL
 * survives UTF-8 but marks the content as binary, and `write_file` refuses to
 * write NUL, so a NUL-bearing pre-image can only be restored via base64.
 */
export function isUtf8(buf: Buffer): boolean {
  if (buf.includes(0)) return false
  return Buffer.from(buf.toString('utf8'), 'utf8').equals(buf)
}

/**
 * A captured file's pre-generation state, defaulting a record written by an older
 * build to the previous two-valued semantics so an existing snapshot on disk
 * keeps behaving exactly as it did before.
 */
function beforeStateOf(f: CapturedFile): BeforeState {
  if (f.beforeState) return f.beforeState
  return f.before === null ? 'absent' : 'captured'
}

/**
 * Fill in fields added after a record may have been written, so a snapshot from
 * an older build loads with its ORIGINAL semantics rather than tripping a
 * `undefined` check somewhere downstream.
 */
function normalizeRecord(rec: GenerationRecord): GenerationRecord {
  rec.bytes = rec.bytes ?? 0
  for (const f of Object.values(rec.files ?? {})) {
    f.beforeState = beforeStateOf(f)
    f.beforeEncoding = f.beforeEncoding ?? 'utf8'
  }
  return rec
}

/**
 * Generation-scoped file snapshots for a safe, full UNDO of an agent run.
 *
 * WHY IT EXISTS: the agent's file tools (`write_file`/`edit_file`) do a bare
 * `fs.writeFile` with no backup, so before this there was no way to undo a
 * generation's file changes. This service captures each touched file's
 * pre-generation content (first-write-wins) plus the content the generation
 * left (for redo), keyed by the run's `taskId`. {@link apply} then restores the
 * workspace to its exact pre-generation state — modified files rewritten,
 * created files removed — or, if the file was changed AFTER the generation
 * (by the user or a later generation), it STOPS and reports the conflict rather
 * than destroying that unrelated work.
 *
 * Persisted to disk (one JSON per generation, bounded ring buffer) so undo
 * survives an app restart. Never uses a destructive bulk command; only the
 * exact captured paths are ever touched, and every write/delete at revert time
 * is re-validated through the {@link PathValidator} firewall.
 */
export class GenerationSnapshotService {
  private readonly records = new Map<string, GenerationRecord>()
  private ready: Promise<void> | null = null
  /** Generations currently being applied — serializes concurrent reverts. */
  private readonly applying = new Set<string>()

  constructor(
    private readonly baseDir: string,
    private readonly paths?: PathValidator,
    /**
     * True while `generationId` is the STILL-RUNNING agent task. Reverting a live
     * run races its own in-flight writes: the plan is snapshotted from `rec.files`
     * up front, so writes landing mid-apply are missed, and the pre-write hook
     * then captures the RESTORED content as the baseline for every later write —
     * making the run's remaining output permanently unrevertable. Injected
     * (optional) so tests and callers without a chat service behave as before.
     */
    private readonly isGenerationActive?: (generationId: string) => boolean
  ) {}



  /** Load persisted generations from disk (idempotent; safe to call at boot). */
  async init(): Promise<void> {
    if (!this.ready) this.ready = this.load()
    return this.ready
  }

  private async load(): Promise<void> {
    try {
      await fs.mkdir(this.baseDir, { recursive: true })
      const entries = (await fs.readdir(this.baseDir)).filter((n) => n.endsWith('.json'))
      // BOUND the load. `prune()` only ran when a NEW generation was created, so a
      // directory left with hundreds of records from an earlier version was read
      // in full at every boot — each up to MAX_GENERATION_BYTES. Stat first (cheap),
      // keep the newest MAX_GENERATIONS, and drop the rest from disk.
      const stamped: Array<{ name: string; mtime: number }> = []
      for (const name of entries) {
        try {
          const st = await fs.stat(path.join(this.baseDir, name))
          stamped.push({ name, mtime: st.mtimeMs })
        } catch (err) {
          log.warn('skipping unstattable generation snapshot', name, (err as Error).message)
        }
      }
      stamped.sort((a, b) => b.mtime - a.mtime)
      const keep = stamped.slice(0, MAX_GENERATIONS)
      const drop = stamped.slice(MAX_GENERATIONS)

      for (const { name } of keep) {
        try {
          const raw = await fs.readFile(path.join(this.baseDir, name), 'utf8')
          const rec = JSON.parse(raw) as GenerationRecord
          if (rec && typeof rec.generationId === 'string' && rec.files) {
            this.records.set(rec.generationId, normalizeRecord(rec))
          }
        } catch (err) {
          // A single corrupt snapshot must not sink the whole load.
          log.warn('skipping unreadable generation snapshot', name, (err as Error).message)
        }
      }
      for (const { name } of drop) {
        await fs
          .rm(path.join(this.baseDir, name), { force: true })
          .catch((err) => log.warn('could not drop over-cap generation snapshot', name, (err as Error).message))
      }
      log.info(
        `loaded ${this.records.size} generation snapshot(s)${drop.length > 0 ? ` (dropped ${drop.length} over the ${MAX_GENERATIONS} cap)` : ''}`
      )
    } catch (err) {
      log.warn('could not load generation snapshots', (err as Error).message)
    }
  }

  /**
   * Capture a file the agent is about to write. Called from the file-tool seam
   * BEFORE the write lands, so reading the path now yields its PRE-generation
   * content. First-write-wins for `before` (so multiple writes in one generation
   * keep the true pre-generation state); last-write-wins for `after` (so redo
   * re-applies the final content). Best-effort: never throws into the caller.
   */
  async onFileWrite(info: FileWriteCapture): Promise<void> {
    const { generationId, workspace, absPath, newContent } = info
    if (!generationId || !workspace || !absPath) return
    try {
      await this.init()
      let rec = this.records.get(generationId)
      if (!rec) {
        rec = { generationId, workspace, createdAt: Date.now(), files: {}, reverted: false, bytes: 0 }
        this.records.set(generationId, rec)
        this.prune()
      }
      // A file already captured this generation keeps its original `before`; only
      // its `after`/hash advance to the latest write.
      const existing = rec.files[absPath]
      if (existing) {
        existing.after = newContent
        existing.afterHash = sha256(newContent)
      } else {
        if (rec.bytes >= MAX_GENERATION_BYTES) {
          rec.truncated = true
          // Still persist the truncation marker: `list()` surfaces it so the user
          // is warned BEFORE committing to a revert, and the flag would otherwise
          // be lost if this were the generation's last write.
          await this.persist(rec)
          return
        }
        const probe = await this.probeBefore(absPath)
        const captured: CapturedFile =
          probe.state === 'captured'
            ? {
                path: absPath,
                rel: info.rel || absPath,
                beforeState: 'captured',
                before: probe.content,
                beforeHash: sha256(probe.content),
                beforeEncoding: probe.encoding,
                after: newContent,
                afterHash: sha256(newContent)
              }
            : probe.state === 'absent'
              ? {
                  path: absPath,
                  rel: info.rel || absPath,
                  beforeState: 'absent',
                  before: null,
                  beforeHash: '',
                  beforeEncoding: 'utf8',
                  after: newContent,
                  afterHash: sha256(newContent)
                }
              : {
                  path: absPath,
                  rel: info.rel || absPath,
                  beforeState: 'uncapturable',
                  beforeUnavailableReason: probe.reason,
                  before: null,
                  beforeHash: '',
                  beforeEncoding: 'utf8',
                  after: newContent,
                  afterHash: sha256(newContent)
                }
        if (probe.state === 'uncapturable') {
          // The generation is now KNOWN to be an incomplete undo. Mark it so the
          // UI can warn before the user commits, and say why in the log.
          rec.truncated = true
          log.warn(
            `pre-generation content of ${captured.rel} ${probe.reason} — it will NOT be reverted (and will never be deleted)`
          )
        }
        rec.files[absPath] = captured
        rec.bytes += (probe.state === 'captured' ? probe.content.length : 0) + newContent.length
      }
      await this.persist(rec)
    } catch (err) {
      // Snapshotting is best-effort — a capture failure must never break the
      // agent's actual write. It just means that file can't be reverted.
      log.warn('generation snapshot capture failed', absPath, (err as Error).message)
    }
  }

  /** Revertable generations (non-empty, most-recent-first), optionally by workspace. */
  list(workspace?: WorkspaceId): RevertableGeneration[] {
    return [...this.records.values()]
      .filter((r) => Object.keys(r.files).length > 0 && (!workspace || r.workspace === workspace))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => this.summary(r))
  }

  /**
   * Set the review decision for ONE file in a generation. Persisted atomically.
   * Returns the updated generation summary, or null when not found.
   */
  async setReviewFile(
    generationId: string,
    absPath: string,
    decision: ReviewDecision
  ): Promise<boolean> {
    await this.init()
    const rec = this.records.get(generationId)
    if (!rec) return false
    const target =
      rec.files[absPath] ??
      Object.values(rec.files).find((f) => f.path === absPath || f.rel === absPath)
    if (!target) return false
    target.review = { ...decision, decidedAt: Date.now() }
    await this.persist(rec)
    return true
  }
  /**
   * Apply hunk-level decisions for one file: revert ONLY the rejected hunks to
   * the pre-generation text, keeping approved hunks as written. Conflict-checked
   * against current disk content, like a whole-file revert — aborts if the file
   * changed since the generation unless `force` is set.
   *
   * Rejected hunks are marked in `decision.hunks`; approved hunks keep the
   * generation's bytes. The file's `after`/`afterHash` advance to the new
   * content, so a later `apply()` revert restores the ORIGINAL pre-generation
   * state, not some intermediate mix.
   *
   * Returns the number of rejected hunks that were reverted, or -1 on failure.
   */
  async applyHunks(
    generationId: string,
    absPath: string,
    rejected: readonly number[],
    force = false
  ): Promise<{ applied: number; conflicts: RevertConflict[]; message: string }> {
    await this.init()
    const rec = this.records.get(generationId)
    if (!rec) return { applied: -1, conflicts: [], message: 'Generation not found.' }
    const target =
      rec.files[absPath] ??
      Object.values(rec.files).find((f) => f.path === absPath || f.rel === absPath)
    if (!target) return { applied: -1, conflicts: [], message: 'File not found in this generation.' }
    const before = target.before
    const after = target.after
    if (before === null || after === null) {
      // A created file (before === null) cannot be hunk-reverted line-wise — the
      // whole file is the hunk; per-hunk would delete it, same as file-level
      // reject already does. Refuse honestly.
      return { applied: -1, conflicts: [], message: 'File was created by this generation — use file reject instead.' }
    }
    // Conflict check: the file on disk must still hold the generation's final
    // `after` bytes (or its UTF-8-tolerant encoding). Otherwise the user (or a
    // later agent run) edited it and we refuse to guess which hunks are safe.
    const disk = await this.readRaw(absPath)
    const curAfterHash = disk.kind === 'bytes' ? sha256(disk.buf.toString('utf8')) : null
    if (disk.kind === 'missing' || curAfterHash !== target.afterHash) {
      if (!force) {
        return {
          applied: -1,
          conflicts: [{ path: target.rel, reason: 'was changed after this generation.' }],
          message: 'The file changed since this generation was captured — hunk revert aborted.'
        }
      }
    }
    // Build the patched text: rejected hunks take the before-version, others stay.
    const { applyHunkDecisions } = await import('@shared/reviewHunks')
    const patched = applyHunkDecisions(before, after, rejected)
    let safePath = target.path
    if (this.paths) {
      try {
        safePath = this.paths.validate(target.path)
      } catch (err) {
        swallow('generation-snapshots', 'applyHunks:validatePath', err, { path: target.rel })
        return {
          applied: -1,
          conflicts: [{ path: target.rel, reason: 'is outside the workspace or blocked.' }],
          message: 'The file is outside the allowed workspace — hunk revert refused.'
        }
      }
    }
    await fs.writeFile(safePath, patched, 'utf8')
    // Advance the record's after-state so a later full revert restores the
    // ORIGINAL before, and so subsequent review sees the patched bytes.
    target.after = patched
    target.afterHash = sha256(patched)
    // Persist the hunk-level decision.
    const hunkDecisions = rejected.map((index) => ({ index, status: 'rejected' as const }))
    target.review = { status: 'pending', decidedAt: Date.now(), hunks: [...(target.review?.hunks ?? []), ...hunkDecisions] }
    await this.persist(rec)
    return { applied: rejected.length, conflicts: [], message: `Reverted ${rejected.length} hunk${rejected.length === 1 ? '' : 's'}.` }
  }
  /**
   * List every generation with review state as wire summaries — the renderer
   * gets per-file before/after text only on demand (getReviewFile) to keep the
   * IPC payload small.
   */
  listReview(workspace?: WorkspaceId): Array<{
    generationId: string
    createdAt: number
    status: 'pending' | 'approved' | 'rejected' | 'partial'
    incomplete: boolean
    files: Array<{ absPath: string; rel: string; status: 'pending' | 'approved' | 'rejected' }>
  }> {
    const out: Array<{
      generationId: string
      createdAt: number
      status: 'pending' | 'approved' | 'rejected' | 'partial'
      incomplete: boolean
      files: Array<{ absPath: string; rel: string; status: 'pending' | 'approved' | 'rejected' }>
    }> = []
    for (const r of this.records.values()) {
      if (Object.keys(r.files).length === 0) continue
      if (workspace && r.workspace !== workspace) continue
      const files = Object.values(r.files).map((f) => ({
        absPath: f.path,
        rel: f.rel,
        status: f.review?.status ?? 'pending'
      }))
      const counts = { pending: 0, approved: 0, rejected: 0 }
      for (const f of files) counts[f.status]++
      const status: 'pending' | 'approved' | 'rejected' | 'partial' =
        counts.pending === files.length ? 'pending'
        : counts.approved === files.length ? 'approved'
        : counts.rejected === files.length ? 'rejected'
        : 'partial'
      out.push({
        generationId: r.generationId,
        createdAt: r.createdAt,
        status,
        incomplete: Boolean(r.truncated),
        files
      })
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }
  /** Read one file's full before/after + computed hunks for the diff view. */
  getReviewFile(
    generationId: string,
    absPath: string
  ): { before: string | null; after: string | null; rel: string; review: ReviewDecision | undefined; beforeState: string | undefined } | null {
    const rec = this.records.get(generationId)
    if (!rec) return null
    const f = rec.files[absPath] ?? Object.values(rec.files).find((x) => x.path === absPath || x.rel === absPath)
    if (!f) return null
    return {
      before: f.before,
      after: f.after,
      rel: f.rel,
      review: f.review,
      beforeState: f.beforeState
    }
  }
  get(generationId: string): RevertableGeneration | null {
    const r = this.records.get(generationId)
    return r && Object.keys(r.files).length > 0 ? this.summary(r) : null
  }

  private summary(r: GenerationRecord): RevertableGeneration {
    return {
      generationId: r.generationId,
      workspace: r.workspace,
      createdAt: r.createdAt,
      fileCount: Object.keys(r.files).length,
      reverted: r.reverted,
      // Surfaced BEFORE the user commits to a revert. This was internal-only and
      // reached the UI solely in the after-the-fact success message, so a user
      // could not know the undo would be incomplete until it had already run.
      ...(r.truncated ? { incomplete: true } : {})
    }
  }

  /**
   * Undo (or, if already reverted, redo) a generation's file changes.
   *
   * Reverting rewrites each modified file to its pre-generation content and
   * removes files the generation created. Before touching anything it runs a
   * CONFLICT CHECK: for every file it confirms the current on-disk content is
   * still exactly what the generation left. If any file changed since (a user
   * edit, or a later generation), the whole operation ABORTS with the conflicts
   * listed and NOTHING is written — unless `force` is set. Restoring (the redo
   * of a reverted generation) is the mirror image, checked against the
   * pre-generation state.
   */
  async apply(generationId: string, opts?: { force?: boolean; file?: string }): Promise<RevertResult> {
    await this.init()
    const rec = this.records.get(generationId)
    if (!rec) {
      return { ok: false, status: 'not-found', reverted: false, restored: [], deleted: [], conflicts: [], message: 'This generation is no longer available to revert.' }
    }
    // REFUSE to revert a run that is still going. The plan below is snapshotted
    // from `rec.files` up front, so writes landing mid-apply are missed; worse,
    // the pre-write hook would then capture the RESTORED content as the baseline
    // for the run's later writes, making the rest of its output permanently
    // unrevertable. Ask the user to stop the run first.
    if (this.isGenerationActive?.(generationId)) {
      return {
        ok: false,
        status: 'conflict',
        reverted: rec.reverted,
        restored: [],
        deleted: [],
        conflicts: [],
        message: 'This run is still working. Stop it first, then revert — reverting mid-run would leave a mix of old and new files.'
      }
    }
    // Serialize concurrent applies for the SAME generation. `useRevert`'s busy
    // guard is per-hook-instance, so two windows (or a re-render) could otherwise
    // both plan against the same on-disk state and both write.
    if (this.applying.has(generationId)) {
      return {
        ok: false,
        status: 'conflict',
        reverted: rec.reverted,
        restored: [],
        deleted: [],
        conflicts: [],
        message: 'This generation is already being reverted — waiting for that to finish.'
      }
    }
    this.applying.add(generationId)
    try {
      return await this.applyInner(rec, opts)
    } finally {
      this.applying.delete(generationId)
    }
  }

  private async applyInner(rec: GenerationRecord, opts?: { force?: boolean; file?: string }): Promise<RevertResult> {
    const allFiles = Object.values(rec.files)
    const targetFile = opts?.file?.trim()
    const files = targetFile
      ? allFiles.filter((f) => f.rel === targetFile || f.path === targetFile || path.basename(f.path) === path.basename(targetFile))
      : allFiles
    if (files.length === 0) {
      return { ok: false, status: 'empty', reverted: rec.reverted, restored: [], deleted: [], conflicts: [], message: targetFile ? `File "${targetFile}" was not changed in this generation.` : 'This generation did not change any files.' }
    }
    const force = opts?.force === true
    const undo = !rec.reverted // undo = go to pre-gen state; else redo = go to gen's after-state

    // Plan every file first (read-only). The intended action is ALWAYS computed
    // (so a forced revert can apply it); conflicts are tracked separately, and
    // without `force` a single conflict aborts the WHOLE op — no half-revert.
    interface PlannedAction {
      abs: string
      rel: string
      op: 'write' | 'delete'
      content?: string
      /** Encoding `content` is stored in — restores binary byte-exact. */
      encoding: 'utf8' | 'base64'
    }
    const actions: PlannedAction[] = []
    /** Blocked but ACTIONABLE — `force` can override these (the user's later edit
     *  would be destroyed, which is exactly what force means). */
    const conflicts: RevertConflict[] = []
    /**
     * Blocked and NOT actionable — there is no safe write we could perform even
     * under `force`: the pre-image was never captured, the path no longer
     * validates, it is no longer a regular file, or it cannot be read. These are
     * kept separate so a forced pass cannot report success while silently having
     * left files behind.
     */
    const refusals: RevertConflict[] = []

    for (const f of files) {
      const beforeState = beforeStateOf(f)
      const beforeEncoding = f.beforeEncoding ?? 'utf8'
      // Re-validate through the firewall — a poisoned/relocated path is treated
      // as a conflict, never written or deleted.
      let safePath = f.path
      if (this.paths) {
        try {
          safePath = this.paths.validate(f.path)
        } catch (err) {
          swallow('generation-snapshots', 'applyInner:validatePath', err, { path: f.rel })
          refusals.push({ path: f.rel, reason: 'is outside the workspace or blocked, so it can\u2019t be safely restored.' })
          continue
        }
      }

      // A file whose pre-image we never captured can NEVER be safely reverted:
      // we do not know what to write back, and it is NOT a file the generation
      // created, so deleting it would destroy pre-existing user data. Refuse it
      // explicitly — including under `force`, which is why this `continue`s
      // rather than pushing an action.
      if (undo && beforeState === 'uncapturable') {
        refusals.push({
          path: f.rel,
          reason: `${f.beforeUnavailableReason ?? 'could not be snapshotted'}, so its previous content is unknown and it will be left untouched.`
        })
        continue
      }

      // Read the current bytes ONCE, decoded two ways: as `after` was stored
      // (always the UTF-8 text the agent wrote) and as `before` was stored.
      const currentAfterView = await this.readCurrent(safePath, 'utf8')
      if (currentAfterView.kind === 'error') {
        refusals.push({ path: f.rel, reason: `${currentAfterView.reason}, so it can\u2019t be safely restored.` })
        continue
      }
      const currentBeforeView =
        beforeEncoding === 'utf8' ? currentAfterView : await this.readCurrent(safePath, beforeEncoding)
      if (currentBeforeView.kind === 'error') {
        refusals.push({ path: f.rel, reason: `${currentBeforeView.reason}, so it can\u2019t be safely restored.` })
        continue
      }

      const missing = currentAfterView.kind === 'missing'
      const curAfterHash = currentAfterView.kind === 'text' ? sha256(currentAfterView.text) : null
      const curBeforeHash = currentBeforeView.kind === 'text' ? sha256(currentBeforeView.text) : null

      if (undo) {
        // Already at the pre-generation state ⇒ nothing to do (not a conflict).
        const alreadyPreGen = beforeState === 'absent' ? missing : !missing && curBeforeHash === f.beforeHash
        if (alreadyPreGen) continue
        // Safe only when the file is still EXACTLY what the generation left.
        if (!(!missing && curAfterHash === f.afterHash)) {
          conflicts.push({ path: f.rel, reason: missing ? 'was deleted after this generation.' : 'was changed after this generation.' })
        }
        actions.push(
          beforeState === 'absent'
            ? { abs: safePath, rel: f.rel, op: 'delete', encoding: beforeEncoding }
            : { abs: safePath, rel: f.rel, op: 'write', content: f.before ?? '', encoding: beforeEncoding }
        )
      } else {
        // Redo: re-apply what the generation wrote (expects the pre-gen state).
        const alreadyReapplied = !missing && curAfterHash === f.afterHash
        if (alreadyReapplied || f.after === null) continue
        // An uncapturable `before` has no known pre-gen state to verify against,
        // so a redo of it is unverifiable — flag it rather than asserting safety.
        const matchesPreGen =
          beforeState === 'absent'
            ? missing
            : beforeState === 'uncapturable'
              ? false
              : !missing && curBeforeHash === f.beforeHash
        if (!matchesPreGen) {
          conflicts.push({ path: f.rel, reason: 'was changed since the revert, so re-applying is unsafe.' })
        }
        actions.push({ abs: safePath, rel: f.rel, op: 'write', content: f.after, encoding: 'utf8' })
      }
    }

    const blocking = [...refusals, ...conflicts]
    if (blocking.length > 0 && !force) {
      const conflicts = blocking
      const firstConflict = conflicts[0]
      return {
        ok: false,
        status: 'conflict',
        reverted: rec.reverted,
        restored: [],
        deleted: [],
        conflicts,
        message:
          conflicts.length === 1 && firstConflict
            ? `Can\u2019t revert: ${firstConflict.path} ${firstConflict.reason} Your later change would be lost.`
            : `Can\u2019t revert: ${conflicts.length} files changed after this generation. Reverting would discard that work.`
      }
    }

    // A forced pass that can act on nothing is still a refusal — reporting
    // success here would be the exact "looks like it worked" failure this service
    // is supposed to prevent.
    if (actions.length === 0 && refusals.length > 0) {
      const firstRefusal = refusals[0]
      return {
        ok: false,
        status: 'conflict',
        reverted: rec.reverted,
        restored: [],
        deleted: [],
        conflicts: refusals,
        message:
          refusals.length === 1 && firstRefusal
            ? `Can\u2019t revert: ${firstRefusal.path} ${firstRefusal.reason}`
            : `Can\u2019t revert: ${refusals.length} files could not be safely restored.`
      }
    }

    // Apply the full plan (a forced revert applies conflicting files too). Only
    // genuine write FAILURES are surfaced back as conflicts.
    const restored: string[] = []
    const deleted: string[] = []
    const writeErrors: RevertConflict[] = []
    for (const a of actions) {
      try {
        if (a.op === 'delete') {
          // NOT recursive, on purpose: only the exact captured file may be
          // removed. If the path has since become a directory this throws and is
          // surfaced as a write error rather than deleting a tree.
          await fs.rm(a.abs, { force: true })
          deleted.push(a.rel)
        } else {
          await fs.mkdir(path.dirname(a.abs), { recursive: true })
          // Write with the encoding the pre-image was CAPTURED in, so a binary
          // file is restored byte-exact instead of being re-encoded as UTF-8.
          await fs.writeFile(a.abs, Buffer.from(a.content ?? '', a.encoding))
          restored.push(a.rel)
        }
      } catch (err) {
        writeErrors.push({ path: a.rel, reason: `could not be written: ${(err as Error).message}` })
      }
    }

    // Flip the reverted flag ONLY on a fully-successful pass.
    //
    // It used to be assigned unconditionally, so a revert that restored 3 of 5
    // files was persisted as "reverted": the button became "Restore again" (a
    // REDO, not a retry), so the 2 failed files were permanently unrecoverable
    // through the UI — while the message still counted only the successes and
    // read as a clean success.
    const fullySucceeded = writeErrors.length === 0 && refusals.length === 0
    if (fullySucceeded) {
      rec.reverted = undo
      await this.persist(rec)
    }

    const changed = restored.length + deleted.length
    const plural = (n: number): string => (n === 1 ? '' : 's')
    const truncNote = rec.truncated
      ? ' Some files in this generation could not be snapshotted, so the undo is incomplete.'
      : ''
    // A forced pass overrode real conflicts — report WHICH, so the user can see
    // what was overwritten instead of the list being silently discarded.
    const forcedNote =
      force && conflicts.length > 0
        ? ` Forced past ${conflicts.length} conflict${plural(conflicts.length)}: ${conflicts
            .slice(0, 3)
            .map((c) => c.path)
            .join(', ')}${conflicts.length > 3 ? '…' : ''}.`
        : ''

    if (!fullySucceeded) {
      const failed = writeErrors.length + refusals.length
      return {
        ok: false,
        status: undo ? 'reverted' : 'restored',
        // Unchanged — the generation is NOT marked reverted, so the control still
        // offers the same action and the user can retry.
        reverted: rec.reverted,
        restored,
        deleted,
        // Report BOTH what blocked us and what failed to write.
        conflicts: [...refusals, ...(force ? conflicts : []), ...writeErrors],
        message:
          `Partly ${undo ? 'reverted' : 'restored'}: ${changed} file${plural(changed)} changed, but ${failed} ` +
          `could not be (${writeErrors[0]?.path ?? refusals[0]?.path ?? 'unknown'}). Nothing was marked as ${
            undo ? 'reverted' : 'restored'
          } — you can try again.${truncNote}`
      }
    }

    return {
      ok: true,
      status: undo ? 'reverted' : 'restored',
      reverted: rec.reverted,
      restored,
      deleted,
      conflicts: force ? conflicts : [],
      message: undo
        ? `Reverted generation — ${changed} file${plural(changed)} returned to their previous state.${truncNote}${forcedNote}`
        : `Restored generation — re-applied ${changed} file${plural(changed)}.${forcedNote}`
    }
  }

  /**
   * Read a file's raw bytes.
   *
   * Deliberately three-valued. The single most dangerous bug in this service was
   * a two-valued read (`string | null`) that made "does not exist" and "could not
   * be read" indistinguishable — and since absence is the sentinel for "the
   * generation CREATED this file", an unreadable pre-existing file was later
   * DELETED by Revert. Every caller now has to handle `error` explicitly.
   */
  private async readRaw(
    absPath: string
  ): Promise<{ kind: 'missing' } | { kind: 'bytes'; buf: Buffer } | { kind: 'error'; reason: string }> {
    let stat: Awaited<ReturnType<typeof fs.stat>>
    try {
      stat = await fs.stat(absPath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      // ENOENT/ENOTDIR are the only errnos that genuinely mean "not there".
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' }
      return { kind: 'error', reason: `could not be examined (${code ?? 'unknown error'})` }
    }
    if (!stat.isFile()) {
      return { kind: 'error', reason: 'is not a regular file' }
    }
    if (stat.size > MAX_CAPTURE_BYTES) {
      return {
        kind: 'error',
        reason: `is ${stat.size} bytes, over the ${MAX_CAPTURE_BYTES}-byte snapshot limit`
      }
    }
    try {
      return { kind: 'bytes', buf: await fs.readFile(absPath) }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      return { kind: 'error', reason: `could not be read (${code ?? 'unknown error'})` }
    }
  }

  /**
   * Probe a file's PRE-generation state for capture, choosing an encoding that
   * ROUND-TRIPS. Text is stored as UTF-8; anything that is not valid UTF-8 is
   * stored base64 so a binary pre-image is restored byte-exact instead of being
   * mangled through U+FFFD.
   */
  private async probeBefore(absPath: string): Promise<CaptureProbe> {
    const raw = await this.readRaw(absPath)
    if (raw.kind === 'missing') return { state: 'absent' }
    if (raw.kind === 'error') return { state: 'uncapturable', reason: raw.reason }
    const { buf } = raw
    if (isUtf8(buf)) {
      return { state: 'captured', content: buf.toString('utf8'), encoding: 'utf8', bytes: buf.length }
    }
    return { state: 'captured', content: buf.toString('base64'), encoding: 'base64', bytes: buf.length }
  }

  /**
   * The file's CURRENT content decoded with `encoding`, for hash comparison
   * against a stored `beforeHash`/`afterHash`. `null` only when the file is
   * genuinely absent; an unreadable file surfaces as `{ error }` so the caller
   * treats it as a conflict rather than as "created by the generation".
   */
  private async readCurrent(
    absPath: string,
    encoding: 'utf8' | 'base64'
  ): Promise<{ kind: 'missing' } | { kind: 'text'; text: string } | { kind: 'error'; reason: string }> {
    const raw = await this.readRaw(absPath)
    if (raw.kind === 'missing') return { kind: 'missing' }
    if (raw.kind === 'error') return raw
    return { kind: 'text', text: raw.buf.toString(encoding) }
  }

  /** Persist one generation record atomically (temp + rename). */
  private async persist(rec: GenerationRecord): Promise<void> {
    try {
      await fs.mkdir(this.baseDir, { recursive: true })
      const file = path.join(this.baseDir, `${rec.generationId}.json`)
      const tmp = `${file}.tmp`
      await fs.writeFile(tmp, JSON.stringify(rec), 'utf8')
      await fs.rename(tmp, file)
    } catch (err) {
      log.warn('could not persist generation snapshot', rec.generationId, (err as Error).message)
    }
  }

  /** Drop the oldest generations beyond the ring-buffer ceiling (disk + memory). */
  private prune(): void {
    if (this.records.size <= MAX_GENERATIONS) return
    const sorted = [...this.records.values()].sort((a, b) => a.createdAt - b.createdAt)
    const over = this.records.size - MAX_GENERATIONS
    for (let i = 0; i < over; i++) {
      const victim = sorted[i]
      if (!victim) continue
      this.records.delete(victim.generationId)
      void fs
        .rm(path.join(this.baseDir, `${victim.generationId}.json`), { force: true })
        .catch((err) => log.warn('could not prune old generation snapshot', victim.generationId, (err as Error).message))
    }
  }
}

/**
 * FILE REVISIONS — a content hash used to detect a stale write.
 *
 * WHY THIS EXISTS
 * ───────────────
 * An agent reads a file, reasons about it, and then writes back a version it
 * derived from that read. Between the read and the write, the file may have
 * changed: another agent working in the same directory, a generator, a format
 * hook, the user typing in the editor, or a `git checkout`. A blind write then
 * silently DISCARDS the newer content — the agent's version wins because it
 * happened to land last, and the other change is lost with no error anywhere.
 *
 * A revision turns "the file changed under you" into a detectable fact. The
 * writer states the revision it read; the writer re-reads the file
 * immediately before committing the change and compares. A mismatch is a
 * structured refusal, not a silent overwrite.
 *
 * WHAT THIS IS NOT
 * ────────────────
 * A content hash is not a Git revision. `git rev-parse HEAD:file` only
 * describes COMMITTED content, so it cannot see an unsaved editor buffer or an
 * uncommitted working-tree change — exactly the cases that matter. The hash
 * below is computed from the BYTES ON DISK at the moment of the check.
 *
 * The editor's unsaved buffer is a separate concern: the editor owns it, and
 * a change landing on disk while the buffer is dirty is a conflict the editor
 * surfaces (not something a file hash can see).
 *
 * This module is PURE (no I/O) so it is testable and shareable: the main
 * process computes a revision, the renderer can compare the same string.
 */

/**
 * The number of hex characters kept from the digest.
 *
 * 16 hex chars = 64 bits: a collision needs ~2^32 writes to the same file
 * to have a 50% chance of one. Far below the noise floor for a file edited by
 * a human or an agent, and short enough to paste into a tool call.
 */
const REVISION_LENGTH = 16

/**
 * A file's content revision.
 *
 * EMPTY STRING means "the file does not exist". It is deliberately distinct
 * from any hash, so a write that expected a missing file can detect that the
 * file was created since — the most common stale-write case.
 */
export type FileRevision = string

/**
 * Compute a file's revision from its content.
 *
 * `''` (empty content) and a missing file both hash to the same value, which
 * is why {@link MISSING_REVISION} is the sentinel for "does not exist" and
 * callers that care about the difference must check existence separately.
 */
export function revisionOf(content: string): FileRevision {
  return hashString(content)
}

/**
 * The revision of a file that does not exist.
 *
 * It is deliberately NOT the empty string. The empty string was the previous
 * value, and it collided with the "the writer never read this file" sentinel
 * — so a write that expected a missing file could never detect that the file
 * had since been CREATED, which is exactly the case the sentinel existed for.
 * A distinct, non-empty value keeps the two apart.
 */
export const MISSING_REVISION = 'missing'

/**
 * The result of comparing an expected revision with the actual one.
 *
 * `ok` means the write may proceed. `stale` means the file changed since the
 * read the agent based its change on.
 */
export interface RevisionCheck {
  ok: boolean
  /** The revision actually on disk right now. */
  actual: FileRevision
  /** What the writer expected. */
  expected: FileRevision
  /** True when the file does not exist on disk. */
  missing?: boolean
}

/**
 * Compare an expected revision with the current one.
 *
 * An UNSET expected revision (`undefined` or `''`) means "the writer did not
 * read the file first" — the check passes, because there is nothing to be
 * stale against. Requiring a revision would break every first write.
 */
export function checkRevision(
  expected: string | undefined | null,
  actual: FileRevision,
  missing = false
): RevisionCheck {
  if (expected === undefined || expected === null || expected === '') {
    return { ok: true, actual, expected: actual }
  }
  const trimmed = expected.trim()
  if (trimmed === actual) return { ok: true, actual, expected: trimmed }
  return { ok: false, actual, expected: trimmed, ...(missing ? { missing: true } : {}) }
}

/**
 * The structured error a stale write produces.
 *
 * Deliberately machine-readable: the model can branch on `error ===
 * 'STALE_REVISION'` and re-read the file instead of guessing, and a UI can
 * show the conflict without parsing prose.
 */
export interface StaleRevisionError {
  error: 'STALE_REVISION'
  file: string
  expectedRevision: string
  actualRevision: string
  action: 'patch_rejected'
  /** A human-readable explanation for the owner. */
  message: string
}

/**
 * Build the structured stale-revision error.
 *
 * The `missing` flag means "the file is GONE NOW" — it was read when it
 * existed and has since been deleted, or it was expected to be missing and is
 * now present. The message says which, because the previous wording claimed
 * a file had "been created" when it had in fact been DELETED — the exact
 * opposite, and the agent would act on it.
 */
export function staleRevisionError(
  file: string,
  expected: string,
  actual: string,
  missing = false
): StaleRevisionError {
  const message = missing
    ? `"${file}" is no longer there (or was created since you read it). Re-read the directory to see its ` +
      'current state, then decide whether your change is still needed — it was NOT applied.'
    : `"${file}" changed on disk after you read it (your revision ${expected}, current ${actual}). Re-read it, then apply your change to the current content — your change was NOT applied, so nothing was overwritten.`
  return {
    error: 'STALE_REVISION',
    file,
    expectedRevision: expected,
    actualRevision: actual,
    action: 'patch_rejected',
    message
  }
}

/**
 * Compute a revision from a string, using SHA-256 when available.
 *
 * The main process has `node:crypto`; the renderer does not (it is a browser
 * context), so this falls back to a deterministic FNV-1a-based digest there.
 * The two produce DIFFERENT strings for the same content, which is fine:
 * a revision is only ever compared against another revision produced by the
 * SAME side of the bridge.
 */
function hashString(content: string): string {
  const digest = sha256Hex(content)
  if (digest) return digest.slice(0, REVISION_LENGTH)
  return fnv1aHex(content)
}

/**
 * SHA-256 hex digest, or null when `node:crypto` is unavailable.
 *
 * Uses a guarded dynamic access so the renderer bundle never pulls in a Node
 * builtin — a static `import` of `node:crypto` would break the browser build.
 */
function sha256Hex(content: string): string | null {
  try {
    const nodeCrypto = (globalThis as { require?: (id: string) => unknown }).require?.('node:crypto') as
      | typeof import('node:crypto')
      | undefined
    if (!nodeCrypto?.createHash) return null
    return nodeCrypto.createHash('sha256').update(content, 'utf8').digest('hex')
  } catch {
    return null
  }
}

/**
 * FNV-1a (64-bit, two 32-bit lanes) as hex — the renderer's fallback.
 *
 * Not a cryptographic hash, but a revision only has to detect that content
 * CHANGED, and this is used only when SHA-256 is unavailable.
 */
function fnv1aHex(content: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < content.length; i++) {
    const c = content.charCodeAt(i)
    h1 = (h1 ^ c) >>> 0
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 = (h2 ^ c) >>> 0
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
    h2 = (h2 ^ (h2 >>> 13)) >>> 0
  }
  return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).slice(0, REVISION_LENGTH)
}

/**
 * The Code editor's per-file buffer rules — kept PURE (no React, no Monaco, no
 * IPC) so they can be unit-tested without a DOM.
 *
 * A buffer is the editor's source of truth for one open file:
 *   • `text` — what the editor holds (the file's Monaco model mirrors it);
 *   • `disk` — the content the buffer is BASED on: what was read, last saved, or
 *              last adopted from an outside change. `null` when unknown.
 *
 * "Unsaved" is DERIVED — `text !== disk` — instead of a flag set on every
 * keystroke. A flag could only be cleared by a save, so undoing back to the saved
 * text still showed the file as unsaved, and an agent's write to it was then
 * refused as if it would destroy the user's work.
 */
export interface FileBuffer {
  text: string
  disk: string | null
}

/** A buffer that matches disk — freshly read, just saved, or just adopted. */
export function cleanBuffer(text: string): FileBuffer {
  return { text, disk: text }
}

/** True when the buffer holds edits that are not on disk (an unknown base counts). */
export function isDirty(buf: FileBuffer | undefined): boolean {
  return buf !== undefined && (buf.disk === null || buf.text !== buf.disk)
}

/**
 * What to do when the file on disk turns out to hold `onDisk` — an agent write, a
 * shell command, another program.
 *
 *  • `none`  — the buffer's base already is that content: nothing changed on disk;
 *  • `adopt` — take the new content: the buffer has no unsaved edits, or its edits
 *              already equal the new content. The editor applies it as one
 *              undoable step, so the change can be walked back with Ctrl+Z;
 *  • `keep`  — the buffer has unsaved edits: keep them AND keep the old base, so a
 *              later save sees that disk moved on and asks before overwriting it.
 */
export type ExternalChange = 'none' | 'adopt' | 'keep'

export function externalChange(buf: FileBuffer, onDisk: string): ExternalChange {
  if (buf.disk === onDisk) return 'none'
  if (buf.text === onDisk) return 'adopt'
  return isDirty(buf) ? 'keep' : 'adopt'
}

/**
 * How a save should proceed, given what is on disk right now (`null` when the
 * file could not be read — deleted, typically; the write then recreates it).
 *
 *  • `skip`    — nothing is unsaved, so nothing is written. Writing a clean buffer
 *                back is how a reflexive Ctrl+S silently reverted whatever had
 *                changed the file since it was loaded (a shell edit, say);
 *  • `write`   — disk still holds this buffer's base, or already holds this exact
 *                text, so writing loses nothing;
 *  • `confirm` — disk changed since this buffer's base (or the base is unknown):
 *                writing would discard that change, so ask first.
 */
export type SaveAction = 'skip' | 'write' | 'confirm'

export function saveAction(buf: FileBuffer, onDisk: string | null): SaveAction {
  if (!isDirty(buf)) return 'skip'
  if (onDisk === null || onDisk === buf.text) return 'write'
  if (buf.disk !== null && onDisk === buf.disk) return 'write'
  return 'confirm'
}

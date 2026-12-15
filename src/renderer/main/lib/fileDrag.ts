/**
 * In-window drag payload for dragging a workspace file (e.g. a code-editor tab)
 * into a Composer to attach it. The OS file drag (`dataTransfer.files`) does
 * not fire for elements dragged inside the same window, so editor surfaces tag
 * the drag with this custom MIME carrying the file's ABSOLUTE path; the
 * Composer's drop handler recognizes it, reads the bytes through the same
 * jailed IPC the previews use, and stages it through the normal `addFiles`
 * path (vision gating, size/total caps, attachment plan all shared).
 */
export const CODEXA_FILE_DRAG_MIME = 'application/x-codexa-file'

/** Tag a drag event as carrying a workspace file at `absPath`. */
export function beginFileDrag(e: { dataTransfer: DataTransfer }, absPath: string): void {
  e.dataTransfer.setData(CODEXA_FILE_DRAG_MIME, absPath)
  // A readable fallback for drop targets that only accept text (still an
  // absolute path string — harmless if dropped in a text field).
  e.dataTransfer.setData('text/plain', absPath)
  e.dataTransfer.effectAllowed = 'copy'
}

/** The workspace-file path a drop carries, or null for ordinary drags. */
export function fileDragPath(dt: DataTransfer): string | null {
  const p = dt.getData(CODEXA_FILE_DRAG_MIME)
  return p && p.trim() ? p : null
}

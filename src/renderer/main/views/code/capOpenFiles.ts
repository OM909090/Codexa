/**
 * Cap the open-tab list, dropping the OLDEST tabs and releasing their buffers.
 *
 * Neither the tab list nor the buffer map was bounded, and the agent adds a tab
 * for every file it writes — so a long run could open hundreds of tabs and hold
 * every one of those files' contents in memory for the life of the window.
 *
 * Two things are never dropped: a tab with UNSAVED edits (losing the user's work
 * to reclaim memory is not a trade worth making) and the tab currently on screen
 * plus the one being opened. If every tab is protected the list simply exceeds
 * the cap — that is correct.
 */
import { isDirty, type FileBuffer } from '../../lib/editorBuffers'
import { disposeEditorModel } from '../../lib/monacoSetup'
import { MAX_OPEN_FILES } from './helpers'
export function capOpenFiles(
  paths: string[],
  buffers: Map<string, FileBuffer>,
  // The tab on screen and the one being opened: dropping the new tab would
  // leave the editor showing a file with no tab (and no buffer to save from).
  keep: ReadonlyArray<string | null>
): string[] {
  if (paths.length <= MAX_OPEN_FILES) return paths
  let excess = paths.length - MAX_OPEN_FILES
  const out: string[] = []
  for (const p of paths) {
    const protectedTab = keep.includes(p) || isDirty(buffers.get(p))
    if (excess > 0 && !protectedTab) {
      excess--
      // Release the cached contents (and editor model) with the tab; reopening
      // re-reads from disk.
      buffers.delete(p)
      disposeEditorModel(p)
      continue
    }
    out.push(p)
  }
  return out
}

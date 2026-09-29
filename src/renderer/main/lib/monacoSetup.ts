/**
 * Local Monaco bootstrap.
 *
 * `@monaco-editor/react` defaults to loading Monaco from a CDN (jsdelivr) via an
 * AMD loader. Inside Electron that fetch is blocked/offline, so the editor hangs
 * forever on "Loading…". We instead point the loader at the locally bundled
 * `monaco-editor` ESM package and wire its language web-workers through Vite's
 * `?worker` imports, so the editor loads instantly and offline with full syntax
 * highlighting, indentation, and IntelliSense.
 *
 * Importing this module for its side effects (once, before any <Editor/>) is all
 * that's required.
 */
import * as monaco from 'monaco-editor'
import { loader } from '@monaco-editor/react'
import { swallow } from '@shared/swallow'
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'

// Typed shim instead of `as any`: Monaco reads a global `MonacoEnvironment`
// conforming to `monaco.Environment`. Cast `self` to just that shape so the
// assignment is type-checked (getWorker signature verified) with no `any`.
interface MonacoGlobal {
  MonacoEnvironment?: monaco.Environment
}
;(self as unknown as MonacoGlobal).MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    switch (label) {
      case 'json':
        return new jsonWorker()
      case 'css':
      case 'scss':
      case 'less':
        return new cssWorker()
      case 'html':
      case 'handlebars':
      case 'razor':
        return new htmlWorker()
      case 'typescript':
      case 'javascript':
        return new tsWorker()
      default:
        return new editorWorker()
    }
  }
}

// Use the bundled Monaco instead of the CDN AMD loader.
loader.config({ monaco })

/**
 * The Monaco model key for a file on disk — pass it as `<Editor path>` so every
 * open file gets its OWN model (content, undo stack, view state).
 *
 * `Uri.file` percent-encodes `#`, `?` and `%`. Handing the raw path to the
 * wrapper (which runs it through `Uri.parse`) would treat `#`/`?` as URI
 * delimiters and decode `%41` as `A`, so two different files could collapse onto
 * one model and share each other's text.
 */
export function editorModelPath(fsPath: string): string {
  return monaco.Uri.file(fsPath).toString()
}

/**
 * Replace the whole text of the KEPT model for `fsPath` as ONE undoable step —
 * whether or not an editor is showing it right now.
 *
 * This is how text that did not come from the keyboard (an agent write, a file
 * changed on disk) reaches an open file. It goes through the model, not an
 * editor, on purpose: the file's editor is unmounted whenever another tab covers
 * it (including the diff tab every agent write opens), and the previous approach
 * — dispose the model and rebuild it from the new text — threw the file's undo
 * history away, so an agent's edit could never be undone with Ctrl+Z.
 *
 * Stack elements on BOTH sides keep the replacement its own undo step: without
 * the leading one it merges into the user's in-progress typing, and one Ctrl+Z
 * would undo the agent's write and the user's last words together.
 *
 * Returns false when no model exists (the next mount builds one from the text).
 */
export function replaceModelText(fsPath: string, text: string): boolean {
  const model = monaco.editor.getModel(monaco.Uri.file(fsPath))
  if (!model || model.isDisposed()) return false
  if (model.getValue() === text) return true
  model.pushStackElement()
  model.pushEditOperations([], [{ range: model.getFullModelRange(), text, forceMoveMarkers: true }], () => null)
  model.pushStackElement()
  return true
}

/** Dispose the model at a URI string (e.g. a diff side's `inmemory://…` path). */
export function disposeModelAt(uri: string): void {
  try {
    monaco.editor.getModel(monaco.Uri.parse(uri))?.dispose()
  } catch (err) {
    swallow(err, 'ui.editor_model_dispose_failed')
  }
}

/**
 * Dispose the Monaco model backing `fsPath`, if one exists.
 *
 * Models are global and outlive the `<Editor>`: without this a closed tab keeps
 * its full text and undo history in memory for the life of the window, and a
 * later reopen would resurrect that stale model instead of what is on disk.
 */
export function disposeEditorModel(fsPath: string): void {
  try {
    monaco.editor.getModel(monaco.Uri.file(fsPath))?.dispose()
  } catch (err) {
    // Already disposed — nothing left to release; recorded, never thrown.
    swallow(err, 'ui.editor_model_dispose_failed')
  }
}

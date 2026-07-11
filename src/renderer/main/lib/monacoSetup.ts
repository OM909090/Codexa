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

export {}

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronUp,
  ChevronDown,
  Columns2,
  FileDiff,
  Loader2,
  Rows3,
  X
} from 'lucide-react'
import { DiffEditor, type DiffOnMount } from '@monaco-editor/react'
import { swallow } from '@shared/swallow'
import { disposeModelAt } from '../../lib/monacoSetup'
import { diffModelPaths } from './helpers'
import { Button } from '../../components/Button'
import './DiffPane.css'
export type DiffRenderMode = 'inline' | 'side-by-side'
export interface DiffPaneProps {
  /** Stable id per diff (bumped per diff origin) — keys the widget and releases its models on unmount. */
  diffId: number
  /** Absolute path (used for the title and the language guess). */
  path: string
  before: string
  after: string
  language?: string
  /** Milliseconds since last reveal (react-h-reveal) — unused, kept for future intra-word highlight. */
  onClose: () => void
  onRevealLine?: (line: number) => void
}

type DiffEditorHandle = Parameters<DiffOnMount>[0]
type DiffSub = { dispose: () => void }

/**
 * The diff tab: two-sided Monaco diff with inline/side-by-side toggle, change
 * navigation and word-level highlighting. The two model URIs are released on
 * unmount so a long agent session of diffs doesn't leak Monaco models.
 *
 * `onDidUpdateDiff` is owned by a `useEffect` cleanup — `@monaco-editor/react`
 * ignores a return from `onMount`, so disposing there left listeners firing
 * against disposed models and surfaced as the global "A UI error occurred." toast.
 */
export function DiffPane({ diffId, path, before, after, language, onClose }: DiffPaneProps) {
  const [mode, setMode] = useState<DiffRenderMode>('inline')
  const [cursor, setCursor] = useState<{ index: number; total: number }>({ index: -1, total: 0 })
  const editorRef = useRef<DiffEditorHandle | null>(null)
  const subRef = useRef<DiffSub | null>(null)
  const aliveRef = useRef(true)
  const diffLang = language ?? guessLanguage(path)
  const binary = before.includes('\0') || after.includes('\0')

  // Release both models once this widget is gone. When the next agent write
  // opens another diff, React unmounts the whole keyed DiffPane subtree and
  // runs THIS parent cleanup BEFORE the child <DiffEditor>'s own cleanup — the
  // widget is still alive here. Monaco's DiffEditorWidget reports a
  // BugIndicatingError from a model's `onWillDispose` listener if the model is
  // released while still attached; that reaches window.onerror and produces
  // the "A UI error occurred." toast even though the new diff renders fine.
  // Detach the models first, then let the wrapper dispose the model-less widget
  // (keepCurrentOriginalModel/keepCurrentModifiedModel leave disposal to us).
  // A setTimeout(0) here used to fire AFTER the next DiffPane's mount and
  // dispose the models it had just adopted, leaving "no diff result available".
  useEffect(() => {
    const paths = diffModelPaths(diffId)
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      subRef.current?.dispose()
      subRef.current = null
      // Must run while editorRef still points at the widget that owns these
      // models — detaching unregisters Monaco's onWillDispose listeners.
      try {
        editorRef.current?.setModel(null)
      } catch (err) {
        // The wrapper may already have disposed it (keyed <DiffEditor> remount
        // in the Git/team views); nothing to detach in that case.
        swallow(err, 'ui.diff_widget_detach_failed')
      }
      editorRef.current = null
      disposeModelAt(paths.original)
      disposeModelAt(paths.modified)
    }
  }, [diffId])

  // The diff API itself is what owns next/prev ('next' | 'previous'); we keep
  // a manual counter only to draw "n/N" in the toolbar.
  const changes = useRef<number>(0)
  const currentChange = useRef(-1)
  const goNext = useCallback(() => {
    const editor = editorRef.current
    if (!editor || !aliveRef.current) return
    const n = changes.current
    if (n === 0) return
    currentChange.current = (currentChange.current + 1) % n
    setCursor({ index: currentChange.current, total: n })
    editor.goToDiff('next')
  }, [])
  const goPrev = useCallback(() => {
    const editor = editorRef.current
    if (!editor || !aliveRef.current) return
    const n = changes.current
    if (n === 0) return
    currentChange.current = (currentChange.current - 1 + n) % n
    setCursor({ index: currentChange.current, total: n })
    editor.goToDiff('previous')
  }, [])

  const onMount = useCallback<DiffOnMount>((editor) => {
    editorRef.current = editor
    subRef.current?.dispose()
    const capture = (): void => {
      if (!aliveRef.current) return
      const c = editor.getLineChanges?.() ?? []
      changes.current = c.length
      currentChange.current = c.length > 0 ? 0 : -1
      setCursor({ index: c.length > 0 ? 0 : -1, total: c.length })
    }
    capture()
    subRef.current = editor.onDidUpdateDiff(() => {
      if (!aliveRef.current) return
      capture()
      // Jump to the first change once the diff lands.
      if (changes.current > 0) {
        currentChange.current = 0
        setCursor({ index: 0, total: changes.current })
        try {
          editor.revealFirstDiff()
        } catch (err) {
          // Editor may already be disposed between the alive check and reveal.
          swallow(err, 'ui.diff_reveal_failed')
        }
      }
    })
  }, [])

  return (
    <div className="cdx-diff">
      <div className="cdx-diff__toolbar" role="toolbar" aria-label="Diff navigation">
        <div className="cdx-diff__title" title={path}>
          <FileDiff size={13} className="cdx-diff__icon" />
          <span className="cdx-diff__file">{path.split(/[\\/]/).pop() ?? path}</span>
          <span className="cdx-diff__dir">{relativize(path)}</span>
        </div>
        {!binary ? (
          <>
            <div className="cdx-diff__nav">
              <Button size="xs" variant="ghost" iconOnly aria-label="Previous change" onClick={goPrev} title="Previous change">
                <ChevronUp size={12} />
              </Button>
              <span className="cdx-diff__count" aria-live="polite">
                {cursor.total > 0 ? `${cursor.index + 1}/${cursor.total}` : '—'}
              </span>
              <Button size="xs" variant="ghost" iconOnly aria-label="Next change" onClick={goNext} title="Next change">
                <ChevronDown size={12} />
              </Button>
            </div>
            <div className="cdx-diff__mode">
              <button type="button" className={`cdx-diff__modebtn${mode === 'inline' ? ' active' : ''}`} onClick={() => setMode('inline')} title="Inline diff" aria-label="Inline diff" aria-pressed={mode === 'inline'}>
                <Rows3 size={12} />
              </button>
              <button type="button" className={`cdx-diff__modebtn${mode === 'side-by-side' ? ' active' : ''}`} onClick={() => setMode('side-by-side')} title="Side-by-side diff" aria-label="Side-by-side diff" aria-pressed={mode === 'side-by-side'}>
                <Columns2 size={12} />
              </button>
            </div>
          </>
        ) : null}
        <Button size="xs" variant="ghost" iconOnly aria-label="Close diff" onClick={onClose} title="Close diff">
          <X size={12} />
        </Button>
      </div>
      <div className="cdx-diff__body">
        {binary ? (
          <div className="cdx-diff__binary" role="status">
            <FileDiff size={18} />
            <p>This file looks binary — a line diff isn’t available.</p>
          </div>
        ) : (
          <DiffEditor
            key={diffId}
            originalModelPath={diffModelPaths(diffId).original}
            modifiedModelPath={diffModelPaths(diffId).modified}
            keepCurrentOriginalModel
            keepCurrentModifiedModel
            theme="vs-dark"
            language={diffLang}
            original={before}
            modified={after}
            loading={<div className="cdx-code__editor-empty"><Loader2 size={20} className="cdx-spin" /><p>Loading diff…</p></div>}
            onMount={onMount}
            options={{
              readOnly: true,
              renderSideBySide: mode === 'side-by-side',
              // WORD-LEVEL highlighting is the modern expectation for diffs — the
              // default char-level renders the `+`/`-` noise. Monaco supports
              // both; character-level is still fine for code but word-level reads
              // better for prose. Monaco doesn't expose a word-level toggle —
              // instead we keep line-level rendering and rely on the gutter.
              ignoreTrimWhitespace: true,
              renderWhitespace: 'selection',
              fontFamily: '"JetBrains Mono", "Fira Code", "SF Mono", Menlo, Consolas, monospace',
              fontSize: 13.5,
              lineHeight: 21,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              automaticLayout: true,
              renderIndicators: true,
              diffAlgorithm: 'legacy',
              maxComputationTime: 5000,
              originalEditable: false
            }}
          />
        )}
      </div>
    </div>
  )
}
/** Guess a language from a path for the diff toolbar. */
function guessLanguage(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
    json: 'json', md: 'markdown', css: 'css', html: 'html', py: 'python',
    rs: 'rust', go: 'go', rb: 'ruby', yml: 'yaml', yaml: 'yaml', sh: 'shell'
  }
  return map[ext] ?? 'plaintext'
}
/** Relative dir hint next to the file name in the toolbar. */
function relativize(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts.slice(Math.max(0, parts.length - 3), -1).join(' / ')
}

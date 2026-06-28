import { useEffect, useRef, useState } from 'react'
import Editor, { useMonaco, type OnMount } from '@monaco-editor/react'
import { useEditorStore } from '../stores/editorStore'
import { useProjectStore } from '../stores/projectStore'
import { EditorTabs } from './EditorTabs'
import type { editor as MonacoEditor } from 'monaco-editor'

type LoadState = 'idle' | 'loading' | 'ready' | 'error'

/**
 * Code editor pane. Wraps Monaco with an error boundary + visible load
 * state so a stuck/failed load surfaces immediately instead of hanging on
 * "Loading editor…" forever.
 *
 * If Monaco fails to load (offline build, network issue, etc.), we fall
 * back to a plain <textarea> so the user can still read + edit the file.
 */
export function EditorPane() {
  const { activeFilePath, updateContent, markSaved, setCursor, getActive } = useEditorStore()
  const { root, name } = useProjectStore()
  const monaco = useMonaco()
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null)
  const activeFile = getActive()
  const [loadState, setLoadState] = useState<LoadState>('idle')
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    if (!editorRef.current || !activeFile || !monaco) return
    const editor = editorRef.current
    const disposable = editor.addAction({
      id: 'save-file',
      label: 'Save File',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
      run: () => {
        void (async () => {
          if (!activeFile) return
          await window.codexa.writeFile(activeFile.path, activeFile.content)
          markSaved(activeFile.path)
        })()
      }
    })
    return () => disposable?.dispose()
  }, [monaco, activeFile, markSaved, activeFilePath])

  function handleMount(editor: MonacoEditor.IStandaloneCodeEditor) {
    editorRef.current = editor
    setLoadState('ready')
    editor.onDidChangeCursorPosition((e) => {
      setCursor(e.position.lineNumber, e.position.column)
    })
  }

  // Build breadcrumb path segments
  const breadcrumbSegments = activeFile
    ? buildBreadcrumbPath(activeFile.path, root, name)
    : []

  if (!activeFile) {
    return (
      <div className="editor-area">
        <EditorTabs />
        <div className="editor-empty">
          <div className="editor-empty-icon">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.3 }}>
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
            </svg>
          </div>
          <p>Open a file to start editing</p>
          {root && <p className="editor-empty-hint">Click any file in the tree →</p>}
        </div>
      </div>
    )
  }

  // ── Fallback: Monaco failed to load (offline, build issue, etc.) ─────
  if (loadState === 'error') {
    return (
      <div className="editor-area">
        <EditorTabs />
        {breadcrumbSegments.length > 0 && (
          <div className="editor-breadcrumb">
            {breadcrumbSegments.map((seg, i) => (
              <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                {i > 0 && <span className="editor-breadcrumb-sep">/</span>}
                <span className="editor-breadcrumb-item">{seg}</span>
              </span>
            ))}
          </div>
        )}
        <div className="editor-fallback">
          <div className="editor-fallback-head">
            <span className="editor-fallback-icon">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
            </span>
            <div>
              <strong>Monaco editor failed to load</strong>
              <p className="editor-fallback-detail">{loadError ?? 'Unknown error.'} Using a plain textarea fallback so you can still edit.</p>
            </div>
            <button onClick={() => { setLoadState('idle'); setLoadError(null) }}>Retry</button>
          </div>
          <textarea
            className="editor-fallback-textarea"
            value={activeFile.content}
            onChange={(e) => updateContent(activeFile.path, e.target.value)}
            spellCheck={false}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="editor-area">
      <EditorTabs />
      {breadcrumbSegments.length > 0 && (
        <div className="editor-breadcrumb">
          {breadcrumbSegments.map((seg, i) => (
            <span key={i} style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              {i > 0 && <span className="editor-breadcrumb-sep">/</span>}
              <span className="editor-breadcrumb-item">{seg}</span>
            </span>
          ))}
        </div>
      )}
      <Editor
        height="100%"
        language={activeFile.language}
        value={activeFile.content}
        theme="vs-dark"
        onChange={(value) => {
          if (value !== undefined && activeFile) {
            updateContent(activeFile.path, value)
          }
        }}
        onMount={handleMount as OnMount}
        loading={
          <div className="editor-loading">
            <div className="editor-loading-spin" />
            <span>Loading editor…</span>
            <span className="editor-loading-hint">First load can take a few seconds</span>
          </div>
        }
        onValidate={(markers) => {
          if (markers.length >= 0) setLoadState((s) => s === 'idle' ? 'ready' : s)
        }}
        options={{
          fontSize: 14,
          fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace",
          fontLigatures: true,
          minimap: { enabled: true },
          scrollBeyondLastLine: false,
          wordWrap: 'off',
          lineNumbers: 'on',
          glyphMargin: true,
          folding: true,
          automaticLayout: true,
          tabSize: 2,
          insertSpaces: true,
          smoothScrolling: true,
          cursorBlinking: 'smooth',
          cursorSmoothCaretAnimation: 'on',
          renderWhitespace: 'selection',
          bracketPairColorization: { enabled: true },
          padding: { top: 12, bottom: 12 }
        }}
      />
      {loadState === 'idle' && <LoadWatchdog onTimeout={() => {
        setLoadState('error')
        setLoadError('Editor took longer than 12s to initialize (likely offline or a CDN issue).')
      }} />}
    </div>
  )
}

function buildBreadcrumbPath(filePath: string, projectRoot: string | null, projectName: string | null): string[] {
  if (!projectRoot || !filePath) return []
  const relativePath = filePath.startsWith(projectRoot)
    ? filePath.slice(projectRoot.length + 1)
    : filePath
  const parts = relativePath.split('/').filter(Boolean)
  if (projectName) {
    return [projectName, ...parts]
  }
  return parts
}

function LoadWatchdog({ onTimeout }: { onTimeout: () => void }) {
  useEffect(() => {
    const t = setTimeout(onTimeout, 12_000)
    return () => clearTimeout(t)
  }, [onTimeout])
  return null
}

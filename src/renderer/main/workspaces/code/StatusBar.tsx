import { useEffect, useState } from 'react'
import { useEditorStore } from './stores/editorStore'
import { useProjectStore } from './stores/projectStore'
import { useLayoutStore } from './stores/layoutStore'
import { useUsage } from '../../useLiveTasks'

export function StatusBar() {
  const cursor = useEditorStore((s) => s.cursor)
  const activeFile = useEditorStore((s) => s.openFiles.find((f) => f.path === s.activeFilePath))
  const projectName = useProjectStore((s) => s.name)
  const { arrangementId, togglePicker, toggleFocusMode } = useLayoutStore()
  const { usage } = useUsage()
  const [gitBranch, setGitBranch] = useState<string>('')

  useEffect(() => {
    const root = useProjectStore.getState().root
    if (!root) return
    window.codexa.readFile(`${root}/.git/HEAD`).then((res) => {
      if (res.success && res.data) {
        const match = res.data.content.match(/ref: refs\/heads\/(.+)/)
        setGitBranch(match?.[1] ?? 'detached')
      }
    }).catch(() => undefined)
  }, [projectName])

  return (
    <div className="code-statusbar">
      <div className="sb-left">
        <span className="sb-workspace">
          <span className="sb-workspace-dot" />
          code
        </span>
        {projectName && <span className="sb-item sb-project">{projectName}</span>}
        {gitBranch && (
          <span className="sb-item sb-git">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="6" cy="6" r="2" />
              <circle cx="6" cy="18" r="2" />
              <circle cx="18" cy="12" r="2" />
              <path d="M6 8v8M6 12h7c2 0 3-1 3-3" />
            </svg>
            {gitBranch}
          </span>
        )}
      </div>
      <div className="sb-center">
        <button className="sb-layout" onClick={togglePicker} title="Switch layout (Ctrl+L)">
          {arrangementId}
        </button>
        <button className="sb-focus" onClick={toggleFocusMode} title="Focus mode (F11)">
          focus
        </button>
      </div>
      <div className="sb-right">
        {activeFile && (
          <>
            <span className="sb-item sb-lang">{activeFile.language}</span>
            {cursor && (
              <span className="sb-item sb-cursor">
                Ln {cursor.line}, Col {cursor.col}
              </span>
            )}
          </>
        )}
        {usage.inputTokens > 0 && (
          <span className="sb-item sb-tokens">
            {(usage.inputTokens + usage.outputTokens).toLocaleString()} tokens
          </span>
        )}
      </div>
    </div>
  )
}

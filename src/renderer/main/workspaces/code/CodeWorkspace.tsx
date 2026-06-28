import { useEffect, useState, useRef, useCallback } from 'react'
import { useLayoutStore, ARRANGEMENTS, type Position, type PanelId, type Arrangement } from './stores/layoutStore'
import { useProjectStore } from './stores/projectStore'
import { LayoutPicker } from './LayoutPicker'
import { FileTree } from './FileTree/FileTree'
import { EditorPane } from './Editor/EditorPane'
import { TerminalPanel } from './Terminal/TerminalPanel'
import { AgentPanel } from './Agent/AgentPanel'
import { InspectorPanel } from './Inspector/InspectorPanel'
import { PipelinePanel } from './Pipeline/PipelinePanel'
import { StatusBar } from './StatusBar'

const PANEL_COMPONENTS: Record<PanelId, React.ComponentType> = {
  files: FileTree,
  editor: EditorPane,
  agent: AgentPanel,
  inspector: InspectorPanel,
  pipeline: PipelinePanel
}

const PANEL_MIN_WIDTH: Record<PanelId, number> = {
  files: 160,
  editor: 300,
  agent: 280,
  inspector: 280,
  pipeline: 320
}

const COLLAPSE_ICONS: Record<PanelId, React.ReactNode> = {
  files: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 7l3-3h5l2 3h8v12H3z" />
    </svg>
  ),
  editor: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
    </svg>
  ),
  agent: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" />
    </svg>
  ),
  inspector: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1 12s4-8 11-8 11 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  ),
  pipeline: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
      <path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
      <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
      <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
    </svg>
  )
}

export type WorkspaceTab = 'build' | 'preview' | 'pipelines'

export function CodeWorkspace() {
  const { arrangementId, panelSizes, collapsed, focusMode, showPicker, setPanelSize, togglePanel } = useLayoutStore()
  const { root } = useProjectStore()
  const [showFirstRun, setShowFirstRun] = useState(false)

  useEffect(() => {
    if (!root) {
      const layoutSettings = localStorage.getItem('codexa-layout-shown')
      if (!layoutSettings) {
        setShowFirstRun(true)
        localStorage.setItem('codexa-layout-shown', '1')
      }
    }
  }, [root])

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey && e.key === 'l') {
        e.preventDefault()
        useLayoutStore.getState().togglePicker()
      }
      if (e.key === 'F11') {
        e.preventDefault()
        useLayoutStore.getState().toggleFocusMode()
      }
      if (e.key === 'Escape' && (showFirstRun || useLayoutStore.getState().showPicker)) {
        setShowFirstRun(false)
        useLayoutStore.getState().setPicker(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showFirstRun])

  if (showFirstRun || showPicker) {
    return <LayoutPicker onChoose={() => { setShowFirstRun(false); useLayoutStore.getState().setPicker(false) }} />
  }

  const arrangement = (ARRANGEMENTS[arrangementId] ?? ARRANGEMENTS.sidekick) as Arrangement

  if (focusMode) {
    return (
      <div className="code-workspace focus-mode">
        <div className="cw-focus-editor">
          <EditorPane />
        </div>
        <div className="cw-focus-terminal">
          <TerminalPanel />
        </div>
        <div className="cw-focus-agent">
          <AgentPanel />
        </div>
        <StatusBar />
      </div>
    )
  }

  const positions: Position[] = ['left', 'center', 'right']

  return (
    <div className="code-workspace">
      <div className="cw-main">
        {positions.map((pos) => {
          const panelId = arrangement.positions[pos]
          const Component = PANEL_COMPONENTS[panelId]
          const sizeKey = panelId === 'files' ? 'files' : panelId === 'agent' ? 'agent' : panelId === 'inspector' ? 'inspector' : panelId === 'pipeline' ? 'pipeline' : 'terminal'
          const width = panelSizes[sizeKey as keyof typeof panelSizes]
          const isCollapsed = collapsed[sizeKey as keyof typeof collapsed]
          const isCenter = pos === 'center'

          if (isCollapsed) {
            return (
              <div key={pos} className={`cw-panel-collapsed cw-${pos}`}>
                <button
                  className="cw-expand-btn"
                  onClick={() => togglePanel(panelId === 'files' ? 'files' : panelId === 'agent' ? 'agent' : panelId === 'inspector' ? 'inspector' : panelId === 'pipeline' ? 'pipeline' : 'terminal')}
                  title={`Show ${panelId}`}
                  aria-label={`Expand ${panelId} panel`}
                >
                  {COLLAPSE_ICONS[panelId]}
                </button>
              </div>
            )
          }

          return (
            <div
              key={pos}
              className={`cw-panel cw-${pos} cw-${panelId} ${isCenter ? 'cw-panel-center' : ''}`}
              style={isCenter ? undefined : { width: `${width}px`, flexShrink: 0 }}
            >
              <div className="cw-panel-content">
                {isCenter && panelId === 'editor' ? (
                  <>
                    <Component />
                    <div className="cw-terminal-section">
                      <TerminalPanel />
                    </div>
                  </>
                ) : (
                  <Component />
                )}
              </div>
              {!isCenter && (
                <ResizeHandle
                  panelId={panelId}
                  onResize={(newWidth) => setPanelSize(
                    panelId === 'files' ? 'files' : panelId === 'agent' ? 'agent' : panelId === 'inspector' ? 'inspector' : panelId === 'pipeline' ? 'pipeline' : 'terminal',
                    newWidth
                  )}
                  minWidth={PANEL_MIN_WIDTH[panelId]}
                />
              )}
            </div>
          )
        })}
      </div>
      <StatusBar />
    </div>
  )
}

function ResizeHandle({ panelId: _panelId, onResize, minWidth }: {
  panelId: PanelId
  onResize: (width: number) => void
  minWidth: number
}) {
  const startX = useRef(0)
  const startWidth = useRef(0)
  const dragging = useRef(false)

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    dragging.current = true
    startX.current = e.clientX
    const el = (e.target as HTMLElement).parentElement
    startWidth.current = el ? el.offsetWidth : 0
    e.preventDefault()
  }, [])

  useEffect(() => {
    function onMouseMove(e: MouseEvent) {
      if (!dragging.current) return
      const delta = e.clientX - startX.current
      onResize(Math.max(minWidth, startWidth.current + delta))
    }
    function onMouseUp() { dragging.current = false }
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
    return () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
    }
  }, [onResize, minWidth])

  return <div className="cw-resize-handle" onMouseDown={onMouseDown} />
}

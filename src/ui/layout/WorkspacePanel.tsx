import React from 'react'
import { useUIStore } from '../../store/uiStore'
import { EditorWorkspace } from './EditorWorkspace'
import { BrowserAgentPanel } from '../browser/BrowserAgentPanel'
import { DesktopControlOverlay } from '../desktop/DesktopControlOverlay'

/** Mount only the active workspace to avoid webview / desktop capture idle CPU cost. */
export const WorkspacePanel: React.FC = () => {
  const workspaceView = useUIStore((s) => s.workspaceView)
  const isBrowserRunning = useUIStore((s) => s.isBrowserRunning)
  const isDesktopRunning = useUIStore((s) => s.isDesktopRunning)

  const showBrowser = workspaceView === 'browser' || isBrowserRunning
  const showDesktop = workspaceView === 'desktop' || isDesktopRunning

  return (
    <div className="flex-1 min-w-0 flex flex-col overflow-hidden relative bg-black">
      {workspaceView === 'editor' && <EditorWorkspace />}
      {showBrowser && <BrowserAgentPanel />}
      {showDesktop && <DesktopControlOverlay />}
    </div>
  )
}

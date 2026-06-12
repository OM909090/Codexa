import React from 'react'
import { useEditorStore } from '../../store/editorStore'
import { useUIStore } from '../../store/uiStore'
import { FileExplorer } from '../sidebar/FileExplorer'
import { EditorTabs } from '../editor/EditorTabs'
import { Breadcrumbs } from '../editor/Breadcrumbs'
import { EditorPane } from '../editor/EditorPane'
import { EmptyState } from '../editor/EmptyState'
import { TerminalPanel } from '../terminal/TerminalPanel'

export const EditorWorkspace: React.FC = () => {
  const activeFilePath = useEditorStore((s) => s.activeFilePath)
  const projectRoot = useUIStore((s) => s.projectRoot)
  const isTerminalOpen = useUIStore((s) => s.isTerminalOpen)

  return (
    <div className="flex flex-col flex-1 min-h-0 bg-black relative">
      <div className="flex flex-1 min-h-0">
        <div className="w-[240px] shrink-0 border-r border-[var(--border-default)] overflow-hidden bg-[var(--bg-sidebar)]">
          <FileExplorer />
        </div>

        <div className="flex-1 flex flex-col min-w-0">
          <div
            className="flex items-center h-[var(--tab-h)] border-b border-[var(--border-default)] bg-[var(--bg-crust)] shrink-0 overflow-hidden"
          >
            <EditorTabs />
          </div>
          <Breadcrumbs />
          <div className="flex-1 min-h-0">
            {activeFilePath ? <EditorPane /> : <EmptyState />}
          </div>
        </div>
      </div>

      {isTerminalOpen && (
        <div className="h-44 shrink-0 border-t border-[var(--border-default)]">
          <TerminalPanel />
        </div>
      )}

      {!projectRoot && (
        <div className="absolute bottom-8 right-4 text-[10px] text-[var(--text-faint)] pointer-events-none">
          Open a folder to browse project files
        </div>
      )}
    </div>
  )
}

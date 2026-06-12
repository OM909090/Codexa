import React from 'react'
import { useEditorStore } from '../../store/editorStore'
import { XIcon } from '../icons/Icons'

export const EditorTabs: React.FC = () => {
  const openFiles = useEditorStore((s) => s.openFiles)
  const activeFilePath = useEditorStore((s) => s.activeFilePath)
  const setActiveFile = useEditorStore((s) => s.setActiveFile)
  const closeFile = useEditorStore((s) => s.closeFile)

  if (openFiles.length === 0) return null

  return (
    <div className="flex items-center h-full bg-[var(--bg-main)] overflow-x-auto">
      {openFiles.map((file) => {
        const isActive = file.path === activeFilePath
        return (
          <div
            key={file.path}
            className={`group flex items-center gap-1.5 h-full px-3 cursor-pointer text-[12px] whitespace-nowrap border-r border-[var(--border-subtle)] transition-colors ${
              isActive
                ? 'bg-[var(--bg-base)] text-white border-t-2 border-t-white'
                : 'text-[var(--text-muted)] hover:text-white hover:bg-[var(--bg-hover)] bg-[var(--bg-crust)]'
            }`}
            onClick={() => setActiveFile(file.path)}
          >
            {file.isDirty && (
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-yellow)] flex-shrink-0" />
            )}
            <span className="truncate max-w-[200px]">{file.name}</span>
            <button
              className="w-4 h-4 flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] opacity-0 group-hover:opacity-100"
              onClick={(e) => { e.stopPropagation(); closeFile(file.path) }}
            >
              <XIcon size={10} />
            </button>
          </div>
        )
      })}
    </div>
  )
}

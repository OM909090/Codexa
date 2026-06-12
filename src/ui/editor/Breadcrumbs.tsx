import React from 'react'
import { useEditorStore } from '../../store/editorStore'
import { useUIStore } from '../../store/uiStore'

export const Breadcrumbs: React.FC = () => {
  const activeFilePath = useEditorStore((s) => s.activeFilePath)
  const projectRoot = useUIStore((s) => s.projectRoot)

  if (!activeFilePath) return null

  const relative = projectRoot && activeFilePath.startsWith(projectRoot)
    ? activeFilePath.slice(projectRoot.length).replace(/^[/\\]/, '')
    : activeFilePath

  const parts = relative.split(/[/\\]/).filter(Boolean)

  return (
    <div className="flex items-center h-6 px-3 gap-1 text-[11px] text-[var(--text-muted)] border-b border-[var(--border-subtle)] bg-[var(--bg-mantle)] shrink-0 overflow-x-auto scroll-hover">
      {parts.map((part, i) => (
        <React.Fragment key={`${part}-${i}`}>
          {i > 0 && <span className="text-[var(--text-faint)]">›</span>}
          <span className={i === parts.length - 1 ? 'text-white' : 'hover:text-white cursor-default'}>
            {part}
          </span>
        </React.Fragment>
      ))}
    </div>
  )
}

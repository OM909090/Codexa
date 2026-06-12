import React, { useEffect, useState } from 'react'
import { AppIcon, FolderIcon, SettingsIcon, TerminalIcon } from '../icons/Icons'
import { useUIStore } from '../../store/uiStore'
import { useEditorStore } from '../../store/editorStore'

interface TitleBarProps {
  projectName: string | null
  onOpenSettings: () => void
  onOpenTerminal: () => void
  onOpenFolder: () => void
}

export const TitleBar: React.FC<TitleBarProps> = ({
  projectName,
  onOpenSettings,
  onOpenTerminal,
  onOpenFolder,
}) => {
  const [now, setNow] = useState(() => formatTime(new Date()))
  const workspaceView = useUIStore((s) => s.workspaceView)
  const activeFilePath = useEditorStore((s) => s.activeFilePath)

  useEffect(() => {
    const id = setInterval(() => setNow(formatTime(new Date())), 30_000)
    return () => clearInterval(id)
  }, [])

  const centerLabel =
    workspaceView === 'browser'
      ? 'Browser'
      : workspaceView === 'desktop'
        ? 'Desktop'
        : activeFilePath
          ? activeFilePath.split(/[/\\]/).pop()
          : projectName ?? 'Antigravity'

  return (
    <div
      className="flex items-center bg-[var(--bg-crust)] border-b border-[var(--border-subtle)] px-3 gap-2 select-none"
      style={{ height: 'var(--titlebar-h)', WebkitAppRegion: 'drag' } as React.CSSProperties}
    >
      <div className="flex items-center gap-2 min-w-0" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        <AppIcon size={14} />
        <span className="text-[11px] font-medium text-white truncate max-w-[140px]">
          {projectName ?? 'Antigravity'}
        </span>
      </div>

      <div className="flex-1 flex justify-center min-w-0">
        <span className="text-[11px] text-[var(--text-muted)] truncate max-w-md">{centerLabel}</span>
      </div>

      <div className="flex items-center gap-0.5" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
        <TitleBarButton icon={<FolderIcon size={13} />} title="Open folder" onClick={onOpenFolder} />
        <TitleBarButton icon={<TerminalIcon size={13} />} title="Terminal" onClick={onOpenTerminal} />
        <TitleBarButton icon={<SettingsIcon size={13} />} title="Settings" onClick={onOpenSettings} />
        <span className="text-[10px] text-[var(--text-faint)] font-mono tabular-nums ml-2 w-10 text-right">
          {now}
        </span>
      </div>
    </div>
  )
}

const TitleBarButton: React.FC<{ icon: React.ReactNode; title: string; onClick: () => void }> = ({
  icon,
  title,
  onClick,
}) => (
  <button
    type="button"
    className="w-7 h-7 flex items-center justify-center text-[var(--text-muted)] hover:text-white hover:bg-[var(--bg-hover)] rounded-md transition-colors"
    title={title}
    onClick={onClick}
  >
    {icon}
  </button>
)

function formatTime(d: Date): string {
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
}

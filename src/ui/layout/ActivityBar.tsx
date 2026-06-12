import React from 'react'
import { useUIStore, type WorkspaceView } from '../../store/uiStore'
import {
  AppIcon,
  ChromeIcon,
  FolderIcon,
  SettingsIcon,
  TerminalIcon,
} from '../icons/Icons'

type ActivityId = 'agent' | WorkspaceView | 'terminal' | 'settings'

interface ActivityBarProps {
  onOpenFolder: () => void
}

export const ActivityBar: React.FC<ActivityBarProps> = ({ onOpenFolder }) => {
  const workspaceView = useUIStore((s) => s.workspaceView)
  const setWorkspaceView = useUIStore((s) => s.setWorkspaceView)
  const toggleTerminal = useUIStore((s) => s.toggleTerminal)
  const isTerminalOpen = useUIStore((s) => s.isTerminalOpen)
  const setSettingsOpen = useUIStore((s) => s.setSettingsOpen)

  const items: { id: ActivityId; title: string; icon: React.ReactNode; active?: boolean }[] = [
    {
      id: 'agent',
      title: 'Agent',
      icon: <AppIcon size={16} />,
      active: true,
    },
    {
      id: 'editor',
      title: 'Editor',
      icon: <FolderIcon size={15} />,
      active: workspaceView === 'editor',
    },
    {
      id: 'browser',
      title: 'Browser',
      icon: <ChromeIcon size={15} />,
      active: workspaceView === 'browser',
    },
    {
      id: 'desktop',
      title: 'Desktop',
      icon: (
        <svg width={15} height={15} viewBox="0 0 16 16" fill="none" aria-hidden>
          <rect x="1.5" y="2.5" width="13" height="9" rx="1" stroke="currentColor" strokeWidth="1.2" />
          <path d="M5 14h6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      ),
      active: workspaceView === 'desktop',
    },
  ]

  const handleClick = (id: ActivityId) => {
    if (id === 'agent') return
    if (id === 'terminal') {
      toggleTerminal()
      return
    }
    if (id === 'settings') {
      setSettingsOpen(true)
      return
    }
    if (id === 'editor') {
      setWorkspaceView('editor')
      return
    }
    setWorkspaceView(id)
  }

  return (
    <div className="flex flex-col items-center py-2 gap-0.5 h-full bg-[var(--bg-crust)] border-r border-[var(--border-subtle)] shrink-0 select-none">
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          title={item.title}
          onClick={() => handleClick(item.id)}
          className={`relative w-9 h-9 flex items-center justify-center rounded-lg transition-colors ${
            item.active
              ? 'text-white bg-[var(--bg-surface0)]'
              : 'text-[var(--text-muted)] hover:text-white hover:bg-[var(--bg-hover)]'
          }`}
        >
          {item.active && (
            <span className="absolute left-0 top-1/2 -translate-y-1/2 w-[2px] h-4 bg-white rounded-r" />
          )}
          {item.icon}
        </button>
      ))}

      <div className="flex-1" />

      <button
        type="button"
        title="Open folder"
        onClick={onOpenFolder}
        className="w-9 h-9 flex items-center justify-center rounded-lg text-[var(--text-muted)] hover:text-white hover:bg-[var(--bg-hover)] transition-colors"
      >
        <FolderIcon size={15} />
      </button>
      <button
        type="button"
        title="Terminal"
        onClick={() => handleClick('terminal')}
        className={`w-9 h-9 flex items-center justify-center rounded-lg transition-colors ${
          isTerminalOpen
            ? 'text-white bg-[var(--bg-surface0)]'
            : 'text-[var(--text-muted)] hover:text-white hover:bg-[var(--bg-hover)]'
        }`}
      >
        <TerminalIcon size={15} />
      </button>
      <button
        type="button"
        title="Settings"
        onClick={() => handleClick('settings')}
        className="w-9 h-9 flex items-center justify-center rounded-lg text-[var(--text-muted)] hover:text-white hover:bg-[var(--bg-hover)] transition-colors mb-1"
      >
        <SettingsIcon size={15} />
      </button>
    </div>
  )
}

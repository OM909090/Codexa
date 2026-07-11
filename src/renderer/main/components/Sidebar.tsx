import { useMemo } from 'react'
import { motion } from 'framer-motion'
import {
  Sparkles,
  Code2,
  Send,
  MessageCircle,
  Settings as SettingsIcon,
  Plus,
  Search,
  ChevronLeft,
  ChevronRight,
  HelpCircle,
  PanelTop,
  Globe,
  Network,
  Blocks,
  Boxes
} from 'lucide-react'
import type { SessionEntry } from '@shared/ipc'
import { WORKSPACE_ACCENT, type ViewId } from '../lib/routes'
import { formatRelativeTime, timeGroup } from '../lib/format'
import { SPRING_SNAPPY } from '../lib/motion'
import { Tooltip } from './Tooltip'
import './Sidebar.css'

interface SidebarProps {
  view: ViewId
  collapsed: boolean
  sessions: SessionEntry[]
  activeSessionId?: string | null
  onNavigate: (v: ViewId) => void
  onToggleCollapse: () => void
  onNewTask: () => void
  onOpenSearch: () => void
  onRestoreSession: (id: string) => void
  onOpenIsland: () => void
}

const WORKSPACES: { id: ViewId; icon: typeof Sparkles; label: string; accent: string; shortcut: string }[] = [
  { id: 'dashboard', icon: Sparkles, label: 'Assistant', accent: WORKSPACE_ACCENT.assistant, shortcut: '⌘1' },
  { id: 'code', icon: Code2, label: 'Code', accent: WORKSPACE_ACCENT.code, shortcut: '⌘2' },
  { id: 'telegram', icon: Send, label: 'Telegram', accent: WORKSPACE_ACCENT.telegram, shortcut: '⌘4' },
  { id: 'whatsapp', icon: MessageCircle, label: 'WhatsApp', accent: WORKSPACE_ACCENT.whatsapp, shortcut: '⌘5' }
]

const GROUP_ORDER = ['Today', 'Yesterday', 'Last 7 days', 'Older'] as const

export function Sidebar({
  view,
  collapsed,
  sessions,
  activeSessionId,
  onNavigate,
  onToggleCollapse,
  onNewTask,
  onOpenSearch,
  onRestoreSession,
  onOpenIsland
}: SidebarProps) {
  const grouped = useMemo(() => {
    const map = new Map<string, SessionEntry[]>()
    for (const s of [...sessions].sort((a, b) => b.createdAt - a.createdAt)) {
      const g = timeGroup(s.createdAt)
      const arr = map.get(g) ?? []
      arr.push(s)
      map.set(g, arr)
    }
    return map
  }, [sessions])

  return (
    <nav className={`cdx-sidebar ${collapsed ? 'collapsed' : ''}`} aria-label="Primary navigation">
      <div className="cdx-sidebar__top">
        <div className="cdx-sidebar__brand">
          <span className="cdx-sidebar__logo">
            <Sparkles size={16} />
          </span>
          <span className="cdx-sidebar__brand-text">Codexa</span>
          <button
            className="cdx-sidebar__collapse"
            onClick={onToggleCollapse}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
          </button>
        </div>

        <Tooltip label="New task" shortcut="⌘N" side="right">
          <motion.button
            className="cdx-sidebar__new"
            whileHover={{ scale: 1.015 }}
            whileTap={{ scale: 0.985 }}
            transition={SPRING_SNAPPY}
            onClick={onNewTask}
          >
            <Plus size={15} />
            <span className="cdx-sidebar__label">New Task</span>
            <kbd className="cdx-sidebar__kbd">⌘N</kbd>
          </motion.button>
        </Tooltip>

        <Tooltip label="Search" shortcut="⌘K" side="right">
          <button className="cdx-sidebar__search" onClick={onOpenSearch}>
            <Search size={14} />
            <span className="cdx-sidebar__label">Search</span>
            <kbd className="cdx-sidebar__kbd">⌘K</kbd>
          </button>
        </Tooltip>

        <div className="cdx-sidebar__switcher" role="tablist" aria-label="Workspaces">
          {WORKSPACES.map((ws) => {
            const Icon = ws.icon
            const active = view === ws.id
            return (
              <Tooltip key={ws.id} label={ws.label} shortcut={ws.shortcut} side="right">
                <button
                  role="tab"
                  aria-selected={active}
                  className={`cdx-ws-tab ${active ? 'active' : ''}`}
                  style={{ ['--ws-color' as string]: ws.accent }}
                  onClick={() => onNavigate(ws.id)}
                >
                  <span className="cdx-ws-tab__icon">
                    <Icon size={15} />
                  </span>
                  <span className="cdx-sidebar__label">{ws.label}</span>
                </button>
              </Tooltip>
            )
          })}
        </div>
      </div>

      <div className="cdx-sidebar__scroll">
        {sessions.length === 0 ? (
          <p className="cdx-sidebar__empty cdx-sidebar__label">No sessions yet</p>
        ) : (
          GROUP_ORDER.map((g) => {
            const items = grouped.get(g)
            if (!items || items.length === 0) return null
            return (
              <div key={g} className="cdx-sess-group">
                <div className="cdx-sess-group__label cdx-sidebar__label">{g}</div>
                {items.map((s) => {
                  const active = s.id === activeSessionId
                  return (
                    <motion.button
                      key={s.id}
                      className={`cdx-sess ${active ? 'selected' : ''}`}
                      style={{ ['--ws-color' as string]: WORKSPACE_ACCENT[s.workspace] }}
                      whileHover={{ x: 2 }}
                      transition={SPRING_SNAPPY}
                      onClick={() => onRestoreSession(s.id)}
                      title={s.title}
                    >
                      <span className="cdx-sess__dot" />
                      <span className="cdx-sess__title cdx-sidebar__label">{s.title}</span>
                      <span className="cdx-sess__time cdx-sidebar__label">{formatRelativeTime(s.createdAt)}</span>
                    </motion.button>
                  )
                })}
              </div>
            )
          })
        )}
      </div>

      <div className="cdx-sidebar__bottom">
        <button
          className={`cdx-nav-row ${view === 'browser' ? 'selected' : ''}`}
          onClick={() => onNavigate('browser')}
        >
          <Globe size={14} />
          <span className="cdx-sidebar__label">Browser</span>
          <kbd className="cdx-sidebar__kbd">⌘3</kbd>
        </button>
        <button
          className={`cdx-nav-row ${view === 'knowledge' ? 'selected' : ''}`}
          onClick={() => onNavigate('knowledge')}
        >
          <Network size={14} />
          <span className="cdx-sidebar__label">Knowledge</span>
          <kbd className="cdx-sidebar__kbd">⌘6</kbd>
        </button>
        <button
          className={`cdx-nav-row ${view === 'orchestrator' ? 'selected' : ''}`}
          onClick={() => onNavigate('orchestrator')}
        >
          <Boxes size={14} />
          <span className="cdx-sidebar__label">Swarm</span>
          <kbd className="cdx-sidebar__kbd">⌘7</kbd>
        </button>
        <button
          className={`cdx-nav-row ${view === 'marketplace' ? 'selected' : ''}`}
          onClick={() => onNavigate('marketplace')}
        >
          <Blocks size={14} />
          <span className="cdx-sidebar__label">Marketplace</span>
        </button>
        <button className="cdx-nav-row" onClick={onOpenIsland}>
          <PanelTop size={14} />
          <span className="cdx-sidebar__label">Island</span>
        </button>
        <button
          className={`cdx-nav-row ${view === 'settings' ? 'selected' : ''}`}
          onClick={() => onNavigate('settings')}
        >
          <SettingsIcon size={14} />
          <span className="cdx-sidebar__label">Settings</span>
          <kbd className="cdx-sidebar__kbd">⌘,</kbd>
        </button>
        <button className="cdx-nav-row" onClick={onOpenSearch}>
          <HelpCircle size={14} />
          <span className="cdx-sidebar__label">Help</span>
        </button>
      </div>
    </nav>
  )
}

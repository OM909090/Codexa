import { useMemo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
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
  Activity,
  Trash2
} from 'lucide-react'
import {
  AssistantIcon,
  CodeIcon,
  CodexaMark,
  TelegramIcon,
  WhatsAppIcon,
} from './WorkspaceIcons'
import type { SessionEntry } from '@shared/ipc'
import type { ChannelHealth, WorkspaceId } from '@shared/types'
import { WORKSPACE_ACCENT, type ViewId } from '../lib/routes'
import { formatRelativeTime, timeGroup } from '../lib/format'
import { SPRING_SNAPPY, SPRING_SMOOTH } from '../lib/motion'
import { useChannelHealth } from '../hooks/useChannelHealth'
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
  onDeleteSession?: (id: string) => void
  onOpenIsland: () => void
}

/** Short workspace tag shown on each session row (which workspace it belongs to). */
const WORKSPACE_LABEL: Record<WorkspaceId, string> = {
  assistant: 'Assistant',
  code: 'Code',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp'
}

interface WsTab {
  id: ViewId
  icon: (props: { size?: number; className?: string }) => React.ReactElement
  label: string
  accent: string
  shortcut?: string
}

/** Primary agent workspaces (each is a full agent surface with its own chat). */
const PRIMARY_WORKSPACES: WsTab[] = [
  { id: 'dashboard', icon: AssistantIcon, label: 'Assistant', accent: WORKSPACE_ACCENT.assistant, shortcut: '⌘1' },
  { id: 'code', icon: CodeIcon, label: 'Code', accent: WORKSPACE_ACCENT.code, shortcut: '⌘2' }
]

/** Messaging-channel workspaces (carry a live connection-health dot). */
const CHANNELS: WsTab[] = [
  { id: 'telegram', icon: TelegramIcon, label: 'Telegram', accent: WORKSPACE_ACCENT.telegram, shortcut: '⌘4' },
  { id: 'whatsapp', icon: WhatsAppIcon, label: 'WhatsApp', accent: WORKSPACE_ACCENT.whatsapp, shortcut: '⌘5' }
]

/** The switcher, grouped so the rail reads as Workspaces vs. Channels. */
const NAV_GROUPS: { label: string; items: WsTab[] }[] = [
  { label: 'Workspaces', items: PRIMARY_WORKSPACES },
  { label: 'Channels', items: CHANNELS }
]

const GROUP_ORDER = ['Today', 'Yesterday', 'Last 7 days', 'Older'] as const

/** Workspace tabs that map 1:1 to a long-lived channel (gets a live health dot). */
const TAB_CHANNEL: Partial<Record<ViewId, ChannelHealth['channel']>> = {
  telegram: 'telegram',
  whatsapp: 'whatsapp'
}

/** Short human label for a channel-health status (dot tooltip). */
const HEALTH_LABEL: Record<ChannelHealth['status'], string> = {
  connected: 'connected',
  degraded: 'degraded',
  disconnected: 'disconnected',
  retrying: 'reconnecting'
}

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
  onDeleteSession,
  onOpenIsland
}: SidebarProps) {
  // Live per-channel liveness (voice/telegram/whatsapp) for the status dots.
  const channelHealth = useChannelHealth()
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
    <motion.nav
      className={`cdx-sidebar ${collapsed ? 'collapsed' : ''}`}
      aria-label="Primary navigation"
      layout
      transition={SPRING_SMOOTH}
    >
      <div className="cdx-sidebar__top">
        <div className="cdx-sidebar__brand">
          <motion.span
            className="cdx-sidebar__logo"
            whileHover={{ scale: 1.08, rotate: 6 }}
            whileTap={{ scale: 0.94 }}
            transition={SPRING_SNAPPY}
          >
            <CodexaMark size={17} />
          </motion.span>
          <span className="cdx-sidebar__brand-text">Codexa</span>
          <motion.button
            className="cdx-sidebar__collapse"
            whileHover={{ scale: 1.1, backgroundColor: 'rgba(255, 255, 255, 0.08)' }}
            whileTap={{ scale: 0.92 }}
            transition={SPRING_SNAPPY}
            onClick={onToggleCollapse}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
          </motion.button>
        </div>

        <Tooltip label="New task" shortcut="⌘N" side="right">
          <motion.button
            className="cdx-sidebar__new"
            whileHover={{ scale: 1.02, y: -1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
            onClick={onNewTask}
          >
            <span className="cdx-sidebar__new-icon">
              <Plus size={15} />
            </span>
            <span className="cdx-sidebar__label">New Task</span>
            <kbd className="cdx-sidebar__kbd">⌘N</kbd>
          </motion.button>
        </Tooltip>

        <Tooltip label="Search" shortcut="⌘K" side="right">
          <motion.button
            className="cdx-sidebar__search"
            whileHover={{ scale: 1.015 }}
            whileTap={{ scale: 0.985 }}
            transition={SPRING_SNAPPY}
            onClick={onOpenSearch}
          >
            <span className="cdx-sidebar__search-icon">
              <Search size={14} />
            </span>
            <span className="cdx-sidebar__label">Search or jump to...</span>
            <kbd className="cdx-sidebar__kbd">⌘K</kbd>
          </motion.button>
        </Tooltip>

        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="cdx-sidebar__navgroup">
            <span className="cdx-sidebar__group cdx-sidebar__label">{group.label}</span>
            <div className="cdx-sidebar__switcher" role="tablist" aria-label={group.label}>
              {group.items.map((ws) => {
                const Icon = ws.icon
                const active = view === ws.id
                const channel = TAB_CHANNEL[ws.id]
                const status = channel ? channelHealth[channel]?.status : undefined
                return (
                  <Tooltip key={ws.id} label={ws.label} shortcut={ws.shortcut} side="right">
                    <motion.button
                      role="tab"
                      aria-selected={active}
                      className={`cdx-ws-tab ${active ? 'active' : ''}`}
                      style={{ ['--ws-color' as string]: ws.accent }}
                      onClick={() => onNavigate(ws.id)}
                      whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.06 : 1 }}
                      whileTap={{ scale: 0.98 }}
                      transition={SPRING_SNAPPY}
                    >
                      <span className="cdx-ws-tab__icon">
                        <Icon size={14} />
                        {/* Live channel-health dot (telegram/whatsapp) */}
                        {status && (
                          <span
                            className={`cdx-ws-tab__health cdx-ws-tab__health--${status}`}
                            title={`${ws.label}: ${HEALTH_LABEL[status]}`}
                            aria-hidden
                          />
                        )}
                      </span>
                      <span className="cdx-sidebar__label">{ws.label}</span>
                      {ws.shortcut && <kbd className="cdx-sidebar__kbd">{ws.shortcut}</kbd>}
                    </motion.button>
                  </Tooltip>
                )
              })}
            </div>
          </div>
        ))}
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
                <AnimatePresence initial={false}>
                  {items.map((s) => {
                    const active = s.id === activeSessionId
                    return (
                      <motion.div
                        key={s.id}
                        className={`cdx-sess ${active ? 'selected' : ''}`}
                        style={{ ['--ws-color' as string]: WORKSPACE_ACCENT[s.workspace] }}
                        whileHover={{ x: collapsed ? 0 : 3 }}
                        transition={SPRING_SNAPPY}
                        layout="position"
                      >
                        <button
                          className="cdx-sess__open"
                          onClick={() => onRestoreSession(s.id)}
                          title={s.title}
                        >
                          <span className="cdx-sess__dot" />
                          <span className="cdx-sess__title cdx-sidebar__label">{s.title}</span>
                          <span className="cdx-sess__tag cdx-sidebar__label">{WORKSPACE_LABEL[s.workspace]}</span>
                          <span className="cdx-sess__time cdx-sidebar__label">{formatRelativeTime(s.createdAt)}</span>
                        </button>
                        {onDeleteSession && (
                          <motion.button
                            className="cdx-sess__del cdx-sidebar__label"
                            whileHover={{ scale: 1.15 }}
                            whileTap={{ scale: 0.9 }}
                            onClick={(e) => {
                              e.stopPropagation()
                              onDeleteSession(s.id)
                            }}
                            aria-label={`Delete session: ${s.title}`}
                            title="Delete session"
                          >
                            <Trash2 size={12} />
                          </motion.button>
                        )}
                      </motion.div>
                    )
                  })}
                </AnimatePresence>
              </div>
            )
          })
        )}
      </div>

      <div className="cdx-sidebar__bottom">
        <Tooltip label="Browser" shortcut="⌘3" side="right">
          <motion.button
            className={`cdx-nav-row ${view === 'browser' ? 'selected' : ''}`}
            onClick={() => onNavigate('browser')}
            whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.05 : 1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
          >
            <span className="cdx-nav-row__icon">
              <Globe size={14} />
            </span>
            <span className="cdx-sidebar__label">Browser</span>
            <kbd className="cdx-sidebar__kbd">⌘3</kbd>
          </motion.button>
        </Tooltip>

        <Tooltip label="Knowledge" shortcut="⌘6" side="right">
          <motion.button
            className={`cdx-nav-row ${view === 'knowledge' ? 'selected' : ''}`}
            onClick={() => onNavigate('knowledge')}
            whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.05 : 1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
          >
            <span className="cdx-nav-row__icon">
              <Network size={14} />
            </span>
            <span className="cdx-sidebar__label">Knowledge</span>
            <kbd className="cdx-sidebar__kbd">⌘6</kbd>
          </motion.button>
        </Tooltip>

        <Tooltip label="Marketplace" side="right">
          <motion.button
            className={`cdx-nav-row ${view === 'marketplace' ? 'selected' : ''}`}
            onClick={() => onNavigate('marketplace')}
            whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.05 : 1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
          >
            <span className="cdx-nav-row__icon">
              <Blocks size={14} />
            </span>
            <span className="cdx-sidebar__label">Marketplace</span>
          </motion.button>
        </Tooltip>

        <Tooltip label="Control Room" side="right">
          <motion.button
            className={`cdx-nav-row ${view === 'controlroom' ? 'selected' : ''}`}
            onClick={() => onNavigate('controlroom')}
            whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.05 : 1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
          >
            <span className="cdx-nav-row__icon">
              <Activity size={14} />
            </span>
            <span className="cdx-sidebar__label">Control Room</span>
          </motion.button>
        </Tooltip>

        <Tooltip label="Island" side="right">
          <motion.button
            className="cdx-nav-row"
            onClick={onOpenIsland}
            whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.05 : 1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
          >
            <span className="cdx-nav-row__icon">
              <PanelTop size={14} />
            </span>
            <span className="cdx-sidebar__label">Island</span>
          </motion.button>
        </Tooltip>

        <Tooltip label="Settings" shortcut="⌘," side="right">
          <motion.button
            className={`cdx-nav-row ${view === 'settings' ? 'selected' : ''}`}
            onClick={() => onNavigate('settings')}
            whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.05 : 1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
          >
            <span className="cdx-nav-row__icon">
              <SettingsIcon size={14} />
            </span>
            <span className="cdx-sidebar__label">Settings</span>
            <kbd className="cdx-sidebar__kbd">⌘,</kbd>
          </motion.button>
        </Tooltip>

        <Tooltip label="Help" side="right">
          <motion.button
            className="cdx-nav-row"
            onClick={onOpenSearch}
            whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.05 : 1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
          >
            <span className="cdx-nav-row__icon">
              <HelpCircle size={14} />
            </span>
            <span className="cdx-sidebar__label">Help</span>
          </motion.button>
        </Tooltip>
      </div>
    </motion.nav>
  )
}

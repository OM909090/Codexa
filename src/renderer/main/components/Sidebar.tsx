import { useEffect, useMemo, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Settings as SettingsIcon,
  Plus,
  ChevronLeft,
  ChevronRight,
  HelpCircle,
  PanelTop,
  Network,
  Blocks,
  Activity,
  Trash2,
  Pin,
  Search,
  X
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
import {
  displayTitle,
  isArchived,
  isPinned,
  sortSessions,
  type SessionMeta
} from '../lib/sessionMeta'
import { matchesSessionQuery } from '../lib/sessionSearch'
import { formatShortcutById } from '../lib/shortcuts'
import './Sidebar.css'

interface SidebarProps {
  view: ViewId
  collapsed: boolean
  sessions: SessionEntry[]
  activeSessionId?: string | null
  /** Session pin/archive/rename metadata, owned by App (durable in the
   *  backend, schema v42 — localStorage is only the fallback). Already merged
   *  with the backend fields by App; this view only reads it. */
  sessionMeta?: SessionMeta
  onNavigate: (v: ViewId) => void
  onToggleCollapse: () => void
  onNewTask: () => void
  onOpenHelp: () => void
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
  { id: 'dashboard', icon: AssistantIcon, label: 'Assistant', accent: WORKSPACE_ACCENT.assistant, shortcut: formatShortcutById('dashboard') },
  { id: 'code', icon: CodeIcon, label: 'Code', accent: WORKSPACE_ACCENT.code, shortcut: formatShortcutById('code') }
]

/** Messaging-channel workspaces (carry a live connection-health dot). */
const CHANNELS: WsTab[] = [
  { id: 'telegram', icon: TelegramIcon, label: 'Telegram', accent: WORKSPACE_ACCENT.telegram, shortcut: formatShortcutById('telegram') },
  { id: 'whatsapp', icon: WhatsAppIcon, label: 'WhatsApp', accent: WORKSPACE_ACCENT.whatsapp, shortcut: formatShortcutById('whatsapp') }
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
  sessionMeta = {},
  onNavigate,
  onToggleCollapse,
  onNewTask,
  onOpenHelp,
  onRestoreSession,
  onDeleteSession,
  onOpenIsland
}: SidebarProps) {
  // Live per-channel liveness (voice/telegram/whatsapp) for the status dots.
  const channelHealth = useChannelHealth()

  // --- Responsive shell (<=1100px) -------------------------------------------
  // The sidebar has no auto-collapse: below 1100px it is shown as its 68px
  // collapsed rail (the `collapsed` class, applied via effectiveCollapsed
  // below) and the chevron reopens it as an overlay drawer instead of
  // toggling the app-level collapse state, so the toggle is never dead.
  const NARROW_QUERY = '(max-width: 1100px)'
  const [isNarrow, setIsNarrow] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(NARROW_QUERY).matches
  )
  const [drawerOpen, setDrawerOpen] = useState(false)
  const navRef = useRef<HTMLElement | null>(null)
  // Sidebar session search: title / workspace / date only (no message index
  // here — the Dashboard search covers message text). Archived sessions are
  // hidden unless the user opts in.
  const [sessQuery, setSessQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)

  useEffect(() => {
    const mq = window.matchMedia(NARROW_QUERY)
    const onChange = (): void => setIsNarrow(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  // Leaving narrow widths closes the drawer (the rail is in-flow again).
  useEffect(() => {
    if (!isNarrow) setDrawerOpen(false)
  }, [isNarrow])

  // Escape closes the drawer; opening it moves focus into the sidebar, traps
  // Tab inside the drawer, and restores focus to the trigger when closed.
  const prevDrawerFocusRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!drawerOpen) return
    prevDrawerFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = navRef.current
    root?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setDrawerOpen(false)
        return
      }
      if (e.key === 'Tab' && root) {
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        )
        if (focusables.length === 0) {
          e.preventDefault()
          root.focus()
          return
        }
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (!first || !last) return
        const active = document.activeElement as HTMLElement | null
        if (e.shiftKey) {
          if (!active || !root.contains(active) || active === first || active === root) {
            e.preventDefault()
            last.focus()
          }
        } else if (!active || !root.contains(active) || active === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      const prev = prevDrawerFocusRef.current
      prevDrawerFocusRef.current = null
      if (prev && prev.isConnected) {
        try { prev.focus() } catch { /* ignore */ }
      }
    }
  }, [drawerOpen])

  // Navigating away closes the drawer. (The Code auto-collapse / restore
  // used to live here; it now lives in App.tsx, the single owner of
  // `collapsed`, because child effects run before parent effects and the
  // split halves were order-dependent.)
  const prevViewRef = useRef<ViewId>(view)
  useEffect(() => {
    const prev = prevViewRef.current
    if (prev !== view) setDrawerOpen(false)
    prevViewRef.current = view
  }, [view])

  const effectiveCollapsed = collapsed || (isNarrow && !drawerOpen)
  const handleToggleCollapse = (): void => {
    if (isNarrow) {
      setDrawerOpen((v) => !v)
      return
    }
    onToggleCollapse()
  }
  // Navigating away closes the drawer (also covered by the view-change
  // effect above for navigation that does not go through this sidebar).
  const closeDrawer = (): void => setDrawerOpen(false)
  const handleNavigate = (v: ViewId): void => {
    closeDrawer()
    onNavigate(v)
  }
  const handleNewTask = (): void => {
    closeDrawer()
    onNewTask()
  }
  const handleOpenHelp = (): void => {
    closeDrawer()
    onOpenHelp()
  }
  const handleRestoreSession = (id: string): void => {
    closeDrawer()
    onRestoreSession(id)
  }
  const handleOpenIsland = (): void => {
    closeDrawer()
    onOpenIsland()
  }
  const archivedCount = useMemo(
    () => sessions.filter((s) => isArchived(s.id, sessionMeta)).length,
    [sessions, sessionMeta]
  )
  const grouped = useMemo(() => {
    const q = sessQuery.trim()
    const visible = sessions.filter(
      (s) =>
        (showArchived || !isArchived(s.id, sessionMeta)) &&
        (!q || matchesSessionQuery(s, q, sessionMeta))
    )
    const map = new Map<string, SessionEntry[]>()
    // Pinned first within each time group, then most recent.
    for (const s of sortSessions(visible, sessionMeta)) {
      const g = timeGroup(s.createdAt)
      const arr = map.get(g) ?? []
      arr.push(s)
      map.set(g, arr)
    }
    return map
  }, [sessions, sessQuery, sessionMeta, showArchived])

  return (
    <>
      {isNarrow && drawerOpen && (
        <div className="cdx-sidebar__backdrop" onClick={closeDrawer} aria-hidden="true" />
      )}
    <motion.nav
      ref={navRef}
      tabIndex={drawerOpen ? -1 : undefined}
      role={drawerOpen ? 'dialog' : undefined}
      aria-modal={drawerOpen ? true : undefined}
      className={`cdx-sidebar ${effectiveCollapsed ? 'collapsed' : ''}${drawerOpen ? ' cdx-sidebar--drawer' : ''}`}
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
          <div className="cdx-sidebar__brand-copy">
            <span className="cdx-sidebar__brand-text">Codexa</span>
            <span className="cdx-sidebar__brand-sub">Agent OS</span>
          </div>
          <motion.button
            className="cdx-sidebar__collapse"
            whileHover={{ scale: 1.1, backgroundColor: 'rgba(255, 255, 255, 0.08)' }}
            whileTap={{ scale: 0.92 }}
            transition={SPRING_SNAPPY}
            onClick={handleToggleCollapse}
            aria-label={
              isNarrow
                ? drawerOpen
                  ? 'Close sidebar'
                  : 'Open sidebar'
                : collapsed
                  ? 'Expand sidebar'
                  : 'Collapse sidebar'
            }
            aria-expanded={isNarrow ? drawerOpen : !collapsed}
          >
            {effectiveCollapsed ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
          </motion.button>
        </div>

        <Tooltip label="New task" shortcut={formatShortcutById('new-task')} side="right">
          <motion.button
            className="cdx-sidebar__new"
            whileHover={{ scale: 1.02, y: -1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
            onClick={handleNewTask}
          >
            <span className="cdx-sidebar__new-icon">
              <Plus size={15} />
            </span>
            <span className="cdx-sidebar__label">New Task</span>
            <kbd className="cdx-sidebar__kbd">{formatShortcutById('new-task')}</kbd>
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
                      onClick={() => handleNavigate(ws.id)}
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
        <div className="cdx-sidebar__sess-search">
          <Search size={13} className="cdx-sidebar__sess-search-icon" aria-hidden />
          <input
            className="cdx-sidebar__sess-search-input"
            placeholder="Search sessions…"
            value={sessQuery}
            onChange={(e) => setSessQuery(e.target.value)}
            aria-label="Search sessions in sidebar"
          />
          {sessQuery && (
            <button
              type="button"
              className="cdx-sidebar__sess-search-clear"
              onClick={() => setSessQuery('')}
              aria-label="Clear session search"
            >
              <X size={12} />
            </button>
          )}
        </div>
        {archivedCount > 0 && (
          <button
            type="button"
            className="cdx-sidebar__archived-toggle cdx-sidebar__label"
            onClick={() => setShowArchived((v) => !v)}
            aria-expanded={showArchived}
          >
            {showArchived ? 'Hide archived' : `Show archived (${archivedCount})`}
          </button>
        )}
        {sessions.length === 0 ? (
          <p className="cdx-sidebar__empty cdx-sidebar__label">No sessions yet</p>
        ) : grouped.size === 0 ? (
          <p className="cdx-sidebar__empty cdx-sidebar__label">
            {sessQuery.trim()
              ? `No sessions match “${sessQuery.trim()}”`
              : 'All sessions are archived'}
          </p>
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
                    const title = displayTitle(s, sessionMeta)
                    const pinned = isPinned(s.id, sessionMeta)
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
                          onClick={() => handleRestoreSession(s.id)}
                          title={title}
                          aria-current={active ? 'true' : undefined}
                        >
                          <span className="cdx-sess__dot" />
                          {pinned && <Pin size={11} className="cdx-sess__pin" aria-label="Pinned" />}
                          <span className="cdx-sess__title cdx-sidebar__label">{title}</span>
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
                            aria-label={`Delete session: ${title}`}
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
        <Tooltip label="Knowledge" shortcut={formatShortcutById('knowledge')} side="right">
          <motion.button
            className={`cdx-nav-row ${view === 'knowledge' ? 'selected' : ''}`}
            onClick={() => handleNavigate('knowledge')}
            whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.05 : 1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
          >
            <span className="cdx-nav-row__icon">
              <Network size={14} />
            </span>
            <span className="cdx-sidebar__label">Knowledge</span>
            <kbd className="cdx-sidebar__kbd">{formatShortcutById('knowledge')}</kbd>
          </motion.button>
        </Tooltip>

        <Tooltip label="Marketplace" side="right">
          <motion.button
            className={`cdx-nav-row ${view === 'marketplace' ? 'selected' : ''}`}
            onClick={() => handleNavigate('marketplace')}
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
            onClick={() => handleNavigate('controlroom')}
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
            onClick={handleOpenIsland}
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

        <Tooltip label="Settings" shortcut={formatShortcutById('settings')} side="right">
          <motion.button
            className={`cdx-nav-row ${view === 'settings' ? 'selected' : ''}`}
            onClick={() => handleNavigate('settings')}
            whileHover={{ x: collapsed ? 0 : 3, scale: collapsed ? 1.05 : 1 }}
            whileTap={{ scale: 0.98 }}
            transition={SPRING_SNAPPY}
          >
            <span className="cdx-nav-row__icon">
              <SettingsIcon size={14} />
            </span>
            <span className="cdx-sidebar__label">Settings</span>
            <kbd className="cdx-sidebar__kbd">{formatShortcutById('settings')}</kbd>
          </motion.button>
        </Tooltip>

        <Tooltip label="Help" side="right">
          <motion.button
            className="cdx-nav-row"
            onClick={handleOpenHelp}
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
    </>
  )
}

import { useCallback, useEffect, useMemo, useState, useRef, memo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Plus, Search, Sparkle, Code, Gear, Dots, Star, Edit3,
  Archive, Trash2, Copy, HelpCircle
} from './icons'
import { useSessionsGrouped, type SessionGroup } from './useLiveTasks'
import type { SessionEntry } from '@shared/ipc'
import { SPRING } from './motion'
import { pushToast } from './Toast'

type View = 'dashboard' | 'settings' | 'code'

interface Props {
  activeView: View
  onNavigate: (view: View) => void
  onAbout?: () => void
  activeSessionId?: string
}

interface WorkspaceConfig {
  id: View
  icon: typeof Sparkle
  label: string
  color: string
  shortcut: string
}

const WORKSPACES: WorkspaceConfig[] = [
  { id: 'dashboard', icon: Sparkle, label: 'Assistant', color: 'var(--cyan-glow)', shortcut: '\u23181' },
  { id: 'code', icon: Code, label: 'Code', color: '#a78bfa', shortcut: '\u23182' },
  { id: 'settings', icon: Gear, label: 'Settings', color: 'var(--muted-text)', shortcut: '\u2318,' },
]

const WORKSPACE_COLORS: Record<string, string> = {
  assistant: '#5fbfc7',
  code: '#a78bfa',
  settings: '#889696',
  desktop: '#5fbfc7',
  code_editor: '#a78bfa',
  telegram: '#60a5fa',
}

function formatRelativeTime(createdAt: number): string {
  const now = Date.now()
  const diff = now - createdAt
  const minutes = Math.floor(diff / 60_000)
  const hours = Math.floor(diff / 3_600_000)
  const days = Math.floor(diff / 86_400_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (hours < 24) return `${hours}h`
  if (days < 30) return `${days}d`
  return new Date(createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function loadPinnedIds(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem('codexa-pinned-sessions') ?? '[]'))
  } catch {
    return new Set()
  }
}

function savePinnedIds(ids: Set<string>) {
  localStorage.setItem('codexa-pinned-sessions', JSON.stringify([...ids]))
}

const ChevronLeftSvg = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6"/></svg>
)
const ChevronRightSvg = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m9 18 6-6-6-6"/></svg>
)
const ChevronDownSvg = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6"/></svg>
)

// ── Context Menu ──────────────────────────────────────────────────────────────

interface CtxMenuItem {
  icon?: React.ReactNode
  label: string
  onClick: () => void
  danger?: boolean
  sep?: boolean
  kbd?: string
}

interface CtxMenuProps {
  x: number
  y: number
  onClose: () => void
  items: CtxMenuItem[]
}

function ContextMenu({ x, y, onClose, items }: CtxMenuProps) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    document.addEventListener('mousedown', handler)
    document.addEventListener('contextmenu', handler)
    return () => {
      document.removeEventListener('mousedown', handler)
      document.removeEventListener('contextmenu', handler)
    }
  }, [onClose])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [onClose])

  return (
    <div ref={ref} className="ctx-menu" style={{ left: x, top: y }}>
      {items.map((item, i) => {
        if (item.sep) return <div key={i} className="ctx-sep" />
        return (
          <button
            key={i}
            className={`ctx-item ${item.danger ? 'danger' : ''}`}
            onClick={() => { item.onClick(); onClose() }}
          >
            <span className="ctx-icon">{item.icon}</span>
            <span className="ctx-label">{item.label}</span>
            {item.kbd && <span className="ctx-kbd">{item.kbd}</span>}
          </button>
        )
      })}
    </div>
  )
}

// ── Spotlight Search ──────────────────────────────────────────────────────────

interface SpotlightProps {
  open: boolean
  onClose: () => void
  sessions: SessionEntry[]
  pinnedIds: Set<string>
  onRestore: (id: string) => void
  onNavigate: (view: View) => void
  onNewTask: () => void
}

const SpotlightItem = memo(function SpotlightItem({
  session, selected, onSelect
}: {
  session: SessionEntry
  index: number
  selected: boolean
  onSelect: () => void
}) {
  const tokens = (session.inputTokens ?? 0) + (session.outputTokens ?? 0)
  const tokenLabel = tokens >= 1000
    ? `${(tokens / 1000).toFixed(1)}K`
    : tokens > 0 ? String(tokens) : ''
  const relTime = formatRelativeTime(session.createdAt)
  return (
    <div
      className={`spotlight-item ${selected ? 'selected' : ''}`}
      onClick={onSelect}
    >
      <span className="spotlight-item-icon" style={{ color: WORKSPACE_COLORS[session.workspace] ?? 'var(--accent)' }}>&#8599;</span>
      <span className="spotlight-item-label">{session.title}</span>
      <span className="spotlight-item-meta">{tokenLabel} &middot; {relTime}</span>
    </div>
  )
})

function SpotlightSearch({ open, onClose, sessions, pinnedIds, onRestore, onNavigate, onNewTask }: SpotlightProps) {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const results = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = q
      ? sessions.filter(s => s.title.toLowerCase().includes(q))
      : sessions
    const pinned = filtered.filter(s => pinnedIds.has(s.id))
    const recent = filtered.filter(s => !pinnedIds.has(s.id))
    return { pinned, recent }
  }, [query, sessions, pinnedIds])

  useEffect(() => {
    if (open) {
      setQuery('')
      setSelected(0)
      setTimeout(() => inputRef.current?.focus(), 50)
    }
  }, [open])

  const allItems = useMemo(() => {
    const items: Array<{
      type: 'session' | 'command'
      session?: SessionEntry
      label?: string
      action?: () => void
    }> = [
      ...results.pinned.map(s => ({ type: 'session' as const, session: s })),
      ...results.recent.map(s => ({ type: 'session' as const, session: s })),
    ]
    if (!query.trim()) {
      items.push(
        { type: 'command', label: 'New Task', action: onNewTask },
        { type: 'command', label: 'Open Code Workspace', action: () => onNavigate('code') },
        { type: 'command', label: 'Settings', action: () => onNavigate('settings') },
      )
    }
    return items
  }, [results, query, onNewTask, onNavigate])

  useEffect(() => { setSelected(0) }, [query])

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { onClose(); return }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelected(s => Math.min(s + 1, allItems.length - 1))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelected(s => Math.max(s - 1, 0))
      return
    }
    if (e.key === 'Enter') {
      const item = allItems[selected]
      if (item?.type === 'session' && item.session) onRestore(item.session.id)
      else if (item?.type === 'command' && item.action) item.action()
      onClose()
    }
  }

  if (!open) return null

  return (
    <div className="spotlight-backdrop" onClick={onClose}>
      <div className="spotlight-box" onClick={e => e.stopPropagation()}>
        <div className="spotlight-input-row">
          <Search width={16} height={16} />
          <input
            ref={inputRef}
            className="spotlight-input"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder="Search sessions, commands\u2026"
            aria-label="Search sessions and commands"
          />
          <button className="spotlight-esc" onClick={onClose}>ESC</button>
        </div>
        <div className="spotlight-results">
          {results.pinned.length > 0 && (
            <div className="spotlight-section">Pinned</div>
          )}
          {results.pinned.map((s, i) => (
            <SpotlightItem
              key={s.id}
              session={s}
              index={i}
              selected={selected === i}
              onSelect={() => { onRestore(s.id); onClose() }}
            />
          ))}
          {results.recent.length > 0 && (
            <div className="spotlight-section">Recent</div>
          )}
          {results.recent.map((s, i) => {
            const idx = results.pinned.length + i
            return (
              <SpotlightItem
                key={s.id}
                session={s}
                index={idx}
                selected={selected === idx}
                onSelect={() => { onRestore(s.id); onClose() }}
              />
            )
          })}
          {!query.trim() && (
            <>
              <div className="spotlight-section">Commands</div>
              {([
                { label: 'New Task', icon: <Plus width={14} height={14} />, action: onNewTask },
                { label: 'Open Code Workspace', icon: <Code width={14} height={14} />, action: () => onNavigate('code') },
                { label: 'Settings', icon: <Gear width={14} height={14} />, action: () => onNavigate('settings') },
              ] as const).map((cmd, i) => {
                const idx = results.pinned.length + results.recent.length + i
                return (
                  <div
                    key={cmd.label}
                    className={`spotlight-item ${selected === idx ? 'selected' : ''}`}
                    onClick={() => { cmd.action(); onClose() }}
                  >
                    <span className="spotlight-item-icon">{cmd.icon}</span>
                    <span className="spotlight-item-label">{cmd.label}</span>
                  </div>
                )
              })}
            </>
          )}
        </div>
        <div className="spotlight-hint">
          {'\u2191'}{'\u2193'} navigate &middot; Enter select &middot; Esc close
        </div>
      </div>
    </div>
  )
}

// ── Session Item ──────────────────────────────────────────────────────────────

interface SessionItemProps {
  session: SessionEntry
  isActive: boolean
  isPinned: boolean
  onRestore: (id: string) => void
  onPin: (id: string) => void
  onArchive: (id: string) => void
  onDelete: (id: string) => void
}

const SessionItem = memo(function SessionItem({
  session, isActive, isPinned, onRestore, onPin, onArchive, onDelete
}: SessionItemProps) {
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxPos, setCtxPos] = useState({ x: 0, y: 0 })

  const tokens = (session.inputTokens ?? 0) + (session.outputTokens ?? 0)
  const tokenLabel = tokens >= 1000
    ? `${(tokens / 1000).toFixed(1)}K`
    : tokens > 0 ? String(tokens) : ''
  const relTime = formatRelativeTime(session.createdAt)
  const wsColor = WORKSPACE_COLORS[session.workspace] ?? 'var(--accent)'

  const handleContext = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setCtxPos({ x: e.clientX, y: e.clientY })
    setCtxOpen(true)
  }, [])

  const handleNavKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onRestore(session.id)
    }
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault()
      setCtxPos({ x: 200, y: 200 })
      setCtxOpen(true)
    }
  }, [onRestore, session.id])

  return (
    <>
      <motion.div
        className={`sess-item ${isActive ? 'selected' : ''} ${isPinned ? 'pinned' : ''}`}
        style={{ '--ws-color': wsColor } as React.CSSProperties}
        whileHover={{ x: 2 }}
        whileTap={{ scale: 0.99 }}
        transition={SPRING}
        role="button"
        tabIndex={0}
        aria-label={`Session: ${session.title}`}
        onClick={() => onRestore(session.id)}
        onContextMenu={handleContext}
        onKeyDown={handleNavKeyDown}
      >
        <span className="sess-dot" />
        <span className="sess-title">{session.title}</span>
        {tokenLabel && <span className="sess-tokens">{tokenLabel}</span>}
        <span className="sess-time">{relTime}</span>
        <span className="sess-pin"><Star width={11} height={11} fill="currentColor" /></span>
        <button
          className="sess-more"
          onClick={(e) => { e.stopPropagation(); handleContext(e) }}
          aria-label="Session options"
        >
          <Dots width={13} height={13} />
        </button>
      </motion.div>

      {ctxOpen && (
        <ContextMenu
          x={ctxPos.x}
          y={ctxPos.y}
          onClose={() => setCtxOpen(false)}
          items={[
            { icon: <Star width={13} height={13} />, label: isPinned ? 'Unpin' : 'Pin to top', onClick: () => onPin(session.id) },
            { icon: <Edit3 width={13} height={13} />, label: 'Rename', onClick: () => { /* TODO: implement rename */ } },
            { sep: true, label: '', onClick: () => { /* separator */ } },
            { icon: <Archive width={13} height={13} />, label: 'Archive', onClick: () => onArchive(session.id) },
            { icon: <Trash2 width={13} height={13} />, label: 'Delete', onClick: () => onDelete(session.id), danger: true },
            { sep: true, label: '', onClick: () => { /* separator */ } },
            { icon: <Copy width={13} height={13} />, label: 'Copy ID', onClick: () => navigator.clipboard.writeText(session.id) },
          ]}
        />
      )}
    </>
  )
})

// ── Session Group Section ─────────────────────────────────────────────────────

interface GroupProps {
  group: SessionGroup
  query: string
  collapsed: boolean
  onToggle: () => void
  activeSessionId?: string
  pinnedIds: Set<string>
  onRestore: (id: string) => void
  onPin: (id: string) => void
  onArchive: (id: string) => void
  onDelete: (id: string) => void
}

const SessionGroupSection = memo(function SessionGroupSection({
  group, query, collapsed, onToggle, activeSessionId, pinnedIds,
  onRestore, onPin, onArchive, onDelete
}: GroupProps) {
  const filtered = useMemo(() => {
    const items = query
      ? group.sessions.filter(s => s.title.toLowerCase().includes(query))
      : group.sessions
    return [...items].sort((a, b) => {
      const aP = pinnedIds.has(a.id) ? 0 : 1
      const bP = pinnedIds.has(b.id) ? 0 : 1
      if (aP !== bP) return aP - bP
      return b.createdAt - a.createdAt
    })
  }, [group.sessions, query, pinnedIds])

  if (filtered.length === 0 && query) return null

  return (
    <div className="sb-group">
      <motion.div
        className="sess-group-header"
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onToggle() }
        }}
        whileHover={{ x: 1 }}
        transition={SPRING}
        role="button"
        tabIndex={0}
        aria-label={`${group.label} sessions (${filtered.length})`}
        aria-expanded={!collapsed}
      >
        <span className="sb-group-icon">{group.icon}</span>
        <span className="sb-group-label">{group.label}</span>
        <span className="sb-group-count">{filtered.length}</span>
        <span className={`sb-group-chevron ${collapsed ? 'collapsed' : ''}`}>
          <ChevronDownSvg />
        </span>
      </motion.div>

      <AnimatePresence initial={false}>
        {!collapsed && filtered.length > 0 && (
          <motion.div
            className="sb-group-items"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
            {filtered.slice(0, 12).map(s => (
              <SessionItem
                key={s.id}
                session={s}
                isActive={s.id === activeSessionId}
                isPinned={pinnedIds.has(s.id)}
                onRestore={onRestore}
                onPin={onPin}
                onArchive={onArchive}
                onDelete={onDelete}
              />
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
})

// ── Main Sidebar ──────────────────────────────────────────────────────────────

export const Sidebar = memo(function Sidebar({
  activeView, onNavigate, onAbout, activeSessionId
}: Props) {
  const groups = useSessionsGrouped()
  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem('sidebar-collapsed') === 'true'
  )
  const [pinnedIds, setPinnedIds] = useState(loadPinnedIds)
  const [searchOpen, setSearchOpen] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())

  const allSessions = useMemo(
    () => groups.flatMap(g => g.sessions),
    [groups]
  )

  useEffect(() => {
    localStorage.setItem('sidebar-collapsed', String(collapsed))
  }, [collapsed])

  useEffect(() => {
    savePinnedIds(pinnedIds)
  }, [pinnedIds])

  // Global keyboard shortcuts
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key === 'b') {
        e.preventDefault(); setCollapsed(c => !c); return
      }
      if (mod && e.key === '/') {
        e.preventDefault(); setSearchOpen(true); return
      }
      if (mod && e.key === 'n') {
        e.preventDefault(); onNavigate('dashboard'); return
      }
      if (mod && !e.shiftKey && !e.altKey) {
        const views: View[] = ['dashboard', 'code']
        const idx = parseInt(e.key) - 1
        if (idx >= 0 && idx < views.length) {
          const v = views[idx]
          if (v) { e.preventDefault(); onNavigate(v); return }
        }
      }
      if (mod && e.key === ',') {
        e.preventDefault(); onNavigate('settings'); return
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onNavigate])

  const toggleGroup = useCallback((groupId: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }, [])

  const handlePin = useCallback((id: string) => {
    setPinnedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleArchive = useCallback((id: string) => {
    pushToast({ type: 'info', message: 'Archive coming soon', duration: 3000 })
    void id
  }, [])

  const handleDelete = useCallback((id: string) => {
    pushToast({ type: 'info', message: 'Delete coming soon', duration: 3000 })
    void id
  }, [])

  const handleRestore = useCallback((id: string) => {
    void window.codexa.restoreSession(id)
    onNavigate('dashboard')
  }, [onNavigate])

  return (
    <aside
      className={`sidebar ${collapsed ? 'collapsed' : ''}`}
      role="navigation"
      aria-label="Main navigation"
    >
      {/* ── Top Zone ──────────────────────────────────────────────────────── */}
      <div className="sidebar-top-zone">
        <div className="sidebar-brand">
          <div className="sidebar-logo">
            <Sparkle width={18} height={18} />
          </div>
          {!collapsed && (
            <span className="sidebar-label sidebar-brand-text">Codexa</span>
          )}
          <button
            className="sidebar-collapse-btn"
            onClick={() => setCollapsed(c => !c)}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <ChevronRightSvg /> : <ChevronLeftSvg />}
          </button>
        </div>

        <motion.button
          className="new-task-btn"
          whileHover={{ scale: 1.015 }}
          whileTap={{ scale: 0.985 }}
          transition={SPRING}
          onClick={() => onNavigate('dashboard')}
          aria-label="New task"
          data-tooltip={collapsed ? 'New Task' : undefined}
        >
          <Plus width={15} height={15} />
          <span className="new-task-label">New Task</span>
          <kbd className="new-task-kbd">{'\u2318'}N</kbd>
        </motion.button>

        <button
          className="sidebar-search-btn"
          onClick={() => setSearchOpen(true)}
          aria-label="Search sessions"
          data-tooltip={collapsed ? 'Search' : undefined}
        >
          <Search width={14} height={14} />
          {!collapsed && <span className="sidebar-label">Search</span>}
          {!collapsed && <kbd className="sidebar-kbd">{'\u2318'}/</kbd>}
        </button>
      </div>

      {/* ── Workspace Switcher ────────────────────────────────────────────── */}
      <div className="workspace-switcher" role="tablist" aria-label="Workspace views">
        {WORKSPACES.map(ws => {
          const active = activeView === ws.id
          return (
            <motion.button
              key={ws.id}
              className={`workspace-tab ${active ? 'active' : ''}`}
              style={{ '--ws-color': ws.color } as React.CSSProperties}
              onClick={() => onNavigate(ws.id)}
              whileHover={{ scale: 1.03 }}
              whileTap={{ scale: 0.96 }}
              transition={SPRING}
              role="tab"
              aria-selected={active}
              aria-current={active ? 'page' : undefined}
              aria-label={ws.label}
              data-tooltip={collapsed ? ws.label : undefined}
            >
              {active && (
                <motion.span
                  className="workspace-tab-indicator"
                  layoutId="workspaceIndicator"
                  transition={SPRING}
                />
              )}
              <span className="workspace-tab-icon">
                <ws.icon width={14} height={14} />
              </span>
              <span className="workspace-tab-label">{ws.label}</span>
              <span className="workspace-tab-kbd">{ws.shortcut}</span>
            </motion.button>
          )
        })}
      </div>

      {/* ── Scroll Zone — Session List ────────────────────────────────────── */}
      <div className="sb-scroll">
        {groups.every(g => g.sessions.length === 0) ? (
          <div className="empty-hint sb-empty-hint">No sessions yet</div>
        ) : (
          groups.map(group => (
            <SessionGroupSection
              key={group.id}
              group={group}
              query=""
              collapsed={collapsedGroups.has(group.id)}
              onToggle={() => toggleGroup(group.id)}
              activeSessionId={activeSessionId}
              pinnedIds={pinnedIds}
              onRestore={handleRestore}
              onPin={handlePin}
              onArchive={handleArchive}
              onDelete={handleDelete}
            />
          ))
        )}
      </div>

      {/* ── Bottom Zone ───────────────────────────────────────────────────── */}
      <div className="sidebar-bottom-zone">
        <button
          className="nav-row"
          onClick={() => onNavigate('settings')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault(); onNavigate('settings')
            }
          }}
          aria-label="Settings"
          data-tooltip={collapsed ? 'Settings' : undefined}
        >
          <span className="glyph"><Gear width={14} height={14} /></span>
          <span className="label">Settings</span>
          <kbd className="sidebar-kbd">{'\u2318'},</kbd>
        </button>

        <button
          className="nav-row"
          onClick={onAbout}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault(); onAbout?.()
            }
          }}
          aria-label="About Codexa"
          data-tooltip={collapsed ? 'About' : undefined}
        >
          <span className="glyph"><HelpCircle width={14} height={14} /></span>
          <span className="label">About Codexa</span>
        </button>
      </div>

      {/* ── Spotlight Search Overlay ──────────────────────────────────────── */}
      <SpotlightSearch
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        sessions={allSessions}
        pinnedIds={pinnedIds}
        onRestore={handleRestore}
        onNavigate={onNavigate}
        onNewTask={() => onNavigate('dashboard')}
      />
    </aside>
  )
})

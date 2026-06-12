import React, { useMemo } from 'react'
import { useSessionStore } from '../../store/sessionStore'
import { useUIStore } from '../../store/uiStore'
import {
  PlusIcon,
  SearchIcon,
  FolderIcon,
  ClockIcon,
  SettingsIcon,
} from '../icons/Icons'
import type { ChatSession } from '../../llm/types'

interface SessionRowProps {
  session: ChatSession
  active: boolean
  onSelect: () => void
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts
  const min = Math.floor(diff / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.floor(hr / 24)
  if (day < 7) return `${day}d ago`
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

const SessionRow: React.FC<SessionRowProps> = ({ session, active, onSelect }) => {
  const lastMsg = session.messages[session.messages.length - 1]
  const preview =
    lastMsg?.rawText?.slice(0, 50) ||
    lastMsg?.content?.find((b) => b.type === 'text')?.text?.slice(0, 50) ||
    ''

  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full text-left flex items-start gap-2 px-2.5 py-2 rounded-md mx-1 transition-colors ${
        active
          ? 'bg-[var(--bg-selected)] text-white'
          : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-white'
      }`}
      style={{ width: 'calc(100% - 8px)' }}
    >
      <span className={`dot mt-1.5 shrink-0 ${active ? 'dot-green' : 'dot-blue'}`} />
      <div className="flex-1 min-w-0">
        <div className="text-[13px] truncate leading-tight">{session.title || 'New session'}</div>
        {preview && (
          <div className="text-[10px] text-[var(--text-faint)] truncate mt-0.5 font-mono">{preview}</div>
        )}
      </div>
    </button>
  )
}

export const SessionsSidebar: React.FC<{ onCollapse?: () => void }> = ({ onCollapse }) => {
  const sessions = useSessionStore((s) => s.sessions)
  const activeSession = useSessionStore((s) => s.activeSession)
  const activateSession = useSessionStore((s) => s.activateSession)
  const resetForNewSession = useSessionStore((s) => s.resetForNewSession)
  const refreshSessions = useSessionStore((s) => s.setSessions)
  const availableModels = useSessionStore((s) => s.availableModels)
  const projectRoot = useUIStore((s) => s.projectRoot)
  const projectName = useUIStore((s) => s.projectName)
  const setSettingsOpen = useUIStore((s) => s.setSettingsOpen)
  const [search, setSearch] = React.useState('')

  const handleNew = async () => {
    if (availableModels.length === 0) {
      setSettingsOpen(true)
      return
    }
    try {
      const res = await window.agentAPI.createSession({
        model: availableModels[0],
        title: 'New session',
        projectRoot: projectRoot ?? undefined,
      })
      if (res.success && res.data) {
        const listRes = await window.agentAPI.listSessions()
        if (listRes.success && listRes.data) refreshSessions(listRes.data as ChatSession[])
        resetForNewSession()
        useUIStore.getState().clearBrowserActions()
        useUIStore.getState().stopBrowserAgent()
        activateSession(res.data as ChatSession)
      }
    } catch (e) {
      console.error('Failed to create session:', e)
    }
  }

  const uniqueSessions = useMemo(() => {
    const seen = new Set<string>()
    return sessions.filter((s) => {
      if (seen.has(s.id)) return false
      seen.add(s.id)
      return true
    })
  }, [sessions])

  const filtered = useMemo(() => {
    if (!search.trim()) return uniqueSessions
    const q = search.toLowerCase()
    return uniqueSessions.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.messages.some((m) => m.rawText.toLowerCase().includes(q)),
    )
  }, [uniqueSessions, search])

  const repoLabel = projectName ?? (projectRoot ? projectRoot.split(/[/\\]/).pop() : null)

  return (
    <div className="flex flex-col h-full w-full bg-[var(--bg-sidebar)]">
      <div className="flex items-center h-8 px-2 gap-1 border-b border-[var(--border-default)] shrink-0">
        <SearchIcon size={12} className="text-[var(--text-muted)] shrink-0" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search…"
          className="flex-1 min-w-0 h-6 bg-transparent text-[12px] text-white placeholder:text-[var(--text-faint)] outline-none"
        />
        {onCollapse && (
          <button
            type="button"
            title="Collapse"
            onClick={onCollapse}
            className="w-6 h-6 flex items-center justify-center text-[var(--text-muted)] hover:text-white rounded hover:bg-[var(--bg-hover)]"
          >
            ‹
          </button>
        )}
      </div>

      <div className="px-2.5 pt-3 pb-1">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-faint)] mb-2">
          Repository
        </div>
        <button
          type="button"
          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-white transition-colors"
        >
          <FolderIcon size={13} className="shrink-0" />
          <span className="truncate">{repoLabel ?? 'No project open'}</span>
        </button>
      </div>

      <div className="flex items-center justify-between px-2.5 py-1">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-faint)]">
          Sessions
        </span>
        <button
          type="button"
          onClick={handleNew}
          title="New session"
          className="flex items-center gap-1 px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:text-white hover:bg-[var(--bg-hover)] rounded transition-colors"
        >
          <PlusIcon size={11} />
          New
        </button>
      </div>

      <div className="flex-1 overflow-y-auto scroll-hover py-1 min-h-0">
        {filtered.length === 0 ? (
          <div className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">
            {availableModels.length === 0 ? (
              <>
                <p className="mb-2">Configure a model to start</p>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className="text-white underline underline-offset-2"
                >
                  Open settings
                </button>
              </>
            ) : (
              <>
                <p>No sessions yet</p>
                <button type="button" onClick={handleNew} className="mt-2 text-white underline underline-offset-2">
                  Create one
                </button>
              </>
            )}
          </div>
        ) : (
          filtered.map((s) => (
            <SessionRow
              key={s.id}
              session={s}
              active={activeSession?.id === s.id}
              onSelect={() => activateSession(s)}
            />
          ))
        )}
      </div>

      <div className="shrink-0 border-t border-[var(--border-default)] p-2">
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="w-full flex items-center gap-2 px-2 py-2 rounded-md text-[12px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-white transition-colors"
        >
          <SettingsIcon size={14} />
          <span className="flex-1 text-left truncate">Settings & providers</span>
          {activeSession && (
            <span className="text-[10px] text-[var(--text-faint)] flex items-center gap-1">
              <ClockIcon size={9} />
              {timeAgo(activeSession.updatedAt)}
            </span>
          )}
        </button>
      </div>
    </div>
  )
}

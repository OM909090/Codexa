import { swallow } from '@shared/swallow'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Search,
  History,
  CheckCircle2,
  XCircle,
  CircleSlash,
  Wrench,
  Network,
  Loader2,
  ArrowRight,
  FolderOpen,
  Globe,
  PenTool,
  PanelRightOpen,
  PanelRightClose,
  X,
  Sparkles,
  LayoutDashboard,
  Users,
  Pin,
  Archive,
  Pencil,
  Trash2,
  Download,
  Copy
} from 'lucide-react'
import type { ChatAttachment, Episode, EpisodeOutcome, SessionEntry, SessionMessage, WelcomeGreeting } from '@shared/ipc'
import { parseSessionWorkspace, type AgentCommRecord } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { useAgentStream } from '../hooks/useAgentStream'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { deriveAgentActivity } from '../lib/agentActivity'
import { useProviderControls } from '../hooks/useProviderControls'
import { useAgentControl } from '../hooks/useAgentControl'
import { useFileTabs } from '../hooks/useFileTabs'
import { useRenderArtifacts } from '../hooks/useRenderArtifacts'
import { useEpisodes } from '../hooks/useEpisodes'
import { useAgentComm } from '../hooks/useAgentComm'
import { useWorkspaceFiles } from '../hooks/useWorkspaceFiles'
import { Composer } from '../components/Composer'
import { RenderDock } from './RenderDock'
import { SubagentFocusSwitch } from './team/SubagentDrillIn'
import { useTerritoryDock } from './team/territoryDock'
import { WorkspaceFilesPane } from './WorkspaceFilesPane'
import { BackgroundCommandsStrip } from '../components/BackgroundCommands'
import { MessageList, copyTextToClipboard } from '../components/MessageList'
import { useRevert } from '../hooks/useRevert'
import { ArtifactsBar } from '../components/ArtifactsBar'
import { ActivityPanel } from '../components/ActivityPanel'
import { formatRelativeTime, errorText, basename } from '../lib/format'
import { WORKSPACE_ACCENT } from '../lib/routes'
import { pushToast } from '../components/Toast'
import { Tooltip } from '../components/Tooltip'
import { Modal } from '../components/Modal'
import { Button } from '../components/Button'
import {
  displayTitle,
  isArchived,
  isPinned,
  mergeBackendMeta,
  SESSION_META_CHANGED_EVENT,
  sortSessions,
  type SessionMeta,
  type SessionMetaPatch
} from '../lib/sessionMeta'
import {
  SESSION_FETCH_LIMITS,
  SESSION_PAGE_SIZE,
  SESSION_SEARCH_EVENT,
  indexSessionMessages,
  matchesSessionQuery,
  type SessionSearchEventDetail
} from '../lib/sessionSearch'
import {
  buildSessionMarkdown,
  downloadTextFile,
  exportFileName,
  transcriptText
} from '../lib/transcriptExport'
import './Dashboard.css'

interface DashboardProps {
  onSessionActivity?: () => void
  /** Session pin/archive/rename metadata, owned by App (single source) —
   *  durable in the backend (schema v42), localStorage as fallback. */
  sessionMeta?: SessionMeta
  onSessionMetaChange?: (id: string, patch: SessionMetaPatch) => void
}

/** Codexa 4-point diamond star mark with brand violet-indigo-sky gradient */
function CodexaSparkle({ size = 36 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="cdx-codexa-sparkle">
      <defs>
        <linearGradient id="cdx-brand-star" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#a78bfa" />
          <stop offset="50%" stopColor="#6366f1" />
          <stop offset="100%" stopColor="#38bdf8" />
        </linearGradient>
      </defs>
      <path
        d="M12 2C12 7.52285 7.52285 12 2 12C7.52285 12 12 16.4771 12 22C12 16.4771 16.4771 12 22 12C16.4771 12 12 7.52285 12 2Z"
        fill="url(#cdx-brand-star)"
      />
    </svg>
  )
}

export function Dashboard({ onSessionActivity, sessionMeta: sessionMetaProp = {}, onSessionMetaChange }: DashboardProps) {
  const { tasks, clear, turnOffset, shownSessionId } = useAgentStream('assistant')
  const { entries: revertState, revert: onRevert } = useRevert('assistant')
  const provider = useProviderControls()
  const episodes = useEpisodes(undefined, 8)
  const network = useAgentComm(20)
  const wsFiles = useWorkspaceFiles('assistant')
  const browserCtrl = useAgentControl('assistant', 'browser')
  const fileTabs = useFileTabs('assistant')
  const artifacts = useRenderArtifacts('assistant')
  const whiteboardCtrl = useAgentControl('assistant', 'whiteboard')
  const [sessions, setSessions] = useState<SessionEntry[]>([])
  const [sessionQuery, setSessionQuery] = useState('')
  // Debounced query (200ms) so every keystroke does not re-filter + re-index.
  const [debouncedQuery, setDebouncedQuery] = useState('')
  // The backend has no offset pagination: `listSessions` only takes a LIMIT,
  // so "load more sessions" re-fetches with a larger limit (50 → 100 → 200 → 500).
  const [fetchLimit, setFetchLimit] = useState<number>(SESSION_FETCH_LIMITS[0])
  // How many filtered rows are shown; "Load more" grows this by a page.
  const [displayLimit, setDisplayLimit] = useState(SESSION_PAGE_SIZE)
  // Lazily-indexed message text per session id (title matches need no index).
  const [messageIndex, setMessageIndex] = useState<Map<string, string>>(new Map())
  const [indexingMessages, setIndexingMessages] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const [renameTarget, setRenameTarget] = useState<SessionEntry | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<SessionEntry | null>(null)
  const sessionSearchRef = useRef<HTMLInputElement>(null)
  const streamRef = useStickToBottom(tasks, shownSessionId)

  // Durable backend metadata (schema v42) overlaid onto the local fallback
  // map, so this list shows renames/pins made anywhere — including rows
  // beyond App's 200-row sidebar fetch, which this view loads itself (see
  // sessionMeta.ts). Every `sessionMeta` read below is this merged map.
  const sessionMeta = useMemo(
    () => mergeBackendMeta(sessions, sessionMetaProp),
    [sessions, sessionMetaProp]
  )

  // Welcome greeting & Google Calendar context — see backend `welcome:greeting`.
  // The renderer awaits the IPC on every mount; no localStorage cache (it stored
  // the old fake result and masked the real fresh one). The backend owns a
  // day-scoped in-memory cache, so re-mounting the view is still cheap.
  const [welcome, setWelcome] = useState<WelcomeGreeting | null>(null)
  const [welcomeLoading, setWelcomeLoading] = useState(true)
  // Dynamic starter suggestions generated by agent / backend (never hardcoded)
  const [dynamicSuggestions, setDynamicSuggestions] = useState<string[]>([])

  // Right side panel: STRICTLY HIDDEN by default
  const [rightPanelOpen, setRightPanelOpen] = useState(false)
  const [userOpenedDock, setUserOpenedDock] = useState(false)
  // Explicit view mode inside the right workspace dock so Overview is never occluded by Territory/RenderDock
  const [dockView, setDockView] = useState<'overview' | 'dock'>('overview')

  // Agent Territory in the dock: hidden by default; opens on explicit toggle or open-territory event.
  const revealDock = useCallback(() => {
    setUserOpenedDock(true)
    setRightPanelOpen(true)
    setDockView('dock')
  }, [])
  const territory = useTerritoryDock('assistant', revealDock)

  // Auto-reveal the right dock when the AGENT opens a surface for the owner to see
  // (a file, a live artifact/document, the browser, the whiteboard).
  //
  // Disclosure, not mere presence. The dock re-opens only when a NEW surface appears
  // (count goes up, or a browser/whiteboard transitions false→true). A list that
  // MERELY remains non-empty — the user just closed the dock while files are staged —
  // does NOT re-open it on every render. That is the difference between
  // "the agent is showing you something" (reveal it) and
  // "there happens to be something in the dock" (leave it closed).
  const prevSurfaces = useRef({ files: 0, artifacts: 0, browser: false, whiteboard: false })
  useEffect(() => {
    const cur = {
      files: fileTabs.files.length,
      artifacts: artifacts.artifacts.length,
      browser: browserCtrl.active,
      whiteboard: whiteboardCtrl.active
    }
    const prev = prevSurfaces.current
    const appeared =
      cur.files > prev.files ||
      cur.artifacts > prev.artifacts ||
      (cur.browser && !prev.browser) ||
      (cur.whiteboard && !prev.whiteboard)
    prevSurfaces.current = cur
    if (appeared) {
      setRightPanelOpen(true)
      setUserOpenedDock(true)
      setDockView('dock')
    }
  }, [fileTabs.files.length, artifacts.artifacts.length, browserCtrl.active, whiteboardCtrl.active])

  // Fetch / refresh welcome greeting from the assistant + Google Calendar.
  // The backend hits the real Calendar REST API via refresh-token; first call
  // of a calendar day pays the network cost, every re-mount inside the same
  // day is served from the backend's in-memory cache.
  useEffect(() => {
    let alive = true
    const fetchGreeting = async () => {
      try {
        if (!hasBridge || typeof codexa.getWelcomeGreeting !== 'function') {
          setWelcomeLoading(false)
          return
        }
        const data = await codexa.getWelcomeGreeting()
        if (!alive) return
        // Remove the artificial 500ms delay — show the real greeting the moment
        // the backend answers. A skeleton exists ONLY to cover that cold boot;
        // it must not add a 500ms pause on every re-mount of the view.
        setWelcome(data)
        setWelcomeLoading(false)
      } catch (err) {
        swallow(err, 'ui.welcome_greeting_failed', {}, 'warn')
        if (alive) setWelcomeLoading(false)
      }
    }

    void fetchGreeting()
    return () => {
      alive = false
    }
  }, [])

  // Fetch dynamic suggestions generated by the agent based on user tasks, calendar & history
  useEffect(() => {
    if (!hasBridge || typeof codexa.getWelcomeSuggestions !== 'function') return
    let alive = true
    void codexa.getWelcomeSuggestions()
      .then((items) => {
        if (alive && items && items.length > 0) {
          setDynamicSuggestions(items)
        }
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])

  const dismissSuggestion = (idx: number, e: React.MouseEvent) => {
    e.stopPropagation()
    setDynamicSuggestions((prev) => prev.filter((_, i) => i !== idx))
  }

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const refreshSessions = (): void => {
      void codexa
        .listSessions(fetchLimit)
        .then((s) => alive && setSessions(s))
        .catch((err) => swallow(err, 'ui.list_sessions_failed', { workspace: 'assistant' }, 'warn'))
    }
    refreshSessions()
    void codexa
      .listSessionState()
      .then((s) => {
        if (!alive) return
        const assistant = s.find((e) => e.workspace === 'assistant')
        if (assistant)
          void codexa
            .restoreSession(assistant.sessionId)
            .catch((err) => swallow(err, 'ui.restore_session_failed', { workspace: 'assistant' }, 'warn'))
      })
      .catch((err) => swallow(err, 'ui.list_session_state_failed', { workspace: 'assistant' }, 'warn'))
    const unsubCreated = codexa.onSessionCreated(() => {
      refreshSessions()
    })
    const unsubHistory = codexa.onSessionHistory((id) => {
      if (parseSessionWorkspace(id) === 'assistant') {
        refreshSessions()
      }
    })
    const unsubDeleted = codexa.onSessionDeleted(() => {
      refreshSessions()
    })
    // Re-list when a rename/pin/archive landed in the backend (via
    // useSessionMeta): the merged view gives backend fields precedence, so
    // the list must re-fetch to show the fresh values.
    const onMetaChanged = () => refreshSessions()
    window.addEventListener(SESSION_META_CHANGED_EVENT, onMetaChanged)
    return () => {
      alive = false
      unsubCreated()
      unsubHistory()
      unsubDeleted()
      window.removeEventListener(SESSION_META_CHANGED_EVENT, onMetaChanged)
    }
  }, [fetchLimit])

  // Debounce the search query so filtering + message indexing run once per pause.
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedQuery(sessionQuery), 200)
    return () => window.clearTimeout(t)
  }, [sessionQuery])

  // The command palette / sidebar dispatch this to actually focus the search
  // input (and optionally set a query) — not just navigate to the Dashboard.
  useEffect(() => {
    const onFocusSearch = (e: Event): void => {
      const detail = (e as CustomEvent<SessionSearchEventDetail>).detail
      setRightPanelOpen(true)
      setUserOpenedDock(true)
      setDockView('overview')
      if (detail?.query !== undefined) setSessionQuery(detail.query)
      window.setTimeout(() => sessionSearchRef.current?.focus(), 60)
    }
    window.addEventListener(SESSION_SEARCH_EVENT, onFocusSearch)
    return () => window.removeEventListener(SESSION_SEARCH_EVENT, onFocusSearch)
  }, [])

  // Lazily index message text for full-text search. Title/workspace/date
  // matches need no index and show immediately; when the query is 3+ chars,
  // fetch each not-yet-indexed assistant session's messages (sequentially,
  // so one search does not fire dozens of IPC calls at once) and re-render
  // as matches arrive. A failed fetch for one session is skipped silently —
  // that session simply keeps matching on title only.
  const assistantSessions = useMemo(
    () => sessions.filter((s) => s.workspace === 'assistant'),
    [sessions]
  )
  useEffect(() => {
    const q = debouncedQuery.trim()
    if (q.length < 3 || !hasBridge) return
    let alive = true
    const missing = assistantSessions.filter((s) => !messageIndex.has(s.id)).slice(0, 40)
    if (missing.length === 0) return
    setIndexingMessages(true)
    void (async () => {
      for (const s of missing) {
        if (!alive) return
        try {
          const messages: SessionMessage[] = await codexa.getSessionMessages(s.id)
          if (!alive) return
          const text = indexSessionMessages(messages)
          setMessageIndex((prev) => {
            if (prev.get(s.id) === text) return prev
            const next = new Map(prev)
            next.set(s.id, text)
            return next
          })
        } catch {
          // Keep the session title-searchable; do not block the rest.
          setMessageIndex((prev) => {
            if (prev.has(s.id)) return prev
            const next = new Map(prev)
            next.set(s.id, '')
            return next
          })
        }
      }
      if (alive) setIndexingMessages(false)
    })()
    return () => {
      alive = false
      setIndexingMessages(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedQuery, assistantSessions])

  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionCreated((id) => {
      if (parseSessionWorkspace(id) === 'assistant') clear()
    })
  }, [clear])

  const send = (text: string, ctx?: { webSearch?: boolean }, attachments?: ChatAttachment[]) => {
    if (!hasBridge) {
      pushToast('Backend bridge unavailable', 'error')
      return
    }
    const finalText = ctx?.webSearch ? `Use web search to answer this: ${text}` : text
    void codexa
      .sendTask(finalText, attachments)
      .catch((err: unknown) => pushToast(`Failed to send: ${errorText(err, 'unknown error')}`, 'error', 7000))
    onSessionActivity?.()
  }

  const stopShownSession = () => {
    const running = tasks.filter((t) => t.status === 'running').map((t) => t.taskId)
    if (running.length === 0) return
    void Promise.all(running.map((id) => codexa.cancelTask(id))).catch(() => pushToast('Failed to stop the task', 'error'))
  }

  // Open any touched file in the render dock and reveal right column
  const handleOpenFile = useCallback((filePath: string) => {
    if (!hasBridge) return
    setUserOpenedDock(true)
    setRightPanelOpen(true)
    setDockView('dock')
    void codexa.openWorkspaceFile('assistant', filePath).catch((err) => {
      pushToast(`Couldn't open ${basename(filePath)}: ${errorText(err, 'open failed')}`, 'error')
    })
  }, [])

  // Full-text search over title (incl. local rename) + workspace + date +
  // message content/tool text (once indexed — see the indexing effect above).
  // Pinned sessions sort first; archived sessions are hidden unless the user
  // opts in. Nothing here is silently capped: the counts + Load more controls
  // below show exactly how many matched, how many are shown, and how many
  // were loaded from the backend.
  const filteredSessions = useMemo(() => {
    const q = debouncedQuery.trim()
    const scoped = assistantSessions.filter((s) => showArchived || !isArchived(s.id, sessionMeta))
    const list = q
      ? scoped.filter((s) => matchesSessionQuery(s, q, sessionMeta, messageIndex.get(s.id) ?? ''))
      : scoped
    return sortSessions(list, sessionMeta)
  }, [assistantSessions, debouncedQuery, messageIndex, sessionMeta, showArchived])
  const visibleSessions = filteredSessions.slice(0, displayLimit)
  const archivedCount = assistantSessions.filter((s) => isArchived(s.id, sessionMeta)).length
  // `listSessions` has no total-count API: when a fetch returns a full limit
  // there may be older sessions still on disk, so offer a larger fetch.
  const mayHaveMoreOnDisk = sessions.length >= fetchLimit
  const nextFetchLimit = SESSION_FETCH_LIMITS.find((l) => l > fetchLimit)

  const openRename = (s: SessionEntry): void => {
    setRenameDraft(displayTitle(s, sessionMeta))
    setRenameTarget(s)
  }
  const saveRename = (): void => {
    if (!renameTarget) return
    // Empty draft clears the rename (backend stores NULL for a blank title,
    // so the stored title shows again); a non-empty draft sets the override.
    onSessionMetaChange?.(renameTarget.id, { title: renameDraft.trim() })
    setRenameTarget(null)
  }
  const confirmDeleteSession = (): void => {
    if (!deleteTarget) return
    const id = deleteTarget.id
    setDeleteTarget(null)
    void codexa
      .deleteSession(id)
      .then(() => codexa.listSessions(fetchLimit).then((s) => setSessions(s)))
      .catch(() => pushToast('Failed to delete session', 'error'))
  }

  // Session export: the SHOWN transcript as a Markdown file (Blob + anchor
  // download — the same mechanism WhatsApp uses for document downloads; the
  // app has no save-dialog export to reuse). Exported from the Sessions
  // panel, where the session list lives. Disabled when there is no shown
  // session or no turns yet.
  const shownSession = sessions.find((s) => s.id === shownSessionId)
  const exportTitle = shownSession ? displayTitle(shownSession, sessionMeta) : 'Codexa session'
  const canExport = shownSessionId !== null && tasks.length > 0
  const exportSession = (): void => {
    if (!canExport) return
    try {
      downloadTextFile(
        exportFileName(exportTitle, shownSession?.createdAt),
        buildSessionMarkdown(tasks, { title: exportTitle, sessionCreatedAt: shownSession?.createdAt })
      )
      pushToast('Session exported as Markdown', 'success')
    } catch {
      pushToast('Export failed', 'error')
    }
  }
  const copyTranscript = (): void => {
    if (!canExport) return
    void copyTextToClipboard(transcriptText(tasks)).then((ok) =>
      pushToast(ok ? 'Transcript copied' : 'Copy failed', ok ? 'success' : 'error')
    )
  }

  const isEmpty = tasks.length === 0
  const runningTask = tasks.find((t) => t.status === 'running')
  const busy = runningTask !== undefined
  const activity = deriveAgentActivity(runningTask)

  // Only open right side when user explicitly asks for it or activates browser/whiteboard
  const isRightVisible = rightPanelOpen || browserCtrl.active || whiteboardCtrl.active || userOpenedDock
  const hasDockSurface =
    territory.isOpen ||
    browserCtrl.active ||
    whiteboardCtrl.active ||
    fileTabs.files.length > 0 ||
    artifacts.artifacts.length > 0
  const showDock = dockView === 'dock' && hasDockSurface

  return (
    <div className={`cdx-dash ${isRightVisible ? 'cdx-dash--with-right' : 'cdx-dash--full'}`}>
      {/* Floating Action Bar: ONLY visible when right panel is hidden so it never overlaps */}
      {!isRightVisible && (
        <div className="cdx-dash__floating-bar">
          <Tooltip label="Open Browser in Dock">
            <button
              type="button"
              className="cdx-dash__quick-btn"
              onClick={() => {
                setUserOpenedDock(true)
                setRightPanelOpen(true)
                setDockView('dock')
                browserCtrl.open()
              }}
            >
              <Globe size={13} />
              <span>Browser</span>
            </button>
          </Tooltip>

          <Tooltip label="Open Whiteboard in Dock">
            <button
              type="button"
              className="cdx-dash__quick-btn"
              onClick={() => {
                setUserOpenedDock(true)
                setRightPanelOpen(true)
                setDockView('dock')
                whiteboardCtrl.open()
              }}
            >
              <PenTool size={13} />
              <span>Whiteboard</span>
            </button>
          </Tooltip>

          <Tooltip label="Show Side Panel">
            <button
              type="button"
              className="cdx-dash__quick-btn cdx-dash__quick-btn--icon"
              onClick={() => {
                setRightPanelOpen(true)
                setDockView('overview')
              }}
              aria-label="Show Side Panel"
            >
              <PanelRightOpen size={14} />
            </button>
          </Tooltip>
        </div>
      )}

      <section className="cdx-dash__primary">
        <SubagentFocusSwitch workspace="assistant" onOpenFile={handleOpenFile}>
        {isEmpty ? (
          <div className="cdx-dash__empty-container">
            {welcomeLoading ? (
              <div className="cdx-welcome__skeleton-wrap" aria-busy="true">
                <div className="cdx-welcome__skeleton-sparkle" />
                <div className="cdx-welcome__skeleton-line cdx-welcome__skeleton-line--title" />
                <div className="cdx-welcome__skeleton-line cdx-welcome__skeleton-line--sub" />
              </div>
            ) : (
              <div className="cdx-welcome__hero">
                <CodexaSparkle size={36} />
                <div className="cdx-welcome__greeting-wrap">
                  <h1 className="cdx-welcome__title">{welcome?.greeting ?? 'Welcome back'}</h1>
                  {welcome?.subtext && <p className="cdx-welcome__sub">{welcome.subtext}</p>}
                </div>
                {welcome?.events && welcome.events.length > 0 && (
                  <ul className="cdx-welcome__events" aria-label="Today on Google Calendar">
                    {welcome.events.slice(0, 4).map((ev) => {
                      const startTime = new Date(ev.startMs).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
                      return (
                        <li key={`${ev.startMs}:${ev.summary}`} className="cdx-welcome__event">
                          <span className="cdx-welcome__event-time">{startTime}</span>
                          <span className="cdx-welcome__event-title">{ev.summary}</span>
                        </li>
                      )
                    })}
                    {welcome.events.length > 4 && (
                      <li className="cdx-welcome__event cdx-welcome__event--more">
                        +{welcome.events.length - 4} more
                      </li>
                    )}
                  </ul>
                )}
              </div>
            )}

            <div className="cdx-dash__composer cdx-dash__composer--hero">
                <BackgroundCommandsStrip taskId={tasks[tasks.length - 1]?.taskId} />
                <Composer
                  onSend={(t, ctx, atts) => send(t, ctx, atts)}
                  placeholder="Ask Codexa…"
                  busy={busy}
                  workspace="assistant"
                  onCancel={stopShownSession}
                  models={provider.models}
                  activeModel={provider.activeModel}
                  onModelChange={provider.setModel}
                  effort={provider.effort}
                  onEffortChange={provider.setEffort}
                  supportsReasoning={provider.supportsReasoning}
                  efforts={provider.efforts}
                  activity={activity}
                />
            </div>

            {/* Dynamic Agent-Generated Starter Suggestions (no heavy boxes) */}
            {dynamicSuggestions.length > 0 && (
              <div className="cdx-dash__suggestions-list">
                {dynamicSuggestions.map((text, idx) => (
                  <div
                    key={`${text.slice(0, 48)}-${idx}`}
                    role="button"
                    tabIndex={0}
                    className="cdx-dash__suggestion-item"
                    onClick={() => send(text)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        send(text)
                      }
                    }}
                  >
                    <div className="cdx-dash__suggestion-text">
                      <Sparkles size={13} className="cdx-dash__suggestion-ic" />
                      <span>{text}</span>
                    </div>
                    <button
                      type="button"
                      className="cdx-dash__suggestion-dismiss"
                      onClick={(e) => dismissSuggestion(idx, e)}
                      aria-label="Dismiss suggestion"
                      title="Dismiss"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <p className="cdx-dash__disclaimer">Codexa is an AI and can make mistakes.</p>
          </div>
        ) : (
          <>
            <div className="cdx-dash__stream" role="log" aria-live="polite" ref={streamRef}>
              <MessageList
                tasks={tasks}
                revertState={revertState}
                onRevert={onRevert}
                onOpenFile={handleOpenFile}
                turnOffset={turnOffset}
                sessionId={shownSessionId}
              />
            </div>
            <>
              <ArtifactsBar scope="assistant" />
              <div className="cdx-dash__composer">
                  <BackgroundCommandsStrip taskId={tasks[tasks.length - 1]?.taskId} />
                  <Composer
                    onSend={(t, ctx, atts) => send(t, ctx, atts)}
                    placeholder="Ask Codexa…"
                    busy={busy}
                    workspace="assistant"
                    onCancel={stopShownSession}
                    models={provider.models}
                    activeModel={provider.activeModel}
                    onModelChange={provider.setModel}
                    effort={provider.effort}
                    onEffortChange={provider.setEffort}
                    supportsReasoning={provider.supportsReasoning}
                    efforts={provider.efforts}
                    activity={activity}
                  />
                <p className="cdx-dash__disclaimer">Codexa is an AI and can make mistakes.</p>
              </div>
            </>
          </>
        )}
        </SubagentFocusSwitch>
      </section>

      {/* Right Column: cleanly houses dock header, render dock & side rail without overlapping */}
      {isRightVisible && (
        <div className="cdx-dash__right">
          <div className="cdx-dash__right-header">
            <div className="cdx-dash__dock-switcher" role="tablist" aria-label="Workspace Dock views">
              <button
                type="button"
                role="tab"
                aria-selected={!showDock}
                className={`cdx-dash__dock-btn ${!showDock ? 'active' : ''}`}
                onClick={() => setDockView('overview')}
                title="Overview (Activity, Sessions, Agent Communications, Recent Tasks, Files)"
              >
                <LayoutDashboard size={13} />
                <span>Overview</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={showDock && territory.isOpen}
                className={`cdx-dash__dock-btn ${showDock && territory.isOpen ? 'active' : ''}`}
                onClick={() => {
                  if (showDock && territory.isOpen) {
                    territory.closeTerritory()
                  } else {
                    setDockView('dock')
                    territory.openTerritory()
                  }
                }}
                title="Toggle Agent Territory"
              >
                <Users size={13} />
                <span>Territory</span>
                {territory.teamCount > 0 && (
                  <span className="cdx-dash__dock-badge">{territory.teamCount}</span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={showDock && browserCtrl.active}
                className={`cdx-dash__dock-btn ${showDock && browserCtrl.active ? 'active' : ''}`}
                onClick={() => {
                  if (showDock && browserCtrl.active) {
                    browserCtrl.close()
                  } else {
                    setDockView('dock')
                    if (!browserCtrl.active) browserCtrl.open()
                  }
                }}
                title="Toggle Browser"
              >
                <Globe size={13} />
                <span>Browser</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={showDock && whiteboardCtrl.active}
                className={`cdx-dash__dock-btn ${showDock && whiteboardCtrl.active ? 'active' : ''}`}
                onClick={() => {
                  if (showDock && whiteboardCtrl.active) {
                    whiteboardCtrl.close()
                  } else {
                    setDockView('dock')
                    if (!whiteboardCtrl.active) whiteboardCtrl.open()
                  }
                }}
                title="Toggle Whiteboard"
              >
                <PenTool size={13} />
                <span>Whiteboard</span>
              </button>
            </div>
            <button
              type="button"
              className="cdx-dash__dock-btn cdx-dash__dock-btn--close"
              onClick={() => {
                setRightPanelOpen(false)
                setUserOpenedDock(false)
                setDockView('overview')
                territory.closeTerritory()
                if (browserCtrl.active) browserCtrl.close()
                if (whiteboardCtrl.active) whiteboardCtrl.close()
              }}
              title="Close Side Panel"
              aria-label="Close Side Panel"
            >
              <PanelRightClose size={14} />
            </button>
          </div>

          {showDock ? (
            <RenderDock
              workspace="assistant"
              browser={browserCtrl}
              whiteboard={whiteboardCtrl}
              files={fileTabs.files}
              onCloseFile={fileTabs.close}
              artifacts={artifacts.artifacts}
              onCloseArtifact={artifacts.close}
              leadingTabs={territory.leadingTabs}
              focusLeading={territory.focusLeading}
              onCloseLeading={() => territory.closeTerritory()}
            />
          ) : (
          <aside className="cdx-dash__secondary">
            <ActivityPanel />

            <Panel title="Sessions">
              <div className="cdx-search">
                <Search size={13} className="cdx-search__icon" />
                <input
                  ref={sessionSearchRef}
                  id="cdx-dash-session-search"
                  className="cdx-search__input"
                  placeholder="Search sessions…"
                  value={sessionQuery}
                  onChange={(e) => {
                    setSessionQuery(e.target.value)
                    setDisplayLimit(SESSION_PAGE_SIZE)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && sessionQuery) {
                      e.stopPropagation()
                      setSessionQuery('')
                    }
                  }}
                  aria-label="Search sessions"
                />
                {sessionQuery && (
                  <button
                    type="button"
                    className="cdx-search__clear"
                    onClick={() => setSessionQuery('')}
                    aria-label="Clear session search"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
              <p className="cdx-sess-count" aria-live="polite">
                {debouncedQuery.trim()
                  ? `Showing ${visibleSessions.length} of ${filteredSessions.length} matching`
                  : `Showing ${visibleSessions.length} of ${filteredSessions.length} sessions`}
                {` · ${sessions.length} loaded`}
                {indexingMessages ? ' · searching messages…' : ''}
              </p>
              <div className="cdx-sess-export-row">
                <button
                  type="button"
                  className="cdx-sess-export-btn"
                  onClick={exportSession}
                  disabled={!canExport}
                  aria-label="Export shown session as Markdown"
                  title={canExport ? 'Download the shown session as a Markdown file' : 'Open a session to export it'}
                >
                  <Download size={12} />
                  <span>Export session (.md)</span>
                </button>
                <button
                  type="button"
                  className="cdx-sess-export-btn"
                  onClick={copyTranscript}
                  disabled={!canExport}
                  aria-label="Copy shown session transcript as plain text"
                  title={canExport ? 'Copy the shown session transcript' : 'Open a session to copy it'}
                >
                  <Copy size={12} />
                  <span>Copy transcript</span>
                </button>
              </div>
              {archivedCount > 0 && (
                <button
                  type="button"
                  className="cdx-sess-archived-toggle"
                  onClick={() => setShowArchived((v) => !v)}
                  aria-expanded={showArchived}
                >
                  {showArchived ? 'Hide archived' : `Show archived (${archivedCount})`}
                </button>
              )}
              <div className="cdx-sess-list" role="list" aria-label="Sessions">
                {filteredSessions.length === 0 ? (
                  debouncedQuery.trim() ? (
                    <p className="cdx-dash__muted">
                      No sessions match “{debouncedQuery.trim()}”.{' '}
                      <button
                        type="button"
                        className="cdx-sess-clear"
                        onClick={() => setSessionQuery('')}
                      >
                        Clear search
                      </button>
                    </p>
                  ) : (
                    <p className="cdx-dash__muted">No sessions</p>
                  )
                ) : (
                  visibleSessions.map((s) => {
                    const active = s.id === shownSessionId
                    const title = displayTitle(s, sessionMeta)
                    const pinned = isPinned(s.id, sessionMeta)
                    const archived = isArchived(s.id, sessionMeta)
                    return (
                      <div
                        key={s.id}
                        role="listitem"
                        className={`cdx-sess-row${active ? ' cdx-sess-row--active' : ''}`}
                        style={{ ['--ws-color' as string]: WORKSPACE_ACCENT[s.workspace] }}
                      >
                        <button
                          type="button"
                          className="cdx-sess-row__open"
                          aria-current={active ? 'true' : undefined}
                          title={title}
                          onClick={() => void codexa.restoreSession(s.id).catch(() => pushToast('Failed to open session', 'error'))}
                        >
                          <span className="cdx-sess-row__dot" />
                          <span className="cdx-sess-row__body">
                            <span className="cdx-sess-row__title">
                              {pinned && <Pin size={11} className="cdx-sess-row__pin" aria-label="Pinned" />}
                              {title}
                            </span>
                          </span>
                          <span className="cdx-sess-row__time">{formatRelativeTime(s.createdAt)}</span>
                        </button>
                        <span className="cdx-sess-row__actions">
                          <button
                            type="button"
                            className="cdx-sess-row__action"
                            onClick={() => onSessionMetaChange?.(s.id, { pinned: !pinned })}
                            aria-label={pinned ? `Unpin session: ${title}` : `Pin session: ${title}`}
                            aria-pressed={pinned}
                            title={pinned ? 'Unpin' : 'Pin'}
                          >
                            <Pin size={12} />
                          </button>
                          <button
                            type="button"
                            className="cdx-sess-row__action"
                            onClick={() => onSessionMetaChange?.(s.id, { archived: !archived })}
                            aria-label={archived ? `Unarchive session: ${title}` : `Archive session: ${title}`}
                            aria-pressed={archived}
                            title={archived ? 'Unarchive' : 'Archive'}
                          >
                            <Archive size={12} />
                          </button>
                          <button
                            type="button"
                            className="cdx-sess-row__action"
                            onClick={() => openRename(s)}
                            aria-label={`Rename session: ${title}`}
                            title="Rename"
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            className="cdx-sess-row__action cdx-sess-row__action--danger"
                            onClick={() => setDeleteTarget(s)}
                            aria-label={`Delete session: ${title}`}
                            title="Delete"
                          >
                            <Trash2 size={12} />
                          </button>
                        </span>
                      </div>
                    )
                  })
                )}
              </div>
              {visibleSessions.length < filteredSessions.length && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setDisplayLimit((v) => v + SESSION_PAGE_SIZE)}
                >
                  Load more ({filteredSessions.length - visibleSessions.length} remaining)
                </Button>
              )}
              {visibleSessions.length >= filteredSessions.length && mayHaveMoreOnDisk && nextFetchLimit && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setFetchLimit(nextFetchLimit)}
                >
                  Load more sessions from disk
                </Button>
              )}
            </Panel>

            <Panel title="Agent Communications" icon={<Network size={14} />}>
              <AgentCommPanel records={network} />
            </Panel>

            <Panel title="Recent tasks" icon={<History size={14} />}>
              <EpisodesPanel episodes={episodes} />
            </Panel>

            <Panel title="Files" icon={<FolderOpen size={14} />}>
              <WorkspaceFilesPane workspace="assistant" tree={wsFiles.tree} />
            </Panel>
          </aside>
          )}
        </div>
      )}

      {/* Rename is a display-only override (see sessionMeta.ts): it sets the
          durable `custom_title`, never the stored title — so the agent's
          auto-titling keeps working on the underlying title. */}
      <Modal
        open={renameTarget !== null}
        onClose={() => setRenameTarget(null)}
        title="Rename session"
        description={renameTarget ? `Rename “${displayTitle(renameTarget, sessionMeta)}”. This only changes how it appears in your lists. Leave empty to clear the rename and show the original title again.` : undefined}
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setRenameTarget(null)}>
              Cancel
            </Button>
            <Button variant="solid" size="sm" onClick={saveRename}>
              Save
            </Button>
          </>
        }
      >
        <input
          className="cdx-search__input"
          value={renameDraft}
          onChange={(e) => setRenameDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') saveRename()
          }}
          aria-label="Session name"
          autoFocus
        />
      </Modal>

      <Modal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="Delete session?"
        description={
          deleteTarget
            ? `Delete “${displayTitle(deleteTarget, sessionMeta)}”? Its content is saved to the knowledge graph first, then the transcript is permanently removed.`
            : undefined
        }
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button variant="danger" size="sm" onClick={confirmDeleteSession}>
              Delete session
            </Button>
          </>
        }
      >
        <p className="cdx-dash__muted">This cannot be undone.</p>
      </Modal>
    </div>
  )
}

/** Episode outcome → icon + accent color */
const OUTCOME_META: Record<EpisodeOutcome, { icon: typeof CheckCircle2; color: string; label: string }> = {
  end_turn: { icon: CheckCircle2, color: 'var(--cdx-state-success-text)', label: 'Completed' },
  max_steps: { icon: CircleSlash, color: 'var(--cdx-state-warning-text)', label: 'Hit step limit' },
  cancelled: { icon: CircleSlash, color: 'var(--cdx-text-muted)', label: 'Cancelled' },
  error: { icon: XCircle, color: 'var(--cdx-state-error-text)', label: 'Error' }
}

function EpisodesPanel({ episodes }: { episodes: Episode[] }) {
  if (episodes.length === 0) {
    return <p className="cdx-dash__muted">No tasks recorded yet. Completed work shows up here.</p>
  }
  return (
    <div className="cdx-episodes">
      {episodes.map((ep) => {
        const meta = OUTCOME_META[ep.outcome]
        const Icon = meta.icon
        return (
          <div key={ep.id} className="cdx-episode" title={ep.summary}>
            <span className="cdx-episode__outcome" style={{ color: meta.color }} title={meta.label}>
              <Icon size={14} />
            </span>
            <div className="cdx-episode__body">
              <span className="cdx-episode__goal">{ep.goal}</span>
              <span className="cdx-episode__meta">
                <span className="cdx-episode__ws" style={{ color: WORKSPACE_ACCENT[ep.workspace] }}>{ep.workspace}</span>
                <span>· {formatRelativeTime(ep.endedAt)}</span>
                {ep.toolsUsed.length > 0 && (
                  <span
                    className="cdx-episode__tools"
                    title={`${ep.toolsUsed.length} tool${ep.toolsUsed.length === 1 ? '' : 's'} used: ${ep.toolsUsed.join(', ')}`}
                  >
                    <Wrench size={10} /> {ep.toolsUsed.length}
                  </span>
                )}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}

const COMM_META: Record<AgentCommRecord['status'], { color: string; label: string }> = {
  sent: { color: 'var(--cdx-text-muted)', label: 'Sent' },
  responded: { color: 'var(--cdx-state-success-text)', label: 'Replied' },
  timeout: { color: 'var(--cdx-state-warning-text)', label: 'Timed out' },
  failed: { color: 'var(--cdx-state-error-text)', label: 'Failed' },
  declined: { color: 'var(--cdx-state-warning-text)', label: 'Declined' }
}

function clipText(s: string, max: number): string {
  const clean = (s ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function AgentCommPanel({ records }: { records: AgentCommRecord[] }) {
  if (records.length === 0) {
    return (
      <p className="cdx-dash__muted">
        No agent-to-agent messages yet.
      </p>
    )
  }
  return (
    <div className="cdx-comm">
      {records.map((r) => {
        const meta = COMM_META[r.status]
        const detail = r.status === 'responded' ? r.response : r.error
        return (
          <div key={r.id} className="cdx-comm__row" title={detail ?? ''}>
            <div className="cdx-comm__head">
              <span className="cdx-comm__ws" style={{ color: WORKSPACE_ACCENT[r.fromWorkspace] }}>{r.fromWorkspace}</span>
              <ArrowRight size={11} className="cdx-comm__arrow" aria-hidden />
              <span className="cdx-comm__ws cdx-comm__ws--to" style={{ color: WORKSPACE_ACCENT[r.toWorkspace] }}>
                {r.toWorkspace}{r.toConversation ? ` · ${clipText(r.toConversation, 18)}` : ''}
              </span>
              <span className="cdx-comm__status" style={{ color: meta.color }}>
                {r.status === 'sent' ? <Loader2 size={10} className="cdx-spin" aria-hidden /> : null}{meta.label}
              </span>
            </div>
            <span className="cdx-comm__intent">{clipText(r.intent, 120)}</span>
            {detail ? <span className="cdx-comm__detail">{clipText(detail, 160)}</span> : null}
          </div>
        )
      })}
    </div>
  )
}

function Panel({
  title,
  icon,
  children
}: {
  title: string
  icon?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="cdx-panel">
      <header className="cdx-panel__head">
        {icon && <span className="cdx-panel__icon">{icon}</span>}
        <h3 className="cdx-panel__title">{title}</h3>
      </header>
      <div className="cdx-panel__body">{children}</div>
    </section>
  )
}

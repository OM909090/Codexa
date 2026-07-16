import { useEffect, useMemo, useRef, useState } from 'react'
import {
  FolderSearch,
  Globe,
  Monitor,
  Search,
  AppWindow,
  History,
  CheckCircle2,
  XCircle,
  CircleSlash,
  Wrench
} from 'lucide-react'
import type { AppEntry, Episode, EpisodeOutcome, SessionEntry } from '@shared/ipc'
import { parseSessionWorkspace, type WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { useAgentStream } from '../hooks/useAgentStream'
import { useProviderControls } from '../hooks/useProviderControls'
import { useMicCapture } from '../hooks/useMicCapture'
import { useAgentControl } from '../hooks/useAgentControl'
import { useEpisodes } from '../hooks/useEpisodes'
import { Composer, type Suggestion } from '../components/Composer'
import { AgentBrowserPane } from './AgentBrowserPane'
import { MessageList } from '../components/MessageList'
import { ArtifactsBar } from '../components/ArtifactsBar'
import { formatRelativeTime } from '../lib/format'
import { WORKSPACE_ACCENT } from '../lib/routes'
import { pushToast } from '../components/Toast'
import './Dashboard.css'

const SUGGESTIONS: Suggestion[] = [
  { id: 'explain', label: 'Explain my project', icon: <FolderSearch size={14} />, prompt: 'Explain the structure of my project' },
  { id: 'todos', label: 'Find TODOs', icon: <Search size={14} />, prompt: 'Find all TODO comments in my codebase' },
  { id: 'web', label: 'Web search', icon: <Globe size={14} />, prompt: "What's new in React 19?" },
  { id: 'screenshot', label: 'Screenshot', icon: <Monitor size={14} />, prompt: 'Take a screenshot of my desktop' }
]

interface DashboardProps {
  onSessionActivity?: () => void
}

export function Dashboard({ onSessionActivity }: DashboardProps) {
  const { tasks, clear } = useAgentStream('assistant')
  const provider = useProviderControls()
  const mic = useMicCapture()
  // Episodic memory across ALL workspaces — the recallable record of completed
  // tasks (goal + outcome + tools/files). Previously persisted but never shown.
  const episodes = useEpisodes(undefined, 8)
  const browserCtrl = useAgentControl('assistant', 'browser')
  const [sessions, setSessions] = useState<SessionEntry[]>([])
  const [apps, setApps] = useState<AppEntry[]>([])
  const [sessionQuery, setSessionQuery] = useState('')
  const [appQuery, setAppQuery] = useState('')
  const streamRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa.listSessions(50).then((s) => alive && setSessions(s))
    void codexa.listSessionState().then((s) => {
      if (!alive) return
      // After a restart the backend re-registers the last ACTIVE session per
      // workspace (SessionService.restoreActiveSessions). Attach the dashboard
      // to the assistant one so the conversation the user was last working in
      // (including the voice session, if that was most recent) is shown again —
      // instead of a blank/new chat. onSessionHistory then hydrates the timeline
      // + sets activeSessionId. Only on mount, and only if nothing is active yet.
      const assistant = s.find((e) => e.workspace === 'assistant')
      if (assistant) void codexa.restoreSession(assistant.sessionId).catch(() => undefined)
    })
    void codexa.listApps().then((a) => alive && setApps(a))
    const unsubCreated = codexa.onSessionCreated(() => {
      void codexa.listSessions(50).then((s) => alive && setSessions(s))
    })
    // Restoring an assistant session (incl. the permanent voice session opened
    // when island mode starts) makes it active → show its real persisted usage,
    // and refresh the nav list so a newly-surfaced session (e.g. voice) appears.
    const unsubHistory = codexa.onSessionHistory((id) => {
      if (parseSessionWorkspace(id) === 'assistant') {
        void codexa.listSessions(50).then((s) => alive && setSessions(s))
      }
    })
    return () => {
      alive = false
      unsubCreated()
      unsubHistory()
    }
  }, [])

  // Clear the timeline when a fresh assistant session is created, so the prior
  // conversation's turns don't linger in the new chat and tasks[] doesn't grow
  // unbounded across "New chat" clicks (mirrors CodeWorkspace).
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionCreated((id) => {
      if (parseSessionWorkspace(id) === 'assistant') clear()
    })
  }, [clear])

  // Auto-follow the conversation: keep the latest agent output in view while it
  // streams, unless the user has scrolled up to read earlier messages.
  useEffect(() => {
    const el = streamRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160
    if (nearBottom) el.scrollTop = el.scrollHeight
  }, [tasks])

  const send = (text: string, ctx?: { webSearch?: boolean }, attachments?: import('@shared/ipc').ChatAttachment[]) => {
    if (!hasBridge) {
      pushToast('Backend bridge unavailable', 'error')
      return
    }
    // The web-search toggle nudges the agent to use its browser/search tools.
    const finalText = ctx?.webSearch ? `Use web search to answer this: ${text}` : text
    void codexa.sendTask(finalText, attachments).catch(() => pushToast('Failed to send task', 'error'))
    onSessionActivity?.()
  }

  const cancelWorkspace = (ws: WorkspaceId) => {
    void codexa.cancelWorkspace(ws).catch(() => pushToast('Failed to stop workspace', 'error'))
  }

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase()
    // The assistant dashboard only lists assistant-workspace sessions.
    const scoped = sessions.filter((s) => s.workspace === 'assistant')
    const list = q ? scoped.filter((s) => s.title.toLowerCase().includes(q)) : scoped
    return [...list].sort((a, b) => b.createdAt - a.createdAt).slice(0, 20)
  }, [sessions, sessionQuery])

  const filteredApps = useMemo(() => {
    const q = appQuery.trim().toLowerCase()
    return (q ? apps.filter((a) => a.name.toLowerCase().includes(q)) : apps).slice(0, 24)
  }, [apps, appQuery])

  const isEmpty = tasks.length === 0
  // The assistant is busy while any of its tasks is still running — used to
  // block re-prompting and surface the Stop button in the composer.
  const busy = tasks.some((t) => t.status === 'running')

  return (
    <div className={`cdx-dash ${browserCtrl.active ? 'cdx-dash--browser' : ''}`}>
      <section className="cdx-dash__primary">
        <div className="cdx-dash__stream" role="log" aria-live="polite" ref={streamRef}>
          {isEmpty ? (
            <div className="cdx-dash__empty" aria-hidden="true" />
          ) : (
            <MessageList tasks={tasks} />
          )}
        </div>
        {/* Assistant-scoped shared artifacts (§2.15): surface hand-off artifacts
            the assistant/subagents produce, not only the code workspace. Renders
            nothing until an assistant-scope artifact exists. */}
        <ArtifactsBar scope="assistant" />
        <div className="cdx-dash__composer">
          <Composer
            onSend={(t, ctx, atts) => send(t, ctx, atts)}
            suggestions={SUGGESTIONS}
            placeholder="Ask anything, or try a suggestion…"
            busy={busy}
            workspace="assistant"
            onCancel={() => cancelWorkspace('assistant')}
            onMic={mic.toggle}
            recording={mic.recording}
            models={provider.models}
            activeModel={provider.activeModel}
            onModelChange={provider.setModel}
            effort={provider.effort}
            onEffortChange={provider.setEffort}
            supportsReasoning={provider.supportsReasoning}
            efforts={provider.efforts}
            onBrowser={browserCtrl.open}
          />
        </div>
      </section>

      {browserCtrl.active && (
        <AgentBrowserPane
          workspace="assistant"
          prompt={browserCtrl.prompt}
          onClose={browserCtrl.close}
        />
      )}

      <aside className="cdx-dash__secondary">

        {/* Sessions */}
        <Panel title="Sessions">
          <div className="cdx-search">
            <Search size={13} className="cdx-search__icon" />
            <input
              className="cdx-search__input"
              placeholder="Search sessions…"
              value={sessionQuery}
              onChange={(e) => setSessionQuery(e.target.value)}
              aria-label="Search sessions"
            />
          </div>
          <div className="cdx-sess-list">
            {filteredSessions.length === 0 ? (
              <p className="cdx-dash__muted">No sessions</p>
            ) : (
              filteredSessions.map((s) => (
                <button
                  key={s.id}
                  className="cdx-sess-row"
                  style={{ ['--ws-color' as string]: WORKSPACE_ACCENT[s.workspace] }}
                  onClick={() => void codexa.restoreSession(s.id).catch(() => pushToast('Failed to open session', 'error'))}
                >
                  <span className="cdx-sess-row__dot" />
                  <span className="cdx-sess-row__body">
                    <span className="cdx-sess-row__title">{s.title}</span>
                    <span className="cdx-sess-row__meta">{s.workspace}</span>
                  </span>
                  <span className="cdx-sess-row__time">{formatRelativeTime(s.createdAt)}</span>
                </button>
              ))
            )}
          </div>
        </Panel>

        {/* App launcher */}
        <Panel title="Applications">
          <div className="cdx-search">
            <Search size={13} className="cdx-search__icon" />
            <input
              className="cdx-search__input"
              placeholder="Search apps…"
              value={appQuery}
              onChange={(e) => setAppQuery(e.target.value)}
              aria-label="Search applications"
            />
          </div>
          {filteredApps.length === 0 ? (
            <p className="cdx-dash__muted">No applications found</p>
          ) : (
            <div className="cdx-applauncher">
              {filteredApps.map((a) => (
                <button
                  key={a.id}
                  className="cdx-app-tile"
                  // Include the app's actual launch command (from its .desktop
                  // Exec= field) so the agent runs it directly instead of
                  // guessing a shell command from the display name alone —
                  // guessed commands routinely don't match the real binary
                  // (e.g. "Visual Studio Code" → `code`, not `visual-studio-code`).
                  onClick={() => send(`Open the application "${a.name}" (launch command: ${a.exec}).`)}
                  title={a.name}
                >
                  <span className="cdx-app-tile__icon">
                    {a.icon ? (
                      <img
                        src={a.icon}
                        alt=""
                        // A broken/missing .desktop icon path would otherwise
                        // render the browser's broken-image glyph; hide it and
                        // reveal the AppWindow fallback beside it instead.
                        onError={(e) => {
                          e.currentTarget.style.display = 'none'
                          const fb = e.currentTarget.nextElementSibling as HTMLElement | null
                          if (fb) fb.style.display = ''
                        }}
                      />
                    ) : null}
                    <AppWindow size={18} style={{ display: a.icon ? 'none' : undefined }} />
                  </span>
                  <span className="cdx-app-tile__name">{a.name}</span>
                </button>
              ))}
            </div>
          )}
        </Panel>

        <Panel title="Recent tasks" icon={<History size={14} />}>
          <EpisodesPanel episodes={episodes} />
        </Panel>
      </aside>
    </div>
  )
}

/** Episode outcome → icon + accent color, so success/abort/error read at a glance. */
const OUTCOME_META: Record<EpisodeOutcome, { icon: typeof CheckCircle2; color: string; label: string }> = {
  end_turn: { icon: CheckCircle2, color: 'var(--cdx-state-success-text)', label: 'Completed' },
  max_steps: { icon: CircleSlash, color: 'var(--cdx-state-warning-text)', label: 'Hit step limit' },
  cancelled: { icon: CircleSlash, color: 'var(--cdx-text-muted)', label: 'Cancelled' },
  error: { icon: XCircle, color: 'var(--cdx-state-error-text)', label: 'Error' }
}

/**
 * Renders the agent's recent episodic memory — each completed task with its
 * goal, outcome, when it finished, and the tools it used. This is the UI for a
 * fully-built backend recall system that previously had none.
 */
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
                  <span className="cdx-episode__tools"><Wrench size={10} /> {ep.toolsUsed.length}</span>
                )}
              </span>
            </div>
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


import { swallow } from '@shared/swallow'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  FolderSearch,
  Globe,
  Monitor,
  Search,
  History,
  CheckCircle2,
  XCircle,
  CircleSlash,
  Wrench,
  Network,
  Loader2,
  ArrowRight,
  FolderOpen
} from 'lucide-react'
import type { Episode, EpisodeOutcome, SessionEntry } from '@shared/ipc'
import { parseSessionWorkspace, type AgentCommRecord } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { useAgentStream } from '../hooks/useAgentStream'
import { deriveAgentActivity } from '../lib/agentActivity'
import { useProviderControls } from '../hooks/useProviderControls'
import { useAgentControl } from '../hooks/useAgentControl'
import { useFileTabs } from '../hooks/useFileTabs'
import { useRenderArtifacts } from '../hooks/useRenderArtifacts'
import { useEpisodes } from '../hooks/useEpisodes'
import { useAgentComm } from '../hooks/useAgentComm'
import { useWorkspaceFiles } from '../hooks/useWorkspaceFiles'
import { Composer, type Suggestion } from '../components/Composer'
import { RenderDock } from './RenderDock'
import { WorkspaceFilesPane } from './WorkspaceFilesPane'
import { MessageList } from '../components/MessageList'
import { useDrillIn } from '../hooks/useDrillIn'
import { useRevert } from '../hooks/useRevert'
import { ArtifactsBar } from '../components/ArtifactsBar'
import { ActivityPanel } from '../components/ActivityPanel'
import { formatRelativeTime, errorText } from '../lib/format'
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
  const { tasks, clear, turnOffset } = useAgentStream('assistant')
  const { entries: revertState, revert: onRevert } = useRevert('assistant')
  const provider = useProviderControls()
  // Episodic memory across ALL workspaces — the recallable record of completed
  // tasks (goal + outcome + tools/files). Previously persisted but never shown.
  const episodes = useEpisodes(undefined, 8)
  // Live inter-agent network traffic (assistant ↔ whatsapp/telegram/code) — the
  // "who asked whom to do what, and the reply" trail, shown on the right rail.
  const network = useAgentComm(20)
  // The workspace's central file store (a compact rail panel, not a dock tab —
  // browsing the list must not force the render area open; picking a file does).
  const wsFiles = useWorkspaceFiles('assistant')
  const browserCtrl = useAgentControl('assistant', 'browser')
  const fileTabs = useFileTabs('assistant')
  const artifacts = useRenderArtifacts('assistant')
  // Agent whiteboard (tldraw), right-docked in-place like the browser/file panes.
  const whiteboardCtrl = useAgentControl('assistant', 'whiteboard')
  const [sessions, setSessions] = useState<SessionEntry[]>([])
  const [sessionQuery, setSessionQuery] = useState('')
  const streamRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    // Every session-list read is guarded: an IPC rejection without a `.catch`
    // is an UNHANDLED promise rejection, and the app's global backstop logged
    // it as an app error with no idea which view caused it.
    const refreshSessions = (): void => {
      void codexa
        .listSessions(50)
        .then((s) => alive && setSessions(s))
        .catch((err) => swallow(err, 'ui.list_sessions_failed', { workspace: 'assistant' }, 'warn'))
    }
    refreshSessions()
    void codexa
      .listSessionState()
      .then((s) => {
        if (!alive) return
        // After a restart the backend re-registers the last ACTIVE session per
        // workspace (SessionService.restoreActiveSessions). Attach the dashboard
        // to the assistant one so the conversation the user was last working in
        // (including the voice session, if that was most recent) is shown again —
        // instead of a blank/new chat. onSessionHistory then hydrates the timeline
        // + sets activeSessionId. Only on mount, and only if nothing is active yet.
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
    // Restoring an assistant session (incl. the permanent voice session opened
    // when island mode starts) makes it active → show its real persisted usage,
    // and refresh the nav list so a newly-surfaced session (e.g. voice) appears.
    const unsubHistory = codexa.onSessionHistory((id) => {
      if (parseSessionWorkspace(id) === 'assistant') {
        refreshSessions()
      }
    })
    // A session deleted from the sidebar (or by a backend cascade) must leave
    // this list as well — it stayed here, clickable, until the next remount.
    const unsubDeleted = codexa.onSessionDeleted(() => {
      refreshSessions()
    })
    return () => {
      alive = false
      unsubCreated()
      unsubHistory()
      unsubDeleted()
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
    // The REAL reason matters here: an unsupported attachment (a video, an
    // audio file) is rejected by the gateway with a precise message, and the
    // generic toast threw that away — the user lost their prompt and was told
    // only that the task failed.
    void codexa
      .sendTask(finalText, attachments)
      .catch((err: unknown) => pushToast(`Failed to send: ${errorText(err, 'unknown error')}`, 'error', 7000))
    onSessionActivity?.()
  }

  // Stop what is running in the SHOWN session only. `tasks` is already scoped
  // to this session by useAgentStream. Stopping the whole workspace also killed
  // work running in the user's other assistant sessions.
  const stopShownSession = () => {
    const running = tasks.filter((t) => t.status === 'running').map((t) => t.taskId)
    if (running.length === 0) return
    void Promise.all(running.map((id) => codexa.cancelTask(id))).catch(() => pushToast('Failed to stop the task', 'error'))
  }

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase()
    // The assistant dashboard only lists assistant-workspace sessions.
    const scoped = sessions.filter((s) => s.workspace === 'assistant')
    const list = q ? scoped.filter((s) => s.title.toLowerCase().includes(q)) : scoped
    return [...list].sort((a, b) => b.createdAt - a.createdAt).slice(0, 20)
  }, [sessions, sessionQuery])

  const isEmpty = tasks.length === 0
  // The assistant is busy while any of its tasks is still running — used to
  // block re-prompting and surface the Stop button in the composer.
  const runningTask = tasks.find((t) => t.status === 'running')
  const busy = runningTask !== undefined
  // Live phase (Thinking / Searching the web / …) shown near the input.
  const activity = deriveAgentActivity(runningTask)
  // True while a subagent is drilled into for this workspace — the drill-in owns
  // the whole chat column, so the master composer/artifacts bar are suppressed.
  const subOpen = Boolean(useDrillIn('assistant'))

  return (
    <div className={`cdx-dash ${browserCtrl.active || whiteboardCtrl.active || fileTabs.files.length > 0 || artifacts.artifacts.length > 0 ? 'cdx-dash--browser' : ''}`}>
      <section className="cdx-dash__primary">
        <div className="cdx-dash__stream" role="log" aria-live="polite" ref={streamRef}>
          {isEmpty ? (
            <div className="cdx-dash__empty" aria-hidden="true" />
          ) : (
            <MessageList tasks={tasks} revertState={revertState} onRevert={onRevert} turnOffset={turnOffset} />
          )}
        </div>
        {/* Hidden while drilled into a subagent: that session renders its OWN
            transcript + scoped composer in the stream above, so the master
            composer and artifacts bar would be a second, conflicting input. */}
        {!subOpen && (
          <>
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
                onCancel={stopShownSession}
                models={provider.models}
                activeModel={provider.activeModel}
                onModelChange={provider.setModel}
                effort={provider.effort}
                onEffortChange={provider.setEffort}
                supportsReasoning={provider.supportsReasoning}
                efforts={provider.efforts}
                onBrowser={browserCtrl.open}
                onWhiteboard={whiteboardCtrl.open}
                activity={activity}
              />
            </div>
          </>
        )}
      </section>

      {/* Right column: the render dock (browser / whiteboard / files / artifacts)
          and the side-rail panels share ONE grid cell, stacked vertically, so the
          grid always has exactly two children. That stops the panels wrapping into
          an implicit row on top of the chat when a dock is open — instead they
          drop into the free space beneath the dock and scroll. */}
      <div className="cdx-dash__right">
      <RenderDock
        workspace="assistant"
        browser={browserCtrl}
        whiteboard={whiteboardCtrl}
        files={fileTabs.files}
        onCloseFile={fileTabs.close}
        artifacts={artifacts.artifacts}
        onCloseArtifact={artifacts.close}
      />

      <aside className="cdx-dash__secondary">

        {/* Live activity + channel health + the diagnostics drawer (Wave 2.7).
            Self-hiding: renders nothing unless a session is live, a channel has
            reported, or something has failed — so a healthy idle dashboard is
            visually unchanged. Mounting it is what makes the reported-error ring
            reachable at all; before this the component existed with zero uses. */}
        <ActivityPanel />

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
                    {/* This list is already scoped to the assistant workspace, so a
                        per-row "Assistant" label would be redundant noise — the
                        title carries the meaning; the time sits on the right. */}
                    <span className="cdx-sess-row__title">{s.title}</span>
                  </span>
                  <span className="cdx-sess-row__time">{formatRelativeTime(s.createdAt)}</span>
                </button>
              ))
            )}
          </div>
        </Panel>

        <Panel title="Agent Communications" icon={<Network size={14} />}>
          <AgentCommPanel records={network} />
        </Panel>

        <Panel title="Recent tasks" icon={<History size={14} />}>
          <EpisodesPanel episodes={episodes} />
        </Panel>

        {/* The workspace's central file store — every file the agent creates
            here lands in ONE folder, browsable as a compact tree. Clicking a
            file opens it in the render area (it does NOT force the area open
            just by existing, unlike a dock tab would). */}
        <Panel title="Files" icon={<FolderOpen size={14} />}>
          <WorkspaceFilesPane workspace="assistant" tree={wsFiles.tree} />
        </Panel>
      </aside>
      </div>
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

/** Relay status → label + accent so pending/success/failure read at a glance. */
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

/**
 * The agent-network trail: each inter-agent relay (from → to), the intent, live
 * status, and the reply/error. This is the UI for the `agent:comm` spine — the
 * owner sees exactly which agent asked which to do what, and what came back.
 */
function AgentCommPanel({ records }: { records: AgentCommRecord[] }) {
  if (records.length === 0) {
    return (
      <p className="cdx-dash__muted">
        No agent-to-agent messages yet. When one agent relays a task to another (for example, asking the
        WhatsApp agent to message a contact), it appears here.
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


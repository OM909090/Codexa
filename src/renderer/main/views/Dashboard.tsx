import { useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import {
  FolderSearch,
  Globe,
  Monitor,
  Search,
  Square,
  AppWindow,
  X,
  Activity,
  CalendarDays
} from 'lucide-react'
import type { AppEntry, ModelInfo, SessionEntry, SessionStateEntry, UsageSummary } from '@shared/ipc'
import { parseSessionWorkspace, type WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { useAgentStream } from '../hooks/useAgentStream'
import { useProviderControls } from '../hooks/useProviderControls'
import { useMicCapture } from '../hooks/useMicCapture'
import { useWorkspaceUsage } from '../hooks/useWorkspaceUsage'
import { useUsage, type ModelShare } from '../hooks/useUsage'
import { useActivitySnapshot } from '../hooks/useActivitySnapshot'
import { useAgentControl } from '../hooks/useAgentControl'
import { deriveFleet } from '../lib/deriveFleet'
import { Composer, type Suggestion } from '../components/Composer'
import { BrowserView } from './BrowserView'
import { MessageList } from '../components/MessageList'
import { ArtifactsBar } from '../components/ArtifactsBar'
import { ActivityPanel } from '../components/ActivityPanel'
import { formatCost, formatRelativeTime, formatTokens } from '../lib/format'
import { WORKSPACE_ACCENT } from '../lib/routes'
import { pushToast } from '../components/Toast'
import { fadeUp } from '../lib/motion'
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
  const wsUsage = useWorkspaceUsage()
  const { stats: usageStats, models: modelShares } = useUsage()
  const activity = useActivitySnapshot()
  const browserCtrl = useAgentControl('assistant', 'browser')
  const [sessions, setSessions] = useState<SessionEntry[]>([])
  // Live per-workspace session state (real ids + tool counts) from the backend.
  // Combined with the live activity snapshot into the fleet via deriveFleet —
  // never a synthesized `ws:${workspace}` placeholder (§2.29, Property 6).
  const [sessionState, setSessionState] = useState<SessionStateEntry[]>([])
  const [apps, setApps] = useState<AppEntry[]>([])
  const [sessionQuery, setSessionQuery] = useState('')
  const [appQuery, setAppQuery] = useState('')
  const [models, setModels] = useState<ModelInfo[]>([])
  const [activeModelId, setActiveModelId] = useState<string>('')
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [sessionUsage, setSessionUsage] = useState<UsageSummary>({ inputTokens: 0, outputTokens: 0, costUsd: 0 })
  // Input tokens of the most recent turn ≈ how full the context window currently
  // is (cumulative session tokens would wrongly peg the bar at 100%).
  const [lastInputTokens, setLastInputTokens] = useState(0)
  const streamRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa.listSessions(50).then((s) => alive && setSessions(s))
    void codexa.listSessionState().then((s) => {
      if (!alive) return
      setSessionState(s)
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
    const unsubCreated = codexa.onSessionCreated((id) => {
      void codexa.listSessions(50).then((s) => alive && setSessions(s))
      // A freshly-created assistant session becomes the active one → its usage
      // meter starts at 0 (per-session, not the global total).
      if (parseSessionWorkspace(id) === 'assistant') setActiveSessionId(id)
    })
    // Restoring an assistant session (incl. the permanent voice session opened
    // when island mode starts) makes it active → show its real persisted usage,
    // and refresh the nav list so a newly-surfaced session (e.g. voice) appears.
    const unsubHistory = codexa.onSessionHistory((id) => {
      if (parseSessionWorkspace(id) === 'assistant') {
        setActiveSessionId(id)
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

  // Per-session usage: fetch the active session's persisted totals and refresh
  // as tokens are reported, so each session shows its own usage.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    if (!activeSessionId) {
      setSessionUsage({ inputTokens: 0, outputTokens: 0, costUsd: 0 })
      setLastInputTokens(0)
      return
    }
    // New active session → its live context size is unknown until the next turn.
    setLastInputTokens(0)
    const refresh = () => {
      void codexa.getSessionUsage(activeSessionId).then((u) => alive && setSessionUsage(u))
    }
    refresh()
    const unsub = codexa.onAgentEvent((e) => {
      if ((e.type === 'usage' || e.type === 'done') && e.workspace === 'assistant') refresh()
      if (e.type === 'usage' && e.workspace === 'assistant') {
        if (e.inputTokens > 0) setLastInputTokens(e.inputTokens)
        // Resolve the meter even when the configured model is "auto": the event
        // carries the real model id that actually produced this response.
        if (e.model) setActiveModelId(e.model)
      }
    })
    return () => {
      alive = false
      unsub()
    }
  }, [activeSessionId])

  // Resolve the model list + the configured model for the usage meter. The
  // configured model may be empty ("auto"), in which case activeModelId is
  // filled from the real model id carried on each usage event below — so the
  // context meter resolves even in auto mode (Req 5.1) instead of staying blank.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const resolve = async () => {
      const [settings, ms] = await Promise.all([codexa.getSettings(), codexa.listModels()])
      if (!alive) return
      setModels(ms)
      if (settings.provider.model) setActiveModelId(settings.provider.model)
    }
    void resolve().catch(() => undefined)
    const unsub = codexa.onSettingsChanged(() => void resolve())
    return () => { alive = false; unsub() }
  }, [])

  // The active model's context window, derived from the resolved model id.
  const contextWindow = useMemo(
    () => models.find((m) => m.id === activeModelId)?.contextLength ?? null,
    [models, activeModelId]
  )

  // Keep the session-state (REAL ids + live tool counts) fresh alongside the
  // live activity snapshot. The snapshot changes identity on every real backend
  // transition (status change + tool_call), which is exactly when a fleet card's
  // status or tool count changes — so that's the cue to re-read listSessionState().
  // This replaces the old session_status merge that synthesized a fake
  // `ws:${workspace}` id (defect 1.29): both inputs to deriveFleet now carry
  // genuine backend session ids.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa.listSessionState().then((s) => alive && setSessionState(s))
    return () => {
      alive = false
    }
  }, [activity])

  // The fleet is the live per-workspace session list, bound to REAL session ids
  // from the activity snapshot + session state (never a placeholder). Selecting
  // a card therefore refers to exactly the session the sidebar/orchestrator use.
  const fleet = useMemo(() => deriveFleet(activity, sessionState), [activity, sessionState])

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

  // Per-session usage is fetched from the backend (persisted), so each session
  // shows its own cumulative tokens. The context bar shows how full the active
  // model's window is.
  const totalTokens = sessionUsage.inputTokens + sessionUsage.outputTokens
  const inputPct = totalTokens > 0 ? Math.round((sessionUsage.inputTokens / totalTokens) * 100) : 0
  // Guard on total: without it an empty session (0 tokens) would render the
  // output bar at 100% (100 - 0), implying usage that doesn't exist.
  const outputPct = totalTokens > 0 ? 100 - inputPct : 0
  const contextPct = contextWindow ? Math.min(100, Math.round((lastInputTokens / contextWindow) * 100)) : 0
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
          />
        </div>
      </section>

      {browserCtrl.active && (
        <section className="cdx-dash__browser">
          <div className="cdx-dash__browser-banner">
            <Globe size={13} /> Agent is browsing
            {browserCtrl.prompt ? ` — ${browserCtrl.prompt}` : ''}
            <button
              className="cdx-dash__browser-close"
              onClick={browserCtrl.close}
              aria-label="Close browser"
              title="Close browser"
            >
              <X size={13} />
            </button>
          </div>
          <div className="cdx-dash__browser-pane">
            <BrowserView workspace="assistant" />
          </div>
        </section>
      )}

      <aside className="cdx-dash__secondary">
        {/* Live "what's happening" strip (§2.30): consumes the same activity +
            channel-health spine (via deriveActivity) to surface which sessions
            are working right now and each channel's connection health. Renders
            nothing until something is live, so it stays out of the way. */}
        <ActivityPanel />

        {/* Fleet / session status */}
        <Panel title="Fleet" icon={<AppWindow size={14} />}>
          {fleet.length === 0 ? (
            <p className="cdx-dash__muted">No active workspaces</p>
          ) : (
            <div className="cdx-fleet">
              {fleet.map((f) => (
                <motion.div
                  key={f.sessionId}
                  className="cdx-fleet-card"
                  style={{ ['--ws-color' as string]: WORKSPACE_ACCENT[f.workspace] }}
                  variants={fadeUp}
                  initial="hidden"
                  animate="visible"
                >
                  <div className="cdx-fleet-card__bar">
                    <span className={`cdx-fleet-card__dot ${f.status}`} />
                    <span className="cdx-fleet-card__ws">{f.workspace}</span>
                    <span className="cdx-fleet-card__badge">{f.status}</span>
                    {f.status === 'running' && (
                      <button
                        className="cdx-fleet-card__stop"
                        onClick={() => cancelWorkspace(f.workspace)}
                        aria-label={`Stop ${f.workspace}`}
                      >
                        <Square size={11} fill="currentColor" />
                      </button>
                    )}
                  </div>
                  <div className="cdx-fleet-card__title">{f.title}</div>
                  <div className="cdx-fleet-card__meta">
                    <span>{f.toolCount} tools</span>
                  </div>
                </motion.div>
              ))}
            </div>
          )}
        </Panel>

        {/* Usage — current session (live; resets when a new session starts) */}
        <Panel title="Usage · this session">
          <div className="cdx-usage">
            <div className="cdx-usage__head">
              <span className="cdx-usage__total">{formatTokens(totalTokens)} tokens</span>
              <span className="cdx-usage__cost">{formatCost(sessionUsage.costUsd)}</span>
            </div>
            <div className="cdx-usage__bar">
              <div className="cdx-usage__bar-in" style={{ width: `${inputPct}%` }} />
              <div className="cdx-usage__bar-out" style={{ width: `${outputPct}%` }} />
            </div>
            <div className="cdx-usage__legend">
              <div className="cdx-usage__legend-row">
                <span className="cdx-usage__legend-dot in" /> input
                <span className="cdx-usage__legend-val">{formatTokens(sessionUsage.inputTokens)}</span>
              </div>
              <div className="cdx-usage__legend-row">
                <span className="cdx-usage__legend-dot out" /> output
                <span className="cdx-usage__legend-val">{formatTokens(sessionUsage.outputTokens)}</span>
              </div>
            </div>
            {contextWindow && (
              <div className="cdx-usage__context">
                <div className="cdx-usage__context-head">
                  <span>Context window</span>
                  <span>{contextPct}% · {formatTokens(contextWindow)}</span>
                </div>
                <div className="cdx-usage__ctx-bar">
                  <div className="cdx-usage__ctx-fill" style={{ width: `${contextPct}%` }} />
                </div>
              </div>
            )}
          </div>
        </Panel>

        {/* Usage this month — persistent, aggregated across ALL workspaces
            (survives restarts; does not reset per session). */}
        <Panel title="Usage this month" icon={<CalendarDays size={14} />}>
          <MonthlyUsagePanel stats={usageStats} models={modelShares} />
        </Panel>

        {/* Live usage by workspace */}
        <Panel title="Usage by workspace" icon={<Activity size={14} />}>
          <div className="cdx-wsusage">
            {wsUsage.grandTotal === 0 ? (
              <p className="cdx-dash__muted">No token usage yet this session.</p>
            ) : (
              wsUsage.list.map((u) => {
                const total = u.inputTokens + u.outputTokens
                const pct = wsUsage.grandTotal > 0 ? Math.round((total / wsUsage.grandTotal) * 100) : 0
                return (
                  <div key={u.workspace} className="cdx-wsusage__row" style={{ ['--ws-color' as string]: WORKSPACE_ACCENT[u.workspace] }}>
                    <div className="cdx-wsusage__head">
                      <span className={`cdx-wsusage__dot ${u.running ? 'running' : ''}`} />
                      <span className="cdx-wsusage__name">{u.workspace}</span>
                      <span className="cdx-wsusage__tok">{formatTokens(total)}</span>
                    </div>
                    <div className="cdx-wsusage__bar">
                      <div className="cdx-wsusage__fill" style={{ width: `${pct}%` }} />
                    </div>
                    <div className="cdx-wsusage__meta">
                      <span>↑ {formatTokens(u.inputTokens)} · ↓ {formatTokens(u.outputTokens)}</span>
                      <span>{formatCost(u.costUsd)}</span>
                    </div>
                  </div>
                )
              })
            )}
            {wsUsage.grandTotal > 0 && (
              <div className="cdx-wsusage__total">
                <span>Total (live)</span>
                <span>{formatTokens(wsUsage.grandTotal)} tokens</span>
              </div>
            )}
          </div>
        </Panel>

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
      </aside>
    </div>
  )
}

/**
 * Persistent monthly usage: the current calendar month's total tokens/cost
 * across ALL workspaces, a per-workspace breakdown, and the all-time total
 * beneath. Backed by SQLite (useUsageStats), so it never resets on a new
 * session or an app restart — the fix for "usage disappears".
 */
function MonthlyUsagePanel({ stats, models }: { stats: import('@shared/ipc').UsageStats; models: ModelShare[] }) {
  const cm = stats.currentMonth
  const monthTotal = cm.inputTokens + cm.outputTokens
  const label = formatMonthLabel(cm.month)
  const active = cm.byWorkspace.filter((w) => w.inputTokens + w.outputTokens > 0)
  const allTimeTotal = stats.allTime.inputTokens + stats.allTime.outputTokens

  return (
    <div className="cdx-musage">
      <div className="cdx-musage__head">
        <span className="cdx-musage__month">{label}</span>
        <span className="cdx-musage__cost">{formatCost(cm.costUsd)}</span>
      </div>
      <div className="cdx-musage__total">{formatTokens(monthTotal)} tokens</div>
      <div className="cdx-musage__split">
        ↑ {formatTokens(cm.inputTokens)} input · ↓ {formatTokens(cm.outputTokens)} output
      </div>

      {/* Detailed metrics (Req 4): request count, avg latency + avg reply size,
          and the provider-conditional cached/reasoning totals (shown only when
          the active provider actually reported them). */}
      <div className="cdx-musage__metrics">
        <Metric label="requests" value={String(cm.requests ?? 0)} />
        <Metric label="avg latency" value={formatLatency(cm.avgLatencyMs)} />
        <Metric label="avg reply" value={formatTokens(cm.avgResponseTokens ?? 0)} />
        {(cm.cachedTokens ?? 0) > 0 && <Metric label="cached" value={formatTokens(cm.cachedTokens ?? 0)} />}
        {(cm.reasoningTokens ?? 0) > 0 && <Metric label="reasoning" value={formatTokens(cm.reasoningTokens ?? 0)} />}
      </div>

      {active.length === 0 ? (
        <p className="cdx-dash__muted">No usage recorded yet this month.</p>
      ) : (
        <div className="cdx-musage__ws">
          {active.map((w) => {
            const total = w.inputTokens + w.outputTokens
            const pct = monthTotal > 0 ? Math.round((total / monthTotal) * 100) : 0
            return (
              <div
                key={w.workspace}
                className="cdx-musage__row"
                style={{ ['--ws-color' as string]: WORKSPACE_ACCENT[w.workspace] }}
              >
                <div className="cdx-musage__row-head">
                  <span className="cdx-musage__dot" />
                  <span className="cdx-musage__name">{w.workspace}</span>
                  <span className="cdx-musage__tok">{formatTokens(total)}</span>
                </div>
                <div className="cdx-musage__bar">
                  <div className="cdx-musage__fill" style={{ width: `${pct}%` }} />
                </div>
                <div className="cdx-musage__meta">
                  <span>↑ {formatTokens(w.inputTokens)} · ↓ {formatTokens(w.outputTokens)}</span>
                  <span>{formatCost(w.costUsd)}</span>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Model distribution (Req 4.4): share of this month's tokens per model. */}
      {models.length > 0 && (
        <div className="cdx-mdl">
          <div className="cdx-mdl__title">Models</div>
          {models.map((m) => (
            <div key={m.model} className="cdx-mdl__row">
              <div className="cdx-mdl__head">
                <span className="cdx-mdl__name" title={m.model}>{shortModel(m.model)}</span>
                <span className="cdx-mdl__pct">{m.pct}%</span>
              </div>
              <div className="cdx-mdl__bar">
                <div className="cdx-mdl__fill" style={{ width: `${m.pct}%` }} />
              </div>
              <div className="cdx-mdl__meta">
                <span>{formatTokens(m.inputTokens + m.outputTokens)} · {m.requests} req</span>
                <span>{formatCost(m.costUsd)}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="cdx-musage__alltime">
        <span>All time</span>
        <span>{formatTokens(allTimeTotal)} tokens · {formatCost(stats.allTime.costUsd)}</span>
      </div>
    </div>
  )
}

/** A single compact labelled metric cell in the monthly usage panel. */
function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="cdx-musage__metric">
      <span className="cdx-musage__metric-val">{value}</span>
      <span className="cdx-musage__metric-label">{label}</span>
    </div>
  )
}

/** Format a latency in ms as a compact string ("820ms" / "1.4s"); em-dash when
 *  no latency has been measured yet (0/undefined). */
function formatLatency(ms?: number): string {
  if (!ms || ms <= 0) return '—'
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

/** Drop a provider prefix for display ("anthropic/claude-sonnet" → "claude-sonnet"). */
function shortModel(id: string): string {
  const slash = id.lastIndexOf('/')
  return slash >= 0 ? id.slice(slash + 1) : id
}

/** `2026-06` → `June 2026`. Falls back to the raw key when unparseable. */
function formatMonthLabel(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month)
  if (!m) return month
  const year = Number(m[1])
  const idx = Number(m[2]) - 1
  const d = new Date(year, idx, 1)
  if (Number.isNaN(d.getTime())) return month
  return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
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


import { useMemo, useState } from 'react'
import { AlertTriangle, Activity, RefreshCw, Radio, Coins, Bug, Network, Clock, ChevronDown, ChevronRight, History, MonitorSmartphone } from 'lucide-react'
import type { AgentCommRecord, AppError, ReportedIssue, WorkspaceId } from '@shared/types'
import type { Episode, MonthlyUsage, ScheduleRunInfo, ScheduleWakeInfo, UsageSummary } from '@shared/ipc'
import { useControlRoom } from '../hooks/useControlRoom'
import { useDiagnostics } from '../hooks/useDiagnostics'
import { useComputerUseStatus } from '../hooks/useComputerUseStatus'
import { formatCost, formatDuration, formatRelativeTime, formatTokens, truncate } from '../lib/format'
import './ControlRoomView.css'

/**
 * The Control Room — Codexa's single observability surface.
 *
 * It AGGREGATES rather than re-collects: agent-reported issues + the relay graph
 * + usage come from {@link useControlRoom} (all reusing existing getters), and
 * the reported-error ring + failure counters from {@link useDiagnostics}. So the
 * page is a composition of signals the app already produced — one place to see
 * "what is moving and what is going wrong" across every workspace.
 */
export function ControlRoomView() {
  const { data, refresh } = useControlRoom()
  const { data: diag, failed: diagFailed, refresh: refreshDiag } = useDiagnostics()
  const { data: computerUse, failed: computerUseFailed, refresh: refreshComputerUse } = useComputerUseStatus()

  const totals = diag?.metrics.totals
  const allTime = data.usage?.allTime
  const month = data.usage?.currentMonth
  // The diagnostics counters are only a claim once a snapshot actually arrived
  // AND the latest fetch did not fail. Before that they were rendered as a
  // green `0` — "nothing is wrong" — from a snapshot that was never read.
  const diagKnown = diag !== null && !diagFailed
  const diagLoading = diag === null && !diagFailed

  const stats = useMemo(() => {
    const counter = (n: number | undefined, badTone: 'bad' | 'warn') =>
      diagKnown ? { value: n ?? 0, tone: n ? badTone : 'ok' } : { value: '—', tone: 'unknown' }
    return [
      // A FAILED source shows '—' in a neutral tone, never a green `0`. A zero
      // here is a strong claim ("nothing is wrong"), and it was being made from
      // an initial state that a swallowed fetch error had never overwritten.
      {
        icon: Bug,
        label: 'Reported issues',
        value: data.failed.issues ? '—' : data.issues.length,
        tone: data.failed.issues ? 'unknown' : data.issues.length ? 'warn' : 'ok'
      },
      { icon: AlertTriangle, label: 'Errors', ...counter(totals?.errors, 'bad') },
      { icon: Activity, label: 'Tool failures', ...counter(totals?.toolFailures, 'warn') },
      { icon: Radio, label: 'Channel drops', ...counter(totals?.channelDrops, 'warn') },
      {
        icon: Network,
        label: 'Relays',
        value: data.failed.relays ? '—' : data.relays.length,
        tone: data.failed.relays ? 'unknown' : 'ok'
      },
      {
        icon: Clock,
        label: 'Schedules',
        value: data.failed.schedules ? '—' : data.schedules.length,
        tone: data.failed.schedules ? 'unknown' : data.schedules.length ? 'warn' : 'ok'
      },
      {
        icon: History,
        label: 'Agent runs',
        value: data.failed.episodes ? '—' : data.episodes.length,
        tone: data.failed.episodes ? 'unknown' : 'ok'
      },
      {
        icon: Coins,
        label: 'Tokens (all-time)',
        value: allTime ? formatTokens(allTime.inputTokens + allTime.outputTokens) : '—',
        tone: data.failed.usage ? 'unknown' : 'ok'
      }
    ]
  }, [data.issues.length, data.relays.length, data.schedules.length, data.episodes.length, data.failed, totals, allTime, diagKnown])

  const refreshAll = (): void => {
    refresh()
    refreshDiag()
    refreshComputerUse()
  }

  return (
    <div className="cdx-cr">
      <header className="cdx-cr__head">
        <div className="cdx-cr__head-text">
          <h1 className="cdx-cr__title">
            <Activity size={18} /> Control Room
          </h1>
          <p className="cdx-cr__subtitle">
            Everything moving across Codexa — issues agents reported, errors, the agent network, schedules and run history, and token spend.
          </p>
        </div>
        <button className="cdx-cr__refresh" onClick={refreshAll} title="Refresh">
          <RefreshCw size={14} /> Refresh
        </button>
      </header>

      <section className="cdx-cr__stats" aria-label="Overview">
        {stats.map((s) => {
          const Icon = s.icon
          return (
            <div key={s.label} className={`cdx-cr__stat cdx-cr__stat--${s.tone}`}>
              <span className="cdx-cr__stat-icon">
                <Icon size={15} />
              </span>
              <span className="cdx-cr__stat-val">{s.value}</span>
              <span className="cdx-cr__stat-label">{s.label}</span>
            </div>
          )
        })}
      </section>

      <div className="cdx-cr__grid">
        <IssuesPanel issues={data.issues} failed={data.failed.issues} loading={data.loading} />
        <ErrorsPanel errors={diag?.errors ?? []} failed={diagFailed} loading={diagLoading} />
        <RelayPanel relays={data.relays} failed={data.failed.relays} loading={data.loading} />
        <SchedulesPanel
          wakes={data.schedules}
          runs={data.scheduleRuns}
          failed={data.failed.schedules}
          loading={data.loading}
        />
        <AgentRunsPanel
          episodes={data.episodes}
          failed={data.failed.episodes}
          loading={data.loading}
        />
        <UsagePanel month={month} allTime={allTime} failed={data.failed.usage} loading={data.loading} />
        <DesktopControlPanel status={computerUse} failed={computerUseFailed} loading={computerUse === null && !computerUseFailed} />
        <CountersPanel
          title="Failure counters"
          failed={diagFailed}
          loading={diagLoading}
          groups={[
            { label: 'By code', rows: diag?.metrics.errorsByCode ?? [] },
            { label: 'Tool failures', rows: diag?.metrics.toolFailures ?? [] },
            { label: 'Channel drops', rows: diag?.metrics.channelDrops ?? [] },
            { label: 'Swallowed', rows: diag?.metrics.swallowed ?? [] }
          ]}
        />
      </div>
    </div>
  )
}

const SEVERITY_TONE: Record<string, string> = { info: 'info', warning: 'warn', error: 'bad' }

/**
 * "This source could not be read" — deliberately NOT the same thing as "there is
 * nothing to show".
 *
 * Every panel on this page previously rendered its reassuring empty state on a
 * failed fetch, because each loader swallowed its error and left the state at its
 * initial `[]` / `null`. On a page whose entire job is telling the user whether
 * things are healthy, silently rendering "No issues reported" when the truth is
 * "we could not check" is the worst available outcome.
 */
function PanelUnavailable({ what }: { what: string }) {
  return (
    <p className="cdx-cr__empty cdx-cr__empty--failed" role="alert">
      <AlertTriangle size={13} /> Could not load {what}. This is not an all-clear — use Refresh to try again.
    </p>
  )
}

/** Placeholder while the first load is still in flight (empty ≠ "nothing yet"). */
function PanelLoading() {
  return <p className="cdx-cr__empty">Loading…</p>
}

function IssuesPanel({ issues, failed, loading }: { issues: ReportedIssue[]; failed: boolean; loading: boolean }) {
  return (
    <section className="cdx-cr__panel cdx-cr__panel--wide">
      <h2 className="cdx-cr__panel-title">
        <Bug size={14} /> Reported issues{' '}
        <span className="cdx-cr__count">{failed ? '—' : issues.length}</span>
      </h2>
      {failed ? (
        <PanelUnavailable what="agent-reported issues" />
      ) : loading && issues.length === 0 ? (
        <PanelLoading />
      ) : issues.length === 0 ? (
        <p className="cdx-cr__empty">No issues reported by any agent yet.</p>
      ) : (
        <ul className="cdx-cr__list">
          {issues.map((i) => (
            <li key={i.id} className="cdx-cr__item">
              <span className={`cdx-cr__badge cdx-cr__badge--${SEVERITY_TONE[i.severity] ?? 'warn'}`}>{i.severity}</span>
              <div className="cdx-cr__item-body">
                <div className="cdx-cr__item-top">
                  <span className="cdx-cr__ws">{i.workspace}{i.scope ? `#${i.scope}` : ''}</span>
                  <span className="cdx-cr__op">{truncate(i.operation, 80)}</span>
                  <time className="cdx-cr__time">{formatRelativeTime(i.at)}</time>
                </div>
                <div className="cdx-cr__summary">{i.summary}</div>
                {i.detail && <div className="cdx-cr__detail">{truncate(i.detail, 300)}</div>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function ErrorsPanel({ errors, failed, loading }: { errors: AppError[]; failed: boolean; loading: boolean }) {
  return (
    <section className="cdx-cr__panel">
      <h2 className="cdx-cr__panel-title">
        <AlertTriangle size={14} /> Errors <span className="cdx-cr__count">{failed ? '—' : errors.length}</span>
      </h2>
      {failed ? (
        <PanelUnavailable what="the error log" />
      ) : loading ? (
        <PanelLoading />
      ) : errors.length === 0 ? (
        <p className="cdx-cr__empty">No errors recorded this session.</p>
      ) : (
        <ul className="cdx-cr__list">
          {errors.slice(0, 40).map((e, idx) => (
            <li key={`${e.code}-${e.at}-${idx}`} className="cdx-cr__item">
              <span className={`cdx-cr__badge cdx-cr__badge--${SEVERITY_TONE[e.severity] ?? 'bad'}`}>{e.severity}</span>
              <div className="cdx-cr__item-body">
                <div className="cdx-cr__item-top">
                  <span className="cdx-cr__code">{e.code}</span>
                  <span className="cdx-cr__ws">{e.source}</span>
                  <time className="cdx-cr__time">{formatRelativeTime(e.at)}</time>
                </div>
                <div className="cdx-cr__summary">{e.userMessage}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const RELAY_TONE: Record<AgentCommRecord['status'], string> = {
  sent: 'info',
  responded: 'ok',
  timeout: 'warn',
  failed: 'bad',
  declined: 'warn'
}

function RelayPanel({ relays, failed, loading }: { relays: AgentCommRecord[]; failed: boolean; loading: boolean }) {
  return (
    <section className="cdx-cr__panel">
      <h2 className="cdx-cr__panel-title">
        <Network size={14} /> Agent network <span className="cdx-cr__count">{failed ? '—' : relays.length}</span>
      </h2>
      {failed ? (
        <PanelUnavailable what="the relay graph" />
      ) : loading && relays.length === 0 ? (
        <PanelLoading />
      ) : relays.length === 0 ? (
        <p className="cdx-cr__empty">No inter-agent relays yet.</p>
      ) : (
        <ul className="cdx-cr__list">
          {relays.slice(0, 40).map((r) => (
            <li key={r.id} className="cdx-cr__item">
              <span className={`cdx-cr__badge cdx-cr__badge--${RELAY_TONE[r.status]}`}>{r.status}</span>
              <div className="cdx-cr__item-body">
                <div className="cdx-cr__item-top">
                  <span className="cdx-cr__relay-route">
                    {r.fromWorkspace} <span className="cdx-cr__arrow">→</span> {r.toWorkspace}
                    {r.toConversation ? ` (${truncate(r.toConversation, 18)})` : ''}
                  </span>
                  <time className="cdx-cr__time">{formatRelativeTime(r.createdAt)}</time>
                </div>
                <div className="cdx-cr__summary">{truncate(r.intent, 140)}</div>
                {r.error && <div className="cdx-cr__detail cdx-cr__detail--bad">{truncate(r.error, 160)}</div>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const RUN_TONE: Record<string, string> = { running: 'info', done: 'ok', error: 'bad' }

function SchedulesPanel({
  wakes,
  runs,
  failed,
  loading
}: {
  wakes: ScheduleWakeInfo[]
  runs: ScheduleRunInfo[]
  failed: boolean
  loading: boolean
}) {
  const [openWake, setOpenWake] = useState<string | null>(null)
  const [openRun, setOpenRun] = useState<string | null>(null)
  // Per-workspace map: who (workspace + conversation) owns how many schedules
  // and runs. This is the "who → what → where" audit the Control Room lacked.
  const byWorkspace = useMemo(() => {
    const map = new Map<WorkspaceId, { wakes: number; runs: number; convos: Set<string> }>()
    const touch = (ws: WorkspaceId): { wakes: number; runs: number; convos: Set<string> } => {
      let e = map.get(ws)
      if (!e) {
        e = { wakes: 0, runs: 0, convos: new Set() }
        map.set(ws, e)
      }
      return e
    }
    for (const w of wakes) {
      const e = touch(w.workspace)
      e.wakes += 1
      if (w.conversationId) e.convos.add(w.conversationId)
    }
    for (const r of runs) {
      const e = touch(r.workspace)
      e.runs += 1
      if (r.conversationId) e.convos.add(r.conversationId)
    }
    return [...map.entries()].sort((a, b) => b[1].runs + b[1].wakes - (a[1].runs + a[1].wakes))
  }, [wakes, runs])
  const runsByWake = useMemo(() => {
    const map = new Map<string, ScheduleRunInfo[]>()
    for (const r of runs) {
      const list = map.get(r.wakeId) ?? []
      list.push(r)
      map.set(r.wakeId, list)
    }
    return map
  }, [runs])

  return (
    <section className="cdx-cr__panel cdx-cr__panel--wide">
      <h2 className="cdx-cr__panel-title">
        <Clock size={14} /> Schedules{' '}
        <span className="cdx-cr__count">{failed ? '—' : `${wakes.length} pending · ${runs.length} runs`}</span>
      </h2>
      {failed ? (
        <PanelUnavailable what="scheduled wakes and runs" />
      ) : loading && wakes.length === 0 && runs.length === 0 ? (
        <PanelLoading />
      ) : wakes.length === 0 && runs.length === 0 ? (
        <p className="cdx-cr__empty">No agent has scheduled anything yet — wakes created with schedule_wake appear here.</p>
      ) : (
        <>
          {byWorkspace.length > 0 && (
            <div className="cdx-cr__sched-map" aria-label="Schedules by workspace">
              {byWorkspace.map(([ws, e]) => (
                <span key={ws} className="cdx-cr__sched-ws" title={`${e.convos.size} conversation(s): ${[...e.convos].slice(0, 5).join(', ') || 'default lane'}`}>
                  <span className="cdx-cr__ws">{ws}</span>
                  <span className="cdx-cr__sched-nums">{e.wakes} pending · {e.runs} runs</span>
                </span>
              ))}
            </div>
          )}
          {wakes.length > 0 && (
            <>
              <h3 className="cdx-cr__subhead">Pending ({wakes.length})</h3>
              <ul className="cdx-cr__list">
                {wakes.slice(0, 20).map((w) => {
                  const open = openWake === w.id
                  const wruns = runsByWake.get(w.id) ?? []
                  return (
                    <li key={w.id} className="cdx-cr__item">
                      <span className="cdx-cr__badge cdx-cr__badge--info">{w.everyMs ? 'recurring' : 'once'}</span>
                      <div className="cdx-cr__item-body">
                        <div className="cdx-cr__item-top">
                          <span className="cdx-cr__ws">{w.workspace}{w.conversationId ? `#${truncate(w.conversationId, 18)}` : ''}</span>
                          {w.label && <span className="cdx-cr__op">“{truncate(w.label, 40)}”</span>}
                          <time className="cdx-cr__time" title={new Date(w.fireAt).toLocaleString()}>
                            fires {formatRelativeTime(w.fireAt)}
                          </time>
                          <span className="cdx-cr__op">{wruns.length} run{wruns.length === 1 ? '' : 's'}</span>
                        </div>
                        <button
                          type="button"
                          className="cdx-cr__expand"
                          onClick={() => setOpenWake(open ? null : w.id)}
                          aria-expanded={open}
                        >
                          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          <span className="cdx-cr__summary">{truncate(w.prompt, 140)}</span>
                        </button>
                        {open && (
                          <div className="cdx-cr__detail">
                            <div>Created {formatRelativeTime(w.createdAt)} · id <code>{w.id}</code></div>
                            {w.creatorTaskId && (
                              <div title={`scheduling task ${w.creatorTaskId}${w.creatorSessionId ? ` · session ${w.creatorSessionId}` : ''}`}>
                                Scheduled by task <code>{truncate(w.creatorTaskId, 8)}</code>
                                {w.creatorSessionId ? <> · session <code>{truncate(w.creatorSessionId, 20)}</code></> : null}
                              </div>
                            )}
                            <div className="cdx-cr__prompt">{w.prompt}</div>
                            {wruns.length > 0 && (
                              <div>Recent runs: {wruns.slice(0, 5).map((r) => (
                                <span key={r.id} className={`cdx-cr__badge cdx-cr__badge--${RUN_TONE[r.status ?? 'running'] ?? 'info'}`}>
                                  {formatRelativeTime(r.firedAt)}
                                </span>
                              ))}</div>
                            )}
                          </div>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
          {runs.length > 0 && (
            <>
              <h3 className="cdx-cr__subhead">Recent runs ({runs.length})</h3>
              <ul className="cdx-cr__list">
                {runs.slice(0, 20).map((r) => {
                  const open = openRun === r.id
                  return (
                    <li key={r.id} className="cdx-cr__item">
                      <span className={`cdx-cr__badge cdx-cr__badge--${RUN_TONE[r.status ?? 'running'] ?? 'info'}`}>
                        {r.status ?? 'running'}
                      </span>
                      <div className="cdx-cr__item-body">
                        <div className="cdx-cr__item-top">
                          <span className="cdx-cr__ws">{r.workspace}{r.conversationId ? `#${truncate(r.conversationId, 18)}` : ''}</span>
                          {r.label && <span className="cdx-cr__op">“{truncate(r.label, 40)}”</span>}
                          <time className="cdx-cr__time">{formatRelativeTime(r.firedAt)}</time>
                          {r.durationMs != null && (
                            <span className="cdx-cr__op" title={r.resolvedAt ? `settled ${new Date(r.resolvedAt).toLocaleString()}` : 'run time'}>
                              {formatDuration(r.durationMs)}
                            </span>
                          )}
                          {r.reason && <span className="cdx-cr__op" title={`stop reason: ${r.reason}`}>{truncate(r.reason, 20)}</span>}
                          {r.taskId && <span className="cdx-cr__op" title={`task ${r.taskId}${r.sessionId ? ` · session ${r.sessionId}` : ''}`}>task {truncate(r.taskId, 8)}</span>}
                        </div>
                        <button
                          type="button"
                          className="cdx-cr__expand"
                          onClick={() => setOpenRun(open ? null : r.id)}
                          aria-expanded={open}
                        >
                          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          <span className="cdx-cr__summary">{truncate(r.output ?? r.prompt, 140)}</span>
                        </button>
                        {open && (
                          <div className="cdx-cr__detail">
                            <div>Wake <code>{r.wakeId}</code> · fired {new Date(r.firedAt).toLocaleString()}</div>
                            {r.taskId && <div>Task <code>{r.taskId}</code>{r.sessionId ? <> · session <code>{r.sessionId}</code></> : ' (session not yet bound)'}</div>}
                            {r.creatorTaskId && (
                              <div title={`scheduling task ${r.creatorTaskId}${r.creatorSessionId ? ` · session ${r.creatorSessionId}` : ''}`}>
                                Scheduled by task <code>{truncate(r.creatorTaskId, 8)}</code>
                                {r.creatorSessionId ? <> · session <code>{truncate(r.creatorSessionId, 20)}</code></> : null}
                              </div>
                            )}
                            <div className="cdx-cr__prompt">Prompt: {r.prompt}</div>
                            {r.output && <div>Output: {r.output}</div>}
                            {r.resolvedAt && (
                              <div>
                                Settled {formatRelativeTime(r.resolvedAt)}
                                {r.durationMs != null ? <> · took {formatDuration(r.durationMs)}</> : null}
                                {r.reason ? <> · reason <code>{r.reason}</code></> : null}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  )
}

const OUTCOME_TONE: Record<Episode['outcome'], string> = {
  end_turn: 'ok',
  cancelled: 'info',
  max_steps: 'warn',
  error: 'bad'
}

/**
 * Agent runs — the general trail of every substantive task across all
 * workspaces: its prompt (goal), output (summary), duration, tools and files.
 * Sourced from the persisted episode log, so it survives restarts and covers
 * plain user turns as well as scheduled wakes.
 */
function AgentRunsPanel({
  episodes,
  failed,
  loading
}: {
  episodes: Episode[]
  failed: boolean
  loading: boolean
}) {
  const [openEp, setOpenEp] = useState<string | null>(null)
  const [filter, setFilter] = useState<WorkspaceId | 'all'>('all')
  const byWorkspace = useMemo(() => {
    const map = new Map<WorkspaceId, { count: number; totalMs: number }>()
    for (const e of episodes) {
      let entry = map.get(e.workspace)
      if (!entry) {
        entry = { count: 0, totalMs: 0 }
        map.set(e.workspace, entry)
      }
      entry.count += 1
      if (Number.isFinite(e.endedAt) && Number.isFinite(e.startedAt) && e.endedAt >= e.startedAt) {
        entry.totalMs += e.endedAt - e.startedAt
      }
    }
    return [...map.entries()].sort((a, b) => b[1].count - a[1].count)
  }, [episodes])
  const filtered = filter === 'all' ? episodes : episodes.filter((e) => e.workspace === filter)

  return (
    <section className="cdx-cr__panel cdx-cr__panel--wide">
      <h2 className="cdx-cr__panel-title">
        <History size={14} /> Agent runs{' '}
        <span className="cdx-cr__count">{failed ? '—' : episodes.length}</span>
      </h2>
      {failed ? (
        <PanelUnavailable what="agent run history" />
      ) : loading && episodes.length === 0 ? (
        <PanelLoading />
      ) : episodes.length === 0 ? (
        <p className="cdx-cr__empty">No agent runs recorded yet — substantive tasks appear here with their prompts, outputs and durations.</p>
      ) : (
        <>
          {byWorkspace.length > 0 && (
            <div className="cdx-cr__sched-map" aria-label="Agent runs by workspace">
              <button
                type="button"
                className={`cdx-cr__sched-ws${filter === 'all' ? ' cdx-cr__sched-ws--active' : ''}`}
                onClick={() => setFilter('all')}
              >
                <span className="cdx-cr__ws">all</span>
                <span className="cdx-cr__sched-nums">{episodes.length} runs</span>
              </button>
              {byWorkspace.map(([ws, e]) => (
                <button
                  key={ws}
                  type="button"
                  className={`cdx-cr__sched-ws${filter === ws ? ' cdx-cr__sched-ws--active' : ''}`}
                  onClick={() => setFilter(filter === ws ? 'all' : ws)}
                  title={`${e.count} runs · ${formatDuration(e.totalMs)} total`}
                >
                  <span className="cdx-cr__ws">{ws}</span>
                  <span className="cdx-cr__sched-nums">{e.count} runs · {formatDuration(e.totalMs)}</span>
                </button>
              ))}
            </div>
          )}
          <ul className="cdx-cr__list">
            {filtered.slice(0, 30).map((e) => {
              const open = openEp === e.id
              const durationMs = Number.isFinite(e.endedAt) && Number.isFinite(e.startedAt) && e.endedAt >= e.startedAt
                ? e.endedAt - e.startedAt
                : undefined
              const convo = e.scope.includes('#') ? e.scope.slice(e.scope.indexOf('#') + 1) : undefined
              return (
                <li key={e.id} className="cdx-cr__item">
                  <span className={`cdx-cr__badge cdx-cr__badge--${OUTCOME_TONE[e.outcome] ?? 'info'}`}>
                    {e.outcome}
                  </span>
                  <div className="cdx-cr__item-body">
                    <div className="cdx-cr__item-top">
                      <span className="cdx-cr__ws">{e.workspace}{convo ? `#${truncate(convo, 18)}` : ''}</span>
                      <span className="cdx-cr__op">{e.stepCount} steps · {e.toolsUsed.length} tools</span>
                      {durationMs != null && (
                        <span className="cdx-cr__op" title={`started ${new Date(e.startedAt).toLocaleString()}`}>
                          {formatDuration(durationMs)}
                        </span>
                      )}
                      <time className="cdx-cr__time">{formatRelativeTime(e.endedAt)}</time>
                    </div>
                    <button
                      type="button"
                      className="cdx-cr__expand"
                      onClick={() => setOpenEp(open ? null : e.id)}
                      aria-expanded={open}
                    >
                      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span className="cdx-cr__summary">{truncate(e.goal, 140)}</span>
                    </button>
                    {open && (
                      <div className="cdx-cr__detail">
                        <div>Ended {new Date(e.endedAt).toLocaleString()}{durationMs != null ? <> · took {formatDuration(durationMs)}</> : null}</div>
                        {e.sessionId && <div>Session <code>{e.sessionId}</code></div>}
                        <div className="cdx-cr__prompt">Prompt: {e.goal}</div>
                        {e.summary && <div>Output: {e.summary}</div>}
                        {e.toolsUsed.length > 0 && <div>Tools: {e.toolsUsed.slice(0, 12).join(', ')}</div>}
                        {e.filesTouched.length > 0 && <div>Files: {e.filesTouched.slice(0, 6).join(', ')}{e.filesTouched.length > 6 ? ` (+${e.filesTouched.length - 6} more)` : ''}</div>}
                        {e.errors.length > 0 && (
                          <div className="cdx-cr__detail--bad">
                            Errors: {e.errors.slice(0, 3).map((err) => `${err.tool}: ${truncate(err.message, 120)}`).join(' · ')}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </section>
  )
}

/**
 * Native desktop-control engine (Cua Driver) status. Read-only; the lifecycle
 * tools own the engine. `null` = unknown (legacy preload / bridge missing) —
 * never rendered as an all-clear. A failed fetch says "could not check".
 */
function DesktopControlPanel({
  status,
  failed,
  loading
}: {
  status: { enabled: boolean; running: boolean; mcpConnected: boolean; driverVersion: string } | null
  failed: boolean
  loading: boolean
}) {
  const tone = (ok: boolean, warn = false): string => (ok ? 'ok' : warn ? 'warn' : 'bad')
  return (
    <section className="cdx-cr__panel">
      <h2 className="cdx-cr__panel-title">
        <MonitorSmartphone size={14} /> Desktop control
      </h2>
      {failed ? (
        <PanelUnavailable what="the desktop-control engine status" />
      ) : loading ? (
        <PanelLoading />
      ) : status === null ? (
        <p className="cdx-cr__empty">Desktop-control status is unknown (this build does not expose it).</p>
      ) : (
        <div className="cdx-cr__list">
          <div className="cdx-cr__item">
            <span className={`cdx-cr__badge cdx-cr__badge--${tone(status.enabled)}`}>
              {status.enabled ? 'enabled' : 'disabled'}
            </span>
            <div className="cdx-cr__item-body">
              <div className="cdx-cr__summary">Native desktop control (Cua Driver)</div>
              <div className="cdx-cr__detail">
                {status.enabled ? 'The agent may launch the driver with computer_use_start.' : 'Disabled in Settings → computerUse.enabled.'}
              </div>
            </div>
          </div>
          <div className="cdx-cr__item">
            <span className={`cdx-cr__badge cdx-cr__badge--${tone(status.running, true)}`}>
              {status.running ? 'running' : 'stopped'}
            </span>
            <div className="cdx-cr__item-body">
              <div className="cdx-cr__summary">Engine process</div>
              <div className="cdx-cr__detail">
                {status.running
                  ? 'Cua Driver is up; the agent can drive desktop apps.'
                  : 'Not running. The agent opens it on demand when a task needs the desktop.'}
              </div>
            </div>
          </div>
          <div className="cdx-cr__item">
            <span className={`cdx-cr__badge cdx-cr__badge--${tone(status.mcpConnected, true)}`}>
              {status.mcpConnected ? 'tools up' : 'tools down'}
            </span>
            <div className="cdx-cr__item-body">
              <div className="cdx-cr__summary">mcp__cua-driver__* registered</div>
              <div className="cdx-cr__detail">
                {status.mcpConnected
                  ? 'Driving tools are available to the agent.'
                  : 'The agent cannot see desktop tools until the driver connects.'}
                {status.driverVersion ? ` Driver ${status.driverVersion}.` : ''}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

function UsagePanel({
  month,
  allTime,
  failed,
  loading
}: {
  month: MonthlyUsage | undefined
  allTime: UsageSummary | undefined
  failed: boolean
  loading: boolean
}) {
  const byWorkspace = month?.byWorkspace ?? []
  const byModel = month?.byModel ?? []
  return (
    <section className="cdx-cr__panel cdx-cr__panel--wide">
      <h2 className="cdx-cr__panel-title">
        <Coins size={14} /> Token &amp; model usage
        {month ? <span className="cdx-cr__count">{month.month}</span> : null}
      </h2>
      {failed ? (
        // Zeroed token and cost counters are the most misleading of the lot —
        // a user could reasonably conclude they had spent nothing.
        <PanelUnavailable what="token and cost usage" />
      ) : loading && !month ? (
        <PanelLoading />
      ) : !month ? (
        <p className="cdx-cr__empty">No usage recorded yet.</p>
      ) : (
        <div className="cdx-cr__usage">
          <div className="cdx-cr__usage-summary">
            <span>This month: <b>{formatTokens(month.inputTokens + month.outputTokens)}</b> tokens · <b>{formatCost(month.costUsd)}</b></span>
            {allTime && <span>All-time: <b>{formatTokens(allTime.inputTokens + allTime.outputTokens)}</b> · <b>{formatCost(allTime.costUsd)}</b></span>}
            {typeof month.requests === 'number' && <span>{month.requests} requests · avg {month.avgLatencyMs ?? 0}ms</span>}
          </div>

          <div className="cdx-cr__usage-cols">
            <div className="cdx-cr__usage-col">
              <h3 className="cdx-cr__usage-h">By workspace</h3>
              <table className="cdx-cr__table">
                <tbody>
                  {byWorkspace.map((w) => (
                    <tr key={w.workspace}>
                      <td>{w.workspace}</td>
                      <td className="cdx-cr__num">{formatTokens(w.inputTokens + w.outputTokens)}</td>
                      <td className="cdx-cr__num">{formatCost(w.costUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="cdx-cr__usage-col">
              <h3 className="cdx-cr__usage-h">By model</h3>
              {byModel.length === 0 ? (
                <p className="cdx-cr__empty">No per-model data this month.</p>
              ) : (
                <table className="cdx-cr__table">
                  <tbody>
                    {byModel.slice(0, 8).map((m) => (
                      <tr key={m.model}>
                        <td title={m.model}>{truncate(m.model, 26)}</td>
                        <td className="cdx-cr__num">{formatTokens(m.inputTokens + m.outputTokens)}</td>
                        <td className="cdx-cr__num">{m.requests}×</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

function CountersPanel({
  title,
  failed,
  loading,
  groups
}: {
  title: string
  failed: boolean
  loading: boolean
  groups: { label: string; rows: { key: string; count: number }[] }[]
}) {
  const anyRows = groups.some((g) => g.rows.length > 0)
  return (
    <section className="cdx-cr__panel">
      <h2 className="cdx-cr__panel-title">
        <Activity size={14} /> {title}
      </h2>
      {failed ? (
        <PanelUnavailable what="the failure counters" />
      ) : loading ? (
        <PanelLoading />
      ) : !anyRows ? (
        <p className="cdx-cr__empty">Nothing counted yet — a clean session.</p>
      ) : (
        <div className="cdx-cr__counters">
          {groups.map((g) =>
            g.rows.length === 0 ? null : (
              <div key={g.label} className="cdx-cr__counter-group">
                <h3 className="cdx-cr__usage-h">{g.label}</h3>
                {g.rows.slice(0, 8).map((r) => (
                  <div key={r.key} className="cdx-cr__counter-row">
                    <span className="cdx-cr__counter-key" title={r.key}>{truncate(r.key, 34)}</span>
                    <span className="cdx-cr__counter-n">{r.count}</span>
                  </div>
                ))}
              </div>
            )
          )}
        </div>
      )}
    </section>
  )
}

import { useMemo } from 'react'
import { AlertTriangle, Activity, RefreshCw, Radio, Coins, Bug, Network } from 'lucide-react'
import type { AgentCommRecord, AppError, ReportedIssue } from '@shared/types'
import type { MonthlyUsage, UsageSummary } from '@shared/ipc'
import { useControlRoom } from '../hooks/useControlRoom'
import { useDiagnostics } from '../hooks/useDiagnostics'
import { formatCost, formatRelativeTime, formatTokens, truncate } from '../lib/format'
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
        icon: Coins,
        label: 'Tokens (all-time)',
        value: allTime ? formatTokens(allTime.inputTokens + allTime.outputTokens) : '—',
        tone: data.failed.usage ? 'unknown' : 'ok'
      }
    ]
  }, [data.issues.length, data.relays.length, data.failed, totals, allTime, diagKnown])

  const refreshAll = (): void => {
    refresh()
    refreshDiag()
  }

  return (
    <div className="cdx-cr">
      <header className="cdx-cr__head">
        <div>
          <h1 className="cdx-cr__title">
            <Activity size={18} /> Control Room
          </h1>
          <p className="cdx-cr__subtitle">
            Everything moving across Codexa — issues agents reported, errors, the agent network, and token spend.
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
        <UsagePanel month={month} allTime={allTime} failed={data.failed.usage} loading={data.loading} />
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

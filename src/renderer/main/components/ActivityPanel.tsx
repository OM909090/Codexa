import { useState } from 'react'
import { Activity, AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react'
import type { AppError, ChannelHealth, MetricCount } from '@shared/types'
import { useActivitySnapshot } from '../hooks/useActivitySnapshot'
import { useChannelHealth } from '../hooks/useChannelHealth'
import { useDiagnostics } from '../hooks/useDiagnostics'
import { deriveActivity, type ActivityTone } from '../lib/deriveActivity'
import { WORKSPACE_ACCENT } from '../lib/routes'
import { formatRelativeTime } from '../lib/format'
import { Tooltip } from './Tooltip'
import './ActivityPanel.css'

/**
 * The live "what's happening" strip (§2.30, Domain G). It answers the confirmed
 * gap — "the agent/channel is working, and on what" — from the live spine ALONE
 * by consuming the two live sources through the pure {@link deriveActivity}
 * view-model:
 *
 * - `useActivitySnapshot()` ← `activity:changed` (per-workspace session activity)
 * - `useChannelHealth()`    ← `channel:health`   (per-channel connection health)
 *
 * It renders ONLY genuinely-live sessions (running/error) plus the current
 * channel-connection health — never a fabricated/idle row (that guarantee lives
 * in `deriveActivity`, headlessly covered by `activity-view.test.ts`). It is
 * deliberately distinct from the Dashboard fleet (the full session roster).
 *
 * Presentation is intentionally minimal and token-driven — `ActivityTone` maps
 * to the same semantic state tokens the sidebar health dots use
 * (`--cdx-state-success/warning/error`). The subjective visual-polish pass and
 * the live at-runtime confirmation are deferred to runtime QA (Task 11).
 *
 * Renders nothing until there is something live to show, so it stays out of the
 * way (mirrors `ArtifactsBar`).
 */

/** Human label for each channel (chip title). */
const CHANNEL_LABEL: Record<ChannelHealth['channel'], string> = {
  voice: 'Voice',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp'
}

/** Maps a tone to its state-token modifier class (the dot/chip color). */
function toneClass(tone: ActivityTone): string {
  return `cdx-activity--${tone}`
}

export function ActivityPanel() {
  // Both hooks are live: they seed once over IPC then stay current off the bus.
  const view = deriveActivity(useActivitySnapshot(), useChannelHealth())
  // Diagnostics are collapsed by default and the hook does NOTHING while closed,
  // so the common case (nothing wrong) costs one number.
  const [showDiag, setShowDiag] = useState(false)
  const diagnostics = useDiagnostics(true)
  const errors = diagnostics.data?.errors ?? []
  const metrics = diagnostics.data?.metrics

  // Nothing live, no channel reported, and nothing has failed → stay out of the
  // way entirely.
  if (view.rows.length === 0 && view.channels.length === 0 && errors.length === 0) return null

  return (
    <section className="cdx-activity" aria-label="Live activity">
      <header className="cdx-activity__head">
        <Activity size={13} className="cdx-activity__head-icon" />
        <h3 className="cdx-activity__title">Activity</h3>
        {/* A single working pulse when any session is actively running. */}
        {view.working && <span className="cdx-activity__pulse" aria-label="Working" title="Working" />}
      </header>

      {view.rows.length > 0 && (
        <ul className="cdx-activity__rows">
          {view.rows.map((r) => (
            <li
              key={r.key}
              className={`cdx-activity__row ${toneClass(r.tone)}`}
              style={{ ['--ws-color' as string]: WORKSPACE_ACCENT[r.workspace] }}
            >
              <span className="cdx-activity__dot" aria-hidden />
              <span className="cdx-activity__row-body">
                <span className="cdx-activity__row-top">
                  <span className="cdx-activity__ws">{r.workspace}</span>
                  <span className="cdx-activity__label">{r.label}</span>
                  {r.channel && <span className="cdx-activity__channel">{CHANNEL_LABEL[r.channel]}</span>}
                </span>
                <span className="cdx-activity__row-title" title={r.title}>
                  {r.title}
                </span>
                {r.activity && (
                  <span className="cdx-activity__doing" title={r.activity}>
                    {r.activity}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {view.channels.length > 0 && (
        <div className="cdx-activity__channels" role="list" aria-label="Channel health">
          {view.channels.map((c) => {
            const chip = (
              <span
                role="listitem"
                className={`cdx-activity__chip ${toneClass(c.tone)}`}
                aria-label={`${CHANNEL_LABEL[c.channel]}: ${c.label}`}
              >
                <span className="cdx-activity__dot" aria-hidden />
                <span className="cdx-activity__chip-name">{CHANNEL_LABEL[c.channel]}</span>
                <span className="cdx-activity__chip-status">{c.label}</span>
              </span>
            )
            // Surface the raw health detail (when present) on hover, without
            // cluttering the chip itself.
            return c.detail ? (
              <Tooltip key={c.channel} label={c.detail} side="top">
                {chip}
              </Tooltip>
            ) : (
              <span key={c.channel} className="cdx-activity__chip-wrap">
                {chip}
              </span>
            )
          })}
        </div>
      )}

      {/* ── Diagnostics (Wave 2.7) ──────────────────────────────────────────
          The counters + the retained error ring. Rendered only once something
          has actually failed, so a healthy session shows nothing at all. This is
          the surface that answers "what has been going wrong?" — previously each
          reported failure produced one dismissible toast and one line in a log
          file, and nothing in the app could recall either. */}
      {errors.length > 0 && (
        <div className="cdx-activity__diag">
          <button
            type="button"
            className="cdx-activity__diag-toggle"
            aria-expanded={showDiag}
            onClick={() => setShowDiag((v) => !v)}
          >
            {showDiag ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
            <AlertTriangle size={12} className="cdx-activity__diag-icon" aria-hidden />
            <span className="cdx-activity__diag-label">Issues</span>
            <span className="cdx-activity__diag-count">{metrics?.totals.errors ?? errors.length}</span>
          </button>

          {showDiag && (
            <div className="cdx-activity__diag-body">
              {metrics && <CounterRows metrics={metrics.errorsByCode} label="By code" />}
              {metrics && metrics.toolFailures.length > 0 && (
                <CounterRows metrics={metrics.toolFailures} label="Tool failures" />
              )}
              {metrics && metrics.channelDrops.length > 0 && (
                <CounterRows metrics={metrics.channelDrops} label="Channel drops" />
              )}
              {/* Discarded rejections are the ones with NO user-facing signal at
                  all, so a high count here is the strongest hint that something
                  is quietly broken. */}
              {metrics && metrics.swallowed.length > 0 && (
                <CounterRows metrics={metrics.swallowed.slice(0, 5)} label="Discarded" />
              )}
              <ul className="cdx-activity__log" aria-label="Recent errors">
                {errors.slice(0, 20).map((e, i) => (
                  <ErrorRow key={`${e.code}-${e.at}-${i}`} error={e} />
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

/** One labelled group of counters, descending. Purely presentational. */
function CounterRows({ metrics, label }: { metrics: MetricCount[]; label: string }) {
  if (metrics.length === 0) return null
  return (
    <div className="cdx-activity__counters">
      <span className="cdx-activity__counters-label">{label}</span>
      {metrics.slice(0, 6).map((m) => (
        <span key={m.key} className="cdx-activity__counter" title={`${m.key}: ${m.count}`}>
          <span className="cdx-activity__counter-key">{m.key}</span>
          <span className="cdx-activity__counter-n">{m.count}</span>
        </span>
      ))}
    </div>
  )
}

/** Maps an AppError severity onto the same tone tokens the rest of the panel
 *  uses, so severity reads at a glance without a second colour vocabulary. */
const SEVERITY_TONE: Record<AppError['severity'], ActivityTone> = {
  info: 'idle',
  warning: 'warn',
  error: 'error',
  fatal: 'error'
}

/** One retained error. `technicalDetail` stays on hover — the row shows the
 *  human message, so the log tail is readable rather than a wall of stacks. */
function ErrorRow({ error }: { error: AppError }) {
  return (
    <li className={`cdx-activity__log-row ${toneClass(SEVERITY_TONE[error.severity])}`}>
      <span className="cdx-activity__dot" aria-hidden />
      <span className="cdx-activity__log-body">
        <span className="cdx-activity__log-top">
          <span className="cdx-activity__log-code" title={error.code}>
            {error.code}
          </span>
          <span className="cdx-activity__log-time">{formatRelativeTime(error.at)}</span>
        </span>
        <span className="cdx-activity__log-msg" title={error.technicalDetail ?? error.userMessage}>
          {error.userMessage}
        </span>
        {error.suggestedAction && (
          <span className="cdx-activity__log-action">{error.suggestedAction}</span>
        )}
      </span>
    </li>
  )
}

import { Activity } from 'lucide-react'
import type { ChannelHealth } from '@shared/types'
import { useActivitySnapshot } from '../hooks/useActivitySnapshot'
import { useChannelHealth } from '../hooks/useChannelHealth'
import { deriveActivity, type ActivityTone } from '../lib/deriveActivity'
import { WORKSPACE_ACCENT } from '../lib/routes'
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

  // Nothing live and no channel has reported → stay out of the way entirely.
  if (view.rows.length === 0 && view.channels.length === 0) return null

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
    </section>
  )
}

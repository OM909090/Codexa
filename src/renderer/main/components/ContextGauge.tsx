import type { WorkspaceId } from '@shared/types'
import { useContextWindow } from '../hooks/useContextWindow'
import { formatTokens } from '../lib/format'
import './ContextGauge.css'

/** One label/value line in the gauge popover. */
function GRow({ label, value, dim, indent }: { label: string; value: string; dim?: boolean; indent?: boolean }) {
  const cls = `cdx-ctxgauge__row${dim ? ' cdx-ctxgauge__row--dim' : ''}${indent ? ' cdx-ctxgauge__row--indent' : ''}`
  return (
    <span className={cls}>
      <span className="cdx-ctxgauge__row-label">{label}</span>
      <span className="cdx-ctxgauge__row-val">{value}</span>
    </span>
  )
}

/**
 * Compact circular context-window gauge (Cursor-style "◔ 76%") that lives in the
 * composer toolbar. The ring shows how full the active model's context window is
 * (based on the latest turn's input tokens). Hovering reveals the FULL breakdown
 * of where the tokens go — for every workspace:
 *   • Session total   — cumulative input / output / total across the whole session.
 *   • Per-turn overhead — the fixed prompt cost each turn: system prompt, injected
 *     memory, loaded skills, and tool schemas (with the MCP subset called out).
 *   • Last turn        — input / cached / output / thinking of the most recent turn.
 *
 * The overhead figures come from the backend `context_breakdown` event (local
 * token estimates) via useContextWindow; they populate after the next message
 * when a session is freshly restored (the estimate is per-run, not persisted).
 *
 * Always renders once mounted: when the provider's /models omits a context
 * length, the hook assumes a default window so the gauge stays visible.
 */
export function ContextGauge({ workspace }: { workspace: WorkspaceId }) {
  const {
    contextWindow,
    contextKnown,
    contextEstimated,
    contextPct,
    compactionThreshold,
    compactionPct,
    historyTokens,
    historyTrigger,
    lastInputTokens,
    lastOutputTokens,
    lastReasoningTokens,
    lastCachedTokens,
    sessionInputTokens,
    sessionOutputTokens,
    breakdown,
    supportsReasoning,
    usableWindow,
    sessionContextTokens,
    fromLedger,
    calibrated,
    calibration,
    lastCompaction,
    compactionCount
  } = useContextWindow(workspace)

  const r = 6
  const circumference = 2 * Math.PI * r
  // Unknown window → empty ring + "—", never a fabricated %.
  const offset = circumference * (1 - (contextKnown ? contextPct : 0) / 100)
  const hasTurn = lastInputTokens > 0 || lastOutputTokens > 0
  const overhead = breakdown.systemPrompt + breakdown.memory + breakdown.skills + breakdown.tools
  // `~` = the reading is still a pure LOCAL estimate (no provider-measured usage
  // has calibrated it yet) — or the window itself is inferred, not reported.
  const approx = (fromLedger && !calibrated) || contextEstimated ? '~' : ''
  const pctLabel = `${approx}${contextPct}%`
  const near = compactionPct > 0 && contextPct >= compactionPct - 5

  return (
    <span
      className={`cdx-ctxgauge${near ? ' cdx-ctxgauge--near' : ''}`}
      aria-label={
        contextKnown
          ? `Context ${pctLabel} of the usable ${formatTokens(usableWindow || contextWindow)}` +
            (compactionPct > 0 ? `, compacts at ${compactionPct}%` : '')
          : 'Context window unknown'
      }
    >
      <svg className="cdx-ctxgauge__ring" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
        <circle className="cdx-ctxgauge__track" cx="8" cy="8" r={r} />
        <circle
          className="cdx-ctxgauge__fill"
          cx="8"
          cy="8"
          r={r}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 8 8)"
        />
      </svg>
      <span className="cdx-ctxgauge__pct">{contextKnown ? pctLabel : '—'}</span>

      <span className="cdx-ctxgauge__pop" role="tooltip">
        <span className="cdx-ctxgauge__pop-head">
          <span className="cdx-ctxgauge__pop-title">Context</span>
          <span
            className="cdx-ctxgauge__pop-meta"
            title={contextEstimated ? 'Estimated context window (not reported by the provider)' : undefined}
          >
            {contextKnown ? `${pctLabel} · ${contextEstimated ? '~' : ''}${formatTokens(contextWindow)} window` : 'unknown'}
          </span>
        </span>
        <span className="cdx-ctxgauge__bar">
          <span className="cdx-ctxgauge__bar-fill" style={{ width: `${contextKnown ? contextPct : 0}%` }} />
          {/* The compaction line, on the SAME axis the bar fills: reaching it is
              the moment compaction fires. */}
          {compactionPct > 0 && compactionPct < 100 && (
            <span className="cdx-ctxgauge__tick" style={{ left: `${compactionPct}%` }} aria-hidden="true" />
          )}
        </span>

        <span className="cdx-ctxgauge__rows">
          <span className="cdx-ctxgauge__sub">Live context</span>
          <GRow
            label="Re-sent each step"
            value={usableWindow > 0 ? `${formatTokens(sessionContextTokens)} / ${formatTokens(usableWindow)}` : formatTokens(sessionContextTokens)}
          />
          {compactionPct > 0 && (
            <GRow label="Compacts at" value={`${compactionPct}% · ${formatTokens(compactionThreshold)}`} dim />
          )}
          {historyTrigger > 0 && (
            <GRow label="of which history" value={`${formatTokens(historyTokens)} / ${formatTokens(historyTrigger)}`} dim indent />
          )}
          {lastCompaction && (
            <GRow
              label={`Compacted${compactionCount > 1 ? ` (×${compactionCount})` : ''}`}
              value={`${lastCompaction.beforePct}% → ${lastCompaction.afterPct}%`}
              dim
            />
          )}
          {fromLedger && (
            <GRow
              label="Calibration"
              value={calibrated ? `×${calibration.toFixed(2)} measured` : 'estimate (no usage yet)'}
              dim
            />
          )}
        </span>

        <span className="cdx-ctxgauge__rows">
          <span className="cdx-ctxgauge__sub">Session total</span>
          <GRow label="Input" value={formatTokens(sessionInputTokens)} />
          <GRow label="Output" value={formatTokens(sessionOutputTokens)} />
          <GRow label="Total" value={formatTokens(sessionInputTokens + sessionOutputTokens)} />
        </span>

        <span className="cdx-ctxgauge__rows">
          <span className="cdx-ctxgauge__sub">Per-turn overhead{overhead > 0 ? ` · ~${formatTokens(overhead)}` : ''}</span>
          <GRow label="System prompt" value={formatTokens(breakdown.systemPrompt)} />
          <GRow label="Memory" value={formatTokens(breakdown.memory)} />
          <GRow label="Skills" value={formatTokens(breakdown.skills)} />
          <GRow label="Tools" value={formatTokens(breakdown.tools)} />
          {breakdown.mcp > 0 && <GRow label="of which MCP" value={formatTokens(breakdown.mcp)} dim indent />}
          {overhead === 0 && <span className="cdx-ctxgauge__idle">runs after the next message</span>}
        </span>

        <span className="cdx-ctxgauge__rows">
          <span className="cdx-ctxgauge__sub">Last turn</span>
          {hasTurn ? (
            <>
              <GRow label="Input" value={formatTokens(lastInputTokens)} />
              {lastCachedTokens > 0 && <GRow label="cached" value={formatTokens(lastCachedTokens)} dim indent />}
              <GRow label="Output" value={formatTokens(lastOutputTokens)} />
              {supportsReasoning && lastReasoningTokens > 0 && (
                <GRow label="thinking" value={formatTokens(lastReasoningTokens)} dim indent />
              )}
            </>
          ) : (
            <span className="cdx-ctxgauge__idle">No activity yet this session</span>
          )}
        </span>
      </span>
    </span>
  )
}

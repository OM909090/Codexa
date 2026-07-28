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
    contextPct,
    lastInputTokens,
    lastOutputTokens,
    lastReasoningTokens,
    lastCachedTokens,
    sessionInputTokens,
    sessionOutputTokens,
    breakdown,
    supportsReasoning
  } = useContextWindow(workspace)

  const r = 6
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - contextPct / 100)
  const hasTurn = lastInputTokens > 0 || lastOutputTokens > 0
  const overhead = breakdown.systemPrompt + breakdown.memory + breakdown.skills + breakdown.tools

  return (
    <span className="cdx-ctxgauge" aria-label={`Context window ${contextPct}% of ${formatTokens(contextWindow)}`}>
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
      <span className="cdx-ctxgauge__pct">{contextPct}%</span>

      <span className="cdx-ctxgauge__pop" role="tooltip">
        <span className="cdx-ctxgauge__pop-head">
          <span className="cdx-ctxgauge__pop-title">Context window</span>
          <span className="cdx-ctxgauge__pop-meta">{contextPct}% · {formatTokens(contextWindow)}</span>
        </span>
        <span className="cdx-ctxgauge__bar">
          <span className="cdx-ctxgauge__bar-fill" style={{ width: `${contextPct}%` }} />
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

import type { WorkspaceId } from '@shared/types'
import { useContextWindow } from '../hooks/useContextWindow'
import { formatTokens } from '../lib/format'
import './ContextGauge.css'

/**
 * Compact circular context-window gauge (Cursor-style "◔ 76%") that lives in the
 * composer toolbar. The ring shows how full the active model's context window is
 * (based on the latest turn's input tokens); hovering reveals a live token
 * breakdown for the most recent turn:
 *   • Input / Output — always shown once a turn has reported usage
 *   • Thinking        — ONLY when the active model supports reasoning
 *   • Cached          — ONLY when the provider reported cache reads
 *
 * There is no separate "system prompt" line: the provider usage stream does not
 * report a system-prompt token count (it folds into input tokens), so we show
 * the input total rather than fabricate a split.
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
    supportsReasoning
  } = useContextWindow(workspace)

  const r = 6
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - contextPct / 100)
  const hasTurn = lastInputTokens > 0 || lastOutputTokens > 0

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
        {hasTurn ? (
          <span className="cdx-ctxgauge__rows">
            <span className="cdx-ctxgauge__row">
              <span className="cdx-ctxgauge__row-label">Input</span>
              <span className="cdx-ctxgauge__row-val">{formatTokens(lastInputTokens)}</span>
            </span>
            <span className="cdx-ctxgauge__row">
              <span className="cdx-ctxgauge__row-label">Output</span>
              <span className="cdx-ctxgauge__row-val">{formatTokens(lastOutputTokens)}</span>
            </span>
            {supportsReasoning && (
              <span className="cdx-ctxgauge__row">
                <span className="cdx-ctxgauge__row-label">Thinking</span>
                <span className="cdx-ctxgauge__row-val">{formatTokens(lastReasoningTokens)}</span>
              </span>
            )}
            {lastCachedTokens > 0 && (
              <span className="cdx-ctxgauge__row">
                <span className="cdx-ctxgauge__row-label">Cached</span>
                <span className="cdx-ctxgauge__row-val">{formatTokens(lastCachedTokens)}</span>
              </span>
            )}
          </span>
        ) : (
          <span className="cdx-ctxgauge__idle">No activity yet this session</span>
        )}
      </span>
    </span>
  )
}

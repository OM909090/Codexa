import type { WorkspaceId } from '@shared/types'
import { useContextWindow } from '../hooks/useContextWindow'
import { formatTokens } from '../lib/format'
import './ContextGauge.css'

/**
 * Compact circular context-window gauge (Cursor-style "◔ 76%") for status bars.
 * Shows how full the active model's context window is based on the latest turn's
 * input tokens. Renders nothing until the model's context length is known.
 */
export function ContextGauge({ workspace }: { workspace: WorkspaceId }) {
  const { contextWindow, contextPct } = useContextWindow(workspace)
  if (contextWindow === null) return null

  const r = 6
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - contextPct / 100)

  return (
    <span className="cdx-ctxgauge" title={`Context window · ${contextPct}% of ${formatTokens(contextWindow)}`}>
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
    </span>
  )
}

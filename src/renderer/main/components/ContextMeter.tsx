import type { WorkspaceId } from '@shared/types'
import { useContextWindow } from '../hooks/useContextWindow'
import { formatTokens } from '../lib/format'
import './ContextMeter.css'

/**
 * Compact, self-contained context-window meter for a single workspace. Shows
 * how full the active model's context window is based on the latest turn's
 * input tokens. The window falls back to a 200K default when the provider's
 * /models omits a context length, so the meter is always visible.
 */
export function ContextMeter({ workspace }: { workspace: WorkspaceId }) {
  const { contextWindow, contextPct } = useContextWindow(workspace)

  return (
    <div className="cdx-ctxmeter">
      <div className="cdx-ctxmeter__head">
        <span className="cdx-ctxmeter__label">Context window</span>
        <span className="cdx-ctxmeter__value">
          {contextPct}% · {formatTokens(contextWindow)}
        </span>
      </div>
      <div className="cdx-ctxmeter__bar">
        <div className="cdx-ctxmeter__fill" style={{ width: `${contextPct}%` }} />
      </div>
    </div>
  )
}

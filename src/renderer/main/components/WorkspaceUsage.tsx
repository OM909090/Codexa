import type { WorkspaceId } from '@shared/types'
import { ContextMeter } from './ContextMeter'
import { useUsageStats, currentMonthFor } from '../hooks/useUsageStats'
import { useContextWindow } from '../hooks/useContextWindow'
import { useWorkspaceUsage } from '../hooks/useWorkspaceUsage'
import { formatCostOrUnknown, formatTokens } from '../lib/format'
import './WorkspaceUsage.css'

/**
 * Per-workspace context + usage panel shared by the Telegram and WhatsApp
 * views (and any other workspace surface). It shows three live layers so a
 * workspace is never limited to a single "monthly" figure:
 *   1. the context-window meter (how full the model's window is right now);
 *   2. a LIVE row — the current turn's context size and the tokens spent this
 *      session (since launch), updated on every response;
 *   3. this workspace's PERSISTENT token/cost usage for the current month
 *      (survives restarts).
 */
export function WorkspaceUsage({ workspace }: { workspace: WorkspaceId }) {
  const { stats } = useUsageStats()
  const mine = currentMonthFor(stats, workspace)
  const monthTotal = mine.inputTokens + mine.outputTokens
  // Live, real-time signals (both fold in on every `usage` agent event).
  const { lastInputTokens } = useContextWindow(workspace)
  const { list } = useWorkspaceUsage()
  const live = list.find((u) => u.workspace === workspace)
  const liveTotal = live ? live.inputTokens + live.outputTokens : 0
  const hasLive = lastInputTokens > 0 || liveTotal > 0

  return (
    <div className="cdx-wsu">
      <ContextMeter workspace={workspace} />

      {/* Live layer: current-turn context + tokens spent this session. Renders
          an in-bounds empty hint until the first turn (Req 6.5). */}
      {hasLive ? (
        <div className="cdx-wsu__live">
          <span className={`cdx-wsu__live-dot ${live?.running ? 'running' : ''}`} />
          <span className="cdx-wsu__live-label">Live</span>
          <span className="cdx-wsu__live-val">
            {formatTokens(lastInputTokens)} ctx · {formatTokens(liveTotal)} this session
          </span>
        </div>
      ) : (
        <div className="cdx-wsu__live cdx-wsu__live--idle">
          <span className="cdx-wsu__live-label">No activity yet this session</span>
        </div>
      )}

      <div className="cdx-wsu__usage">
        <div className="cdx-wsu__head">
          <span className="cdx-wsu__label">Usage this month</span>
          {/* `—` when tokens were spent but the provider does not publish
              per-token pricing. Showing `$0.00` there claimed the month was free. */}
          <span
            className="cdx-wsu__cost"
            title={
              mine.costUsd <= 0 && monthTotal > 0
                ? 'This provider does not report per-token pricing, so cost cannot be calculated.'
                : undefined
            }
          >
            {formatCostOrUnknown(mine.costUsd, monthTotal)}
          </span>
        </div>
        <div className="cdx-wsu__row">
          <span className="cdx-wsu__tokens">{formatTokens(monthTotal)} tokens</span>
          <span className="cdx-wsu__split">
            ↑ {formatTokens(mine.inputTokens)} · ↓ {formatTokens(mine.outputTokens)}
          </span>
        </div>
      </div>
    </div>
  )
}

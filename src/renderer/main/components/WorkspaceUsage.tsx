import type { WorkspaceId } from '@shared/types'
import { ContextMeter } from './ContextMeter'
import { useUsageStats, currentMonthFor } from '../hooks/useUsageStats'
import { formatCost, formatTokens } from '../lib/format'
import './WorkspaceUsage.css'

/**
 * Per-workspace context + usage panel shared by the Telegram and WhatsApp
 * views (and any other workspace surface). Combines the live context-window
 * meter (how full the model's window is for this workspace's latest turn) with
 * this workspace's PERSISTENT token/cost usage for the current calendar month,
 * so every workspace shows both "how full is the window right now" and "what
 * has this workspace spent" — figures that survive restarts.
 */
export function WorkspaceUsage({ workspace }: { workspace: WorkspaceId }) {
  const { stats } = useUsageStats()
  const mine = currentMonthFor(stats, workspace)
  const total = mine.inputTokens + mine.outputTokens

  return (
    <div className="cdx-wsu">
      <ContextMeter workspace={workspace} />
      <div className="cdx-wsu__usage">
        <div className="cdx-wsu__head">
          <span className="cdx-wsu__label">Usage this month</span>
          <span className="cdx-wsu__cost">{formatCost(mine.costUsd)}</span>
        </div>
        <div className="cdx-wsu__row">
          <span className="cdx-wsu__tokens">{formatTokens(total)} tokens</span>
          <span className="cdx-wsu__split">
            ↑ {formatTokens(mine.inputTokens)} · ↓ {formatTokens(mine.outputTokens)}
          </span>
        </div>
      </div>
    </div>
  )
}

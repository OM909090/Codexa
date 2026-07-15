import { useMemo } from 'react'
import type { ModelUsage, UsageStats } from '@shared/ipc'
import { useUsageStats } from './useUsageStats'

/** One model's usage plus its share of the month's total tokens (0..100). */
export interface ModelShare extends ModelUsage {
  pct: number
}

export interface UsageView {
  /** Live, auto-refreshing cross-workspace usage stats (all-time + monthly). */
  stats: UsageStats
  /** Current-month model distribution with percentage shares, most-used first. */
  models: ModelShare[]
  /** Force a refetch. Rarely needed — updates are pushed via agent events. */
  refresh: () => void
}

/**
 * Consolidated live usage surface for React components (Req 3.2 / 3.3). Wraps
 * {@link useUsageStats} — which re-fetches on every `usage` / `done` agent event,
 * so it stays live WITHOUT a manual refresh — and derives the current month's
 * model distribution as percentage shares for the dashboard. The detailed
 * metrics (requests, average latency, average response tokens, cached and
 * reasoning tokens) ride on `stats.currentMonth`; cached/reasoning are
 * provider-conditional and are simply 0 when the active provider never reported
 * them (Req 4.5 / 4.6), so the UI can hide them without special-casing.
 */
export function useUsage(): UsageView {
  const { stats, refresh } = useUsageStats()
  const models = useMemo<ModelShare[]>(() => {
    const list = stats.currentMonth.byModel ?? []
    const total = list.reduce((n, m) => n + m.inputTokens + m.outputTokens, 0)
    return list.map((m) => ({
      ...m,
      pct: total > 0 ? Math.round(((m.inputTokens + m.outputTokens) / total) * 100) : 0
    }))
  }, [stats])
  return { stats, models, refresh }
}

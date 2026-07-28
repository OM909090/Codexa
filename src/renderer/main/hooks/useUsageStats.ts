import { useEffect, useState } from 'react'
import type { AgentEvent, WorkspaceId } from '@shared/types'
import type { UsageStats, WorkspaceUsage } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

function emptyStats(): UsageStats {
  const d = new Date()
  const month = `${d.getFullYear()}-${`${d.getMonth() + 1}`.padStart(2, '0')}`
  return {
    allTime: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    currentMonth: { month, inputTokens: 0, outputTokens: 0, costUsd: 0, byWorkspace: [] },
    months: []
  }
}

/**
 * Persistent, cross-workspace usage stats (all-time totals + monthly buckets),
 * backed by SQLite so they survive restarts and never visually reset. Fetches
 * once on mount and re-fetches whenever any workspace reports token usage or a
 * turn finishes, so the monthly figures stay live without polling.
 */
export function useUsageStats(): { stats: UsageStats; refresh: () => void } {
  const [stats, setStats] = useState<UsageStats>(emptyStats)

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const refresh = () => {
      void codexa
        .getUsageStats()
        .then((s) => alive && setStats(s))
        .catch((err) => swallow(err, 'ui.usage_stats_failed', { via: 'poll' }))
    }
    refresh()
    // Coalesce bursts of usage deltas into a single refresh so a fast stream of
    // token events doesn't hammer the IPC bridge.
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        refresh()
      }, 400)
    }
    const unsub = codexa.onAgentEvent((e: AgentEvent) => {
      if (e.type === 'usage' || e.type === 'done') schedule()
    })
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [])

  const refresh = () => {
    if (hasBridge)
      void codexa
        .getUsageStats()
        .then(setStats)
        .catch((err) => swallow(err, 'ui.usage_stats_failed', { via: 'manual' }))
  }
  return { stats, refresh }
}

/** Pick one workspace's slice of the current month's per-workspace breakdown. */
export function currentMonthFor(stats: UsageStats, workspace: WorkspaceId): WorkspaceUsage {
  return (
    stats.currentMonth.byWorkspace.find((w) => w.workspace === workspace) ?? {
      workspace,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0
    }
  )
}

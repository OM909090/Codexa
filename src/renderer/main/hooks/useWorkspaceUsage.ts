import { useEffect, useState } from 'react'
import { WORKSPACE_IDS, type AgentEvent, type WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'

export interface WorkspaceUsage {
  workspace: WorkspaceId
  inputTokens: number
  outputTokens: number
  costUsd: number
  running: boolean
}

function zero(): Record<WorkspaceId, WorkspaceUsage> {
  return Object.fromEntries(
    WORKSPACE_IDS.map((w) => [w, { workspace: w, inputTokens: 0, outputTokens: 0, costUsd: 0, running: false }])
  ) as Record<WorkspaceId, WorkspaceUsage>
}

/**
 * Live token usage aggregated per workspace since launch. Subscribes to the
 * multiplexed agent event stream and folds `usage` deltas into per-workspace
 * totals, plus a live running flag from `session_status`. Powers the "usage by
 * workspace" panel so you can see which workspace is spending tokens in real
 * time.
 */
export function useWorkspaceUsage() {
  const [usage, setUsage] = useState<Record<WorkspaceId, WorkspaceUsage>>(zero)

  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAgentEvent((e: AgentEvent) => {
      if (e.type === 'usage') {
        setUsage((prev) => {
          const cur = prev[e.workspace]
          return {
            ...prev,
            [e.workspace]: {
              ...cur,
              inputTokens: cur.inputTokens + e.inputTokens,
              outputTokens: cur.outputTokens + e.outputTokens,
              costUsd: cur.costUsd + (e.costUsd ?? 0)
            }
          }
        })
      } else if (e.type === 'session_status') {
        setUsage((prev) => ({
          ...prev,
          [e.workspace]: { ...prev[e.workspace], running: e.status === 'running' }
        }))
      }
    })
  }, [])

  const list = WORKSPACE_IDS.map((w) => usage[w])
  const grandTotal = list.reduce((n, u) => n + u.inputTokens + u.outputTokens, 0)
  return { list, grandTotal }
}

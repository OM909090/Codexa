import { useEffect, useState } from 'react'
import type { AgentCommRecord } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/**
 * Live feed of the inter-agent network (the `agent:comm` spine). Seeds once from
 * `listAgentComm()` (recent exchanges the main process kept), then folds in live
 * pushes: a new relay prepends, and a transition of an existing exchange
 * (sent → responded/failed/…) updates it in place by id. Newest first.
 */
export function useAgentComm(limit = 60): AgentCommRecord[] {
  const [records, setRecords] = useState<AgentCommRecord[]>([])
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa
      .listAgentComm()
      .then((r) => {
        if (alive) setRecords(r.slice(0, limit))
      })
      .catch((err) => swallow(err, 'ui.list_agent_comm_failed'))
    const unsub = codexa.onAgentComm((rec) => {
      setRecords((prev) => {
        const idx = prev.findIndex((p) => p.id === rec.id)
        if (idx >= 0) {
          const next = [...prev]
          next[idx] = rec
          return next
        }
        return [rec, ...prev].slice(0, limit)
      })
    })
    return () => { alive = false; unsub() }
  }, [limit])
  return records
}

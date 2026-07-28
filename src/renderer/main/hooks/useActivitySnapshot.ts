import { useEffect, useState } from 'react'
import type { ActivitySnapshot } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/**
 * Live per-workspace/channel activity: which session is active in each
 * workspace/channel and what it is currently doing. Seeds once from
 * `getActivitySnapshot()` on mount, then stays live by reducing
 * `activity:changed` pushes (replace-in-place by workspace, append when new).
 *
 * Returns the current snapshot list. This is only the data binding — the
 * "what's happening" view that consumes it is built separately (task 8.4),
 * alongside channel health.
 */
export function useActivitySnapshot(): ActivitySnapshot[] {
  const [snapshots, setSnapshots] = useState<ActivitySnapshot[]>([])

  useEffect(() => {
    if (!hasBridge) return
    let alive = true

    // Seed the current snapshot so the view isn't empty until the next change.
    void codexa
      .getActivitySnapshot()
      .then((initial) => {
        if (alive) setSnapshots(initial)
      })
      .catch((err) => swallow(err, 'ui.activity_snapshot_failed'))

    // Keep it live: replace the changed workspace's entry in place (preserving
    // order), or append it the first time we see that workspace.
    const unsub = codexa.onActivityChanged((a: ActivitySnapshot) => {
      setSnapshots((prev) => {
        const idx = prev.findIndex((s) => s.workspace === a.workspace)
        if (idx === -1) return [...prev, a]
        const next = prev.slice()
        next[idx] = a
        return next
      })
    })

    return () => {
      alive = false
      unsub()
    }
  }, [])

  return snapshots
}

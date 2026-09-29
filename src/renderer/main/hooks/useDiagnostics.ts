import { useCallback, useEffect, useState } from 'react'
import type { DiagnosticsSnapshot } from '@shared/types'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../lib/api'

/**
 * The diagnostics snapshot (Wave 2.7): the retained reported-error ring plus the
 * failure counters.
 *
 * Pull-based by design. The snapshot only changes when something FAILS, and
 * `app:error` is already pushed to the renderer — so instead of polling, this
 * seeds once and then re-pulls on that existing signal. No new push channel, and
 * an idle app does zero work.
 *
 * `enabled` lets a collapsed surface skip the work entirely: nothing is fetched
 * and no subscription is held until the panel is actually open.
 */
export function useDiagnostics(enabled = true): {
  data: DiagnosticsSnapshot | null
  /**
   * The latest fetch failed. `data` (if any) is then an older snapshot, and a
   * missing one means "could not check" — never render either as an all-clear.
   */
  failed: boolean
  refresh: () => void
} {
  const [data, setData] = useState<DiagnosticsSnapshot | null>(null)
  const [failed, setFailed] = useState(false)

  const load = useCallback((alive: () => boolean): void => {
    if (!hasBridge) return
    void codexa
      .getDiagnostics()
      .then((snap) => {
        if (!alive()) return
        setData(snap)
        setFailed(false)
      })
      .catch((err) => {
        swallow(err, 'ui.diagnostics_load_failed', {}, 'warn')
        if (alive()) setFailed(true)
      })
  }, [])

  useEffect(() => {
    if (!enabled || !hasBridge) return
    let alive = true
    const isAlive = (): boolean => alive
    load(isAlive)

    // Re-pull on the signal that is already being pushed for the toast. Coalesced
    // so a burst of failures (a retry storm) causes one refetch, not N.
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsub = codexa.onAppError(() => {
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        load(isAlive)
      }, 400)
    })

    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [enabled, load])

  const refresh = useCallback(() => load(() => true), [load])
  return { data, failed, refresh }
}

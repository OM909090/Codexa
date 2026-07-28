import { useEffect, useState } from 'react'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/** Minimum time the loader is shown so it never flashes on a fast boot. */
const MIN_VISIBLE_MS = 650
/** Hard cap: reveal the app even if the backend is wedged (better than trapping
 *  the user on an endless loader). */
const MAX_VISIBLE_MS = 10_000
/** Grace after the backend answers, to let the boot-time session:history hydrate
 *  the timeline before we uncover the UI. */
const RESTORE_GRACE_MS = 550

/**
 * Gates the boot curtain. Returns `true` while the app is still starting.
 *
 * "Booting" spans two things the user shouldn't see a half-built UI during:
 *   1. the backend becoming responsive over IPC, and
 *   2. the previous sessions rehydrating from the on-disk store (the backend
 *      auto-restores active sessions on boot and emits `session:history`).
 *
 * We reveal the app once the backend answers a lightweight probe
 * (`listSessions` + `listSessionState`) plus a short grace for the history
 * hydrate — bounded by a min (anti-flash) and a max (anti-wedge) window. In a
 * bare browser / test context (no bridge) it reveals after the min window.
 */
export function useBootGate(): boolean {
  const [booting, setBooting] = useState(true)

  useEffect(() => {
    const start = Date.now()
    let settled = false
    const timers: number[] = []

    const reveal = (): void => {
      if (settled) return
      settled = true
      const remaining = Math.max(0, MIN_VISIBLE_MS - (Date.now() - start))
      timers.push(window.setTimeout(() => setBooting(false), remaining))
    }

    if (!hasBridge) {
      timers.push(window.setTimeout(reveal, MIN_VISIBLE_MS))
      return () => timers.forEach(window.clearTimeout)
    }

    // Anti-wedge cap.
    timers.push(window.setTimeout(reveal, MAX_VISIBLE_MS))

    // Backend responsive + initial session state read → then a short grace for
    // the boot-time transcript rehydrate before uncovering the UI.
    void Promise.all([
      codexa.listSessions(1).catch((err) => {
        swallow(err, 'ui.boot_probe_failed', { probe: 'listSessions' }, 'warn')
        return null
      }),
      codexa.listSessionState().catch((err) => {
        swallow(err, 'ui.boot_probe_failed', { probe: 'listSessionState' }, 'warn')
        return null
      })
    ]).then(() => {
      timers.push(window.setTimeout(reveal, RESTORE_GRACE_MS))
    })

    return () => timers.forEach(window.clearTimeout)
  }, [])

  return booting
}

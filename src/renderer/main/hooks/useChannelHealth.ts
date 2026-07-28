import { useEffect, useState } from 'react'
import type { ChannelHealth } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/** Latest health per channel (voice/telegram/whatsapp), keyed by channel. */
export type ChannelHealthMap = Partial<Record<ChannelHealth['channel'], ChannelHealth>>

/**
 * Live per-channel health. Seeds once from `getChannelHealth()` (the state the
 * passive main-process registry cached since boot), then subscribes to
 * `onChannelHealth` and reduces to the latest-per-channel. A newer `at` always
 * wins, so an out-of-order push can't regress a channel to a stale status.
 * Cleans up its subscription on unmount.
 */
export function useChannelHealth(): ChannelHealthMap {
  const [health, setHealth] = useState<ChannelHealthMap>({})

  useEffect(() => {
    if (!hasBridge) return
    let alive = true

    const merge = (h: ChannelHealth): void =>
      setHealth((prev) => {
        const cur = prev[h.channel]
        // Latest-per-channel wins; ignore an older/equal event.
        if (cur && cur.at >= h.at) return prev
        return { ...prev, [h.channel]: h }
      })

    // Seed from the registry snapshot before wiring the live stream.
    void codexa
      .getChannelHealth()
      .then((list) => {
        if (!alive) return
        for (const h of list) merge(h)
      })
      .catch((err) => swallow(err, 'ui.channel_health_seed_failed', {}, 'warn'))

    const unsub = codexa.onChannelHealth((h) => merge(h))
    return () => {
      alive = false
      unsub()
    }
  }, [])

  return health
}

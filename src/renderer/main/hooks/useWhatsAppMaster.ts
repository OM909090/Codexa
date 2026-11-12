import { useCallback, useEffect, useRef, useState } from 'react'
import type { WaMasterSnapshot } from '@shared/waMaster'
import { codexa, hasBridge } from '../lib/api'

/**
 * The WhatsApp master's snapshot, kept current. The main process pushes a small
 * "something changed" hint; this hook debounces the hints and re-pulls the whole
 * snapshot, so the panel never shows a partial state.
 */
export function useWhatsAppMaster(): {
  snapshot: WaMasterSnapshot | null
  error: string | null
  refresh: () => Promise<void>
} {
  const [snapshot, setSnapshot] = useState<WaMasterSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const alive = useRef(true)

  const refresh = useCallback(async () => {
    if (!hasBridge) return
    try {
      const next = await codexa.whatsappMasterSnapshot()
      if (alive.current) {
        setSnapshot(next)
        setError(null)
      }
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void refresh()
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = hasBridge
      ? codexa.onWhatsAppMaster(() => {
          if (timer) clearTimeout(timer)
          timer = setTimeout(() => void refresh(), 250)
        })
      : () => undefined
    return () => {
      alive.current = false
      off()
      if (timer) clearTimeout(timer)
    }
  }, [refresh])

  return { snapshot, error, refresh }
}

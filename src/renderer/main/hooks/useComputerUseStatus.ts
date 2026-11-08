import { useCallback, useEffect, useRef, useState } from 'react'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../lib/api'

/**
 * Read-only native desktop-control engine status (Cua Driver) for the Control
 * Room: enabled / running / MCP tools registered / driver version.
 *
 * Pull-based, like {@link useDiagnostics}. There is no push channel for engine
 * lifecycle by design — the lifecycle tools are the signal the agent acts on,
 * and the status panel only needs a fresh read when the Control Room opens or
 * the user refreshes.
 *
 * `null` means "not known yet" (or the bridge is absent); a failed fetch is
 * reported via `failed` so the panel never renders an all-clear it cannot
 * back.
 */
export interface ComputerUseStatus {
  enabled: boolean
  running: boolean
  mcpConnected: boolean
  driverVersion: string
}

export function useComputerUseStatus(enabled = true): {
  data: ComputerUseStatus | null
  failed: boolean
  refresh: () => void
} {
  const [data, setData] = useState<ComputerUseStatus | null>(null)
  const [failed, setFailed] = useState(false)
  const mountedRef = useRef(true)

  const load = useCallback((opts?: { onDone?: () => void }): void => {
    if (!hasBridge || !codexa.getComputerUseStatus) {
      // Older preload without the channel — treat as unknown, not all-clear.
      if (mountedRef.current) setFailed(true)
      opts?.onDone?.()
      return
    }
    void codexa
      .getComputerUseStatus()
      .then((snap) => {
        if (!mountedRef.current) return
        setData(snap)
        setFailed(false)
      })
      .catch((err) => {
        swallow(err, 'ui.computer_use_status_load_failed', {}, 'warn')
        if (mountedRef.current) setFailed(true)
      })
      .finally(() => opts?.onDone?.())
  }, [])

  useEffect(() => {
    if (!enabled || !hasBridge) return
    mountedRef.current = true
    load()
    return () => {
      mountedRef.current = false
    }
  }, [enabled, load])

  const refresh = useCallback(() => {
    load()
  }, [load])

  return { data, failed, refresh }
}

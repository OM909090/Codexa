import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'

const lsKey = (ws: WorkspaceId): string => `cdx.fullAccess.${ws}`

/**
 * The composer's per-workspace Ask/Full-access toggle. "Full" tells the backend
 * (via the `permissions:set` IPC) to run this workspace's agent without approval
 * prompts and outside the workspace jail.
 *
 * The backend's full-access map is runtime-only (it resets to "ask" on restart),
 * so the renderer is the source of truth: the choice is persisted in
 * localStorage and PUSHED to the backend on every mount (and on every toggle).
 * That makes the toggle "stick" across restarts AND guarantees the backend is
 * in sync before the next tool call — closing the window where an enabled toggle
 * still prompted because the flag never reached the main process.
 */
export function useFullAccess(workspace?: WorkspaceId): { full: boolean; toggle: () => void } {
  const [full, setFull] = useState(false)
  // Current value without adding it to `toggle`'s deps (so the callback is stable).
  const fullRef = useRef(false)
  fullRef.current = full

  useEffect(() => {
    if (!workspace) return
    let saved = false
    try { saved = localStorage.getItem(lsKey(workspace)) === '1' } catch { /* ignore */ }
    setFull(saved)
    // Re-assert to the backend on mount — its map is runtime-only, so this is
    // what re-applies the persisted choice after an app restart.
    if (hasBridge) void codexa.setFullAccess(workspace, saved).catch(() => undefined)
  }, [workspace])

  const toggle = useCallback(() => {
    if (!workspace) return
    const next = !fullRef.current
    setFull(next)
    try { localStorage.setItem(lsKey(workspace), next ? '1' : '0') } catch { /* ignore */ }
    if (hasBridge) void codexa.setFullAccess(workspace, next).catch(() => undefined)
  }, [workspace])

  return { full, toggle }
}

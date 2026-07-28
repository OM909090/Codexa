import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceId } from '@shared/types'
import { swallow } from '@shared/swallow'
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
    // This is a SECURITY toggle. A storage failure silently reverts it to
    // "ask" (or fails to persist an enable), so the user's explicit choice
    // disappears with no signal at all.
    try {
      saved = localStorage.getItem(lsKey(workspace)) === '1'
    } catch (err) {
      swallow(err, 'ui.full_access_persist_failed', { op: 'read' }, 'warn')
    }
    setFull(saved)
    // Re-assert to the backend on mount — its map is runtime-only, so this is
    // what re-applies the persisted choice after an app restart.
    if (hasBridge) void codexa.setFullAccess(workspace, saved).catch(() => undefined)
  }, [workspace])

  const toggle = useCallback(() => {
    if (!workspace) return
    const next = !fullRef.current
    setFull(next)
    try {
      localStorage.setItem(lsKey(workspace), next ? '1' : '0')
    } catch (err) {
      swallow(err, 'ui.full_access_persist_failed', { op: 'write' }, 'warn')
    }
    if (hasBridge) void codexa.setFullAccess(workspace, next).catch(() => undefined)
  }, [workspace])

  return { full, toggle }
}

import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceId } from '@shared/types'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../lib/api'
import { errorText } from '../lib/format'
import { pushToast } from '../components/Toast'

const lsKey = (ws: WorkspaceId): string => `cdx.fullAccess.${ws}`

/** Persist the choice; a storage failure is logged, never thrown. */
function persist(workspace: WorkspaceId, full: boolean): void {
  try {
    localStorage.setItem(lsKey(workspace), full ? '1' : '0')
  } catch (err) {
    swallow(err, 'ui.full_access_persist_failed', { op: 'write' }, 'warn')
  }
}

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
    if (hasBridge)
      void codexa.setFullAccess(workspace, saved).catch((err) => {
        swallow(err, 'ui.full_access_reassert_failed', { workspace }, 'warn')
        // The backend stayed on "ask". Show that, rather than a "Full" toggle
        // the agent is not honouring. The stored choice is kept, so the next
        // launch tries again.
        if (saved) {
          setFull(false)
          pushToast('Full access could not be re-applied — the agent will ask for approval.', 'error')
        }
      })
  }, [workspace])

  const toggle = useCallback(() => {
    if (!workspace) return
    const next = !fullRef.current
    setFull(next)
    persist(workspace, next)
    if (hasBridge)
      void codexa.setFullAccess(workspace, next).catch((err) => {
        swallow(err, 'ui.full_access_set_failed', { workspace }, 'warn')
        // The backend never took the change: a security toggle must not keep
        // claiming it did. Revert — unless the user already flipped it again.
        if (fullRef.current !== next) return
        setFull(!next)
        persist(workspace, !next)
        pushToast(`Couldn't ${next ? 'enable' : 'disable'} full access: ${errorText(err, 'the backend refused')}`, 'error')
      })
  }, [workspace])

  return { full, toggle }
}

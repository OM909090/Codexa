import { useCallback, useEffect, useRef, useState } from 'react'
import type { FileNode } from '@shared/ipc'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/**
 * Lists the workspace's CENTRAL file store — its dedicated data folder — as a
 * tree for the right-side Files dock, and keeps it fresh: it refreshes whenever
 * the agent reveals a file (`file:open`, a new file likely just landed) and on a
 * light interval so files written purely by the file tools (no reveal) still
 * surface. Fully bridge-guarded (and guards the specific method) so a bare tab
 * or a preload/version skew can never throw.
 */
export function useWorkspaceFiles(workspace: WorkspaceId): { tree: FileNode[]; refresh: () => void } {
  const [tree, setTree] = useState<FileNode[]>([])
  // Bumped whenever the effect below tears down (unmount, or a workspace switch).
  // The 6s poll and the file:open handler both resolve ASYNCHRONOUSLY, so without
  // this an in-flight listing landed after the switch and wrote the PREVIOUS
  // workspace's tree into the new one — and after unmount it set state on a dead
  // component. Compared at resolve time rather than using a boolean, so a stale
  // request from an earlier workspace can never win a race against a newer one.
  const epoch = useRef(0)

  const invalidate = useCallback(() => {
    epoch.current += 1
  }, [])

  const refresh = useCallback(() => {
    if (!hasBridge || typeof codexa.listWorkspaceFiles !== 'function') return
    const mine = ++epoch.current
    void codexa
      .listWorkspaceFiles(workspace)
      .then((nodes) => {
        if (mine !== epoch.current) return
        setTree(Array.isArray(nodes) ? nodes : [])
      })
      .catch((err) => swallow(err, 'ui.list_workspace_files_failed', { workspace }))
  }, [workspace])

  useEffect(() => {
    refresh()
    if (!hasBridge) return invalidate
    const offOpen =
      typeof codexa.onFileOpen === 'function'
        ? codexa.onFileOpen((f) => {
            if (f.workspace === workspace) refresh()
          })
        : undefined
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') refresh()
    }, 15_000)
    const onVis = (): void => {
      if (document.visibilityState === 'visible') refresh()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      // Invalidate every listing still in flight for this workspace.
      invalidate()
      offOpen?.()
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [workspace, refresh, invalidate])

  return { tree, refresh }
}

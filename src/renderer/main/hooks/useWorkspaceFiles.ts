import { useCallback, useEffect, useState } from 'react'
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

  const refresh = useCallback(() => {
    if (!hasBridge || typeof codexa.listWorkspaceFiles !== 'function') return
    void codexa
      .listWorkspaceFiles(workspace)
      .then((nodes) => setTree(Array.isArray(nodes) ? nodes : []))
      .catch((err) => swallow(err, 'ui.list_workspace_files_failed', { workspace }))
  }, [workspace])

  useEffect(() => {
    refresh()
    if (!hasBridge) return
    const offOpen =
      typeof codexa.onFileOpen === 'function'
        ? codexa.onFileOpen((f) => {
            if (f.workspace === workspace) refresh()
          })
        : undefined
    const id = setInterval(refresh, 6000)
    return () => {
      offOpen?.()
      clearInterval(id)
    }
  }, [workspace, refresh])

  return { tree, refresh }
}

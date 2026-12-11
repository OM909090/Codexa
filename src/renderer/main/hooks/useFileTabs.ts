import { useCallback, useEffect, useState } from 'react'
import type { OpenFile, WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'
import {
  createFileTabsStore,
  type DockFocusRequest,
  type WorkspaceFileTabsSlice
} from '../lib/renderDockStore'

export type { WorkspaceFileTabsSlice } from '../lib/renderDockStore'
export { createFileTabsStore, MAX_OPEN_FILES, upsertOpenFile } from '../lib/renderDockStore'

const sharedFileTabsStore = createFileTabsStore()
const seededWorkspaces = new Set<WorkspaceId>()
let bridgeAttached = false

function ensureFileBridgeAttached(): void {
  if (bridgeAttached || !hasBridge) return
  bridgeAttached = true
  codexa.onFileOpen((f) => {
    sharedFileTabsStore.openFile(f, true)
  })
  // active=false is an explicit "close the files surface" for this workspace
  // (opening is driven by file:open, so active=true needs no handling here).
  codexa.onAgentControl((c) => {
    if (c.surface !== 'files') return
    if (!c.active) sharedFileTabsStore.closeAll(c.workspace)
  })
}

/**
 * Multi-file tab store for a workspace's shared RenderDock: tracks ALL files the
 * agent (or user) has opened for a workspace as tabs — like a code editor —
 * persisted across workspace switches and STRICTLY scoped to `workspace`.
 */
export function useFileTabs(workspace: WorkspaceId): {
  files: OpenFile[]
  focusRequest: DockFocusRequest | null
  close: (path: string) => void
  closeAll: () => void
} {
  ensureFileBridgeAttached()
  const [slice, setSlice] = useState<WorkspaceFileTabsSlice>(() => sharedFileTabsStore.getSnapshot(workspace))

  useEffect(() => {
    ensureFileBridgeAttached()
    setSlice(sharedFileTabsStore.getSnapshot(workspace))
    const unsub = sharedFileTabsStore.subscribe(workspace, () => {
      setSlice(sharedFileTabsStore.getSnapshot(workspace))
    })

    if (hasBridge && !seededWorkspaces.has(workspace)) {
      seededWorkspaces.add(workspace)
      // Seed with the last file opened for this workspace (in-memory in main, so
      // empty after a restart — never stale across launches). Seed without
      // bumping focus so cold-mounting a workspace doesn't yank focus.
      void codexa
        .getOpenFile(workspace)
        .then((f) => {
          if (f && f.workspace === workspace) {
            sharedFileTabsStore.openFile(f, false)
          }
        })
        .catch((err) => swallow(err, 'ui.open_file_seed_failed', { workspace, via: 'tabs' }))
    }

    return unsub
  }, [workspace])

  const close = useCallback(
    (path: string) => {
      sharedFileTabsStore.closeFile(workspace, path)
    },
    [workspace]
  )
  const closeAll = useCallback(() => {
    sharedFileTabsStore.closeAll(workspace)
  }, [workspace])

  return { files: slice.files, focusRequest: slice.focusRequest, close, closeAll }
}

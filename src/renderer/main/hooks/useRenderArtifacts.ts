import { useCallback, useEffect, useState } from 'react'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import {
  createRenderArtifactStore,
  type DockFocusRequest,
  type RenderArtifact,
  type WorkspaceArtifactSlice
} from '../lib/renderDockStore'

export type { DockFocusRequest, RenderArtifact, WorkspaceArtifactSlice } from '../lib/renderDockStore'
export { createRenderArtifactStore, MAX_RENDER_ARTIFACTS, reduceRenderArtifactEvent } from '../lib/renderDockStore'

const sharedStore = createRenderArtifactStore()
let bridgeAttached = false

function ensureBridgeAttached(): void {
  if (bridgeAttached || !hasBridge) return
  bridgeAttached = true
  codexa.onAgentEvent((e) => {
    sharedStore.dispatch(e)
  })
}

/**
 * Reduces the live artifact stream (artifact_open / _delta / _close, multiplexed
 * on `agent:event`) into persistent per-workspace render artifacts — the
 * renderer half of the Canvas-style live document/diagram surface. STRICTLY
 * scoped to `workspace` so one workspace's artifacts never appear in another's dock.
 */
export function useRenderArtifacts(workspace: WorkspaceId): {
  artifacts: RenderArtifact[]
  focusRequest: DockFocusRequest | null
  close: (id: string) => void
} {
  ensureBridgeAttached()
  const [slice, setSlice] = useState<WorkspaceArtifactSlice>(() => sharedStore.getSnapshot(workspace))

  useEffect(() => {
    ensureBridgeAttached()
    setSlice(sharedStore.getSnapshot(workspace))
    return sharedStore.subscribe(workspace, () => {
      setSlice(sharedStore.getSnapshot(workspace))
    })
  }, [workspace])

  const close = useCallback(
    (id: string) => {
      sharedStore.close(workspace, id)
    },
    [workspace]
  )

  return { artifacts: slice.artifacts, focusRequest: slice.focusRequest, close }
}

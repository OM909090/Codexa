import { useCallback, useEffect, useState } from 'react'
import type { ArtifactKind, WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'

/** A live document/diagram the agent is rendering Canvas-style in the dock.
 *  (Distinct from the subagent artifact STORE's `Artifact` in useArtifacts.) */
export interface RenderArtifact {
  id: string
  kind: ArtifactKind
  title: string
  content: string
  /** True once the stream closed (agent finished typing it). */
  done: boolean
}

/** Cap simultaneously-open artifacts so a runaway agent can't grow the dock. */
const MAX_ARTIFACTS = 8

/**
 * Reduces the live artifact stream (artifact_open / _delta / _close, multiplexed
 * on `agent:event`) into render artifacts for a workspace — the renderer half of
 * the Canvas-style live document/diagram surface. `open` reveals a pane, `delta`
 * appends freshly-typed content, `close` marks it finalized. STRICTLY scoped to
 * `workspace` so one workspace's artifacts never appear in another's dock.
 */
export function useRenderArtifacts(workspace: WorkspaceId): {
  artifacts: RenderArtifact[]
  close: (id: string) => void
} {
  const [artifacts, setArtifacts] = useState<RenderArtifact[]>([])

  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAgentEvent((e) => {
      if (e.type !== 'artifact_open' && e.type !== 'artifact_delta' && e.type !== 'artifact_close') return
      if (e.workspace !== workspace) return
      if (e.type === 'artifact_open') {
        setArtifacts((prev) => {
          const next = prev.filter((a) => a.id !== e.artifactId)
          next.push({ id: e.artifactId, kind: e.kind, title: e.title, content: '', done: false })
          return next.length > MAX_ARTIFACTS ? next.slice(next.length - MAX_ARTIFACTS) : next
        })
      } else if (e.type === 'artifact_delta') {
        setArtifacts((prev) => prev.map((a) => (a.id === e.artifactId ? { ...a, content: a.content + e.text } : a)))
      } else {
        setArtifacts((prev) => prev.map((a) => (a.id === e.artifactId ? { ...a, done: true } : a)))
      }
    })
  }, [workspace])

  const close = useCallback((id: string) => setArtifacts((prev) => prev.filter((a) => a.id !== id)), [])
  return { artifacts, close }
}

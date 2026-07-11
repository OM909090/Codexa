import { useCallback, useEffect, useRef, useState } from 'react'
import type { Artifact } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'

/**
 * Live view of the shared artifacts for a scope (a workspace, or
 * `workspace#conversation`). Refreshes on mount, whenever the PARENT agent
 * itself writes an artifact (a `write_artifact` tool_result), and whenever an
 * agent task finishes — that's when subagents have written their hand-off
 * artifacts. Debounced so a burst of events coalesces into one fetch.
 */
export function useArtifacts(scope: string): { artifacts: Artifact[]; refresh: () => void } {
  const [artifacts, setArtifacts] = useState<Artifact[]>([])
  // tool_result carries only toolId, not the tool name — track which toolIds
  // were a write_artifact call (from the preceding tool_call) so the result
  // can be recognized without a name field on the result event itself.
  const artifactCallsRef = useRef<Set<string>>(new Set())

  const refresh = useCallback(() => {
    if (!hasBridge) return
    void codexa.listArtifacts(scope).then(setArtifacts).catch(() => undefined)
  }, [scope])

  useEffect(() => { refresh() }, [refresh])

  useEffect(() => {
    if (!hasBridge) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = (): void => {
      if (timer) return
      timer = setTimeout(() => { timer = null; refresh() }, 400)
    }
    const unsub = codexa.onAgentEvent((e) => {
      if (e.type === 'tool_call' && e.name === 'write_artifact') {
        artifactCallsRef.current.add(e.toolId)
        return
      }
      if (e.type === 'tool_result' && artifactCallsRef.current.has(e.toolId)) {
        artifactCallsRef.current.delete(e.toolId)
        // The parent itself can call write_artifact directly (not just via a
        // subagent) — without this, its artifact wouldn't appear until the
        // whole task finishes, which could be minutes into a long-running turn.
        if (!e.isError) schedule()
        return
      }
      if (e.type === 'done' || (e.type === 'subagent' && e.status === 'completed')) schedule()
    })
    return () => { if (timer) clearTimeout(timer); unsub() }
  }, [refresh])

  return { artifacts, refresh }
}

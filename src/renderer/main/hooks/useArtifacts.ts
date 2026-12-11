import { useCallback, useEffect, useRef, useState } from 'react'
import type { Artifact } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/**
 * Live view of the shared artifacts for a scope (a workspace, or
 * `workspace#conversation`). Refreshes on mount and — primarily — whenever the
 * backend emits `artifact:changed(scope)` for THIS scope (the real write signal,
 * fired for the parent's `write_artifact`, helper agents' writes, and delegated-task output
 * alike). The prior `done`/tool-result heuristic is kept as a back-compat
 * fallback so refresh still works if the `artifact:changed` signal is ever
 * unavailable (e.g. an older preload). Debounced so a burst of events coalesces
 * into one fetch.
 */
export function useArtifacts(scope: string): { artifacts: Artifact[]; refresh: () => void } {
  const [artifacts, setArtifacts] = useState<Artifact[]>([])
  // tool_result carries only toolId, not the tool name — track which toolIds
  // were a write_artifact call (from the preceding tool_call) so the result
  // can be recognized without a name field on the result event itself.
  const artifactCallsRef = useRef<Set<string>>(new Set())
  // Bumped on scope change and unmount, so a listing for the PREVIOUS scope that
  // resolves late cannot overwrite the current one (or set state after unmount).
  const epoch = useRef(0)

  const invalidate = useCallback(() => {
    epoch.current += 1
  }, [])

  const refresh = useCallback(() => {
    if (!hasBridge) return
    const mine = ++epoch.current
    void codexa
      .listArtifacts(scope)
      .then((rows) => {
        if (mine !== epoch.current) return
        setArtifacts(rows)
      })
      .catch((err) => swallow(err, 'ui.list_artifacts_failed', { scope }))
  }, [scope])

  useEffect(() => {
    refresh()
    return invalidate
  }, [refresh, invalidate])

  useEffect(() => {
    if (!hasBridge) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = (): void => {
      if (timer) return
      timer = setTimeout(() => { timer = null; refresh() }, 400)
    }
    // Primary signal (§2.15): the backend tells us exactly when an artifact in a
    // scope was written/overwritten, so this scope's bar refreshes off a real
    // event instead of inferring it from agent activity.
    const unsubArtifact = codexa.onArtifactChanged((changedScope) => {
      if (changedScope === scope) schedule()
    })
    // Fallback heuristic (kept for back-compat): infer a likely write from the
    // agent stream when the direct signal isn't observed.
    const unsubAgent = codexa.onAgentEvent((e) => {
      if (e.type === 'tool_call' && e.name === 'write_artifact') {
        artifactCallsRef.current.add(e.toolId)
        return
      }
      if (e.type === 'tool_result' && artifactCallsRef.current.has(e.toolId)) {
        artifactCallsRef.current.delete(e.toolId)
        // The parent itself can call write_artifact directly (not just via a
        // helper agent) — without this, its artifact wouldn't appear until the
        // whole task finishes, which could be minutes into a long-running turn.
        if (!e.isError) schedule()
        return
      }
      if (e.type === 'done') schedule()
    })
    return () => { if (timer) clearTimeout(timer); unsubArtifact(); unsubAgent() }
  }, [refresh, scope])

  return { artifacts, refresh }
}

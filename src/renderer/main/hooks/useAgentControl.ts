import { useCallback, useEffect, useState } from 'react'
import type { AgentControl, WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'

/**
 * Subscribes to the backend `agent:control` signal, scoped to a workspace +
 * surface. Returns whether the agent is currently driving that surface and the
 * originating prompt (for showcase labels).
 *
 * Reveal is driven entirely by the signal; `open()`/`close()` are manual UI
 * escape hatches that toggle the local reveal state (e.g. the composer's browser
 * button, or dismissing a pane the agent left revealed). The BrowserOS mirror is
 * view-only, so there is no engine to show/hide here — just the pane.
 */
export function useAgentControl(workspace: WorkspaceId, surface: AgentControl['surface']) {
  const [active, setActive] = useState(false)
  const [prompt, setPrompt] = useState('')

  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAgentControl((c) => {
      if (c.workspace !== workspace || c.surface !== surface) return
      setActive(c.active)
      if (c.active && c.prompt) setPrompt(c.prompt)
    })
  }, [workspace, surface])

  const close = useCallback(() => {
    setActive(false)
  }, [])

  // Manual open (mirrors close): lets the composer's browser button reveal the
  // pane on demand — the right side is otherwise empty and reserved purely for
  // rendering the browser mirror / files.
  const open = useCallback(() => {
    setActive(true)
  }, [])

  return { active, prompt, close, open }
}

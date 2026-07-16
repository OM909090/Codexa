import { useCallback, useEffect, useState } from 'react'
import type { AgentControl, WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'

/**
 * Subscribes to the backend `agent:control` signal, scoped to a workspace +
 * surface. Returns whether the agent is currently driving that surface and the
 * originating prompt (for showcase labels).
 *
 * The browser is never auto-closed on task end (the agent closes it via the
 * `browser_close` tool), so `close()` is exposed as a manual escape hatch in
 * case the agent leaves it open.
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
    if (surface === 'browser' && hasBridge) void codexa.browserShow(false)
    setActive(false)
  }, [surface])

  // Manual open (mirrors close): lets the composer's browser button reveal the
  // embedded browser pane on demand — the right side is otherwise empty and
  // reserved purely for rendering the browser/files.
  const open = useCallback(() => {
    if (surface === 'browser' && hasBridge) void codexa.browserShow(true)
    setActive(true)
  }, [surface])

  return { active, prompt, close, open }
}

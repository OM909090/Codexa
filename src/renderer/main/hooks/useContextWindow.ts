import { useEffect, useState } from 'react'
import { parseSessionWorkspace, type AgentEvent, type WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'

export interface ContextWindowInfo {
  /** Active model's context window in tokens, or null when unknown. */
  contextWindow: number | null
  /** Input tokens of the most recent turn for this workspace (≈ window fill). */
  lastInputTokens: number
  /** How full the window is, clamped to 0..100. */
  contextPct: number
}

/**
 * Resolves the active model's context length and tracks how full the window
 * currently is for a single workspace. Mirrors the Dashboard's context meter:
 * the most recent turn's input tokens approximate the live window fill (using
 * cumulative session tokens would wrongly peg the bar at 100%).
 */
export function useContextWindow(workspace: WorkspaceId): ContextWindowInfo {
  const [contextWindow, setContextWindow] = useState<number | null>(null)
  const [lastInputTokens, setLastInputTokens] = useState(0)

  // Resolve the active model's context window; re-resolve when settings change.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const resolve = async () => {
      const [settings, models] = await Promise.all([codexa.getSettings(), codexa.listModels()])
      if (!alive) return
      const active = models.find((m) => m.id === settings.provider.model)
      setContextWindow(active?.contextLength ?? null)
    }
    void resolve().catch(() => undefined)
    const unsub = codexa.onSettingsChanged(() => void resolve())
    return () => {
      alive = false
      unsub()
    }
  }, [])

  // Track the most recent turn's input tokens for this workspace.
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onAgentEvent((e: AgentEvent) => {
      if (e.type === 'usage' && e.workspace === workspace && e.inputTokens > 0) {
        setLastInputTokens(e.inputTokens)
      }
    })
    return () => unsub()
  }, [workspace])

  // Reset the fill when a fresh session starts (or an old one is restored) for
  // this workspace — otherwise the meter keeps showing the previous
  // conversation's window fill after "New chat".
  useEffect(() => {
    if (!hasBridge) return
    const unsubCreated = codexa.onSessionCreated((id) => {
      if (parseSessionWorkspace(id) === workspace) setLastInputTokens(0)
    })
    const unsubHistory = codexa.onSessionHistory((id) => {
      if (parseSessionWorkspace(id) === workspace) setLastInputTokens(0)
    })
    return () => {
      unsubCreated()
      unsubHistory()
    }
  }, [workspace])

  const contextPct = contextWindow
    ? Math.min(100, Math.max(0, Math.round((lastInputTokens / contextWindow) * 100)))
    : 0

  return { contextWindow, lastInputTokens, contextPct }
}

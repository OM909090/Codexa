import { useEffect, useState } from 'react'
import { parseSessionWorkspace, type AgentEvent, type WorkspaceId } from '@shared/types'
import type { ModelInfo } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/**
 * Fallback context window (tokens) used when the provider's /models endpoint
 * does not advertise a `context_length` — e.g. NVIDIA NIM's OpenAI-compatible
 * listing. Mirrors the main-process `DEFAULT_CONTEXT_WINDOW` so the renderer's
 * gauge and the backend's context-fitting agree on the assumed window, and the
 * gauge stays visible instead of silently rendering nothing.
 */
const DEFAULT_CONTEXT_WINDOW = 200_000

export interface ContextWindowInfo {
  /** Active model's context window in tokens (falls back to a default when unknown). */
  contextWindow: number
  /** Input tokens of the most recent turn for this workspace (≈ window fill). */
  lastInputTokens: number
  /** Output tokens of the most recent turn for this workspace. */
  lastOutputTokens: number
  /** Reasoning/thinking tokens of the most recent turn, when the provider reports them. */
  lastReasoningTokens: number
  /** Prompt tokens served from a provider-side cache on the most recent turn. */
  lastCachedTokens: number
  /** How full the window is, clamped to 0..100. */
  contextPct: number
  /** Whether the active model supports reasoning/thinking (gates the Thinking line). */
  supportsReasoning: boolean
  /** Cumulative INPUT tokens across the whole session so far (all provider calls). */
  sessionInputTokens: number
  /** Cumulative OUTPUT tokens across the whole session so far. */
  sessionOutputTokens: number
  /** Fixed per-turn prompt overhead (local token estimates) for the hover breakdown. */
  breakdown: ContextBreakdown
}

/** Where the fixed per-turn input tokens go (local estimates). */
export interface ContextBreakdown {
  systemPrompt: number
  memory: number
  skills: number
  tools: number
  mcp: number
}

const ZERO_BREAKDOWN: ContextBreakdown = { systemPrompt: 0, memory: 0, skills: 0, tools: 0, mcp: 0 }

/**
 * Resolves the active model's context length and tracks how full the window
 * currently is for a single workspace. Mirrors the Dashboard's context meter:
 * the most recent turn's input tokens approximate the live window fill (using
 * cumulative session tokens would wrongly peg the bar at 100%).
 */
export function useContextWindow(workspace: WorkspaceId): ContextWindowInfo {
  const [models, setModels] = useState<ModelInfo[]>([])
  const [activeModelId, setActiveModelId] = useState<string>('')
  const [lastInputTokens, setLastInputTokens] = useState(0)
  const [lastOutputTokens, setLastOutputTokens] = useState(0)
  const [lastReasoningTokens, setLastReasoningTokens] = useState(0)
  const [lastCachedTokens, setLastCachedTokens] = useState(0)
  const [sessionInputTokens, setSessionInputTokens] = useState(0)
  const [sessionOutputTokens, setSessionOutputTokens] = useState(0)
  const [breakdown, setBreakdown] = useState<ContextBreakdown>(ZERO_BREAKDOWN)

  // Resolve the model list + configured model; re-resolve when settings change.
  // The configured model may be empty ("auto") — activeModelId is then filled
  // from the model id carried on each usage event below, so the meter resolves
  // even in auto mode instead of staying blank.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    // Provider identity (type + base URL) so a real provider SWITCH is handled
    // differently from an unrelated settings change. On a switch: replace the
    // model list (drop the old provider's models) AND reset the resolved model
    // to the configured value (which the provider-switch flow sets to '' →
    // clears), so the gauge stops sizing to the previous provider's window until
    // the next usage event resolves the new one. On an unrelated change: keep the
    // last non-empty list and the usage-derived model (no gauge flicker).
    let prevKey: string | null = null
    const resolve = async () => {
      const [settings, ms] = await Promise.all([codexa.getSettings(), codexa.listModels()])
      if (!alive) return
      const key = `${settings.provider.type}|${settings.provider.baseURL}`
      const providerChanged = prevKey !== null && key !== prevKey
      const initial = prevKey === null
      prevKey = key
      if (initial || providerChanged || ms.length > 0) setModels(ms)
      if (initial || providerChanged) setActiveModelId(settings.provider.model)
      else if (settings.provider.model) setActiveModelId(settings.provider.model)
    }
    void resolve().catch((err) => swallow(err, 'ui.context_window_resolve_failed', {}, 'warn'))
    const unsub = codexa.onSettingsChanged(() => void resolve())
    return () => {
      alive = false
      unsub()
    }
  }, [])

  // Track the most recent turn's input tokens for this workspace, and resolve
  // the active model from the id carried on the usage event (handles "auto").
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onAgentEvent((e: AgentEvent) => {
      if (e.type === 'usage' && e.workspace === workspace) {
        if (e.inputTokens > 0) setLastInputTokens(e.inputTokens)
        if (e.outputTokens > 0) setLastOutputTokens(e.outputTokens)
        if (typeof e.reasoningTokens === 'number') setLastReasoningTokens(e.reasoningTokens)
        if (typeof e.cachedTokens === 'number') setLastCachedTokens(e.cachedTokens)
        if (e.model) setActiveModelId(e.model)
        // Accumulate cumulative session spend — each usage event is one provider
        // call, so summing them gives the whole session's input/output totals.
        if (e.inputTokens > 0) setSessionInputTokens((n) => n + e.inputTokens)
        if (e.outputTokens > 0) setSessionOutputTokens((n) => n + e.outputTokens)
      } else if (e.type === 'context_breakdown' && e.workspace === workspace) {
        setBreakdown({ systemPrompt: e.systemPrompt, memory: e.memory, skills: e.skills, tools: e.tools, mcp: e.mcp })
      }
    })
    return () => unsub()
  }, [workspace])

  // Keep the gauge in sync with session lifecycle for this workspace:
  //   • New chat  → zero the fill (fresh, empty window).
  //   • Restore/switch to an existing session → HYDRATE from the persisted
  //     last-turn ledger so the meter shows *that* session's fill instead of
  //     resetting to 0. This is the fix for the gauge collapsing to empty when
  //     switching between sessions — the fill now survives the switch because
  //     it's re-read from disk rather than kept only in volatile live state.
  useEffect(() => {
    if (!hasBridge) return
    const reset = () => {
      setLastInputTokens(0)
      setLastOutputTokens(0)
      setLastReasoningTokens(0)
      setLastCachedTokens(0)
      setSessionInputTokens(0)
      setSessionOutputTokens(0)
      setBreakdown(ZERO_BREAKDOWN)
    }
    const hydrate = async (id: string): Promise<void> => {
      const u = await codexa.getLastTurnUsage(id)
      setLastInputTokens(u.inputTokens)
      setLastOutputTokens(u.outputTokens)
      setLastReasoningTokens(u.reasoningTokens)
      setLastCachedTokens(u.cachedTokens)
      // Resolve the model from the ledger row too, so the window (and thus the
      // fill %) is correct for a restored session even in "auto" mode.
      if (u.model) setActiveModelId(u.model)
      // Cumulative session spend (persisted) so the hover reflects the whole
      // restored session, not just turns seen live since mount. The breakdown
      // repopulates on the next turn (it's a per-run estimate, not persisted).
      const s = await codexa.getSessionUsage(id)
      setSessionInputTokens(s.inputTokens)
      setSessionOutputTokens(s.outputTokens)
      setBreakdown(ZERO_BREAKDOWN)
    }
    const unsubCreated = codexa.onSessionCreated((id) => {
      if (parseSessionWorkspace(id) === workspace) reset()
    })
    const unsubHistory = codexa.onSessionHistory((id) => {
      if (parseSessionWorkspace(id) !== workspace) return
      // On any failure, fall back to an empty gauge rather than a stale one.
      void hydrate(id).catch((err) => {
        swallow(err, 'ui.context_window_hydrate_failed', {}, 'warn')
        reset()
      })
    })
    return () => {
      unsubCreated()
      unsubHistory()
    }
  }, [workspace])

  const activeModel = models.find((m) => m.id === activeModelId)
  // Fall back to a sensible default window when the provider's /models omits
  // context_length (e.g. NVIDIA NIM) so the composer gauge is always visible
  // instead of silently rendering nothing. Guard against a non-positive/NaN
  // reported window too — `??` only catches null/undefined, but a 0/negative/NaN
  // contextLength would make contextPct NaN and break the gauge stroke.
  const reported = activeModel?.contextLength
  const contextWindow =
    typeof reported === 'number' && Number.isFinite(reported) && reported > 0 ? reported : DEFAULT_CONTEXT_WINDOW
  const supportsReasoning = activeModel?.reasoning ?? false
  const contextPct = Math.min(100, Math.max(0, Math.round((lastInputTokens / contextWindow) * 100)))

  return {
    contextWindow,
    lastInputTokens,
    lastOutputTokens,
    lastReasoningTokens,
    lastCachedTokens,
    contextPct,
    supportsReasoning,
    sessionInputTokens,
    sessionOutputTokens,
    breakdown
  }
}

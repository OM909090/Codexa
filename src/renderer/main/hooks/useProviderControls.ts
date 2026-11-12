import { useCallback, useEffect, useState } from 'react'
import type { ModelInfo } from '@shared/ipc'
import type { ReasoningEffort } from '@shared/settings'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

export interface ProviderControls {
  models: ModelInfo[]
  activeModel: string
  setModel: (id: string) => void
  effort: ReasoningEffort
  setEffort: (e: ReasoningEffort) => void
  /** Whether the active model appears to support reasoning effort. */
  supportsReasoning: boolean
  /** Effort levels offered for the active model (from its capability). */
  efforts: ReasoningEffort[]
}

const REASONING_HINTS = [
  'o1', 'o3', 'o4', 'gpt-5', 'gpt-6', 'reason', 'think', 'deepseek-r', 'qwq',
  'claude-3.7', 'claude-sonnet-4', 'claude-opus-4', 'claude-4', 'claude-5', 'claude-fable', 'claude-mythos',
  'grok-3', 'grok-4', 'gemini-2.5', 'gemini-3'
]

/**
 * Shared agent-panel controls: the active model + reasoning effort, persisted
 * to provider settings. Used by the dashboard and code-workspace composers so
 * the model can be switched directly from the agent panel.
 */
export function useProviderControls(): ProviderControls {
  const [models, setModels] = useState<ModelInfo[]>([])
  const [activeModel, setActiveModel] = useState('')
  const [effort, setEffortState] = useState<ReasoningEffort>('off')

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    // Track the provider identity (type + base URL) so a real provider SWITCH is
    // distinguished from an unrelated settings change. On a switch we replace the
    // model list even when the new provider returns NONE (so the previous
    // provider's now-invalid models can't linger and get picked → 404). On an
    // unrelated change we keep the last non-empty list so a transient empty /
    // timeout response doesn't blank the picker.
    let prevKey: string | null = null
    // Bounded self-heal: a custom/local provider is often unreachable at mount
    // (server still starting, base URL just fixed). Retry a few times so the
    // picker fills itself in once discovery succeeds, instead of sitting empty.
    let retryAttempts = 0
    let retryTimer: number | null = null
    const RETRY_MS = [2000, 4000, 8000, 15000]
    const clearRetry = (): void => {
      if (retryTimer !== null) { window.clearTimeout(retryTimer); retryTimer = null }
    }
    const apply = async (isRetry = false) => {
      if (!isRetry) { clearRetry(); retryAttempts = 0 }
      const [settings, list] = await Promise.all([codexa.getSettings(), codexa.listModels()])
      if (!alive) return
      setActiveModel(settings.provider.model)
      setEffortState(settings.provider.reasoningEffort)
      const key = `${settings.provider.type}|${settings.provider.baseURL}`
      const providerChanged = prevKey !== null && key !== prevKey
      const initial = prevKey === null
      prevKey = key
      if (initial || providerChanged || list.length > 0) setModels(list)
      if (list.length > 0) {
        retryAttempts = 0
      } else if (retryAttempts < RETRY_MS.length) {
        const d = RETRY_MS[retryAttempts] ?? 8000
        retryAttempts += 1
        clearRetry()
        retryTimer = window.setTimeout(
          () => void apply(true).catch((err) => swallow(err, 'ui.provider_models_failed', { via: 'retry' }, 'warn')),
          d
        )
      }
    }
    void apply().catch((err) => swallow(err, 'ui.provider_models_failed', { via: 'mount' }, 'warn'))
    const unsub = codexa.onSettingsChanged(
      () => void apply().catch((err) => swallow(err, 'ui.provider_models_failed', { via: 'settings' }, 'warn'))
    )
    // Returning to the window is the natural moment after the user starts/fixes
    // the provider server in a terminal — re-probe so the picker refreshes.
    const onFocus = (): void =>
      void apply().catch((err) => swallow(err, 'ui.provider_models_failed', { via: 'focus' }, 'warn'))
    window.addEventListener('focus', onFocus)
    return () => { alive = false; clearRetry(); window.removeEventListener('focus', onFocus); unsub() }
  }, [])

  // Memoized + bridge-guarded so the identities are stable (no needless
  // re-renders in consumers) and calling them without a preload can't throw.
  const setModel = useCallback((id: string) => {
    setActiveModel(id)
    if (hasBridge) void codexa.saveSettings({ provider: { model: id } })
  }, [])
  const setEffort = useCallback((e: ReasoningEffort) => {
    setEffortState(e)
    if (hasBridge) void codexa.saveSettings({ provider: { reasoningEffort: e } })
  }, [])


  // Reasoning support is per-model. When the provider reports capability
  // (OpenRouter `supported_parameters`), the backend already returns the exact
  // effort set for that model ([] when it has no reasoning → control hidden).
  // When capability is unknown (providers that don't expose it), fall back to a
  // name hint or the model's reasoning flag with the standard level set.
  const active = models.find((m) => m.id === activeModel)
  const nameHint = REASONING_HINTS.some((h) => activeModel.toLowerCase().includes(h))
  const isReasoning = Boolean(active?.reasoning) || nameHint || Boolean(active?.efforts && active.efforts.length > 0)
  const efforts: ReasoningEffort[] =
    active?.efforts && active.efforts.length > 0
      ? active.efforts
      : isReasoning
        ? ['off', 'low', 'medium', 'high']
        : []
  const supportsReasoning = efforts.length > 0 || isReasoning

  // The composer model picker lists CHAT models only — a provider like NVIDIA
  // NIM returns embedding/image/rerank models in the same /models list, and
  // those must never appear as selectable chat models.
  const chatModels = models.filter((m) => (m.kind ?? 'chat') === 'chat')

  return { models: chatModels, activeModel, setModel, effort, setEffort, supportsReasoning, efforts }
}

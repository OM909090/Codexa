import { useCallback, useEffect, useState } from 'react'
import type { ModelInfo } from '@shared/ipc'
import type { ReasoningEffort } from '@shared/settings'
import { codexa, hasBridge } from '../lib/api'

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
  'o1', 'o3', 'o4', 'gpt-5', 'reason', 'think', 'deepseek-r', 'qwq',
  'claude-3.7', 'claude-sonnet-4', 'claude-opus-4', 'grok-3', 'gemini-2.5', 'gemini-3'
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
    const sync = async () => {
      const [settings, list] = await Promise.all([codexa.getSettings(), codexa.listModels()])
      if (!alive) return
      setActiveModel(settings.provider.model)
      setEffortState(settings.provider.reasoningEffort)
      if (list.length > 0) setModels(list)
    }
    void sync().catch(() => undefined)
    const unsub = codexa.onSettingsChanged((s) => {
      setActiveModel(s.provider.model)
      setEffortState(s.provider.reasoningEffort)
      // The provider (baseURL/apiKey) may have changed → re-fetch the live model
      // list from the new endpoint so the picker reflects the current provider
      // instead of a stale list.
      void codexa.listModels().then((list) => { if (alive && list.length > 0) setModels(list) })
    })
    return () => { alive = false; unsub() }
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
  // name hint with the standard level set. The control is shown iff there are
  // levels to offer, so options never appear for a model that ignores them.
  const active = models.find((m) => m.id === activeModel)
  const nameHint = REASONING_HINTS.some((h) => activeModel.toLowerCase().includes(h))
  const efforts: ReasoningEffort[] = active
    ? active.efforts ?? []
    : nameHint
      ? ['off', 'low', 'medium', 'high']
      : []
  const supportsReasoning = efforts.length > 0

  // The composer model picker lists CHAT models only — a provider like NVIDIA
  // NIM returns embedding/image/rerank models in the same /models list, and
  // those must never appear as selectable chat models.
  const chatModels = models.filter((m) => (m.kind ?? 'chat') === 'chat')

  return { models: chatModels, activeModel, setModel, effort, setEffort, supportsReasoning, efforts }
}

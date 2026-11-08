/**
 * Reasoning / effort helpers: how the app offers reasoning controls, maps its
 * effort ladder to a provider-accepted level, and detects reasoning support
 * from the model registry (with a name-hint fallback).
 */
import type { ReasoningEffort } from '@shared/settings'
import type { OpenAIModel } from './types'

/**
 * Effort levels to offer for a model. No provider API enumerates exact per-model
 * effort levels, so we offer the standard provider-honored set (what OpenRouter
 * `reasoning.effort` and OpenAI `reasoning_effort` accept) whenever the model
 * supports reasoning. A model the registry reports as NON-reasoning gets NONE,
 * so the control is hidden rather than showing options that do nothing.
 */
export function effortsFor(reasoning: boolean | undefined): ReasoningEffort[] {
  if (reasoning === false) return []
  return ['off', 'low', 'medium', 'high']
}

/** Collapse the internal effort ladder to a provider-accepted level. */
export function normalizeEffort(e: ReasoningEffort): 'low' | 'medium' | 'high' {
  if (e === 'low') return 'low'
  if (e === 'medium') return 'medium'
  return 'high' // high / xhigh / max all map to the provider's "high"
}

/** Anthropic thinking budget (tokens) for an effort level. */
export function thinkingBudget(e: ReasoningEffort): number {
  switch (normalizeEffort(e)) {
    case 'low':
      return 4096
    case 'medium':
      return 8192
    default:
      return 16384
  }
}

/**
 * Detect reasoning/effort support from a model's `supported_parameters`
 * (OpenRouter) or its `capabilities.reasoning` flag (OpenCode / models.dev).
 * Returns undefined when the provider doesn't report params, so a caller can
 * fall back to the name hint rather than wrongly hiding the control.
 */
export function detectReasoning(m: OpenAIModel): boolean | undefined {
  // OpenCode / models.dev: `capabilities.reasoning: { supported: true }`
  // (older rows wrote a bare boolean).
  const r = m.capabilities?.reasoning
  if (r !== undefined && r !== null) {
    if (typeof r === 'boolean') return r
    if (typeof r.supported === 'boolean') return r.supported
  }
  const params = m.supported_parameters
  if (!Array.isArray(params)) return undefined
  return params.some((p) => {
    const x = p.toLowerCase()
    return x === 'reasoning' || x === 'reasoning_effort' || x === 'include_reasoning'
  })
}

/**
 * Name-hint tokens for reasoning/thinking support, used ONLY as a fallback when
 * the registry (`/models` `supported_parameters`) is silent about a model.
 * Mirrors the renderer's `useProviderControls` hint list, but lives here so the
 * main process has one authority: a registry-reported value always wins, and
 * this hint only fills the gap. A miss returns `false` (never marks a
 * registry-known reasoning model as non-reasoning).
 */
const REASONING_NAME_HINTS = [
  'o1', 'o3', 'o4', 'gpt-5', 'reason', 'think', 'deepseek-r', 'qwq',
  'claude-3.7', 'claude-sonnet-4', 'claude-opus-4', 'claude-4', 'claude-5',
  'grok-3', 'grok-4', 'gemini-2.5', 'gemini-3'
]

/** Reasoning-support name heuristic (fallback only; see {@link REASONING_NAME_HINTS}). */
export function detectReasoningByName(model: string): boolean {
  const hay = model.toLowerCase()
  return REASONING_NAME_HINTS.some((h) => hay.includes(h))
}

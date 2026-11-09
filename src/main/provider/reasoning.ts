/**
 * Reasoning / effort helpers: how the app offers reasoning controls, maps its
 * effort ladder to a provider-accepted level, and detects reasoning support
 * from the model registry (with a name-hint fallback).
 */
import type { ReasoningEffort } from '@shared/settings'
import type { OpenAIModel } from './types'

/**
 * The full internal effort ladder, low → high. `off` disables reasoning; the
 * rest select thinking depth. Every non-off member is a token OpenAI's
 * `reasoning_effort`, OpenRouter's `reasoning.effort` and the Anthropic-side
 * gateways accept verbatim, so the wire value is the token itself.
 */
export const EFFORT_LADDER = ['off', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type EffortLevel = (typeof EFFORT_LADDER)[number]

/**
 * Fallback ladder offered when a model is known (or guessed) to reason but NO
 * layer — provider `/models` metadata, curated registry — says WHICH levels it
 * takes. Kept deliberately at the conservative four: these always work over the
 * unified gateways and the OpenAI-compatible family, and a model whose real
 * ladder is wider gets it from the data layers, never from this default.
 */
export const DEFAULT_EFFORT_LADDER: ReasoningEffort[] = ['off', 'low', 'medium', 'high']

/**
 * The ordering key used to sort/validate provider-advertised effort tokens.
 * Provider tokens not in the ladder (`minimal`, which Codexa does not offer)
 * are dropped by the caller.
 */
const LADDER_ORDER = new Map(EFFORT_LADDER.map((e, i) => [e, i] as const))

/**
 * Effort levels to offer for a model whose ONLY known fact is "reasoning
yes/no/unknown" — the curated-override and safe-default paths. No provider API
 * enumerates exact per-model effort levels outside the `/models` effort
 * metadata, so the fallback is the conservative ladder (see
 * {@link DEFAULT_EFFORT_LADDER}). A model the registry reports as
 * NON-reasoning gets NONE, so the control is hidden rather than showing options
 * that do nothing.
 */
export function effortsFor(reasoning: boolean | undefined): ReasoningEffort[] {
  if (reasoning === false) return []
  return [...DEFAULT_EFFORT_LADDER]
}

/**
 * Map a provider's advertised effort tokens onto Codexa's ladder. Unknown
 * tokens (`minimal` — not offered by Codexa) are dropped; the result is sorted
 * in ladder order (ascending). `none` maps to `off` (identical semantics:
 * reasoning disabled). Returns `undefined` when the model did not advertise an
 * effort list at all, so the caller can fall back to the registry; returns []
 * when it advertised an EMPTY/absent selection (no control to show).
 */
export function detectProviderEfforts(m: OpenAIModel): ReasoningEffort[] | undefined {
  // OpenRouter: `reasoning.supported_efforts` (gateway tokens, highest-first).
  // OpenCode / models.dev: `capabilities.reasoning.effort` (model's own list).
  const advertised =
    (Array.isArray(m.reasoning?.supported_efforts) ? m.reasoning?.supported_efforts : undefined) ??
    (m.capabilities?.reasoning && typeof m.capabilities.reasoning === 'object' && Array.isArray(m.capabilities.reasoning.effort)
      ? m.capabilities.reasoning.effort
      : undefined)
  if (!advertised) return undefined
  const mandatory = m.reasoning?.mandatory === true
  const out = new Set<ReasoningEffort>()
  for (const raw of advertised) {
    const t = String(raw).toLowerCase().trim()
    if (t === 'none') {
      if (!mandatory) out.add('off')
      continue
    }
    const level = (EFFORT_LADDER as readonly string[]).includes(t) ? (t as ReasoningEffort) : undefined
    // 'minimal' and anything unrecognised are dropped — Codexa offers ladder
    // members only.
    if (level) out.add(level)
  }
  return [...out].sort((a, b) => (LADDER_ORDER.get(a) ?? 99) - (LADDER_ORDER.get(b) ?? 99))
}

/**
 * Does the provider's `/models` metadata EXPLICITLY say reasoning exists but
 * offers NO effort selection (OpenCode/models.dev `capabilities.reasoning:
 * { supported: true, toggle: true }` with no `effort` list)? Distinguishes
 * "advertised reasoning, no levels" from "provider said nothing about
 * reasoning" — the former hides the control ([]), the latter falls back to the
 * registry. A bare `supported_parameters: ['reasoning']` counts as no
 * information (undefined), as does a bare `reasoning: true` boolean.
 */
export function providerEffortsUnavailable(m: OpenAIModel): boolean {
  // 9Router proxy: the endpoint explicitly says NO effort level is honored here.
  if (m.capabilities?.thinkingEffortSupported === false) return true
  const r = m.capabilities?.reasoning
  if (r === null || r === undefined) return false
  if (typeof r === 'boolean') return false
  if (r.supported !== true) return false
  return !Array.isArray(r.effort)
}

/**
 * Does the endpoint explicitly advertise that thinking CANNOT be disabled?
 * (9Router proxy: `thinkingCanDisable: false`.) When true, `off` must not be
 * offered and a stored `off` sends nothing (the provider's thinking-on default
 * applies) — same semantics as OpenRouter's `reasoning.mandatory`.
 */
export function providerEffortsMandatory(m: OpenAIModel): boolean {
  return m.capabilities?.thinkingCanDisable === false
}

/**
 * The wire token for an effort level. Every non-off ladder member is already a
 * token the providers accept verbatim, so this is an identity map that exists
 * so the call sites read correctly and so an unexpected value can never leak
 * onto the wire (falls back to `'high'`, the conservative maximum).
 */
export function effortWireValue(e: ReasoningEffort): 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  if (e === 'low') return 'low'
  if (e === 'medium') return 'medium'
  if (e === 'high') return 'high'
  if (e === 'xhigh') return 'xhigh'
  return e === 'max' ? 'max' : 'high'
}

/**
 * Clamp a requested effort to the levels the MODEL actually supports (stale
 * settings after a model switch, or a subagent override). `off` always passes
 * through — it is never sent on the wire anyway (reasoning just stays off, or
 * the provider's thinking-on default applies for mandatory models). Otherwise:
 * the requested level if offered; else the nearest LOWER offered level; else
 * the lowest offered level above it (a too-low request on a model that only
 * does 'high'+ is better served at its floor); else `off` when the model
 * offers no effort selection at all (send nothing — the model decides).
 */
export function clampEffort(requested: ReasoningEffort, supported: readonly ReasoningEffort[]): ReasoningEffort {
  if (requested === 'off') return 'off'
  const ranked = supported.filter((e) => e !== 'off').slice().sort((a, b) => (LADDER_ORDER.get(a) ?? 99) - (LADDER_ORDER.get(b) ?? 99))
  if (ranked.length === 0) return 'off'
  if (ranked.includes(requested)) return requested
  const reqRank = LADDER_ORDER.get(requested) ?? 99
  const below = ranked.filter((e) => (LADDER_ORDER.get(e) ?? 99) < reqRank)
  const nearestBelow = below.length > 0 ? below[below.length - 1] : undefined
  if (nearestBelow !== undefined) return nearestBelow
  return ranked[0] ?? 'off'
}

/** Anthropic thinking budget (tokens) for an effort level. Budgets are
 *  strictly increasing so a higher rung genuinely buys more thinking room;
 *  the native-Anthropic body already sizes `max_tokens` ≥ budget + 1024. */
export function thinkingBudget(e: ReasoningEffort): number {
  switch (e) {
    case 'low':
      return 4096
    case 'medium':
      return 8192
    case 'high':
      return 16384
    case 'xhigh':
      return 32768
    default:
      return 65536 // 'max' (and any unknown high rung)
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

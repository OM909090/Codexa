import type { ModelInfo, ThinkingLevel } from '../llm/types'

export const VISIBLE_THINKING_LEVELS = ['default', 'low', 'medium', 'high', 'max'] as const

export function normalizeThinkingLevel(level: ThinkingLevel | string | null | undefined): ThinkingLevel {
  switch (level) {
    case 'low':
    case 'medium':
    case 'high':
    case 'max':
      return level
    case 'auto':
      return 'max'
    case 'default':
    case 'none':
    default:
      return 'default'
  }
}

export function coerceThinkingLevelForModel(
  level: ThinkingLevel | string | null | undefined,
  model?: ModelInfo | null,
): ThinkingLevel {
  const normalized = normalizeThinkingLevel(level)
  if (normalized === 'default') return normalized
  if (!model?.capabilities.supportsThinking) return 'default'
  return normalized
}

export function isThinkingEnabled(
  level: ThinkingLevel | string | null | undefined,
  model?: ModelInfo | null,
): boolean {
  const normalized = normalizeThinkingLevel(level)
  if (normalized === 'default') return false
  if (model && !model.capabilities.supportsThinking) return false
  return true
}

export function getThinkingBudgetTokens(
  level: ThinkingLevel | string | null | undefined,
  model: ModelInfo,
): number | undefined {
  if (!isThinkingEnabled(level, model)) return undefined

  const normalized = normalizeThinkingLevel(level)
  const budgets = model.capabilities.thinkingTokenBudgets

  if (normalized === 'max') {
    return budgets?.max ?? budgets?.auto ?? budgets?.high ?? Math.max(1024, model.capabilities.maxOutputTokens)
  }

  return budgets?.[normalized] ?? ({ low: 4000, medium: 10000, high: 32000 } as const)[normalized]
}

export function reasoningEffortForLevel(
  level: ThinkingLevel | string | null | undefined,
): 'low' | 'medium' | 'high' | undefined {
  switch (normalizeThinkingLevel(level)) {
    case 'low':
      return 'low'
    case 'medium':
      return 'medium'
    case 'high':
    case 'max':
      return 'high'
    default:
      return undefined
  }
}

export function thinkingLevelLabel(level: ThinkingLevel | string | null | undefined): string {
  switch (normalizeThinkingLevel(level)) {
    case 'low':
      return 'Low'
    case 'medium':
      return 'Medium'
    case 'high':
      return 'High'
    case 'max':
      return 'Max'
    default:
      return 'Default'
  }
}

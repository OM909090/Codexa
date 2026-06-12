import type { ModelInfo, ThinkingLevel } from '../../llm/types'

/** Monochrome provider styling — white/black palette only */
export const PROVIDER_STYLES: Record<string, { dot: string; bg: string; text: string }> = {
  anthropic:  { dot: '#ffffff', bg: 'rgba(255,255,255,0.08)', text: '#ffffff' },
  openai:     { dot: '#cccccc', bg: 'rgba(255,255,255,0.06)', text: '#cccccc' },
  openrouter: { dot: '#999999', bg: 'rgba(255,255,255,0.04)', text: '#999999' },
  custom:     { dot: '#666666', bg: 'rgba(255,255,255,0.03)', text: '#666666' },
}

export const THINKING_LEVELS: { level: ThinkingLevel; label: string; budget?: string }[] = [
  { level: 'default', label: 'Default' },
  { level: 'low',     label: 'Low',     budget: 'Small budget' },
  { level: 'medium',  label: 'Medium',  budget: 'Balanced' },
  { level: 'high',    label: 'High',    budget: 'Deep' },
  { level: 'max',     label: 'Max',     budget: 'Model maximum' },
]

export function formatPrice(m: ModelInfo): string {
  if (!m.pricing) return ''
  return `$${m.pricing.inputPer1M.toFixed(2)}/$${m.pricing.outputPer1M.toFixed(2)}`
}

export function formatContextTokens(maxContextTokens?: number): string {
  if (!maxContextTokens) return '—'
  if (maxContextTokens >= 1_000_000) {
    return `${(maxContextTokens / 1_000_000).toFixed(1)}M`
  }
  return `${(maxContextTokens / 1000).toFixed(0)}K`
}

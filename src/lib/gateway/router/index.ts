/**
 * Layer 4: AI Model Gateway
 * Model Router — task → model routing, cost vs quality optimization
 */

import { PROVIDERS, type Provider } from '@/lib/providers'

export type TaskType = 'chat' | 'code_gen' | 'code_review' | 'debugging' | 'refactoring' | 'documentation' | 'search'

interface RouterConfig {
  defaultProvider: string
  defaultModel: string
  taskMapping: Record<TaskType, { provider: string; model: string }>
  fallbackChain: string[]
  preferCheapest: boolean
}

let config: RouterConfig = {
  defaultProvider: 'claude',
  defaultModel: 'claude-sonnet-4-20250514',
  taskMapping: {
    chat: { provider: 'claude', model: 'claude-3-5-haiku-20241022' },
    code_gen: { provider: 'claude', model: 'claude-sonnet-4-20250514' },
    code_review: { provider: 'claude', model: 'claude-3-5-sonnet-20241022' },
    debugging: { provider: 'claude', model: 'claude-3-5-sonnet-20241022' },
    refactoring: { provider: 'deepseek', model: 'deepseek-chat' },
    documentation: { provider: 'openai', model: 'gpt-4o-mini' },
    search: { provider: 'groq', model: 'llama-3.3-70b-versatile' },
  },
  fallbackChain: ['claude', 'openai', 'deepseek', 'groq', 'openrouter'],
  preferCheapest: false,
}

export function detectTaskType(prompt: string): TaskType {
  const lower = prompt.toLowerCase()

  if (lower.includes('explain') || lower.includes('what is') || lower.includes('how does') || lower.includes('tell me about')) return 'chat'
  if (lower.includes('create') || lower.includes('build') || lower.includes('write') || lower.includes('generate') || lower.includes('implement')) return 'code_gen'
  if (lower.includes('review') || lower.includes('check') || lower.includes('audit') || lower.includes('inspect')) return 'code_review'
  if (lower.includes('bug') || lower.includes('fix') || lower.includes('error') || lower.includes('debug') || lower.includes('issue')) return 'debugging'
  if (lower.includes('refactor') || lower.includes('clean') || lower.includes('improve') || lower.includes('optimize')) return 'refactoring'
  if (lower.includes('document') || lower.includes('comment') || lower.includes('readme') || lower.includes('docstring')) return 'documentation'
  if (lower.includes('find') || lower.includes('search') || lower.includes('locate') || lower.includes('where is')) return 'search'

  return 'code_gen' // default for coding agent
}

export function routeTask(prompt: string, userProvider?: string): { provider: Provider; model: string } {
  const taskType = detectTaskType(prompt)
  const mapping = config.taskMapping[taskType]

  const providerId = userProvider || mapping.provider || config.defaultProvider
  const model = mapping.model || config.defaultModel

  const provider = PROVIDERS.find(p => p.id === providerId)
  if (!provider) return { provider: PROVIDERS.find(p => p.id === config.defaultProvider)!, model: config.defaultModel }

  return { provider, model }
}

export function getFallbackProviders(currentProviderId: string): Provider[] {
  const idx = config.fallbackChain.indexOf(currentProviderId)
  const chain = idx >= 0 ? config.fallbackChain.slice(idx + 1) : config.fallbackChain
  return chain.map(id => PROVIDERS.find(p => p.id === id)).filter(Boolean) as Provider[]
}

export function estimateCost(providerId: string, modelId: string, inputTokens: number, outputTokens: number): number {
  const rates: Record<string, Record<string, { input: number; output: number }>> = {
    claude: {
      'claude-sonnet-4-20250514': { input: 3.00, output: 15.00 },
      'claude-3-5-sonnet-20241022': { input: 3.00, output: 15.00 },
      'claude-3-5-haiku-20241022': { input: 0.80, output: 4.00 },
      'claude-3-opus-20240229': { input: 15.00, output: 75.00 },
    },
    openai: {
      'gpt-4o': { input: 2.50, output: 10.00 },
      'gpt-4o-mini': { input: 0.15, output: 0.60 },
      'gpt-4-turbo': { input: 10.00, output: 30.00 },
    },
    groq: {
      'llama-3.3-70b-versatile': { input: 0.59, output: 0.79 },
      'llama-3.1-8b-instant': { input: 0.05, output: 0.08 },
      'mixtral-8x7b-32768': { input: 0.24, output: 0.24 },
    },
    deepseek: {
      'deepseek-chat': { input: 0.27, output: 1.10 },
      'deepseek-reasoner': { input: 0.55, output: 2.19 },
    },
    openrouter: {},
    gemini: {
      'gemini-2.0-flash': { input: 0.10, output: 0.40 },
      'gemini-2.5-pro': { input: 1.25, output: 10.00 },
    },
  }

  const modelRate = rates[providerId]?.[modelId]
  if (!modelRate) return 0

  return (inputTokens / 1_000_000) * modelRate.input + (outputTokens / 1_000_000) * modelRate.output
}

export function getRouterConfig(): RouterConfig { return config }
export function updateRouterConfig(updates: Partial<RouterConfig>): void { config = { ...config, ...updates } }

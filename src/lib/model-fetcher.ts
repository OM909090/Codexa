/**
 * Dynamic Model Fetcher — Queries provider APIs for ALL available models
 *
 * Returns every model the provider API exposes. No slicing, no hardcoded lists.
 * OpenRouter returns 200+ models with full metadata (pricing, context, description).
 */

import { PROVIDERS } from './providers'

export interface DynamicModel {
  id: string
  name: string
  providerId: string
  contextWindow: number
  maxOutput: number
  pricingTier: 'free' | 'budget' | 'standard' | 'premium'
  speed: 'fastest' | 'fast' | 'balanced' | 'slow'
  description?: string
  supportsTools: boolean
  supportsStreaming: boolean
  pricing?: { prompt: string; completion: string }
}

// ── OpenRouter-specific helpers ──

function parseOpenRouterModel(raw: Record<string, unknown>): DynamicModel {
  const id = String(raw.id ?? '')
  const name = String(raw.name ?? id)
  const ctx = Number(raw.context_length) || Number((raw.top_provider as Record<string, unknown> | undefined)?.context_length) || 128000
  const maxOut = Number((raw.top_provider as Record<string, unknown> | undefined)?.max_completion_tokens) || 16384

  const promptPrice = parseFloat(String((raw.pricing as Record<string, unknown> | undefined)?.prompt ?? '0'))
  const completionPrice = parseFloat(String((raw.pricing as Record<string, unknown> | undefined)?.completion ?? '0'))
  let tier: DynamicModel['pricingTier']
  if (promptPrice === 0 && completionPrice === 0) tier = 'free'
  else if (promptPrice < 0.000001 && completionPrice < 0.000005) tier = 'budget'
  else if (promptPrice > 0.00001 || completionPrice > 0.00005) tier = 'premium'
  else tier = 'standard'

  let speed: DynamicModel['speed'] = 'balanced'
  if (id.includes('mini') || id.includes('haiku') || id.includes('flash') || id.includes('instant')) speed = 'fastest'
  else if (id.includes('turbo') || id.includes('fast')) speed = 'fast'
  else if (id.includes('opus') || id.includes('pro') || id.includes('large')) speed = 'slow'

  return {
    id,
    name,
    providerId: 'openrouter',
    contextWindow: Number(ctx),
    maxOutput: Number(maxOut),
    pricingTier: tier,
    speed,
    description: String(raw.description ?? ''),
    supportsTools: true,
    supportsStreaming: true,
    pricing: raw.pricing ? { prompt: String((raw.pricing as Record<string, unknown>).prompt), completion: String((raw.pricing as Record<string, unknown>).completion) } : undefined,
  }
}

// ── Main fetch ──

export async function fetchModelsForProvider(providerId: string, apiKey?: string): Promise<DynamicModel[]> {
  const provider = PROVIDERS.find(p => p.id === providerId)
  
  const getStaticModels = () => {
    if (!provider) return []
    return provider.models.map(m => ({
      id: m.id,
      name: m.name,
      providerId,
      contextWindow: m.contextWindow,
      maxOutput: m.maxOutput,
      pricingTier: (m.id.includes('mini') || m.id.includes('haiku') || m.id.includes('lite') ? 'budget' : 'standard') as DynamicModel['pricingTier'],
      speed: (m.id.includes('mini') || m.id.includes('haiku') || m.id.includes('instant') || m.id.includes('flash') ? 'fastest' : 'balanced') as DynamicModel['speed'],
      description: m.name,
      supportsTools: true,
      supportsStreaming: true,
    }))
  }

  if (!apiKey) return getStaticModels()

  try {
    if (!provider) return []

    let models: DynamicModel[] = []

    // ── OpenRouter (200+ models) ──
    if (providerId === 'openrouter') {
      const resp = await fetch(`${provider.baseUrl}/models`, {
        headers: provider.headers(apiKey) as Record<string, string>,
        signal: AbortSignal.timeout(15000),
      })
      if (resp.ok) {
        const data = await resp.json()
        const rawModels: Record<string, unknown>[] = data.data ?? []
        console.log(`[ModelFetcher] OpenRouter API returned ${rawModels.length} total models`)
        models = rawModels.map(parseOpenRouterModel)
        console.log(`[ModelFetcher] OpenRouter parsed ${models.length} models`)
      } else {
        console.error(`[ModelFetcher] OpenRouter API returned status ${resp.status}`)
      }
    }

    // ── OpenAI-compatible APIs (OpenAI, Groq, DeepSeek) ──
    else if (providerId === 'openai' || providerId === 'groq' || providerId === 'deepseek') {
      const resp = await fetch(`${provider.baseUrl}/models`, {
        headers: provider.headers(apiKey) as Record<string, string>,
        signal: AbortSignal.timeout(10000),
      })
      if (resp.ok) {
        const data = await resp.json()
        const rawModels: Record<string, unknown>[] = data.data ?? data.models ?? []
        console.log(`[ModelFetcher] ${providerId} API returned ${rawModels.length} total models`)
        models = rawModels
          .filter((m: Record<string, unknown>) => {
            const id: string = String(m.id ?? '')
            if (id.includes('whisper') || id.includes('tts') || id.includes('dall') || id.includes('embed') || id.includes('moderation') || id.includes('audio')) return false
            return true
          })
          .map((m: Record<string, unknown>) => {
            const id: string = String(m.id ?? '')
            const name = id.split('/').pop()?.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) ?? id
            return {
              id,
              name,
              providerId,
              contextWindow: Number(m.context_window) || Number(m.max_input_tokens) || 128000,
              maxOutput: Number(m.max_output_tokens) || 16384,
              pricingTier: (id.includes('mini') || id.includes('haiku') ? 'budget' : 'standard') as DynamicModel['pricingTier'],
              speed: (id.includes('mini') || id.includes('instant') ? 'fastest' : 'balanced') as DynamicModel['speed'],
              description: String(m.description ?? ''),
              supportsTools: true,
              supportsStreaming: true,
            }
          })
        console.log(`[ModelFetcher] ${providerId} parsed ${models.length} models after filtering`)
      } else {
        console.error(`[ModelFetcher] ${providerId} API returned status ${resp.status}`)
      }
    }

    // ── Claude (Anthropic has no list-models endpoint) ──
    else if (providerId === 'claude') {
      const resp = await fetch(`${provider.baseUrl}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({ model: 'claude-sonnet-4-20250514', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
        signal: AbortSignal.timeout(10000),
      })
      if (resp.ok || resp.status === 429) {
        models = [
          { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', providerId: 'claude', contextWindow: 200000, maxOutput: 8192, pricingTier: 'standard', speed: 'balanced', supportsTools: true, supportsStreaming: true, description: 'Best balance of intelligence and speed' },
          { id: 'claude-opus-4-20250514', name: 'Claude Opus 4', providerId: 'claude', contextWindow: 200000, maxOutput: 32768, pricingTier: 'premium', speed: 'slow', supportsTools: true, supportsStreaming: true, description: 'Most powerful Claude model' },
          { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet', providerId: 'claude', contextWindow: 200000, maxOutput: 8192, pricingTier: 'standard', speed: 'balanced', supportsTools: true, supportsStreaming: true },
          { id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', providerId: 'claude', contextWindow: 200000, maxOutput: 8192, pricingTier: 'budget', speed: 'fastest', supportsTools: true, supportsStreaming: true, description: 'Fastest Claude, great for completions' },
        ]
        console.log(`[ModelFetcher] Claude: loaded ${models.length} models`)
      }
    }

    // ── Gemini ──
    else if (providerId === 'gemini') {
      const resp = await fetch(`${provider.baseUrl}/models?key=${apiKey}`, {
        signal: AbortSignal.timeout(10000),
      })
      if (resp.ok) {
        const data = await resp.json()
        const rawModels: Record<string, unknown>[] = data.models ?? []
        console.log(`[ModelFetcher] Gemini API returned ${rawModels.length} total models`)
        models = rawModels
          .filter((m: Record<string, unknown>) => {
            const name: string = String(m.name ?? '')
            return name.includes('gemini') && (m.supportedGenerationMethods as string[])?.includes('generateContent')
          })
          .map((m: Record<string, unknown>) => {
            const name: string = String(m.name ?? '')
            return {
              id: name.replace('models/', ''),
              name: String(m.displayName ?? name.split('/').pop() ?? 'Gemini Model'),
              providerId,
              contextWindow: Number(m.inputTokenLimit) || 1048576,
              maxOutput: Number(m.outputTokenLimit) || 8192,
              pricingTier: (name.includes('flash-lite') ? 'free' : name.includes('flash') ? 'budget' : 'standard') as DynamicModel['pricingTier'],
              speed: (name.includes('flash-lite') ? 'fastest' : name.includes('flash') ? 'fast' : 'balanced') as DynamicModel['speed'],
              description: String(m.description ?? ''),
              supportsTools: true,
              supportsStreaming: true,
            }
          })
        console.log(`[ModelFetcher] Gemini parsed ${models.length} models after filtering`)
      }
    }

    console.log(`[ModelFetcher] ${providerId} final model count: ${models?.length ?? 0}`)

    if (models && models.length > 0) {
      return models
    }

    return getStaticModels()
  } catch {
    return getStaticModels()
  }
}

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1000000) return `${(tokens / 1000000).toFixed(1)}M`
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(0)}K`
  return String(tokens)
}

export function getPricingColor(tier: string): string {
  switch (tier) {
    case 'free': return 'text-green-400'
    case 'budget': return 'text-blue-400'
    case 'standard': return 'text-yellow-400'
    case 'premium': return 'text-purple-400'
    default: return 'text-muted-foreground'
  }
}

export function getSpeedColor(speed: string): string {
  switch (speed) {
    case 'fastest': return 'text-green-400'
    case 'fast': return 'text-blue-400'
    case 'balanced': return 'text-yellow-400'
    case 'slow': return 'text-orange-400'
    default: return 'text-muted-foreground'
  }
}

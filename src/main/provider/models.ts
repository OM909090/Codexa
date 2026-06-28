import type { ProviderConfig } from './ProviderClient'

export interface ModelInfo {
  id: string
  name: string
  contextLength?: number
  pricing?: { prompt: string; completion: string }
}

const MODELS_CACHE_TTL = 5 * 60 * 1000 // 5 minutes
let modelsCache: { data: ModelInfo[]; timestamp: number } | null = null

/**
 * Fetches available models from the OpenRouter API for the settings model picker.
 */
export async function fetchModels(config: ProviderConfig): Promise<ModelInfo[]> {
  if (modelsCache && Date.now() - modelsCache.timestamp < MODELS_CACHE_TTL) {
    return modelsCache.data
  }
  try {
    const res = await fetch(`${config.baseURL}/models`, {
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'HTTP-Referer': 'https://codexa.local',
        'X-Title': 'Codexa'
      }
    })
    if (!res.ok) return modelsCache?.data ?? []
    const json = await res.json() as { data?: Array<Record<string, unknown>> }
    if (!json.data) return modelsCache?.data ?? []
    const result = json.data.map((m) => ({
      id: m.id as string,
      name: (m.name as string) ?? (m.id as string),
      contextLength: m.context_length as number | undefined,
      pricing: m.pricing as { prompt: string; completion: string } | undefined
    }))
    modelsCache = { data: result, timestamp: Date.now() }
    return result
  } catch {
    return modelsCache?.data ?? []
  }
}

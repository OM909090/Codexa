import { ProviderClient, buildProviderConfig } from './ProviderClient'
import { detectCapabilities } from './capabilities'
import { fetchModels } from './models'
import type { ModelCapabilities } from './types'
import type { Settings } from '@shared/settings'

export interface ProviderModelInfo {
  id: string
  name: string
}

export class ProviderService {
  createClient(settings: Settings, model?: string): ProviderClient {
    return new ProviderClient(buildProviderConfig(settings, model))
  }

  buildConfig(settings: Settings, model?: string) {
    return buildProviderConfig(settings, model)
  }

  detectCapabilities(model: string): ModelCapabilities {
    return detectCapabilities(model)
  }

  async listModels(settings: Settings): Promise<ProviderModelInfo[]> {
    const cfg = buildProviderConfig(settings)
    const models = await fetchModels(cfg)
    return models.map((m) => ({ id: m.id, name: m.name }))
  }

  getMainModel(settings: Settings): string {
    return settings.provider.model
  }

  getSubagentModel(settings: Settings): string {
    return settings.provider.subagentModel || settings.provider.model
  }
}

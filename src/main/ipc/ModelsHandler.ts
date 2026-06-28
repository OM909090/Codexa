import { IPC } from '@shared/ipc'
import { fetchModels } from '../provider/models'
import { buildProviderConfig } from '../provider/ProviderClient'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

export class ModelsHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.modelsList, async (): Promise<Array<{ id: string; name: string }>> => {
      const s = this.deps.config.get()
      const cfg = buildProviderConfig(s)
      const models = await fetchModels(cfg)
      return models.map((m) => ({ id: m.id, name: m.name }))
    })
  }
}

import { IPC } from '@shared/ipc'
import { SettingsSchema, type SettingsPatch } from '@shared/settings'
import { hasForbiddenKeys, redactSettingsSecrets } from '../security/InputSanitizer'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

export class SettingsHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.settingsGet, () => {
      return redactSettingsSecrets(this.deps.config.get())
    })

    this.handle(IPC.settingsSave, (_e, patch: SettingsPatch) => {
      if (!patch || typeof patch !== 'object') {
        throw new TypeError('settings patch must be an object')
      }
      if (hasForbiddenKeys(patch)) {
        throw new TypeError('settings patch contains forbidden keys')
      }
      const parsed = SettingsSchema.partial().safeParse(patch)
      if (!parsed.success) {
        throw new TypeError(`Invalid settings patch: ${parsed.error.message}`)
      }
      const next = this.deps.config.save(parsed.data)
      const redacted = redactSettingsSecrets(next)
      this.deps.broadcast(IPC.settingsChanged, redacted)
      if (patch.appearance?.accent) this.deps.island.setAccent(patch.appearance.accent)
      return redacted
    })
  }
}

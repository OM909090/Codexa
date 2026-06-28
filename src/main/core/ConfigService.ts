import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { app } from 'electron'
import {
  SettingsSchema,
  defaultSettings,
  type Settings,
  type SettingsPatch,
  type ProviderSettings,
  type VoiceSettings,
  type TelegramSettings,
  type MCPSettings,
  type PermissionsSettings,
} from '@shared/settings'
import { safeWriteFileSync } from '@shared/path-secure'

export class ConfigService {
  private readonly path: string
  private cache: Settings

  constructor() {
    this.path = join(app.getPath('userData'), 'settings.json')
    this.cache = this.load()
  }

  private load(): Settings {
    if (!existsSync(this.path)) return defaultSettings()
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf-8'))
      const parsed = SettingsSchema.safeParse(raw)
      return parsed.success ? parsed.data : defaultSettings()
    } catch {
      return defaultSettings()
    }
  }

  get(): Settings { return this.cache }

  get provider(): ProviderSettings { return this.cache.provider }
  get voice(): VoiceSettings { return this.cache.voice }
  get telegram(): TelegramSettings { return this.cache.telegram }
  get mcp(): MCPSettings { return this.cache.mcp }
  get permissions(): PermissionsSettings { return this.cache.permissions }

  save(patch: SettingsPatch): Settings {
    try {
      const merged = SettingsSchema.parse(this.buildMerged(patch))
      this.cache = merged
      this.persist(merged)
      return merged
    } catch (err) {
      console.error('[config] save/validate failed:', err)
      return this.cache
    }
  }

  private buildMerged(patch: SettingsPatch): Record<string, unknown> {
    return {
      provider: { ...this.cache.provider, ...patch.provider },
      voice: { ...this.cache.voice, ...patch.voice },
      appearance: { ...this.cache.appearance, ...patch.appearance },
      island: { ...this.cache.island, ...patch.island },
      codeWorkspace: { ...this.cache.codeWorkspace, ...patch.codeWorkspace },
      permissions: patch.permissions
        ? { ...this.cache.permissions, ...patch.permissions }
        : this.cache.permissions,
      mcp: patch.mcp ? this.mergeMcp(patch.mcp) : this.cache.mcp,
      telegram: patch.telegram
        ? { ...this.cache.telegram, ...patch.telegram }
        : this.cache.telegram,
      workspaces: patch.workspaces
        ? { ...this.cache.workspaces, ...patch.workspaces }
        : this.cache.workspaces,
    }
  }

  private mergeMcp(patch: Partial<MCPSettings>): MCPSettings {
    return {
      allowedCommandPrefixes: Array.from(new Set([
        ...this.cache.mcp.allowedCommandPrefixes,
        ...(patch.allowedCommandPrefixes ?? [])
      ])).filter((p) => {
        if (/[;|&`$(){}!<>?\n\r\\]/.test(p)) return false
        if (p.startsWith('/')) return true
        return /^[A-Za-z0-9._-]+$/.test(p)
      })
    }
  }

  private persist(settings: Settings): void {
    try {
      safeWriteFileSync(this.path, JSON.stringify(settings, null, 2))
    } catch (err) {
      console.error('[config] persist failed:', err)
    }
  }
}

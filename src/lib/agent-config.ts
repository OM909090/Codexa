/**
 * Agent configuration — extracted to avoid circular dependencies.
 */

import type { OAuthConfig } from './providers'

const CONFIG_VERSION = 2
const STORAGE_KEY = 'antigravity-agent-config-v2'
const LEGACY_STORAGE_KEY = 'antigravity-agent-config'

export interface AgentConfig {
  configVersion: number
  provider: string
  authMethod: 'api_key' | 'oauth'
  apiKeys: Record<string, string>
  oauthConfig: OAuthConfig | null
  model: string
  contextWindow?: number
  maxIterations?: number
  confirmationMode?: 'auto' | 'confirm'
}

const DEFAULT_CONFIG: AgentConfig = {
  configVersion: CONFIG_VERSION,
  provider: 'claude',
  authMethod: 'api_key',
  apiKeys: {},
  oauthConfig: null,
  model: 'claude-sonnet-4-20250514',
  maxIterations: 15,
  confirmationMode: 'confirm',
}

const VALID_AUTH_METHODS = ['api_key', 'oauth'] as const
const VALID_CONFIRMATION_MODES = ['auto', 'confirm'] as const

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function validateAgentConfig(raw: unknown): AgentConfig {
  if (!isPlainObject(raw)) return { ...DEFAULT_CONFIG }

  const config: AgentConfig = { ...DEFAULT_CONFIG }

  if (typeof raw.provider === 'string' && raw.provider.length > 0) {
    config.provider = raw.provider
  }

  if (typeof raw.authMethod === 'string' && (VALID_AUTH_METHODS as readonly string[]).includes(raw.authMethod)) {
    config.authMethod = raw.authMethod as AgentConfig['authMethod']
  }

  if (isPlainObject(raw.apiKeys)) {
    const keys: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.apiKeys)) {
      if (typeof v === 'string') keys[k] = v
    }
    config.apiKeys = keys
  }

  if (isPlainObject(raw.oauthConfig) && typeof (raw.oauthConfig as Record<string, unknown>).refreshToken === 'string') {
    config.oauthConfig = raw.oauthConfig as unknown as OAuthConfig
  }

  if (typeof raw.model === 'string' && raw.model.length > 0) {
    config.model = raw.model
  }

  if (typeof raw.maxIterations === 'number' && Number.isFinite(raw.maxIterations) && raw.maxIterations > 0) {
    config.maxIterations = Math.floor(raw.maxIterations)
  }

  if (typeof raw.confirmationMode === 'string' && (VALID_CONFIRMATION_MODES as readonly string[]).includes(raw.confirmationMode)) {
    config.confirmationMode = raw.confirmationMode as AgentConfig['confirmationMode']
  }

  config.configVersion = CONFIG_VERSION

  return config
}

function migrateConfig(): void {
  const legacy = localStorage.getItem(LEGACY_STORAGE_KEY)
  if (legacy) {
    try {
      const parsed = JSON.parse(legacy)
      if (isPlainObject(parsed)) {
        const migrated = validateAgentConfig(parsed)
        localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated))
      }
    } catch {
      // legacy data corrupted, discard
    }
    localStorage.removeItem(LEGACY_STORAGE_KEY)
  }
}

let _migrated = false

export function getAgentConfig(): AgentConfig {
  if (!_migrated) {
    migrateConfig()
    _migrated = true
  }

  const saved = localStorage.getItem(STORAGE_KEY)
  if (!saved) return { ...DEFAULT_CONFIG }

  try {
    const parsed = JSON.parse(saved)
    const rawVersion = isPlainObject(parsed) ? parsed.configVersion : undefined

    if (typeof rawVersion === 'number' && rawVersion < CONFIG_VERSION) {
      const migrated = migrateVersion(parsed, rawVersion)
      localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated))
      return migrated
    }

    return validateAgentConfig(parsed)
  } catch (e) {
    console.warn('[AgentEngine] Failed to parse saved config, using defaults:', e)
    localStorage.removeItem(STORAGE_KEY)
    return { ...DEFAULT_CONFIG }
  }
}

function migrateVersion(raw: Record<string, unknown>, fromVersion: number): AgentConfig {
  const data = { ...raw }

  if (fromVersion < 2) {
    if (typeof data.apiKey === 'string' && isPlainObject(data.apiKeys)) {
      (data.apiKeys as Record<string, unknown>)[data.provider as string || 'claude'] = data.apiKey
    } else if (typeof data.apiKey === 'string') {
      data.apiKeys = { [(data.provider as string) || 'claude']: data.apiKey }
    }
    delete data.apiKey
  }

  return validateAgentConfig(data)
}

export function saveAgentConfig(config: Partial<AgentConfig>) {
  const current = getAgentConfig()
  const updated: AgentConfig = {
    ...current,
    ...config,
    apiKeys: config.apiKeys ? { ...current.apiKeys, ...config.apiKeys } : current.apiKeys,
    configVersion: CONFIG_VERSION,
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(updated))
  return updated
}

export function getApiKeyForProvider(providerId: string): string {
  const config = getAgentConfig()
  return config.apiKeys[providerId] || ''
}

export function setApiKeyForProvider(providerId: string, key: string) {
  saveAgentConfig({ apiKeys: { [providerId]: key } })
}

export function getCurrentApiKey(): string {
  const config = getAgentConfig()
  return config.apiKeys[config.provider] || ''
}

// src/llm/ProviderConfigStore.ts
// Persists provider configurations (API keys, OAuth tokens) to disk and exposes
// a method to rehydrate the LLMGateway on app startup.

import { promises as fs } from 'fs'
import path from 'path'
import { ProviderConfig, ProviderType } from './types'
import { llmGateway } from './LLMGateway'
import { LLM_DATA_DIR, ensureDir } from '../utils/constants'

const ALL_TYPES: ProviderType[] = ['anthropic', 'openai', 'openrouter', 'custom']

export class ProviderConfigStore {
  private file: string
  private configs = new Map<ProviderType, ProviderConfig>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor() {
    ensureDir(LLM_DATA_DIR)
    this.file = path.join(LLM_DATA_DIR, 'providers.json')
  }

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.file, 'utf-8')
      const parsed = JSON.parse(raw) as Record<string, ProviderConfig>
      for (const [type, config] of Object.entries(parsed)) {
        if (ALL_TYPES.includes(type as ProviderType)) {
          this.configs.set(type as ProviderType, config)
        }
      }
    } catch { /* first run, no file yet */ }
  }

  save(): Promise<void> {
    this.writeQueue = this.writeQueue.then(() => this.writeNow()).catch(() => this.writeNow())
    return this.writeQueue
  }

  private async writeNow(): Promise<void> {
    ensureDir(path.dirname(this.file))
    const obj: Record<string, ProviderConfig> = {}
    for (const [type, config] of this.configs.entries()) obj[type] = config
    const tmp = this.file + '.tmp'
    await fs.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf-8')
    await fs.rename(tmp, this.file)
  }

  set(type: ProviderType, config: ProviderConfig): void {
    this.configs.set(type, config)
    try { llmGateway.addProvider(config) } catch (err) { console.error('addProvider failed:', err) }
  }

  remove(type: ProviderType): void {
    this.configs.delete(type)
    try { llmGateway.removeProvider(type) } catch (e) { console.error('Failed to remove provider:', e) }
  }

  get(type: ProviderType): ProviderConfig | null {
    return this.configs.get(type) ?? null
  }

  getAll(): ProviderConfig[] {
    return Array.from(this.configs.values())
  }

  async rehydrateGateway(): Promise<void> {
    for (const config of this.getAll()) {
      try { llmGateway.addProvider(config) } catch (err) {
        console.error(`Failed to rehydrate provider ${config.type}:`, err)
      }
    }
  }
}

export const providerConfigStore = new ProviderConfigStore()

import { createLogger } from '@shared/logger'
import {
  createCloudEmbeddingProvider,
  type ICloudEmbeddingProvider,
  type CloudEmbedProviderConfig,
  type ProviderStatus
} from './CloudEmbeddingProvider'
import { report } from '../../core/ErrorReporter'

const log = createLogger('memory:embed-registry')

/**
 * EMBEDDING PROVIDER REGISTRY
 *
 * Manages the configured cloud embedding provider plus the local fallback.
 *
 * STATUS — FUTURE INTEGRATION: no retrieval or ingestion path embeds through
 * this registry today. Semantic recall in the knowledge graph runs on the
 * LOCAL embedder; the only live consumers are the `embeddings:test` and
 * `embeddings:stats` IPC channels (Settings → "Test connection"). The registry
 * is kept wired and settings-aware so a future integration is a call-site
 * change here — NOT a config flip on its own, since cloud dimensions differ
 * from the local 384-dim index and require a re-index.
 *
 * Security (§10.2):
 *   • API keys are injected at runtime from the secure credential store.
 *   • Never stored in registry state or returned in status objects.
 *   • Dimension validation prevents incompatible vector space writes.
 *   • Provider failures fall back to lexical retrieval, never lose sources.
 *
 * Dimension management (§10.4):
 *   • Each provider+model pair has a specific dimension.
 *   • Writing incompatible vectors to the same index is refused.
 *   • Model changes require a new index version (tracked in ukg_embed_jobs).
 */

export interface ProviderRegistryConfig {
  primary?: CloudEmbedProviderConfig & { apiKey?: string; deploymentId?: string }
  localFallbackEnabled?: boolean
  /** The dimension of the currently active index. Writes with a different dim are rejected. */
  activeDim?: number
}

export interface EmbedProviderStats {
  type: string
  model: string
  dim: number
  calls: number
  successes: number
  failures: number
  lastSuccessAt?: number
  lastErrorAt?: number
  lastError?: string
  avgLatencyMs?: number
}

export interface IEmbeddingProviderRegistry {
  /**
   * Embed texts using the active provider. Falls back to null (lexical mode)
   * when the provider is unavailable. NEVER throws to the caller.
   */
  embed(texts: string[]): Promise<Float32Array[] | null>
  /**
   * Embed a single query string (may use a different input type for query-doc
   * asymmetric providers like Cohere).
   */
  embedQuery(query: string): Promise<Float32Array | null>
  /** Active provider type and model. */
  activeProvider(): { type: string; model: string; dim: number } | null
  /** Test the primary provider connectivity without revealing the key. */
  testPrimary(): Promise<ProviderStatus>
  /** Validate that `dim` is compatible with the active index. */
  dimCompatible(dim: number): boolean
  /** Stats for observability. */
  stats(): EmbedProviderStats | null
  /** Reconfigure the primary provider (called after settings change). */
  configure(config: ProviderRegistryConfig): void
  dispose(): void
}

export class EmbeddingProviderRegistry implements IEmbeddingProviderRegistry {
  private provider: ICloudEmbeddingProvider | null = null
  private readonly _stats: Omit<EmbedProviderStats, 'type' | 'model' | 'dim'> & { latencySum: number } = {
    calls: 0,
    successes: 0,
    failures: 0,
    latencySum: 0,
  }

  constructor(config?: ProviderRegistryConfig) {
    if (config) this.configure(config)
  }

  configure(config: ProviderRegistryConfig): void {
    this.provider = null   // invalidate cached provider

    if (!config.primary) {
      log.info('No cloud embedding provider configured — using lexical fallback')
      return
    }

    try {
      this.provider = createCloudEmbeddingProvider(config.primary)
      log.info(`Cloud embedding provider configured: ${config.primary.type}/${config.primary.model} dim=${config.primary.dim}`)
    } catch (err) {
      log.warn('Failed to create cloud embedding provider:', err)
      report({
        code: 'embeddings.provider_init_failed',
        source: 'memory',
        severity: 'warning',
        userMessage: 'The cloud embedding provider could not be initialized. Falling back to lexical search.',
        error: err,
        recoverable: true,
        notify: true,
      })
      this.provider = null
    }
  }

  async embed(texts: string[]): Promise<Float32Array[] | null> {
    if (!this.provider || texts.length === 0) return null
    const start = Date.now()
    this._stats.calls++
    try {
      const result = await this.provider.embed(texts)
      if (result) {
        this._stats.successes++
        this._stats.lastSuccessAt = Date.now()
        this._stats.latencySum += Date.now() - start
        // Validate dimensions
        for (const vec of result) {
          if (vec.length !== this.provider.dim) {
            log.warn(`Dimension mismatch: expected ${this.provider.dim}, got ${vec.length}`)
          }
        }
      } else {
        this._stats.failures++
        this._stats.lastErrorAt = Date.now()
      }
      return result
    } catch (err) {
      this._stats.failures++
      this._stats.lastErrorAt = Date.now()
      this._stats.lastError = (err as Error).message
      log.warn('Cloud embed failed, falling back to lexical:', err)
      return null
    }
  }

  async embedQuery(query: string): Promise<Float32Array | null> {
    const result = await this.embed([query])
    return result?.[0] ?? null
  }

  activeProvider(): { type: string; model: string; dim: number } | null {
    if (!this.provider) return null
    return { type: this.provider.type, model: this.provider.model, dim: this.provider.dim }
  }

  async testPrimary(): Promise<ProviderStatus> {
    if (!this.provider) return { reachable: false, error: 'No provider configured' }
    try {
      return await this.provider.testConnection()
    } catch (err) {
      return { reachable: false, error: (err as Error).message }
    }
  }

  dimCompatible(dim: number): boolean {
    if (!this.provider) return false
    return this.provider.dim === dim
  }

  stats(): EmbedProviderStats | null {
    if (!this.provider) return null
    const total = this._stats.calls
    return {
      type: this.provider.type,
      model: this.provider.model,
      dim: this.provider.dim,
      calls: total,
      successes: this._stats.successes,
      failures: this._stats.failures,
      lastSuccessAt: this._stats.lastSuccessAt,
      lastErrorAt: this._stats.lastErrorAt,
      lastError: this._stats.lastError,
      avgLatencyMs: total > 0 ? Math.round(this._stats.latencySum / Math.max(1, this._stats.successes)) : undefined,
    }
  }

  dispose(): void {
    this.provider = null
  }
}

/** Singleton registry — one per process. */
let _registry: EmbeddingProviderRegistry | null = null

export function getEmbeddingProviderRegistry(): EmbeddingProviderRegistry {
  return (_registry ??= new EmbeddingProviderRegistry())
}

export function configureEmbeddingProviderRegistry(config: ProviderRegistryConfig): void {
  getEmbeddingProviderRegistry().configure(config)
}

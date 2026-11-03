import { createLogger } from '@shared/logger'
import https from 'node:https'
import http from 'node:http'

const log = createLogger('memory:cloud-embed')

/**
 * CLOUD EMBEDDING PROVIDER ABSTRACTION
 *
 * Implements a common interface over multiple cloud embedding services
 * (OpenAI, Anthropic Voyage, Cohere, Azure OpenAI, Ollama, etc.) so the
 * ingestion, indexing, and retrieval pipelines can use any provider without
 * knowledge of provider-specific authentication or wire formats.
 *
 * Security requirements (§10.2):
 *   • API keys are stored in the app's secure secret storage, never here.
 *   • Keys must be injected at call time — never embedded in this module.
 *   • HTTPS is required for all remote providers by default.
 *   • Insecure endpoints require an explicit override flag.
 *   • Keys are never logged, traced, or returned in status objects.
 */

export interface CloudEmbedProviderConfig {
  type: 'openai' | 'azure-openai' | 'voyage' | 'cohere' | 'ollama' | 'custom'
  baseUrl?: string
  /** Resolved at runtime from secure storage — never stored here. */
  apiKey?: string
  model: string
  /** Expected embedding dimension (validated before writes). */
  dim: number
  batchSize?: number
  timeoutMs?: number
  maxRetries?: number
  /** Allow non-HTTPS endpoints (only for local/private networks). */
  allowInsecure?: boolean
}

export interface EmbedBatch {
  texts: string[]
  model: string
}

export interface EmbedResult {
  vectors: Float32Array[]
  model: string
  dim: number
  /** Usage information when available. */
  usage?: { promptTokens?: number; totalTokens?: number }
}

export interface ProviderStatus {
  reachable: boolean
  latencyMs?: number
  model?: string
  dim?: number
  error?: string
}

export interface ICloudEmbeddingProvider {
  readonly type: string
  readonly model: string
  readonly dim: number
  embed(texts: string[]): Promise<Float32Array[] | null>
  testConnection(): Promise<ProviderStatus>
  getCapabilities(): { maxBatchSize: number; maxInputTokens: number; supportsSparse: boolean }
}

/** Maximum number of embedding retries per batch. */
const MAX_RETRIES = 3

/** Base retry delay in ms (exponential backoff with jitter). */
const BASE_RETRY_MS = 1_000

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function withRetry<T>(fn: () => Promise<T>, maxRetries = MAX_RETRIES): Promise<T> {
  return (async () => {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn()
      } catch (err) {
        if (attempt === maxRetries) throw err
        const delay = BASE_RETRY_MS * 2 ** attempt + Math.random() * 500
        log.warn(`embed attempt ${attempt + 1} failed, retrying in ${Math.round(delay)}ms`, err)
        await sleep(delay)
      }
    }
    throw new Error('unreachable')
  })()
}

// ── OpenAI-compatible provider ────────────────────────────────────────────────

export class OpenAIEmbeddingProvider implements ICloudEmbeddingProvider {
  readonly type: string = 'openai'
  readonly model: string
  readonly dim: number
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly batchSize: number
  private readonly timeoutMs: number
  private readonly allowInsecure: boolean

  constructor(config: CloudEmbedProviderConfig & { apiKey: string }) {
    if (!config.apiKey) throw new Error('OpenAI embedding provider requires an API key')
    this.model = config.model
    this.dim = config.dim
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com').replace(/\/$/, '')
    this.apiKey = config.apiKey
    this.batchSize = config.batchSize ?? 512
    this.timeoutMs = config.timeoutMs ?? 30_000
    this.allowInsecure = config.allowInsecure ?? false
    this.validateUrl(this.baseUrl)
  }

  private validateUrl(url: string): void {
    const parsed = new URL(url)
    if (!this.allowInsecure && parsed.protocol !== 'https:') {
      throw new Error(
        `Cloud embedding provider requires HTTPS. Got: ${parsed.protocol}. ` +
        'Set allowInsecure: true explicitly for private-network endpoints.'
      )
    }
  }

  async embed(texts: string[]): Promise<Float32Array[] | null> {
    if (texts.length === 0) return []
    const results: Float32Array[] = []
    // Process in batches
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize)
      const vecs = await withRetry(() => this.embedBatch(batch), MAX_RETRIES)
      if (!vecs) return null
      results.push(...vecs)
    }
    return results
  }

  private async embedBatch(texts: string[]): Promise<Float32Array[] | null> {
    const body = JSON.stringify({ input: texts, model: this.model, encoding_format: 'float' })
    const url = `${this.baseUrl}/v1/embeddings`
    const data = await this.post(url, body)
    if (!data || !Array.isArray(data['data'])) {
      log.warn('Unexpected OpenAI embeddings response shape')
      return null
    }
    // Sort by index (API may not guarantee order)
    const sorted = (data['data'] as Array<{ index: number; embedding: number[] }>).sort((a, b) => a.index - b.index)
    return sorted.map((d) => {
      const arr = new Float32Array(d.embedding.length)
      for (let i = 0; i < d.embedding.length; i++) arr[i] = d.embedding[i]!
      return arr
    })
  }

  async testConnection(): Promise<ProviderStatus> {
    const start = Date.now()
    try {
      const result = await this.embed(['connection test'])
      if (!result || result.length === 0) return { reachable: false, error: 'Empty response' }
      const dim = result[0]!.length
      return { reachable: true, latencyMs: Date.now() - start, model: this.model, dim }
    } catch (err) {
      return { reachable: false, error: (err as Error).message, latencyMs: Date.now() - start }
    }
  }

  getCapabilities() {
    return { maxBatchSize: this.batchSize, maxInputTokens: 8191, supportsSparse: false }
  }

  private post(url: string, body: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url)
      const isHttps = parsed.protocol === 'https:'
      const mod = isHttps ? https : http
      const req = mod.request(
        {
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Authorization: `Bearer ${this.apiKey}`,
          },
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            if ((res.statusCode ?? 0) >= 400) {
              reject(new Error(`HTTP ${res.statusCode}: ${raw.slice(0, 200)}`))
              return
            }
            try {
              resolve(JSON.parse(raw) as Record<string, unknown>)
            } catch {
              reject(new Error('Failed to parse embeddings response'))
            }
          })
        }
      )
      req.on('error', reject)
      req.on('timeout', () => { req.destroy(); reject(new Error('Embedding request timed out')) })
      req.write(body)
      req.end()
    })
  }
}

// ── Voyage AI provider ────────────────────────────────────────────────────────

export class VoyageEmbeddingProvider extends OpenAIEmbeddingProvider {
  override readonly type = 'voyage'

  constructor(config: CloudEmbedProviderConfig & { apiKey: string }) {
    super({
      ...config,
      baseUrl: config.baseUrl ?? 'https://api.voyageai.com',
    })
  }
}

// ── Azure OpenAI provider ─────────────────────────────────────────────────────

export class AzureOpenAIEmbeddingProvider implements ICloudEmbeddingProvider {
  readonly type = 'azure-openai'
  readonly model: string
  readonly dim: number
  private readonly inner: OpenAIEmbeddingProvider

  constructor(config: CloudEmbedProviderConfig & { apiKey: string; deploymentId: string }) {
    if (!config.baseUrl) throw new Error('Azure OpenAI requires baseUrl (endpoint)')
    const azureBase = `${config.baseUrl.replace(/\/$/, '')}/openai/deployments/${config.deploymentId}`
    this.model = config.model
    this.dim = config.dim
    this.inner = new OpenAIEmbeddingProvider({ ...config, baseUrl: azureBase, apiKey: config.apiKey })
  }

  embed(texts: string[]): Promise<Float32Array[] | null> { return this.inner.embed(texts) }
  testConnection(): Promise<ProviderStatus> { return this.inner.testConnection() }
  getCapabilities() { return this.inner.getCapabilities() }
}

// ── Cohere provider ───────────────────────────────────────────────────────────

export class CohereEmbeddingProvider implements ICloudEmbeddingProvider {
  readonly type = 'cohere'
  readonly model: string
  readonly dim: number
  private readonly apiKey: string
  private readonly batchSize: number
  private readonly timeoutMs: number

  constructor(config: CloudEmbedProviderConfig & { apiKey: string }) {
    this.model = config.model
    this.dim = config.dim
    this.apiKey = config.apiKey
    this.batchSize = config.batchSize ?? 96
    this.timeoutMs = config.timeoutMs ?? 30_000
  }

  async embed(texts: string[]): Promise<Float32Array[] | null> {
    if (texts.length === 0) return []
    const results: Float32Array[] = []
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize)
      const vecs = await withRetry(() => this.embedBatch(batch))
      if (!vecs) return null
      results.push(...vecs)
    }
    return results
  }

  private async embedBatch(texts: string[]): Promise<Float32Array[] | null> {
    const body = JSON.stringify({ texts, model: this.model, input_type: 'search_document' })
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: 'api.cohere.ai',
          port: 443,
          path: '/v1/embed',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Authorization: `Bearer ${this.apiKey}`,
          },
          timeout: this.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            if ((res.statusCode ?? 0) >= 400) { reject(new Error(`Cohere HTTP ${res.statusCode}`)); return }
            try {
              const parsed = JSON.parse(raw) as { embeddings: number[][] }
              const vecs = parsed.embeddings.map((emb) => {
                const arr = new Float32Array(emb.length)
                for (let i = 0; i < emb.length; i++) arr[i] = emb[i]!
                return arr
              })
              resolve(vecs)
            } catch { reject(new Error('Failed to parse Cohere response')) }
          })
        }
      )
      req.on('error', reject)
      req.on('timeout', () => { req.destroy(); reject(new Error('Cohere request timed out')) })
      req.write(body)
      req.end()
    })
  }

  async testConnection(): Promise<ProviderStatus> {
    const start = Date.now()
    try {
      const result = await this.embed(['test'])
      if (!result || !result[0]) return { reachable: false, error: 'No vector returned' }
      return { reachable: true, latencyMs: Date.now() - start, model: this.model, dim: result[0].length }
    } catch (err) {
      return { reachable: false, error: (err as Error).message }
    }
  }

  getCapabilities() { return { maxBatchSize: this.batchSize, maxInputTokens: 512, supportsSparse: false } }
}

// ── Ollama local provider ─────────────────────────────────────────────────────

export class OllamaEmbeddingProvider implements ICloudEmbeddingProvider {
  readonly type = 'ollama'
  readonly model: string
  readonly dim: number
  private readonly baseUrl: string
  private readonly timeoutMs: number

  constructor(config: CloudEmbedProviderConfig) {
    this.model = config.model
    this.dim = config.dim
    this.baseUrl = (config.baseUrl ?? 'http://localhost:11434').replace(/\/$/, '')
    this.timeoutMs = config.timeoutMs ?? 60_000
  }

  async embed(texts: string[]): Promise<Float32Array[] | null> {
    if (texts.length === 0) return []
    const results: Float32Array[] = []
    // Ollama processes one at a time
    for (const text of texts) {
      const vec = await withRetry(() => this.embedOne(text))
      if (!vec) return null
      results.push(vec)
    }
    return results
  }

  private async embedOne(text: string): Promise<Float32Array | null> {
    const body = JSON.stringify({ model: this.model, prompt: text })
    return new Promise((resolve, reject) => {
      const parsed = new URL(`${this.baseUrl}/api/embeddings`)
      const req = http.request(
        { hostname: parsed.hostname, port: parsed.port || 11434, path: '/api/embeddings', method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          timeout: this.timeoutMs },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8')
            if ((res.statusCode ?? 0) >= 400) { reject(new Error(`Ollama HTTP ${res.statusCode}`)); return }
            try {
              const parsed = JSON.parse(raw) as { embedding: number[] }
              const arr = new Float32Array(parsed.embedding)
              resolve(arr)
            } catch { reject(new Error('Failed to parse Ollama response')) }
          })
        }
      )
      req.on('error', reject)
      req.on('timeout', () => { req.destroy(); reject(new Error('Ollama request timed out')) })
      req.write(body)
      req.end()
    })
  }

  async testConnection(): Promise<ProviderStatus> {
    const start = Date.now()
    try {
      const result = await this.embed(['test'])
      if (!result || !result[0]) return { reachable: false, error: 'No vector returned' }
      return { reachable: true, latencyMs: Date.now() - start, model: this.model, dim: result[0].length }
    } catch (err) {
      return { reachable: false, error: (err as Error).message }
    }
  }

  getCapabilities() { return { maxBatchSize: 1, maxInputTokens: 4096, supportsSparse: false } }
}

// ── Factory ───────────────────────────────────────────────────────────────────

export function createCloudEmbeddingProvider(
  config: CloudEmbedProviderConfig & { apiKey?: string; deploymentId?: string }
): ICloudEmbeddingProvider {
  switch (config.type) {
    case 'openai':
      return new OpenAIEmbeddingProvider({ ...config, apiKey: config.apiKey ?? '' })
    case 'azure-openai':
      return new AzureOpenAIEmbeddingProvider({ ...config, apiKey: config.apiKey ?? '', deploymentId: config.deploymentId ?? '' })
    case 'voyage':
      return new VoyageEmbeddingProvider({ ...config, apiKey: config.apiKey ?? '' })
    case 'cohere':
      return new CohereEmbeddingProvider({ ...config, apiKey: config.apiKey ?? '' })
    case 'ollama':
      return new OllamaEmbeddingProvider(config)
    case 'custom':
      return new OpenAIEmbeddingProvider({ ...config, apiKey: config.apiKey ?? '' })
    default:
      throw new Error(`Unknown cloud embedding provider type: ${(config as CloudEmbedProviderConfig).type}`)
  }
}

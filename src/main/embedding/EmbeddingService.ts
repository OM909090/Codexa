import { createLogger } from '@shared/logger'
import type { IConfigService, IEmbeddingService } from '../contracts'

const log = createLogger('embedding')

/** Bound on one /embeddings request so a hung endpoint can't stall a turn. */
const EMBED_TIMEOUT_MS = 20_000

/** Minimal OpenAI-compatible /embeddings response shape. */
interface EmbeddingsResponse {
  data?: Array<{ embedding?: number[]; index?: number }>
}

/**
 * Generates text embeddings via an OpenAI-compatible `/embeddings` endpoint.
 *
 * Config is read fresh from the ConfigService each call (endpoint/key default
 * to the chat provider's, overridable via `retrieval.baseURL`/`apiKey`), so a
 * settings change takes effect immediately. Failure handling is deliberate:
 *   • a DEFINITIVE "not supported" failure (404 / 400 / bad JSON / network) →
 *     disable embeddings FOR THE SESSION (`available()` returns false) so we
 *     never hammer an endpoint that can't embed — the caller degrades to the
 *     existing memory layers;
 *   • a TRANSIENT failure (429 / 5xx / timeout) → return null for THIS call
 *     only, leaving embeddings enabled for a later retry.
 * `embed` never throws.
 */
export class EmbeddingService implements IEmbeddingService {
  /** Set after a definitive failure so we stop probing an unsupported endpoint. */
  private disabledForSession = false

  constructor(private readonly config: IConfigService) {}

  private settings(): { enabled: boolean; embedModel: string; baseURL: string; apiKey: string } {
    const s = this.config.get()
    const r = s.retrieval
    return {
      enabled: r.enabled,
      embedModel: r.embedModel,
      // Empty override → reuse the chat provider's endpoint/key.
      baseURL: (r.baseURL || s.provider.baseURL || '').trim(),
      apiKey: (r.apiKey || s.provider.apiKey || '').trim()
    }
  }

  available(): boolean {
    if (this.disabledForSession) return false
    const { enabled, baseURL, apiKey, embedModel } = this.settings()
    return enabled && !!baseURL && !!apiKey && !!embedModel
  }

  async embed(texts: string[], signal?: AbortSignal, inputType?: 'query' | 'passage'): Promise<number[][] | null> {
    if (!texts.length) return []
    if (!this.available()) return null

    const { baseURL, apiKey, embedModel } = this.settings()
    const url = embeddingsUrl(baseURL)
    // NVIDIA NIM's asymmetric retrieval embedders (`…-embedqa-…`) REQUIRE an
    // `input_type` of 'query' or 'passage'. Attach it ONLY for those ids —
    // sending it to a provider/model that doesn't expect it (e.g. OpenAI) 400s.
    const body: Record<string, unknown> = { model: embedModel, input: texts }
    if (inputType && needsInputType(embedModel)) body.input_type = inputType

    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(new Error(`embeddings did not respond within ${EMBED_TIMEOUT_MS}ms`)), EMBED_TIMEOUT_MS)
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: combined
      })
      if (!res.ok) {
        // A caller cancel is a clean stop, not an endpoint failure — don't disable.
        if (signal?.aborted) return null
        // 404/400/501 ⇒ this endpoint/model doesn't do embeddings → disable for
        // the session. 429/5xx ⇒ transient → this call fails but stay enabled.
        if (isDefinitiveFailure(res.status)) {
          this.disableForSession(`HTTP ${res.status} from ${url}`)
        } else {
          log.warn(`embeddings transient failure HTTP ${res.status}`)
        }
        return null
      }
      const payload = (await res.json()) as EmbeddingsResponse
      const data = Array.isArray(payload.data) ? payload.data : null
      if (!data || data.length === 0) {
        this.disableForSession('empty /embeddings response')
        return null
      }
      // Order by `index` when present so vectors line up with the inputs.
      const ordered = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      const vectors = ordered.map((d) => (Array.isArray(d.embedding) ? d.embedding : []))
      if (vectors.some((v) => v.length === 0)) {
        this.disableForSession('malformed embedding vectors')
        return null
      }
      return vectors
    } catch (err) {
      if (signal?.aborted) return null
      // Network error / DNS / connection refused / abort-on-timeout ⇒ treat as
      // definitive: the configured endpoint isn't serving embeddings here.
      this.disableForSession(errorMessage(err))
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  private disableForSession(reason: string): void {
    if (this.disabledForSession) return
    this.disabledForSession = true
    log.warn(`embeddings disabled for this session (${reason}); retrieval will degrade to the memory-digest + knowledge layers`)
  }
}

/**
 * Join a base URL with the `/embeddings` suffix, inserting `/v1` when the base
 * doesn't already end in a version segment — mirrors ProviderService's URL
 * handling so the same baseURL works for both chat and embeddings.
 */
function embeddingsUrl(base: string): string {
  const t = base.replace(/\/+$/, '')
  if (/\/v\d+$/i.test(t) || /\/api\/v\d+$/i.test(t)) return `${t}/embeddings`
  return `${t}/v1/embeddings`
}

/** NVIDIA NIM asymmetric retrieval embedders (`…-embedqa-…`) require an
 *  `input_type`; symmetric embedders and OpenAI-style endpoints reject it, so
 *  we only send it for these. */
function needsInputType(model: string): boolean {
  return /embedqa/i.test(model)
}

/** Status codes that mean "this endpoint can't embed" (vs. a transient blip). */
function isDefinitiveFailure(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 501
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

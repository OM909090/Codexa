/**
 * Transport-level helpers for talking to an OpenAI-compatible or Anthropic
 * Messages endpoint: URL construction, wire-format resolution, the output-cap
 * policy, and the retry/backoff classifiers. Pure and dependency-light so both
 * body builders and the streaming loop can share one source of truth.
 */
import type { WireFormat } from '@shared/settings'

/** Max time to wait for the provider's FIRST response headers before treating
 *  the request as hung (the streaming body afterward is not bounded by this). */
export const HEADER_TIMEOUT_MS = 60_000

/** Bound on each `/models` probe so a provider that accepts the connection but
 *  never responds can't hang the Settings model picker or the pricing warmup
 *  forever. A timeout just moves on to the next candidate URL. */
export const MODELS_TIMEOUT_MS = 15_000

/** Conservative context window assumed when the provider hasn't reported one.
 *  Single source of truth for the fallback. */
export const DEFAULT_CONTEXT_WINDOW = 128_000

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

export function isOpenRouter(baseURL: string): boolean {
  return baseURL.toLowerCase().includes('openrouter.ai')
}

export function isNativeAnthropic(baseURL: string): boolean {
  return baseURL.toLowerCase().includes('anthropic.com')
}

/** Choose the wire format: explicit setting, or inferred from the base URL. */
export function resolveFormat(setting: WireFormat, baseURL: string): 'anthropic' | 'openai' {
  if (setting === 'anthropic' || setting === 'openai') return setting
  const u = baseURL.toLowerCase()
  // OpenRouter and Anthropic expose the native Anthropic Messages API (which
  // streams the assistant's text before tool_use). A base URL pointing at an
  // /anthropic path is Anthropic-format too. Everything else is treated as
  // OpenAI-compatible (/chat/completions) — Minimax /v1, OpenAI, etc.
  if (u.includes('anthropic') || u.includes('openrouter.ai')) return 'anthropic'
  return 'openai'
}

/**
 * Join a base URL with an API suffix, inserting `/v1` when the base doesn't
 * already end in a version segment. Handles both conventions:
 *   - OpenRouter `…/api/v1`     → `…/api/v1/messages`
 *   - Minimax    `…/anthropic`  → `…/anthropic/v1/messages`
 *   - Anthropic  `…anthropic.com` → `…/v1/messages`
 */
export function versionedUrl(base: string, suffix: string): string {
  const t = trimSlash(base)
  if (/\/v\d+$/i.test(t) || /\/api\/v\d+$/i.test(t)) return `${t}/${suffix}`
  return `${t}/v1/${suffix}`
}

/** Candidate /models URLs to probe (different providers host it differently). */
export function modelsUrlCandidates(base: string): string[] {
  const t = trimSlash(base)
  const out = new Set<string>()
  out.add(`${t}/models`)
  out.add(versionedUrl(t, 'models'))
  try {
    const origin = new URL(t).origin
    out.add(`${origin}/v1/models`)
    out.add(`${origin}/models`)
  } catch {
    /* non-absolute base — skip origin candidates */
  }
  return [...out]
}

/**
 * Resolve the effective output cap. 0 = auto: OpenAI omits the cap entirely
 * (returns 0 here), Anthropic — which REQUIRES max_tokens — uses a generous
 * default scaled to the model's context window.
 */
export function effectiveMaxTokens(
  format: 'anthropic' | 'openai',
  setting: number,
  contextLength?: number
): number {
  if (setting > 0) return setting
  if (format === 'openai') return 0 // omit → model decides
  const byContext = contextLength ? Math.floor(contextLength / 4) : 8192
  return Math.max(4096, Math.min(byContext, 32_000))
}

/**
 * Escalating backoff (ms) for transient provider failures (rate limits, 5xx,
 * network blips): 3s, 10s, 15s, then +5s each. Attempt count and cumulative
 * wait are bounded by config at the call site so a persistently-failing
 * provider fails fast instead of hanging the task for minutes.
 */
export function retryDelayMs(attempt: number): number {
  if (attempt <= 0) return 3_000
  if (attempt === 1) return 10_000
  return Math.min(50_000, 15_000 + (attempt - 2) * 5_000)
}

/** Whether an HTTP status is a transient failure worth retrying (rate limits,
 *  request timeouts, and server-side errors). Permanent client errors
 *  (400/401/403/404 …) are NOT retried. */
export function isTransient(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

/** Heuristic: does this provider error mean "this model can't accept images"? */
export function isImageInputError(status: number, detail: string): boolean {
  const d = detail.toLowerCase()
  if (!d.includes('image')) return false
  return (
    d.includes('image input') ||
    d.includes('support image') ||
    d.includes('endpoint') ||
    d.includes('not support') ||
    d.includes('unsupported') ||
    // A malformed/blank image the provider rejected — retry without images
    // rather than hard-failing the whole turn.
    d.includes('invalid image') ||
    d.includes('mime type') ||
    d.includes('expected image') ||
    status === 404
  )
}

export function failMessage(res: Response, detail: string): string {
  return `Provider request failed: ${res.status} ${res.statusText}${detail ? ` — ${detail.slice(0, 500)}` : ''}`
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

/** Sleep for `ms`, resolving false if the signal aborts (so callers can stop
 *  the retry loop promptly when the user cancels). */
export function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

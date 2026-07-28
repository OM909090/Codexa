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
export const DEFAULT_CONTEXT_WINDOW = 200_000

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

export function isOpenRouter(baseURL: string): boolean {
  return baseURL.toLowerCase().includes('openrouter.ai')
}

export function isNativeAnthropic(baseURL: string): boolean {
  return baseURL.toLowerCase().includes('anthropic.com')
}

/**
 * Choose the wire format: explicit setting, or inferred from the base URL and
 * (for `auto`) the model family.
 */
export function resolveFormat(setting: WireFormat, baseURL: string, model?: string): 'anthropic' | 'openai' {
  if (setting === 'anthropic' || setting === 'openai') return setting
  const u = baseURL.toLowerCase()
  // OpenRouter and Anthropic expose the native Anthropic Messages API (which
  // streams the assistant's text before tool_use). A base URL pointing at an
  // /anthropic path is Anthropic-format too.
  if (u.includes('anthropic') || u.includes('openrouter.ai')) return 'anthropic'
  // A native Anthropic Claude model (`claude-*`) reached over a CUSTOM proxy is
  // almost always ALSO served via the Anthropic Messages API — the kiro/
  // CodeWhisperer proxy, Bedrock, LiteLLM and one-api all expose `/messages` for
  // Claude. Routing it there matters for VISION: the OpenAI-compatible path
  // cannot carry an image INSIDE a tool result, so it relocates the frame into a
  // SEPARATE trailing user message that these OpenAI→Anthropic proxies drop
  // during translation — blinding a vision model to every screenshot / rendered
  // frame (verified against the local kiro proxy: identical request, image seen
  // via /messages, dropped via /chat/completions). The native wire keeps the
  // image inside the tool_result block, where it survives. Non-Claude models on
  // a generic /v1 endpoint stay OpenAI-compatible (Minimax, NVIDIA NIM, etc.).
  if (model && /claude-/i.test(model)) return 'anthropic'
  // Everything else is OpenAI-compatible (/chat/completions).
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
  } catch (err) {
    // Non-absolute base URL: the relative candidates above are still valid, so
    // skipping the origin-rooted ones is the intended behaviour, not a failure.
    void err
  }
  return [...out]
}

/**
 * Candidate per-model DETAIL URLs to probe when a listed record omits
 * `context_length` (custom providers only). Best-effort: the first that returns
 * a JSON object with real capability fields wins; all failures are ignored and
 * the caller falls back to name heuristics + the 200K default.
 */
export function modelDetailUrlCandidates(base: string, id: string): string[] {
  const t = trimSlash(base)
  const out = new Set<string>()
  out.add(`${t}/models/${id}`)
  out.add(versionedUrl(t, `models/${id}`))
  try {
    const origin = new URL(t).origin
    out.add(`${origin}/v1/models/${id}`)
    out.add(`${origin}/models/${id}`)
  } catch (err) {
    void err // non-absolute base — the relative candidates above still apply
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

/** Heuristic: does this provider error mean "this model can't accept images"
 *  (or couldn't process the ONE we sent)? Also matches the Bedrock/Anthropic
 *  content-validation phrasings — IMAGE_FORMAT_UNSUPPORTED ("could not process
 *  image", "unsupported") and IMAGE_MIME_MISMATCH ("media type … but the image
 *  appears to be …") — so a picture-specific rejection triggers the image-strip
 *  retry instead of hard-failing the turn. */
export function isImageInputError(status: number, detail: string): boolean {
  if (isImageContentRejection(detail)) return true
  // A 404 on an image-bearing request is a strong signal the endpoint/model
  // lacks a vision route (preserved from the original heuristic).
  return status === 404 && detail.toLowerCase().includes('image')
}

/**
 * Status-LESS detector: does this provider message read like an image-CONTENT
 * rejection ("could not process image", "does not support image input",
 * IMAGE_FORMAT_UNSUPPORTED / mime-mismatch phrasings)? This is the shared
 * heuristic behind {@link isImageInputError}, exported on its own because an
 * image rejection frequently arrives MID-STREAM as an SSE `error` event that
 * carries NO "failed: 400" HTTP-status prefix — so {@link httpStatusFromMessage}
 * can't see it and {@link isPermanentProviderError} would wrongly call it
 * transient. Callers use this to treat such a rejection as TERMINAL: re-sending
 * the identical image only repeats the same error (the "image error repeated /
 * auto-retried" symptom), so it must never trigger an automatic resume.
 */
export function isImageContentRejection(message?: string): boolean {
  if (!message) return false
  const d = message.toLowerCase()
  if (!d.includes('image')) return false
  return (
    d.includes('image input') ||
    d.includes('support image') ||
    d.includes('endpoint') ||
    d.includes('not support') ||
    d.includes('unsupported') ||
    // A malformed/blank image the provider rejected.
    d.includes('invalid image') ||
    d.includes('mime type') ||
    d.includes('media type') ||
    d.includes('appears to be') ||
    d.includes('mismatch') ||
    d.includes('could not process image') ||
    d.includes('image_format') ||
    d.includes('image_mime') ||
    d.includes('expected image')
  )
}

/** Extract an HTTP status code from a surfaced provider error message. Matches
 *  our own {@link failMessage} prefix ("…failed: 400 …") and a gateway's
 *  bracketed form ("[kr/model] [400]: …"). Undefined when none is present. */
export function httpStatusFromMessage(message?: string): number | undefined {
  if (!message) return undefined
  const failed = /failed:\s*(\d{3})\b/.exec(message)
  if (failed) return Number(failed[1])
  const bracket = /\[(\d{3})\]/.exec(message)
  if (bracket) return Number(bracket[1])
  return undefined
}

/** A provider "cooldown" / rejected-body signal. Some gateways answer a bad
 *  request with a countdown ("reset after 2m") and then replay the SAME error
 *  for EVERY request (even valid text) until it expires. Retrying or resuming
 *  into that window is futile and can EXTEND it, so callers must treat these as
 *  terminal rather than transient. */
export function isCooldownError(message?: string): boolean {
  if (!message) return false
  const m = message.toLowerCase()
  return (
    m.includes('reset after') ||
    m.includes('request_body_invalid') ||
    m.includes('improperly formed request')
  )
}

/** Whether a surfaced error is a PERMANENT client failure (a 4xx other than the
 *  transient 408/425/429) or a cooldown replay — neither is worth an automatic
 *  retry/resume. 5xx and status-less stream errors are NOT permanent (they may
 *  be transient), so they stay resumable. */
export function isPermanentProviderError(message?: string): boolean {
  if (isCooldownError(message)) return true
  const status = httpStatusFromMessage(message)
  if (status === undefined) return false
  if (status === 408 || status === 425 || status === 429) return false
  return status >= 400 && status < 500
}

/** Parse a "reset after 2m" / "reset after 30s" cooldown hint into ms, for a
 *  clearer user-facing message. Undefined when no hint is present. */
export function parseResetHintMs(message?: string): number | undefined {
  if (!message) return undefined
  const m = /reset after\s+(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i.exec(message)
  if (!m || (!m[1] && !m[2])) return undefined
  const ms = ((m[1] ? Number(m[1]) : 0) * 60 + (m[2] ? Number(m[2]) : 0)) * 1000
  return ms > 0 ? ms : undefined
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

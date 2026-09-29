/**
 * Typed provider-error classification.
 *
 * The provider stream surfaces failures as `error` events. Historically the
 * Orchestrator decided whether a failure was recoverable by SUBSTRING-MATCHING
 * the human-readable message ("429", "rate limit", "quota", …). That is brittle:
 * it varies by provider, proxy, and locale, and a misclassification silently
 * flips retry-vs-terminal behaviour.
 *
 * This module centralizes classification into ONE place and — crucially — lets
 * the emission site classify from the HTTP STATUS it actually has (authoritative)
 * rather than re-deriving it from prose downstream. {@link classifyProviderStatus}
 * is used where a status is known (ProviderService's non-OK branches);
 * {@link providerErrorKindFromMessage} is the message-only fallback for
 * mid-stream errors and adapters that never saw a status.
 *
 * It reuses the existing wire-level predicates so its verdicts stay consistent
 * with the rest of the provider layer.
 */
import type { ProviderErrorKind } from '../contracts'
import { isImageContentRejection, isPermanentProviderError, isCooldownError } from './wire'

/** Wording that indicates the request exceeded the model's context window. */
const CONTEXT_OVERFLOW_RE =
  /context (?:length|window)|maximum context|too many tokens|prompt is too long|reduce the (?:length|number of tokens)|exceeds the (?:maximum|context|model)|input is too long|maximum.*tokens/i

export function isContextOverflowMessage(message?: string): boolean {
  return !!message && CONTEXT_OVERFLOW_RE.test(message)
}

function isNetworkMessage(m: string): boolean {
  return (
    m.includes('econnrefused') ||
    m.includes('econnreset') ||
    m.includes('etimedout') ||
    m.includes('enotfound') ||
    m.includes('eai_again') ||
    m.includes('socket hang up') ||
    m.includes('fetch failed') ||
    m.includes('getaddrinfo') ||
    m.includes('network error') ||
    m.includes('network issue')
  )
}

/**
 * Classify from an HTTP status (authoritative) plus the response detail text.
 * Detail-based signals that a raw status can't express (context overflow, image
 * rejection, cooldown replay) win over the numeric status.
 */
export function classifyProviderStatus(status: number | undefined, detail?: string): ProviderErrorKind {
  if (isContextOverflowMessage(detail)) return 'context_overflow'
  if (detail && isImageContentRejection(detail)) return 'image_rejected'
  if (isCooldownError(detail)) return 'cooldown'
  if (status === 429) return 'rate_limit'
  if (status === 401 || status === 403) return 'auth'
  if (status === 408 || (typeof status === 'number' && status >= 500)) return 'overloaded'
  if (typeof status === 'number' && status >= 400) return 'permanent'
  return providerErrorKindFromMessage(detail)
}

/** undici/Node codes for a connection that died while the body was streaming. */
const STREAM_TRANSPORT_CODES = new Set([
  'STREAM_STALLED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
  'UND_ERR_ABORTED'
])

/**
 * Kind of an exception thrown while READING a streaming response body (not an
 * error the provider reported). A stall, a reset socket, or undici's bare
 * `terminated` all mean the transport failed mid-reply, which is `network`.
 * Walks a short `cause` chain because undici nests the real code. Returns
 * `undefined` for anything else, so callers fall back to message
 * classification.
 */
export function streamReadFailureKind(err: unknown): ProviderErrorKind | undefined {
  let cur: unknown = err
  for (let depth = 0; depth < 4 && cur instanceof Error; depth++) {
    const code = (cur as { code?: unknown }).code
    if (typeof code === 'string' && STREAM_TRANSPORT_CODES.has(code)) return 'network'
    if (cur.name === 'ProviderStreamStallError') return 'network'
    const m = cur.message.toLowerCase()
    if (m === 'terminated' || m.includes('other side closed') || m.includes('socket hang up') || isNetworkMessage(m)) {
      return 'network'
    }
    cur = (cur as { cause?: unknown }).cause
  }
  return undefined
}

/** Classify from a free-text provider error message (no status available). */
export function providerErrorKindFromMessage(message?: string): ProviderErrorKind {
  if (!message) return 'unknown'
  const m = message.toLowerCase()
  if (isContextOverflowMessage(message)) return 'context_overflow'
  if (isImageContentRejection(message)) return 'image_rejected'
  if (isCooldownError(message)) return 'cooldown'
  if (
    m.includes('429') ||
    m.includes('rate limit') ||
    m.includes('rate-limit') ||
    m.includes('ratelimit') ||
    m.includes('too many requests') ||
    m.includes('quota')
  ) {
    return 'rate_limit'
  }
  if (
    m.includes('401') ||
    m.includes('403') ||
    m.includes('unauthorized') ||
    m.includes('forbidden') ||
    m.includes('invalid api key') ||
    m.includes('invalid_api_key') ||
    m.includes('authentication')
  ) {
    return 'auth'
  }
  if (isNetworkMessage(m)) return 'network'
  if (isPermanentProviderError(message)) return 'permanent'
  if (
    m.includes('overloaded') ||
    m.includes('500') ||
    m.includes('502') ||
    m.includes('503') ||
    m.includes('504') ||
    m.includes('server error') ||
    m.includes('service unavailable')
  ) {
    return 'overloaded'
  }
  return 'unknown'
}

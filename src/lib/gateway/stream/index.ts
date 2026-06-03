/**
 * Layer 4: AI Model Gateway
 * Stream Handler — SSE/WebSocket streaming, token-by-token delivery, buffering
 * Rate Limiter — RPM/TPM control, retry with exponential backoff
 * Response Cache — semantic caching, prompt hashing
 */

interface StreamConfig {
  bufferSize: number
  flushInterval: number
  maxRetries: number
  backoffBase: number
}

interface CacheEntry {
  key: string
  response: string
  timestamp: number
  ttl: number
}

const streamConfig: StreamConfig = { bufferSize: 256, flushInterval: 16, maxRetries: 3, backoffBase: 1000 }
const cache: Map<string, CacheEntry> = new Map()
const providerTimestamps: Map<string, number[]> = new Map()
const providerTokenCounts: Map<string, number> = new Map()
let requestCount = 0
let tokenCount = 0

export class TokenStream {
  private buffer = ''
  private listeners: ((token: string) => void)[] = []
  private closed = false
  // FIX (audit finding 6): use a self-scheduling timer that we always clear in
  // close() — setInterval keeps the Node event loop alive even after a stream
  // is GC'd, which is a leak. setTimeout recursion + unref() lets the loop exit.
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor() {
    this.scheduleFlush()
  }

  private scheduleFlush() {
    if (this.closed) return
    this.timer = setTimeout(() => {
      this.flush()
      this.scheduleFlush()
    }, streamConfig.flushInterval)
    // FIX (audit finding 6): unref the timer so it doesn't pin the Node event
    // loop. unref() is a Node-specific extension; gate on its presence.
    const t = this.timer as unknown as { unref?: () => void } | number
    if (t && typeof t === 'object' && typeof t.unref === 'function') {
      t.unref()
    }
  }

  push(token: string, provider = 'default'): void {
    if (this.closed) return
    this.buffer += token
    if (this.buffer.length >= streamConfig.bufferSize) this.flush()
    countToken(provider)
  }

  flush(): void {
    if (this.buffer.length === 0) return
    const chunk = this.buffer
    this.buffer = ''
    for (const listener of this.listeners) listener(chunk)
  }

  onToken(listener: (token: string) => void): () => void {
    this.listeners.push(listener)
    return () => { this.listeners = this.listeners.filter(l => l !== listener) }
  }

  close(): void {
    this.flush()
    this.closed = true
    // FIX (audit finding 6): clearTimeout on the self-scheduled timer and null
    // the reference so the GC can collect the stream promptly.
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    this.listeners = []
  }
}

// NOTE: classifyHttpError (status -> 'transient' | 'permanent') was removed
// because it had no callers in the current retry path — withRetry relies on
// LLMApiError.retryable instead. If the retry layer grows a need for
// status-based classification, the function can be reintroduced.

function isTransientError(err: unknown): boolean {
  if (err instanceof Error) {
    // FIX (audit finding 10): also recognize the LLMApiError.isAbort flag so
    // wrapped aborts don't get re-queued for retry. Plain Error.name check
    // remains for callers that throw a raw AbortError.
    if (err.name === 'AbortError') return false
    if (typeof err === 'object' && err !== null && (err as { isAbort?: boolean }).isAbort === true) return false
    const msg = err.message.toLowerCase()
    if (msg.includes('429') || msg.includes('rate limit')) return true
    if (msg.includes('500') || msg.includes('502') || msg.includes('503')) return true
    if (msg.includes('network') || msg.includes('fetch') || msg.includes('econnreset')) return true
    if (msg.includes('401') || msg.includes('400') || msg.includes('403') || msg.includes('404')) return false
  }
  return true
}

export async function withRetry<T>(fn: () => Promise<T>, name = 'API call', signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; attempt <= streamConfig.maxRetries; attempt++) {
    // FIX (audit finding 10): also bail out if the caller passed a signal that
    // was aborted between attempts.
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    try {
      return await fn()
    } catch (err) {
      // FIX (audit finding 1 + 10): check both Error.name and LLMApiError.isAbort
      // so a wrapped abort (from classifyFetchError) doesn't slip through and
      // trigger 3 retries on a cancelled run.
      if (err instanceof Error && err.name === 'AbortError') throw err
      if (typeof err === 'object' && err !== null && (err as { isAbort?: boolean }).isAbort === true) throw err
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')

      const isTransient = isTransientError(err)
      if (!isTransient) throw err

      if (attempt === streamConfig.maxRetries) throw err
      const delay = streamConfig.backoffBase * Math.pow(2, attempt) + Math.random() * 500
      console.warn(`[RateLimiter] ${name} attempt ${attempt + 1} failed, retrying in ${delay}ms:`, err)
      await new Promise(r => setTimeout(r, delay))
    }
  }
  throw new Error('Unreachable')
}

export function checkRateLimit(provider = 'default', maxRPM = 60, maxTPM = 100000): { allowed: boolean; retryAfter?: number } {
  const now = Date.now()
  if (!providerTimestamps.has(provider)) providerTimestamps.set(provider, [])
  if (!providerTokenCounts.has(provider)) providerTokenCounts.set(provider, 0)
  
  const timestamps = providerTimestamps.get(provider)!
  timestamps.push(now)
  
  // Remove timestamps older than 1 minute
  while (timestamps.length > 0 && timestamps[0] < now - 60000) {
    timestamps.shift()
  }

  if (timestamps.length > maxRPM) {
    return { allowed: false, retryAfter: 60000 - (now - timestamps[0]) }
  }

  const providerTokens = providerTokenCounts.get(provider)!
  if (providerTokens > maxTPM) {
    return { allowed: false, retryAfter: 60000 }
  }

  requestCount++
  return { allowed: true }
}

export function countToken(provider = 'default'): void {
  if (!providerTokenCounts.has(provider)) providerTokenCounts.set(provider, 0)
  providerTokenCounts.set(provider, providerTokenCounts.get(provider)! + 1)
  tokenCount++
}

export function cacheResponse(prompt: string, response: string, ttlMs = 300000): void {
  const key = hashPrompt(prompt)
  cache.set(key, { key, response, timestamp: Date.now(), ttl: ttlMs })
}

export function getCachedResponse(prompt: string): string | null {
  const key = hashPrompt(prompt)
  const entry = cache.get(key)
  if (!entry) return null
  if (Date.now() - entry.timestamp > entry.ttl) {
    cache.delete(key)
    return null
  }
  return entry.response
}

function hashPrompt(prompt: string): string {
  const normalized = prompt.trim().toLowerCase()
  let hash1 = 0, hash2 = 0, hash3 = 0
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized.charCodeAt(i)
    hash1 = ((hash1 << 5) - hash1) + c
    hash1 |= 0
    hash2 = ((hash2 << 13) - hash2) + c
    hash2 |= 0
    hash3 = ((hash3 << 7) - hash3) + c + i
    hash3 |= 0
  }
  return `cache-${hash1.toString(36)}-${hash2.toString(36)}-${hash3.toString(36)}`
}

export function clearCache(): void { cache.clear() }

export function getStreamConfig(): StreamConfig { return streamConfig }

export function getUsageStats(): { requests: number; tokens: number; cacheSize: number } {
  return { requests: requestCount, tokens: tokenCount, cacheSize: cache.size }
}

// Reset provider token counters every minute
// FIX (audit finding 6): unref the interval so it doesn't keep the Node event
// loop alive when the rest of the process is idle.
const resetInterval = typeof setInterval !== 'undefined'
  ? setInterval(() => { providerTokenCounts.clear(); tokenCount = 0 }, 60000)
  : null
if (resetInterval !== null) {
  const r = resetInterval as unknown as { unref?: () => void }
  if (typeof r.unref === 'function') r.unref()
}

export function cleanup(): void {
  if (resetInterval !== null) clearInterval(resetInterval)
  cache.clear()
  providerTimestamps.clear()
  providerTokenCounts.clear()
}

export class CircuitBreaker {
  private failures = 0
  private lastFailure = 0
  private state: 'closed' | 'open' | 'half-open' = 'closed'
  private readonly threshold: number
  private readonly resetTimeoutMs: number

  constructor(threshold = 5, resetTimeoutMs = 60000) {
    this.threshold = threshold
    this.resetTimeoutMs = resetTimeoutMs
  }

  async call<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === 'open') {
      if (Date.now() - this.lastFailure > this.resetTimeoutMs) {
        this.state = 'half-open'
      } else {
        throw new Error('Circuit breaker is open')
      }
    }

    try {
      const result = await fn()
      this.onSuccess()
      return result
    } catch (err) {
      this.onFailure()
      throw err
    }
  }

  private onSuccess(): void {
    this.failures = 0
    this.state = 'closed'
  }

  private onFailure(): void {
    this.failures++
    this.lastFailure = Date.now()
    if (this.failures >= this.threshold) {
      this.state = 'open'
    }
  }

  getState(): string { return this.state }
  reset(): void { this.failures = 0; this.state = 'closed' }
}

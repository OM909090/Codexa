import { createLogger } from '@shared/logger'
import type { ChatMessage } from '@shared/types'
import type { IProviderService, ProviderCallOptions } from '../contracts'

const log = createLogger('provider:complete')

/** Hard ceiling on a one-shot call, so a stalled provider can't hang a caller
 *  that has no UI to cancel from. The stream's own idle deadline is the other
 *  half of this; this bounds the TOTAL wait. */
const DEFAULT_TIMEOUT_MS = 20_000

export interface CompleteOnceResult {
  /** Accumulated assistant text. Empty when the model produced none. */
  text: string
  /** Set when the turn failed — the caller decides whether that is fatal. */
  error?: string
}

/**
 * Run ONE non-streaming completion and return the accumulated text.
 *
 * `IProviderService` only exposes `stream()`, so every caller that wants a plain
 * string has to drain the async iterable itself — the Orchestrator and the swarm
 * runner each do it inline. This is that drain, factored out, for the callers
 * that want a short internal answer rather than a user-visible agent turn
 * (transcript cleanup, summarization, classification).
 *
 * Deliberately NOT routed through `IChatService.start()`: that creates a visible
 * task, persists messages, and can speak the reply. An internal utility call
 * must be invisible.
 *
 * NEVER THROWS. A provider failure, an abort, or a timeout comes back as
 * `{ text: '', error }` so the caller can fall back instead of having to wrap
 * every call — the whole point is that these are optional enhancements.
 */
export async function completeOnce(
  provider: IProviderService,
  messages: ChatMessage[],
  opts: { timeoutMs?: number; signal?: AbortSignal; call?: ProviderCallOptions } = {}
): Promise<CompleteOnceResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const ctl = new AbortController()
  const onAbort = (): void => ctl.abort()
  if (opts.signal) {
    if (opts.signal.aborted) return { text: '', error: 'aborted' }
    opts.signal.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  let text = ''
  let error: string | undefined
  try {
    // No tools: a one-shot utility call must not be able to touch the machine.
    for await (const ev of provider.stream(messages, [], ctl.signal, opts.call)) {
      if (ev.type === 'text' && ev.text) text += ev.text
      // A mid-stream error is the authoritative outcome — record it and stop
      // rather than returning the partial text as though it were complete.
      else if (ev.type === 'error') {
        error = ev.message ?? 'provider error'
        break
      }
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
  if (error) log.debug('one-shot completion failed:', error)
  return error ? { text: text.trim(), error } : { text: text.trim() }
}

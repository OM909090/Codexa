import type { EmbedPriority, IEmbeddingService } from '../../contracts'

/** Default deadline for a query-time embedding a user turn is waiting on. */
export const QUERY_EMBED_DEADLINE_MS = 3_000

/**
 * Embed with a HARD deadline, for callers on a latency-critical path.
 *
 * Query-time embedding is an enhancement: recall still works lexically without
 * it. It used to be awaited with no bound, so a busy or cold-starting local
 * model (a model load can take tens of seconds) held the user's whole turn
 * hostage before the first provider request was even sent. On deadline the
 * request is ABORTED — a queued request is dropped before it reaches the worker,
 * so an abandoned query never costs the model anything — and the caller gets
 * null and continues lexically.
 *
 * Never throws.
 */
export async function embedWithin(
  svc: IEmbeddingService | null | undefined,
  texts: string[],
  timeoutMs: number = QUERY_EMBED_DEADLINE_MS,
  opts: { priority?: EmbedPriority; signal?: AbortSignal } = {}
): Promise<Float32Array[] | null> {
  if (!svc || texts.length === 0) return null
  if (opts.signal?.aborted) return null
  const ctl = new AbortController()
  const onParentAbort = (): void => ctl.abort()
  opts.signal?.addEventListener('abort', onParentAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const request = Promise.resolve()
      .then(() => svc.embed(texts, { priority: opts.priority ?? 'interactive', signal: ctl.signal }))
      .catch(() => null)
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        ctl.abort()
        resolve(null)
      }, Math.max(1, timeoutMs))
    })
    const out = await Promise.race([request, deadline])
    return out && out.length === texts.length ? out : null
  } finally {
    if (timer) clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onParentAbort)
  }
}

/** Single-text convenience: the query vector, or undefined on any failure. */
export async function embedQueryWithin(
  svc: IEmbeddingService | null | undefined,
  text: string,
  timeoutMs: number = QUERY_EMBED_DEADLINE_MS,
  signal?: AbortSignal
): Promise<Float32Array | undefined> {
  if (!svc || !text.trim()) return undefined
  try {
    if (!svc.enabled()) return undefined
  } catch {
    return undefined
  }
  const out = await embedWithin(svc, [text], timeoutMs, { priority: 'interactive', ...(signal ? { signal } : {}) })
  return out?.[0] ?? undefined
}

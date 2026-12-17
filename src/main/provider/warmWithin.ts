import { swallow } from '@shared/swallow'
import type { IProviderService } from '../contracts'

/** Longest a turn waits for model-capability discovery before using the defaults. */
export const WARM_MODEL_DEADLINE_MS = 5_000

/**
 * Warm the model registry without holding up the turn for long.
 *
 * `warmModel` probes the provider's `/models` endpoints, up to 15s for each of
 * several candidate URLs. An endpoint that accepted connections but never
 * answered therefore stalled the first turn for up to a minute before any work
 * began. After `ms` the turn goes ahead with the documented defaults. The warm
 * keeps running in the background and later turns get its result.
 *
 * Never throws.
 */
export async function warmModelWithin(
  provider: Pick<IProviderService, 'warmModel'>,
  model?: string,
  ms: number = WARM_MODEL_DEADLINE_MS
): Promise<void> {
  const warm = provider.warmModel?.(model)
  if (!warm) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      // A failed warm is not fatal (the turn uses the defaults) but is recorded.
      warm.catch((err) => swallow(err, 'provider.warm_model_failed', {}, 'warn')),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

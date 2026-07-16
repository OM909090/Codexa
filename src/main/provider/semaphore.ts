/**
 * Fair counting semaphore that bounds how many provider streams are in flight
 * at once. The orchestrator and every parallel subagent share ONE
 * ProviderService, so this caps GLOBAL concurrency and stops a subagent fan-out
 * from stampeding the endpoint into a 429 thundering herd.
 *
 * `maxFn` is read live on each acquire so a settings change takes effect on the
 * next stream; `max <= 0` disables the limit entirely (returns a no-op release).
 */
export class ProviderSemaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(private readonly maxFn: () => number) {}

  async acquire(signal: AbortSignal): Promise<() => void> {
    const max = this.maxFn()
    if (max <= 0) return () => undefined
    if (this.active < max) {
      this.active++
      return this.makeRelease()
    }

    let granted = false
    await new Promise<void>((resolve) => {
      const onWake = (): void => {
        granted = true
        cleanup()
        resolve()
      }
      const onAbort = (): void => {
        const i = this.waiters.indexOf(onWake)
        if (i >= 0) this.waiters.splice(i, 1)
        cleanup()
        resolve()
      }
      const cleanup = (): void => signal.removeEventListener('abort', onAbort)
      this.waiters.push(onWake)
      signal.addEventListener('abort', onAbort, { once: true })
    })

    // Aborted while still queued → we never held a slot.
    if (!granted) return () => undefined
    // Granted the slot but then aborted → hand it straight to the next waiter.
    if (signal.aborted) {
      this.handoff()
      return () => undefined
    }
    return this.makeRelease()
  }

  private makeRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.handoff()
    }
  }

  /** Pass the held slot to the next waiter, or return it to the pool. */
  private handoff(): void {
    const next = this.waiters.shift()
    if (next) next() // slot transferred — active count unchanged
    else this.active--
  }
}

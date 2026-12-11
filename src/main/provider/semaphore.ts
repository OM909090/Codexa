/**
 * Fair counting semaphore that bounds how many provider streams are in flight
 * at once. The orchestrator and every parallel subagent share ONE
 * ProviderService, so this caps GLOBAL concurrency and stops a subagent fan-out
 * from stampeding the endpoint into a 429 thundering herd.
 *
 * `maxFn` is read live on each acquire/release so a settings change takes effect
 * without a restart; `max <= 0` disables the limit entirely (no-op release).
 *
 * TWO LANES. `interactive` callers (user turns, subagents) are served FIFO and
 * always before `background` callers (knowledge-graph extraction through the
 * LightRAG bridge). A background caller only gets a slot while at least one
 * other slot stays free for interactive work (when the limit is > 1) and no
 * interactive caller is waiting — so a long backfill can never occupy the whole
 * provider and freeze the chat behind it.
 */

/**
 * Hard ceiling on the WAIT QUEUE, independent of the slot count.
 *
 * A wide fan-out enqueues one waiter per concurrent call, so an unbounded FIFO put dozens
 * of entries ahead of the user's next turn. The bound turns that into an
 * immediate, explainable rejection; the per-wait deadline below bounds the rest.
 */
const MAX_WAITERS = 32

/**
 * How long a caller will queue before giving up. Interactive callers get an
 * error the user sees; background callers are allowed to wait much longer, since
 * nothing is waiting on them but a backfill.
 */
const WAIT_TIMEOUT_MS: Record<SlotPriority, number> = { interactive: 120_000, background: 10 * 60_000 }

export type SlotPriority = 'interactive' | 'background'

/** Thrown when the queue is full or a caller waited past its deadline. */
export class ProviderBusyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProviderBusyError'
  }
}

interface Waiter {
  priority: SlotPriority
  wake: () => void
}

export class ProviderSemaphore {
  private active = 0
  private readonly waiters: Waiter[] = []

  constructor(private readonly maxFn: () => number) {}

  /** Live queue depth — surfaced for diagnostics so contention is measurable. */
  get queueDepth(): number {
    return this.waiters.length
  }

  /** Slots currently held. */
  get inFlight(): number {
    return this.active
  }

  /** Slots a BACKGROUND caller may use: all but one when the limit allows it. */
  private backgroundCeiling(max: number): number {
    return max > 1 ? max - 1 : max
  }

  private canGrantNow(priority: SlotPriority, max: number): boolean {
    if (this.active >= max) return false
    if (priority === 'interactive') {
      // FIFO among interactive callers: never overtake one already waiting.
      return !this.waiters.some((w) => w.priority === 'interactive')
    }
    if (this.active >= this.backgroundCeiling(max)) return false
    return this.waiters.length === 0
  }

  async acquire(signal: AbortSignal, priority: SlotPriority = 'interactive'): Promise<() => void> {
    const max = this.maxFn()
    if (max <= 0) return () => undefined
    // An ALREADY-aborted signal never fires `abort` again; a cancelled turn must
    // return immediately instead of sitting in the queue.
    if (signal.aborted) return () => undefined
    // A RAISED limit frees capacity without any release happening; admit the
    // waiters it now fits before deciding about this caller.
    this.pumpWaiters(max)
    if (this.canGrantNow(priority, max)) {
      this.active++
      return this.makeRelease()
    }
    if (this.waiters.length >= MAX_WAITERS) {
      throw new ProviderBusyError(
        `too many provider requests are queued (${this.waiters.length} waiting, ${this.active} in flight). ` +
          'Wait for the current work to finish, or reduce the parallel agent count.'
      )
    }

    let granted = false
    let timedOut = false
    const waitMs = WAIT_TIMEOUT_MS[priority]
    await new Promise<void>((resolve) => {
      const waiter: Waiter = {
        priority,
        wake: () => {
          granted = true
          cleanup()
          resolve()
        }
      }
      const remove = (): void => {
        const i = this.waiters.indexOf(waiter)
        if (i >= 0) this.waiters.splice(i, 1)
      }
      const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
        remove()
        timedOut = true
        cleanup()
        resolve()
      }, waitMs)
      const onAbort = (): void => {
        remove()
        cleanup()
        resolve()
      }
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort)
        clearTimeout(timer)
      }
      // Never let the deadline alone hold the process open at shutdown.
      if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
      this.waiters.push(waiter)
      signal.addEventListener('abort', onAbort, { once: true })
    })

    if (timedOut) {
      throw new ProviderBusyError(
        `waited ${Math.round(waitMs / 1000)}s for a provider slot without getting one — ` +
          'a previous request may be stuck. Stop the current work and try again.'
      )
    }
    // Aborted while still queued → we never held a slot.
    if (!granted) return () => undefined
    // Granted the slot but then aborted → hand it straight on.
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

  /**
   * A held slot is being released: transfer it to the next eligible waiter
   * (interactive first), or return it to the pool. Honors a LOWERED limit — when
   * more slots are held than the current max allows, the slot is retired instead
   * of being handed on.
   */
  private handoff(): void {
    const max = this.maxFn()
    if (max > 0 && this.active <= max) {
      const i = this.waiters.findIndex((w) => w.priority === 'interactive')
      if (i >= 0) {
        const [next] = this.waiters.splice(i, 1)
        if (next) {
          next.wake() // slot transferred — active count unchanged
          return
        }
      }
      // No interactive waiter: a background waiter may take the slot only if at
      // least one other slot stays free after the transfer.
      const b = this.waiters.findIndex((w) => w.priority === 'background')
      if (b >= 0 && this.active <= this.backgroundCeiling(max)) {
        const [next] = this.waiters.splice(b, 1)
        if (next) {
          next.wake()
          return
        }
      }
    }
    this.active = Math.max(0, this.active - 1)
    // A slot was returned to the pool: a background waiter parked behind the
    // reserve may now fit (e.g. the last interactive stream just finished).
    this.admitBackground()
  }

  /** Admit interactive waiters (FIFO) while slots are free, then background ones. */
  private pumpWaiters(max: number): void {
    while (this.active < max) {
      const i = this.waiters.findIndex((w) => w.priority === 'interactive')
      if (i < 0) break
      const [next] = this.waiters.splice(i, 1)
      if (!next) break
      this.active++
      next.wake()
    }
    this.admitBackground()
  }

  /** Grant queued background waiters that now fit under the ceiling. */
  private admitBackground(): void {
    const max = this.maxFn()
    if (max <= 0) return
    while (this.active < this.backgroundCeiling(max) && !this.waiters.some((w) => w.priority === 'interactive')) {
      const b = this.waiters.findIndex((w) => w.priority === 'background')
      if (b < 0) return
      const [next] = this.waiters.splice(b, 1)
      if (!next) return
      this.active++
      next.wake()
    }
  }
}

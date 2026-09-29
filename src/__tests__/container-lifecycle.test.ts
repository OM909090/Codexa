import { describe, expect, it, vi } from 'vitest'
import { Container } from '../main/di/Container'

// ── Container lifecycle robustness (Workstream 4) ────────────────────────────
//
// The DI container owns shutdown: every service registers a disposer and the
// container must release them in LIFO order, exactly once, and never let one
// failing disposer abort the rest of teardown (which would orphan sockets,
// PTYs, timers, or the DB handle on quit).

describe('Container disposal', () => {
  it('runs disposers in REVERSE registration order (LIFO)', async () => {
    const c = new Container()
    const order: string[] = []
    c.registerDisposable('first', () => void order.push('first'))
    c.registerDisposable('second', () => void order.push('second'))
    c.registerDisposable('third', () => void order.push('third'))

    await c.dispose()

    // Last registered is released first — dependencies registered earlier are
    // torn down after the things that depend on them.
    expect(order).toEqual(['third', 'second', 'first'])
  })

  it('is idempotent: a second dispose() is a no-op', async () => {
    const c = new Container()
    const fn = vi.fn()
    c.registerDisposable('svc', fn)

    await c.dispose()
    await c.dispose()
    await c.dispose()

    // The disposer runs exactly once even across repeated shutdown calls.
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('isolates a failing disposer so the rest still run', async () => {
    const c = new Container()
    const ran: string[] = []
    c.registerDisposable('a', () => void ran.push('a'))
    c.registerDisposable('boom', () => {
      throw new Error('disposer blew up')
    })
    c.registerDisposable('c', () => void ran.push('c'))

    // dispose() must NOT reject even though the middle disposer throws.
    await expect(c.dispose()).resolves.toBeUndefined()

    // 'c' (registered after boom) and 'a' (before) both still ran — the throw
    // was contained, not allowed to abort the LIFO sweep.
    expect(ran).toEqual(['c', 'a'])
  })

  it('awaits async disposers before resolving', async () => {
    const c = new Container()
    let settled = false
    c.registerDisposable('async', async () => {
      await new Promise((r) => setTimeout(r, 10))
      settled = true
    })

    await c.dispose()

    // dispose() waited for the async teardown to finish.
    expect(settled).toBe(true)
  })

  it('never overlaps a slow disposer with the next dependency', async () => {
    vi.useFakeTimers()
    try {
      const c = new Container()
      let releaseSlow!: () => void
      const slowFinished = new Promise<void>((resolve) => {
        releaseSlow = resolve
      })
      const dependency = vi.fn()

      c.registerDisposable('dependency', dependency)
      c.registerDisposable('slow-dependent', async () => {
        await slowFinished
      })

      const disposing = c.dispose()
      await vi.advanceTimersByTimeAsync(5_000)

      // A local timeout must never let disposal descend into a dependency while
      // the disposer that uses it is still running. The process-level deadline
      // may eventually exit, but the Container itself preserves strict LIFO.
      expect(dependency).not.toHaveBeenCalled()

      releaseSlow()
      await disposing
      expect(dependency).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears resolvable services after disposal', async () => {
    const c = new Container()
    c.register('svc', { value: 1 })
    expect(c.has('svc')).toBe(true)

    await c.dispose()

    // Services are dropped so nothing can be resolved against a disposed container.
    expect(c.has('svc')).toBe(false)
    expect(c.resolveOptional('svc')).toBeNull()
  })
})

describe('Container registration', () => {
  it('throws on resolving a missing key (fail-loud wiring)', () => {
    const c = new Container()
    expect(() => c.resolve('nope')).toThrow(/no service registered/)
  })

  it('resolveOptional returns null for a missing key instead of throwing', () => {
    const c = new Container()
    expect(c.resolveOptional('nope')).toBeNull()
  })

  it('last writer wins on a duplicate key (boot is not blocked)', () => {
    const c = new Container()
    c.register('svc', { v: 1 })
    c.register('svc', { v: 2 })
    expect(c.resolve<{ v: number }>('svc').v).toBe(2)
  })
})

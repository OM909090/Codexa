import { describe, expect, it, vi } from 'vitest'
import { LifecycleManager } from '../main/core/LifecycleManager'
import type { LifecyclePhase } from '../main/contracts'

/**
 * Wave 2.1 — a failing boot hook must reach `lifecycle.hook_failed`.
 *
 * The structural bug: every SLOW boot hook was registered as
 * `() => { void service.start() }` or `() => { setTimeout(() => void work(), N) }`.
 * Both return `undefined` synchronously, so `await hook.fn()` completed
 * instantly and the manager's try/catch could never see the eventual rejection.
 * `onHookError` — and therefore the whole fail-loud path for boot — was
 * unreachable for exactly the eight hooks most likely to fail.
 *
 * The fix must satisfy BOTH constraints at once, which is what these tests pin:
 * the failure is reported, AND boot is not blocked waiting for the network.
 */

interface Failure {
  phase: LifecyclePhase
  name: string
  err: unknown
}

function manager(): { lm: LifecycleManager; failures: Failure[] } {
  const failures: Failure[] = []
  const lm = new LifecycleManager((phase, name, err) => failures.push({ phase, name, err }))
  return { lm, failures }
}

describe('LifecycleManager — awaited hooks', () => {
  it('runs phases in order and hooks in registration order', async () => {
    const { lm } = manager()
    const seen: string[] = []
    // Registered out of phase order on purpose.
    lm.on('post-init', 'c', () => void seen.push('c'))
    lm.on('pre-init', 'a', () => void seen.push('a'))
    lm.on('init', 'b1', () => void seen.push('b1'))
    lm.on('init', 'b2', () => void seen.push('b2'))
    await lm.boot()
    expect(seen).toEqual(['a', 'b1', 'b2', 'c'])
  })

  it('reports a rejecting awaited hook and still runs the rest of the phase', async () => {
    const { lm, failures } = manager()
    const after = vi.fn()
    lm.on('init', 'broken', async () => {
      throw new Error('cannot start')
    })
    lm.on('init', 'healthy', after)
    await lm.boot()

    expect(failures).toHaveLength(1)
    expect(failures[0]!.name).toBe('broken')
    expect(failures[0]!.phase).toBe('init')
    expect((failures[0]!.err as Error).message).toBe('cannot start')
    // Boot is best-effort: one broken domain must not brick the app.
    expect(after).toHaveBeenCalledOnce()
  })

  it('boot() never rejects, even if a hook throws synchronously', async () => {
    const { lm, failures } = manager()
    lm.on('init', 'sync-throw', () => {
      throw new Error('boom')
    })
    await expect(lm.boot()).resolves.toBeUndefined()
    expect(failures).toHaveLength(1)
  })
})

describe('LifecycleManager — detached hooks (the 2.1 fix)', () => {
  it('reports an async rejection that the OLD `void fn()` shape discarded', async () => {
    const { lm, failures } = manager()
    lm.onDetached('post-init', 'telegram.start', async () => {
      await Promise.resolve()
      throw new Error('connect refused')
    })

    await lm.boot()
    // Not yet observable at boot time — that is the point of detaching.
    await lm.settleDetached()

    expect(failures).toHaveLength(1)
    expect(failures[0]!.name).toBe('telegram.start')
    expect((failures[0]!.err as Error).message).toBe('connect refused')
  })

  it('does NOT block boot on a slow hook', async () => {
    const { lm } = manager()
    let finished = false
    lm.onDetached('post-init', 'slow.connect', async () => {
      await new Promise((r) => setTimeout(r, 60))
      finished = true
    })

    await lm.boot()
    // boot() returned while the connect is still in flight. If this were awaited,
    // a stalled network connect would delay createBackend and every consumer of it.
    expect(finished).toBe(false)

    await lm.settleDetached()
    expect(finished).toBe(true)
  })

  it('honours a start delay while still reporting the eventual failure', async () => {
    const { lm, failures } = manager()
    let startedAt = 0
    const registeredAt = Date.now()
    lm.onDetached(
      'post-init',
      'kg.backfill',
      async () => {
        startedAt = Date.now()
        throw new Error('backfill failed')
      },
      30
    )

    await lm.boot()
    expect(startedAt).toBe(0) // still deferred
    await lm.settleDetached()

    expect(startedAt - registeredAt).toBeGreaterThanOrEqual(25)
    expect(failures.map((f) => f.name)).toEqual(['kg.backfill'])
  })

  it('reports a SYNCHRONOUS throw from a detached hook instead of breaking the phase', async () => {
    const { lm, failures } = manager()
    const later = vi.fn()
    lm.onDetached('post-init', 'sync-throw', () => {
      throw new Error('resolve failed')
    })
    lm.on('post-init', 'later', later)

    await lm.boot()
    expect(failures.map((f) => f.name)).toEqual(['sync-throw'])
    expect(later).toHaveBeenCalledOnce()
  })

  it('a successful detached hook reports nothing', async () => {
    const { lm, failures } = manager()
    lm.onDetached('post-init', 'search.start', async () => {
      await Promise.resolve()
    })
    await lm.boot()
    await lm.settleDetached()
    expect(failures).toEqual([])
  })

  it('dispose() cancels a pending delayed hook so it cannot fire after shutdown', async () => {
    const { lm } = manager()
    const ran = vi.fn()
    lm.onDetached('post-init', 'late', ran, 40)
    await lm.boot()
    lm.dispose()
    await new Promise((r) => setTimeout(r, 70))
    expect(ran).not.toHaveBeenCalled()
  })

  it('a throwing error reporter cannot break boot or hide later failures', async () => {
    let calls = 0
    const lm = new LifecycleManager(() => {
      calls++
      throw new Error('reporter is broken')
    })
    lm.on('init', 'a', () => {
      throw new Error('x')
    })
    lm.onDetached('post-init', 'b', async () => {
      throw new Error('y')
    })

    await expect(lm.boot()).resolves.toBeUndefined()
    await lm.settleDetached()
    // Both failures still attempted a report despite the first reporter throwing.
    expect(calls).toBe(2)
  })
})

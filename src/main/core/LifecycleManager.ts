import { createLogger } from '@shared/logger'
import type { ILifecycleManager, LifecyclePhase } from '../contracts'

const log = createLogger('lifecycle')

interface Hook {
  name: string
  fn: () => void | Promise<void>
  /** Started during the phase but not awaited (see `onDetached`). */
  detached?: boolean
  /** For a detached hook: defer the start by this many ms. */
  delayMs?: number
}

/** Phases always run in this fixed order during boot. */
const PHASE_ORDER: readonly LifecyclePhase[] = ['pre-init', 'init', 'post-init']

/**
 * Ordered, phased startup runner. Domains register hooks under one of three
 * phases; `boot()` runs each phase to completion (in registration order) before
 * moving on. A failing hook is logged but never aborts the rest of the phase —
 * boot is best-effort so one broken domain can't brick the whole app.
 *
 * Two kinds of hook:
 *
 *   • `on`         — awaited. Cheap, ordered work the next phase depends on.
 *   • `onDetached` — started, not awaited. Slow work (network connects, index
 *     catch-up) that must not delay boot.
 *
 * `onDetached` exists because of a structural hole (Wave 2.1): the slow hooks
 * were all registered as `() => { void service.start() }` or
 * `() => { setTimeout(() => void work(), 2000) }`. Both shapes return
 * `undefined`, so `await hook.fn()` completed immediately and the try/catch
 * below could never see the real failure — `onHookError` was unreachable for
 * EVERY async boot hook, which is exactly the set most likely to fail. Detached
 * hooks keep the non-blocking behaviour and route their rejection to the same
 * sink, so a channel that can't start is finally loud.
 */
export class LifecycleManager implements ILifecycleManager {
  private readonly hooks: Record<LifecyclePhase, Hook[]> = {
    'pre-init': [],
    init: [],
    'post-init': []
  }

  /** In-flight detached hooks, so `settleDetached()` can await them in tests. */
  private readonly pending = new Set<Promise<void>>()
  /** Timers for delayed detached hooks mapped to their deferred resolvers, cleared & settled by {@link dispose}. */
  private readonly timers = new Map<ReturnType<typeof setTimeout>, () => void>()
  private bootPromise: Promise<void> | null = null
  private disposed = false

  /**
   * @param onHookError Optional sink for a failing boot hook, so a subsystem
   *   that fails to start (e.g. a channel) is surfaced through the unified error
   *   contract instead of only landing in the log. Kept as a plain callback so
   *   this core primitive stays decoupled from the event bus.
   */
  constructor(private readonly onHookError?: (phase: LifecyclePhase, name: string, err: unknown) => void) {}

  on(phase: LifecyclePhase, name: string, fn: () => void | Promise<void>): void {
    this.hooks[phase].push({ name, fn })
  }

  onDetached(
    phase: LifecyclePhase,
    name: string,
    fn: () => void | Promise<void>,
    delayMs?: number
  ): void {
    this.hooks[phase].push({
      name,
      fn,
      detached: true,
      ...(delayMs !== undefined && delayMs > 0 ? { delayMs } : {})
    })
  }

  async boot(): Promise<void> {
    if (this.disposed) {
      log.info('boot skipped (lifecycle already disposed)')
      return
    }
    if (this.bootPromise) return this.bootPromise

    this.bootPromise = (async () => {
      for (const phase of PHASE_ORDER) {
        if (this.disposed) {
          log.info(`boot aborted before phase '${phase}' (disposed)`)
          return
        }
        const phaseStart = Date.now()
        const hooks = this.hooks[phase]
        log.info(`phase '${phase}' starting (${hooks.length} hooks)`)
        for (const hook of hooks) {
          if (this.disposed) {
            log.info(`boot aborted during phase '${phase}' before '${hook.name}' (disposed)`)
            return
          }
          if (hook.detached) this.startDetached(phase, hook)
          else await this.runAwaited(phase, hook)
        }
        const elapsedMs = Date.now() - phaseStart
        log.debug(`phase '${phase}' duration`, { phase, elapsedMs })
        log.info(`phase '${phase}' finished (${elapsedMs}ms)`)
      }
    })()

    return this.bootPromise
  }

  async settleDetached(): Promise<void> {
    // Re-read each pass: a settling hook can itself register more work.
    while (this.pending.size > 0) await Promise.all([...this.pending])
  }

  /** Clear pending timers and settle their deferred promises so a delayed hook
   *  can neither fire after shutdown nor deadlock `settleDetached()`. */
  dispose(): void {
    this.disposed = true
    for (const [timer, resolve] of this.timers) {
      clearTimeout(timer)
      resolve()
    }
    this.timers.clear()
  }

  private async runAwaited(phase: LifecyclePhase, hook: Hook): Promise<void> {
    log.info(`  → ${phase}:${hook.name} starting`)
    try {
      await hook.fn()
      log.info(`  ✓ ${phase}:${hook.name} finished`)
    } catch (err) {
      this.fail(phase, hook.name, err)
    }
  }

  /**
   * Start a detached hook and track its promise. Nothing awaits the result here,
   * but the rejection IS handled — which is the difference from the old
   * `void service.start()` shape.
   */
  private startDetached(phase: LifecyclePhase, hook: Hook): void {
    if (this.disposed) return
    log.info(`  ⇢ ${phase}:${hook.name} started (detached)`)

    const invoke = (): void => {
      if (this.disposed) return
      let promise: Promise<void>
      try {
        promise = Promise.resolve(hook.fn())
      } catch (err) {
        // A SYNCHRONOUS throw before the first await. Previously this took down
        // the whole phase loop when the hook was written as `void fn()`.
        this.fail(phase, hook.name, err)
        return
      }
      const tracked = promise
        .then(() => {
          log.info(`  ✓ ${phase}:${hook.name} finished (detached)`)
        })
        .catch((err: unknown) => {
          this.fail(phase, hook.name, err)
        })
        .finally(() => {
          this.pending.delete(tracked)
        })
      this.pending.add(tracked)
    }

    if (hook.delayMs === undefined) {
      invoke()
      return
    }

    // A deferred start still has to be trackable and cancellable, so the timer
    // is wrapped in a tracked promise rather than left loose.
    const deferred = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        invoke()
        resolve()
      }, hook.delayMs)
      this.timers.set(timer, resolve)
    }).finally(() => {
      this.pending.delete(deferred)
    })
    this.pending.add(deferred)
  }

  /** Log + report one hook failure. Never throws. */
  private fail(phase: LifecyclePhase, name: string, err: unknown): void {
    log.error(`  ✗ ${phase}:${name} failed:`, err)
    // Fail loud: a boot hook that throws (e.g. a channel that can't start) is
    // surfaced through the error contract, not just the log. Isolated so a
    // reporter fault can't abort the rest of the phase.
    try {
      this.onHookError?.(phase, name, err)
    } catch (reportErr) {
      // SILENT-OK (Wave 2.2): log-only ON PURPOSE. The reporter is what we would
      // report through. Reporting must never break boot — but a reporter that is
      // itself broken would otherwise hide EVERY subsequent boot failure, so the
      // fault in the reporter is logged directly.
      log.error(`  ✗ ${phase}:${name} — error reporter also failed:`, reportErr)
    }
  }
}

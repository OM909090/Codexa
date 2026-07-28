import { createLogger } from '@shared/logger'

const log = createLogger('di')

type Disposer = () => void | Promise<void>

/**
 * A tiny string-keyed service container with LIFO disposal. Services are
 * registered as already-constructed singletons by the composition root; no
 * lazy factories, no reflection. `resolve` throws on a missing key so wiring
 * mistakes fail loud at boot rather than silently at runtime.
 */
export class Container {
  private readonly services = new Map<string, unknown>()
  private readonly disposers: { key: string; fn: Disposer }[] = []
  private disposed = false

  register<T>(key: string, value: T): T {
    // A duplicate key silently replaces the earlier singleton — almost always a
    // wiring bug (two composition steps claiming the same key). Surface it; the
    // last writer still wins so boot isn't blocked.
    if (this.services.has(key)) {
      log.warn(`Container: service '${key}' is being re-registered (overwriting the previous instance)`)
    }
    this.services.set(key, value)
    return value
  }

  resolve<T>(key: string): T {
    if (!this.services.has(key)) {
      throw new Error(`Container: no service registered for '${key}'`)
    }
    return this.services.get(key) as T
  }

  resolveOptional<T>(key: string): T | null {
    return (this.services.get(key) as T) ?? null
  }

  has(key: string): boolean {
    return this.services.has(key)
  }

  /** Disposers run in REVERSE registration order (LIFO) during dispose(). */
  registerDisposable(key: string, fn: Disposer): void {
    this.disposers.push({ key, fn })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (let i = this.disposers.length - 1; i >= 0; i--) {
      const d = this.disposers[i]
      if (!d) continue
      try {
        await d.fn()
      } catch (err) {
        // SILENT-OK (Wave 2.2): log-only ON PURPOSE. This runs during shutdown,
        // after the renderer windows and the error sink are being torn down, so
        // there is nothing left to surface a report to — and a disposer failure
        // must never stop the remaining disposers from running.
        log.error(`disposer '${d.key}' failed:`, err)
      }
    }
    this.services.clear()
  }
}

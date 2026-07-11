import { createLogger } from '@shared/logger'
import type { ILifecycleManager, LifecyclePhase } from '../contracts'

const log = createLogger('lifecycle')

interface Hook {
  name: string
  fn: () => void | Promise<void>
}

/** Phases always run in this fixed order during boot. */
const PHASE_ORDER: readonly LifecyclePhase[] = ['pre-init', 'init', 'post-init']

/**
 * Ordered, phased startup runner. Domains register hooks under one of three
 * phases; `boot()` runs each phase to completion (in registration order) before
 * moving on. A failing hook is logged but never aborts the rest of the phase —
 * boot is best-effort so one broken domain can't brick the whole app.
 */
export class LifecycleManager implements ILifecycleManager {
  private readonly hooks: Record<LifecyclePhase, Hook[]> = {
    'pre-init': [],
    init: [],
    'post-init': []
  }

  on(phase: LifecyclePhase, name: string, fn: () => void | Promise<void>): void {
    this.hooks[phase].push({ name, fn })
  }

  async boot(): Promise<void> {
    for (const phase of PHASE_ORDER) {
      const hooks = this.hooks[phase]
      log.info(`phase '${phase}' starting (${hooks.length} hooks)`)
      for (const hook of hooks) {
        log.info(`  → ${phase}:${hook.name} starting`)
        try {
          await hook.fn()
          log.info(`  ✓ ${phase}:${hook.name} finished`)
        } catch (err) {
          log.error(`  ✗ ${phase}:${hook.name} failed:`, err)
        }
      }
      log.info(`phase '${phase}' finished`)
    }
  }
}

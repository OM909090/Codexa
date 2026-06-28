import { createLogger } from '@shared/logger'

const log = createLogger('lifecycle')

export type Phase = 'pre-init' | 'init' | 'post-init'

interface LifecycleHook {
  key: string
  fn: () => Promise<void>
  phase: Phase
  critical: boolean
}

interface CleanupHook {
  key: string
  fn: () => Promise<void>
  priority: number
}

export class LifecycleManager {
  private hooks: LifecycleHook[] = []
  private cleanupHooks: CleanupHook[] = []
  private booted = false
  private shuttingDown = false

  on(phase: Phase, key: string, fn: () => Promise<void>, critical = true): void {
    this.hooks.push({ key, fn, phase, critical })
  }

  registerPhase(phase: Phase, key: string, fn: () => Promise<void>, critical = true): void {
    this.on(phase, key, fn, critical)
  }

  onCleanup(key: string, priority: number, fn: () => Promise<void>): void {
    this.cleanupHooks.push({ key, fn, priority })
  }

  async boot(): Promise<void> {
    if (this.booted) return
    this.booted = true
    log.info('Starting lifecycle boot...')

    for (const phase of ['pre-init', 'init', 'post-init'] as Phase[]) {
      const phaseHooks = this.hooks.filter((h) => h.phase === phase)
      log.info(`Running ${phase} (${phaseHooks.length} hooks)`)
      for (const hook of phaseHooks) {
        try {
          await hook.fn()
          log.info(`  ✅ ${hook.key}`)
        } catch (err) {
          if (hook.critical) {
            log.error(`  ❌ ${hook.key} failed (critical):`, err)
            throw err
          }
          log.error(`  ⚠️ ${hook.key} failed (non-critical, continuing):`, err)
        }
      }
    }
    log.info('Lifecycle boot complete')
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return
    this.shuttingDown = true
    log.info('Starting lifecycle shutdown...')

    const sorted = [...this.cleanupHooks].sort((a, b) => a.priority - b.priority)
    for (const hook of sorted) {
      try {
        await hook.fn()
        log.info(`  ✅ ${hook.key} cleaned up`)
      } catch (err) {
        log.error(`  ❌ ${hook.key} cleanup failed:`, err)
      }
    }
    log.info('Lifecycle shutdown complete')
  }

  isBooted(): boolean { return this.booted }
  isShuttingDown(): boolean { return this.shuttingDown }
}

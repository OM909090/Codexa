import { afterEach, describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { report, reportError, setErrorSink, toAppError } from '../main/core/ErrorReporter'
import { ErrorLogRegistry, MetricsRegistry } from '../main/core/diagnostics'
import { setLogSink } from '@shared/logger'
import type { AppError } from '@shared/types'

/**
 * Wave 2.2 — the two primitives that made blanket error reporting possible.
 *
 * 1. `notify:false` — "loud in the trace, quiet in the UI". Without it, reporting
 *    high-frequency background failures (a per-tool-call knowledge capture, an
 *    episode write, a plan persist) would have meant dozens of toasts a minute,
 *    so those failures would have stayed silent instead. The renderer skips the
 *    toast; the log, the counters and the diagnostics drawer must NOT skip it.
 *
 * 2. The ambient sink — roughly half the modules holding a genuinely silent
 *    failure hold no bus (DatabaseService, IdentityService, WorkingMemoryService,
 *    ProviderService, …). `report()` reaches the bus without threading one
 *    through every constructor, and degrades to logging when none is installed.
 */

afterEach(() => {
  setErrorSink(null)
  setLogSink(null)
})

function collect(bus: EventBus): AppError[] {
  const seen: AppError[] = []
  bus.on('app:error', (e: unknown) => seen.push(e as AppError))
  return seen
}

describe('notify flag', () => {
  it('is omitted from the envelope unless explicitly set, so existing reports still toast', () => {
    expect(toAppError({ code: 'a', source: 's', userMessage: 'm' }).notify).toBeUndefined()
    expect(toAppError({ code: 'a', source: 's', userMessage: 'm', notify: true }).notify).toBe(true)
    expect(toAppError({ code: 'a', source: 's', userMessage: 'm', notify: false }).notify).toBe(false)
  })

  it('a notify:false report still reaches the bus — quiet in the UI, not absent from it', () => {
    const bus = new EventBus()
    const seen = collect(bus)
    reportError(bus, {
      code: 'knowledge.capture_failed',
      source: 'knowledge',
      severity: 'warning',
      userMessage: 'quiet',
      notify: false
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.notify).toBe(false)
  })

  it('a notify:false report is still retained and still counted by the diagnostics registries', () => {
    const bus = new EventBus()
    const log = new ErrorLogRegistry(bus)
    const metrics = new MetricsRegistry(bus)

    for (let i = 0; i < 3; i++) {
      reportError(bus, {
        code: 'knowledge.capture_failed',
        source: 'knowledge',
        severity: 'warning',
        userMessage: 'quiet',
        notify: false
      })
    }

    // This is the whole point: a failure that never interrupts the user is
    // nonetheless answerable as "knowledge.capture_failed x3".
    expect(log.snapshot()).toHaveLength(3)
    expect(metrics.snapshot().errorsByCode).toEqual([{ key: 'knowledge.capture_failed', count: 3 }])
  })
})

describe('ambient error sink', () => {
  it('report() emits through the installed sink, so a bus-less module can fail loud', () => {
    const bus = new EventBus()
    const seen = collect(bus)
    setErrorSink(bus)

    report({ code: 'db.migration_column_failed', source: 'database', userMessage: 'boom' })

    expect(seen).toHaveLength(1)
    expect(seen[0]!.code).toBe('db.migration_column_failed')
    expect(seen[0]!.severity).toBe('error')
  })

  it('degrades to logging when no sink is installed instead of throwing', () => {
    const lines: string[] = []
    setLogSink((level, _scope, args) => lines.push(`${level} ${args.map(String).join(' ')}`))

    // The pre-boot / unit-test path: no bus exists yet.
    expect(() =>
      report({ code: 'db.unavailable', source: 'database', userMessage: 'no sqlite' })
    ).not.toThrow()

    setLogSink(null)
    expect(lines.some((l) => l.startsWith('error') && l.includes('db.unavailable'))).toBe(true)
  })

  it('logs at the level matching severity so the console noise is proportionate', () => {
    const levels: string[] = []
    setLogSink((level, _scope, args) => {
      if (args.some((a) => String(a).includes('lvl.'))) levels.push(level)
    })

    report({ code: 'lvl.i', source: 's', userMessage: 'm', severity: 'info' })
    report({ code: 'lvl.w', source: 's', userMessage: 'm', severity: 'warning' })
    report({ code: 'lvl.e', source: 's', userMessage: 'm', severity: 'error' })
    report({ code: 'lvl.f', source: 's', userMessage: 'm', severity: 'fatal' })
    setLogSink(null)

    expect(levels).toEqual(['info', 'warn', 'error', 'error'])
  })

  it('setErrorSink(null) detaches, so a torn-down bus is never emitted into', () => {
    const bus = new EventBus()
    const seen = collect(bus)
    setErrorSink(bus)
    setErrorSink(null)
    report({ code: 'a', source: 's', userMessage: 'm' })
    expect(seen).toHaveLength(0)
  })

  it('returns the same envelope shape whether or not a sink is installed', () => {
    const withoutSink = report({ code: 'x.y', source: 's', userMessage: 'm', notify: false })
    setErrorSink(new EventBus())
    const withSink = report({ code: 'x.y', source: 's', userMessage: 'm', notify: false })

    expect(withoutSink.code).toBe(withSink.code)
    expect(withoutSink.severity).toBe(withSink.severity)
    expect(withoutSink.notify).toBe(withSink.notify)
  })
})

import { beforeEach, describe, expect, it } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { reportError } from '../main/core/ErrorReporter'
import { emitChannelHealth } from '../main/core/channelHealth'
import {
  ERROR_LOG_CAPACITY,
  ErrorLogRegistry,
  MetricsRegistry,
  diagnosticsSnapshot
} from '../main/core/diagnostics'
import { resetSwallowCounts, swallow } from '@shared/swallow'
import { setLogSink } from '@shared/logger'
import type { ToolFailure } from '@shared/types'

/**
 * Wave 2.7 — diagnostics registries.
 *
 * Wave 2.1–2.6 made failures loud. These make them VISIBLE: a reported error
 * used to produce one dismissible toast and one line in a log file, and nothing
 * in the app could recall either. Both registries must be PURE bus subscribers
 * (no emit site may need to know about them), bounded, and disposable.
 */

function bus(): EventBus {
  return new EventBus()
}

const toolFailure = (name: string): ToolFailure => ({
  taskId: 't1',
  workspace: 'assistant',
  toolId: 'tu_1',
  name,
  message: 'nope',
  at: Date.now()
})

beforeEach(() => {
  resetSwallowCounts()
  setLogSink(null)
})

describe('ErrorLogRegistry', () => {
  it('retains errors reported through the EXISTING reportError path, newest first', () => {
    const b = bus()
    const log = new ErrorLogRegistry(b)

    // Note: nothing here tells the registry anything — it observes the same
    // `app:error` event the renderer already toasts.
    reportError(b, { code: 'mcp.connect_failed', source: 'mcp', userMessage: 'first' })
    reportError(b, { code: 'provider.stream_failed', source: 'provider', userMessage: 'second' })

    const snap = log.snapshot()
    expect(snap.map((e) => e.userMessage)).toEqual(['second', 'first'])
    expect(snap[0]!.code).toBe('provider.stream_failed')
  })

  it('is bounded — a failure loop cannot grow it without limit', () => {
    const b = bus()
    const log = new ErrorLogRegistry(b, 5)
    for (let i = 0; i < 50; i++) {
      reportError(b, { code: `e.${i}`, source: 's', userMessage: `m${i}` })
    }
    const snap = log.snapshot()
    expect(snap).toHaveLength(5)
    // The newest 5 survive, not the oldest.
    expect(snap.map((e) => e.code)).toEqual(['e.49', 'e.48', 'e.47', 'e.46', 'e.45'])
  })

  it('defaults to a 200-entry capacity', () => {
    expect(ERROR_LOG_CAPACITY).toBe(200)
  })

  it('returns a copy, so a caller cannot mutate the retained ring', () => {
    const b = bus()
    const log = new ErrorLogRegistry(b)
    reportError(b, { code: 'a', source: 's', userMessage: 'm' })
    log.snapshot().length = 0
    expect(log.snapshot()).toHaveLength(1)
  })

  it('ignores a malformed payload instead of recording a junk row', () => {
    const b = bus()
    const log = new ErrorLogRegistry(b)
    b.emit('app:error', undefined as never)
    b.emit('app:error', { nope: true } as never)
    expect(log.snapshot()).toHaveLength(0)
  })

  it('stops recording after dispose', () => {
    const b = bus()
    const log = new ErrorLogRegistry(b)
    log.dispose()
    reportError(b, { code: 'a', source: 's', userMessage: 'm' })
    expect(log.snapshot()).toHaveLength(0)
  })
})

describe('MetricsRegistry', () => {
  it('counts reported errors by code and severity', () => {
    const b = bus()
    const m = new MetricsRegistry(b)
    reportError(b, { code: 'provider.stream_failed', source: 'p', userMessage: 'x' })
    reportError(b, { code: 'provider.stream_failed', source: 'p', userMessage: 'x' })
    reportError(b, { code: 'mcp.connect_failed', source: 'm', userMessage: 'x', severity: 'warning' })

    const snap = m.snapshot()
    expect(snap.errorsByCode).toEqual([
      { key: 'provider.stream_failed', count: 2 },
      { key: 'mcp.connect_failed', count: 1 }
    ])
    expect(snap.errorsBySeverity).toEqual([
      { key: 'error', count: 2 },
      { key: 'warning', count: 1 }
    ])
    expect(snap.totals.errors).toBe(3)
  })

  it('counts tool failures by tool name, descending', () => {
    const b = bus()
    const m = new MetricsRegistry(b)
    b.emit('tool:failed', toolFailure('write_file'))
    b.emit('tool:failed', toolFailure('browser_click'))
    b.emit('tool:failed', toolFailure('browser_click'))

    expect(m.snapshot().toolFailures).toEqual([
      { key: 'browser_click', count: 2 },
      { key: 'write_file', count: 1 }
    ])
    expect(m.snapshot().totals.toolFailures).toBe(3)
  })

  it('counts only channel LOSSES — a healthy channel and a flapping one must not look alike', () => {
    const b = bus()
    const m = new MetricsRegistry(b)
    emitChannelHealth(b, { channel: 'telegram', status: 'connected' })
    emitChannelHealth(b, { channel: 'telegram', status: 'disconnected' })
    emitChannelHealth(b, { channel: 'telegram', status: 'retrying' })
    emitChannelHealth(b, { channel: 'telegram', status: 'connected' })

    expect(m.snapshot().channelDrops).toEqual([
      { key: 'telegram:disconnected', count: 1 },
      { key: 'telegram:retrying', count: 1 }
    ])
    expect(m.snapshot().totals.channelDrops).toBe(2)
  })

  it('surfaces the swallow() counters — the failures with NO user-facing signal at all', () => {
    const b = bus()
    const m = new MetricsRegistry(b)
    swallow(new Error('x'), 'tool.rejected_after_timeout')
    swallow(new Error('x'), 'tool.rejected_after_timeout')
    swallow(new Error('x'), 'mcp.reconnect_failed')

    const snap = m.snapshot()
    expect(snap.swallowed).toEqual([
      { key: 'tool.rejected_after_timeout', count: 2 },
      { key: 'mcp.reconnect_failed', count: 1 }
    ])
    expect(snap.totals.swallowed).toBe(3)
  })

  it('stamps `since` so every count is readable as a rate', () => {
    const before = Date.now()
    const m = new MetricsRegistry(bus())
    expect(m.snapshot().since).toBeGreaterThanOrEqual(before)
    expect(m.snapshot().since).toBeLessThanOrEqual(Date.now())
  })

  it('stops counting after dispose', () => {
    const b = bus()
    const m = new MetricsRegistry(b)
    m.dispose()
    reportError(b, { code: 'a', source: 's', userMessage: 'm' })
    b.emit('tool:failed', toolFailure('write_file'))
    const snap = m.snapshot()
    expect(snap.totals.errors).toBe(0)
    expect(snap.totals.toolFailures).toBe(0)
  })
})

describe('diagnosticsSnapshot', () => {
  it('composes the one DTO the IPC getter returns, so the controller stays a pass-through', () => {
    const b = bus()
    const log = new ErrorLogRegistry(b)
    const m = new MetricsRegistry(b)
    reportError(b, { code: 'db.write_failed', source: 'db', userMessage: 'could not save' })

    const snap = diagnosticsSnapshot(log, m)
    expect(snap.errors).toHaveLength(1)
    expect(snap.errors[0]!.code).toBe('db.write_failed')
    expect(snap.metrics.errorsByCode).toEqual([{ key: 'db.write_failed', count: 1 }])
  })
})

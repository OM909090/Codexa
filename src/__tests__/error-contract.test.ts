import { describe, it, expect, beforeEach } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { reportError, toAppError } from '../main/core/ErrorReporter'
import type { AppError } from '@shared/types'

/**
 * Coverage for the unified error contract (fail-loud spine). `reportError` must
 * emit exactly one `app:error` envelope on the bus, normalize arbitrary caught
 * values into `technicalDetail`, and never throw.
 */
describe('error contract', () => {
  let bus: EventBus
  beforeEach(() => {
    bus = new EventBus()
  })

  it('toAppError builds a complete envelope from a caught Error', () => {
    const env = toAppError({
      code: 'x.failed',
      source: 'test',
      userMessage: 'It broke',
      error: new Error('boom'),
      recoverable: true,
      suggestedAction: 'try again'
    })
    expect(env.code).toBe('x.failed')
    expect(env.severity).toBe('error') // default
    expect(env.recoverable).toBe(true)
    expect(env.suggestedAction).toBe('try again')
    expect(env.technicalDetail).toContain('boom')
    expect(typeof env.at).toBe('number')
  })

  it('reportError emits exactly one app:error with the envelope', () => {
    const seen: AppError[] = []
    bus.on('app:error', (e) => seen.push(e as AppError))

    reportError(bus, { code: 'mcp.connect_failed', source: 'mcp', severity: 'warning', userMessage: 'MCP down' })

    expect(seen).toHaveLength(1)
    expect(seen[0]?.source).toBe('mcp')
    expect(seen[0]?.severity).toBe('warning')
    expect(seen[0]?.userMessage).toBe('MCP down')
  })

  it('normalizes non-Error caught values into technicalDetail', () => {
    const seen: AppError[] = []
    bus.on('app:error', (e) => seen.push(e as AppError))
    reportError(bus, { code: 'x', source: 's', userMessage: 'u', error: { weird: 1 } })
    expect(seen[0]?.technicalDetail).toContain('weird')
  })

  it('never throws even if a subscriber throws', () => {
    bus.on('app:error', () => {
      throw new Error('bad subscriber')
    })
    // EventBus isolates subscriber throws; reportError must complete + return.
    expect(() => reportError(bus, { code: 'x', source: 's', userMessage: 'u' })).not.toThrow()
  })
})

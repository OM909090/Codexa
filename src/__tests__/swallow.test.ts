import { beforeEach, describe, expect, it } from 'vitest'
import { setLogSink, type LogLevel } from '@shared/logger'
import { resetSwallowCounts, swallow, swallowCounts, swallowTotal } from '@shared/swallow'

/**
 * Wave 2.6 — `swallow()` is the ONLY sanctioned way to discard a rejection.
 *
 * These tests pin the two properties that make it worth adopting over
 * `.catch(() => undefined)`: the failure reaches the log sink, and it is
 * COUNTED so "we silently drop N of these" becomes a readable number. Plus the
 * property that matters most in a catch block: it can never itself throw.
 */

interface Line {
  level: LogLevel
  scope: string
  text: string
}

function capture(): { lines: Line[]; detach: () => void } {
  const lines: Line[] = []
  setLogSink((level, scope, args) => {
    lines.push({ level, scope, text: args.map((a) => String(a)).join(' ') })
  })
  return { lines, detach: () => setLogSink(null) }
}

describe('swallow', () => {
  beforeEach(() => {
    resetSwallowCounts()
    setLogSink(null)
  })

  it('records the discarded rejection on the log sink with its context split into category.event', () => {
    const { lines, detach } = capture()
    swallow(new Error('boom'), 'mcp.reconnect_failed', { id: 'srv-1' })
    detach()

    expect(lines).toHaveLength(1)
    expect(lines[0]!.scope).toBe('event')
    expect(lines[0]!.text).toContain('mcp.reconnect_failed')
    expect(lines[0]!.text).toContain('id=srv-1')
    expect(lines[0]!.text).toContain('error=boom')
  })

  it('defaults to debug and honours an explicit level so a notable discard reaches the console', () => {
    const { lines, detach } = capture()
    swallow(new Error('a'), 'tool.rejected_after_timeout')
    swallow(new Error('b'), 'tool.rejected_after_timeout', undefined, 'warn')
    detach()

    expect(lines.map((l) => l.level)).toEqual(['debug', 'warn'])
  })

  it('counts per context so a high-frequency silent discard is visible as a number', () => {
    swallow(new Error('x'), 'a.one')
    swallow(new Error('x'), 'a.one')
    swallow(new Error('x'), 'a.one')
    swallow(new Error('y'), 'b.two')

    expect(swallowCounts()).toEqual([
      { ctx: 'a.one', count: 3 },
      { ctx: 'b.two', count: 1 }
    ])
    expect(swallowTotal()).toBe(4)
  })

  it('returns undefined so it drops straight into a .catch()', async () => {
    const result = await Promise.reject(new Error('nope')).catch((err) =>
      swallow(err, 'test.rejected')
    )
    expect(result).toBeUndefined()
    expect(swallowTotal()).toBe(1)
  })

  it('never throws — not on a non-Error value, a circular one, or a broken sink', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular

    setLogSink(() => {
      throw new Error('sink is broken')
    })

    // A swallow that threw would turn a benign discard into a crash on a path
    // that was already handling a failure.
    expect(() => swallow('a string', 'test.string')).not.toThrow()
    expect(() => swallow(undefined, 'test.undefined')).not.toThrow()
    expect(() => swallow(circular, 'test.circular')).not.toThrow()
    setLogSink(null)

    expect(swallowTotal()).toBe(3)
  })

  it('bounds the tracked-context map so a dynamic ctx cannot grow it forever', () => {
    for (let i = 0; i < 250; i++) swallow(new Error('x'), `dyn.ctx_${i}`)
    expect(swallowCounts().length).toBeLessThanOrEqual(200)
  })

  it('files a ctx with no dot under a generic swallowed event rather than dropping it', () => {
    const { lines, detach } = capture()
    swallow(new Error('boom'), 'nodot')
    detach()
    expect(lines[0]!.text).toContain('nodot.swallowed')
  })
})

import { describe, it, expect, afterEach } from 'vitest'
import { logEvent, setLogSink, type LogLevel } from '../shared/logger'

/**
 * Coverage for the Phase 3 structured trace helper. `logEvent` is the single
 * greppable event primitive routed through the shared console+file sink; it
 * MUST be secret-safe (an accidental token/key/password never persists) and
 * emit a stable, parseable one-line format. We capture emitted lines by
 * installing a temporary sink (the same seam the file logger uses).
 */

interface Captured {
  level: LogLevel
  scope: string
  line: string
}

function capture(): Captured[] {
  const lines: Captured[] = []
  setLogSink((level, scope, args) => {
    lines.push({ level, scope, line: args.map((a) => String(a)).join(' ') })
  })
  return lines
}

describe('logEvent (structured trace)', () => {
  afterEach(() => setLogSink(null))

  it('emits one greppable line "<category>.<event> key=val" under the event scope', () => {
    const lines = capture()
    logEvent('provider', 'request', { model: 'gpt-x', messages: 3, tools: 12 })
    expect(lines).toHaveLength(1)
    expect(lines[0]?.scope).toBe('event')
    expect(lines[0]?.line).toBe('provider.request model=gpt-x messages=3 tools=12')
  })

  it('defaults to debug level and honors an explicit level', () => {
    const lines = capture()
    logEvent('channel', 'health', { channel: 'telegram', status: 'connected' })
    logEvent('channel', 'health', { channel: 'telegram', status: 'disconnected' }, 'warn')
    expect(lines[0]?.level).toBe('debug')
    expect(lines[1]?.level).toBe('warn')
  })

  it('redacts secret-ish keys (camelCase, snake, kebab) without leaking the value', () => {
    const lines = capture()
    logEvent('provider', 'auth', {
      apiKey: 'sk-supersecret',
      botToken: '123:ABCDEF',
      accessToken: 'at-zzz',
      authorization: 'Bearer xyz',
      password: 'hunter2',
      session_key: 'sess-abc',
      cookie: 'sid=abc',
      model: 'gpt-x'
    })
    const line = lines[0]!.line
    // No secret value survives.
    for (const secret of ['sk-supersecret', '123:ABCDEF', 'at-zzz', 'Bearer xyz', 'hunter2', 'sess-abc', 'sid=abc']) {
      expect(line).not.toContain(secret)
    }
    // Every secret key is present but redacted.
    for (const key of ['apiKey', 'botToken', 'accessToken', 'authorization', 'password', 'session_key', 'cookie']) {
      expect(line).toContain(`${key}=[redacted]`)
    }
    // A benign field is untouched.
    expect(line).toContain('model=gpt-x')
  })

  it('preserves a plural token COUNT (metric, not a secret)', () => {
    const lines = capture()
    logEvent('usage', 'turn', { inputTokens: 1234, outputTokens: 56 })
    expect(lines[0]?.line).toBe('usage.turn inputTokens=1234 outputTokens=56')
  })

  it('truncates long values and collapses whitespace/newlines', () => {
    const lines = capture()
    logEvent('tool', 'end', { blob: 'x'.repeat(500), multi: 'a\nb\t c' })
    const line = lines[0]!.line
    expect(line).toContain(`blob=${'x'.repeat(200)}…`)
    expect(line).not.toContain('x'.repeat(201))
    expect(line).toContain('multi=a b c')
  })

  it('omits undefined fields but keeps null / false / 0', () => {
    const lines = capture()
    logEvent('x', 'y', { a: undefined, b: null, c: false, d: 0 })
    const line = lines[0]!.line
    expect(line).not.toMatch(/\ba=/)
    expect(line).toContain('b=null')
    expect(line).toContain('c=false')
    expect(line).toContain('d=0')
  })

  it('emits just the category.event when there are no fields', () => {
    const lines = capture()
    logEvent('renderer', 'route.change')
    expect(lines[0]?.line).toBe('renderer.route.change')
  })
})

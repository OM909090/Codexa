import { describe, it, expect } from 'vitest'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'

describe('ToolRegistry retry', () => {
  it('retries on transient errors up to the configured attempts', async () => {
    let calls = 0
    const reg = new ToolRegistry()
    reg.register({
      name: 'flaky',
      description: 'flaky',
      inputSchema: { type: 'object', properties: {} },
      retry: { attempts: 3, backoffMs: 1 },
      timeoutMs: 1000,
      async execute() {
        calls++
        if (calls < 3) throw new Error('ECONNRESET')
        return { text: 'ok' }
      }
    })
    const result = await reg.execute('flaky', {}, { signal: new AbortController().signal, projectRoot: '/' })
    expect(result.text).toBe('ok')
    expect(calls).toBe(3)
  })

  it('does not retry on non-transient errors', async () => {
    let calls = 0
    const reg = new ToolRegistry()
    reg.register({
      name: 'strict',
      description: 'strict',
      inputSchema: { type: 'object', properties: {} },
      retry: { attempts: 5, backoffMs: 1 },
      timeoutMs: 1000,
      async execute() {
        calls++
        throw new Error('permission denied')
      }
    })
    const result = await reg.execute('strict', {}, { signal: new AbortController().signal, projectRoot: '/' })
    expect(result.isError).toBe(true)
    expect(calls).toBe(1)
  })

  it('returns unknown-tool error without throwing', async () => {
    const reg = new ToolRegistry()
    const result = await reg.execute('does-not-exist', {}, { signal: new AbortController().signal, projectRoot: '/' })
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/unknown tool/)
  })

  it('returns cancelled on abort signal', async () => {
    const reg = new ToolRegistry()
    const ac = new AbortController()
    reg.register({
      name: 'slow',
      description: 'slow',
      inputSchema: { type: 'object', properties: {} },
      timeoutMs: 50,
      retry: { attempts: 3, backoffMs: 5 },
      async execute() {
        return new Promise((resolve) => setTimeout(() => resolve({ text: 'late' }), 200))
      }
    })
    ac.abort()
    const result = await reg.execute('slow', {}, { signal: ac.signal, projectRoot: '/' })
    expect(result.isError).toBe(true)
    expect(result.text).toBe('Cancelled.')
  })
})

import { describe, it, expect } from 'vitest'
import { createDesktopTools } from '../main/agent/tools/builtin/DesktopTools'
import { DesktopActionGuard } from '../main/system/task/desktopTask'
import type { IDesktopController, ToolResult } from '../main/contracts'

/**
 * P4 idempotency guard: a mutating action the agent RETRIES after an ambiguous
 * result must not double-fire. DesktopActionGuard is a TTL-based test-and-set
 * registry (pure, injected clock → deterministic expiry); desktop_guard wraps it
 * with PROCEED / BLOCKED / check / release semantics.
 */
const SIGNAL = new AbortController().signal

function controller(): IDesktopController {
  return {
    screenshot: async () => ({ dataUrl: 'data:image/png;base64,AAAA', width: 800, height: 600 }),
    click: async () => undefined,
    move: async () => undefined,
    drag: async () => undefined,
    mouseDown: async () => undefined,
    mouseUp: async () => undefined,
    cursorPosition: async () => ({ x: 0, y: 0 }),
    type: async () => undefined,
    key: async () => undefined,
    scroll: async () => undefined,
    wait: async () => undefined,
    listWindows: async () => '(none)',
    focusWindow: async () => false,
    activeWindow: async () => '(unknown)',
    elementSourceAvailable: () => false,
    elementTree: async () => ({ available: false, elements: [] })
  } as unknown as IDesktopController
}

const tool = (tools: ReturnType<typeof createDesktopTools>, name: string) => {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return (input: Record<string, unknown>): Promise<ToolResult> => t.run(input, SIGNAL)
}

describe('DesktopActionGuard', () => {
  it('reports first-time, then a duplicate within the TTL', () => {
    let now = 1000
    const g = new DesktopActionGuard(5000, () => now)
    expect(g.guard('a').firstTime).toBe(true)
    const dup = g.guard('a')
    expect(dup.firstTime).toBe(false)
    expect(dup.agoMs).toBe(0)
    now += 4999
    expect(g.guard('a').firstTime).toBe(false) // still inside the 5000ms window
  })

  it('lets the action run again once the TTL elapses', () => {
    let now = 1000
    const g = new DesktopActionGuard(5000, () => now)
    expect(g.guard('a').firstTime).toBe(true)
    now += 5000 // exactly at the boundary → expired (strict <)
    expect(g.guard('a').firstTime).toBe(true)
  })

  it('treats distinct keys independently', () => {
    const g = new DesktopActionGuard(5000, () => 1000)
    expect(g.guard('a').firstTime).toBe(true)
    expect(g.guard('b').firstTime).toBe(true)
  })

  it('release re-allows a key immediately', () => {
    const g = new DesktopActionGuard(5000, () => 1000)
    expect(g.guard('a').firstTime).toBe(true)
    expect(g.release('a')).toBe(true)
    expect(g.release('a')).toBe(false) // already gone
    expect(g.guard('a').firstTime).toBe(true)
  })

  it('check peeks without committing', () => {
    const g = new DesktopActionGuard(5000, () => 1000)
    expect(g.check('a').done).toBe(false)
    expect(g.check('a').done).toBe(false) // still not committed by a peek
    expect(g.guard('a').firstTime).toBe(true)
    expect(g.check('a').done).toBe(true)
  })
})

describe('desktop_guard tool', () => {
  it('returns PROCEED the first time and BLOCKED on a repeat', async () => {
    const tools = createDesktopTools(controller(), { actionGuard: new DesktopActionGuard(60_000, () => 1000) })
    const first = await tool(tools, 'desktop_guard')({ key: 'post:tweet:launch' })
    expect(first.text).toContain('PROCEED')
    const again = await tool(tools, 'desktop_guard')({ key: 'post:tweet:launch' })
    expect(again.text).toContain('BLOCKED')
  })

  it('check peeks without committing (a later guard is still first-time)', async () => {
    const tools = createDesktopTools(controller(), { actionGuard: new DesktopActionGuard(60_000, () => 1000) })
    const peek = await tool(tools, 'desktop_guard')({ key: 'send:msg:bob', mode: 'check' })
    expect(peek.text.toLowerCase()).toContain('has not been performed')
    const g = await tool(tools, 'desktop_guard')({ key: 'send:msg:bob' })
    expect(g.text).toContain('PROCEED')
  })

  it('release clears a key so it can be performed again', async () => {
    const tools = createDesktopTools(controller(), { actionGuard: new DesktopActionGuard(60_000, () => 1000) })
    await tool(tools, 'desktop_guard')({ key: 'pay:invoice:42' })
    const blocked = await tool(tools, 'desktop_guard')({ key: 'pay:invoice:42' })
    expect(blocked.text).toContain('BLOCKED')
    const released = await tool(tools, 'desktop_guard')({ key: 'pay:invoice:42', mode: 'release' })
    expect(released.text).toContain('Cleared')
    const proceed = await tool(tools, 'desktop_guard')({ key: 'pay:invoice:42' })
    expect(proceed.text).toContain('PROCEED')
  })

  it('errors when no key is given', async () => {
    const tools = createDesktopTools(controller())
    const res = await tool(tools, 'desktop_guard')({ key: '   ' })
    expect(res.isError).toBe(true)
  })
})

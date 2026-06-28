import { describe, expect, it } from 'vitest'
import { createBrowserTools } from '../main/agent/tools/builtin/BrowserTools'

describe('BrowserTools definitions', () => {
  it('exposes keyboard and scroll controls for browser automation parity', () => {
    const tools = createBrowserTools()
    const names = tools.map((tool) => tool.name)
    expect(names).toContain('browser_key')
    expect(names).toContain('browser_scroll')

    const browserKey = tools.find((tool) => tool.name === 'browser_key')
    expect(browserKey?.inputSchema.required).toContain('key')

    const browserScroll = tools.find((tool) => tool.name === 'browser_scroll')
    expect(browserScroll?.inputSchema.properties).toHaveProperty('deltaY')
    expect(browserScroll?.inputSchema.properties).toHaveProperty('selector')
  })
})
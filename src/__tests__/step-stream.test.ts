/**
 * Pure step-stream helpers for live agent-progress streaming to a chat:
 * humanizing tool calls into step lines and composing the running status text.
 */
import { describe, it, expect } from 'vitest'
import { summarizeToolCall, buildStreamStatus } from '../main/services/messaging/stepStream'

describe('summarizeToolCall', () => {
  it('humanizes common tools with their key argument', () => {
    expect(summarizeToolCall('read_file', { path: 'src/index.ts' })).toBe('Reading src/index.ts')
    expect(summarizeToolCall('read_file', { paths: ['a', 'b', 'c'] })).toBe('Reading 3 files')
    expect(summarizeToolCall('run_command', { command: 'npm test' })).toBe('Running: npm test')
    expect(summarizeToolCall('web_search', { query: 'latest node' })).toBe('Searching the web: "latest node"')
    expect(summarizeToolCall('create_pdf', { path: 'report.pdf' })).toBe('Creating PDF report.pdf')
  })

  it('prefixes browser/desktop/knowledge tool families and clips long args', () => {
    expect(summarizeToolCall('browser_click', {})).toBe('Browser: click')
    expect(summarizeToolCall('desktop_screenshot', {})).toBe('Desktop: screenshot')
    const long = summarizeToolCall('run_command', { command: 'x'.repeat(100) })
    expect(long.length).toBeLessThan(70)
    expect(long.endsWith('…')).toBe(true)
  })

  it('falls back to a spaced tool name for unknown tools', () => {
    expect(summarizeToolCall('some_new_tool', {})).toBe('some new tool')
  })
})

describe('buildStreamStatus', () => {
  it('renders a working header + bulleted steps', () => {
    const s = buildStreamStatus(['Reading a', 'Running: b'])
    expect(s).toContain('⚙️ Working…')
    expect(s).toContain('• Reading a')
    expect(s).toContain('• Running: b')
  })

  it('collapses older steps beyond maxLines into a "+N earlier" note', () => {
    const steps = Array.from({ length: 10 }, (_, i) => `step ${i}`)
    const s = buildStreamStatus(steps, { maxLines: 4 })
    expect(s).toContain('…(+6 earlier steps)')
    expect(s).toContain('• step 9')
    expect(s).not.toContain('• step 5')
  })

  it('flips the header to Done when the turn completes', () => {
    expect(buildStreamStatus(['x'], { done: true })).toContain('✅ Done')
  })
})

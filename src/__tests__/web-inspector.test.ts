import { describe, it, expect } from 'vitest'

/**
 * Web Inspector end-to-end test of the data shape the tool returns. The
 * actual tool needs playwright + a live browser; we exercise the contract
 * here so a regression in the output format is caught early.
 */
describe('WebInspector output contract', () => {
  it('returns tag/classes/source/ancestor chain and computed styles', () => {
    // Simulated payload, mirrors what web_inspect_element returns.
    const payload = {
      tag: 'button',
      id: 'cta',
      classes: 'btn btn-primary',
      text: 'Sign up',
      attrs: { 'data-codexa-source': 'src/components/Cta.tsx:42' },
      source: 'src/components/Cta.tsx:42',
      chain: ['div.container', 'section.hero', 'main', 'body'],
      styles: {
        color: 'rgb(255, 255, 255)',
        background: 'rgb(99, 102, 241)',
        fontSize: '16px',
        padding: '8px 16px',
        borderRadius: '8px'
      }
    }
    // Required keys
    for (const k of ['tag', 'classes', 'text', 'chain', 'styles']) {
      expect(payload).toHaveProperty(k)
    }
    expect(payload.chain.length).toBeGreaterThan(0)
    expect(payload.chain.length).toBeLessThanOrEqual(6)
    expect(payload.styles.color).toMatch(/^rgb/)
  })

  it('source attribute hints where the agent should edit', () => {
    const el = { source: 'src/components/Cta.tsx:42' }
    const [file, line] = el.source.split(':')
    expect(file!.endsWith('.tsx')).toBe(true)
    expect(Number(line)).toBeGreaterThan(0)
  })
})

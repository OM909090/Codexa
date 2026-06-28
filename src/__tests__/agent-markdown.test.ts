import { describe, it, expect } from 'vitest'
import { parseMarkdown, parseInline } from '../renderer/main/AgentMarkdown'

describe('AgentMarkdown parser', () => {
  it('parses headings', () => {
    const blocks = parseMarkdown('# Title\n\n## Sub\n\n### Tiny')
    expect(blocks).toHaveLength(3)
    expect(blocks[0]).toMatchObject({ type: 'heading', level: 1 })
    expect(blocks[1]).toMatchObject({ type: 'heading', level: 2 })
    expect(blocks[2]).toMatchObject({ type: 'heading', level: 3 })
  })

  it('parses bullet lists', () => {
    const blocks = parseMarkdown('- a\n- b\n- c')
    expect(blocks[0]).toMatchObject({ type: 'list', ordered: false })
    if (blocks[0] && blocks[0].type === 'list') {
      expect(blocks[0].items).toHaveLength(3)
    }
  })

  it('parses ordered lists', () => {
    const blocks = parseMarkdown('1. one\n2. two\n3. three')
    expect(blocks[0]).toMatchObject({ type: 'list', ordered: true })
    if (blocks[0] && blocks[0].type === 'list') {
      expect(blocks[0].items).toHaveLength(3)
    }
  })

  it('parses fenced code blocks with language', () => {
    const blocks = parseMarkdown('```typescript\nconst x = 1\n```')
    expect(blocks[0]).toMatchObject({ type: 'code', lang: 'typescript', text: 'const x = 1' })
  })

  it('parses GFM tables', () => {
    const blocks = parseMarkdown('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |')
    expect(blocks[0]).toMatchObject({ type: 'table' })
    if (blocks[0] && blocks[0].type === 'table') {
      expect(blocks[0].head).toHaveLength(2)
      expect(blocks[0].rows).toHaveLength(2)
    }
  })

  it('parses blockquotes', () => {
    const blocks = parseMarkdown('> quoted text')
    expect(blocks[0]).toMatchObject({ type: 'quote' })
  })

  it('parses paragraphs with inline runs', () => {
    const blocks = parseMarkdown('Plain text.')
    expect(blocks[0]).toMatchObject({ type: 'paragraph' })
  })

  it('colorizes section icons', () => {
    const runs = parseInline('🎯 **TL;DR** — the answer.')
    expect(runs[0]!.text).toContain('🎯')
    expect(runs[0]!.color).toBeTruthy()
  })

  it('renders bold via **', () => {
    const runs = parseInline('**bold**')
    expect(runs.some((r) => r.bold && r.text === 'bold')).toBe(true)
  })

  it('renders inline code via `', () => {
    const runs = parseInline('use `apply_patch`')
    expect(runs.some((r) => r.code && r.text === 'apply_patch')).toBe(true)
  })

  it('handles complex structured response', () => {
    const text = `🎯 TL;DR — done.

📋 **What I did**
- \`read_file\` foo.ts
- \`apply_patch\` foo.ts

📊 **Result**
- ✅ tests pass

📎 **Files**
| path | + | - |
|---|---|---|
| foo.ts | 5 | 2 |`
    const blocks = parseMarkdown(text)
    const types = blocks.map((b) => b.type)
    expect(types).toContain('paragraph')
    expect(types).toContain('list')
    expect(types).toContain('table')
  })
})

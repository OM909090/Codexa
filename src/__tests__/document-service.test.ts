/**
 * DocumentService + its pure helpers: Markdown→HTML conversion, document-kind
 * detection, binary-safe jailed writes, PDF creation (with a fake renderer),
 * DOCX create→read round-trip (real docx + mammoth), and batch document read.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { markdownToHtml, inlineFormat, escapeHtml, htmlDocument } from '../main/documents/markdown'
import { DocumentService, documentKind } from '../main/documents/DocumentService'

describe('markdownToHtml', () => {
  it('renders headings, bold, links, lists and fenced code, escaping HTML', () => {
    const html = markdownToHtml('# Title\n\nHello **world** and `code`.\n\n- a\n- b\n\n```\nx<y\n```')
    expect(html).toContain('<h1>Title</h1>')
    expect(html).toContain('<strong>world</strong>')
    expect(html).toContain('<code>code</code>')
    expect(html).toContain('<ul><li>a</li><li>b</li></ul>')
    expect(html).toContain('<pre><code>x&lt;y</code></pre>')
  })

  it('escapes injected HTML in prose (no live markup)', () => {
    expect(markdownToHtml('<script>alert(1)</script>')).toContain('&lt;script&gt;')
    expect(escapeHtml('a & b <c>')).toBe('a &amp; b &lt;c&gt;')
  })

  it('only linkifies safe schemes; drops javascript:', () => {
    expect(inlineFormat(escapeHtml('[ok](https://x.com)'))).toContain('<a href="https://x.com">ok</a>')
    const bad = inlineFormat(escapeHtml('[x](javascript:alert(1))'))
    expect(bad).not.toContain('<a')
  })

  it('wraps a full HTML document with a title', () => {
    const doc = htmlDocument('<p>hi</p>', 'My Report')
    expect(doc.startsWith('<!doctype html>')).toBe(true)
    expect(doc).toContain('<title>My Report</title>')
    expect(doc).toContain('<p>hi</p>')
  })
})

describe('documentKind', () => {
  it('classifies by extension', () => {
    expect(documentKind('a.pdf')).toBe('pdf')
    expect(documentKind('a.docx')).toBe('docx')
    expect(documentKind('a.md')).toBe('markdown')
    expect(documentKind('a.png')).toBe('image')
    expect(documentKind('a.html')).toBe('html')
    expect(documentKind('a.txt')).toBe('text')
    expect(documentKind('notes')).toBe('text')
  })
})

describe('DocumentService', () => {
  let root: string
  let svc: DocumentService
  let renderCalls: string[]

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-doc-test-'))
    renderCalls = []
    svc = new DocumentService({
      getRoot: () => root,
      // Fake PDF renderer: record the HTML, return deterministic bytes.
      renderPdf: async (html) => {
        renderCalls.push(html)
        return Buffer.from(`%PDF-1.7 fake ${html.length}`)
      }
    })
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined)
  })

  it('createPdf renders Markdown→HTML and writes the bytes', async () => {
    const res = await svc.createPdf('report.pdf', '# Hi\n\nBody **bold**.', { title: 'Report' })
    expect(res).toMatchObject({ path: 'report.pdf', kind: 'pdf' })
    expect(renderCalls[0]).toContain('<h1>Hi</h1>')
    expect(renderCalls[0]).toContain('<title>Report</title>')
    const bytes = await fs.readFile(path.join(root, 'report.pdf'))
    expect(bytes.toString('utf8')).toContain('%PDF-1.7 fake')
  })

  it('createDocx writes a real .docx (zip: starts with PK) that reads back', async () => {
    await svc.createDocx('notes.docx', '# Meeting\n\n- point one\n- point **two**')
    const bytes = await fs.readFile(path.join(root, 'notes.docx'))
    expect(bytes[0]).toBe(0x50) // 'P'
    expect(bytes[1]).toBe(0x4b) // 'K' → valid zip/docx
    const text = await svc.readDocument('notes.docx')
    expect(text).toContain('Meeting')
    expect(text).toContain('point one')
    expect(text).toContain('two')
  })

  it('readDocument decodes text files as UTF-8', async () => {
    await fs.writeFile(path.join(root, 'a.txt'), 'plain text here')
    expect(await svc.readDocument('a.txt')).toBe('plain text here')
  })

  it('readDocuments batches with per-file headers and inline errors', async () => {
    await fs.writeFile(path.join(root, 'a.txt'), 'AAA')
    await fs.writeFile(path.join(root, 'b.txt'), 'BBB')
    const out = await svc.readDocuments(['a.txt', 'b.txt', 'missing.txt'])
    expect(out).toContain('=== a.txt ===\nAAA')
    expect(out).toContain('=== b.txt ===\nBBB')
    expect(out).toContain('=== missing.txt ===\n[error:')
  })

  it('jails writes to the workspace root (rejects .. escape)', async () => {
    await expect(svc.createDocx('../escape.docx', 'x')).rejects.toThrow(/escape/i)
  })

  it('readAsDataUrl returns a base64 data URL with the right MIME', async () => {
    await fs.writeFile(path.join(root, 'a.txt'), 'hello')
    const res = await svc.readAsDataUrl('a.txt')
    expect(res?.kind).toBe('text')
    expect(res?.dataUrl.startsWith('data:text/plain;base64,')).toBe(true)
  })
})

describe('DocumentService — whiteboard document (.tldr) round-trip', () => {
  let root: string
  let svc: DocumentService

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-wb-test-'))
    svc = new DocumentService({ getRoot: () => root, renderPdf: async () => Buffer.from('x') })
  })
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  it('returns null when the workspace has no board yet', async () => {
    expect(await svc.readWhiteboard()).toBeNull()
  })

  it('persists and reads back a tldraw snapshot as whiteboard.tldr', async () => {
    const snapshot = JSON.stringify({ document: { shapes: [{ id: 'shape:1' }] }, schema: 1 })
    await svc.writeWhiteboard(snapshot)
    // Written to the fixed shared filename the canvas + MCP + file tools share.
    expect(await fs.readFile(path.join(root, 'whiteboard.tldr'), 'utf8')).toBe(snapshot)
    // And read back verbatim (not treated as an opaque binary).
    expect(await svc.readWhiteboard()).toBe(snapshot)
  })
})

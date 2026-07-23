/**
 * Document tools (create_pdf / create_docx / read_document / open_file): argument
 * handling, batch read, and that create/open reveal the file in the viewer.
 * Driven with a fake DocumentTooling — no Electron / real PDF renderer.
 */
import { describe, it, expect } from 'vitest'
import { createDocumentTools, type DocumentTooling } from '../main/agent/tools/builtin/DocumentTools'
import type { WrittenDoc } from '../main/documents/DocumentService'
import type { WorkspaceId } from '@shared/types'

const SIG = new AbortController().signal

function fakeDocs(over: Partial<DocumentTooling> = {}): DocumentTooling & { calls: string[] } {
  const calls: string[] = []
  const doc = (path: string, kind: WrittenDoc['kind']): WrittenDoc => ({ path, bytes: 42, kind })
  return {
    calls,
    async createPdf(rel) {
      calls.push(`pdf:${rel}`)
      return doc(rel, 'pdf')
    },
    async createDocx(rel) {
      calls.push(`docx:${rel}`)
      return doc(rel, 'docx')
    },
    async readDocument(rel) {
      calls.push(`read:${rel}`)
      return `TEXT(${rel})`
    },
    async readDocuments(paths) {
      calls.push(`batch:${paths.join(',')}`)
      return paths.map((p) => `=== ${p} ===\nTEXT(${p})`).join('\n\n')
    },
    fullAccessFor() {
      return false
    },
    ...over
  }
}

const tool = (tools: ReturnType<typeof createDocumentTools>, name: string) => {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

describe('create_pdf / create_docx', () => {
  it('create_pdf creates and reveals the file in the viewer with the workspace', async () => {
    const opened: Array<{ path: string; ws: WorkspaceId | undefined }> = []
    const docs = fakeDocs()
    const tools = createDocumentTools(docs, { openInViewer: (path, ws) => opened.push({ path, ws }) })
    const res = await tool(tools, 'create_pdf').run({ path: 'report.pdf', content: '# Hi', __workspace: 'assistant' }, SIG)
    expect(res.isError).toBeUndefined()
    expect(docs.calls).toContain('pdf:report.pdf')
    expect(opened).toEqual([{ path: 'report.pdf', ws: 'assistant' }])
  })

  it('create_docx requires path + content', async () => {
    const tools = createDocumentTools(fakeDocs())
    const res = await tool(tools, 'create_docx').run({ content: 'x' }, SIG)
    expect(res.isError).toBe(true)
  })

  it('create tools expose an approval reason naming the path', () => {
    const tools = createDocumentTools(fakeDocs())
    expect(tool(tools, 'create_pdf').approvalReason?.({ path: 'a.pdf' })).toMatch(/a\.pdf/)
    expect(tool(tools, 'create_docx').destructive).toBe(true)
  })
})

describe('read_document', () => {
  it('reads a single document', async () => {
    const docs = fakeDocs()
    const tools = createDocumentTools(docs)
    const res = await tool(tools, 'read_document').run({ path: 'a.pdf' }, SIG)
    expect(res.text).toBe('TEXT(a.pdf)')
    expect(docs.calls).toContain('read:a.pdf')
  })

  it('batch-reads multiple documents', async () => {
    const docs = fakeDocs()
    const tools = createDocumentTools(docs)
    const res = await tool(tools, 'read_document').run({ paths: ['a.pdf', 'b.docx'] }, SIG)
    expect(res.text).toContain('=== a.pdf ===')
    expect(res.text).toContain('=== b.docx ===')
    expect(docs.calls).toContain('batch:a.pdf,b.docx')
  })

  it('errors when neither path nor paths given, and is parallel-safe + non-destructive', async () => {
    const tools = createDocumentTools(fakeDocs())
    const rd = tool(tools, 'read_document')
    expect(rd.parallelSafe).toBe(true)
    expect(rd.destructive).toBe(false)
    const res = await rd.run({}, SIG)
    expect(res.isError).toBe(true)
  })
})

describe('open_file', () => {
  it('reveals the file in the viewer (non-destructive)', async () => {
    const opened: string[] = []
    const tools = createDocumentTools(fakeDocs(), { openInViewer: (p) => opened.push(p) })
    const of = tool(tools, 'open_file')
    expect(of.destructive).toBe(false)
    const res = await of.run({ path: 'x.pdf' }, SIG)
    expect(res.isError).toBeUndefined()
    expect(opened).toEqual(['x.pdf'])
  })
})

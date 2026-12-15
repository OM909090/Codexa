import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileTools } from '../main/agent/tools/builtin/FileTools'
import { PathValidator } from '../main/security/PathValidator'

/**
 * `read_file` TYPE CONVERSION. The bug this exists for: subagents were told
 * (by the tool description itself) to read every file as UTF-8 text, so an
 * image came back as binary garbage in context. The tool layer now converts
 * by CONTENT: images return as vision input, PDF/DOCX as extracted text, and
 * other binary is refused with the right tool named — never dumped raw.
 */
const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

describe('read_file — type conversion (image/PDF/binary)', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cdx-readconv-'))
    writeFileSync(join(root, 'pic.png'), PNG_1x1)
    // PNG bytes under a TEXT extension — magic bytes must win over the name.
    writeFileSync(join(root, 'disguised.txt'), PNG_1x1)
    writeFileSync(join(root, 'notes.txt'), 'hello\nworld\n')
    writeFileSync(join(root, 'fake.pdf'), '%PDF-1.4 ZZMARKERZZ not a real pdf at all')
    writeFileSync(
      join(root, 'clip.mp3'),
      Buffer.concat([Buffer.from('ID3'), Buffer.alloc(128, 0), Buffer.from([0xff, 0xfb, 0x90, 0x00])])
    )
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const tool = () => {
    const paths = new PathValidator()
    paths.grantRoot(root)
    return createFileTools(() => root, paths).find((t) => t.name === 'read_file')!
  }
  const run = (input: Record<string, unknown>) => tool().run(input, new AbortController().signal)

  it('returns an image as vision input, not binary text', async () => {
    const res = await run({ path: 'pic.png' })
    expect(res.isError).not.toBe(true)
    expect(res.images).toHaveLength(1)
    expect(res.images![0]).toMatch(/^data:image\/png;base64,/)
    expect(res.text).toContain('[image')
    expect(res.text).not.toContain('iVBORw0KGgo')
  })

  it('detects images by magic bytes even with a text extension', async () => {
    const res = await run({ path: 'disguised.txt' })
    expect(res.images).toHaveLength(1)
    expect(res.images![0]).toMatch(/^data:image\/png;base64,/)
  })

  it('still reads plain text files as text', async () => {
    const res = await run({ path: 'notes.txt' })
    expect(res.isError).not.toBe(true)
    expect(res.images).toBeUndefined()
    expect(res.text).toContain('hello')
  })

  it('never dumps a corrupt PDF raw — guidance or clean extraction only', async () => {
    const res = await run({ path: 'fake.pdf' })
    expect(res.text).not.toContain('ZZMARKERZZ')
  })

  it('refuses binary with the right tool named (transcribe_audio for audio)', async () => {
    const res = await run({ path: 'clip.mp3' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain('binary')
    expect(res.text).toContain('transcribe_audio')
  })

  it('batch read collects images alongside text parts', async () => {
    const res = await run({ paths: ['pic.png', 'notes.txt'] })
    expect(res.images).toHaveLength(1)
    expect(res.text).toContain('=== pic.png ===')
    expect(res.text).toContain('=== notes.txt ===')
    expect(res.text).toContain('hello')
  })
})

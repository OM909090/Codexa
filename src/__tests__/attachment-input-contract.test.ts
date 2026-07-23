import { describe, expect, it } from 'vitest'
import { prepareChatAttachments } from '../main/chat/AttachmentGateway'
import type { ChatAttachment } from '@shared/ipc'

function textPdfBase64(text: string): string {
  const escaped = text.replace(/([\\()])/g, '\\$1')
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`
  ]

  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (let index = 0; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`
  }
  const xref = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  pdf += offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf).toString('base64')
}

describe('attachment input gateway', () => {
  it('extracts PDF text locally instead of sending a provider-unsupported file block', async () => {
    const attachment = {
      name: 'requirements.pdf',
      mime: 'application/pdf',
      kind: 'file',
      dataUrl: `data:application/pdf;base64,${textPdfBase64('Gateway PDF content')}`
    } as unknown as ChatAttachment

    const prepared = await prepareChatAttachments([attachment])

    expect(prepared.images).toEqual([])
    expect(prepared.textFiles[0]?.name).toBe('requirements.pdf')
    expect(prepared.textFiles[0]?.text).toContain('Gateway PDF content')
  })
})

const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const asFile = (name: string, mime: string, base64: string): ChatAttachment =>
  ({ name, mime, kind: 'file', dataUrl: `data:${mime};base64,${base64}` }) as unknown as ChatAttachment

describe('attachment gateway — multi-format support', () => {
  it('accepts MULTIPLE images in one turn (kind:image)', async () => {
    const img = (n: string): ChatAttachment =>
      ({ name: n, mime: 'image/png', kind: 'image', dataUrl: `data:image/png;base64,${PNG_1x1}` }) as unknown as ChatAttachment
    const prepared = await prepareChatAttachments([img('a.png'), img('b.png')])
    expect(prepared.images).toHaveLength(2)
    expect(prepared.textFiles).toEqual([])
  })

  it('routes an image sent AS A FILE (kind:file, image/*) into the image channel', async () => {
    const prepared = await prepareChatAttachments([asFile('shot.png', 'image/png', PNG_1x1)])
    expect(prepared.images).toHaveLength(1)
    expect(prepared.textFiles).toEqual([])
  })

  it('inlines a text-like file (application/json) as text instead of rejecting it', async () => {
    const json = Buffer.from('{"hello":"world"}').toString('base64')
    const prepared = await prepareChatAttachments([asFile('data.json', 'application/json', json)])
    expect(prepared.images).toEqual([])
    expect(prepared.textFiles[0]?.name).toBe('data.json')
    expect(prepared.textFiles[0]?.text).toContain('hello')
  })

  it('flags unsupported media clearly and names EVERY offending file (aggregate, no partial send)', async () => {
    const audio = asFile('clip.mp3', 'audio/mpeg', Buffer.from('ID3audio').toString('base64'))
    const video = asFile('movie.mp4', 'video/mp4', Buffer.from('ftypmp4').toString('base64'))
    await expect(prepareChatAttachments([audio, video])).rejects.toThrowError(/clip\.mp3[\s\S]*movie\.mp4|movie\.mp4[\s\S]*clip\.mp3/)
  })
})

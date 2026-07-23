/**
 * Regression: the composer must decide HOW to read a staged file from its MIME
 * type / name — images and binaries (PDF, audio, stickers, any file) as base64
 * data URLs, and only genuine text as UTF-8 text. The old code read every
 * non-image via File.text(), corrupting PDFs/audio/binary and mislabeling them
 * kind:'text'. This pins the pure classifier that drives the fix.
 */
import { describe, it, expect } from 'vitest'
import { attachmentReadPlan } from '../renderer/main/lib/attachmentPlan'

describe('attachmentReadPlan', () => {
  it('classifies images as "image" (read as data URL)', () => {
    expect(attachmentReadPlan('image/png', 'a.png')).toBe('image')
    expect(attachmentReadPlan('image/jpeg', 'a.jpg')).toBe('image')
    expect(attachmentReadPlan('image/webp', 'sticker.webp')).toBe('image')
    expect(attachmentReadPlan('image/gif', 'a.gif')).toBe('image')
  })

  it('classifies genuine text/code as "text" (read as UTF-8 text)', () => {
    expect(attachmentReadPlan('text/plain', 'a.txt')).toBe('text')
    expect(attachmentReadPlan('text/markdown', 'README.md')).toBe('text')
    expect(attachmentReadPlan('application/json', 'data.json')).toBe('text')
    expect(attachmentReadPlan('application/xml', 'a.xml')).toBe('text')
  })

  it('classifies PDFs, audio, and other binaries as "file" (read as data URL)', () => {
    expect(attachmentReadPlan('application/pdf', 'doc.pdf')).toBe('file')
    expect(attachmentReadPlan('audio/mpeg', 'clip.mp3')).toBe('file')
    expect(attachmentReadPlan('audio/ogg', 'voice.ogg')).toBe('file')
    expect(attachmentReadPlan('video/mp4', 'movie.mp4')).toBe('file')
    expect(attachmentReadPlan('application/zip', 'bundle.zip')).toBe('file')
    expect(attachmentReadPlan('application/octet-stream', 'blob.bin')).toBe('file')
  })

  it('falls back to the file extension when the MIME type is missing', () => {
    expect(attachmentReadPlan('', 'doc.pdf')).toBe('file')
    expect(attachmentReadPlan('', 'notes.txt')).toBe('text')
    expect(attachmentReadPlan('', 'main.ts')).toBe('text')
    expect(attachmentReadPlan('', 'photo.png')).toBe('image')
    expect(attachmentReadPlan('', 'mystery')).toBe('file')
  })
})

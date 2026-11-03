/**
 * The media store — where the media an agent POSTS into a chat lives.
 *
 * Two things are pinned here:
 *   1. the BYTES decide the media type (a declared content-type is only a
 *      claim — a `.jpg` that is really an HTML error page must not be drawn as
 *      an image), and the saved file's EXTENSION must match the real type,
 *      because the renderer derives the kind from the extension;
 *   2. the store writes into the workspace's own folder and never outside it,
 *      and it refuses anything over the per-item size cap.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MediaStore, mediaKindForMime, sniffMime } from '../main/media/MediaStore'
import { PathValidator } from '../main/security/PathValidator'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)])
const GIF = Buffer.from('GIF89a........', 'latin1')
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(8)])

describe('sniffMime', () => {
  it('trusts the BYTES over the declared type', () => {
    expect(sniffMime(PNG, 'text/html')).toBe('image/png')
    expect(sniffMime(JPEG, 'application/octet-stream')).toBe('image/jpeg')
    expect(sniffMime(GIF, 'image/png')).toBe('image/gif')
    expect(sniffMime(MP4, 'application/octet-stream')).toBe('video/mp4')
  })

  it('falls back to the declared type when the bytes are unrecognised', () => {
    expect(sniffMime(Buffer.from('hello world'), 'text/plain')).toBe('text/plain')
    expect(sniffMime(Buffer.from('hello world'))).toBe('application/octet-stream')
  })
})

describe('mediaKindForMime', () => {
  it('maps the MIME to what the renderer draws', () => {
    expect(mediaKindForMime('image/png')).toBe('image')
    expect(mediaKindForMime('video/mp4')).toBe('video')
    expect(mediaKindForMime('audio/mpeg')).toBe('audio')
    expect(mediaKindForMime('application/pdf')).toBe('file')
  })
})

describe('MediaStore', () => {
  let root: string
  let store: MediaStore

  beforeEach(() => {
    // The realpath, because the path firewall resolves every granted root and
    // the temp dir can sit behind a symlink.
    root = realpathSync(mkdtempSync(join(tmpdir(), 'codexa-media-')))
    const ws = join(root, 'assistant')
    mkdirSync(ws, { recursive: true })
    const paths = new PathValidator()
    paths.grantRoot(root)
    store = new MediaStore({ dataDir: (w) => join(root, w), paths })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('writes the bytes into the workspace media folder and names the file after the real type', () => {
    const item = store.save('assistant', PNG, { name: 'photo.jpg', source: 'remote', url: 'https://x/photo.jpg' })
    expect(item.kind).toBe('image')
    expect(item.mime).toBe('image/png')
    // The extension follows the BYTES, not the name we were handed.
    expect(item.name.endsWith('.png')).toBe(true)
    expect(item.path.startsWith(join(root, 'assistant', 'media'))).toBe(true)
    expect(readFileSync(item.path).equals(PNG)).toBe(true)
    expect(item.source).toBe('remote')
    expect(item.url).toBe('https://x/photo.jpg')
    expect(item.size).toBe(PNG.length)
  })

  it('keeps the caption when one is given', () => {
    const item = store.save('assistant', PNG, { name: 'a.png', source: 'local', caption: 'the design' })
    expect(item.caption).toBe('the design')
  })

  it('refuses an empty file and one over the per-item cap', () => {
    expect(() => store.save('assistant', Buffer.alloc(0), { name: 'x.png', source: 'local' })).toThrow()
    const huge = Buffer.alloc(26 * 1024 * 1024, 1)
    expect(() => store.save('assistant', huge, { name: 'big.mp4', source: 'local' })).toThrow(/too large/i)
  })

  it('gives two different files with the same name different paths', () => {
    const a = store.save('assistant', PNG, { name: 'same.png', source: 'local' })
    const b = store.save('assistant', JPEG, { name: 'same.png', source: 'local' })
    expect(a.path).not.toBe(b.path)
  })
})

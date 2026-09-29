import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AttachmentStore, offloadMessageImages, rehydrateMessageImages } from '../main/chat/AttachmentStore'
import type { SessionMessage } from '@shared/ipc'

/**
 * Image persistence — the fix for uploaded images vanishing on reload.
 *
 * Root cause: a base64 image rode inline in the `messages.meta` JSON, whose
 * 256 KiB cap (clampMeta) dropped the WHOLE blob on write. These tests prove the
 * offload keeps meta tiny (so it survives the cap) and the image round-trips
 * back exactly on read.
 */
describe('AttachmentStore — image persistence', () => {
  let dir: string
  let store: AttachmentStore

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdx-att-'))
    store = new AttachmentStore(dir)
  })
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  const dataUrl = (mime: string, bytes: Buffer): string => `data:${mime};base64,${bytes.toString('base64')}`

  it('round-trips a data URL through put/get', () => {
    const url = dataUrl('image/png', Buffer.from('hello-png-bytes'))
    const ref = store.put(url)
    expect(ref).toMatch(/^[a-f0-9]{64}\.png$/)
    expect(store.get(ref!)).toBe(url)
  })

  it('is content-addressed (identical bytes ⇒ one ref)', () => {
    const url = dataUrl('image/jpeg', Buffer.from('same-bytes'))
    expect(store.put(url)).toBe(store.put(url))
  })

  it('rejects a traversal / malformed ref', () => {
    expect(store.get('../../etc/passwd')).toBeNull()
    expect(store.get('nope')).toBeNull()
    expect(store.get('')).toBeNull()
  })

  it('returns null for a non-data-URL input (caller keeps it inline)', () => {
    expect(store.put('https://example.com/x.png')).toBeNull()
    expect(store.put('')).toBeNull()
  })

  it('offloads a >256 KiB image out of meta so it survives the cap, and rehydrates it exactly', () => {
    const big = Buffer.alloc(400 * 1024, 7) // 400 KiB raw → ~547 KiB base64
    const url = dataUrl('image/png', big)
    const meta = JSON.stringify({ images: [url], source: 'voice-island' })
    expect(meta.length).toBeGreaterThan(256 * 1024) // clampMeta WOULD drop this

    const offloaded = offloadMessageImages(meta, store)!
    expect(offloaded.length).toBeLessThan(2 * 1024) // now tiny → survives
    const parsed = JSON.parse(offloaded) as { images?: unknown; imageRefs?: string[]; source?: string }
    expect(parsed.images).toBeUndefined()
    expect(parsed.imageRefs).toHaveLength(1)
    expect(parsed.source).toBe('voice-island') // unrelated meta preserved

    // Simulate the read path: MessageRepository maps meta.imageRefs → msg.imageRefs.
    const msg: SessionMessage = { role: 'user', content: 'see image', imageRefs: parsed.imageRefs }
    const hydrated = rehydrateMessageImages(msg, store)
    expect(hydrated.images).toEqual([url])
  })

  it('leaves meta unchanged when there are no images', () => {
    const meta = JSON.stringify({ reasoning: 'x' })
    expect(offloadMessageImages(meta, store)).toBe(meta)
    expect(offloadMessageImages(undefined, store)).toBeUndefined()
  })

  it('keeps a non-offloadable image inline rather than losing it', () => {
    const meta = JSON.stringify({ images: ['not-a-data-url'] })
    const out = offloadMessageImages(meta, store)!
    const parsed = JSON.parse(out) as { images?: string[] }
    expect(parsed.images).toEqual(['not-a-data-url'])
  })

  it('offloads multiple images and rehydrates all of them', () => {
    const a = dataUrl('image/png', Buffer.from('one'))
    const b = dataUrl('image/webp', Buffer.from('two'))
    const meta = offloadMessageImages(JSON.stringify({ images: [a, b] }), store)!
    const refs = (JSON.parse(meta) as { imageRefs: string[] }).imageRefs
    expect(refs).toHaveLength(2)
    const hydrated = rehydrateMessageImages({ role: 'user', content: '', imageRefs: refs }, store)
    expect(hydrated.images).toEqual([a, b])
  })
})

/**
 * Remote-image verification in normalizeImageUrl — the gateway must never hand
 * the provider an unverified remote URL (a non-image URL is a hard 400 that can
 * trip a cooldown). Remote http(s) images are FETCHED, SSRF-guarded, magic-byte
 * verified, and returned as a provider-safe data URL — or dropped.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { normalizeImageUrl } from '../main/provider/image'

// A minimal but valid PNG header (>=12 bytes so the magic-byte sniff succeeds).
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])

function mockFetch(opts: { ok?: boolean; ctype?: string; body?: Buffer; throws?: boolean }): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (opts.throws) throw new Error('network down')
      const body = opts.body ?? PNG
      return {
        ok: opts.ok ?? true,
        headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? (opts.ctype ?? 'image/png') : null) },
        arrayBuffer: async () => new Uint8Array(body).buffer
      }
    })
  )
}

describe('normalizeImageUrl — remote image verification', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('blocks SSRF hosts (loopback / private / link-local / cloud metadata) WITHOUT fetching', async () => {
    const spy = vi.fn()
    vi.stubGlobal('fetch', spy)
    expect(await normalizeImageUrl('http://localhost/x.png')).toBeNull()
    expect(await normalizeImageUrl('http://127.0.0.1/x.png')).toBeNull()
    expect(await normalizeImageUrl('http://169.254.169.254/latest/meta-data/')).toBeNull()
    expect(await normalizeImageUrl('http://192.168.1.10/x.png')).toBeNull()
    expect(await normalizeImageUrl('http://10.0.0.5/x.png')).toBeNull()
    expect(spy).not.toHaveBeenCalled()
  })

  it('verifies a valid remote PNG and returns it as a base64 data URL (never the raw URL)', async () => {
    mockFetch({ ok: true, ctype: 'image/png', body: PNG })
    const out = await normalizeImageUrl('https://cdn.example.com/a.png')
    expect(out).toMatch(/^data:image\/png;base64,/)
  })

  it('drops a non-image content-type (e.g. a Dribbble HTML page mistaken for an image)', async () => {
    mockFetch({ ok: true, ctype: 'text/html', body: Buffer.from('<!doctype html><html></html>') })
    expect(await normalizeImageUrl('https://dribbble.com/shots/123')).toBeNull()
  })

  it('drops bytes that are NOT a recognized image even if the content-type claims image/*', async () => {
    mockFetch({ ok: true, ctype: 'image/png', body: Buffer.from('this is definitely not a png file!!') })
    expect(await normalizeImageUrl('https://cdn.example.com/fake.png')).toBeNull()
  })

  it('drops on a non-OK response or a network error', async () => {
    mockFetch({ ok: false })
    expect(await normalizeImageUrl('https://cdn.example.com/missing.png')).toBeNull()
    mockFetch({ throws: true })
    expect(await normalizeImageUrl('https://cdn.example.com/err.png')).toBeNull()
  })

  it('still normalizes local data: URLs unchanged (PNG passthrough)', async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`
    const out = await normalizeImageUrl(dataUrl)
    expect(out).toMatch(/^data:image\/png;base64,/)
  })
})

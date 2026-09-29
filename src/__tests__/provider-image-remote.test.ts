/**
 * Remote-image verification in normalizeImageUrl — the gateway must never hand
 * the provider an unverified remote URL (a non-image URL is a hard 400 that can
 * trip a cooldown). Remote http(s) images are FETCHED, SSRF-guarded, magic-byte
 * verified, and returned as a provider-safe data URL — or dropped.
 *
 * TEST BOUNDARY: the transport now belongs to `safeFetchBinary`, so that is what
 * is stubbed here.
 *
 * It used to stub the GLOBAL `fetch` with a hand-rolled object
 * (`{ ok, headers: { get }, arrayBuffer }`). That shape is not a `Response`: no
 * `status`, no streaming `body`, no `url`. It passed only because the code under
 * test happened to touch exactly those three members — so the mock was pinning the
 * implementation, not the behaviour, and it hid the actual defect. The real code
 * called a BARE `fetch` with `redirect: 'follow'`, meaning the SSRF firewall was a
 * hostname STRING check that DNS rebinding walks straight through, and undici
 * followed redirects with no per-hop validation. A `Response`-shaped mock would not
 * have caught that either; moving the transport behind `safeFetchBinary` (which has
 * its own tests for pinning, per-hop validation and byte caps) is what closes it.
 *
 * What remains this module's job — and what these tests cover — is CONTENT
 * verification: the name-based pre-check, the content-type check, the magic-byte
 * sniff, and the promise that a raw URL is never forwarded.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'

// A minimal but valid PNG header (>=12 bytes so the magic-byte sniff succeeds).
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])

/** Calls recorded by the stubbed transport, so "did not fetch" is assertable. */
const fetchCalls: string[] = []

interface StubbedResponse {
  status: number
  finalUrl: string
  contentType: string
  buffer: Buffer
  truncated: boolean
  headers: Record<string, string>
}

let nextResponse: StubbedResponse | Error = {
  status: 200,
  finalUrl: 'https://cdn.example.com/a.png',
  contentType: 'image/png',
  buffer: PNG,
  truncated: false,
  headers: {}
}

vi.mock('../main/security/SafeFetch', async (importOriginal) => {
  // `isPrivateAddress` stays REAL — the SSRF name-check assertions below depend on
  // its actual behaviour, and stubbing it would make those tests vacuous.
  const actual = await importOriginal<typeof import('../main/security/SafeFetch')>()
  return {
    ...actual,
    safeFetchBinary: vi.fn(async (url: string) => {
      fetchCalls.push(url)
      if (nextResponse instanceof Error) throw nextResponse
      return nextResponse
    })
  }
})

const { normalizeImageUrl } = await import('../main/provider/image')

function respondWith(opts: { status?: number; ctype?: string; body?: Buffer; truncated?: boolean; throws?: boolean }): void {
  fetchCalls.length = 0
  if (opts.throws) {
    nextResponse = new Error('network down')
    return
  }
  nextResponse = {
    status: opts.status ?? 200,
    finalUrl: 'https://cdn.example.com/a.png',
    contentType: opts.ctype ?? 'image/png',
    buffer: opts.body ?? PNG,
    truncated: opts.truncated ?? false,
    headers: {}
  }
}

describe('normalizeImageUrl — remote image verification', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    fetchCalls.length = 0
  })

  it('blocks SSRF hosts (loopback / private / link-local / cloud metadata) WITHOUT fetching', async () => {
    respondWith({})
    expect(await normalizeImageUrl('http://localhost/x.png')).toBeNull()
    expect(await normalizeImageUrl('http://127.0.0.1/x.png')).toBeNull()
    expect(await normalizeImageUrl('http://169.254.169.254/latest/meta-data/')).toBeNull()
    expect(await normalizeImageUrl('http://192.168.1.10/x.png')).toBeNull()
    expect(await normalizeImageUrl('http://10.0.0.5/x.png')).toBeNull()
    // The name check runs BEFORE the transport, so no request is issued at all.
    expect(fetchCalls).toEqual([])
  })

  it('blocks the obfuscated IPv4 spellings an SSRF probe actually uses', async () => {
    respondWith({})
    for (const url of [
      'http://127.1/x.png',
      'http://2130706433/x.png',
      'http://0x7f000001/x.png',
      'http://[::ffff:169.254.169.254]/x.png',
      'http://0/x.png'
    ]) {
      expect(await normalizeImageUrl(url), url).toBeNull()
    }
    expect(fetchCalls).toEqual([])
  })

  it('verifies a valid remote PNG and returns it as a base64 data URL (never the raw URL)', async () => {
    respondWith({ ctype: 'image/png', body: PNG })
    const out = await normalizeImageUrl('https://cdn.example.com/a.png')
    expect(out).toMatch(/^data:image\/png;base64,/)
    // The promise that matters: the provider never receives the URL itself.
    expect(out).not.toContain('cdn.example.com')
  })

  it('routes the fetch through safeFetchBinary, not a bare fetch', async () => {
    // Pins the fix structurally: a future edit that reaches for `fetch` again
    // reintroduces the DNS-rebinding and unvalidated-redirect gaps.
    respondWith({})
    const bareFetch = vi.fn()
    vi.stubGlobal('fetch', bareFetch)
    await normalizeImageUrl('https://cdn.example.com/a.png')
    expect(fetchCalls).toEqual(['https://cdn.example.com/a.png'])
    expect(bareFetch).not.toHaveBeenCalled()
  })

  it('drops a non-image content-type (e.g. a Dribbble HTML page mistaken for an image)', async () => {
    respondWith({ ctype: 'text/html', body: Buffer.from('<!doctype html><html></html>') })
    expect(await normalizeImageUrl('https://dribbble.com/shots/123')).toBeNull()
  })

  it('drops bytes that are NOT a recognized image even if the content-type claims image/*', async () => {
    respondWith({ ctype: 'image/png', body: Buffer.from('this is definitely not a png file!!') })
    expect(await normalizeImageUrl('https://cdn.example.com/fake.png')).toBeNull()
  })

  it('drops a body the transport had to TRUNCATE at the byte cap', async () => {
    // A truncated image is a corrupt image; forwarding it is a provider 400.
    respondWith({ ctype: 'image/png', body: PNG, truncated: true })
    expect(await normalizeImageUrl('https://cdn.example.com/huge.png')).toBeNull()
  })

  it('drops on a non-2xx response or a network error', async () => {
    respondWith({ status: 404 })
    expect(await normalizeImageUrl('https://cdn.example.com/missing.png')).toBeNull()
    respondWith({ status: 500 })
    expect(await normalizeImageUrl('https://cdn.example.com/boom.png')).toBeNull()
    respondWith({ throws: true })
    expect(await normalizeImageUrl('https://cdn.example.com/err.png')).toBeNull()
  })

  it('still normalizes local data: URLs unchanged (PNG passthrough)', async () => {
    const dataUrl = `data:image/png;base64,${PNG.toString('base64')}`
    const out = await normalizeImageUrl(dataUrl)
    expect(out).toMatch(/^data:image\/png;base64,/)
  })
})

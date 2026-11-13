/**
 * web_extract — Crawl4AI backend (primary) + direct-fetch fallback.
 *
 * The Crawl4AI engine POSTs { urls, browser_config, crawler_config } to the
 * loopback /crawl endpoint and reads `fit_markdown` (Pruning-filtered,
 * boilerplate-free markdown). Any engine failure degrades to the legacy
 * direct-fetch + regex-strip path, so extraction never hard-depends on the
 * container. An SSRF-blocked target throws BEFORE the engine is contacted (and
 * is never retried via the fallback, which would block it identically).
 *
 * safeFetch is stubbed at the module boundary: the first matching call is the
 * engine POST (asserted structurally), the rest are page fetches.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { createWebSearchTools } from '../main/agent/tools/builtin/WebSearchTools'
import { defaultSettings } from '../shared/settings'
import { SafeFetchError } from '../main/security/SafeFetch'

vi.mock('../main/security/SafeFetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/security/SafeFetch')>()
  return {
    ...actual,
    safeFetch: vi.fn(),
    // Hermetic: never hit real DNS (sandboxes resolve public names to private
    // proxy addresses). Literal IPs and internal names still use the real guard.
    assertPublicHost: vi.fn(async (hostname: string) =>
      hostname.endsWith('example.com') ? null : actual.assertPublicHost(hostname)
    )
  }
})

const { safeFetch } = await import('../main/security/SafeFetch')
const mockFetch = vi.mocked(safeFetch)

const pageHtml = (body: string): string =>
  `<html><head><title>T</title></head><body><nav>menu</nav><article>${body}</article><footer>links</footer></body></html>`

const crawlResult = (markdown: unknown, statusCode = 200): string =>
  JSON.stringify({ results: [{ url: 'https://example.com/a', success: true, status_code: statusCode, markdown }] })

beforeEach(() => {
  mockFetch.mockReset()
})

function toolWith(fetchImpl: (url: string, opts?: Record<string, unknown>) => Promise<unknown>, search = defaultSettings().search) {
  mockFetch.mockImplementation(((url: string, opts?: Record<string, unknown>) => fetchImpl(url, opts)) as never)
  const [searchTool, extractTool] = createWebSearchTools(() => search)
  void searchTool
  return extractTool!
}

describe('web_extract via Crawl4AI', () => {
  it('prefers fit_markdown from the engine (boilerplate-pruned markdown)', async () => {
    const seen: { url: string; opts?: Record<string, unknown> }[] = []
    const tool = toolWith(async (url, opts) => {
      seen.push({ url, opts })
      if (url.endsWith('/crawl')) {
        return {
          status: 200,
          finalUrl: url,
          contentType: 'application/json',
          body: crawlResult({
            raw_markdown: '# Raw with nav/footer soup',
            fit_markdown: '# Clean article body'
          }),
          truncated: false
        }
      }
      throw new Error('fallback must not run when the engine succeeds')
    })

    const out = await tool.run({ urls: ['https://example.com/a'] }, new AbortController().signal)
    expect(out.isError).toBeFalsy()
    expect(out.text).toContain('# Clean article body')
    expect(out.text).not.toContain('nav/footer soup')

    // The engine POST carries the typed-config payload + JSON headers.
    const crawlCall = seen.find((s) => s.url.endsWith('/crawl'))
    expect(crawlCall).toBeDefined()
    expect(crawlCall?.opts?.['method']).toBe('POST')
    const headers = crawlCall?.opts?.['headers'] as Record<string, string>
    expect(headers['content-type']).toBe('application/json')
    const payload = JSON.parse(String(crawlCall?.opts?.['body']))
    expect(payload.urls).toEqual(['https://example.com/a'])
    expect(payload.crawler_config.type).toBe('CrawlerRunConfig')
    const mdGen = payload.crawler_config.params.markdown_generator
    expect(mdGen.params.content_filter.type).toBe('PruningContentFilterLXML')
    // Loopback-only SSRF exemption — the engine host and nothing else.
    expect(crawlCall?.opts?.['allowHosts']).toEqual(['localhost'])
  })

  it('falls back to direct fetch when the engine is down', async () => {
    const tool = toolWith(async (url) => {
      if (url.endsWith('/crawl')) throw new SafeFetchError('connection refused', 'network')
      return {
        status: 200,
        finalUrl: url,
        contentType: 'text/html',
        body: pageHtml('fallback body text'),
        truncated: false
      }
    })

    const out = await tool.run({ url: 'https://example.com/b' }, new AbortController().signal)
    expect(out.isError).toBeFalsy()
    expect(out.text).toContain('fallback body text')
  })

  it('falls back to direct fetch when the extractor is unconfigured', async () => {
    const search = { ...defaultSettings().search, extractEndpoint: '' }
    const tool = toolWith(async (url) => {
      expect(url.endsWith('/crawl')).toBe(false)
      return {
        status: 200,
        finalUrl: url,
        contentType: 'text/html',
        body: pageHtml('direct body'),
        truncated: false
      }
    }, search)

    const out = await tool.run({ url: 'https://example.com/c' }, new AbortController().signal)
    expect(out.isError).toBeFalsy()
    expect(out.text).toContain('direct body')
  })

  it('SSRF-blocked targets surface as blocked (never sent to the engine)', async () => {
    const seen: string[] = []
    const tool = toolWith(async (url) => {
      seen.push(url)
      if (url.endsWith('/crawl')) throw new Error('engine must not be contacted for a blocked target')
      throw new SafeFetchError('http://169.254.169.254 resolves to a private address (169.254.169.254)', 'ssrf')
    })

    const out = await tool.run({ url: 'http://169.254.169.254/latest/meta-data/' }, new AbortController().signal)
    expect(out.isError).toBe(true)
    expect(out.text).toContain('blocked:')
    expect(seen.some((u) => u.endsWith('/crawl'))).toBe(false)
  })

  it('sends the engine token as a bearer header when configured', async () => {
    const search = { ...defaultSettings().search, extractToken: 'tok-abc-123' }
    let authHeader: string | undefined
    const tool = toolWith(async (url, opts) => {
      if (url.endsWith('/crawl')) {
        authHeader = (opts?.['headers'] as Record<string, string>)?.authorization
        return { status: 200, finalUrl: url, contentType: 'application/json', body: crawlResult('token body'), truncated: false }
      }
      throw new Error('unreachable')
    }, search)

    const out = await tool.run({ url: 'https://example.com/t' }, new AbortController().signal)
    expect(out.isError).toBeFalsy()
    expect(authHeader).toBe('Bearer tok-abc-123')
  })

  it('uses raw_markdown when fit_markdown is absent', async () => {
    const tool = toolWith(async (url) => {
      if (url.endsWith('/crawl')) {
        return {
          status: 200,
          finalUrl: url,
          contentType: 'application/json',
          body: crawlResult({ raw_markdown: '# Raw only', fit_markdown: '' }),
          truncated: false
        }
      }
      throw new Error('unreachable')
    })

    const out = await tool.run({ url: 'https://example.com/r' }, new AbortController().signal)
    expect(out.text).toContain('# Raw only')
  })
})

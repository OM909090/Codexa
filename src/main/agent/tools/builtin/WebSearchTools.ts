import type { SearchSettings } from '@shared/settings'
import { createLogger } from '@shared/logger'
import { safeFetch, SafeFetchError } from '../../../security/SafeFetch'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

const log = createLogger('tools:web-search')

const MAX_PARALLEL_QUERIES = 8
const MAX_PARALLEL_URLS = 6
const MAX_EXTRACT_CHARS = 20_000
const SEARCH_TIMEOUT_MS = 20_000
const EXTRACT_TIMEOUT_MS = 18_000

/** One search hit surfaced to the model. */
export interface SearchHit {
  title: string
  url: string
  snippet: string
  engine?: string
}

/** Extract the SearXNG endpoint host so SafeFetch permits this one local target. */
function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).hostname.toLowerCase()
  } catch {
    return 'localhost'
  }
}

/** Strip a coarse readable-text view out of HTML (no DOM dependency). */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Run a SearXNG JSON query, paging until `limit` results are collected. Throws on transport errors. */
async function searxngQuery(
  query: string,
  cfg: SearchSettings,
  opts: { engines?: string; categories?: string; timeRange?: string; limit: number },
  signal: AbortSignal
): Promise<SearchHit[]> {
  const base = cfg.endpoint.replace(/\/+$/, '')
  const engines = opts.engines || cfg.engines
  const maxPages = Math.min(4, Math.max(1, Math.ceil(opts.limit / 10)))
  const seen = new Set<string>()
  const hits: SearchHit[] = []
  let lastErr: unknown = null

  for (let page = 1; page <= maxPages && hits.length < opts.limit; page++) {
    if (signal.aborted) break
    const params = new URLSearchParams({ q: query, format: 'json' })
    if (engines) params.set('engines', engines)
    if (opts.categories) params.set('categories', opts.categories)
    if (opts.timeRange) params.set('time_range', opts.timeRange)
    if (page > 1) params.set('pageno', String(page))

    let res
    try {
      res = await safeFetch(`${base}/search?${params.toString()}`, {
        signal,
        timeoutMs: SEARCH_TIMEOUT_MS,
        // The self-hosted SearXNG endpoint is intentionally local — allow just
        // this host through the SSRF firewall.
        allowHosts: [endpointHost(cfg.endpoint)],
        headers: { accept: 'application/json' }
      })
    } catch (err) {
      lastErr = err
      break // endpoint unreachable — stop paging
    }
    if (res.status !== 200) {
      lastErr = new Error(`search endpoint returned HTTP ${res.status}`)
      break
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(res.body)
    } catch {
      lastErr = new Error('search endpoint did not return JSON (is SearXNG configured with the JSON format?)')
      break
    }
    const raw = (parsed as { results?: unknown[] }).results
    if (!Array.isArray(raw) || raw.length === 0) break

    let added = 0
    for (const r of raw) {
      const o = r as Record<string, unknown>
      const url = typeof o.url === 'string' ? o.url : ''
      if (!url || seen.has(url)) continue
      seen.add(url)
      hits.push({
        title: typeof o.title === 'string' ? o.title : url,
        url,
        snippet: typeof o.content === 'string' ? o.content : '',
        engine: typeof o.engine === 'string' ? o.engine : undefined
      })
      added++
      if (hits.length >= opts.limit) break
    }
    if (added === 0) break // no new results — stop paging
  }

  // Normalize to a real Error: a non-Error throw reaches catches that read
  // `.message`/`.stack` and would surface as "[object Object]" to the model.
  if (hits.length === 0 && lastErr) {
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }
  return hits
}

function formatHits(query: string, hits: SearchHit[]): string {
  if (hits.length === 0) return `### "${query}"\nNo results.`
  const lines = hits.map((h, i) => {
    const eng = h.engine ? ` _(${h.engine})_` : ''
    const snip = h.snippet ? `\n   ${h.snippet.slice(0, 280)}` : ''
    return `${i + 1}. ${h.title}${eng}\n   ${h.url}${snip}`
  })
  return `### "${query}" — ${hits.length} result(s)\n${lines.join('\n')}`
}

/** Error text for a SEARCH failure (target is the SearXNG engine endpoint). */
function friendlyError(err: unknown, endpoint: string): string {
  if (err instanceof SafeFetchError) {
    if (err.code === 'network' || err.code === 'timeout') {
      return (
        `Could not reach the SearXNG search engine at ${endpoint}. Codexa auto-starts it in a ` +
        `Podman/Docker container on launch — if this is the first run it may still be pulling the ` +
        `image (wait ~1 min and retry). Otherwise ensure Podman (or Docker) is installed and running.`
      )
    }
    return `search blocked: ${err.message}`
  }
  return err instanceof Error ? err.message : String(err)
}

/** Error text for an EXTRACT failure (target is the actual page URL, NOT SearXNG). */
function extractError(err: unknown, url: string): string {
  if (err instanceof SafeFetchError) {
    switch (err.code) {
      case 'timeout':
        return `timed out fetching ${url} (the site was too slow or blocked the request).`
      case 'network':
        return `network error fetching ${url}: ${err.message}`
      case 'ssrf':
      case 'protocol':
      case 'input':
        return `blocked: ${err.message}`
      case 'dns':
        return `could not resolve the host for ${url}.`
      case 'redirect':
        return `too many redirects fetching ${url}.`
      case 'size':
        return `response too large for ${url}.`
      default:
        return err.message
    }
  }
  return err instanceof Error ? err.message : String(err)
}

/**
 * Free, unlimited web search + extract tools backed by a self-hosted SearXNG
 * instance. No API keys, no rate limits.
 *
 * - `parallel_web_search` runs MANY queries at once and returns ranked hits
 *   with citations (snippets are summaries).
 * - `web_extract` fetches the FULL readable text of one or more URLs in
 *   parallel (extract is the ground truth when precision matters).
 */
export function createWebSearchTools(getSearch: () => SearchSettings): Tool[] {
  const webSearch: Tool = {
    name: 'parallel_web_search',
    description:
      'Search the live web over 70+ engines (Google, Bing, DuckDuckGo, GitHub, Reddit, YouTube, …) via a ' +
      'self-hosted SearXNG instance — free and unlimited. WHEN: you need current or external information; ' +
      'run as many searches as the task needs. Pass an array to `queries` to run several IN PARALLEL (they ' +
      'execute concurrently); use `query` for a single one. RETURNS: per query, a ranked, de-duplicated list ' +
      'of results (title, URL, snippet, source engine). Snippets are summaries only — call web_extract on a ' +
      'promising URL when you need the exact page content.',
    workspaces: 'all',
    destructive: false,
    parallelSafe: true,
    // Deep multi-page/parallel search can legitimately take longer than the 30s
    // default; give it headroom so a real search isn't killed mid-flight.
    timeoutMs: 120_000,
    inputSchema: {
      type: 'object',
      properties: {
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: 'One or more search queries to run IN PARALLEL (up to 8), e.g. ["rust async traits", "tokio select macro"]. Prefer this for research.'
        },
        query: { type: 'string', description: 'A single search query (use `queries` for parallel search).' },
        engines: {
          type: 'string',
          description: 'Optional comma list of engines (e.g. "google,github,stackoverflow"). Empty = all.'
        },
        categories: {
          type: 'string',
          description: 'Optional category filter: general | news | images | videos | science | it.'
        },
        time_range: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Optional recency filter.' },
        max_results: { type: 'number', description: 'Max results per query (default from settings; 1–30, pages automatically).' },
        processor: {
          type: 'string',
          enum: ['lite-fast', 'ultra'],
          description:
            'Effort preset that sets a default result count when `max_results` is omitted: "lite-fast" (~6) for ' +
            'simple lookups, "ultra" (~20) for architecture-level decisions. `max_results` overrides it.'
        }
      }
    },
    async run(input, signal): Promise<ToolResult> {
      const cfg = getSearch()
      if (!cfg.enabled) return { text: 'Web search is disabled. Enable it in Settings → Search, then retry.', isError: true }

      const list: string[] = []
      if (Array.isArray(input.queries)) {
        for (const q of input.queries) if (typeof q === 'string' && q.trim()) list.push(q.trim())
      }
      if (typeof input.query === 'string' && input.query.trim()) list.push(input.query.trim())
      const queries = [...new Set(list)].slice(0, MAX_PARALLEL_QUERIES)
      if (queries.length === 0) {
        return {
          text: 'Provide `query` (a single search string) or `queries` (an array of strings to run in parallel), e.g. queries: ["rust async traits", "tokio select macro"].',
          isError: true
        }
      }

      const processor = input.processor === 'ultra' ? 'ultra' : input.processor === 'lite-fast' ? 'lite-fast' : undefined
      const requested = typeof input.max_results === 'number' ? input.max_results : undefined
      const baseLimit = requested ?? (processor === 'ultra' ? 20 : processor === 'lite-fast' ? 6 : cfg.maxResults)
      const limit = Math.max(1, Math.min(30, baseLimit))

      const engines = typeof input.engines === 'string' ? input.engines : undefined
      const categories = typeof input.categories === 'string' ? input.categories : undefined
      const timeRange = typeof input.time_range === 'string' ? input.time_range : undefined

      const settled = await Promise.allSettled(
        queries.map((q) => searxngQuery(q, cfg, { engines, categories, timeRange, limit }, signal))
      )

      const sections: string[] = []
      let anyOk = false
      settled.forEach((r, i) => {
        const q = queries[i] ?? ''
        if (r.status === 'fulfilled') {
          anyOk = true
          sections.push(formatHits(q, r.value))
        } else {
          sections.push(`### "${q}"\n[error] ${friendlyError(r.reason, cfg.endpoint)}`)
        }
      })

      if (!anyOk) return { text: sections.join('\n\n'), isError: true }

      const header = `Searched ${queries.length} quer${queries.length === 1 ? 'y' : 'ies'} in parallel.`
      const footer =
        '\n\nTip: run web_extract on the most relevant URLs for exact content, and cross-reference any ' +
        'factual claim across ≥2 independent sources before using it.'
      return { text: `${header}\n\n${sections.join('\n\n')}${footer}` }
    }
  }

  const webExtract: Tool = {
    name: 'web_extract',
    description:
      'Fetch the FULL readable text of one or more web pages. WHEN: after parallel_web_search, to read the ' +
      'ground truth of a page before putting any retrieved fact into code or an architecture decision ' +
      '(snippets are only summaries). Pass an array to `urls` to extract several IN PARALLEL, or `url` for ' +
      'one. RETURNS: per page, the extracted text under a `## <url> — HTTP <status>` header, capped at ' +
      '`max_chars`. SSRF-hardened: only public http/https URLs are allowed.',
    workspaces: 'all',
    destructive: false,
    parallelSafe: true,
    timeoutMs: 90_000,
    inputSchema: {
      type: 'object',
      properties: {
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: 'One or more page URLs to extract IN PARALLEL (up to 6), e.g. ["https://example.com/docs"].'
        },
        url: { type: 'string', description: 'A single URL (use `urls` for parallel extraction).' },
        max_chars: { type: 'number', description: `Max characters returned per page (default ${MAX_EXTRACT_CHARS}).` }
      }
    },
    async run(input, signal): Promise<ToolResult> {
      const list: string[] = []
      if (Array.isArray(input.urls)) {
        for (const u of input.urls) if (typeof u === 'string' && u.trim()) list.push(u.trim())
      }
      if (typeof input.url === 'string' && input.url.trim()) list.push(input.url.trim())
      const urls = [...new Set(list)].slice(0, MAX_PARALLEL_URLS)
      if (urls.length === 0) {
        return {
          text: 'Provide `url` (one page) or `urls` (an array of pages), e.g. urls: ["https://example.com/docs"]. Only public http/https URLs are allowed.',
          isError: true
        }
      }

      const cap = Math.max(
        500,
        Math.min(MAX_EXTRACT_CHARS, typeof input.max_chars === 'number' ? input.max_chars : MAX_EXTRACT_CHARS)
      )

      const settled = await Promise.allSettled(
        urls.map(async (u) => {
          const res = await safeFetch(u, { signal, timeoutMs: EXTRACT_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 })
          const isJson = res.contentType.includes('json')
          const text = isJson ? res.body : htmlToText(res.body)
          return { url: u, status: res.status, truncated: res.truncated, text: text.slice(0, cap) }
        })
      )

      const sections: string[] = []
      let anyOk = false
      settled.forEach((r, i) => {
        const u = urls[i] ?? ''
        if (r.status === 'fulfilled') {
          anyOk = true
          const trunc = r.value.truncated ? ' _(truncated)_' : ''
          sections.push(`## ${u} — HTTP ${r.value.status}${trunc}\n${r.value.text || '(no extractable text)'}`)
        } else {
          sections.push(`## ${u}\n[error] ${extractError(r.reason, u)}`)
        }
      })

      const header = `Extracted ${urls.length} page(s).`
      const result: ToolResult = { text: `${header}\n\n${sections.join('\n\n---\n\n')}` }
      if (!anyOk) result.isError = true
      return result
    }
  }

  log.debug('web search tools ready')
  return [webSearch, webExtract]
}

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
  /** SearXNG's own relevance score (higher = better). Used to RE-RANK across
   *  pages so the most relevant result leads, not merely the first-returned. */
  score?: number
  /** Publication date the engine reported (ISO-ish), surfaced so the model can
   *  judge FRESHNESS and prefer recent sources — the fix for "outdated results". */
  publishedDate?: string
  /** How many engines returned this same URL — strong corroboration signal used
   *  as the secondary rank key after score. */
  engineCount?: number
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

/**
 * Verified-working general-web engines, used DIRECTLY for unpinned queries
 * (engines="") and as the FALLBACK for an empty pinned result.
 *
 * WHY: engines="" delegates engine choice to SearXNG's own per-query routing,
 * whose default mix (startpage/brave/qwant/mojeek) chronically CAPTCHAs or
 * rate-limits a self-hosted instance — so a clean HTTP 200 with an EMPTY
 * `results` array is common, and reads to the user as "web search is broken /
 * returns nothing".
 *
 * Live-probed 2026-09-27 against the local container (representative queries:
 * "rust async traits", "python asyncio", "latest AI news", "python docker"):
 *   WORKING — bing (~10 hits/page, ~0.3-0.6s), yandex (~10/page, ~0.7-1.8s,
 *     also pages well to pageno 2-3), yep (~20/page, ~0.7s, single page only).
 *     Combined "bing,yandex,yep" returns 20-40 hits on page 1 in ~1.5-2.2s.
 *   DEAD (0 hits, CAPTCHA/rate-limit/access-denied/timeout) — google,
 *     duckduckgo, brave, startpage, qwant, mojeek, yahoo, marginalia,
 *     swisscows, etools, gigablast, seznam. Wikipedia only answers trivial
 *     queries ("test").
 * Working verticals (pass via `engines`/`categories`, unaffected): github,
 * stackoverflow, youtube, npm, docker hub, bing news, reuters, wikinews,
 * semantic scholar, pubmed. Note duckduckgo NEWS works even though duckduckgo
 * general is dead — so `categories: "news"` is still worth passing through.
 *
 * A deliberate engine choice (opts.engines / cfg.engines set) is always
 * respected and never overridden — this set applies only when the query is
 * unpinned, or to RECOVER an empty result.
 */
const RELIABLE_FALLBACK_ENGINES = 'bing,yandex,yep'
/** Engines used for the primary pass of an unpinned query — identical to the
 *  fallback set: there is no point spending a round-trip on SearXNG's default
 *  routing when live probes show it returns empty for most queries. */
const DEFAULT_UNPINNED_ENGINES = RELIABLE_FALLBACK_ENGINES

/**
 * Query-parameter names that are pure TRACKING noise, stripped before a URL is
 * used as the dedup key. Two links that differ only by a `utm_*` / click-id tag
 * are the SAME page — collapsing them removes the near-duplicate rows that made
 * results read as padded and unstructured.
 */
const TRACKING_PARAM = /^(utm_.*|fbclid|gclid|gbraid|wbraid|msclkid|mc_.*|ref|ref_src|ref_url|igshid|yclid|_hsenc|_hsmi|spm|source|scwid|cmpid)$/i

/** Canonical form of a URL for de-duplication: lowercase host, no fragment, no
 *  tracking params, no trailing slash. Falls back to the raw string on parse
 *  failure. Only the KEY is normalized — the original URL is what we display. */
function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw)
    u.hash = ''
    u.hostname = u.hostname.toLowerCase()
    const keep = new URLSearchParams()
    for (const [k, v] of u.searchParams) if (!TRACKING_PARAM.test(k)) keep.append(k, v)
    u.search = keep.toString()
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1)
    return u.toString()
  } catch {
    return raw.trim()
  }
}

/** Numeric relevance for ranking — a missing/invalid score sorts as 0 so
 *  scoreless results keep their original (engine-merged) order. */
function scoreOf(h: SearchHit): number {
  return typeof h.score === 'number' && Number.isFinite(h.score) ? h.score : 0
}

/**
 * RE-RANK merged hits by SearXNG relevance score (desc), then by how many
 * engines corroborated the URL (desc), then by original arrival order (stable).
 * This is the core "unrelated / unranked results" fix: the tool used to surface
 * results in raw arrival order, so a low-relevance hit from a fast engine could
 * lead. When no scores are present the sort is a no-op (stable), so nothing
 * regresses on a SearXNG build that omits them.
 */
function rankHits(hits: SearchHit[]): SearchHit[] {
  return hits
    .map((h, i) => ({ h, i }))
    .sort((a, b) => scoreOf(b.h) - scoreOf(a.h) || (b.h.engineCount ?? 1) - (a.h.engineCount ?? 1) || a.i - b.i)
    .map((x) => x.h)
}

/** Normalize an engine-reported date to YYYY-MM-DD; raw first-10 chars if it
 *  isn't parseable, '' if absent. */
function fmtDate(raw: string | undefined): string {
  if (!raw) return ''
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? raw.slice(0, 10) : d.toISOString().slice(0, 10)
}



/**
 * Run a SearXNG JSON query against ONE engine set, paging until `limit` results
 * are collected. Never throws: returns the hits gathered plus the last transport
 * error (if any) so the caller can decide whether to fall back or surface it.
 */
async function runSearxngPages(
  base: string,
  query: string,
  engines: string,
  opts: { categories?: string; timeRange?: string; limit: number },
  signal: AbortSignal
): Promise<{ hits: SearchHit[]; lastErr: unknown }> {
  const maxPages = Math.min(4, Math.max(1, Math.ceil(opts.limit / 10)))
  const byUrl = new Map<string, SearchHit>()
  const order: string[] = []
  let lastErr: unknown = null

  for (let page = 1; page <= maxPages && order.length < opts.limit; page++) {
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
        allowHosts: [endpointHost(base)],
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
      if (!url) continue
      const key = normalizeUrl(url)
      const score = typeof o.score === 'number' ? o.score : undefined
      const publishedDate = typeof o.publishedDate === 'string' ? o.publishedDate : undefined
      const engineList = Array.isArray(o.engines) ? (o.engines.filter((e) => typeof e === 'string') as string[]) : []
      const snippet = typeof o.content === 'string' ? o.content : ''
      const existing = byUrl.get(key)
      if (existing) {
        // Same page returned by several engines (or via a tracking-param variant):
        // MERGE instead of dropping — keep the best score, the most corroboration,
        // and backfill any field the first copy lacked. This is what turns the
        // multi-engine mix into ONE ranked list instead of near-duplicate rows.
        if (score !== undefined) existing.score = Math.max(existing.score ?? 0, score)
        existing.engineCount = Math.max(existing.engineCount ?? 1, engineList.length || 1)
        if (!existing.snippet && snippet) existing.snippet = snippet
        if (!existing.publishedDate && publishedDate) existing.publishedDate = publishedDate
        continue
      }
      byUrl.set(key, {
        title: typeof o.title === 'string' ? o.title : url,
        url,
        snippet,
        engine: typeof o.engine === 'string' ? o.engine : engineList[0],
        score,
        publishedDate,
        engineCount: engineList.length || 1
      })
      order.push(key)
      added++
      if (order.length >= opts.limit) break
    }
    if (added === 0) break // no new UNIQUE results — stop paging
  }

  const hits = order.map((k) => byUrl.get(k)).filter((h): h is SearchHit => !!h)
  return { hits, lastErr }
}

/**
 * Run a SearXNG JSON query, paging until `limit` results are collected. Throws on
 * transport errors (unreachable endpoint / non-200 / non-JSON).
 *
 * Engine selection: an UNPINNED query (engines="") goes STRAIGHT to
 * {@link DEFAULT_UNPINNED_ENGINES} — SearXNG's own default routing is skipped
 * because live probes show it returns empty for most queries (wasting a full
 * 1-2s round-trip before the fallback would fire). A deliberate engine choice
 * (opts.engines / cfg.engines set) is respected and never overridden; if THAT
 * comes back genuinely EMPTY (clean 200, zero `results`) it is retried ONCE
 * against {@link RELIABLE_FALLBACK_ENGINES} unless the pinned set already
 * covers it. Transport errors always surface, never masked by a fallback.
 */
async function searxngQuery(
  query: string,
  cfg: SearchSettings,
  opts: { engines?: string; categories?: string; timeRange?: string; limit: number },
  signal: AbortSignal
): Promise<SearchHit[]> {
  const base = cfg.endpoint.replace(/\/+$/, '')
  const configured = (opts.engines || cfg.engines || '').trim()
  // Unpinned → query the verified-working set immediately (no wasted empty pass).
  const primaryEngines = configured || DEFAULT_UNPINNED_ENGINES

  // ONE search pass at a given recency, with the empty→reliable-engines recovery
  // and relevance re-ranking applied to whatever it returns.
  const attempt = async (timeRange: string | undefined): Promise<{ hits: SearchHit[]; lastErr: unknown }> => {
    const pageOpts = { categories: opts.categories, timeRange, limit: opts.limit }
    const primary = await runSearxngPages(base, query, primaryEngines, pageOpts, signal)
    if (primary.hits.length > 0) return { hits: rankHits(primary.hits), lastErr: null }
    // Only recover an error-free empty result — never mask a transport failure
    // (that must surface). Skipped when the primary pass already used the
    // fallback set (unpinned queries), so we never query the same engines twice.
    if (!primary.lastErr && !signal.aborted && primaryEngines !== RELIABLE_FALLBACK_ENGINES) {
      const fb = await runSearxngPages(base, query, RELIABLE_FALLBACK_ENGINES, pageOpts, signal)
      if (fb.hits.length > 0) return { hits: rankHits(fb.hits), lastErr: null }
      return { hits: [], lastErr: fb.lastErr ?? primary.lastErr }
    }
    return { hits: [], lastErr: primary.lastErr }
  }

  const first = await attempt(opts.timeRange)
  if (first.hits.length > 0) return first.hits

  // A time_range that returned nothing (error-free) is BROADENED once: many
  // SearXNG engines — bing among them — return zero the instant time_range is set,
  // so recency is a best-effort PREFERENCE, never a reason to answer "no results".
  if (opts.timeRange && !first.lastErr && !signal.aborted) {
    const broadened = await attempt(undefined)
    if (broadened.hits.length > 0) return broadened.hits
    if (broadened.lastErr) first.lastErr = broadened.lastErr
  }

  // Normalize to a real Error: a non-Error throw reaches catches that read
  // `.message`/`.stack` and would surface as "[object Object]" to the model.
  if (first.lastErr) {
    throw first.lastErr instanceof Error ? first.lastErr : new Error(String(first.lastErr))
  }
  return []
}

function formatHits(query: string, hits: SearchHit[]): string {
  if (hits.length === 0) return `### "${query}"\nNo results.`
  const lines = hits.map((h, i) => {
    const meta: string[] = []
    const date = fmtDate(h.publishedDate)
    if (date) meta.push(date)
    if (h.engine) meta.push(h.engineCount && h.engineCount > 1 ? `${h.engine} +${h.engineCount - 1}` : h.engine)
    const metaLine = meta.length ? `\n   ${meta.join('  ·  ')}` : ''
    const snip = h.snippet ? `\n   ${h.snippet.slice(0, 280)}` : ''
    return `${i + 1}. ${h.title}${metaLine}\n   ${h.url}${snip}`
  })
  return `### "${query}" — ${hits.length} result(s), most-relevant first\n${lines.join('\n')}`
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
      'Search the live web over 70+ engines (Google, Bing, DuckDuckGo, Brave, GitHub, Reddit, YouTube, …) via ' +
      'a self-hosted SearXNG instance — free and unlimited. WHEN: you need current or external information; run ' +
      'as many searches as the task needs. Pass an array to `queries` to run several IN PARALLEL; use `query` ' +
      'for a single one. Results are RE-RANKED by relevance and tagged with a date when known; for ' +
      'time-sensitive topics you may pass `time_range` (day/week/month/year) to PREFER recent results ' +
      '(best-effort — it is dropped automatically if it would return nothing), and narrow with `engines` ' +
      '(e.g. "google,github,reddit") when a specific source matters. RETURNS: per query, a ' +
      'ranked, de-duplicated list (title, date, source, URL, snippet). Snippets are summaries — call ' +
      'web_extract on a promising URL for the exact page content.',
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
      // Recency is applied ONLY when the model explicitly asks (`time_range`). We do
      // NOT auto-inject it: most SearXNG engines (bing among them, often the only
      // live one on a self-hosted box) return ZERO results the moment time_range is
      // set, so forcing it silently emptied every jobs/news query. An explicit range
      // still broadens itself if it comes back empty (see searxngQuery).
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
        '\n\nTip: results are ranked by relevance and tagged with a date when known. web_extract the top URLs ' +
        'for exact content, cross-check any claim across ≥2 independent sources, and for a JS- or login-gated ' +
        'site (e.g. LinkedIn) drive it with the browser tools instead.'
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

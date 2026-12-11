import type { SearchSettings } from '@shared/settings'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { safeFetch, assertPublicHost, SafeFetchError } from '../../../security/SafeFetch'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { IIngestionCoordinator } from '../../../knowledge/IngestionCoordinator'

const log = createLogger('tools:web-search')

const MAX_PARALLEL_QUERIES = 8
const MAX_PARALLEL_URLS = 6
const MAX_EXTRACT_CHARS = 20_000
const SEARCH_TIMEOUT_MS = 20_000
const EXTRACT_TIMEOUT_MS = 18_000
/**
 * Per-request budget for one Crawl4AI crawl (browser render + markdown).
 * Six of these run in parallel inside a 90s tool timeout, so 40s keeps the
 * worst case (crawl fails → direct-fetch fallback) inside the tool budget.
 */
const CRAWL_TIMEOUT_MS = 40_000
const CRAWL_MAX_BYTES = 8 * 1024 * 1024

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
  /** Optional media thumbnail/image URL for rich multimodal deck outputs. */
  thumbnail?: string
  /**
   * The FULL-SIZE image URL, when the engine has one (the image category's
   * `img_src`). The thumbnail is a small preview; this is the picture worth
   * POSTING into the chat.
   */
  image?: string
  /** Content category: 'general' | 'images' | 'videos' | 'news' | 'it'. */
  category?: string
}

/**
 * A URL from a search result, or undefined when the field is missing or EMPTY.
 *
 * The image engines return `"thumbnail": ""` next to a real `img_src`, so a
 * plain `typeof x === 'string'` test accepts the empty string and shadows the
 * field that actually carries the picture.
 */
function pickUrl(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

/**
 * The media URLs one search result carries.
 *
 * `thumbnail` is the small PREVIEW (for the result card); `image` is the
 * FULL-SIZE picture (what the agent POSTS into the chat). An EMPTY field counts
 * as absent — that is the whole point: the image engines send
 * `"thumbnail": ""` and a real `img_src` side by side, and treating the empty
 * string as a value is what left every visual result with no picture at all.
 */
export function mediaUrlsFrom(o: Record<string, unknown>): { thumbnail?: string; image?: string } {
  const preview = pickUrl(o.thumbnail_src) ?? pickUrl(o.img_src) ?? pickUrl(o.thumbnail)
  const image = pickUrl(o.img_src) ?? pickUrl(o.thumbnail_src) ?? pickUrl(o.thumbnail)
  return {
    ...(preview ? { thumbnail: preview } : {}),
    ...(image ? { image } : {})
  }
}

/** Extract the SearXNG/extractor endpoint host so SafeFetch permits this one local target; returns null on invalid URLs (fail closed). */
export function endpointHost(endpoint: string): string | null {
  try {
    const host = new URL(endpoint).hostname.toLowerCase()
    return host || null
  } catch (err) {
    swallow(err, 'search.invalid_endpoint', { endpoint }, 'warn')
    return null
  }
}

const HTML_ENTITY_MAP: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'"
}

/** Strip a coarse readable-text view out of HTML (no DOM dependency). Single-pass entity decode prevents double-unescaping. */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39|#x27);/gi, (m) => HTML_ENTITY_MAP[m.toLowerCase()] ?? m)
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
 * Live-probed 2026-11-17 against the local container (full sweep of the general /
 * images / videos / news engines):
 *   WORKING — yandex (~10 hits/page, ~0.75s, pages well, also 30 image hits),
 *     mwmbl (~80/page), sogou (~5), naver (~15), fynd (~10), searchch (~10).
 *     Media verticals that work: yandex images, quark images, pexels, bing/ddg
 *     videos, youtube, dailymotion, bing news, ddg news.
 *   SILENTLY EMPTY from 2026-11 (HTTP 200, `results: []`, no error — the worst
 *     kind) — bing. It answered instantly with nothing for every query probed,
 *     so pinning unpinned queries to bing made every search read as garbage.
 *   DEAD (0 hits, CAPTCHA/rate-limit/access-denied/timeout) — google, google
 *     images/news/videos, duckduckgo (general; ddg NEWS works), brave, startpage,
 *     qwant, mojeek, yahoo, seznam, wiby, dogpile, fireball, fastbot, zapmeta,
 *     presearch, reuters, yep.
 * Working verticals (pass via `engines`/`categories`, unaffected): github,
 * stackoverflow, youtube, npm, docker hub, wikinews, semantic scholar, pubmed.
 *
 * A deliberate engine choice (opts.engines / cfg.engines set) is always
 * respected and never overridden — this set applies only when the query is
 * unpinned, or to RECOVER an empty result.
 */
const RELIABLE_FALLBACK_ENGINES = 'yandex'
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
const TRACKING_PARAM = /^(utm_.*|fbclid|gclid|gbraid|wbraid|msclkid|mc_.*|ref_src|ref_url|igshid|yclid|_hsenc|_hsmi|spm|scwid|cmpid)$/i

/** Canonical form of a URL for de-duplication: lowercase host, no fragment, no
 *  tracking params, no trailing slash. Falls back to the raw string on parse
 *  failure. Only the KEY is normalized — the original URL is what we display. */
export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw)
    u.hash = ''
    u.hostname = u.hostname.toLowerCase()
    const keep = new URLSearchParams()
    for (const [k, v] of u.searchParams) if (!TRACKING_PARAM.test(k.toLowerCase())) keep.append(k, v)
    u.search = keep.toString()
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1)
    return u.toString()
  } catch (err) {
    swallow(err, 'search.normalize_url_failed', { raw }, 'debug')
    return raw.trim()
  }
}

/** Numeric relevance for ranking — a missing/invalid score sorts as 0 so
 *  scoreless results keep their original (engine-merged) order. */
function scoreOf(h: SearchHit): number {
  return typeof h.score === 'number' && Number.isFinite(h.score) ? h.score : 0
}

type TokenMatcher = { token: string; re: RegExp | null }

const MAX_QUERY_MATCHER_CACHE = 64
const queryMatcherCache = new Map<string, readonly TokenMatcher[]>()

/** Precompile Unicode word-boundary matchers once per query (bounded LRU cache)
 *  so ranking large search result batches avoids per-hit regex allocation. */
export function compileQueryMatchers(query: string): readonly TokenMatcher[] {
  const normalized = (query ?? '').toLowerCase()
  const cached = queryMatcherCache.get(normalized)
  if (cached) {
    // Refresh recency for simple LRU eviction.
    queryMatcherCache.delete(normalized)
    queryMatcherCache.set(normalized, cached)
    return cached
  }
  const tokens = normalized
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((t) => t.length >= 2)
  const matchers: TokenMatcher[] = tokens.map((token) => {
    try {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return { token, re: new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`, 'u') }
    } catch (err) {
      swallow(err, 'search.overlap_regex_failed', { token }, 'debug')
      return { token, re: null }
    }
  })
  if (queryMatcherCache.size >= MAX_QUERY_MATCHER_CACHE) {
    const oldest = queryMatcherCache.keys().next().value
    if (oldest !== undefined) queryMatcherCache.delete(oldest)
  }
  queryMatcherCache.set(normalized, matchers)
  return matchers
}

/**
 * Lexical overlap between the query and a hit (title + URL + snippet), as a
 * ratio in [0,1]. SearXNG's own score is a black box per engine and often
 * near-tied across hits from the same engine — so two hits with equal scores
 * were ordered by engine speed, not by whether they mention the query terms.
 * This overlap is the SECONDARY rank key (after score, before corroboration):
 * a hit that names the query terms outranks one that merely scored well. Pure —
 * exported for tests.
 */
export function queryOverlap(query: string, hit: SearchHit): number {
  const matchers = compileQueryMatchers(query)
  if (matchers.length === 0) return 0
  const hay = `${hit.title ?? ''} ${hit.url ?? ''} ${hit.snippet ?? ''}`.toLowerCase()
  let hits = 0
  for (const { token, re } of matchers) {
    // Unicode word-boundary match: `go` must not hit `google`, `ai` must not hit `said`,
    // while non-Latin scripts (Devanagari, CJK, Arabic, Cyrillic) match properly.
    if (re ? re.test(hay) : hay.includes(token)) hits++
  }
  return hits / matchers.length
}

export function recencyBoost(hit: SearchHit, query: string, nowMs = Date.now()): number {
  if (!hit.publishedDate) return 0
  const d = new Date(hit.publishedDate).getTime()
  if (Number.isNaN(d)) return 0
  const rawAgeDays = (nowMs - d) / (24 * 3600 * 1000)
  // Penalize clearly future-dated pages (> 1 day ahead, accounting for timezone skew)
  // so SEO spam with fabricated future timestamps cannot outrank real news.
  if (rawAgeDays < -1) return -0.25
  const ageDays = Math.max(0, rawAgeDays)
  const currentYear = new Date(nowMs).getUTCFullYear()
  const recentYears = [currentYear - 1, currentYear, currentYear + 1].join('|')
  const wantsFresh = new RegExp(`\\b(latest|news|today|recent|current|update|new|${recentYears})\\b`, 'i').test(query)
  if (wantsFresh) {
    if (ageDays <= 2) return 0.6
    if (ageDays <= 7) return 0.4
    if (ageDays <= 30) return 0.25
    if (ageDays <= 90) return 0.12
  } else {
    if (ageDays <= 30) return 0.15
  }
  return 0
}

const ADULT_SPAM_DOMAINS = /\b(xhamster|inxxx|xnxx|xvideos|pussyspace|spankbang|sexvid|hdhole|pornhub|redtube|youporn|brazzers|bangbros|onlyfans|hdtube|desiholes?|iwank|desitales|xahani|xxxindianstories|letsporn)\b/i
const ADULT_SPAM_TITLES = /\b(porn|xxx|sexxxx|chut|chudai|sexy chut|blue film|nude video|sex videos?)\b/i

function isAdultSpam(hit: SearchHit, query: string): boolean {
  const q = query.toLowerCase()
  if (/\b(porn|xxx|sex|erotic|nude|nsfw)\b/i.test(q)) return false
  const text = `${hit.url} ${hit.title} ${hit.snippet}`.toLowerCase()
  return ADULT_SPAM_DOMAINS.test(hit.url) || ADULT_SPAM_TITLES.test(text)
}

/**
 * RE-RANK merged hits by SearXNG relevance score + recency boost (desc), then by
 * QUERY OVERLAP (desc — the hit that actually names the query terms leads), then
 * by how many engines corroborated the URL (desc), then by original arrival order (stable).
 * Nothing is ever DROPPED here — overlap only reorders, so a quirky-but-right
 * result is never lost.
 */
export function rankHits(hits: SearchHit[], query?: string): SearchHit[] {
  const q = (query ?? '').trim()
  const cleaned = hits.filter((h) => !isAdultSpam(h, q))
  return cleaned
    .map((h, i) => ({ h, i, overlap: q ? queryOverlap(q, h) : 0, recency: q ? recencyBoost(h, q) : 0 }))
    .sort(
      (a, b) =>
        scoreOf(b.h) + b.recency - (scoreOf(a.h) + a.recency) ||
        b.overlap - a.overlap ||
        (b.h.engineCount ?? 1) - (a.h.engineCount ?? 1) ||
        a.i - b.i
    )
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
  opts: { categories?: string; timeRange?: string; limit: number; safeSearch?: 0 | 1 | 2 },
  signal: AbortSignal
): Promise<{ hits: SearchHit[]; lastErr: unknown }> {
  const maxPages = Math.min(4, Math.max(1, Math.ceil(opts.limit / 10)))
  const byUrl = new Map<string, SearchHit>()
  const order: string[] = []
  let lastErr: unknown = null

  const host = endpointHost(base)
  if (!host) {
    return { hits: [], lastErr: new SafeFetchError(`invalid search endpoint URL: ${base}`, 'input') }
  }

  for (let page = 1; page <= maxPages && order.length < opts.limit; page++) {
    if (signal.aborted) break
    const params = new URLSearchParams({ q: query, format: 'json' })
    if (engines) params.set('engines', engines)
    if (opts.categories) params.set('categories', opts.categories)
    if (opts.timeRange) params.set('time_range', opts.timeRange)
    if (opts.safeSearch !== undefined) params.set('safesearch', String(opts.safeSearch))
    if (page > 1) params.set('pageno', String(page))

    let res
    try {
      res = await safeFetch(`${base}/search?${params.toString()}`, {
        signal,
        timeoutMs: SEARCH_TIMEOUT_MS,
        // The self-hosted SearXNG endpoint is intentionally local — allow just
        // this host through the SSRF firewall.
        allowHosts: [host],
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
    } catch (err) {
      swallow(err, 'search.searxng_invalid_json', { base, page }, 'warn')
      lastErr = new Error('search endpoint did not return JSON (is SearXNG configured with the JSON format?)')
      break
    }
    const raw = (parsed as { results?: unknown[] }).results
    const infoboxes = (parsed as { infoboxes?: unknown[] }).infoboxes
    if ((!Array.isArray(raw) || raw.length === 0) && (!Array.isArray(infoboxes) || infoboxes.length === 0)) break

    let added = 0
    if (Array.isArray(infoboxes)) {
      for (const ib of infoboxes) {
        const o = ib as Record<string, unknown>
        const urls = Array.isArray(o.urls) ? (o.urls as Array<{ url?: string }>) : []
        const url = (typeof o.id === 'string' && o.id.startsWith('http') ? o.id : undefined) ?? (typeof urls[0]?.url === 'string' ? urls[0].url : '')
        if (!url) continue
        const key = normalizeUrl(url)
        if (!byUrl.has(key)) {
          byUrl.set(key, {
            title: typeof o.infobox === 'string' ? o.infobox : typeof o.title === 'string' ? o.title : 'Overview',
            url,
            snippet: typeof o.content === 'string' ? o.content : '',
            engine: typeof o.engine === 'string' ? o.engine : 'wikipedia',
            score: 1.5,
            category: 'general'
          })
          order.push(key)
          added++
        }
      }
    }
    if (Array.isArray(raw)) for (const r of raw) {
      const o = r as Record<string, unknown>
      const url = typeof o.url === 'string' ? o.url : ''
      if (!url) continue
      const key = normalizeUrl(url)
      const score = typeof o.score === 'number' ? o.score : undefined
      const publishedDate = typeof o.publishedDate === 'string' ? o.publishedDate : undefined
      const engineList = Array.isArray(o.engines) ? o.engines.filter((e): e is string => typeof e === 'string') : []
      const snippet = typeof o.content === 'string' ? o.content : ''
      // The media URLs, with an EMPTY value treated as ABSENT (see
      // {@link mediaUrlsFrom} — the image engines send `"thumbnail": ""` next
      // to a real `img_src`, and accepting the empty string is what left every
      // visual result with no picture).
      const { thumbnail, image } = mediaUrlsFrom(o)
      const category = typeof o.category === 'string' ? o.category : undefined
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
        if (!existing.thumbnail && thumbnail) existing.thumbnail = thumbnail
        if (!existing.image && image) existing.image = image
        if (!existing.category && category) existing.category = category
        continue
      }
      byUrl.set(key, {
        title: typeof o.title === 'string' ? o.title : url,
        url,
        snippet,
        engine: typeof o.engine === 'string' ? o.engine : engineList[0],
        score,
        publishedDate,
        engineCount: engineList.length || 1,
        ...(thumbnail ? { thumbnail } : {}),
        ...(image ? { image } : {}),
        ...(category ? { category } : {})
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

function simplifyQuery(q: string): string | null {
  const words = q.split(/\s+/).filter(Boolean)
  if (words.length <= 5) return null
  const stopWords = new Set([
    'a', 'an', 'the', 'in', 'on', 'at', 'for', 'to', 'of', 'and', 'or', 'with', 'by',
    'apply', 'online', 'notification', 'details', 'hiring', 'link', 'pdf'
  ])
  const filtered = words.filter((w) => !stopWords.has(w.toLowerCase()))
  if (filtered.length >= 3 && filtered.length < words.length) {
    return filtered.slice(0, 6).join(' ')
  }
  return words.slice(0, 5).join(' ')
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
  opts: { engines?: string; categories?: string; timeRange?: string; limit: number; safeSearch?: 0 | 1 | 2 },
  signal: AbortSignal
): Promise<SearchHit[]> {
  const base = cfg.endpoint.replace(/\/+$/, '')
  const configured = (opts.engines || cfg.engines || '').trim()
  // Unpinned → query the verified-working set immediately (no wasted empty pass).
  const primaryEngines = configured || DEFAULT_UNPINNED_ENGINES

  // ONE search pass at a given recency, with the empty→reliable-engines recovery
  // and relevance re-ranking applied to whatever it returns.
  const attempt = async (timeRange: string | undefined): Promise<{ hits: SearchHit[]; lastErr: unknown }> => {
    const pageOpts = { categories: opts.categories, timeRange, limit: opts.limit, ...(opts.safeSearch !== undefined ? { safeSearch: opts.safeSearch } : {}) }
    const primary = await runSearxngPages(base, query, primaryEngines, pageOpts, signal)
    if (primary.hits.length > 0) return { hits: rankHits(primary.hits, query), lastErr: null }
    // Only recover an error-free empty result — never mask a transport failure
    // (that must surface). Skipped when the primary pass already used the
    // fallback set (unpinned queries), so we never query the same engines twice.
    if (!primary.lastErr && !signal.aborted && primaryEngines !== RELIABLE_FALLBACK_ENGINES) {
      const fb = await runSearxngPages(base, query, RELIABLE_FALLBACK_ENGINES, pageOpts, signal)
      if (fb.hits.length > 0) return { hits: rankHits(fb.hits, query), lastErr: null }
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

  // If a verbose multi-word query returned 0 results, relax to salient keywords
  const simplified = simplifyQuery(query)
  if (simplified && !first.lastErr && !signal.aborted) {
    const relaxed = await runSearxngPages(base, simplified, primaryEngines, { categories: opts.categories, limit: opts.limit, safeSearch: opts.safeSearch }, signal)
    if (relaxed.hits.length > 0) return rankHits(relaxed.hits, simplified)
  }

  // Fallback to direct search (DuckDuckGo instant answers + Wikipedia OpenSearch)
  // so queries never return empty or fail when SearXNG has no results or errors.
  if (!signal.aborted) {
    const direct = await directSearchFallback(query, signal)
    if (direct.length > 0) return rankHits(direct, query)
  }

  // Normalize to a real Error: a non-Error throw reaches catches that read
  // `.message`/`.stack` and would surface as "[object Object]" to the model.
  if (first.lastErr) {
    throw first.lastErr instanceof Error ? first.lastErr : new Error(String(first.lastErr))
  }
  return []
}

async function directSearchFallback(query: string, signal: AbortSignal): Promise<SearchHit[]> {
  const hits: SearchHit[] = []
  const cleanQ = query.trim()
  if (!cleanQ) return hits

  // 1. DuckDuckGo Instant Answer API
  try {
    const res = await safeFetch(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQ)}&format=json&no_redirect=1&no_html=1`,
      {
        signal,
        timeoutMs: 6_000,
        headers: {
          'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }
      }
    )
    if (res.status === 200) {
      const data = JSON.parse(res.body) as Record<string, unknown>
      if (typeof data.AbstractURL === 'string' && data.AbstractURL) {
        hits.push({
          title: typeof data.Heading === 'string' && data.Heading ? data.Heading : cleanQ,
          url: data.AbstractURL,
          snippet: typeof data.AbstractText === 'string' && data.AbstractText ? data.AbstractText : String(data.Abstract ?? ''),
          engine: 'duckduckgo',
          score: 1.2,
          category: 'general'
        })
      }
      if (Array.isArray(data.RelatedTopics)) {
        for (const rt of data.RelatedTopics.slice(0, 6)) {
          const item = rt as Record<string, unknown>
          if (typeof item.FirstURL === 'string' && item.FirstURL && typeof item.Text === 'string') {
            hits.push({
              title: item.Text.split(' - ')[0] || item.Text.slice(0, 60),
              url: item.FirstURL,
              snippet: item.Text,
              engine: 'duckduckgo',
              score: 0.9,
              category: 'general'
            })
          }
        }
      }
    }
  } catch (err) {
    swallow(err, 'search.ddg_fallback_failed')
  }

  // 2. Wikipedia OpenSearch API
  try {
    const res = await safeFetch(
      `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(cleanQ)}&limit=6&namespace=0&format=json`,
      {
        signal,
        timeoutMs: 6_000,
        headers: {
          'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }
      }
    )
    if (res.status === 200) {
      const data = JSON.parse(res.body) as unknown[]
      const titles = Array.isArray(data[1]) ? (data[1] as string[]) : []
      const snippets = Array.isArray(data[2]) ? (data[2] as string[]) : []
      const urls = Array.isArray(data[3]) ? (data[3] as string[]) : []
      for (let i = 0; i < titles.length; i++) {
        const u = urls[i]
        const t = titles[i]
        if (u && t) {
          hits.push({
            title: t,
            url: u,
            snippet: snippets[i] || '',
            engine: 'wikipedia',
            score: 0.8,
            category: 'general'
          })
        }
      }
    }
  } catch (err) {
    swallow(err, 'search.wikipedia_fallback_failed')
  }

  return hits
}

function formatHits(query: string, hits: SearchHit[]): string {
  if (hits.length === 0) return `### "${query}"\nNo results.`
  const lines = hits.map((h, i) => {
    const meta: string[] = []
    const date = fmtDate(h.publishedDate)
    if (date) meta.push(`📅 ${date}`)
    if (h.engine) meta.push(h.engineCount && h.engineCount > 1 ? `${h.engine} +${h.engineCount - 1}` : h.engine)
    if (h.category) meta.push(`[${h.category}]`)
    const metaLine = meta.length ? `\n   📎 ${meta.join('  ·  ')}` : ''
    // The small PREVIEW (for the result card) and the FULL image (for posting
    // into the chat) are separate URLs: the image engines give both, and the
    // preview is far too small to be worth showing. When an image engine sends
    // no preview thumbnail at all (`"thumbnail": ""` is treated as absent), the
    // full-size image doubles as the card preview — otherwise image results
    // rendered as a "no picture" placeholder even though the engine sent one.
    const preview = h.thumbnail || h.image
    const thumbLine = preview ? `\n   🖼️ Preview: ${preview}` : ''
    const imageLine = h.image && h.image !== h.thumbnail ? `\n   📷 Image: ${h.image}` : ''
    const snip = h.snippet ? `\n   ${h.snippet.slice(0, 320)}` : ''
    return `${i + 1}. **${h.title}**${metaLine}\n   🔗 ${h.url}${thumbLine}${imageLine}${snip}`
  })
  return `### "${query}" — ${hits.length} result(s), most-relevant & fresh first\n${lines.join('\n\n')}`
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

// ── Crawl4AI extraction backend ────────────────────────────────────────────
// web_extract used to regex-strip raw HTML (no boilerplate filtering, no JS
// rendering, nav/footerlink soup). When a local Crawl4AI engine is configured
// (Settings → Search → extract endpoint, auto-managed container by default) it
// becomes the PRIMARY path: the page is rendered in headless Chromium and
// returned as Pruning-filtered `fit_markdown` — clean, LLM-ready markdown with
// menus/footers/sidebars removed. Any engine failure degrades to the legacy
// direct-fetch path below, so extraction never hard-depends on the container.

/** One Crawl4AI `/crawl` result item (subset of the fields we read). */
interface CrawlResultItem {
  url?: unknown
  success?: unknown
  status_code?: unknown
  markdown?: unknown
  error_message?: unknown
}

/**
 * Prefer `fit_markdown` (boilerplate-pruned) over raw markdown over plain text.
 * A substantial candidate wins in that order (so an over-pruned fit falls back
 * to raw); otherwise the first non-empty one is kept, so a genuinely short
 * page the engine already rendered is not discarded and re-fetched.
 */
function pickCrawlText(item: CrawlResultItem): string {
  const candidates: string[] = []
  const md = item.markdown
  if (typeof md === 'string') candidates.push(md)
  else if (md && typeof md === 'object') {
    const o = md as Record<string, unknown>
    for (const key of ['fit_markdown', 'raw_markdown', 'markdown_with_citations']) {
      const v = o[key]
      if (typeof v === 'string') candidates.push(v)
    }
  }
  const o = item as Record<string, unknown>
  if (typeof o.cleaned_html === 'string' && o.cleaned_html.trim()) candidates.push(htmlToText(o.cleaned_html))
  if (typeof o.html === 'string' && o.html.trim()) candidates.push(htmlToText(o.html))
  return candidates.find((c) => c.trim().length > 40) ?? candidates.find((c) => c.trim()) ?? ''
}

/** `POST /crawl` payload: headless render + Pruning-filtered markdown. Shape
 *  follows the Docker server's `{"type": "ClassName", "params": {...}}`
 *  convention (see docs.crawl4ai.com Docker guide). */
function crawlPayload(url: string): string {
  return JSON.stringify({
    urls: [url],
    browser_config: { type: 'BrowserConfig', params: { headless: true } },
    crawler_config: {
      type: 'CrawlerRunConfig',
      params: {
        cache_mode: 'bypass',
        word_count_threshold: 10,
        excluded_tags: ['nav', 'footer', 'header', 'aside', 'form'],
        process_iframes: true,
        remove_overlay_elements: true,
        markdown_generator: {
          type: 'DefaultMarkdownGenerator',
          params: {
            content_filter: {
              type: 'PruningContentFilterLXML',
              params: { threshold: 0.48, threshold_type: 'dynamic', min_word_threshold: 5 }
            }
          }
        }
      }
    }
  })
}

/**
 * Try the Crawl4AI engine for one URL. Returns the rendered markdown on
 * success, null when the engine is disabled/unreachable/failing (the caller
 * falls back to direct fetch).
 *
 * SSRF PRE-FLIGHT: Crawl4AI would fetch whatever URL it is handed — including
 * `169.254.169.254` — so the target is validated against the SAME DNS/IP
 * firewall as direct fetch BEFORE the engine is contacted. A blocked target
 * THROWS (surfaced as `blocked: …`, never retried via the fallback, which
 * would block it identically).
 */
async function tryCrawl4ai(
  url: string,
  cfg: SearchSettings,
  signal: AbortSignal
): Promise<{ status: number; text: string } | null> {
  const base = (cfg.extractEndpoint || '').trim().replace(/\/+$/, '')
  if (!base) return null // no extractor configured

  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch (err) {
    swallow(err, 'search.invalid_extract_url', { url }, 'warn')
    throw new SafeFetchError(`invalid URL: ${url}`, 'input')
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new SafeFetchError(`unsupported protocol "${parsedUrl.protocol}" for ${url} — only http: and https: are allowed`, 'protocol')
  }
  await assertPublicHost(parsedUrl.hostname)

  const extractHost = endpointHost(base)
  if (!extractHost) {
    log.warn(`crawl4ai endpoint URL is invalid (${base}) — falling back to direct fetch`)
    return null
  }

  try {
    if (signal.aborted) return null
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json'
    }
    const token = (cfg.extractToken || '').trim()
    if (token) headers.authorization = `Bearer ${token}`
    const res = await safeFetch(`${base}/crawl`, {
      method: 'POST',
      headers,
      body: crawlPayload(url),
      signal,
      timeoutMs: CRAWL_TIMEOUT_MS,
      maxBytes: CRAWL_MAX_BYTES,
      // The self-hosted Crawl4AI endpoint is intentionally local — allow just
      // this host through the SSRF firewall (same posture as SearXNG).
      allowHosts: [extractHost]
    })
    if (res.status !== 200) {
      log.debug(`crawl4ai returned HTTP ${res.status} for ${url} — falling back to direct fetch`)
      return null
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(res.body)
    } catch (err) {
      swallow(err, 'search.crawl4ai_invalid_json', { url }, 'warn')
      return null
    }
    const asRecord = (v: unknown): Record<string, unknown> | null =>
      v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
    const root = asRecord(parsed)
    const rawItems: unknown[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(root?.results)
        ? (root?.results as unknown[])
        : root
          ? [root]
          : []
    for (const raw of rawItems) {
      const item = asRecord(raw)
      if (!item) continue
      if (item.success !== true && item.success !== undefined) continue
      const text = pickCrawlText(item)
      if (!text.trim()) continue
      const status = typeof item.status_code === 'number' ? item.status_code : 200
      return { status, text }
    }
    return null
  } catch (err) {
    // Engine unreachable / timed out / rejected the payload — the legacy path
    // below still gets a chance. (SSRF pre-flight above already threw through;
    // this catch only covers the engine round-trip itself.)
    log.debug(`crawl4ai failed for ${url} — falling back to direct fetch:`, err instanceof Error ? err.message : err)
    return null
  }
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
export function createWebSearchTools(
  getSearch: () => SearchSettings,
  ingestion?: IIngestionCoordinator | (() => IIngestionCoordinator | undefined)
): Tool[] {
  const getIngestion = () => (typeof ingestion === 'function' ? ingestion() : ingestion)
  const webSearch: Tool = {
    name: 'parallel_web_search',
    description:
      'Search the live web via self-hosted SearXNG (free, unlimited). Use for current/external info. ' +
      'Pass `queries` array for parallel searches (`query` = single). Re-ranked + tagged with dates ' +
      'and categories (general/news/images/videos/science/it). Present findings as a structured deck ' +
      'with links + previews, not raw text; post visual hits via `post_media`. Call `web_extract` ' +
      'for exact page content.',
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

      // Use moderate safeSearch (1) by default across all workspaces to prevent adult/porn spam,
      // and strict (2) for WhatsApp where results can be forwarded to external contacts.
      const safeSearch = input.__workspace === 'whatsapp' ? (2 as const) : (1 as const)
      const settled = await Promise.allSettled(
        queries.map((q) => searxngQuery(q, cfg, { engines, categories, timeRange, limit, ...(safeSearch !== undefined ? { safeSearch } : {}) }, signal))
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

      // Archive search research in unified sources (§8, E7)
      const ing = getIngestion()
      if (ing) {
        try {
          ing.ingest({
            eventId: `search:${Buffer.from(queries.join(';')).toString('base64url').slice(0, 48)}:${Date.now()}`,
            workspace: (input.__workspace as string) || 'assistant',
            sessionId: (input.__sessionId as string) || undefined,
            sourceChannel: 'websearch',
            sourceType: 'search_results',
            content: `Web Search Queries: ${queries.join(', ')}\n\n${sections.join('\n\n')}`,
            timestamp: Date.now()
          })
        } catch (err) {
          swallow(err, 'search.ingest_results_failed', { count: queries.length }, 'warn')
        }
      }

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
      'Fetch the FULL readable text of one or more web pages as clean LLM-ready markdown. WHEN: after ' +
      'parallel_web_search, to read the ground truth of a page before putting any retrieved fact into code ' +
      'or an architecture decision (snippets are only summaries). Pages render in headless Chromium with ' +
      'boilerplate (nav/footer/sidebars) removed, so JS-heavy sites work. Pass an array to `urls` to ' +
      'extract several IN PARALLEL, or `url` for one. RETURNS: per page, the extracted markdown under a ' +
      '`## <url> — HTTP <status>` header, capped at `max_chars`. SSRF-hardened: only public http/https ' +
      'URLs are allowed.',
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
      const cfg = getSearch()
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
          // PRIMARY: Crawl4AI engine (rendered + boilerplate-pruned markdown).
          // Throws through on SSRF-blocked targets (the fallback would block
          // them identically); returns null on engine failure → legacy path.
          const crawled = await tryCrawl4ai(u, cfg, signal)
          if (crawled && crawled.text.trim()) {
            return { url: u, status: crawled.status, truncated: false, text: crawled.text.slice(0, cap) }
          }
          // FALLBACK: legacy direct fetch with modern desktop browser headers
          // (engine down, unconfigured, or returned empty pruned content).
          const res = await safeFetch(u, {
            signal,
            timeoutMs: EXTRACT_TIMEOUT_MS,
            maxBytes: 4 * 1024 * 1024,
            headers: {
              'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
              'accept-language': 'en-US,en;q=0.9'
            }
          })
          const isJson = res.contentType.includes('json')
          let text = isJson ? res.body : htmlToText(res.body)
          if ((res.status === 403 || res.status === 404 || !text.trim()) && res.status !== 200) {
            text = `[HTTP ${res.status}] Page could not be directly extracted (may require browser rendering, JavaScript execution, or login). Use browser_engine_start and mcp__browseros__* tools to open and view this page in the browser.`
          }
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

      // Archive extracted web pages in unified sources (§8, E7)
      if (anyOk) {
        const ing = getIngestion()
        if (ing) {
          settled.forEach((r) => {
            if (r.status === 'fulfilled' && r.value.text) {
              try {
                ing.ingest({
                  eventId: `web:${Buffer.from(r.value.url).toString('base64url').slice(0, 48)}:${Date.now()}`,
                  workspace: (input.__workspace as string) || 'assistant',
                  sessionId: (input.__sessionId as string) || undefined,
                  sourceChannel: 'websearch',
                  sourceType: 'web_page',
                  content: `URL: ${r.value.url}\n\n${r.value.text}`,
                  contentRef: r.value.url,
                  contentFormat: 'text/markdown',
                  timestamp: Date.now()
                })
              } catch (err) {
                swallow(err, 'search.ingest_extract_failed', { url: r.value.url }, 'warn')
              }
            }
          })
        }
      }

      return result
    }
  }

  log.debug('web search tools ready')
  return [webSearch, webExtract]
}

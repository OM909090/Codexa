/**
 * Pure parsers that turn the web-search tools' inputs + markdown results into
 * structured data for the live web-search animation. Kept dependency-free and
 * defensive: the result text is produced by WebSearchTools.ts (formatHits /
 * web_extract), but a malformed/partial blob must never throw — it degrades to
 * empty structures so the UI still renders.
 */

/** One search hit (title + link) surfaced in the results panel. */
export interface WebHit {
  title: string
  url: string
}

/** Per-query result block parsed from a parallel_web_search result. */
export interface WebQueryResult {
  query: string
  /** Result count reported in the header, if present. */
  count?: number
  hits: WebHit[]
  /** Error text when this query failed. */
  error?: string
}

/** One extracted page parsed from a web_extract result. */
export interface WebExtractPage {
  url: string
  status?: number
  error?: string
}

/** Collect the real queries from a parallel_web_search tool input. */
export function webSearchQueries(input: Record<string, unknown> | undefined): string[] {
  const out: string[] = []
  const q = input?.queries
  if (Array.isArray(q)) for (const s of q) if (typeof s === 'string' && s.trim()) out.push(s.trim())
  if (typeof input?.query === 'string' && input.query.trim()) out.push(input.query.trim())
  return [...new Set(out)]
}

/** Collect the real URLs from a web_extract tool input. */
export function webExtractUrls(input: Record<string, unknown> | undefined): string[] {
  const out: string[] = []
  const u = input?.urls
  if (Array.isArray(u)) for (const s of u) if (typeof s === 'string' && s.trim()) out.push(s.trim())
  if (typeof input?.url === 'string' && input.url.trim()) out.push(input.url.trim())
  return [...new Set(out)]
}

/** Host of a URL (for compact citation chips), else the raw string. */
export function urlHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/**
 * Parse a parallel_web_search markdown result into per-query blocks. Matches the
 * shape emitted by WebSearchTools.formatHits:
 *   ### "<query>" — <n> result(s)
 *   1. <title> _(engine)_
 *      <url>
 *      <snippet>
 * plus the "No results." and "[error] …" variants.
 */
export function parseWebSearchResult(text: string | undefined): WebQueryResult[] {
  if (!text) return []
  const lines = text.split('\n')
  const blocks: WebQueryResult[] = []
  let cur: WebQueryResult | null = null

  const headerRe = /^###\s+"(.*?)"(?:\s+[—-]\s+(\d+)\s+result)?/
  const numberedRe = /^\s*\d+\.\s+(.*)$/

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    const header = headerRe.exec(line)
    if (header) {
      cur = { query: header[1] ?? '', hits: [] }
      if (header[2]) cur.count = Number(header[2])
      blocks.push(cur)
      continue
    }
    if (!cur) continue
    const trimmed = line.trim()
    if (trimmed.startsWith('[error]')) {
      cur.error = trimmed.replace(/^\[error]\s*/, '')
      continue
    }
    if (/^no results\.?$/i.test(trimmed)) {
      cur.count = 0
      continue
    }
    const numbered = numberedRe.exec(line)
    if (numbered) {
      // Strip a trailing " _(engine)_" annotation from the title.
      const title = (numbered[1] ?? '').replace(/\s*_\(.*?\)_\s*$/, '').trim()
      cur.hits.push({ title, url: '' })
      continue
    }
    // A bare URL line pairs onto the most recent hit lacking one.
    if (/^https?:\/\//i.test(trimmed)) {
      const last = cur.hits[cur.hits.length - 1]
      if (last && !last.url) last.url = trimmed
    }
  }
  return blocks
}

/**
 * Parse a web_extract markdown result into per-page blocks. Matches:
 *   ## <url> — HTTP <status>
 *   ## <url>\n[error] …
 */
export function parseWebExtractResult(text: string | undefined): WebExtractPage[] {
  if (!text) return []
  const lines = text.split('\n')
  const pages: WebExtractPage[] = []
  let cur: WebExtractPage | null = null

  const headerRe = /^##\s+(\S+)(?:\s+[—-]\s+HTTP\s+(\d+))?/i

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    const header = headerRe.exec(line)
    if (header) {
      cur = { url: header[1] ?? '' }
      if (header[2]) cur.status = Number(header[2])
      pages.push(cur)
      continue
    }
    if (cur && line.trim().startsWith('[error]')) {
      cur.error = line.trim().replace(/^\[error]\s*/, '')
    }
  }
  return pages
}

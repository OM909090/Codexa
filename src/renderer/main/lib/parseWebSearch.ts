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
  /** Thumbnail image URL the engine reported (the small preview for the card). */
  thumbnail?: string
  /** The FULL-SIZE image URL, when the engine has one — what the agent posts. */
  image?: string
  /** Publication date the engine reported, as it appeared in the result. */
  date?: string
  /** The result's snippet text. */
  snippet?: string
  /** The category the engine tagged this hit with (`images`, `videos`, `news`, `general`…), read off the 📎 meta line. */
  category?: string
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
 *   1. **<title>**
 *      📅 <date>  ·  <engine>  ·  [<category>]
 *      🔗 <url>
 *      🖼️ Thumbnail: <url>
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
  const linkRe = /🔗\s*(https?:\/\/\S+)/i
  // The small preview for the card. The old wording ("Thumbnail:") is still
  // accepted so a transcript written before the change still renders.
  const thumbRe = /(?:Preview|Thumbnail):\s*(https?:\/\/\S+)/i
  // The FULL-SIZE image — what the agent posts into the chat.
  const imageRe = /📷\s*Image:\s*(https?:\/\/\S+)/i
  const dateRe = /📅\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/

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
      // The title is emitted as `**Bold**` — strip the markdown markers so the
      // card shows the title, not the asterisks.
      const title = (numbered[1] ?? '')
        .replace(/\s*_\(.*?\)_\s*$/, '')
        .replace(/^\*\*(.*)\*\*$/, '$1')
        .trim()
      cur.hits.push({ title, url: '' })
      continue
    }
    const last = cur.hits[cur.hits.length - 1]
    if (!last) continue
    // The link line — `🔗 https://…` (the tool's own format). The parser used
    // to accept only a line that STARTED with `http`, so every hit came back
    // with an EMPTY url and the results panel rendered dead, plain text.
    const link = linkRe.exec(trimmed)
    if (link) {
      last.url = link[1] ?? ''
      continue
    }
    // The preview line — `🖼️ Preview: https://…`.
    const thumb = thumbRe.exec(trimmed)
    if (thumb) {
      last.thumbnail = thumb[1] ?? ''
      continue
    }
    // The full-image line — `📷 Image: https://…`.
    const image = imageRe.exec(trimmed)
    if (image) {
      last.image = image[1] ?? ''
      continue
    }
    // The meta line — `📎 2026-09-27 · bing · [images]` — carries the date,
    // the engine and the CATEGORY. It used to be mistaken for the SNIPPET (a
    // result with no date had nothing else to fall through to), so the card
    // showed "bing images · [images]" where the description should be.
    if (trimmed.startsWith('📎')) {
      const date = dateRe.exec(trimmed)
      if (date) last.date = date[1] ?? ''
      const cat = /\[([a-z][a-z0-9_ -]{0,20})\]/.exec(trimmed)
      if (cat) last.category = cat[1] ?? ''
      continue
    }
    // Anything else on its own line under a hit is its snippet.
    if (!last.snippet && trimmed && !/^https?:\/\//i.test(trimmed)) {
      last.snippet = trimmed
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

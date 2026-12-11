import { memo, useEffect, useState } from 'react'
import { Globe, Search, Check, AlertTriangle, ChevronDown, FileText, ImageOff, Play } from 'lucide-react'
import { sanitizeHref } from '@shared/href'
import { codexa } from '../lib/api'
import type { TimelineItem } from '../hooks/useAgentStream'
import {
  webSearchQueries,
  webExtractUrls,
  parseWebSearchResult,
  parseWebExtractResult,
  urlHost,
  type WebQueryResult,
  type WebExtractPage
} from '../lib/parseWebSearch'
import './WebSearchActivity.css'

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>

/**
 * A search-result URL that is safe to put in an `href`, or null.
 *
 * These URLs arrive in a THIRD-PARTY search engine's response body and were
 * previously rendered verbatim. In Electron a `javascript:` href executes inside
 * the page that owns the `window.codexa` bridge, so a poisoned or compromised
 * search backend could reach the IPC surface through a result the user clicks.
 * `title` keeps the original string visible either way, so a stripped link is
 * diagnosable rather than mysterious.
 */
function safeHitHref(url: string | undefined): string | null {
  return url ? sanitizeHref(url) : null
}

/** Ephemeral status lines cycled while the tool runs (motion, not fake data —
 *  the real queries/URLs are listed alongside). */
const SEARCH_STEPS = ['Querying 70+ engines', 'Visiting sources', 'Ranking results', 'Extracting snippets']
const EXTRACT_STEPS = ['Fetching pages', 'Reading content', 'Extracting the main text', 'Summarizing']

/** Multi-ring colored spinner (adapted from the kokonutui AI loading state). */
function SearchSpinner() {
  return (
    <span className="cdx-websearch__spinner" aria-hidden="true">
      <svg viewBox="0 0 48 48" width="20" height="20" fill="none" strokeWidth="4" strokeLinecap="round">
        <g className="cdx-ws-spin">
          <circle cx="24" cy="24" r="18" stroke="#FF2E7E" strokeDasharray="34 100" />
          <circle cx="24" cy="24" r="12" stroke="#00E5FF" strokeDasharray="24 80" />
          <circle cx="24" cy="24" r="6" stroke="#4ADE80" strokeDasharray="14 60" />
        </g>
      </svg>
    </span>
  )
}

/** The rotating "current step" line during a run. */
function CyclingStep({ steps }: { steps: string[] }) {
  const [i, setI] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setI((v) => (v + 1) % steps.length), 1600)
    return () => clearInterval(t)
  }, [steps.length])
  return <span className="cdx-websearch__step">{steps[i]}…</span>
}

/**
 * A REMOTE thumbnail, fetched by the app and drawn from a Blob URL.
 *
 * WHY: the page may not load a third-party host — its CSP allows only
 * `data:`/`blob:` — so a thumbnail that is simply referenced as a URL renders
 * as an empty box. The bytes are fetched over the `media:fetch-remote` IPC
 * (SSRF-guarded, size-capped) and cached by URL so the same thumbnail is
 * downloaded once per session.
 *
 * A failure is NOT an error state the user has to read: the card simply drops
 * its picture and keeps the text.
 */
const THUMB_CACHE = new Map<string, string>()
/** How many thumbnails stay cached. A long session would otherwise hold every
 *  fetched image in memory for the life of the window. */
const THUMB_CACHE_MAX = 60

const RemoteThumb = memo(function RemoteThumb({ url, alt }: { url?: string; alt: string }) {
  const [src, setSrc] = useState<string | null>(url ? (THUMB_CACHE.get(url) ?? null) : null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!url) return
    const cached = THUMB_CACHE.get(url)
    if (cached) {
      setSrc(cached)
      return
    }
    let alive = true
    void codexa
      .fetchRemoteMedia(url)
      .then((res) => {
        if (!alive) return
        const bytes = new Uint8Array(res.bytes)
        const blob = new Blob([bytes.buffer], { type: res.mime || 'image/jpeg' })
        const objectUrl = URL.createObjectURL(blob)
        THUMB_CACHE.set(url, objectUrl)
        // Evict the OLDEST entry and release its bytes.
        while (THUMB_CACHE.size > THUMB_CACHE_MAX) {
          const oldest = THUMB_CACHE.keys().next().value
          if (oldest === undefined) break
          const evicted = THUMB_CACHE.get(oldest)
          THUMB_CACHE.delete(oldest)
          if (evicted) URL.revokeObjectURL(evicted)
        }
        setSrc(objectUrl)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [url])

  if (!url || failed || !src) {
    return (
      <span className="cdx-ws-card__thumb cdx-ws-card__thumb--empty" aria-hidden>
        {url ? <ImageOff size={14} /> : null}
      </span>
    )
  }
  return <span className="cdx-ws-card__thumb">
    <img src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />
  </span>
})

/**
 * ONE RESULT CARD — a small tile: the picture, the title, the source.
 *
 * The link used to be DEAD: the parser only accepted a result line that began
 * with `http`, while the search tool writes the link on a `🔗 `-prefixed line,
 * so every card rendered as unclickable text. Now the URL, the thumbnail and
 * the date are read off the lines the tool actually writes.
 *
 * It is deliberately COMPACT: the search row used to run the full height of
 * the chat panel (48 results, each a full-width row), pushing the agent's
 * answer out of sight. The cards are a grid of small tiles and the description
 * lives in the raw output, one click away.
 */
function ResultCard({ title, url, thumbnail, date }: {
  title: string
  url: string
  thumbnail?: string
  date?: string
}) {
  const href = safeHitHref(url)
  const body = (
    <>
      <RemoteThumb url={thumbnail} alt={title} />
      <span className="cdx-ws-card__body">
        <span className="cdx-ws-card__title">{title || urlHost(url)}</span>
        <span className="cdx-ws-card__meta">
          {urlHost(url)}
          {date ? ` · ${date}` : ''}
        </span>
      </span>
    </>
  )
  if (!href) {
    // A stripped scheme renders as inert text — the title stays visible so the
    // result is still diagnosable.
    return <div className="cdx-ws-card cdx-ws-card--dead">{body}</div>
  }
  return (
    <a className="cdx-ws-card" href={href} target="_blank" rel="noreferrer noopener" title={href}>
      {body}
    </a>
  )
}

/** How many result tiles one query shows per layout. The rest stay in the raw output. */
const CARDS_PER_QUERY = 6
const IMAGES_PER_QUERY = 9

type ResultLayout = 'images' | 'videos' | 'news' | 'general'

/**
 * Pick the showcase layout for a query block from the categories the engines
 * tagged the hits with. A category wins only when at least half the hits
 * carry it — a mixed block stays on the general compact cards.
 */
function dominantLayout(hits: { category?: string }[]): ResultLayout {
  const counts = new Map<string, number>()
  for (const h of hits) {
    const c = (h.category ?? '').toLowerCase()
    if (!c) continue
    counts.set(c, (counts.get(c) ?? 0) + 1)
  }
  let top: [string, number] | undefined
  for (const entry of counts) {
    if (!top || entry[1] > top[1]) top = entry
  }
  if (top && top[1] * 2 >= hits.length) {
    if (top[0] === 'images' || top[0] === 'videos' || top[0] === 'news') return top[0]
  }
  return 'general'
}

/** Images grid — ChatGPT-style square tiles: the picture IS the result, title + source below. */
function ImageTile({ title, url, picture, host }: {
  title: string
  url: string
  picture?: string
  host: string
}) {
  const href = safeHitHref(url)
  const body = (
    <>
      <RemoteThumb url={picture} alt={title} />
      <span className="cdx-ws-gallery__cap">
        <span className="cdx-ws-gallery__title">{title || host}</span>
        <span className="cdx-ws-gallery__host">{host}</span>
      </span>
    </>
  )
  if (!href) return <div className="cdx-ws-gallery__tile cdx-ws-gallery__tile--dead">{body}</div>
  return (
    <a className="cdx-ws-gallery__tile" href={href} target="_blank" rel="noreferrer noopener" title={href}>
      {body}
    </a>
  )
}

/** Videos — the compact card plus a play badge. */
function VideoCard({ title, url, thumbnail, host }: {
  title: string
  url: string
  thumbnail?: string
  host: string
}) {
  const href = safeHitHref(url)
  const body = (
    <>
      <span className="cdx-ws-video__thumb">
        <RemoteThumb url={thumbnail} alt={title} />
        <span className="cdx-ws-video__play" aria-hidden>
          <Play size={13} fill="currentColor" />
        </span>
      </span>
      <span className="cdx-ws-card__body">
        <span className="cdx-ws-card__title">{title || host}</span>
        <span className="cdx-ws-card__meta">{host}</span>
      </span>
    </>
  )
  if (!href) return <div className="cdx-ws-card cdx-ws-card--dead">{body}</div>
  return (
    <a className="cdx-ws-card cdx-ws-card--video" href={href} target="_blank" rel="noreferrer noopener" title={href}>
      {body}
    </a>
  )
}

/** News — a date-badged row: headline, one-line snippet, source. */
function NewsRow({ title, url, date, snippet, host }: {
  title: string
  url: string
  date?: string
  snippet?: string
  host: string
}) {
  const href = safeHitHref(url)
  const body = (
    <>
      {date ? <span className="cdx-ws-news__date">{date.slice(5)}</span> : <span className="cdx-ws-news__date cdx-ws-news__date--none">—</span>}
      <span className="cdx-ws-news__body">
        <span className="cdx-ws-news__title">{title || host}</span>
        {snippet ? <span className="cdx-ws-news__snip">{snippet}</span> : null}
        <span className="cdx-ws-news__host">{host}</span>
      </span>
    </>
  )
  if (!href) return <div className="cdx-ws-news__row cdx-ws-news__row--dead">{body}</div>
  return (
    <a className="cdx-ws-news__row" href={href} target="_blank" rel="noreferrer noopener" title={href}>
      {body}
    </a>
  )
}

function SearchResults({ blocks }: { blocks: WebQueryResult[] }) {
  return (
    <div className="cdx-websearch__results">
      {blocks.map((b, i) => {
        const layout = dominantLayout(b.hits)
        const limit = layout === 'images' ? IMAGES_PER_QUERY : CARDS_PER_QUERY
        const shown = b.hits.slice(0, limit)
        const more = b.hits.length - shown.length
        return (
          <div key={`${b.query}-${i}`} className="cdx-websearch__block">
            <div className="cdx-websearch__block-head">
              <Search size={11} className="cdx-websearch__block-icon" />
              <span className="cdx-websearch__block-query">{b.query}</span>
              {b.error ? (
                <span className="cdx-websearch__block-count cdx-websearch__block-count--err">failed</span>
              ) : (
                <span className="cdx-websearch__block-count">{b.count ?? b.hits.length}</span>
              )}
            </div>
            {b.error ? (
              <p className="cdx-websearch__err">{b.error}</p>
            ) : (
              <>
                {layout === 'images' ? (
                  <div className="cdx-ws-gallery">
                    {shown.map((h, j) => (
                      <ImageTile
                        key={`${h.url}-${j}`}
                        title={h.title}
                        url={h.url}
                        picture={h.image ?? h.thumbnail}
                        host={urlHost(h.url)}
                      />
                    ))}
                    {b.hits.length === 0 && <div className="cdx-websearch__hit cdx-websearch__hit--none">No results</div>}
                  </div>
                ) : layout === 'videos' ? (
                  <div className="cdx-ws-cards">
                    {shown.map((h, j) => (
                      <VideoCard
                        key={`${h.url}-${j}`}
                        title={h.title}
                        url={h.url}
                        thumbnail={h.thumbnail ?? h.image}
                        host={urlHost(h.url)}
                      />
                    ))}
                    {b.hits.length === 0 && <div className="cdx-websearch__hit cdx-websearch__hit--none">No results</div>}
                  </div>
                ) : layout === 'news' ? (
                  <div className="cdx-ws-news">
                    {shown.map((h, j) => (
                      <NewsRow
                        key={`${h.url}-${j}`}
                        title={h.title}
                        url={h.url}
                        host={urlHost(h.url)}
                        {...(h.date ? { date: h.date } : {})}
                        {...(h.snippet ? { snippet: h.snippet } : {})}
                      />
                    ))}
                    {b.hits.length === 0 && <div className="cdx-websearch__hit cdx-websearch__hit--none">No results</div>}
                  </div>
                ) : (
                  <div className="cdx-ws-cards">
                    {shown.map((h, j) => (
                      <ResultCard
                        key={`${h.url}-${j}`}
                        title={h.title}
                        url={h.url}
                        {...(h.thumbnail ?? h.image ? { thumbnail: h.thumbnail ?? h.image } : {})}
                        {...(h.date ? { date: h.date } : {})}
                      />
                    ))}
                    {b.hits.length === 0 && <div className="cdx-websearch__hit cdx-websearch__hit--none">No results</div>}
                  </div>
                )}
                {more > 0 && <div className="cdx-ws-cards__more">+{more} more result{more === 1 ? '' : 's'} — show the raw output</div>}
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}

function ExtractResults({ pages }: { pages: WebExtractPage[] }) {
  return (
    <ul className="cdx-websearch__pages">
      {pages.map((p, i) => {
        const href = safeHitHref(p.url)
        return (
          <li key={`${p.url}-${i}`} className={`cdx-websearch__page ${p.error ? 'cdx-websearch__page--err' : ''}`}>
            <FileText size={11} className="cdx-websearch__page-icon" />
            {href ? (
              <a
                href={href}
                rel="noreferrer noopener"
                target="_blank"
                title={p.url}
                className="cdx-websearch__page-host"
              >
                {urlHost(p.url)}
              </a>
            ) : (
              <span className="cdx-websearch__page-host">{urlHost(p.url)}</span>
            )}
            {p.error ? (
              <span className="cdx-websearch__page-status cdx-websearch__page-status--err">error</span>
            ) : (
              <span className="cdx-websearch__page-status">HTTP {p.status ?? '—'}</span>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/**
 * Compact web-search / web-fetch activity card (replaces the plain tool row for
 * `parallel_web_search`, `web_search`, `web_extract`, `web_fetch`).
 *
 * Minimized by default to a crisp single-row header showing status, concise
 * summary, and the primary query/host preview so long agent runs stay scannable
 * and lightweight (remote thumbnails are NOT fetched until expanded). Clicking
 * the header toggles a dropdown revealing all queries/URLs, media-aware result
 * cards or extracted pages, and the raw output toggle.
 */
export const WebSearchActivity = memo(function WebSearchActivity({ item }: { item: ToolItem }) {
  const [expanded, setExpanded] = useState(false)
  const [showRaw, setShowRaw] = useState(false)
  const safeName = typeof item.name === 'string' ? item.name : ''
  const isExtract = safeName === 'web_extract' || safeName === 'web_fetch'
  const pending = item.result === undefined
  const targets = isExtract ? webExtractUrls(item.input) : webSearchQueries(item.input)

  const blocks = !pending && !isExtract ? parseWebSearchResult(item.result) : []
  const pages = !pending && isExtract ? parseWebExtractResult(item.result) : []
  const parsedEmpty = !pending && (isExtract ? pages.length === 0 : blocks.length === 0)

  const totalHits = blocks.reduce((n, b) => n + (b.count ?? b.hits.length), 0)
  const headText = pending
    ? isExtract
      ? 'Fetching web pages'
      : 'Searching the web'
    : item.isError
      ? isExtract
        ? 'Web fetch failed'
        : 'Web search failed'
      : isExtract
        ? pages.length > 0
          ? `Fetched ${pages.length} page${pages.length === 1 ? '' : 's'}`
          : 'Fetched web page'
        : blocks.length > 0
          ? `Searched · ${totalHits} result${totalHits === 1 ? '' : 's'}`
          : 'Searched the web'

  // Compact single-line preview of the first query or host while minimized.
  const previewItems = isExtract
    ? (pages.length > 0 ? pages.map((p) => urlHost(p.url)) : targets.map((t) => urlHost(t)))
    : (blocks.length > 0 ? blocks.map((b) => b.query) : targets)
  const primaryPreview = previewItems[0] ?? ''
  const extraCount = previewItems.length > 1 ? previewItems.length - 1 : 0
  const hasDetails =
    targets.length > 0 ||
    blocks.length > 0 ||
    pages.length > 0 ||
    (item.result !== undefined && item.result !== '')

  return (
    <div
      className={`cdx-websearch ${expanded ? 'cdx-websearch--open' : 'cdx-websearch--collapsed'} ${item.isError ? 'cdx-websearch--error' : ''}`}
    >
      <button
        type="button"
        className="cdx-websearch__head"
        onClick={() => hasDetails && setExpanded((v) => !v)}
        aria-expanded={expanded}
        disabled={!hasDetails}
      >
        {pending ? (
          <SearchSpinner />
        ) : item.isError ? (
          <AlertTriangle size={13} className="cdx-websearch__head-err" />
        ) : (
          <span className="cdx-websearch__done"><Check size={11} /></span>
        )}
        <Globe size={12} className="cdx-websearch__globe" />
        <span className={`cdx-websearch__status ${pending ? 'cdx-websearch__status--pending' : ''}`}>
          {headText}
        </span>
        {primaryPreview && (
          <span className="cdx-websearch__preview" title={previewItems.join(', ')}>
            {primaryPreview}
            {extraCount > 0 ? ` +${extraCount}` : ''}
          </span>
        )}
        {pending && <CyclingStep steps={isExtract ? EXTRACT_STEPS : SEARCH_STEPS} />}
        {hasDetails && (
          <ChevronDown
            size={13}
            className={`cdx-websearch__chev ${expanded ? 'cdx-websearch__chev--open' : ''}`}
            aria-hidden="true"
          />
        )}
      </button>

      {expanded && (
        <div className="cdx-websearch__body">
          {/* Real targets the agent dispatched (queries or URLs). */}
          {targets.length > 0 && (pending || parsedEmpty) && (
            <ul className="cdx-websearch__targets">
              {targets.map((t, i) => (
                <li key={`${t}-${i}`} className="cdx-websearch__target">
                  {isExtract ? <FileText size={11} /> : <Search size={11} />}
                  <span className="cdx-websearch__target-text">{isExtract ? urlHost(t) : t}</span>
                </li>
              ))}
            </ul>
          )}

          {/* Real results once the tool returns. */}
          {!pending && !parsedEmpty && (isExtract ? <ExtractResults pages={pages} /> : <SearchResults blocks={blocks} />)}

          {/* Fallback: unparseable output → let the user read the raw text. */}
          {!pending && (parsedEmpty || showRaw) && item.result !== undefined && item.result !== '' && (
            <pre className="cdx-websearch__raw">{item.result}</pre>
          )}

          {!pending && !parsedEmpty && item.result && (
            <button
              type="button"
              className="cdx-websearch__toggle"
              onClick={() => setShowRaw((v) => !v)}
              aria-expanded={showRaw}
            >
              <ChevronDown size={12} className={showRaw ? 'cdx-websearch__toggle-open' : ''} />
              {showRaw ? 'Hide raw output' : 'Show raw output'}
            </button>
          )}
        </div>
      )}
    </div>
  )
})

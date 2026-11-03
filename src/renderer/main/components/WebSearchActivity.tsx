import { memo, useEffect, useState } from 'react'
import { Globe, Search, Check, AlertTriangle, ChevronDown, FileText, ImageOff } from 'lucide-react'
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

/** How many result tiles one query shows. The rest stay in the raw output.
 *  Kept small on purpose: the search row used to cover the whole chat panel. */
const CARDS_PER_QUERY = 4

function SearchResults({ blocks }: { blocks: WebQueryResult[] }) {
  return (
    <div className="cdx-websearch__results">
      {blocks.map((b, i) => {
        const shown = b.hits.slice(0, CARDS_PER_QUERY)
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
                <div className="cdx-ws-cards">
                  {shown.map((h, j) => (
                    <ResultCard
                      key={j}
                      title={h.title}
                      url={h.url}
                      {...(h.thumbnail ? { thumbnail: h.thumbnail } : {})}
                      {...(h.date ? { date: h.date } : {})}
                    />
                  ))}
                  {b.hits.length === 0 && <div className="cdx-websearch__hit cdx-websearch__hit--none">No results</div>}
                </div>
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
      {pages.map((p, i) => (
        <li key={`${p.url}-${i}`} className={`cdx-websearch__page ${p.error ? 'cdx-websearch__page--err' : ''}`}>
          <FileText size={11} className="cdx-websearch__page-icon" />
          {safeHitHref(p.url) ? (
            <a
              href={safeHitHref(p.url) as string}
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
      ))}
    </ul>
  )
}

/**
 * Live web-search activity row (replaces the plain tool row for
 * `parallel_web_search` / `web_extract`). While the tool runs it shows a
 * multi-ring spinner, a cycling step, and the REAL queries/URLs the agent
 * dispatched; when the result lands it renders the REAL ranked results as
 * cards — thumbnail, title, source, date, snippet and a working link — or the
 * extracted pages, with a toggle to reveal the raw output.
 */
export const WebSearchActivity = memo(function WebSearchActivity({ item }: { item: ToolItem }) {
  const [showRaw, setShowRaw] = useState(false)
  const isExtract = item.name === 'web_extract'
  const pending = item.result === undefined
  const targets = isExtract ? webExtractUrls(item.input) : webSearchQueries(item.input)

  const blocks = !pending && !isExtract ? parseWebSearchResult(item.result) : []
  const pages = !pending && isExtract ? parseWebExtractResult(item.result) : []
  const parsedEmpty = !pending && (isExtract ? pages.length === 0 : blocks.length === 0)

  const totalHits = blocks.reduce((n, b) => n + (b.count ?? b.hits.length), 0)
  const headText = pending
    ? isExtract
      ? 'Reading web pages'
      : 'Searching the web'
    : item.isError
      ? isExtract
        ? 'Web extract failed'
        : 'Web search failed'
      : isExtract
        ? `Read ${pages.length} page${pages.length === 1 ? '' : 's'}`
        : `Found ${totalHits} result${totalHits === 1 ? '' : 's'} across ${blocks.length} search${blocks.length === 1 ? '' : 'es'}`

  return (
    <div className={`cdx-websearch ${item.isError ? 'cdx-websearch--error' : ''}`}>
      <div className="cdx-websearch__head">
        {pending ? (
          <SearchSpinner />
        ) : item.isError ? (
          <AlertTriangle size={14} className="cdx-websearch__head-err" />
        ) : (
          <span className="cdx-websearch__done"><Check size={12} /></span>
        )}
        <Globe size={13} className="cdx-websearch__globe" />
        <span className={`cdx-websearch__status ${pending ? 'cdx-websearch__status--pending' : ''}`}>{headText}</span>
        {pending && <CyclingStep steps={isExtract ? EXTRACT_STEPS : SEARCH_STEPS} />}
      </div>

      {/* Real targets the agent dispatched (queries or URLs). */}
      {pending && targets.length > 0 && (
        <ul className="cdx-websearch__targets">
          {targets.map((t, i) => (
            <li key={i} className="cdx-websearch__target">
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
  )
})

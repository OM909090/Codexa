import { memo, useEffect, useState } from 'react'
import { Globe, Search, Check, AlertTriangle, ChevronDown, FileText } from 'lucide-react'
import { sanitizeHref } from '@shared/href'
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
          <circle cx="24" cy="24" r="20" stroke="#FF2E7E" strokeDasharray="34 100" />
          <circle cx="24" cy="24" r="14" stroke="#00E5FF" strokeDasharray="24 80" />
          <circle cx="24" cy="24" r="8" stroke="#4ADE80" strokeDasharray="14 60" />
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

function SearchResults({ blocks }: { blocks: WebQueryResult[] }) {
  return (
    <div className="cdx-websearch__results">
      {blocks.map((b, i) => (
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
            <ul className="cdx-websearch__hits">
              {b.hits.slice(0, 4).map((h, j) => (
                <li key={j} className="cdx-websearch__hit">
                  {/* `h.url` comes from a third-party search engine's response,
                      so the scheme is not ours to trust. `safeHitHref` returns
                      null for anything outside http/https/mailto and the row
                      renders as plain text instead of a link. */}
                  {safeHitHref(h.url) ? (
                    <a
                      href={safeHitHref(h.url) as string}
                      rel="noreferrer noopener"
                      target="_blank"
                      title={h.url}
                      className="cdx-websearch__hit-link"
                    >
                      <span className="cdx-websearch__hit-title">{h.title || urlHost(h.url)}</span>
                      <span className="cdx-websearch__hit-host">{urlHost(h.url)}</span>
                    </a>
                  ) : (
                    <span className="cdx-websearch__hit-title">{h.title}</span>
                  )}
                </li>
              ))}
              {b.hits.length === 0 && <li className="cdx-websearch__hit cdx-websearch__hit--none">No results</li>}
            </ul>
          )}
        </div>
      ))}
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
 * dispatched; when the result lands it parses the tool output into the REAL
 * ranked results (title + source host) or extracted pages (host + HTTP status),
 * with a toggle to reveal the raw output.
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

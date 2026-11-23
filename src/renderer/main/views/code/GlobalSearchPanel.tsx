import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, ChevronsDownUp, Loader2, Search, SlidersHorizontal, X } from 'lucide-react'
import { codexa, hasBridge } from '../../lib/api'
import { FileTypeIcon } from '../../components/FileTypeIcon'
import { basename, errorText } from '../../lib/format'
import './GlobalSearchPanel.css'

export interface GlobalSearchPanelProps {
  root: string | null
  onOpenMatch: (absPath: string, line: number, col?: number) => void
}

interface RawSearchMatch {
  path?: string
  relPath?: string
  line?: number
  col?: number
  text?: string
  preview?: string
  lineText?: string
}

interface NormalizedMatch {
  path: string
  relPath: string
  line: number
  col?: number
  preview: string
}

interface FileMatchGroup {
  relPath: string
  absPath: string
  matches: NormalizedMatch[]
}

type SearchFileContentFn = (
  root: string,
  query: string,
  opts?: {
    regex?: boolean
    caseSensitive?: boolean
    include?: string
    exclude?: string
    maxResults?: number
  }
) => Promise<unknown>

const DEBOUNCE_MS = 280
const MAX_RESULTS = 250

function toRelPath(absPath: string, root: string | null): string {
  if (!root) return absPath
  const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const normPath = absPath.replace(/\\/g, '/')
  if (normPath.startsWith(`${normRoot}/`)) return normPath.slice(normRoot.length + 1)
  return normPath
}

function parentSegment(relPath: string): string {
  const norm = relPath.replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/')
  return idx > 0 ? norm.slice(0, idx) : ''
}

function parseSearchResponse(
  raw: unknown,
  root: string
): { matches: NormalizedMatch[]; truncated: boolean; error?: string } {
  let list: RawSearchMatch[] = []
  let truncated = false
  let error: string | undefined

  if (Array.isArray(raw)) {
    list = raw as RawSearchMatch[]
  } else if (raw && typeof raw === 'object') {
    const obj = raw as { matches?: unknown; results?: unknown; truncated?: unknown; error?: unknown }
    if (typeof obj.error === 'string' && obj.error) error = obj.error
    if (Array.isArray(obj.matches)) list = obj.matches as RawSearchMatch[]
    else if (Array.isArray(obj.results)) list = obj.results as RawSearchMatch[]
    truncated = Boolean(obj.truncated)
  }

  const matches: NormalizedMatch[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const absPath = typeof item.path === 'string' ? item.path : ''
    const relPath =
      typeof item.relPath === 'string' && item.relPath.length > 0
        ? item.relPath
        : toRelPath(absPath, root)
    const line = typeof item.line === 'number' && Number.isFinite(item.line) ? item.line : 1
    const col = typeof item.col === 'number' && Number.isFinite(item.col) ? item.col : undefined
    const preview =
      typeof item.preview === 'string'
        ? item.preview
        : typeof item.text === 'string'
          ? item.text
          : typeof item.lineText === 'string'
            ? item.lineText
            : ''
    if (!absPath && !relPath) continue
    matches.push({ path: absPath || `${root}/${relPath}`, relPath, line, col, preview })
  }

  return { matches, truncated, error }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function highlightPreview(preview: string, query: string, regex: boolean, caseSensitive: boolean): ReactNode {
  const trimmed = preview.trimStart()
  if (!query) return trimmed
  try {
    const pattern = regex ? query : escapeRegExp(query)
    const flags = caseSensitive ? 'g' : 'gi'
    const re = new RegExp(pattern, flags)
    const parts: ReactNode[] = []
    let lastIndex = 0
    let match: RegExpExecArray | null
    let guard = 0
    while ((match = re.exec(trimmed)) !== null && guard < 32) {
      guard += 1
      if (match[0].length === 0) {
        re.lastIndex += 1
        continue
      }
      if (match.index > lastIndex) {
        parts.push(trimmed.slice(lastIndex, match.index))
      }
      parts.push(
        <mark key={`${match.index}-${guard}`} className="cdx-gsearch__mark">
          {match[0]}
        </mark>
      )
      lastIndex = match.index + match[0].length
    }
    if (parts.length === 0) return trimmed
    if (lastIndex < trimmed.length) parts.push(trimmed.slice(lastIndex))
    return parts
  } catch {
    return trimmed
  }
}

export function GlobalSearchPanel({ root, onOpenMatch }: GlobalSearchPanelProps) {
  const [query, setQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [regex, setRegex] = useState(false)
  const [showFilters, setShowFilters] = useState(false)
  const [include, setInclude] = useState('')
  const [exclude, setExclude] = useState('')

  const [matches, setMatches] = useState<NormalizedMatch[]>([])
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hasSearched, setHasSearched] = useState(false)
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set())

  const reqIdRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const runSearch = useCallback(
    async (
      q: string,
      opts: { regex: boolean; caseSensitive: boolean; include: string; exclude: string }
    ) => {
      const reqId = ++reqIdRef.current
      if (!root || !q.trim()) {
        setMatches([])
        setTruncated(false)
        setError(null)
        setLoading(false)
        setHasSearched(false)
        return
      }

      const api = codexa as unknown as { searchFileContent?: SearchFileContentFn }
      if (!hasBridge || typeof api?.searchFileContent !== 'function') {
        setMatches([])
        setTruncated(false)
        setLoading(false)
        setHasSearched(true)
        setError('Workspace search bridge is not available in this build.')
        return
      }

      setLoading(true)
      setError(null)
      try {
        const res = await api.searchFileContent(root, q, {
          regex: opts.regex,
          caseSensitive: opts.caseSensitive,
          include: opts.include.trim() || undefined,
          exclude: opts.exclude.trim() || undefined,
          maxResults: MAX_RESULTS
        })
        if (reqId !== reqIdRef.current) return
        const parsed = parseSearchResponse(res, root)
        setMatches(parsed.matches)
        setTruncated(parsed.truncated)
        setError(parsed.error ?? null)
        setHasSearched(true)
        setCollapsedFiles(new Set())
      } catch (err) {
        if (reqId !== reqIdRef.current) return
        setMatches([])
        setTruncated(false)
        setError(errorText(err, 'Search failed'))
        setHasSearched(true)
      } finally {
        if (reqId === reqIdRef.current) setLoading(false)
      }
    },
    [root]
  )

  // Debounced live search
  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (!root || !query.trim()) {
      reqIdRef.current += 1
      setMatches([])
      setTruncated(false)
      setError(null)
      setLoading(false)
      setHasSearched(false)
      return
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      void runSearch(query, { regex, caseSensitive, include, exclude })
    }, DEBOUNCE_MS)
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [root, query, regex, caseSensitive, include, exclude, runSearch])

  const triggerImmediateSearch = (): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    void runSearch(query, { regex, caseSensitive, include, exclude })
  }

  const groups = useMemo<FileMatchGroup[]>(() => {
    const map = new Map<string, FileMatchGroup>()
    for (const m of matches) {
      let group = map.get(m.relPath)
      if (!group) {
        group = { relPath: m.relPath, absPath: m.path, matches: [] }
        map.set(m.relPath, group)
      }
      group.matches.push(m)
    }
    return Array.from(map.values())
  }, [matches])

  const toggleFile = (relPath: string): void => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev)
      if (next.has(relPath)) next.delete(relPath)
      else next.add(relPath)
      return next
    })
  }

  const allCollapsed = groups.length > 0 && collapsedFiles.size === groups.length
  const toggleCollapseAll = (): void => {
    if (allCollapsed) setCollapsedFiles(new Set())
    else setCollapsedFiles(new Set(groups.map((g) => g.relPath)))
  }

  const hasFiltersActive = Boolean(include.trim() || exclude.trim())

  return (
    <div className="cdx-gsearch" role="region" aria-label="Search in files">
      <div className="cdx-gsearch__controls">
        <div className="cdx-gsearch__input-wrap">
          <Search size={13} className="cdx-gsearch__search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="cdx-gsearch__input"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                triggerImmediateSearch()
              }
            }}
            placeholder={root ? 'Search across files…' : 'Open a folder to search…'}
            aria-label="Search query"
            disabled={!root}
            autoFocus
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              className="cdx-gsearch__clear-btn"
              onClick={() => {
                setQuery('')
                inputRef.current?.focus()
              }}
              title="Clear search"
              aria-label="Clear search"
            >
              <X size={12} />
            </button>
          )}
          <div className="cdx-gsearch__toggles">
            <button
              type="button"
              className={`cdx-gsearch__toggle ${caseSensitive ? 'active' : ''}`}
              onClick={() => setCaseSensitive((v) => !v)}
              aria-pressed={caseSensitive}
              title="Match Case (Aa)"
              disabled={!root}
            >
              Aa
            </button>
            <button
              type="button"
              className={`cdx-gsearch__toggle ${regex ? 'active' : ''}`}
              onClick={() => setRegex((v) => !v)}
              aria-pressed={regex}
              title="Use Regular Expression (.*)"
              disabled={!root}
            >
              .*
            </button>
            <button
              type="button"
              className={`cdx-gsearch__toggle cdx-gsearch__toggle--icon ${showFilters || hasFiltersActive ? 'active' : ''}`}
              onClick={() => setShowFilters((v) => !v)}
              aria-expanded={showFilters}
              title="Toggle files to include / exclude"
              aria-label="Toggle files to include and exclude"
              disabled={!root}
            >
              <SlidersHorizontal size={12} />
            </button>
          </div>
        </div>

        {showFilters && (
          <div className="cdx-gsearch__filters">
            <label className="cdx-gsearch__filter-field">
              <span className="cdx-gsearch__filter-label">files to include</span>
              <input
                className="cdx-gsearch__filter-input"
                type="text"
                value={include}
                onChange={(e) => setInclude(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') triggerImmediateSearch()
                }}
                placeholder="e.g. src/**, *.ts"
                disabled={!root}
                spellCheck={false}
              />
            </label>
            <label className="cdx-gsearch__filter-field">
              <span className="cdx-gsearch__filter-label">files to exclude</span>
              <input
                className="cdx-gsearch__filter-input"
                type="text"
                value={exclude}
                onChange={(e) => setExclude(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') triggerImmediateSearch()
                }}
                placeholder="e.g. dist/**, *.min.js"
                disabled={!root}
                spellCheck={false}
              />
            </label>
          </div>
        )}

        {(loading || hasSearched || error) && (
          <div className="cdx-gsearch__summary">
            {loading ? (
              <span className="cdx-gsearch__summary-text">
                <Loader2 size={12} className="cdx-gsearch__spin" /> Searching…
              </span>
            ) : error ? (
              <span className="cdx-gsearch__summary-error" role="alert">
                {error}
              </span>
            ) : (
              <>
                <span className="cdx-gsearch__summary-text">
                  {matches.length} result{matches.length === 1 ? '' : 's'} in {groups.length} file
                  {groups.length === 1 ? '' : 's'}
                  {truncated ? ` (capped at ${MAX_RESULTS})` : ''}
                </span>
                {groups.length > 0 && (
                  <button
                    type="button"
                    className="cdx-gsearch__collapse-btn"
                    onClick={toggleCollapseAll}
                    title={allCollapsed ? 'Expand all file groups' : 'Collapse all file groups'}
                    aria-label={allCollapsed ? 'Expand all file groups' : 'Collapse all file groups'}
                  >
                    <ChevronsDownUp size={12} />
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <div className="cdx-gsearch__results">
        {!root ? (
          <div className="cdx-gsearch__empty">
            <Search size={22} className="cdx-gsearch__empty-icon" />
            <p>No folder open</p>
            <span>Open a project folder to search across workspace files.</span>
          </div>
        ) : !query.trim() ? (
          <div className="cdx-gsearch__empty">
            <Search size={22} className="cdx-gsearch__empty-icon" />
            <p>Search in workspace</p>
            <span>Type a query for live results, or press Enter to run immediately.</span>
          </div>
        ) : !loading && !error && hasSearched && groups.length === 0 ? (
          <div className="cdx-gsearch__empty">
            <p>No results found</p>
            <span>Try adjusting your query, case sensitivity, or include/exclude filters.</span>
          </div>
        ) : (
          <ul className="cdx-gsearch__groups" role="tree" aria-label="Search results">
            {groups.map((group) => {
              const collapsed = collapsedFiles.has(group.relPath)
              const fileName = basename(group.relPath)
              const dirName = parentSegment(group.relPath)
              return (
                <li key={group.relPath} className="cdx-gsearch__group" role="treeitem" aria-expanded={!collapsed}>
                  <button
                    type="button"
                    className="cdx-gsearch__file-head"
                    onClick={() => toggleFile(group.relPath)}
                    title={group.relPath}
                  >
                    {collapsed ? (
                      <ChevronRight size={13} className="cdx-gsearch__chev" />
                    ) : (
                      <ChevronDown size={13} className="cdx-gsearch__chev" />
                    )}
                    <FileTypeIcon name={fileName} size={13} className="cdx-gsearch__file-icon" />
                    <span className="cdx-gsearch__file-name">{fileName}</span>
                    {dirName && <span className="cdx-gsearch__file-dir">{dirName}</span>}
                    <span className="cdx-gsearch__count-pill">{group.matches.length}</span>
                  </button>

                  {!collapsed && (
                    <ul className="cdx-gsearch__matches" role="group">
                      {group.matches.map((m, idx) => (
                        <li key={`${m.path}:${m.line}:${m.col ?? 0}:${idx}`} role="none">
                          <button
                            type="button"
                            className="cdx-gsearch__match"
                            onClick={() => onOpenMatch(m.path, m.line, m.col)}
                            title={`${group.relPath}:${m.line}${m.col ? `:${m.col}` : ''}`}
                          >
                            <span className="cdx-gsearch__lineno">{m.line}</span>
                            <span className="cdx-gsearch__preview">
                              {highlightPreview(m.preview, query, regex, caseSensitive)}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

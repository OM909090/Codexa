import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Search,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Loader2,
  FileDiff
} from 'lucide-react'
import type { GitLogEntry, GitCommitStat } from '@shared/gitTypes'
import { codexa, hasBridge } from '../../lib/api'
import './CommitGraph.css'

/**
 * The Source Control commit graph — a lane-colored view of history, styled
 * after GitLens. Lanes are assigned per commit (parents of the same commit
 * fan out, merges close lanes); edges are drawn as one full-height SVG behind
 * plain-HTML rows. Everything is computed here from the entries the main
 * process returns — no git parsing happens in the renderer.
 */

const LANE_W = 16
const ROW_H = 36
const MAX_REF_CHIPS = 3
/** Lane palette — cycles if the graph needs more than 12 lanes. */
const LANE_COLORS = [
  '#a78bfa', '#34d399', '#fbbf24', '#60a5fa', '#f472b6', '#f87171',
  '#2dd4bf', '#fb923c', '#c084fc', '#4ade80', '#38bdf8', '#e879f9'
]

interface Edge {
  x1: number
  y1: number
  x2: number
  y2: number
}

interface Row {
  entry: GitLogEntry
  lane: number
  x: number
  y: number
  merged: boolean
}

function layout(entries: GitLogEntry[]): { rows: Row[]; edges: Edge[]; laneCount: number } {
  const shaRow = new Map<string, number>()
  entries.forEach((e, i) => shaRow.set(e.sha, i))
  // lanes[i] = the sha this lane is waiting to see next (oldest unseen).
  const lanes: (string | null)[] = []
  const rows: Row[] = []
  let laneCount = 0

  const firstFreeLane = (): number => {
    const free = lanes.findIndex((s) => s === null)
    if (free !== -1) return free
    lanes.push(null)
    return lanes.length - 1
  }

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    // A commit can be awaited by several lanes (its children converged) —
    // claim the lowest and close the rest so both branches funnel here.
    const waiting = lanes.map((s, idx) => (s === e.sha ? idx : -1)).filter((x) => x !== -1)
    let lane: number
    if (waiting.length > 0) {
      lane = waiting[0]!
      for (const w of waiting.slice(1)) lanes[w] = null
    } else {
      lane = firstFreeLane()
    }
    rows.push({
      entry: e,
      lane,
      x: lane * LANE_W + LANE_W / 2,
      y: i * ROW_H + ROW_H / 2,
      merged: e.parents.length > 1
    })
    laneCount = Math.max(laneCount, lanes.length)
    const [first, ...rest] = e.parents
    if (e.parents.length === 0) {
      lanes[lane] = null
    } else {
      lanes[lane] = first ?? null
      for (const p of rest) {
        if (!lanes.includes(p)) {
          const l = firstFreeLane()
          lanes[l] = p
        }
      }
    }
  }
  laneCount = Math.max(laneCount, lanes.length, 1)

  // Second pass: draw commit → parent edges.
  const laneOf = new Map<string, number>()
  rows.forEach((r) => laneOf.set(r.entry.sha, r.lane))
  const edges: Edge[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    for (const p of row.entry.parents) {
      const targetRow = shaRow.get(p)
      if (targetRow === undefined) {
        // Parent is outside the loaded window — fade the edge out the bottom.
        edges.push({ x1: row.x, y1: row.y, x2: row.x, y2: rows.length * ROW_H + ROW_H })
        continue
      }
      const targetLane = laneOf.get(p) ?? row.lane
      edges.push({ x1: row.x, y1: row.y, x2: targetLane * LANE_W + LANE_W / 2, y2: targetRow * ROW_H + ROW_H / 2 })
    }
  }
  return { rows, edges, laneCount }
}

function parseRefs(refs: string[] | undefined | null): Array<{ label: string; kind: 'head' | 'tag' | 'remote' | 'branch' }> {
  // A stale main process (renderer HMR lands before main restarts) or a
  // malformed payload must degrade to "no chips", never crash the panel.
  if (!Array.isArray(refs)) return []
  const out: Array<{ label: string; kind: 'head' | 'tag' | 'remote' | 'branch' }> = []
  for (const raw of refs) {
    const r = raw.trim()
    if (!r) continue
    if (r.startsWith('HEAD -> ')) {
      out.push({ label: r, kind: 'head' })
      continue
    }
    if (r.startsWith('tag: ')) {
      out.push({ label: r.slice(5), kind: 'tag' })
      continue
    }
    if (r.includes('/') && !r.includes(' ')) {
      out.push({ label: r, kind: 'remote' })
      continue
    }
    out.push({ label: r, kind: 'branch' })
  }
  return out
}

function relTime(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24)
  if (d < 7) return `${d}d ago`
  const w = Math.floor(d / 7)
  if (w < 5) return `${w}w ago`
  const date = new Date(ts)
  return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}${date.getFullYear() !== new Date().getFullYear() ? ` ${date.getFullYear()}` : ''}`
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '??'
  const a = parts[0]?.charAt(0) ?? '?'
  const b = parts.length > 1 ? parts[parts.length - 1]?.charAt(0) ?? '' : ''
  return (a + b).toUpperCase()
}

function avatarHue(name: string): number {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return h % 360
}

export interface CommitGraphProps {
  root: string | null
  /** Loaded history entries (date-order, newest first). */
  entries: GitLogEntry[]
  loading: boolean
  hasMore: boolean
  onLoadMore: () => void
  onRefresh: () => void
  /** Counts for the WIP row (working changes). */
  wipCount: number
  /** Fired when the user clicks the WIP row (switch to the Changes section). */
  onShowChanges?: () => void
}

export function CommitGraph({ root, entries, loading, hasMore, onLoadMore, onRefresh, wipCount, onShowChanges }: CommitGraphProps) {
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)
  const expandedRef = useRef<string | null>(null)
  const statCache = useRef(new Map<string, GitCommitStat>())
  const [pendingSha, setPendingSha] = useState<string | null>(null)
  const [details, setDetails] = useState<GitCommitStat | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)

  const { rows, edges, laneCount } = useMemo(() => layout(entries), [entries])
  const graphW = Math.max(LANE_W * laneCount + 6, LANE_W + 6)
  const totalH = Math.max(rows.length, 0) * ROW_H

  const needle = query.trim().toLowerCase()
  const matches = useCallback(
    (e: GitLogEntry): boolean => {
      if (!needle) return true
      return (
        e.sha.toLowerCase().includes(needle)
        || e.shortSha.toLowerCase().includes(needle)
        || e.subject.toLowerCase().includes(needle)
        || e.author.toLowerCase().includes(needle)
        || (Array.isArray(e.refs) && e.refs.some((r) => r.toLowerCase().includes(needle)))
      )
    },
    [needle]
  )

  const toggleExpand = useCallback(
    async (sha: string) => {
      if (expandedRef.current === sha) {
        setExpanded(null)
        setDetails(null)
        setDetailError(null)
        expandedRef.current = null
        return
      }
      setExpanded(sha)
      expandedRef.current = sha
      const cached = statCache.current.get(sha)
      if (cached) {
        setDetails(cached)
        return
      }
      if (!hasBridge || !root) {
        setDetails(null)
        setDetailError(null)
        return
      }
      setPendingSha(sha)
      setDetails(null)
      setDetailError(null)
      try {
        const stat = await codexa.gitRepoCommitStat(root, sha)
        statCache.current.set(sha, stat)
        // Only surface the result if the user is still looking at this row.
        if (expandedRef.current === sha) setDetails(stat)
      } catch {
        // The running build may predate the new `git:repo-commit-stat` channel —
        // say so instead of dying on an unhandled rejection.
        if (expandedRef.current === sha) {
          setDetails(null)
          setDetailError('Commit stats unavailable — restart Codexa to pick up the new build.')
        }
      } finally {
        setPendingSha((cur) => (cur === sha ? null : cur))
      }
    },
    [root]
  )

  // Close the drill-down when the history reloads under different data.
  const headSha = entries[0]?.sha ?? ''
  useEffect(() => {
    setExpanded(null)
    setDetails(null)
    expandedRef.current = null
  }, [headSha])

  return (
    <div className="cdx-graph">
      <div className="cdx-graph__toolbar">
        <div className="cdx-graph__search">
          <Search size={11} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search graph (sha, message, author, branch)"
            aria-label="Search commit graph"
            spellCheck={false}
          />
        </div>
        <button type="button" className="cdx-sc__icon-btn" onClick={onRefresh} title="Refresh history" aria-label="Refresh history">
          <RefreshCw size={12} />
        </button>
      </div>

      <div className="cdx-graph__scroll">
        {/* WIP row — the working tree before the first commit row. */}
        {wipCount > 0 && (
          <button type="button" className="cdx-graph__wip" onClick={onShowChanges} title="Working changes — click to review">
            <span className="cdx-graph__wipdot" aria-hidden="true" />
            <span className="cdx-graph__wiptext">Working Changes</span>
            <span className="cdx-graph__wipcount">{wipCount} file{wipCount === 1 ? '' : 's'}</span>
            <ChevronRight size={12} className="cdx-graph__wipchev" />
          </button>
        )}

        {loading ? (
          <div className="cdx-sc__empty">Loading history…</div>
        ) : entries.length === 0 ? (
          <div className="cdx-sc__empty">No commits yet.</div>
        ) : (
          <div className="cdx-graph__body" style={{ height: totalH }}>
            <svg className="cdx-graph__lanes" width={graphW} height={totalH} aria-hidden="true">
              {edges.map((edge, i) =>
                edge.x1 === edge.x2 ? (
                  <line key={i} x1={edge.x1} y1={edge.y1} x2={edge.x2} y2={edge.y2}
                    stroke={LANE_COLORS[Math.floor(edge.x1 / LANE_W) % LANE_COLORS.length]} strokeWidth={1.6} />
                ) : (
                  <path key={i}
                    d={`M ${edge.x1} ${edge.y1} C ${edge.x1} ${edge.y1 + ROW_H}, ${edge.x2} ${edge.y2 - ROW_H}, ${edge.x2} ${edge.y2}`}
                    fill="none"
                    stroke={LANE_COLORS[Math.floor(edge.x2 / LANE_W) % LANE_COLORS.length]} strokeWidth={1.6} />
                )
              )}
              {rows.map((row) => (
                <g key={row.entry.sha}>
                  {row.merged && <circle cx={row.x} cy={row.y} r={4.6} fill="var(--cdx-bg-elevated, #17171d)" stroke={LANE_COLORS[row.lane % LANE_COLORS.length]} strokeWidth={1.4} />}
                  <circle cx={row.x} cy={row.y} r={row.merged ? 2.2 : 3.4} fill={LANE_COLORS[row.lane % LANE_COLORS.length]} />
                </g>
              ))}
            </svg>

            {rows.map((row) => {
              const e = row.entry
              const dim = !matches(e)
              const refs = parseRefs(e.refs)
              const isOpen = expanded === e.sha
              return (
                <div key={e.sha} className={`cdx-graph__rowwrap${dim ? ' cdx-graph__rowwrap--dim' : ''}`}>
                  <div className="cdx-graph__row" style={{ height: ROW_H, paddingLeft: graphW + 4 }}>
                    <button type="button" className="cdx-graph__main" onClick={() => void toggleExpand(e.sha)}
                      aria-expanded={isOpen} title={`${e.author} · ${new Date(e.timestamp).toLocaleString()} · ${e.sha}`}>
                      <span className="cdx-graph__subject">{e.subject || '(no subject)'}</span>
                      <span className="cdx-graph__refs">
                        {refs.slice(0, MAX_REF_CHIPS).map((r) => (
                          <span key={r.label} className={`cdx-graph__chip cdx-graph__chip--${r.kind}`}>{r.label}</span>
                        ))}
                        {refs.length > MAX_REF_CHIPS && <span className="cdx-graph__chip cdx-graph__chip--more">+{refs.length - MAX_REF_CHIPS}</span>}
                      </span>
                      <span className="cdx-graph__spacer" />
                      {e.filesChanged > 0 && (
                        <span className="cdx-graph__stats">
                          <span className="cdx-graph__plus">+{e.added}</span>
                          <span className="cdx-graph__minus">−{e.removed}</span>
                        </span>
                      )}
                      <span className="cdx-graph__avatar" style={{ background: `hsl(${avatarHue(e.author)} 45% 38%)` }}>{initials(e.author)}</span>
                      <span className="cdx-graph__time">{relTime(e.timestamp)}</span>
                      <span className="cdx-graph__expand">{isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}</span>
                    </button>
                  </div>
                  {isOpen && (
                    <div className="cdx-graph__detail" style={{ paddingLeft: graphW + 4 }}>
                      {pendingSha === e.sha && (
                        <div className="cdx-graph__detail-loading"><Loader2 size={12} className="cdx-spin" /> Loading file stats…</div>
                      )}
                      {!pendingSha && detailError && (
                        <div className="cdx-graph__detail-loading cdx-graph__detail-error">{detailError}</div>
                      )}
                      {!pendingSha && !detailError && details && (
                        <>
                          <div className="cdx-graph__detail-head">
                            <FileDiff size={11} />
                            <span>{details.files.length} file{details.files.length === 1 ? '' : 's'}</span>
                            <span className="cdx-graph__plus">+{details.added}</span>
                            <span className="cdx-graph__minus">−{details.removed}</span>
                          </div>
                          <ul className="cdx-graph__files">
                            {details.files.map((f) => (
                              <li key={f.path} className="cdx-graph__file">
                                <span className="cdx-graph__filepath" title={f.path}>{f.path}</span>
                                <span className="cdx-graph__stats"><span className="cdx-graph__plus">+{f.added}</span><span className="cdx-graph__minus">−{f.removed}</span></span>
                              </li>
                            ))}
                            {details.files.length === 0 && <li className="cdx-graph__file cdx-graph__file--empty">No file stats (merge commit)</li>}
                          </ul>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {hasMore && !loading && (
          <button type="button" className="cdx-sc__btn cdx-sc__btn--ghost cdx-graph__more" onClick={onLoadMore}>Load more commits</button>
        )}
      </div>
    </div>
  )
}

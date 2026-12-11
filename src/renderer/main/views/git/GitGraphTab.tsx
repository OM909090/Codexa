import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type UIEvent } from 'react'
import { RefreshCw } from 'lucide-react'
import type { GitChangedFile, GitCommitDetails, GitDiffSides, GitGraphCommit, GitGraphQuery, GitGraphScope, GitOperation, GitRef } from '@shared/gitTypes'
import { parseGitSearch } from '@shared/gitSearch'
import { layoutGraph, laneColor, type GraphRow } from '@shared/gitGraph'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../../lib/api'
import { confirmDialog } from '../../lib/confirmDialog'
import { pushToast } from '../../components/Toast'
import { Button } from '../../components/Button'
import { DiffPane } from '../code/DiffPane'
import { nextDiffId } from '../code/helpers'
import type { GitRepoView } from '../../hooks/useGitRepo'
import { ago, fullDate, plural } from './gitFormat'
import './git.css'

/** Row height in px. Every row is absolutely positioned at `index * ROW_H`. */
const ROW_H = 26
/** Width of one lane in the graph column. */
const LANE_W = 14
/** Extra rows rendered above and below the viewport. */
const OVERSCAN = 8
/** Commits per request. */
const PAGE = 200

const SCOPES: ReadonlyArray<{ id: GitGraphScope; label: string }> = [
  { id: 'all', label: 'All refs' },
  { id: 'current', label: 'Current branch' },
  { id: 'local', label: 'Local branches' },
  { id: 'remote', label: 'Remote branches' },
  { id: 'current-upstream', label: 'Branch + upstream' },
  { id: 'tags', label: 'Tags' }
]

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export interface GitGraphTabProps {
  view: GitRepoView
  /** Open a file in the code editor (absolute path). */
  onOpenFile?: (absPath: string) => void
}

/**
 * The commit graph: virtualized rows over a per-row lane layout, paged from the
 * main process, with a search bar whose interpretation is shown as chips and whose
 * real `git log` arguments are shown under it. Selecting a commit opens its details
 * and actions in the right-hand pane.
 */
export function GitGraphTab({ view, onOpenFile }: GitGraphTabProps) {
  const { state } = view
  const root = state?.root ?? null
  const [query, setQuery] = useState('')
  const [applied, setApplied] = useState('')
  const [scope, setScope] = useState<GitGraphScope>('all')
  const [tick, setTick] = useState(0)
  const [commits, setCommits] = useState<GitGraphCommit[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [argsPreview, setArgsPreview] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewH, setViewH] = useState(360)
  const listRef = useRef<HTMLDivElement | null>(null)
  const reqRef = useRef(0)
  const moreInFlight = useRef(false)

  // Typing is debounced into one query per pause; Enter applies immediately.
  useEffect(() => {
    const t = window.setTimeout(() => setApplied(query), 250)
    return () => window.clearTimeout(t)
  }, [query])

  const parsed = useMemo(() => parseGitSearch(applied), [applied])
  const wantSha = parsed.sha

  const baseQuery = useMemo<GitGraphQuery>(() => {
    const ref = parsed.sha ?? parsed.filters.ref
    return { scope, ...parsed.filters, ...(ref ? { ref } : {}) }
  }, [parsed, scope])

  // A filtered result has parents outside the set; those must not open lanes.
  const filtered = Boolean(
    parsed.sha ||
      parsed.filters.messageTerms?.length ||
      parsed.filters.messageRegex ||
      parsed.filters.author ||
      parsed.filters.path ||
      parsed.filters.since ||
      parsed.filters.until ||
      parsed.filters.ref
  )

  // Reload when the repository's refs move (HEAD, branch, upstream, ahead/behind) or on demand.
  const refsKey = `${state?.headSha ?? ''}|${state?.branch ?? ''}|${state?.upstream ?? ''}|${state?.ahead ?? 0}|${state?.behind ?? 0}|${tick}`
  useEffect(() => {
    if (!root || !hasBridge) return
    const id = ++reqRef.current
    setLoading(true)
    setLoadError(null)
    void codexa
      .gitGraph(root, { ...baseQuery, limit: PAGE, skip: 0 })
      .then((page) => {
        if (id !== reqRef.current) return
        setCommits(page.commits)
        setHasMore(page.hasMore)
        setArgsPreview(page.argsPreview)
      })
      .catch((err: unknown) => {
        if (id !== reqRef.current) return
        setCommits([])
        setHasMore(false)
        setLoadError(messageOf(err))
      })
      .finally(() => {
        if (id === reqRef.current) setLoading(false)
      })
  }, [root, baseQuery, refsKey])

  const loadMore = useCallback((): void => {
    if (!root || !hasBridge || !hasMore || loading || moreInFlight.current) return
    moreInFlight.current = true
    const id = reqRef.current
    void codexa
      .gitGraph(root, { ...baseQuery, limit: PAGE, skip: commits.length })
      .then((page) => {
        if (id !== reqRef.current) return
        setCommits((cur) => {
          const seen = new Set(cur.map((c) => c.sha))
          return [...cur, ...page.commits.filter((c) => !seen.has(c.sha))]
        })
        setHasMore(page.hasMore)
      })
      .catch((err) => {
        swallow(err, 'ui.git_graph_load_more_failed', { root })
      })
      .finally(() => {
        moreInFlight.current = false
      })
  }, [root, baseQuery, hasMore, loading, commits.length])

  // Keep a selection: a SHA search lands on that commit; otherwise keep the current one or take the newest.
  useEffect(() => {
    if (commits.length === 0) {
      setSelected(null)
      return
    }
    setSelected((cur) => {
      if (wantSha) {
        const hit = commits.find((c) => c.sha.startsWith(wantSha))
        if (hit) return hit.sha
      }
      if (cur && commits.some((c) => c.sha === cur)) return cur
      return commits[0]?.sha ?? null
    })
  }, [commits, wantSha])

  // Measure the viewport so the virtual window covers the visible rows.
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const measure = (): void => setViewH(el.clientHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Near the end of what is loaded: fetch the next page without waiting for a click.
  useEffect(() => {
    if (!hasMore) return
    const nearEnd = scrollTop + viewH >= commits.length * ROW_H - ROW_H * 12
    if (nearEnd) loadMore()
  }, [scrollTop, viewH, commits.length, hasMore, loadMore])

  const layout = useMemo(
    () => layoutGraph(commits.map((c) => ({ sha: c.sha, parents: c.parents })), { knownParentsOnly: filtered }),
    [commits, filtered]
  )
  const graphW = Math.max(1, layout.laneCount) * LANE_W + 4
  const headSha = state?.headSha ?? ''

  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN)
  const last = Math.min(commits.length - 1, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN)
  const visible: number[] = []
  for (let i = first; i <= last; i++) visible.push(i)

  const select = (sha: string): void => setSelected(sha)
  const selectedIndex = selected ? commits.findIndex((c) => c.sha === selected) : -1
  const selectedCommit = selectedIndex >= 0 ? commits[selectedIndex] : undefined

  const onScroll = (e: UIEvent<HTMLDivElement>): void => setScrollTop(e.currentTarget.scrollTop)

  const onListKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    if (commits.length === 0) return
    const cur = selectedIndex < 0 ? 0 : selectedIndex
    const next = Math.min(commits.length - 1, Math.max(0, cur + (e.key === 'ArrowDown' ? 1 : -1)))
    const nextCommit = commits[next]
    if (!nextCommit) return
    select(nextCommit.sha)
    const el = listRef.current
    if (el) {
      const top = next * ROW_H
      if (top < el.scrollTop) el.scrollTop = top
      else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight
    }
  }

  const emptyText = loadError
    ? loadError
    : loading
      ? 'Loading history…'
      : state?.unborn
        ? 'No commits yet. Make the first commit to see history here.'
        : applied.trim()
          ? 'No commits match this search. Try fewer terms, or widen the scope.'
          : 'No commits to show.'

  return (
    <div className="cdx-gg">
      <div className="cdx-gg__bar">
        <div className="cdx-gg__search">
          <input
            className="cdx-gg__input"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') setApplied(query)
            }}
            placeholder='Search: "fix login last week", author:alice, path:src/auth, or a commit SHA'
            aria-label="Search commits"
          />
          <select
            className="cdx-git__select"
            value={scope}
            onChange={(e) => setScope(e.target.value as GitGraphScope)}
            aria-label="Commit scope"
          >
            {SCOPES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
          {query && (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setQuery('')
                setApplied('')
              }}
            >
              Clear
            </Button>
          )}
          <Button size="xs" variant="ghost" iconOnly aria-label="Reload history" title="Reload history" onClick={() => setTick((t) => t + 1)}>
            <RefreshCw size={12} />
          </Button>
          {loading && <span className="cdx-git__stat">Loading…</span>}
        </div>
        {parsed.chips.length > 0 && (
          <div className="cdx-gg__chips" aria-label="What the search means">
            {parsed.chips.map((c) => (
              <span key={`${c.label}:${c.value}`} className="cdx-gg__chip">
                <b>{c.label}</b> {c.value}
              </span>
            ))}
          </div>
        )}
        {argsPreview && (
          <div className="cdx-gg__args" title="The exact git command this view ran">
            {argsPreview}
          </div>
        )}
      </div>

      <div className="cdx-gg__main">
        <div
          className="cdx-gg__list"
          ref={listRef}
          onScroll={onScroll}
          onKeyDown={onListKey}
          role="listbox"
          aria-label="Commit history"
          aria-activedescendant={selected ? `commit-${selected}` : undefined}
          tabIndex={0}
        >
          <div
            className="cdx-gg__canvas"
            style={commits.length > 0 ? { height: commits.length * ROW_H + (hasMore ? ROW_H : 0) } : undefined}
          >
            {commits.length === 0 ? (
              <p className="cdx-git__empty">{emptyText}</p>
            ) : (
              <>
                {visible.map((i) => {
                  const commit = commits[i]
                  const row = layout.rows[i]
                  if (!commit || !row) return null
                  return (
                    <GraphRowView
                      key={commit.sha}
                      commit={commit}
                      row={row}
                      top={i * ROW_H}
                      graphW={graphW}
                      isHead={commit.sha === headSha}
                      selected={commit.sha === selected}
                      onSelect={select}
                    />
                  )
                })}
                {hasMore && (
                  <div className="cdx-gg__more" style={{ top: commits.length * ROW_H, height: ROW_H }}>
                    <Button size="xs" variant="ghost" disabled={loading} onClick={loadMore}>
                      Load more commits
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        <aside className="cdx-gg__details" aria-label="Commit details">
          {selectedCommit && root ? (
            <CommitDetails
              key={selectedCommit.sha}
              view={view}
              root={root}
              sha={selectedCommit.sha}
              onMutated={() => setTick((t) => t + 1)}
              onOpenFile={onOpenFile}
            />
          ) : (
            <p className="cdx-git__empty">Select a commit to see what it changed and act on it.</p>
          )}
        </aside>
      </div>
    </div>
  )
}

interface GraphRowViewProps {
  commit: GitGraphCommit
  row: GraphRow
  top: number
  graphW: number
  isHead: boolean
  selected: boolean
  onSelect: (sha: string) => void
}

function GraphRowView({ commit, row, top, graphW, isHead, selected, onSelect }: GraphRowViewProps) {
  return (
    <div
      id={`commit-${commit.sha}`}
      className={`cdx-gg__row${selected ? ' cdx-gg__row--sel' : ''}`}
      style={{ top }}
      role="option"
      aria-selected={selected}
      title={commit.subject}
      onClick={() => onSelect(commit.sha)}
    >
      <GraphCell row={row} width={graphW} isHead={isHead} />
      <div className="cdx-gg__text">
        <span className="cdx-gg__subject">{commit.subject || '(no message)'}</span>
        {commit.refs.length > 0 && <RefBadges refs={commit.refs} />}
      </div>
      <span className="cdx-gg__author" title={commit.email}>
        {commit.author}
      </span>
      <span className="cdx-gg__date" title={fullDate(commit.authorDate)}>
        {ago(commit.authorDate)}
      </span>
      <span className="cdx-gg__sha">{commit.shortSha}</span>
    </div>
  )
}

/** One row of the lane graph, drawn from that row's own record only. */
function GraphCell({ row, width, isHead }: { row: GraphRow; width: number; isHead: boolean }) {
  const x = (lane: number): number => lane * LANE_W + LANE_W / 2
  const mid = ROW_H / 2
  const nx = x(row.lane)
  const nodeColor = laneColor(row.lane)
  return (
    <svg className="cdx-gg__graph" width={width} height={ROW_H} viewBox={`0 0 ${width} ${ROW_H}`} aria-hidden="true">
      {row.through.map((l) => (
        <line key={`t${l}`} x1={x(l)} y1={0} x2={x(l)} y2={ROW_H} stroke={laneColor(l)} strokeWidth={1.6} />
      ))}
      {row.incoming.map((l) => (
        <path
          key={`i${l}`}
          d={l === row.lane ? `M ${nx} 0 L ${nx} ${mid}` : `M ${x(l)} 0 Q ${x(l)} ${mid} ${nx} ${mid}`}
          fill="none"
          stroke={laneColor(l)}
          strokeWidth={1.6}
        />
      ))}
      {row.outgoing.map((l) => (
        <path
          key={`o${l}`}
          d={l === row.lane ? `M ${nx} ${mid} L ${nx} ${ROW_H}` : `M ${nx} ${mid} Q ${nx} ${ROW_H} ${x(l)} ${ROW_H}`}
          fill="none"
          stroke={laneColor(l)}
          strokeWidth={1.6}
        />
      ))}
      {isHead && <circle cx={nx} cy={mid} r={6.5} fill="none" stroke="#fde68a" strokeWidth={1.2} />}
      <circle
        cx={nx}
        cy={mid}
        r={row.isMerge ? 3.4 : 4}
        fill={row.isMerge ? 'none' : nodeColor}
        stroke={nodeColor}
        strokeWidth={row.isMerge ? 2 : 1}
      />
    </svg>
  )
}

function RefBadges({ refs }: { refs: GitRef[] }) {
  const shown = refs.slice(0, 4)
  const more = refs.length - shown.length
  return (
    <span className="cdx-gg__refs">
      {shown.map((r) => (
        <span key={`${r.kind}:${r.name}`} className={`cdx-gg__ref cdx-gg__ref--${r.kind}`} title={r.name}>
          {r.name}
        </span>
      ))}
      {more > 0 && <span className="cdx-gg__ref">+{more}</span>}
    </span>
  )
}

interface CommitDetailsProps {
  view: GitRepoView
  root: string
  sha: string
  onMutated: () => void
  onOpenFile?: (absPath: string) => void
}

/**
 * One commit: its message, where it lives, the files it changed (each opens a
 * diff below), and the actions that move history. Each destructive action asks
 * first, and the main process enforces the same rule.
 */
function CommitDetails({ view, root, sha, onMutated, onOpenFile }: CommitDetailsProps) {
  const { act } = view
  const [data, setData] = useState<GitCommitDetails | null | undefined>(undefined)
  const [file, setFile] = useState<GitChangedFile | null>(null)
  const [draft, setDraft] = useState<{ kind: 'branch' | 'tag'; value: string } | null>(null)
  const [resetMode, setResetMode] = useState<'soft' | 'mixed' | 'hard'>('mixed')
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa
      .gitCommitDetails(root, sha)
      .then((d) => {
        if (alive) setData(d)
      })
      .catch((err) => {
        swallow(err, 'ui.git_commit_details_failed', { root, sha })
        if (alive) setData(null)
      })
    return () => {
      alive = false
    }
  }, [root, sha])

  const perform = async (op: GitOperation): Promise<boolean> => {
    if (busy) return false
    setBusy(true)
    try {
      const res = await act(op)
      if (res.ok) onMutated()
      return res.ok
    } catch (err) {
      swallow(err, 'ui.git_commit_op_failed', { op: op.op, sha })
      pushToast(`Git operation failed: ${messageOf(err)}`, 'error')
      return false
    } finally {
      setBusy(false)
    }
  }

  const fire = (p: Promise<unknown>, label: string): void => {
    void p.catch((err) => {
      swallow(err, 'ui.git_commit_action_failed', { label, sha })
      pushToast(`${label} failed: ${messageOf(err)}`, 'error')
    })
  }

  const copySha = async (): Promise<void> => {
    if (!navigator.clipboard?.writeText) {
      pushToast('Clipboard is unavailable in this context', 'error')
      return
    }
    try {
      await navigator.clipboard.writeText(sha)
      pushToast('Copied the commit SHA', 'success', 1800)
    } catch (err) {
      swallow(err, 'ui.clipboard_copy_failed')
      pushToast('Could not copy to the clipboard', 'error')
    }
  }

  const reset = async (): Promise<void> => {
    try {
      const first = await act({ op: 'reset', sha, mode: resetMode })
      if (first.ok) {
        onMutated()
        return
      }
      if (first.code !== 'needs_confirmation') return
      const warning = resetMode === 'hard' ? '\n\nUncommitted changes in tracked files will be lost.' : ''
      const confirmed = await confirmDialog(
        `${first.message}${warning}\n\nReset the current branch to ${sha.slice(0, 7)} (${resetMode})?`,
        { title: 'Reset branch?', confirmLabel: `Reset (${resetMode})` }
      )
      if (!confirmed) return
      const second = await act({ op: 'reset', sha, mode: resetMode, confirmed: true })
      if (second.ok) onMutated()
    } catch (err) {
      swallow(err, 'ui.git_reset_failed', { sha, resetMode })
      pushToast(`Reset failed: ${messageOf(err)}`, 'error')
    }
  }

  const submitDraft = async (): Promise<void> => {
    if (!draft) return
    const name = draft.value.trim()
    if (!name) return
    const ok = await perform(
      draft.kind === 'branch' ? { op: 'branch-create', name, base: sha, checkout: false } : { op: 'tag-create', name, sha }
    )
    if (ok) setDraft(null)
  }

  return (
    <div className={`cdx-gg__d-wrap${file ? ' cdx-gg__d-wrap--diff' : ''}`}>
      {/* Subject and actions stay pinned at the top, whatever the body length. */}
      <div className="cdx-gg__d-top">
        <div className="cdx-gg__d-subject" title={data?.subject || undefined}>
          {data === undefined ? 'Loading commit…' : data === null ? 'This commit could not be read.' : data.subject || '(no message)'}
        </div>

        <div className="cdx-gg__d-actions">
          <Button size="xs" variant="outline" onClick={() => fire(copySha(), 'Copy SHA')}>
            Copy SHA
          </Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => setDraft({ kind: 'branch', value: '' })}>
            Branch here…
          </Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => fire(perform({ op: 'cherry-pick', sha }), 'Cherry-pick')}>
            Cherry-pick
          </Button>
          <Button size="xs" variant="outline" disabled={busy} onClick={() => fire(perform({ op: 'revert', sha }), 'Revert')}>
            Revert
          </Button>
          <Button size="xs" variant="ghost" aria-expanded={more} onClick={() => setMore((v) => !v)}>
            {more ? 'Less' : 'More…'}
          </Button>
        </div>
        {more && (
          <div className="cdx-gg__d-actions">
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              title="Move HEAD to this commit without a branch"
              onClick={() => fire(perform({ op: 'checkout', ref: sha, detach: true }), 'Checkout')}
            >
              Check out (detached)
            </Button>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => setDraft({ kind: 'tag', value: '' })}>
              Tag here…
            </Button>
            <select
              className="cdx-git__select"
              value={resetMode}
              onChange={(e) => setResetMode(e.target.value as 'soft' | 'mixed' | 'hard')}
              aria-label="Reset mode"
              title="soft keeps your changes staged, mixed keeps them unstaged, hard discards them"
            >
              <option value="soft">soft</option>
              <option value="mixed">mixed</option>
              <option value="hard">hard</option>
            </select>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => fire(reset(), 'Reset')}>
              Reset branch here
            </Button>
          </div>
        )}

        {draft && (
          <form
            className="cdx-git__form"
            onSubmit={(e) => {
              e.preventDefault()
              fire(submitDraft(), draft.kind === 'branch' ? 'Create branch' : 'Create tag')
            }}
          >
            <input
              className="cdx-git__text-input cdx-git__text-input--mono"
              autoFocus
              value={draft.value}
              onChange={(e) => setDraft({ kind: draft.kind, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setDraft(null)
              }}
              placeholder={draft.kind === 'branch' ? 'new-branch-name' : 'v1.2.3'}
              aria-label={draft.kind === 'branch' ? 'New branch name' : 'Tag name'}
            />
            <Button size="xs" variant="solid" type="submit" disabled={busy || !draft.value.trim()}>
              {draft.kind === 'branch' ? 'Create branch' : 'Create tag'}
            </Button>
            <Button size="xs" variant="ghost" type="button" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </form>
        )}
      </div>

      {data && (
        <div className="cdx-gg__d-scroll">
          <div className="cdx-gg__d-meta">
            <span className="cdx-git__mono">{data.sha}</span>
            <span>
              {data.author} &lt;{data.email}&gt; · {fullDate(data.authorDate)}
            </span>
            {(data.committer !== data.author || data.commitDate !== data.authorDate) && (
              <span>
                Committed by {data.committer} · {fullDate(data.commitDate)}
              </span>
            )}
            {data.parents.length > 1 && <span>Merge commit</span>}
            {data.branches.length > 0 && <span>On {data.branches.join(', ')}</span>}
            {data.tags.length > 0 && <span>Tags {data.tags.join(', ')}</span>}
            <span>
              {plural(data.files.length, 'file')} · <span className="cdx-git__add">+{data.added}</span>{' '}
              <span className="cdx-git__del">−{data.removed}</span>
            </span>
          </div>
          {data.body && <pre className="cdx-gg__d-body">{data.body}</pre>}
        </div>
      )}

      {data && data.files.length > 0 && (
        <div className="cdx-gg__d-files" role="list" aria-label="Changed files">
          {data.files.map((f) => (
            <button
              key={`${f.oldPath ?? ''}>${f.path}`}
              type="button"
              role="listitem"
              className={`cdx-gg__d-file${file?.path === f.path ? ' cdx-gg__d-file--active' : ''}`}
              onClick={() => setFile(f)}
              title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
            >
              <span className="cdx-gg__d-file-path">{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}</span>
              <span className="cdx-git__add">+{f.added}</span>
              <span className="cdx-git__del">−{f.removed}</span>
            </button>
          ))}
        </div>
      )}

      {file && (
        <CommitFileDiff
          key={`${sha}|${file.path}`}
          root={root}
          sha={sha}
          file={file}
          onClose={() => setFile(null)}
          onOpenFile={onOpenFile}
        />
      )}
    </div>
  )
}

function CommitFileDiff({
  root,
  sha,
  file,
  onClose,
  onOpenFile
}: {
  root: string
  sha: string
  file: GitChangedFile
  onClose: () => void
  onOpenFile?: (absPath: string) => void
}) {
  const [sides, setSides] = useState<GitDiffSides | null | undefined>(undefined)
  const diffId = useMemo(() => nextDiffId(), [])
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa
      .gitDiffSides(root, { kind: 'commit', sha, path: file.path, oldPath: file.oldPath })
      .then((s) => {
        if (alive) setSides(s)
      })
      .catch(() => {
        if (alive) setSides(null)
      })
    return () => {
      alive = false
    }
  }, [root, sha, file.path, file.oldPath])

  if (sides === undefined) return <p className="cdx-git__muted">Loading diff…</p>
  if (!sides) return <p className="cdx-git__muted">No diff is available for this file.</p>
  if (sides.tooLarge || sides.binary) {
    return (
      <p className="cdx-git__muted">
        {sides.binary ? 'Binary file — no line diff.' : 'Too large to show inline.'}{' '}
        {onOpenFile && (
          <button type="button" className="cdx-git__link" onClick={() => onOpenFile(`${root}/${file.path}`)}>
            Open the file
          </button>
        )}
      </p>
    )
  }
  return (
    <div className="cdx-gg__d-diff">
      <DiffPane diffId={diffId} path={`${root}/${file.path}`} before={sides.before} after={sides.after} onClose={onClose} />
    </div>
  )
}

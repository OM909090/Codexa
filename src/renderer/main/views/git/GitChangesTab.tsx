import { useEffect, useMemo, useRef, useState } from 'react'
import type { GitDiffSides, GitFilePatch, GitOperation, GitWorkingTree } from '@shared/gitTypes'
import { buildPartialPatch, changedLineIndices, parseFilePatch, type HunkSelection, type ParsedFilePatch, type PatchHunk } from '@shared/gitPatch'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../../lib/api'
import { confirmDialog } from '../../lib/confirmDialog'
import { errorText } from '../../lib/format'
import { pushToast } from '../../components/Toast'
import { Button } from '../../components/Button'
import { DiffPane } from '../code/DiffPane'
import { nextDiffId } from '../code/helpers'
import type { GitRepoView } from '../../hooks/useGitRepo'
import { ChangeList } from './ChangeList'
import { CommitComposer } from './CommitComposer'
import { plural } from './gitFormat'
import './git.css'

export interface GitChangesTabProps {
  view: GitRepoView
  /** Open a file in the code editor (absolute path). */
  onOpenFile?: (absPath: string) => void
}

interface Selection {
  path: string
  /** Which side of the file is shown: the index (staged) or the worktree (unstaged). */
  staged: boolean
}

type DetailMode = 'hunks' | 'full'

function absPath(root: string, rel: string): string {
  return `${root.replace(/[\\/]+$/, '')}/${rel}`
}

/** Whether the selected side still has changes (the file may have been committed meanwhile). */
function sideExists(tree: GitWorkingTree, sel: Selection): boolean {
  const f = tree.files.find((x) => x.path === sel.path)
  if (!f) return false
  if (f.conflict) return !sel.staged
  if (sel.staged) return f.index !== null && !f.untracked
  return f.untracked || f.worktree !== null
}

function hunkTitle(hunk: PatchHunk): string {
  const head = `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`
  return hunk.section ? `${head} ${hunk.section}` : head
}

/**
 * The file's unified patch for one side, re-read whenever the repository changes
 * (`stamp` is the working tree). Stale results are dropped, so a fast click
 * through files never shows the previous file's hunks.
 */
function useFilePatch(root: string, path: string, staged: boolean, stamp: unknown): { loaded: boolean; patch: GitFilePatch | null } {
  const key = `${path}|${staged}`
  const [st, setSt] = useState<{ key: string; patch: GitFilePatch | null } | null>(null)
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa
      .gitFilePatch(root, path, staged)
      .then((p) => {
        if (alive) setSt({ key, patch: p })
      })
      .catch((err) => {
        swallow(err, 'ui.git_file_patch_failed', { root, path, staged })
        if (alive) setSt({ key, patch: null })
      })
    return () => {
      alive = false
    }
  }, [root, path, staged, key, stamp])
  return st && st.key === key ? { loaded: true, patch: st.patch } : { loaded: false, patch: null }
}

/** Both sides of the file for the full side-by-side diff. */
function useDiffSides(root: string, path: string, staged: boolean, stamp: unknown): { loaded: boolean; sides: GitDiffSides | null } {
  const key = `${path}|${staged}`
  const [st, setSt] = useState<{ key: string; sides: GitDiffSides | null } | null>(null)
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa
      .gitDiffSides(root, { kind: staged ? 'staged' : 'unstaged', path })
      .then((s) => {
        if (alive) setSt({ key, sides: s })
      })
      .catch((err) => {
        swallow(err, 'ui.git_diff_sides_failed', { root, path, staged })
        if (alive) setSt({ key, sides: null })
      })
    return () => {
      alive = false
    }
  }, [root, path, staged, key, stamp])
  return st && st.key === key ? { loaded: true, sides: st.sides } : { loaded: false, sides: null }
}

/**
 * The Changes tab: the change list and commit box on the left, and on the right
 * the selected file, shown as hunks (stage, unstage or discard whole hunks or
 * single lines) or as a full side-by-side diff.
 */
export function GitChangesTab({ view, onOpenFile }: GitChangesTabProps) {
  const { state, tree } = view
  const [picked, setPicked] = useState<Selection | null>(null)
  const current = picked && sideExists(tree, picked) ? picked : null
  const root = state?.root ?? null

  return (
    <div className="cdx-git__split">
      <aside className="cdx-git__split-left" aria-label="Changed files">
        <div className="cdx-git__split-list">
          <ChangeList
            view={view}
            selected={current}
            onSelect={(path, staged) => setPicked({ path, staged })}
          />
        </div>
        <div className="cdx-git__split-commit">
          <CommitComposer view={view} />
        </div>
      </aside>
      <section className="cdx-git__split-right" aria-label="Selected file">
        {current && root ? (
          <FileDetail key={`${current.path}|${current.staged}`} view={view} root={root} sel={current} onOpenFile={onOpenFile} />
        ) : (
          <div className="cdx-git__empty">
            <p>Select a file to review its changes.</p>
            <p>Stage or unstage whole hunks, or tick single lines to stage only part of a file.</p>
          </div>
        )}
      </section>
    </div>
  )
}

interface FileDetailProps {
  view: GitRepoView
  root: string
  sel: Selection
  onOpenFile?: (absPath: string) => void
}

function FileDetail({ view, root, sel, onOpenFile }: FileDetailProps) {
  const { tree, act } = view
  const entry = tree.files.find((f) => f.path === sel.path)
  const conflicted = Boolean(entry?.conflict)
  const untracked = Boolean(entry?.untracked)
  const hunksAllowed = !conflicted && !untracked
  const [mode, setMode] = useState<DetailMode>('hunks')
  const abs = absPath(root, sel.path)
  const label = conflicted ? 'Conflicted' : untracked ? 'Untracked' : sel.staged ? 'Staged' : 'Unstaged'
  const fileAction: GitOperation = sel.staged
    ? { op: 'unstage', paths: [sel.path] }
    : { op: 'stage', paths: [sel.path] }

  return (
    <>
      <div className="cdx-git__detail-head">
        <span className="cdx-git__filename" title={abs}>
          {sel.path}
        </span>
        <span className="cdx-git__stat">{label}</span>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            void act(fileAction).catch((err) => {
              swallow(err, 'ui.git_file_action_failed', { op: fileAction.op })
              pushToast(`Git operation failed: ${errorText(err, 'unknown error')}`, 'error')
            })
          }}
        >
          {conflicted ? 'Mark resolved' : sel.staged ? 'Unstage file' : 'Stage file'}
        </Button>
        {onOpenFile && (
          <Button size="xs" variant="ghost" onClick={() => onOpenFile(abs)}>
            Open
          </Button>
        )}
        {hunksAllowed && (
          <div className="cdx-git__seg" role="group" aria-label="Diff view">
            <button
              type="button"
              className={`cdx-git__seg-btn${mode === 'hunks' ? ' cdx-git__seg-btn--active' : ''}`}
              aria-pressed={mode === 'hunks'}
              onClick={() => setMode('hunks')}
            >
              Hunks
            </button>
            <button
              type="button"
              className={`cdx-git__seg-btn${mode === 'full' ? ' cdx-git__seg-btn--active' : ''}`}
              aria-pressed={mode === 'full'}
              onClick={() => setMode('full')}
            >
              Full diff
            </button>
          </div>
        )}
      </div>

      {conflicted ? (
        <div className="cdx-git__notice cdx-git__notice--error">
          This file has merge conflicts. Resolve the conflict markers in the editor, then choose Mark resolved to stage it.
        </div>
      ) : untracked ? (
        <div className="cdx-git__notice">New file, not tracked yet. Stage it to include it in the next commit.</div>
      ) : null}

      {!conflicted &&
        (mode === 'full' || !hunksAllowed ? (
          <FullBody view={view} root={root} sel={sel} abs={abs} onClose={() => setMode('hunks')} />
        ) : (
          <HunkBody view={view} root={root} sel={sel} />
        ))}
    </>
  )
}

/** The full two-sided diff of one side of the file (Monaco, inline or side-by-side). */
function FullBody({ view, root, sel, abs, onClose }: { view: GitRepoView; root: string; sel: Selection; abs: string; onClose: () => void }) {
  const { loaded, sides } = useDiffSides(root, sel.path, sel.staged, view.tree)
  // Each full diff gets its own model id, tracked stably in a ref per (path, staged)
  // rather than via side-effectful useMemo (which React may discard/re-run).
  const diffKey = `${sel.path}|${sel.staged}`
  const diffIdRef = useRef<{ key: string; id: number } | null>(null)
  if (!diffIdRef.current || diffIdRef.current.key !== diffKey) {
    diffIdRef.current = { key: diffKey, id: nextDiffId() }
  }
  const diffId = diffIdRef.current.id
  if (!loaded) return <p className="cdx-git__empty">Loading the diff…</p>
  if (!sides) return <p className="cdx-git__empty">This file cannot be compared right now.</p>
  if (sides.tooLarge) {
    return <p className="cdx-git__empty">This file is too large to show inline. Open it in the editor instead.</p>
  }
  return (
    <div className="cdx-git__diff">
      <DiffPane diffId={diffId} path={abs} before={sides.before} after={sides.after} onClose={onClose} />
    </div>
  )
}

/**
 * Hunk and line staging. The owner ticks lines (or whole hunks) and the patch for
 * exactly that selection is built by `buildPartialPatch`, then applied with
 * `git apply --cached` (stage/unstage) or to the worktree (discard).
 */
function HunkBody({ view, root, sel }: { view: GitRepoView; root: string; sel: Selection }) {
  const { tree, act } = view
  const { loaded, patch } = useFilePatch(root, sel.path, sel.staged, tree)
  const parsed = useMemo<ParsedFilePatch | null>(() => (patch?.patch ? parseFilePatch(patch.patch) : null), [patch])
  // hunk index → picked changed-line indices. Line numbers belong to one patch text,
  // so the picks reset whenever that text changes.
  const [picks, setPicks] = useState<Map<number, Set<number>>>(() => new Map())
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setPicks(new Map())
  }, [patch?.patch])

  const pickedSelections = useMemo<HunkSelection[]>(
    () =>
      [...picks.entries()]
        .filter(([, lines]) => lines.size > 0)
        .map(([hunk, lines]) => ({ hunk, lines: [...lines] })),
    [picks]
  )
  const pickedCount = useMemo(() => [...picks.values()].reduce((n, set) => n + set.size, 0), [picks])

  const toggleLine = (hunk: number, line: number): void =>
    setPicks((cur) => {
      const next = new Map(cur)
      const set = new Set(next.get(hunk) ?? [])
      if (set.has(line)) set.delete(line)
      else set.add(line)
      if (set.size > 0) next.set(hunk, set)
      else next.delete(hunk)
      return next
    })

  const toggleHunk = (hunk: number, lines: number[]): void =>
    setPicks((cur) => {
      const next = new Map(cur)
      const allOn = lines.length > 0 && lines.every((l) => next.get(hunk)?.has(l))
      if (allOn) next.delete(hunk)
      else next.set(hunk, new Set(lines))
      return next
    })

  const apply = async (selections: HunkSelection[], how: 'stage' | 'unstage' | 'discard'): Promise<void> => {
    if (!parsed || busy) return
    const reverse = how !== 'stage'
    const cached = how !== 'discard'
    const text = buildPartialPatch(parsed, selections, { reverse })
    if (!text) {
      pushToast('That selection changes nothing.', 'info')
      return
    }
    setBusy(true)
    try {
      const make = (confirmed: boolean): GitOperation => ({ op: 'apply-patch', patch: text, cached, reverse, confirmed })
      let res = await act(make(false))
      if (!res.ok && res.code === 'needs_confirmation') {
        const confirmed = await confirmDialog(`${res.message}\n\nDiscard these changes?`, {
          title: 'Discard selected changes?',
          confirmLabel: 'Discard'
        })
        if (!confirmed) return
        res = await act(make(true))
      }
    } catch (err) {
      swallow(err, 'ui.git_patch_apply_failed', { how })
      pushToast(`Failed to ${how} selection: ${errorText(err, 'unknown error')}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const runApply = (selections: HunkSelection[], how: 'stage' | 'unstage' | 'discard'): void => {
    void apply(selections, how).catch((err) => {
      swallow(err, 'ui.git_patch_apply_failed', { how })
      pushToast(`Failed to ${how} selection: ${errorText(err, 'unknown error')}`, 'error')
    })
  }

  if (!loaded) return <p className="cdx-git__empty">Reading the {sel.staged ? 'staged' : 'unstaged'} changes…</p>
  if (!patch) return <p className="cdx-git__empty">Those changes could not be read. Try the full diff.</p>
  if (patch.tooLarge) {
    return <p className="cdx-git__empty">This diff is too large to stage by hunk. Stage the whole file, or use the full diff.</p>
  }
  if (!parsed || !patch.patch) {
    return <p className="cdx-git__empty">No {sel.staged ? 'staged' : 'unstaged'} changes are left in this file.</p>
  }
  if (parsed.binary) {
    return <p className="cdx-git__empty">Binary file. Stage or unstage it as a whole file.</p>
  }

  const total = parsed.hunks.length
  const linesWord = pickedCount === 1 ? 'line' : 'lines'
  return (
    <>
      <div className="cdx-git__subhead cdx-git__toolbar">
        <span className="cdx-git__muted">{plural(total, 'hunk')} · tick lines to take part of a hunk</span>
        <div className="cdx-git__actions">
          <Button
            size="xs"
            variant="outline"
            disabled={busy || pickedCount === 0}
            onClick={() => runApply(pickedSelections, sel.staged ? 'unstage' : 'stage')}
          >
            {sel.staged ? `Unstage ${pickedCount} ${linesWord}` : `Stage ${pickedCount} ${linesWord}`}
          </Button>
          {!sel.staged && (
            <Button size="xs" variant="ghost" disabled={busy || pickedCount === 0} onClick={() => runApply(pickedSelections, 'discard')}>
              Discard {pickedCount} {linesWord}
            </Button>
          )}
        </div>
      </div>
      <div className="cdx-git__hunks">
        {parsed.hunks.map((hunk, hi) => (
          <HunkView
            key={`${hunk.oldStart}:${hunk.newStart}:${hi}`}
            hunk={hunk}
            index={hi}
            staged={sel.staged}
            picked={picks.get(hi)}
            busy={busy}
            onToggleLine={(li) => toggleLine(hi, li)}
            onToggleAll={() => toggleHunk(hi, changedLineIndices(hunk))}
            onWhole={(how) => runApply([{ hunk: hi }], how)}
          />
        ))}
      </div>
    </>
  )
}

interface HunkViewProps {
  hunk: PatchHunk
  index: number
  staged: boolean
  picked: Set<number> | undefined
  busy: boolean
  onToggleLine: (line: number) => void
  onToggleAll: () => void
  onWhole: (how: 'stage' | 'unstage' | 'discard') => void
}

function HunkView({ hunk, index, staged, picked, busy, onToggleLine, onToggleAll, onWhole }: HunkViewProps) {
  const changed = changedLineIndices(hunk)
  const allOn = changed.length > 0 && changed.every((l) => picked?.has(l))
  return (
    <section className="cdx-git__hunk">
      <header className="cdx-git__hunk-head">
        <input
          type="checkbox"
          className="cdx-git__check"
          checked={allOn}
          onChange={onToggleAll}
          aria-label={`Select every changed line in hunk ${index + 1}`}
          title="Select every changed line in this hunk"
        />
        <span className="cdx-git__hunk-title">{hunkTitle(hunk)}</span>
        <div className="cdx-git__hunk-actions">
          {staged ? (
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => onWhole('unstage')}>
              Unstage hunk
            </Button>
          ) : (
            <>
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => onWhole('stage')}>
                Stage hunk
              </Button>
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => onWhole('discard')}>
                Discard hunk
              </Button>
            </>
          )}
        </div>
      </header>
      <ul className="cdx-git__lines">
        {hunk.lines.map((line, li) => {
          const isChange = line.kind === '+' || line.kind === '-'
          const tone = line.kind === '+' ? 'cdx-git__line--add' : line.kind === '-' ? 'cdx-git__line--del' : 'cdx-git__line--ctx'
          const number = line.kind === '-' ? line.oldNo : line.newNo
          return (
            <li key={li} className={`cdx-git__line ${tone}`}>
              <span className="cdx-git__line-sel">
                {isChange && (
                  <input
                    type="checkbox"
                    className="cdx-git__check"
                    checked={picked?.has(li) ?? false}
                    onChange={() => onToggleLine(li)}
                    aria-label={`Select this line in hunk ${index + 1}`}
                  />
                )}
              </span>
              <span className="cdx-git__line-no">{number ?? ''}</span>
              <span className="cdx-git__line-text">{`${line.kind}${line.text}`}</span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

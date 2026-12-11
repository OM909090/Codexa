import { useEffect, useState } from 'react'
import { GitFork } from 'lucide-react'
import type { GitChangedFile, GitComparison, GitDiffSides, GitGraphCommit, GitOpResult, GitOperation, GitStashDetails } from '@shared/gitTypes'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../../lib/api'
import { confirmDialog } from '../../lib/confirmDialog'
import { errorText } from '../../lib/format'
import { Button } from '../../components/Button'
import { pushToast } from '../../components/Toast'
import { DiffPane } from '../code/DiffPane'
import { nextDiffId } from '../code/helpers'
import type { GitRepoView } from '../../hooks/useGitRepo'
import { ago, plural } from './gitFormat'
import { remoteBranchList } from './GitBranchesTab'
import './git.css'

export interface GitPanelProps {
  view: GitRepoView
}

interface Loaded<T> {
  data: T | undefined
  error: string | null
  reload: () => void
}

/**
 * Reads one list from the main process. It re-reads when the repository stamp
 * changes or when `reload` is called, and drops results that arrive late.
 */
function useLoaded<T>(root: string | null, stamp: string, load: (repoRoot: string) => Promise<T>): Loaded<T> {
  const [st, setSt] = useState<{ data: T | undefined; error: string | null }>({ data: undefined, error: null })
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!root || !hasBridge) return
    let alive = true
    load(root)
      .then((data) => {
        if (alive) setSt({ data, error: null })
      })
      .catch((err: unknown) => {
        if (alive) setSt({ data: undefined, error: err instanceof Error ? err.message : String(err) })
      })
    return () => {
      alive = false
    }
    // Only the root, the stamp and an explicit reload decide when to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, stamp, tick])
  return { data: st.data, error: st.error, reload: () => setTick((t) => t + 1) }
}

/**
 * The one way a panel mutates the repository: through the operation channel, then
 * re-read the panel's list. `busy` disables the panel's buttons while a step runs.
 */
function useOps(view: GitRepoView, reload: () => void): { busy: boolean; run: (op: GitOperation) => Promise<GitOpResult> } {
  const [busy, setBusy] = useState(false)
  const run = async (op: GitOperation): Promise<GitOpResult> => {
    setBusy(true)
    try {
      const res = await view.act(op)
      reload()
      return res
    } catch (err) {
      swallow(err, 'ui.git_side_op_failed', { op: op.op })
      const msg = errorText(err, 'Git operation failed')
      pushToast(`Git operation failed: ${msg}`, 'error')
      return { ok: false, message: msg }
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
}

function fireGit(p: Promise<unknown>, label: string): void {
  void p.catch((err) => {
    swallow(err, 'ui.git_side_action_failed', { label })
    pushToast(`${label} failed: ${errorText(err, 'unknown error')}`, 'error')
  })
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/[\\/]+$/, '')
  return norm(a) === norm(b)
}

/** One diff id per mounted diff; the diff pane owns its model lifetime. */
function useDiffId(): number {
  const [id] = useState(() => nextDiffId())
  return id
}

// ── Stashes ────────────────────────────────────────────────────────────────

/** Changes a stash holds: its tracked files, and the untracked files it carries. */
function StashFiles({ root, index }: { root: string; index: number }) {
  const [st, setSt] = useState<{ index: number; data: GitStashDetails | null } | null>(null)
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa
      .gitStashDetails(root, index)
      .then((d) => {
        if (alive) setSt({ index, data: d })
      })
      .catch((err) => {
        swallow(err, 'ui.git_stash_details_failed', { root, index })
        if (alive) setSt({ index, data: null })
      })
    return () => {
      alive = false
    }
  }, [root, index])
  if (!st || st.index !== index) return <p className="cdx-git__muted">Reading the stash…</p>
  if (!st.data) return <p className="cdx-git__muted">This stash could not be read.</p>
  return (
    <div className="cdx-gg__d-files">
      {st.data.files.length === 0 && st.data.untracked.length === 0 && (
        <p className="cdx-git__muted">This stash holds no file changes.</p>
      )}
      {st.data.files.map((f) => (
        <div key={f.path} className="cdx-gg__d-file">
          <span className="cdx-gg__d-file-path">{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}</span>
          <span className="cdx-git__add">+{f.added}</span>
          <span className="cdx-git__del">−{f.removed}</span>
        </div>
      ))}
      {st.data.untracked.length > 0 && (
        <p className="cdx-git__muted">Also holds {plural(st.data.untracked.length, 'untracked file')}.</p>
      )}
    </div>
  )
}

/** Stash the working tree; apply, pop, branch from or drop existing stashes. */
export function StashesPanel({ view }: GitPanelProps) {
  const { state } = view
  const root = state?.root ?? null
  const stamp = `${state?.stashCount ?? 0}|${state?.headSha ?? ''}`
  const stashes = useLoaded(root, stamp, (r) => codexa.gitRepoStashList(r))
  const { busy, run } = useOps(view, stashes.reload)
  const [open, setOpen] = useState<number | null>(null)
  const [message, setMessage] = useState('')
  const [withUntracked, setWithUntracked] = useState(true)
  const [keepStaged, setKeepStaged] = useState(false)
  const [branchFor, setBranchFor] = useState<{ index: number; value: string } | null>(null)
  if (!state || !state.isRepo || !root) return null

  const dirty = state.changes.staged + state.changes.unstaged + state.changes.untracked + state.changes.conflicted > 0

  const stash = async (): Promise<void> => {
    const res = await run({
      op: 'stash-push',
      message: message.trim() || undefined,
      includeUntracked: withUntracked,
      keepIndex: keepStaged
    })
    if (res.ok) setMessage('')
  }

  const drop = async (index: number): Promise<void> => {
    let res = await run({ op: 'stash-drop', index })
    if (!res.ok && res.code === 'needs_confirmation') {
      const confirmed = await confirmDialog(`${res.message}\n\nDrop stash@{${index}}?`, {
        title: 'Drop stash?',
        confirmLabel: 'Drop stash'
      })
      if (!confirmed) return
      res = await run({ op: 'stash-drop', index, confirmed: true })
    }
    if (res.ok) setOpen(null)
  }

  const branchFromStash = async (): Promise<void> => {
    if (!branchFor) return
    const branch = branchFor.value.trim()
    if (!branch) return
    const res = await run({ op: 'stash-branch', index: branchFor.index, branch })
    if (res.ok) setBranchFor(null)
  }

  return (
    <div className="cdx-git__section">
      <div className="cdx-git__form">
        <input
          className="cdx-git__text-input"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder="Stash message (optional)"
          aria-label="Stash message"
        />
        <label className="cdx-git__check-label">
          <input type="checkbox" checked={withUntracked} onChange={(e) => setWithUntracked(e.target.checked)} />
          include untracked
        </label>
        <label className="cdx-git__check-label">
          <input type="checkbox" checked={keepStaged} onChange={(e) => setKeepStaged(e.target.checked)} />
          keep staged
        </label>
        <Button
          size="xs"
          variant="solid"
          disabled={busy || !dirty}
          title={dirty ? 'Set the changes aside and leave a clean tree' : 'There are no changes to stash'}
          onClick={() => fireGit(stash(), 'Stash changes')}
        >
          Stash changes
        </Button>
      </div>

      {stashes.error && <p className="cdx-git__notice cdx-git__notice--error">{stashes.error}</p>}
      {stashes.data === undefined && !stashes.error && <p className="cdx-git__muted">Loading stashes…</p>}
      {stashes.data && stashes.data.length === 0 && (
        <p className="cdx-git__muted">No stashes. Stash changes to set them aside and get a clean tree.</p>
      )}
      {stashes.data && stashes.data.length > 0 && (
        <ul className="cdx-git__rows">
          {stashes.data.map((s) => {
            const isOpen = open === s.index
            return (
              <li key={s.index} className="cdx-git__item">
                <div className="cdx-git__row">
                  <button
                    type="button"
                    className="cdx-git__row-body"
                    aria-expanded={isOpen}
                    onClick={() => setOpen(isOpen ? null : s.index)}
                  >
                    <span className="cdx-git__row-name">{s.message || `stash@{${s.index}}`}</span>
                    <span className="cdx-git__row-meta">
                      {`stash@{${s.index}}`} · {s.branch || 'no branch'} · {ago(s.timestamp)}
                    </span>
                  </button>
                </div>
                {isOpen && (
                  <>
                    <StashFiles root={root} index={s.index} />
                    <div className="cdx-git__row-actions cdx-git__row-actions--open">
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => fireGit(run({ op: 'stash-apply', index: s.index }), 'Apply stash')}>
                        Apply
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        title="Apply and remove the stash"
                        onClick={() => fireGit(run({ op: 'stash-apply', index: s.index, pop: true }), 'Pop stash')}
                      >
                        Pop
                      </Button>
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => setBranchFor({ index: s.index, value: '' })}>
                        Branch from stash…
                      </Button>
                      <Button size="xs" variant="ghost" disabled={busy} onClick={() => fireGit(drop(s.index), 'Drop stash')}>
                        Drop…
                      </Button>
                    </div>
                    {branchFor?.index === s.index && (
                      <form
                        className="cdx-git__form"
                        onSubmit={(e) => {
                          e.preventDefault()
                          fireGit(branchFromStash(), 'Branch from stash')
                        }}
                      >
                        <input
                          className="cdx-git__text-input cdx-git__text-input--mono"
                          value={branchFor.value}
                          onChange={(e) => setBranchFor({ index: s.index, value: e.target.value })}
                          placeholder="new-branch-name"
                          aria-label="New branch name"
                          autoFocus
                        />
                        <Button size="xs" variant="solid" type="submit" disabled={busy || !branchFor.value.trim()}>
                          Create branch
                        </Button>
                        <Button size="xs" variant="ghost" type="button" onClick={() => setBranchFor(null)}>
                          Cancel
                        </Button>
                      </form>
                    )}
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

// ── Remotes ────────────────────────────────────────────────────────────────

/** Remotes: fetch one, rename it, change its URL, add or remove it. */
export function RemotesPanel({ view }: GitPanelProps) {
  const { state } = view
  const root = state?.root ?? null
  const stamp = `${state?.remotes.join(',') ?? ''}|${state?.lastFetchAt ?? 0}`
  const remotes = useLoaded(root, stamp, (r) => codexa.gitRepoRemotes(r))
  const { busy, run } = useOps(view, remotes.reload)
  const [open, setOpen] = useState<string | null>(null)
  const [addName, setAddName] = useState('')
  const [addUrl, setAddUrl] = useState('')
  const [editing, setEditing] = useState<{ kind: 'rename' | 'url'; name: string; value: string } | null>(null)
  if (!state || !state.isRepo) return null

  const add = async (): Promise<void> => {
    const name = addName.trim()
    const url = addUrl.trim()
    if (!name || !url) return
    const res = await run({ op: 'remote-add', name, url })
    if (res.ok) {
      setAddName('')
      setAddUrl('')
    }
  }

  const remove = async (name: string): Promise<void> => {
    let res = await run({ op: 'remote-remove', name })
    if (!res.ok && res.code === 'needs_confirmation') {
      const confirmed = await confirmDialog(`${res.message}\n\nRemove the remote ${name}?`, {
        title: 'Remove remote?',
        confirmLabel: 'Remove remote'
      })
      if (!confirmed) return
      res = await run({ op: 'remote-remove', name, confirmed: true })
    }
    if (res.ok) setOpen(null)
  }

  const applyEdit = async (): Promise<void> => {
    if (!editing) return
    const value = editing.value.trim()
    if (!value) return
    const res =
      editing.kind === 'rename'
        ? await run({ op: 'remote-rename', from: editing.name, to: value })
        : await run({ op: 'remote-set-url', name: editing.name, url: value })
    if (res.ok) setEditing(null)
  }

  return (
    <div className="cdx-git__section">
      <form
        className="cdx-git__form"
        onSubmit={(e) => {
          e.preventDefault()
          fireGit(add(), 'Add remote')
        }}
      >
        <input
          className="cdx-git__text-input cdx-git__text-input--mono cdx-git__text-input--short"
          value={addName}
          onChange={(e) => setAddName(e.target.value)}
          placeholder="origin"
          aria-label="Remote name"
        />
        <input
          className="cdx-git__text-input cdx-git__text-input--mono"
          value={addUrl}
          onChange={(e) => setAddUrl(e.target.value)}
          placeholder="git@host:owner/repo.git or https://…"
          aria-label="Remote URL"
        />
        <Button size="xs" variant="solid" type="submit" disabled={busy || !addName.trim() || !addUrl.trim()}>
          Add remote
        </Button>
      </form>

      {editing && (
        <form
          className="cdx-git__form"
          onSubmit={(e) => {
            e.preventDefault()
            fireGit(applyEdit(), 'Update remote')
          }}
        >
          <span className="cdx-git__stat">{editing.kind === 'rename' ? `Rename ${editing.name}` : `URL of ${editing.name}`}</span>
          <input
            className="cdx-git__text-input cdx-git__text-input--mono"
            value={editing.value}
            onChange={(e) => setEditing({ ...editing, value: e.target.value })}
            aria-label={editing.kind === 'rename' ? 'New remote name' : 'New remote URL'}
            autoFocus
          />
          <Button size="xs" variant="solid" type="submit" disabled={busy || !editing.value.trim()}>
            Apply
          </Button>
          <Button size="xs" variant="ghost" type="button" onClick={() => setEditing(null)}>
            Cancel
          </Button>
        </form>
      )}

      {remotes.error && <p className="cdx-git__notice cdx-git__notice--error">{remotes.error}</p>}
      {remotes.data && remotes.data.length === 0 && <p className="cdx-git__muted">No remotes. Add one above to push and pull.</p>}
      {remotes.data && remotes.data.length > 0 && (
        <ul className="cdx-git__rows">
          {remotes.data.map((r) => {
            const isOpen = open === r.name
            return (
              <li key={r.name} className="cdx-git__item">
                <div className="cdx-git__row">
                  <button type="button" className="cdx-git__row-body" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.name)}>
                    <span className="cdx-git__row-name">{r.name}</span>
                    <span className="cdx-git__remote-url">{r.url}</span>
                  </button>
                </div>
                {isOpen && (
                  <div className="cdx-git__row-actions cdx-git__row-actions--open">
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => fireGit(run({ op: 'fetch', remote: r.name, prune: true }), 'Fetch remote')}>
                      Fetch
                    </Button>
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => setEditing({ kind: 'rename', name: r.name, value: r.name })}>
                      Rename…
                    </Button>
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => setEditing({ kind: 'url', name: r.name, value: r.url })}>
                      Change URL…
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => fireGit(remove(r.name), 'Remove remote')}>
                      Remove…
                    </Button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

// ── Worktrees ──────────────────────────────────────────────────────────────

export interface WorktreesPanelProps extends GitPanelProps {
  /** Open another worktree of this repository as the project. */
  onOpenProject?: (path: string) => void
}

/**
 * Linked worktrees: one folder per branch, so several can be worked on at once.
 * The main checkout cannot be removed, and neither can the worktree this window has open.
 */
export function WorktreesPanel({ view, onOpenProject }: WorktreesPanelProps) {
  const { state } = view
  const root = state?.root ?? null
  const stamp = `${state?.commonDir ?? ''}|${state?.headSha ?? ''}|${state?.branch ?? ''}`
  const worktrees = useLoaded(root, stamp, (r) => codexa.gitRepoWorktrees(r))
  const branches = useLoaded(root, stamp, async (r) => (await codexa.gitRepoBranches(r)).local.map((b) => b.name))
  const { busy, run } = useOps(view, () => {
    worktrees.reload()
    branches.reload()
  })
  const [open, setOpen] = useState<string | null>(null)
  const [newBranch, setNewBranch] = useState('')
  const [existing, setExisting] = useState(false)
  const [base, setBase] = useState('')
  const [created, setCreated] = useState<string | null>(null)
  if (!state || !state.isRepo) return null

  const mainRoot = state.commonDir.replace(/[\\/]\.git[\\/]?$/, '')
  const localNames = branches.data ?? []

  const create = async (): Promise<void> => {
    const branch = newBranch.trim()
    if (!branch) return
    const res = await run({
      op: 'worktree-add',
      branch,
      existing,
      ...(!existing && base ? { base } : {})
    })
    if (res.ok) {
      setCreated(res.path ?? null)
      setNewBranch('')
      setBase('')
    }
  }

  const remove = async (path: string): Promise<void> => {
    let res = await run({ op: 'worktree-remove', path })
    if (!res.ok && res.code === 'needs_confirmation') {
      const confirmed = await confirmDialog(`${res.message}\n\nRemove ${path}?`, {
        title: 'Remove worktree?',
        confirmLabel: 'Remove'
      })
      if (!confirmed) return
      res = await run({ op: 'worktree-remove', path, confirmed: true })
      if (!res.ok && /modified|untracked|local changes/i.test(`${res.message} ${res.detail ?? ''}`)) {
        const forceConfirmed = await confirmDialog(
          `${path} has uncommitted changes.\n\nRemove it anyway? Those changes are lost.`,
          { title: 'Force-remove dirty worktree?', confirmLabel: 'Force remove' }
        )
        if (!forceConfirmed) return
        res = await run({ op: 'worktree-remove', path, force: true, confirmed: true })
      }
    }
    if (res.ok) setOpen(null)
  }

  return (
    <div className="cdx-git__section">
      <div className="cdx-git__subhead">
        <span className="cdx-git__section-title">Worktrees · {worktrees.data?.length ?? 0}</span>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          title="Forget worktrees whose folder no longer exists"
          onClick={() => fireGit(run({ op: 'worktree-prune' }), 'Prune worktrees')}
        >
          Prune
        </Button>
      </div>

      <form
        className="cdx-git__form"
        onSubmit={(e) => {
          e.preventDefault()
          fireGit(create(), 'Create worktree')
        }}
      >
        {existing ? (
          <select className="cdx-git__select" value={newBranch} onChange={(e) => setNewBranch(e.target.value)} aria-label="Existing branch">
            <option value="">Choose a branch…</option>
            {localNames.map((n) => (
              <option key={`wt:${n}`} value={n}>
                {n}
              </option>
            ))}
          </select>
        ) : (
          <>
            <input
              className="cdx-git__text-input cdx-git__text-input--mono"
              value={newBranch}
              onChange={(e) => setNewBranch(e.target.value)}
              placeholder="new-branch-for-worktree"
              aria-label="New branch name"
            />
            <select className="cdx-git__select" value={base} onChange={(e) => setBase(e.target.value)} aria-label="Start from">
              <option value="">From HEAD</option>
              {localNames.map((n) => (
                <option key={`base:${n}`} value={n}>
                  from {n}
                </option>
              ))}
            </select>
          </>
        )}
        <label className="cdx-git__check-label">
          <input type="checkbox" checked={existing} onChange={(e) => setExisting(e.target.checked)} />
          existing branch
        </label>
        <Button size="xs" variant="solid" type="submit" leading={<GitFork size={12} />} disabled={busy || !newBranch.trim()}>
          Create worktree
        </Button>
      </form>

      {created && (
        <div className="cdx-git__notice">
          Created a worktree at {created}.{' '}
          {onOpenProject && (
            <button type="button" className="cdx-git__link" onClick={() => onOpenProject(created)}>
              Open it
            </button>
          )}
        </div>
      )}
      {worktrees.error && <p className="cdx-git__notice cdx-git__notice--error">{worktrees.error}</p>}

      {worktrees.data && worktrees.data.length > 0 && (
        <ul className="cdx-git__rows">
          {worktrees.data.map((w) => {
            const isMain = samePath(w.path, mainRoot)
            const isOpen = open === w.path
            const label = w.branch || `detached at ${w.head.slice(0, 7) || 'HEAD'}`
            const tags = [w.current ? 'this window' : '', isMain ? 'main checkout' : '', w.exists ? '' : 'missing'].filter(Boolean)
            return (
              <li key={w.path} className="cdx-git__item">
                <div className={`cdx-git__row${w.current ? ' cdx-git__row--current' : ''}`}>
                  <span className="cdx-git__dot" aria-hidden="true" />
                  <button type="button" className="cdx-git__row-body" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : w.path)}>
                    <span className="cdx-git__row-name">
                      {label}
                      {tags.length > 0 ? ` · ${tags.join(' · ')}` : ''}
                    </span>
                    <span className="cdx-git__remote-url">{w.path}</span>
                  </button>
                </div>
                {isOpen && (
                  <div className="cdx-git__row-actions cdx-git__row-actions--open">
                    {!w.current && w.exists && onOpenProject && (
                      <Button size="xs" variant="outline" onClick={() => onOpenProject(w.path)}>
                        Open
                      </Button>
                    )}
                    {!isMain && !w.current && (
                      <Button size="xs" variant="ghost" disabled={busy} onClick={() => fireGit(remove(w.path), 'Remove worktree')}>
                        Remove…
                      </Button>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

// ── Compare ────────────────────────────────────────────────────────────────

function CommitLines({ title, commits }: { title: string; commits: GitGraphCommit[] }) {
  return (
    <section>
      <div className="cdx-git__section-title">
        {title} · {commits.length}
      </div>
      {commits.length === 0 ? (
        <p className="cdx-git__muted">None.</p>
      ) : (
        <ul className="cdx-git__rows">
          {commits.map((c) => (
            <li key={c.sha} className="cdx-git__commit-line">
              <span className="cdx-git__commit-sha">{c.shortSha}</span>
              <span className="cdx-git__commit-subject">{c.subject}</span>
              <span className="cdx-git__stat">{ago(c.authorDate)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function RefFileDiff({
  root,
  from,
  to,
  file,
  onClose
}: {
  root: string
  from: string
  to: string
  file: GitChangedFile
  onClose: () => void
}) {
  const [sides, setSides] = useState<GitDiffSides | null | undefined>(undefined)
  const diffId = useDiffId()
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa
      .gitDiffSides(root, { kind: 'refs', from, to, path: file.path, oldPath: file.oldPath })
      .then((s) => {
        if (alive) setSides(s)
      })
      .catch((err) => {
        swallow(err, 'ui.git_ref_diff_failed', { root, from, to, path: file.path })
        if (alive) setSides(null)
      })
    return () => {
      alive = false
    }
  }, [root, from, to, file.path, file.oldPath])
  if (sides === undefined) return <p className="cdx-git__muted">Loading diff…</p>
  if (!sides) return <p className="cdx-git__muted">No diff is available for this file.</p>
  if (sides.tooLarge || sides.binary) {
    return <p className="cdx-git__muted">{sides.binary ? 'Binary file — no line diff.' : 'Too large to show inline.'}</p>
  }
  return (
    <div className="cdx-git__diff">
      <DiffPane diffId={diffId} path={`${root}/${file.path}`} before={sides.before} after={sides.after} onClose={onClose} />
    </div>
  )
}

/** Two refs side by side: the commits each has that the other lacks, and the files that differ. */
export function ComparePanel({ view }: GitPanelProps) {
  const { state } = view
  const root = state?.root ?? null
  const stamp = `${state?.headSha ?? ''}|${state?.branch ?? ''}|${state?.stashCount ?? 0}|${state?.ahead ?? 0}|${state?.behind ?? 0}`
  const refs = useLoaded(root, stamp, async (r) => {
    const [b, tags] = await Promise.all([codexa.gitRepoBranches(r), codexa.gitRepoTags(r)])
    const names = ['HEAD', ...b.local.map((x) => x.name), ...remoteBranchList(b.remote).map((x) => x.name), ...tags.map((t) => t.name)]
    return [...new Set(names)]
  })
  const [fromPick, setFromPick] = useState('')
  const [toPick, setToPick] = useState('')
  const [file, setFile] = useState<GitChangedFile | null>(null)
  const [cmp, setCmp] = useState<{ key: string; data: GitComparison | null } | null>(null)

  const list = refs.data ?? []
  const fallbackFrom = list.includes('main') ? 'main' : list.includes('master') ? 'master' : 'HEAD'
  const from = fromPick || fallbackFrom
  const to = toPick || state?.branch || 'HEAD'
  const key = `${from}..${to}`

  // Every hook runs before the early return, so the hook order never changes.
  useEffect(() => {
    if (!root || !hasBridge || !from || !to) return
    let alive = true
    void codexa
      .gitCompareRefs(root, from, to)
      .then((d) => {
        if (alive) setCmp({ key, data: d })
      })
      .catch((err) => {
        swallow(err, 'ui.git_compare_refs_failed', { root, from, to })
        if (alive) setCmp({ key, data: null })
      })
    return () => {
      alive = false
    }
  }, [root, from, to, key, stamp])

  useEffect(() => {
    setFile(null)
  }, [key])

  if (!state || !state.isRepo || !root) return null

  const result = cmp && cmp.key === key ? cmp.data : undefined
  const picker = (value: string, set: (v: string) => void, label: string) => (
    <select className="cdx-git__select" value={value} onChange={(e) => set(e.target.value)} aria-label={label}>
      {list.map((n) => (
        <option key={`${label}:${n}`} value={n}>
          {n}
        </option>
      ))}
    </select>
  )

  return (
    <div className="cdx-git__section">
      <div className="cdx-git__pair">
        <span className="cdx-git__stat">From</span>
        {picker(from, setFromPick, 'Compare from')}
        <span className="cdx-git__stat">to</span>
        {picker(to, setToPick, 'Compare to')}
      </div>

      {result === undefined && <p className="cdx-git__muted">Comparing…</p>}
      {result === null && <p className="cdx-git__notice cdx-git__notice--error">These two refs cannot be compared.</p>}
      {result && (
        <>
          <div className="cdx-git__ahead-behind">
            <span>
              {plural(result.ahead.length, 'commit')} in {to} not in {from}
            </span>
            <span>
              {plural(result.behind.length, 'commit')} in {from} not in {to}
            </span>
          </div>
          <div className="cdx-git__stat">
            Merge base <span className="cdx-git__mono">{result.mergeBase.slice(0, 7) || '—'}</span> · {plural(result.files.length, 'file')} ·{' '}
            <span className="cdx-git__add">+{result.added}</span> <span className="cdx-git__del">−{result.removed}</span>
          </div>
          <CommitLines title={`In ${to}, not in ${from}`} commits={result.ahead} />
          <CommitLines title={`In ${from}, not in ${to}`} commits={result.behind} />
          {result.files.length > 0 && (
            <div className="cdx-gg__d-files" role="list" aria-label="Files that differ">
              {result.files.map((f) => (
                <button
                  key={`${f.oldPath ?? ''}>${f.path}`}
                  type="button"
                  role="listitem"
                  className={`cdx-gg__d-file${file?.path === f.path ? ' cdx-gg__d-file--active' : ''}`}
                  onClick={() => setFile(f)}
                >
                  <span className="cdx-gg__d-file-path">{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}</span>
                  <span className="cdx-git__add">+{f.added}</span>
                  <span className="cdx-git__del">−{f.removed}</span>
                </button>
              ))}
            </div>
          )}
          {file && <RefFileDiff key={`${key}|${file.path}`} root={root} from={from} to={to} file={file} onClose={() => setFile(null)} />}
        </>
      )}
    </div>
  )
}

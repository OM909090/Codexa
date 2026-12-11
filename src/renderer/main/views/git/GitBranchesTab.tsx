import { useEffect, useState } from 'react'
import { GitBranchPlus } from 'lucide-react'
import type { GitBranches, GitLocalBranch, GitOpResult, GitOperation, GitRemoteBranch, GitTag } from '@shared/gitTypes'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../../lib/api'
import { confirmDialog } from '../../lib/confirmDialog'
import { errorText } from '../../lib/format'
import { Button } from '../../components/Button'
import { pushToast } from '../../components/Toast'
import type { GitRepoView } from '../../hooks/useGitRepo'
import './git.css'

type MergeStyle = 'default' | 'no-ff' | 'ff-only' | 'squash'

const MERGE_STYLES: ReadonlyArray<{ id: MergeStyle; label: string }> = [
  { id: 'default', label: 'Merge' },
  { id: 'no-ff', label: 'Merge (no fast-forward)' },
  { id: 'ff-only', label: 'Fast-forward only' },
  { id: 'squash', label: 'Squash (stage only)' }
]

export interface RemoteBranchRef {
  /** Full name as shown, e.g. `origin/feature`. */
  name: string
  remote: string
  /** The branch name on the remote, e.g. `feature`. */
  branch: string
}

/**
 * Remote-tracking branches as `remote/branch`. Git lists `origin/HEAD` as a bare
 * `origin` (or as `origin/HEAD -> origin/main`), which is not a branch, so those
 * entries are dropped.
 */
export function remoteBranchList(remote: GitRemoteBranch[]): RemoteBranchRef[] {
  const out: RemoteBranchRef[] = []
  for (const r of remote) {
    if (r.name.includes('->')) continue
    const slash = r.name.indexOf('/')
    if (slash <= 0) continue
    const name = r.name
    const rem = name.slice(0, slash)
    const branch = name.slice(slash + 1)
    if (!branch || branch === 'HEAD') continue
    out.push({ name, remote: rem, branch })
  }
  return out
}

function localMeta(b: GitLocalBranch): string {
  if (!b.upstream) return 'no upstream'
  return b.ahead || b.behind ? `tracks ${b.upstream} · ↑${b.ahead} ↓${b.behind}` : `tracks ${b.upstream} · up to date`
}

/** Branch list from `git branch`, re-read when HEAD, refs or the stash move. */
function useBranches(root: string | null, stamp: string): { data: GitBranches | null; reload: () => void } {
  const [data, setData] = useState<GitBranches | null>(null)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!root || !hasBridge) return
    let alive = true
    void codexa
      .gitRepoBranches(root)
      .then((b) => {
        if (alive) setData(b)
      })
      .catch((err) => {
        swallow(err, 'ui.git_branches_load_failed', { root })
        if (alive) setData({ local: [], remote: [] })
      })
    return () => {
      alive = false
    }
  }, [root, stamp, tick])
  return { data, reload: () => setTick((t) => t + 1) }
}

/** Tags, re-read whenever the repository's refs move. */
function useTags(root: string | null, stamp: string): GitTag[] | undefined {
  const [tags, setTags] = useState<GitTag[] | undefined>(undefined)
  useEffect(() => {
    if (!root || !hasBridge) return
    let alive = true
    void codexa
      .gitRepoTags(root)
      .then((t) => {
        if (alive) setTags(t)
      })
      .catch((err) => {
        swallow(err, 'ui.git_tags_load_failed', { root })
        if (alive) setTags([])
      })
    return () => {
      alive = false
    }
  }, [root, stamp])
  return tags
}

export interface GitBranchesTabProps {
  view: GitRepoView
}

/**
 * Local and remote branches. A row expands to its actions: switch, merge, rebase,
 * upstream, rename, delete. Destructive steps ask first, and the main process
 * repeats the same check for every call.
 */
export function GitBranchesTab({ view }: GitBranchesTabProps) {
  const { state, act } = view
  const root = state?.root ?? null
  const stamp = `${state?.headSha ?? ''}|${state?.branch ?? ''}|${state?.upstream ?? ''}|${state?.ahead ?? 0}|${state?.behind ?? 0}|${state?.stashCount ?? 0}`
  const { data, reload } = useBranches(root, stamp)
  const tags = useTags(root, stamp)
  const [creating, setCreating] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [draftBase, setDraftBase] = useState('')
  const [draftSwitch, setDraftSwitch] = useState(true)
  const [mergeStyle, setMergeStyle] = useState<MergeStyle>('default')
  const [open, setOpen] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ kind: 'rename' | 'upstream'; name: string; value: string } | null>(null)
  const [busy, setBusy] = useState(false)

  if (!state || !state.isRepo) return null

  const current = state.branch
  const dirty = state.changes.staged + state.changes.unstaged + state.changes.untracked + state.changes.conflicted > 0
  const remotes = remoteBranchList(data?.remote ?? [])
  const localNames = new Set((data?.local ?? []).map((b) => b.name))

  const run = async (op: GitOperation): Promise<GitOpResult> => {
    setBusy(true)
    try {
      const res = await act(op)
      reload()
      return res
    } catch (err) {
      swallow(err, 'ui.git_branch_op_failed', { op: op.op })
      pushToast(`Git operation failed: ${errorText(err, 'unknown error')}`, 'error')
      return { ok: false, message: errorText(err, 'Git operation failed') }
    } finally {
      setBusy(false)
    }
  }

  const fire = (p: Promise<unknown>, label: string): void => {
    void p.catch((err) => {
      swallow(err, 'ui.git_branch_action_failed', { label })
      pushToast(`${label} failed: ${errorText(err, 'unknown error')}`, 'error')
    })
  }

  const createBranch = async (): Promise<void> => {
    const name = draftName.trim()
    if (!name) return
    const res = await run({
      op: 'branch-create',
      name,
      ...(draftBase ? { base: draftBase } : {}),
      checkout: draftSwitch
    })
    if (res.ok) {
      setCreating(false)
      setDraftName('')
      setDraftBase('')
    }
  }

  const rebaseOnto = async (name: string): Promise<void> => {
    let res = await run({ op: 'rebase', onto: name })
    if (!res.ok && res.code === 'needs_confirmation') {
      const confirmed = await confirmDialog(`${res.message}\n\nRebase ${current} onto ${name}?`, {
        title: 'Confirm rebase',
        confirmLabel: 'Rebase'
      })
      if (!confirmed) return
      res = await run({ op: 'rebase', onto: name, confirmed: true })
    }
  }

  const forcePush = async (): Promise<void> => {
    const res = await run({ op: 'push', forceWithLease: true })
    if (!res.ok && res.code === 'needs_confirmation') {
      const confirmed = await confirmDialog(`${res.message}\n\nForce-push ${current} to its upstream?`, {
        title: 'Confirm force push',
        confirmLabel: 'Force push'
      })
      if (!confirmed) return
      await run({ op: 'push', forceWithLease: true, confirmed: true })
    }
  }

  const deleteLocal = async (name: string): Promise<void> => {
    const confirmed = await confirmDialog(
      `Delete the local branch ${name}?\n\nIts commits stay in the repository until they are garbage collected. Only the name goes away.`,
      { title: 'Delete local branch?', confirmLabel: 'Delete branch' }
    )
    if (!confirmed) return
    const res = await run({ op: 'branch-delete', name })
    if (!res.ok && /not fully merged/i.test(`${res.message} ${res.detail ?? ''}`)) {
      const forceConfirmed = await confirmDialog(
        `${name} has commits that are not merged anywhere else.\n\nDelete it anyway? Those commits can then be recovered only from the reflog.`,
        { title: 'Force-delete unmerged branch?', confirmLabel: 'Force delete' }
      )
      if (!forceConfirmed) return
      await run({ op: 'branch-delete', name, force: true, confirmed: true })
    }
  }

  const deleteTag = async (name: string): Promise<void> => {
    const confirmed = await confirmDialog(
      `Delete the tag ${name}?\n\nOnly the local tag goes away. A tag already pushed stays on its remote until it is deleted there too.`,
      { title: 'Delete tag?', confirmLabel: 'Delete tag' }
    )
    if (!confirmed) return
    await run({ op: 'tag-delete', name, confirmed: true })
  }

  const deleteRemote = async (remote: string, branch: string): Promise<void> => {
    const confirmed = await confirmDialog(
      `Delete ${branch} on ${remote}?\n\nCollaborators lose this branch on the remote.`,
      { title: 'Delete remote branch?', confirmLabel: 'Delete remote branch' }
    )
    if (!confirmed) return
    await run({ op: 'remote-branch-delete', remote, branch, confirmed: true })
  }

  const applyEdit = async (): Promise<void> => {
    if (!editing) return
    const value = editing.value.trim()
    if (!value) return
    const res =
      editing.kind === 'rename'
        ? await run({ op: 'branch-rename', from: editing.name, to: value })
        : await run({ op: 'set-upstream', branch: editing.name, upstream: value })
    if (res.ok) setEditing(null)
  }

  return (
    <div className="cdx-git__section">
      <div className="cdx-git__subhead">
        <span className="cdx-git__section-title">Local · {data?.local.length ?? 0}</span>
        <div className="cdx-git__actions">
          <select
            className="cdx-git__select"
            value={mergeStyle}
            onChange={(e) => setMergeStyle(e.target.value as MergeStyle)}
            aria-label="Merge style"
            title="How Merge into … combines the branches"
          >
            {MERGE_STYLES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
          <Button size="xs" variant="outline" leading={<GitBranchPlus size={12} />} onClick={() => setCreating((v) => !v)}>
            New branch…
          </Button>
        </div>
      </div>

      {creating && (
        <form
          className="cdx-git__form"
          onSubmit={(e) => {
            e.preventDefault()
            fire(createBranch(), 'Create branch')
          }}
        >
          <input
            className="cdx-git__text-input cdx-git__text-input--mono"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            placeholder="feature/short-name"
            aria-label="New branch name"
            autoFocus
          />
          <select className="cdx-git__select" value={draftBase} onChange={(e) => setDraftBase(e.target.value)} aria-label="Start from">
            <option value="">From HEAD{state.headSha ? ` (${state.headSha.slice(0, 7)})` : ''}</option>
            {(data?.local ?? []).map((b) => (
              <option key={`base:${b.name}`} value={b.name}>
                from {b.name}
              </option>
            ))}
            {remotes.map((r) => (
              <option key={`base:${r.name}`} value={r.name}>
                from {r.name}
              </option>
            ))}
          </select>
          <label className="cdx-git__check-label">
            <input type="checkbox" checked={draftSwitch} onChange={(e) => setDraftSwitch(e.target.checked)} />
            Switch to it
          </label>
          <Button size="xs" variant="solid" type="submit" disabled={busy || !draftName.trim()}>
            Create
          </Button>
          <Button size="xs" variant="ghost" type="button" onClick={() => setCreating(false)}>
            Cancel
          </Button>
        </form>
      )}

      {editing && (
        <form
          className="cdx-git__form"
          onSubmit={(e) => {
            e.preventDefault()
            fire(applyEdit(), 'Update branch')
          }}
        >
          <span className="cdx-git__stat">{editing.kind === 'rename' ? `Rename ${editing.name}` : `Upstream for ${editing.name}`}</span>
          {editing.kind === 'rename' ? (
            <input
              className="cdx-git__text-input cdx-git__text-input--mono"
              value={editing.value}
              onChange={(e) => setEditing({ ...editing, value: e.target.value })}
              aria-label="New branch name"
              autoFocus
            />
          ) : (
            <select
              className="cdx-git__select"
              value={editing.value}
              onChange={(e) => setEditing({ ...editing, value: e.target.value })}
              aria-label="Remote branch to track"
            >
              {remotes.map((r) => (
                <option key={`up:${r.name}`} value={r.name}>
                  {r.name}
                </option>
              ))}
            </select>
          )}
          <Button size="xs" variant="solid" type="submit" disabled={busy || !editing.value.trim()}>
            Apply
          </Button>
          <Button size="xs" variant="ghost" type="button" onClick={() => setEditing(null)}>
            Cancel
          </Button>
        </form>
      )}

      {!data ? (
        <p className="cdx-git__muted">Loading branches…</p>
      ) : data.local.length === 0 ? (
        <p className="cdx-git__muted">No local branches yet. Make the first commit to create one.</p>
      ) : (
        <ul className="cdx-git__rows">
          {data.local.map((b) => {
            const key = `l:${b.name}`
            const isOpen = open === key
            return (
              <li key={key} className="cdx-git__item">
                <div className={`cdx-git__row${b.current ? ' cdx-git__row--current' : ''}`}>
                  <span className="cdx-git__dot" aria-hidden="true" />
                  <button
                    type="button"
                    className="cdx-git__row-body"
                    aria-expanded={isOpen}
                    onClick={() => setOpen(isOpen ? null : key)}
                  >
                    <span className="cdx-git__row-name">
                      {b.name}
                      {b.current ? ' · current' : ''}
                    </span>
                    <span className="cdx-git__row-meta">{localMeta(b)}</span>
                  </button>
                </div>
                {isOpen && (
                  <div className="cdx-git__row-actions cdx-git__row-actions--open">
                    {!b.current && (
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => fire(run({ op: 'checkout', ref: b.name }), 'Checkout')}>
                        Switch
                      </Button>
                    )}
                    {!b.current && dirty && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        title="Stash your uncommitted changes, switch, and leave them in the stash"
                        onClick={() => fire(run({ op: 'checkout', ref: b.name, stashFirst: true }), 'Stash & switch')}
                      >
                        Stash &amp; switch
                      </Button>
                    )}
                    {!b.current && current && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        title={`Merge ${b.name} into ${current}`}
                        onClick={() => fire(run({ op: 'merge', ref: b.name, mode: mergeStyle }), 'Merge')}
                      >
                        Merge into {current}
                      </Button>
                    )}
                    {!b.current && current && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        title={`Replay ${current} on top of ${b.name}. Rewrites ${current}'s commits.`}
                        onClick={() => fire(rebaseOnto(b.name), 'Rebase')}
                      >
                        Rebase {current} onto this
                      </Button>
                    )}
                    {b.current && b.upstream && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        title="Overwrite the upstream with this branch, but only if nobody pushed since your last fetch (--force-with-lease)"
                        onClick={() => fire(forcePush(), 'Force push')}
                      >
                        Force push (with lease)
                      </Button>
                    )}
                    {remotes.length > 0 && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => setEditing({ kind: 'upstream', name: b.name, value: remotes[0]?.name ?? '' })}
                      >
                        Set upstream…
                      </Button>
                    )}
                    {b.upstream && (
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => fire(run({ op: 'unset-upstream', branch: b.name }), 'Unset upstream')}>
                        Unset upstream
                      </Button>
                    )}
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => setEditing({ kind: 'rename', name: b.name, value: b.name })}>
                      Rename…
                    </Button>
                    {!b.current && (
                      <Button size="xs" variant="ghost" disabled={busy} onClick={() => fire(deleteLocal(b.name), 'Delete branch')}>
                        Delete…
                      </Button>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}

      <div className="cdx-git__subhead">
        <span className="cdx-git__section-title">Remote · {remotes.length}</span>
      </div>
      {remotes.length === 0 ? (
        <p className="cdx-git__muted">No remote branches yet. Fetch to see the branches on your remotes.</p>
      ) : (
        <ul className="cdx-git__rows">
          {remotes.map((r) => {
            const key = `r:${r.name}`
            const isOpen = open === key
            const alreadyLocal = localNames.has(r.branch)
            return (
              <li key={key} className="cdx-git__item">
                <div className="cdx-git__row">
                  <span className="cdx-git__dot" aria-hidden="true" />
                  <button type="button" className="cdx-git__row-body" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : key)}>
                    <span className="cdx-git__row-name">{r.name}</span>
                    <span className="cdx-git__row-meta">on {r.remote}</span>
                  </button>
                </div>
                {isOpen && (
                  <div className="cdx-git__row-actions cdx-git__row-actions--open">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || alreadyLocal}
                      title={alreadyLocal ? `A local branch named ${r.branch} already exists` : `Create ${r.branch} locally and track ${r.name}`}
                      onClick={() => fire(run({ op: 'branch-track', remoteBranch: r.name }), 'Track branch')}
                    >
                      Check out locally
                    </Button>
                    {current && (
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => fire(run({ op: 'merge', ref: r.name, mode: mergeStyle }), 'Merge')}>
                        Merge into {current}
                      </Button>
                    )}
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => fire(deleteRemote(r.remote, r.branch), 'Delete remote branch')}>
                      Delete on {r.remote}…
                    </Button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}

      <div className="cdx-git__subhead">
        <span className="cdx-git__section-title">Tags · {tags?.length ?? 0}</span>
      </div>
      {tags && tags.length === 0 && <p className="cdx-git__muted">No tags yet. Tag a commit from the History tab.</p>}
      {tags && tags.length > 0 && (
        <ul className="cdx-git__rows">
          {tags.map((t) => {
            const key = `t:${t.name}`
            const isOpen = open === key
            return (
              <li key={key} className="cdx-git__item">
                <div className="cdx-git__row">
                  <span className="cdx-git__dot" aria-hidden="true" />
                  <button type="button" className="cdx-git__row-body" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : key)}>
                    <span className="cdx-git__row-name">{t.name}</span>
                    <span className="cdx-git__row-meta">
                      {t.sha.slice(0, 7)}
                      {t.message ? ` · ${t.message}` : ''}
                    </span>
                  </button>
                </div>
                {isOpen && (
                  <div className="cdx-git__row-actions cdx-git__row-actions--open">
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      title="Move HEAD to this tag without a branch"
                      onClick={() => fire(run({ op: 'checkout', ref: t.name, detach: true }), 'Checkout tag')}
                    >
                      Check out (detached)
                    </Button>
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => fire(deleteTag(t.name), 'Delete tag')}>
                      Delete tag…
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

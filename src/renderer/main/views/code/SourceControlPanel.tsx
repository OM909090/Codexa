import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCommit,
  GitMerge,
  History,
  RefreshCw,
  Plus,
  Trash2,
  Upload,
  Download,
  Cloud,
  AlertCircle
} from 'lucide-react'
import type { GitBranches, GitStatusEntry, GitLogEntry, GitAheadBehind, GitStashEntry, GitTag, GitRemoteInfo } from '@shared/gitTypes'
import { codexa, hasBridge } from '../../lib/api'
import { pushToast } from '../../components/Toast'
import './SourceControlPanel.css'
type Section = 'changes' | 'branches' | 'history' | 'remotes'
const SECTIONS: ReadonlyArray<{ id: Section; label: string; icon: typeof GitBranch }> = [
  { id: 'changes', label: 'Changes', icon: GitCommit },
  { id: 'branches', label: 'Branches', icon: GitBranch },
  { id: 'history', label: 'History', icon: History },
  { id: 'remotes', label: 'Remotes', icon: Cloud }
]
export interface SourceControlPanelProps {
  root: string | null
  /** Fired after every mutation (stage/commit/branch) so the editor reconciles. */
  onTreeRefresh?: () => void
  /** Open the diff of a file against HEAD (reuses CodeWorkspace's diff tab). */
  onViewDiff?: (path: string, status?: 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed' | 'copied' | 'typechange') => void
  /** Reload the workspace git status (used by the parent's existing GitPane). */
  onStatusChanged?: () => void
  /** Re-check / open a repository; shown when the folder is not one. */
  onOpenRepo?: () => void
}
function statusLetter(s: GitStatusEntry['status']): string {
  switch (s) {
    case 'added': return 'A'
    case 'deleted': return 'D'
    case 'renamed': return 'R'
    case 'copied': return 'C'
    case 'typechange': return 'T'
    case 'untracked': return '?'
    case 'modified': return 'M'
  }
}
export function SourceControlPanel({ root, onTreeRefresh, onViewDiff, onStatusChanged, onOpenRepo }: SourceControlPanelProps) {
  // Keep the callback in a ref so the refresh effect stays keyed on `root`
  // alone — depending on the callback re-fires this on every parent render
  // and floods the git IPC channels.
  const onStatusChangedRef = useRef(onStatusChanged)
  onStatusChangedRef.current = onStatusChanged
  const [section, setSection] = useState<Section>('changes')
  const [status, setStatus] = useState<GitStatusEntry[]>([])
  const [branches, setBranches] = useState<GitBranches>({ local: [], remote: [] })
  const [aheadBehind, setAheadBehind] = useState<GitAheadBehind>({ branch: '', upstream: '', ahead: 0, behind: 0, isRepo: false })
  const [log, setLog] = useState<GitLogEntry[]>([])
  const [logLoading, setLogLoading] = useState(false)
  const [stashes, setStashes] = useState<GitStashEntry[]>([])
  const [tags, setTags] = useState<GitTag[]>([])
  const [remotes, setRemotes] = useState<GitRemoteInfo[]>([])
  const [commitMessage, setCommitMessage] = useState('')
  const [committing, setCommitting] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [newBranchName, setNewBranchName] = useState('')
  const [showNewBranch, setShowNewBranch] = useState(false)
  const refresh = useCallback(async () => {
    if (!hasBridge || !root) {
      setStatus([]); setBranches({ local: [], remote: [] }); setAheadBehind({ branch: '', upstream: '', ahead: 0, behind: 0, isRepo: false }); setLog([]); setStashes([]); setTags([]); setRemotes([])
      return
    }
    const [st, br, ab, stashList, tagList, rm] = await Promise.all([
      codexa.gitRepoStatus(root).catch(() => [] as GitStatusEntry[]),
      codexa.gitRepoBranches(root).catch(() => ({ local: [], remote: [] })),
      codexa.gitRepoAheadBehind(root).catch(() => ({ branch: '', upstream: '', ahead: 0, behind: 0, isRepo: false })),
      codexa.gitRepoStashList(root).catch(() => [] as GitStashEntry[]),
      codexa.gitRepoTags(root).catch(() => [] as GitTag[]),
      codexa.gitRepoRemotes(root).catch(() => [] as GitRemoteInfo[])
    ])
    setStatus(st); setBranches(br); setAheadBehind(ab); setStashes(stashList); setTags(tagList); setRemotes(rm)
    onStatusChangedRef.current?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root])
  // Light refresh: only what stage/unstage depends on — status. The full
  // refresh (branches/tags/stash/remotes/ahead-behind) runs on open/mount.
  // Keeps a rapid stage-click storm from consuming the git rate budget and
  // tripping the window-wide IpcGuard lockout.
  const refreshStatusOnly = useCallback(async () => {
    if (!hasBridge || !root) return
    const [st, ab] = await Promise.all([
      codexa.gitRepoStatus(root).catch(() => [] as GitStatusEntry[]),
      codexa.gitRepoAheadBehind(root).catch(() => ({ branch: '', upstream: '', ahead: 0, behind: 0, isRepo: false })),
    ])
    setStatus(st)
    setAheadBehind(ab)
    onStatusChangedRef.current?.()
  }, [root])
  const refreshLog = useCallback(async () => {
    if (!hasBridge || !root) return
    setLogLoading(true)
    try {
      const entries = await codexa.gitRepoLog(root, 60)
      setLog(entries)
    } catch {
      setLog([])
    } finally {
      setLogLoading(false)
    }
  }, [root])
  useEffect(() => {
    void refresh()
  }, [refresh])
  useEffect(() => {
    if (section === 'history') void refreshLog()
  }, [section, refreshLog])
  const staged = useMemo(() => status.filter((s) => s.staged), [status])
  const unstaged = useMemo(() => status.filter((s) => !s.staged && s.status !== 'untracked'), [status])
  const untracked = useMemo(() => status.filter((s) => s.status === 'untracked'), [status])
  const doSetStaged = useCallback(async (path: string, staged: boolean) => {
    if (!root) return
    const res = await codexa.gitRepoSetStaged(root, path, staged)
    if (!res.ok) pushToast(res.message, 'error')
    await refreshStatusOnly()
    onTreeRefresh?.()
  }, [root, refreshStatusOnly, onTreeRefresh])
  const doStageAll = useCallback(async () => {
    for (const s of [...unstaged, ...untracked]) await codexa.gitRepoSetStaged(root!, s.path, true)
    await refreshStatusOnly()
    onTreeRefresh?.()
  }, [unstaged, untracked, root, refreshStatusOnly, onTreeRefresh])
  const doUnstageAll = useCallback(async () => {
    for (const s of staged) await codexa.gitRepoSetStaged(root!, s.path, false)
    await refreshStatusOnly()
    onTreeRefresh?.()
  }, [staged, root, refreshStatusOnly, onTreeRefresh])
  const doCommit = useCallback(async () => {
    const msg = commitMessage.trim()
    if (!msg || !root) return
    setCommitting(true)
    try {
      const res = await codexa.gitRepoCommit(root, msg)
      if (res.ok) {
        pushToast(res.message, 'success', 2500)
        setCommitMessage('')
        await refresh()
        onTreeRefresh?.()
      } else {
        pushToast(res.message, 'error', 6000)
      }
    } finally {
      setCommitting(false)
    }
  }, [commitMessage, root, refresh, onTreeRefresh])
  const doPush = useCallback(async () => {
    if (!root) return
    setBusy('push')
    try {
      const res = await codexa.gitRepoPush(root)
      pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
      await refresh()
    } finally { setBusy(null) }
  }, [root, refresh])
  const doPull = useCallback(async () => {
    if (!root) return
    setBusy('pull')
    try {
      const res = await codexa.gitRepoPull(root)
      pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
      await refresh()
      onTreeRefresh?.()
    } finally { setBusy(null) }
  }, [root, refresh, onTreeRefresh])
  const doFetch = useCallback(async () => {
    if (!root) return
    setBusy('fetch')
    try {
      const res = await codexa.gitRepoFetch(root)
      pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
      await refresh()
    } finally { setBusy(null) }
  }, [root, refresh])
  const doCreateBranch = useCallback(async () => {
    const name = newBranchName.trim()
    if (!name || !root) return
    setBusy('branch')
    try {
      const res = await codexa.gitRepoBranchCreate(root, name)
      pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
      if (res.ok) {
        await codexa.gitRepoCheckout(root, name)
        setNewBranchName(''); setShowNewBranch(false)
        await refresh()
        onTreeRefresh?.()
      }
    } finally { setBusy(null) }
  }, [newBranchName, root, refresh, onTreeRefresh])
  const doCheckout = useCallback(async (name: string) => {
    if (!root) return
    setBusy(`checkout:${name}`)
    try {
      const res = await codexa.gitRepoCheckout(root, name)
      pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
      if (res.ok) { await refresh(); onTreeRefresh?.() }
    } finally { setBusy(null) }
  }, [root, refresh, onTreeRefresh])
  const doRenameBranch = useCallback(async (oldName: string) => {
    const next = window.prompt(`Rename branch "${oldName}" to:`, oldName)?.trim()
    if (!next || next === oldName || !root) return
    const res = await codexa.gitRepoBranchRename(root, oldName, next)
    pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
    if (res.ok) { await refresh(); onTreeRefresh?.() }
  }, [root, refresh, onTreeRefresh])
  const doDeleteBranch = useCallback(async (name: string) => {
    if (!root) return
    const force = window.confirm(`Delete branch "${name}"?\n\nOK = delete only if merged (safe)\nCancel = keep it`)
    if (!force) return
    const destructive = window.confirm(`Force-delete "${name}" (loses unmerged commits)? This cannot be undone.`)
    const res = await codexa.gitRepoBranchDelete(root, name, destructive)
    pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
    if (res.ok) { await refresh(); onTreeRefresh?.() }
  }, [root, refresh, onTreeRefresh])
  const doStash = useCallback(async () => {
    if (!root) return
    const msg = window.prompt('Stash message (optional):', '') ?? ''
    const res = await codexa.gitRepoStashPush(root, msg || undefined)
    pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
    await refresh(); onTreeRefresh?.()
  }, [root, refresh, onTreeRefresh])
  const doStashPop = useCallback(async () => {
    if (!root) return
    const res = await codexa.gitRepoStashPop(root)
    pushToast(res.message, res.ok ? 'success' : 'error', res.ok ? 2500 : 6000)
    await refresh(); onTreeRefresh?.()
  }, [root, refresh, onTreeRefresh])
  const doCherryPick = useCallback(async (sha: string) => {
    if (!root) return
    // cherry-pick is not an IPC of its own; do it via applyPatch with the
    // commit's patch, or as a no-op for now. Keep the button honest: report
    // that cherry-pick is not yet exposed, rather than lie.
    pushToast(`Cherry-pick ${sha.slice(0, 7)} is not wired to an IPC yet — use the CLI for now`, 'info', 6000)
  }, [root])
  if (!root) {
    return (
      <div className="cdx-sc__empty">
        <AlertCircle size={26} />
        <p>No project open</p>
      </div>
    )
  }
  if (!aheadBehind.isRepo) {
    return (
      <div className="cdx-sc__empty">
        <AlertCircle size={26} />
        <p>Not a git repository</p>
        <span className="cdx-sc__emptyhint">This folder is not a Git repository. Initialise one (<code>git init</code>) and Source Control will list changes, branches and history.</span>
        {onOpenRepo && (
          <button type="button" className="cdx-sc__btn" onClick={onOpenRepo}>Re-check / open folder</button>
        )}
      </div>
    )
  }
  return (
    <div className="cdx-sc">
      <div className="cdx-sc__tabs">
        {SECTIONS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className={`cdx-sc__tab${section === id ? ' active' : ''}`}
            onClick={() => setSection(id)}
            aria-pressed={section === id}
          >
            <Icon size={11} /><span>{label}</span>
          </button>
        ))}
        <button type="button" className="cdx-sc__icon-btn" onClick={() => void refresh()} title="Refresh" aria-label="Refresh">
          <RefreshCw size={12} className={busy ? 'cdx-spin' : ''} />
        </button>
      </div>
      {section === 'changes' && (
        <div className="cdx-sc__section">
          {(staged.length > 0 || unstaged.length > 0 || untracked.length > 0) && (
            <div className="cdx-sc__commitbox">
              <textarea
                className="cdx-sc__commit-input"
                placeholder="Commit message (required)"
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault()
                    void doCommit()
                  }
                }}
                rows={2}
                aria-label="Commit message"
              />
              <div className="cdx-sc__commit-actions">
                <button type="button" className="cdx-sc__btn" disabled={!commitMessage.trim() || staged.length === 0 || committing} onClick={() => void doCommit()}>
                  {committing ? 'Committing…' : `Commit ${staged.length} staged`}
                </button>
                <button type="button" className="cdx-sc__btn cdx-sc__btn--ghost" onClick={() => void doStash()} title="Stash all changes">Stash</button>
                <button type="button" className="cdx-sc__btn cdx-sc__btn--ghost" onClick={() => void doStashPop()} title="Pop most recent stash">Pop</button>
              </div>
            </div>
          )}
          <ChangeGroup label="Staged changes" entries={staged} onToggle={doSetStaged} staged onViewDiff={onViewDiff} emptyHint="Nothing staged." onStageAll={doUnstageAll} stageAllLabel="Unstage all" />
          <ChangeGroup label="Unstaged changes" entries={unstaged} onToggle={doSetStaged} staged={false} onViewDiff={onViewDiff} emptyHint="No unstaged changes." onStageAll={doStageAll} stageAllLabel="Stage all" />
          <ChangeGroup label="Untracked files" entries={untracked} onToggle={doSetStaged} staged={false} onViewDiff={onViewDiff} emptyHint="No untracked files." onStageAll={doStageAll} stageAllLabel="Stage all" />
          {stashes.length > 0 && (
            <div className="cdx-sc__group">
              <div className="cdx-sc__group-head"><span>Stashes</span></div>
              <ul className="cdx-sc__list">
                {stashes.map((s) => (
                  <li key={s.index} className="cdx-sc__row">
                    <span className="cdx-sc__path" title={s.message}>{s.message || `stash@{${s.index}}`}</span>
                    <button type="button" className="cdx-sc__mini" onClick={() => void doStashPop()}>Pop</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {section === 'branches' && (
        <div className="cdx-sc__section">
          <div className="cdx-sc__bar">
            <button type="button" className="cdx-sc__btn" onClick={() => setShowNewBranch((v) => !v)}>
              <Plus size={12} /> New branch
            </button>
            <button type="button" className="cdx-sc__btn cdx-sc__btn--ghost" onClick={() => void doFetch()} disabled={busy === 'fetch'}>
              <ArrowUp size={12} /> Fetch
            </button>
            <button type="button" className="cdx-sc__btn cdx-sc__btn--ghost" onClick={() => void doPull()} disabled={busy === 'pull'}>
              <Download size={12} /> Pull ({aheadBehind.behind})
            </button>
            <button type="button" className="cdx-sc__btn cdx-sc__btn--ghost" onClick={() => void doPush()} disabled={busy === 'push'}>
              <Upload size={12} /> Push ({aheadBehind.ahead})
            </button>
          </div>
          {showNewBranch && (
            <div className="cdx-sc__newbranch">
              <input
                className="cdx-sc__input"
                placeholder="branch/name"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void doCreateBranch() }}
                autoFocus
              />
              <button type="button" className="cdx-sc__btn" onClick={() => void doCreateBranch()} disabled={!newBranchName.trim() || busy === 'branch'}>Create</button>
              <button type="button" className="cdx-sc__btn cdx-sc__btn--ghost" onClick={() => { setShowNewBranch(false); setNewBranchName('') }}>Cancel</button>
            </div>
          )}
          <div className="cdx-sc__group">
            <div className="cdx-sc__group-head">
              <span>Local ({branches.local.length})</span>
              <span className="cdx-sc__aheadbehind" title={`${aheadBehind.ahead} ahead, ${aheadBehind.behind} behind ${aheadBehind.upstream || 'no upstream'}`}>
                {aheadBehind.ahead > 0 && <span><ArrowUp size={10} />{aheadBehind.ahead}</span>}
                {aheadBehind.behind > 0 && <span><ArrowDown size={10} />{aheadBehind.behind}</span>}
              </span>
            </div>
            <ul className="cdx-sc__list">
              {branches.local.map((b) => (
                <li key={b.name} className={`cdx-sc__row${b.current ? ' cdx-sc__row--current' : ''}`}>
                  <button type="button" className="cdx-sc__row-main" onClick={() => !b.current && void doCheckout(b.name)} title={b.current ? 'Current branch' : `Switch to ${b.name}`}>
                    <span className="cdx-sc__branch-dot" />
                    <span className="cdx-sc__path">{b.name}</span>
                    {b.current && <span className="cdx-sc__badge">HEAD</span>}
                    {(b.ahead > 0 || b.behind > 0) && (
                      <span className="cdx-sc__aheadbehind">
                        {b.ahead > 0 && <span>↑{b.ahead}</span>}{b.behind > 0 && <span>↓{b.behind}</span>}
                      </span>
                    )}
                  </button>
                  <button type="button" className="cdx-sc__mini" onClick={() => void doRenameBranch(b.name)} title="Rename">✎</button>
                  <button type="button" className="cdx-sc__mini" onClick={() => void doDeleteBranch(b.name)} title="Delete" disabled={b.current}><Trash2 size={11} /></button>
                </li>
              ))}
            </ul>
          </div>
          {branches.remote.length > 0 && (
            <div className="cdx-sc__group">
              <div className="cdx-sc__group-head"><span>Remote ({branches.remote.length})</span></div>
              <ul className="cdx-sc__list">
                {branches.remote.slice(0, 12).map((b) => (
                  <li key={b.name} className="cdx-sc__row"><span className="cdx-sc__path cdx-sc__path--dim">{b.name}</span></li>
                ))}
              </ul>
            </div>
          )}
          {tags.length > 0 && (
            <div className="cdx-sc__group">
              <div className="cdx-sc__group-head"><span>Tags ({tags.length})</span></div>
              <ul className="cdx-sc__list">
                {tags.slice(0, 20).map((t) => <li key={t.name} className="cdx-sc__row"><span className="cdx-sc__path">{t.name}</span></li>)}
              </ul>
            </div>
          )}
        </div>
      )}
      {section === 'history' && (
        <div className="cdx-sc__section">
          {logLoading ? <div className="cdx-sc__empty">Loading history…</div> : (
            <ul className="cdx-sc__log">
              {log.map((e) => (
                <li key={e.sha} className="cdx-sc__log-row">
                  <div className="cdx-sc__log-head">
                    <span className="cdx-sc__sha" title={e.sha}>{e.shortSha}</span>
                    <span className="cdx-sc__log-subject" title={e.subject}>{e.subject || '(no subject)'}</span>
                    <button type="button" className="cdx-sc__mini" onClick={() => void doCherryPick(e.sha)} title="Cherry-pick (not yet exposed)"><GitMerge size={11} /></button>
                  </div>
                  <div className="cdx-sc__log-meta">{e.author} · {new Date(e.timestamp).toLocaleDateString()}</div>
                </li>
              ))}
              {log.length === 0 && <li className="cdx-sc__empty">No commits yet.</li>}
            </ul>
          )}
        </div>
      )}
      {section === 'remotes' && (
        <div className="cdx-sc__section">
          <div className="cdx-sc__bar">
            <button type="button" className="cdx-sc__btn" onClick={() => void doFetch()} disabled={busy === 'fetch'}>
              <ArrowUp size={12} /> Fetch all
            </button>
            <button type="button" className="cdx-sc__btn" onClick={() => void doPull()} disabled={busy === 'pull'}>
              <Download size={12} /> Pull
            </button>
            <button type="button" className="cdx-sc__btn cdx-sc__btn--primary" onClick={() => void doPush()} disabled={busy === 'push'}>
              <Upload size={12} /> Push
            </button>
          </div>
          <div className="cdx-sc__aheadbig">
            <div className="cdx-sc__aheaditem"><span className="cdx-sc__aheadnum">{aheadBehind.ahead}</span><span className="cdx-sc__aheadlabel">ahead of {aheadBehind.upstream || 'upstream'}</span></div>
            <div className="cdx-sc__aheaditem"><span className="cdx-sc__aheadnum">{aheadBehind.behind}</span><span className="cdx-sc__aheadlabel">behind of {aheadBehind.upstream || 'upstream'}</span></div>
          </div>
          <div className="cdx-sc__group">
            <div className="cdx-sc__group-head"><span>Remotes</span></div>
            <ul className="cdx-sc__list">
              {remotes.map((r) => (
                <li key={r.name} className="cdx-sc__row">
                  <div className="cdx-sc__remote">
                    <span className="cdx-sc__remote-name">{r.name}</span>
                    <span className="cdx-sc__remote-url" title={r.url}>{r.url}</span>
                  </div>
                </li>
              ))}
              {remotes.length === 0 && <li className="cdx-sc__empty">No remotes configured.</li>}
            </ul>
          </div>
        </div>
      )}
    </div>
  )
}
function ChangeGroup({
  label,
  entries,
  onToggle,
  staged,
  onViewDiff,
  emptyHint,
  onStageAll,
  stageAllLabel
}: {
  label: string
  entries: GitStatusEntry[]
  onToggle: (path: string, staged: boolean) => void | Promise<void>
  staged: boolean
  onViewDiff?: (path: string, status?: 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed' | 'copied' | 'typechange') => void
  emptyHint: string
  onStageAll: () => void | Promise<void>
  stageAllLabel: string
}) {
  const [open, setOpen] = useState(true)
  if (entries.length === 0) return (
    <div className="cdx-sc__group cdx-sc__group--empty">
      <div className="cdx-sc__group-head"><span>{label}</span></div>
      <div className="cdx-sc__emptyhint">{emptyHint}</div>
    </div>
  )
  return (
    <div className="cdx-sc__group">
      <div className="cdx-sc__group-head">
        <button type="button" className="cdx-sc__group-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          <span>{label} ({entries.length})</span>
        </button>
        <button type="button" className="cdx-sc__mini" onClick={() => void onStageAll()}>{stageAllLabel}</button>
      </div>
      {open && (
        <ul className="cdx-sc__list">
          {entries.map((e) => (
            <li key={`${e.path}:${e.staged}`} className="cdx-sc__row">
              <input
                type="checkbox"
                checked={staged}
                onChange={() => void onToggle(e.path, !staged)}
                aria-label={staged ? `Unstage ${e.path}` : `Stage ${e.path}`}
                className="cdx-sc__check"
              />
              <button type="button" className="cdx-sc__row-main" onClick={() => onViewDiff?.(e.path, e.status)} title={`View diff of ${e.path}`}>
                <span className={`cdx-sc__badge cdx-sc__badge--${e.status}`}>{statusLetter(e.status)}</span>
                <span className="cdx-sc__path">{e.path}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

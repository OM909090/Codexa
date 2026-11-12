import { useState } from 'react'
import { useGitRepo } from '../../hooks/useGitRepo'
import { GitRepoHeader } from './GitRepoHeader'
import { GitChangesTab } from './GitChangesTab'
import { GitGraphTab } from './GitGraphTab'
import { GitBranchesTab } from './GitBranchesTab'
import { StashesPanel, RemotesPanel, WorktreesPanel, ComparePanel } from './GitSideTabs'
import './git.css'

export type GitTab = 'changes' | 'history' | 'branches' | 'stashes' | 'remotes' | 'worktrees' | 'compare'

const TABS: ReadonlyArray<{ id: GitTab; label: string }> = [
  { id: 'changes', label: 'Changes' },
  { id: 'history', label: 'History' },
  { id: 'branches', label: 'Branches' },
  { id: 'stashes', label: 'Stashes' },
  { id: 'remotes', label: 'Remotes' },
  { id: 'worktrees', label: 'Worktrees' },
  { id: 'compare', label: 'Compare' }
]

export interface GitWorkspaceProps {
  /** The project folder. Its repository is the one this workspace shows. */
  root: string | null
  /** Fired after every successful repository change (the editor reconciles its tree and buffers). */
  onRepoChanged?: () => void
  /** Open another worktree of this repository as the project. */
  onOpenProject?: (path: string) => void
  /** Open a file in the code editor (absolute path). */
  onOpenFile?: (absPath: string) => void
  /** Tab shown first. */
  initialTab?: GitTab
}

/**
 * The full Git workspace. One repository view (`useGitRepo`) feeds the header and
 * every section, so they always agree; the main process's watcher keeps it live.
 */
export function GitWorkspace({ root, onRepoChanged, onOpenProject, onOpenFile, initialTab = 'changes' }: GitWorkspaceProps) {
  const view = useGitRepo(root, { onChanged: onRepoChanged })
  const [tab, setTab] = useState<GitTab>(initialTab)

  if (!root) {
    return (
      <div className="cdx-git">
        <p className="cdx-git__empty">Open a project folder to see its Git history and changes.</p>
      </div>
    )
  }
  if (!view.state) {
    return (
      <div className="cdx-git">
        <p className="cdx-git__empty">{view.loading ? 'Reading the repository…' : 'This repository could not be read. Check that git is installed.'}</p>
      </div>
    )
  }
  if (!view.state.isRepo) {
    return (
      <div className="cdx-git">
        <p className="cdx-git__empty">
          This folder is not inside a Git repository. Run <code>git init</code> in a terminal, then reopen the project to see its history here.
        </p>
      </div>
    )
  }

  const counts: Partial<Record<GitTab, number>> = {
    changes: view.tree.files.length,
    stashes: view.state.stashCount
  }

  return (
    <div className="cdx-git">
      <GitRepoHeader view={view} />
      <nav className="cdx-git__tabs" role="tablist" aria-label="Git sections">
        {TABS.map((t) => {
          const count = counts[t.id]
          const active = tab === t.id
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`cdx-git__tab${active ? ' cdx-git__tab--active' : ''}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
              {count !== undefined && count > 0 && <span className="cdx-git__tab-count">{count}</span>}
            </button>
          )
        })}
      </nav>
      <div className="cdx-git__body" role="tabpanel">
        {tab === 'changes' && <GitChangesTab view={view} onOpenFile={onOpenFile} />}
        {tab === 'history' && <GitGraphTab view={view} onOpenFile={onOpenFile} />}
        {tab === 'branches' && <GitBranchesTab view={view} />}
        {tab === 'stashes' && <StashesPanel view={view} />}
        {tab === 'remotes' && <RemotesPanel view={view} />}
        {tab === 'worktrees' && <WorktreesPanel view={view} onOpenProject={onOpenProject} />}
        {tab === 'compare' && <ComparePanel view={view} />}
      </div>
    </div>
  )
}

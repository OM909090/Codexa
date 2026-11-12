import { useState } from 'react'
import { GitBranch, RefreshCw } from 'lucide-react'
import type { GitChangeKind, GitWorkingFile } from '@shared/gitTypes'
import { Button } from '../../components/Button'
import { useGitRepo } from '../../hooks/useGitRepo'
import { ChangeList } from '../git/ChangeList'
import { CommitComposer } from '../git/CommitComposer'
import '../git/git.css'

/** The diff statuses the editor's own diff tab understands. */
export type DiffStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed' | 'copied' | 'typechange'

export interface SourceControlPanelProps {
  root: string | null
  /** Fired after a successful repository change, so the editor reconciles its tree and buffers. */
  onTreeRefresh?: () => void
  /** Show a file's diff in the editor's diff tab. */
  onViewDiff?: (path: string, status?: DiffStatus) => void
  /** Open the full Git workspace tab. */
  onOpenWorkspace?: () => void
  /** Re-check the folder, or open a repository, when this is not one. */
  onOpenRepo?: () => void
}

/** The status letter the diff tab should show for a file on one side. */
function diffStatusOf(file: GitWorkingFile, staged: boolean): DiffStatus {
  if (file.untracked) return 'untracked'
  const kind: GitChangeKind | null = staged ? file.index : file.worktree
  if (!kind || kind === 'unmerged') return 'modified'
  return kind
}

/**
 * The compact Source Control panel in the editor's left column: the changed
 * files, a commit box, and a button that opens the full Git workspace. It reads
 * the same live repository view as the workspace, so the two never disagree.
 */
export function SourceControlPanel({ root, onTreeRefresh, onViewDiff, onOpenWorkspace, onOpenRepo }: SourceControlPanelProps) {
  const view = useGitRepo(root, { onChanged: onTreeRefresh })
  const [selected, setSelected] = useState<{ path: string; staged: boolean } | null>(null)
  const { state } = view

  if (!root) {
    return (
      <div className="cdx-scm">
        <p className="cdx-git__empty">No project open. Open a folder to see its changes.</p>
        {onOpenRepo && (
          <div className="cdx-scm__foot">
            <Button size="xs" variant="outline" onClick={onOpenRepo}>
              Open folder
            </Button>
          </div>
        )}
      </div>
    )
  }
  if (state && !state.isRepo) {
    return (
      <div className="cdx-scm">
        <p className="cdx-git__empty">
          This folder is not a Git repository. Run <code>git init</code> in a terminal, then re-check.
        </p>
        {onOpenRepo && (
          <div className="cdx-scm__foot">
            <Button size="xs" variant="outline" onClick={onOpenRepo}>
              Re-check folder
            </Button>
          </div>
        )}
      </div>
    )
  }
  if (!state) {
    return (
      <div className="cdx-scm">
        <p className="cdx-git__empty">{view.loading ? 'Reading the repository…' : 'The repository could not be read.'}</p>
      </div>
    )
  }

  const branchLabel = state.detached
    ? `detached at ${state.headSha.slice(0, 7)}`
    : state.unborn
      ? `${state.branch || 'main'} · no commits yet`
      : state.branch
  const stopped = state.operation !== 'none' && state.operation !== 'bisect'

  const pick = (path: string, staged: boolean): void => {
    setSelected({ path, staged })
    const file = view.tree.files.find((f) => f.path === path)
    if (file && onViewDiff) onViewDiff(path, diffStatusOf(file, staged))
  }

  return (
    <div className="cdx-scm">
      <div className="cdx-git__head">
        <div className="cdx-git__head-row">
          <GitBranch size={12} aria-hidden />
          <span className="cdx-git__chip cdx-git__chip--branch" title={state.headSubject || undefined}>
            {branchLabel}
          </span>
          {state.upstream && !state.upstreamGone && (
            <span className="cdx-git__sync" title={`Tracking ${state.upstream}`}>
              <span>↑{state.ahead}</span>
              <span>↓{state.behind}</span>
            </span>
          )}
          {stopped && <span className="cdx-git__chip cdx-git__chip--warn">{state.operation} in progress</span>}
        </div>
      </div>
      <div className="cdx-scm__body">
        <ChangeList view={view} selected={selected} onSelect={pick} />
        <CommitComposer view={view} />
      </div>
      <div className="cdx-scm__foot">
        <Button size="xs" variant="outline" disabled={!onOpenWorkspace} onClick={onOpenWorkspace}>
          Open Git workspace
        </Button>
        <Button size="xs" variant="ghost" iconOnly aria-label="Refresh" title="Refresh" onClick={() => void view.refresh()}>
          <RefreshCw size={12} />
        </Button>
      </div>
    </div>
  )
}

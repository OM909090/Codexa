import { useState } from 'react'
import { AlertTriangle, Cloud, Download, GitBranch, GitCompareArrows, RefreshCw, Upload } from 'lucide-react'
import type { GitInProgressOperation, GitOperation } from '@shared/gitTypes'
import { swallow } from '@shared/swallow'
import { confirmDialog } from '../../lib/confirmDialog'
import { errorText } from '../../lib/format'
import { Button } from '../../components/Button'
import { pushToast } from '../../components/Toast'
import type { GitRepoView } from '../../hooks/useGitRepo'
import { basename } from '../code/helpers'
import { ago } from './gitFormat'
import './git.css'

/** The operations that can be continued or aborted (bisect is finished in a terminal). */
type StoppedOp = Exclude<GitInProgressOperation, 'none' | 'bisect'>

const OP_NOUN: Record<StoppedOp, string> = {
  merge: 'merge',
  rebase: 'rebase',
  'cherry-pick': 'cherry-pick',
  revert: 'revert'
}

export interface GitRepoHeaderProps {
  view: GitRepoView
}

/**
 * The repository header: where HEAD is, how it relates to its upstream, the
 * remote actions, and the banner for a merge, rebase, cherry-pick or revert that
 * stopped on conflicts. Every number shown comes from the main process.
 */
export function GitRepoHeader({ view }: GitRepoHeaderProps) {
  const { state, act } = view
  const [busy, setBusy] = useState<string | null>(null)
  if (!state || !state.isRepo) return null

  const run = async (name: string, op: GitOperation): Promise<void> => {
    if (busy) return
    setBusy(name)
    try {
      await act(op)
    } catch (err) {
      swallow(err, 'ui.git_header_op_failed', { name, op: op.op })
      pushToast(`Git ${name} failed: ${errorText(err, 'unknown error')}`, 'error')
    } finally {
      setBusy(null)
    }
  }

  const fire = (p: Promise<unknown>, label: string): void => {
    void p.catch((err) => {
      swallow(err, 'ui.git_header_action_failed', { label })
      pushToast(`${label} failed: ${errorText(err, 'unknown error')}`, 'error')
    })
  }

  const stopped: StoppedOp | null =
    state.operation === 'none' || state.operation === 'bisect' ? null : state.operation

  const continueOrAbort = async (kind: 'continue' | 'abort'): Promise<void> => {
    if (!stopped) return
    const noun = OP_NOUN[stopped]
    if (kind === 'abort') {
      const ok = await confirmDialog(
        `Abort the ${noun}?\n\nConflict fixes made so far are discarded, and the branch returns to where it was before the ${noun} began.`,
        { title: `Abort ${noun}?`, confirmLabel: `Abort ${noun}` }
      )
      if (!ok) return
    }
    const op: GitOperation = kind === 'abort' ? { op: 'abort', what: stopped } : { op: 'continue', what: stopped }
    await run(kind, op)
  }

  const hasUpstream = Boolean(state.upstream) && !state.upstreamGone
  const diverged = hasUpstream && state.ahead > 0 && state.behind > 0
  const canPublish = !state.detached && !state.unborn && Boolean(state.branch) && !state.upstream && Boolean(state.defaultRemote)
  const hasRemote = state.remotes.length > 0
  const branchLabel = state.detached
    ? `Detached at ${state.headSha.slice(0, 7) || 'HEAD'}`
    : state.unborn
      ? `${state.branch || 'main'} · no commits yet`
      : state.branch

  return (
    <header className="cdx-git__head">
      <div className="cdx-git__head-row">
        <GitBranch size={13} aria-hidden />
        <span className="cdx-git__repo" title={state.root}>
          {basename(state.root)}
        </span>
        <span className="cdx-git__chip cdx-git__chip--branch" title={state.headSubject || undefined}>
          {branchLabel}
        </span>
        {state.upstreamGone && (
          <span className="cdx-git__chip cdx-git__chip--warn" title="The branch this one tracks was deleted on the remote">
            <AlertTriangle size={11} aria-hidden /> upstream deleted
          </span>
        )}
        {hasUpstream && (
          <span className="cdx-git__sync" title={`Tracking ${state.upstream}`}>
            <span>↑{state.ahead}</span>
            <span>↓{state.behind}</span>
            <span>{state.upstream}</span>
          </span>
        )}
        {!state.upstream && !state.detached && !state.unborn && state.branch && (
          <span className="cdx-git__chip" title="Publish the branch to give it an upstream">
            not published
          </span>
        )}
        {state.stashCount > 0 && <span className="cdx-git__chip">{state.stashCount} stashed</span>}
        {state.lastFetchAt ? <span className="cdx-git__stat">fetched {ago(state.lastFetchAt)}</span> : null}
      </div>

      {stopped && (
        <div className="cdx-git__op" role="status">
          <span className="cdx-git__op-text">
            A {OP_NOUN[stopped]} is stopped. Resolve any conflicts, stage the files, then continue. Abort returns the
            branch to where it was before the {OP_NOUN[stopped]}.
          </span>
          <Button size="xs" variant="solid" disabled={busy !== null} onClick={() => fire(continueOrAbort('continue'), 'Continue')}>
            Continue {OP_NOUN[stopped]}
          </Button>
          <Button size="xs" variant="outline" disabled={busy !== null} onClick={() => fire(continueOrAbort('abort'), 'Abort')}>
            Abort
          </Button>
        </div>
      )}
      {state.operation === 'bisect' && (
        <div className="cdx-git__op" role="status">
          <span className="cdx-git__op-text">A bisect is in progress. Finish it in a terminal with git bisect reset.</span>
        </div>
      )}

      <div className="cdx-git__actions">
        <Button
          size="xs"
          variant="outline"
          disabled={!hasRemote || busy !== null}
          title={hasRemote ? 'Fetch every remote and prune deleted branches' : 'No remote is configured yet'}
          leading={<RefreshCw size={12} aria-hidden />}
          onClick={() => fire(run('fetch', { op: 'fetch', prune: true }), 'Fetch')}
        >
          Fetch
        </Button>
        {hasUpstream && !diverged && (
          <Button
            size="xs"
            variant="outline"
            disabled={busy !== null}
            title="Fast-forward the branch from its upstream (never creates a merge)"
            leading={<Download size={12} aria-hidden />}
            onClick={() => fire(run('pull', { op: 'pull' }), 'Pull')}
          >
            Pull
          </Button>
        )}
        {diverged && (
          <Button
            size="xs"
            variant="outline"
            disabled={busy !== null}
            title={`${state.ahead} local and ${state.behind} remote commits: replay your commits on top of the upstream`}
            leading={<Download size={12} aria-hidden />}
            onClick={() => fire(run('pull', { op: 'pull', rebase: true }), 'Rebase')}
          >
            Rebase onto upstream
          </Button>
        )}
        {hasUpstream && (
          <Button
            size="xs"
            variant="outline"
            disabled={busy !== null}
            title="Push local commits to the upstream branch"
            leading={<Upload size={12} aria-hidden />}
            onClick={() => fire(run('push', { op: 'push' }), 'Push')}
          >
            {state.ahead > 0 ? `Push ${state.ahead}` : 'Push'}
          </Button>
        )}
        {hasUpstream && (
          <Button
            size="xs"
            variant="outline"
            disabled={busy !== null}
            title="Fetch, fast-forward from the upstream, then push"
            leading={<GitCompareArrows size={12} aria-hidden />}
            onClick={() => fire(run('sync', { op: 'sync' }), 'Sync')}
          >
            Sync
          </Button>
        )}
        {canPublish && (
          <Button
            size="xs"
            variant="solid"
            disabled={busy !== null}
            title={`Push ${state.branch} to ${state.defaultRemote} and track it`}
            leading={<Cloud size={12} aria-hidden />}
            onClick={() => fire(run('publish', { op: 'publish' }), 'Publish')}
          >
            Publish branch
          </Button>
        )}
        {!hasRemote && !state.detached && (
          <span className="cdx-git__stat">No remote yet. Add one under Remotes to push.</span>
        )}
        {busy && <span className="cdx-git__stat">Working…</span>}
      </div>
    </header>
  )
}

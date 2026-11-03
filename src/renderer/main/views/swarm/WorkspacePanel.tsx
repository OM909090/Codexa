import { useMemo, useState, type ReactElement } from 'react'
import {
  GitBranch,
  GitMerge,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Loader2,
  FileDiff,
  Trash2,
  ShieldCheck
} from 'lucide-react'
import type { AgentWorkspaceStage, AgentWorkspaceView } from '@shared/agentWorkspace'
import { useAgentWorkspaces } from '../../hooks/useAgentWorkspaces'
import { pushToast } from '../../components/Toast'
import './WorkspacePanel.css'

/**
 * THE AGENT WORKSPACES PANEL
 *
 * Where the parallel coding tasks live: each one's isolation (its branch, its
 * base commit, its file scope), its real change set, and the ONE path its
 * changes take into the owner's branch.
 *
 * The state machine it shows is the pipeline's, not a decoration:
 *
 *   Preparing → Working → Changes Ready → Validating → Awaiting Review → Integrated
 *
 * with `Blocked`, `Conflict`, `Failed`, `Cancelled` and `Recovery Required` as
 * the off-ramps. A task that says "Changes Ready" really has a reviewable
 * diff; a task that says "Integrated" really landed.
 *
 * WHY THE COUNTS ARE SHOWN PER FILE
 * ─────────────────────────────────
 * The +N/−M numbers come from the ACTUAL diff, so they are the same numbers
 * the diff view shows. Showing a total alone would hide WHICH file grew, and
 * a multi-file change is where a total is least useful.
 */
const STAGE_ORDER: readonly AgentWorkspaceStage[] = [
  'preparing',
  'working',
  'changes_ready',
  'validating',
  'awaiting_review',
  'integrated'
]

const STAGE_LABEL: Record<AgentWorkspaceStage, string> = {
  preparing: 'Preparing',
  working: 'Working',
  changes_ready: 'Changes Ready',
  validating: 'Validating',
  awaiting_review: 'Awaiting Review',
  integrated: 'Integrated',
  blocked: 'Blocked',
  conflict: 'Conflict',
  failed: 'Failed',
  cancelled: 'Cancelled',
  recovery_required: 'Recovery Required'
}

/**
 * The label for the REVIEW's stage.
 *
 * The review carries the PIPELINE's stage vocabulary (`review`, `conflict`,
 * `blocked`, `checks`, …), which is different from the record lifecycle's
 * (`preparing`, `working`, `changes_ready`, …). The panel showed the
 * lifecycle stage on the row and NEVER showed the review's stage — so the
 * owner could not tell why a change was refused.
 */
const REVIEW_STAGE_LABEL: Record<string, string> = {
  review: 'Ready to review',
  validate: 'Validating',
  candidate: 'Preparing candidate',
  conflict: 'Conflict',
  checks: 'Running checks',
  awaiting_review: 'Awaiting review',
  integrated: 'Integrated',
  blocked: 'Blocked',
  failed: 'Failed'
}

/** The stage icon for a task's state. */
function StageIcon({ stage }: { stage: AgentWorkspaceStage }): ReactElement {
  switch (stage) {
    case 'integrated':
      return <CheckCircle2 size={13} className="cdx-ws__icon ok" />
    case 'blocked':
    case 'conflict':
      return <AlertTriangle size={13} className="cdx-ws__icon warn" />
    case 'failed':
      return <XCircle size={13} className="cdx-ws__icon err" />
    case 'validating':
      return <Loader2 size={13} className="cdx-ws__icon spin" />
    default:
      return <GitBranch size={13} />
  }
}

/** The pipeline position, for the progress rail. */
function stageIndex(stage: AgentWorkspaceStage): number {
  const i = STAGE_ORDER.indexOf(stage)
  return i < 0 ? 0 : i
}

/** Whether a stage is off the happy path. */
function isOffPath(stage: AgentWorkspaceStage): boolean {
  return stage !== 'integrated' && !STAGE_ORDER.includes(stage)
}

export function WorkspacePanel() {
  const { workspaces, loading, review, checks, promotion, busy, open, close, runChecks, promote, release } =
    useAgentWorkspaces()
  const [target, setTarget] = useState('')
  // The target branch is bound to the task it was typed for. It used to
  // survive a task switch — so the owner typed `release-1.2` for task A,
  // clicked task B, and the Promote button for task B fast-forwarded task B
  // into `release-1.2`, a branch they had chosen for a different task.
  const [targetFor, setTargetFor] = useState<string | null>(null)
  const boundTarget = targetFor === (review?.taskId ?? null) ? target : ''
  const setBoundTarget = (v: string): void => {
    setTarget(v)
    setTargetFor(review?.taskId ?? null)
  }
  const [expanded, setExpanded] = useState(false)

  const active = useMemo(
    () => workspaces.filter((w) => w.stage !== 'integrated' && w.stage !== 'cancelled'),
    [workspaces]
  )
  const done = useMemo(
    () => workspaces.filter((w) => w.stage === 'integrated' || w.stage === 'cancelled'),
    [workspaces]
  )

  // Whether the backend would ACCEPT this promotion. The stage is the
  // authority: `mergeable` alone is only the textual merge check.
  const promotable = Boolean(review && review.stage === 'review' && review.mergeable)

  if (loading) {
    return (
      <div className="cdx-ws">
        <div className="cdx-ws__empty">Loading agent workspaces…</div>
      </div>
    )
  }

  if (workspaces.length === 0) {
    return (
      <div className="cdx-ws">
        <div className="cdx-ws__empty">
          <ShieldCheck size={22} />
          <p>
            No parallel coding tasks yet. When the swarm dispatches an agent, it gets its own branch and
            workspace here — and its changes come back through this panel for review before they touch your
            branch.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="cdx-ws">
      <div className="cdx-ws__head">
        <span>Agent workspaces</span>
        <span className="cdx-ws__count">
          {active.length} active{done.length > 0 ? ` · ${done.length} done` : ''}
        </span>
      </div>

      <div className="cdx-ws__list">
        {active.map((w) => (
          <WorkspaceRow key={w.taskId} workspace={w} onOpen={() => void open(w.taskId)} />
        ))}
      </div>

      {done.length > 0 && (
        <>
          <button type="button" className="cdx-ws__more" onClick={() => setExpanded((v) => !v)}>
            {expanded ? 'Hide' : 'Show'} {done.length} finished
          </button>
          {expanded && (
            <div className="cdx-ws__list">
              {done.map((w) => (
                <WorkspaceRow key={w.taskId} workspace={w} onOpen={() => void open(w.taskId)} />
              ))}
            </div>
          )}
        </>
      )}

      {review && (
        <div className="cdx-ws__review">
          <div className="cdx-ws__review-head">
            <FileDiff size={14} />
            <span className="cdx-ws__review-title">{review.branchName}</span>
            <span className="cdx-ws__review-stage">{REVIEW_STAGE_LABEL[review.stage] ?? review.stage}</span>
            <span className="cdx-ws__review-stat">
              <span className="cdx-ws__add">+{review.totalAdded}</span>
              <span className="cdx-ws__del">−{review.totalRemoved}</span>
            </span>
            <button type="button" className="cdx-ws__close" onClick={close} aria-label="Close the review">
              <XCircle size={14} />
            </button>
          </div>

          <div className="cdx-ws__message">{review.message}</div>

          {review.files.length > 0 && (
            <div className="cdx-ws__files">
              {review.files.map((f) => (
                <div key={f.path} className="cdx-ws__file">
                  <span className="cdx-ws__file-path" title={f.path}>
                    {f.path}
                  </span>
                  <span className="cdx-ws__file-status">{f.status}</span>
                  {f.binary ? (
                    <span className="cdx-ws__file-binary">binary</span>
                  ) : (
                    <span className="cdx-ws__file-count">
                      <span className="cdx-ws__add">+{f.added}</span>
                      <span className="cdx-ws__del">−{f.removed}</span>
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {review.conflicts.length > 0 && (
            <div className="cdx-ws__conflicts">
              {review.conflicts.map((c, i) => (
                <div key={i} className="cdx-ws__conflict">
                  <AlertTriangle size={12} />
                  <span>{c.detail}</span>
                </div>
              ))}
            </div>
          )}

          {review.unexpectedFiles.length > 0 && (
            <div className="cdx-ws__conflicts">
              <div className="cdx-ws__conflict">
                <AlertTriangle size={12} />
                <span>
                  Outside the task&apos;s declared scope: {review.unexpectedFiles.join(', ')}
                </span>
              </div>
            </div>
          )}

          <div className="cdx-ws__actions">
            <button
              type="button"
              className="cdx-ws__btn"
              disabled={busy || review.files.length === 0}
              onClick={() => void runChecks()}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <ShieldCheck size={13} />}
              Run checks
            </button>
            <input
              className="cdx-ws__target"
              placeholder="target branch (default: current)"
              value={boundTarget}
              onChange={(e) => setBoundTarget(e.target.value)}
            />
            <button
              type="button"
              className="cdx-ws__btn primary"
              // The REAL gate is the review's STAGE, not just `mergeable`.
              // `mergeable` is only the textual merge check, so a task with a
              // semantic conflict, an out-of-scope file, or a merge check that
              // could not run was still promotable — the button was enabled,
              // the click burned a candidate branch + a full validation run,
              // and only then did the pipeline refuse.
              disabled={busy || !promotable}
              title={
                promotable
                  ? 'Integrate this change into the target branch'
                  : (review.message || 'This change cannot be promoted yet.')
              }
              onClick={() => void promote(boundTarget.trim() || undefined)}
            >
              <GitMerge size={13} />
              Promote
            </button>
            <button
              type="button"
              className="cdx-ws__btn danger"
              disabled={busy}
              onClick={() => {
                void release(review.taskId).then((r) => {
                  pushToast(
                    r.ok ? 'Workspace released' : `Not released: ${r.reason ?? 'unknown reason'}`,
                    r.ok ? 'info' : 'error'
                  )
                  if (r.ok) close()
                })
              }}
            >
              <Trash2 size={13} />
              Release
            </button>
          </div>

          {checks && (
            <div className="cdx-ws__checks">
              {checks.length === 0 && <div className="cdx-ws__check">This repository declares no check scripts.</div>}
              {checks.map((c, i) => (
                <div key={i} className={`cdx-ws__check ${c.ok ? 'ok' : 'err'}`}>
                  {c.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                  <b>{c.label}</b>
                  {c.output && <pre>{c.output.slice(0, 2000)}</pre>}
                </div>
              ))}
            </div>
          )}

          {promotion && (
            <div className={`cdx-ws__promotion ${promotion.ok ? 'ok' : 'err'}`}>
              {promotion.ok ? (
                <>
                  <CheckCircle2 size={13} /> Integrated into <b>{promotion.target}</b>
                  {promotion.commit ? ` (${promotion.commit.slice(0, 8)})` : ''}
                </>
              ) : (
                <>
                  <XCircle size={13} /> {promotion.reason ?? 'The promotion failed.'}
                  {promotion.preservedCandidate ? (
                    <div className="cdx-ws__preserved">
                      The candidate was preserved: <code>{promotion.preservedCandidate}</code>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** One task's row: its state, its branch, its scope, and its last activity. */
function WorkspaceRow({
  workspace,
  onOpen
}: {
  workspace: AgentWorkspaceView
  onOpen: () => void
}): ReactElement {
  const idx = stageIndex(workspace.stage)
  const off = isOffPath(workspace.stage)
  return (
    <button type="button" className="cdx-ws__row" onClick={onOpen} title="Open this task's change set">
      <div className="cdx-ws__row-head">
        <StageIcon stage={workspace.stage} />
        <span className="cdx-ws__row-name">{workspace.taskId}</span>
        <span className={`cdx-ws__row-stage ${off ? 'off' : ''}`}>{STAGE_LABEL[workspace.stage]}</span>
      </div>
      <div className="cdx-ws__row-branch">
        <GitBranch size={11} />
        <span>{workspace.branchName}</span>
        <span className="cdx-ws__row-commits">
          {workspace.baseCommit} → {workspace.headCommit}
        </span>
      </div>
      {!off && (
        <div className="cdx-ws__rail" aria-hidden>
          {STAGE_ORDER.map((s, i) => (
            <span key={s} className={`cdx-ws__rail-dot ${i <= idx ? 'on' : ''}`} />
          ))}
        </div>
      )}
      {workspace.notes && <div className="cdx-ws__row-notes">{workspace.notes}</div>}
    </button>
  )
}

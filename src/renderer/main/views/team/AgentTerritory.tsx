import { useCallback, useEffect, useMemo, useState } from 'react'
import { Users, Shield, GitBranch, CheckCircle2, Clock, ChevronDown, ChevronUp, Trash2 } from 'lucide-react'
import {
  isResumableMemberStatus,
  type CollabPhase,
  type TeamBoardChannel,
  type TeamDocName,
  type TeamMemberView,
  type TeamView
} from '@shared/team'
import type { WorkspaceId } from '@shared/types'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../../lib/api'
import { pushToast } from '../../components/Toast'
import { SafeMarkdown } from '../../components/SafeMarkdown'
import { Button } from '../../components/Button'
import { DiffPane } from '../code/DiffPane'
import { nextDiffId } from '../code/helpers'
import { refreshTeams, useTeams } from '../../lib/teamStore'
import { setSubagentFocus } from '../../lib/subagentFocus'
import './team.css'

type Tab = 'agents' | 'changes' | 'plan' | 'contracts' | 'dossiers' | 'tasks' | 'ownership' | 'board' | 'output'

const DEFAULT_TABS: ReadonlyArray<{ id: Tab; label: string }> = [
  { id: 'agents', label: 'Agents' },
  { id: 'changes', label: 'Who changed what' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'ownership', label: 'Ownership' },
  { id: 'board', label: 'Board' },
  { id: 'output', label: 'Outputs' }
]

const COLLAB_TABS: ReadonlyArray<{ id: Tab; label: string }> = [
  { id: 'agents', label: 'Squads & Agents' },
  { id: 'plan', label: 'Plan & Reviews' },
  { id: 'contracts', label: 'Contracts & Worktrees' },
  { id: 'dossiers', label: 'Area Dossiers' },
  { id: 'board', label: 'Shared Board' },
  { id: 'changes', label: 'Who changed what' },
  { id: 'ownership', label: 'Ownership' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'output', label: 'Outputs' }
]

const COLLAB_PHASES: ReadonlyArray<{ id: CollabPhase; label: string }> = [
  { id: 'audit', label: '1–2. Audit & Hold' },
  { id: 'council', label: '3. Planner Council' },
  { id: 'review', label: '4. Worker Review' },
  { id: 'refine', label: '5. Refine & Freeze' },
  { id: 'mobilize', label: '6. Lead Mobilize' },
  { id: 'execute', label: '7. Worktrees' },
  { id: 'integrate', label: '8. Merge Train' },
  { id: 'verify', label: '9. Verifier' },
  { id: 'complete', label: '10. Complete' }
]

const PHASE_ORDER: Record<CollabPhase, number> = {
  triage: 0,
  audit: 1,
  report: 1,
  council: 2,
  review: 3,
  refine: 4,
  freeze: 4,
  mobilize: 5,
  execute: 6,
  integrate: 7,
  verify: 8,
  complete: 9
}

const DOC_FOR: Partial<Record<Tab, TeamDocName>> = {
  tasks: 'tasks',
  ownership: 'ownership',
  board: 'board',
  plan: 'plan',
  contracts: 'contracts',
  dossiers: 'dossiers'
}

interface FileRow {
  path: string
  by: Array<{ agentId: string; name: string; added: number; removed: number; edits: number; lastAt: number; cross: boolean; declared: boolean }>
  ownerName?: string
  undeclared: boolean
  lastAt: number
  added: number
  removed: number
}

function buildFileRows(team: TeamView): FileRow[] {
  const map = new Map<string, FileRow>()
  for (const m of team.members) {
    for (const f of m.files) {
      const row = map.get(f.path) ?? { path: f.path, by: [], undeclared: false, lastAt: 0, added: 0, removed: 0 }
      row.by.push({
        agentId: m.agentId,
        name: m.name,
        added: f.added,
        removed: f.removed,
        edits: f.edits,
        lastAt: f.lastAt,
        cross: f.cross,
        declared: f.declared
      })
      row.added += f.added
      row.removed += f.removed
      row.lastAt = Math.max(row.lastAt, f.lastAt)
      if (f.cross && !f.declared) row.undeclared = true
      if (f.owner) row.ownerName = team.members.find((x) => x.agentId === f.owner)?.name ?? f.owner
      map.set(f.path, row)
    }
  }
  return [...map.values()].sort((a, b) => b.lastAt - a.lastAt)
}

function countBy(team: TeamView, status: TeamMemberView['status']): number {
  return team.members.filter((m) => m.status === status).length
}

function tokens(n: number): string {
  if (n < 1000) return String(n)
  return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
}

/**
 * The Agent Territory: live task & coordination page for subagent teams and
 * Collaborative Mode (Planners + Workers squads, Cold Hold dossiers, Council Board,
 * Worker Review votes, Lead Worker election, isolated Git worktrees, Merge Train,
 * and Independent Verifier).
 */
interface TeamDeleteBridge {
  teamDelete?: (teamId: string) => Promise<{ ok: boolean; message: string }>
  teamClearFinished?: (workspace?: WorkspaceId) => Promise<{ ok: boolean; deleted: number; message: string }>
  teamIntegrationDiff?: (teamId: string) => Promise<{
    ok: boolean
    branch: string
    promoted: boolean
    files: Array<{ status: string; path: string }>
    stat: string
    message?: string
  }>
  teamPromoteIntegration?: (
    teamId: string,
    mode?: 'merge' | 'squash'
  ) => Promise<{ ok: boolean; branch: string; message: string; filesChanged: number }>
}

export function AgentTerritory({ workspace, initialTeamId }: { workspace: WorkspaceId; initialTeamId?: string }) {
  const all = useTeams()
  const [deletedIds, setDeletedIds] = useState<Set<string>>(() => new Set())
  const [deleting, setDeleting] = useState(false)
  const [confirmAction, setConfirmAction] = useState<'stop' | 'delete' | 'clear' | null>(null)
  const [integrationBusy, setIntegrationBusy] = useState<'preview' | 'merge' | 'squash' | null>(null)
  const [integrationPreview, setIntegrationPreview] = useState<{
    teamId: string
    branch: string
    promoted: boolean
    files: Array<{ status: string; path: string }>
    stat: string
    message?: string
  } | null>(null)
  const teams = useMemo(
    () => all.filter((t) => t.workspace === workspace && !deletedIds.has(t.teamId)),
    [all, workspace, deletedIds]
  )
  const [pickedId, setPickedId] = useState<string | undefined>(initialTeamId)
  const team = teams.find((t) => t.teamId === pickedId) ?? teams[0]
  const [tab, setTab] = useState<Tab>('agents')
  const [boardChannel, setBoardChannel] = useState<'all' | TeamBoardChannel>('all')
  const [doc, setDoc] = useState('')
  const [goalExpanded, setGoalExpanded] = useState(false)
  const [diff, setDiff] = useState<{ id: number; path: string; before: string; after: string } | null>(null)

  useEffect(() => {
    setGoalExpanded(false)
    setConfirmAction(null)
    setIntegrationPreview(null)
  }, [team?.teamId])

  useEffect(() => {
    if (!confirmAction) return
    const timer = window.setTimeout(() => setConfirmAction(null), 6000)
    return () => window.clearTimeout(timer)
  }, [confirmAction])

  const isCollab = team?.mode === 'collaborative'
  const tabs = isCollab ? COLLAB_TABS : DEFAULT_TABS

  const shape = team
    ? `${team.status}|${team.collabPhase ?? ''}|${team.reviewRound ?? 1}|${team.board.length}|${(team.planItems ?? []).length}|${team.members
        .map((m) => `${m.status}/${m.stage}/${m.holdState ?? ''}/${m.reviewVote ?? ''}/${m.files.length}`)
        .join(',')}`
    : ''

  useEffect(() => {
    const name = DOC_FOR[tab]
    if (!name || !team || !hasBridge) return
    let alive = true
    void codexa
      .teamDoc(team.teamId, name)
      .then((text) => {
        if (alive) setDoc(text)
      })
      .catch((err) => {
        swallow(err, 'ui.team_doc_load_failed', { teamId: team.teamId, name })
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, team?.teamId, shape])

  const openDiff = useCallback(
    async (row: FileRow) => {
      if (!team || row.by.length === 0) return
      const latest = [...row.by].sort((a, b) => b.lastAt - a.lastAt)[0]
      if (!latest) return
      try {
        const d = await codexa.teamFileDiff(team.teamId, latest.agentId, row.path)
        if (!d) {
          pushToast('No diff is available for this file.', 'info')
          return
        }
        setDiff({ id: nextDiffId(), path: row.path, before: d.before, after: d.after })
      } catch (err) {
        swallow(err, 'ui.team_file_diff_failed', { teamId: team.teamId, path: row.path })
        pushToast('Could not read that change.', 'error')
      }
    },
    [team]
  )

  const stop = async (): Promise<void> => {
    if (!team) return
    setConfirmAction(null)
    try {
      const res = await codexa.teamCancel(team.teamId)
      pushToast(res.message, res.ok ? 'info' : 'error')
    } catch (err) {
      swallow(err, 'ui.team_cancel_failed', { teamId: team.teamId })
      pushToast(err instanceof Error ? err.message : 'Failed to stop team.', 'error')
    }
  }

  const resumeAll = async (): Promise<void> => {
    if (!team) return
    try {
      const res = await codexa.teamResume(team.teamId)
      pushToast(res.message, res.ok ? 'info' : 'error')
    } catch (err) {
      swallow(err, 'ui.team_resume_all_failed', { teamId: team.teamId })
      pushToast(err instanceof Error ? err.message : 'Failed to resume team.', 'error')
    }
  }

  const resumeMember = async (agentId: string): Promise<void> => {
    if (!team) return
    try {
      const res = await codexa.teamResume(team.teamId, agentId)
      pushToast(res.message, res.ok ? 'info' : 'error')
    } catch (err) {
      swallow(err, 'ui.team_resume_member_failed', { teamId: team.teamId, agentId })
      pushToast(err instanceof Error ? err.message : 'Failed to resume agent.', 'error')
    }
  }

  const stopMember = async (agentId: string): Promise<void> => {
    if (!team) return
    try {
      const res = await codexa.teamCancel(team.teamId, agentId)
      pushToast(res.message, res.ok ? 'info' : 'error')
    } catch (err) {
      swallow(err, 'ui.team_cancel_member_failed', { teamId: team.teamId, agentId })
      pushToast(err instanceof Error ? err.message : 'Failed to stop agent.', 'error')
    }
  }

  const teamBridge = codexa as unknown as TeamDeleteBridge
  const finishedTeams = useMemo(() => teams.filter((t) => t.status !== 'running'), [teams])

  const previewIntegration = async (): Promise<void> => {
    if (!team || !hasBridge || integrationBusy) return
    if (typeof teamBridge.teamIntegrationDiff !== 'function') {
      pushToast('Integration branch preview is unavailable in this build.', 'error')
      return
    }
    setIntegrationBusy('preview')
    try {
      const res = await teamBridge.teamIntegrationDiff(team.teamId)
      setIntegrationPreview({
        teamId: team.teamId,
        branch: res.branch,
        promoted: res.promoted,
        files: res.files,
        stat: res.stat,
        message: res.message
      })
      if (!res.ok && res.message) pushToast(res.message, 'info')
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setIntegrationBusy(null)
    }
  }

  const promoteIntegration = async (mode: 'merge' | 'squash'): Promise<void> => {
    if (!team || !hasBridge || integrationBusy) return
    if (typeof teamBridge.teamPromoteIntegration !== 'function') {
      pushToast('Integration branch promotion is unavailable in this build.', 'error')
      return
    }
    setIntegrationBusy(mode)
    try {
      const res = await teamBridge.teamPromoteIntegration(team.teamId, mode)
      pushToast(res.message, res.ok ? 'info' : 'error')
      if (res.ok) {
        setIntegrationPreview((prev) => (prev && prev.teamId === team.teamId ? { ...prev, promoted: true } : prev))
        refreshTeams()
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setIntegrationBusy(null)
    }
  }

  const deleteCurrentTeam = async (): Promise<void> => {
    if (!team || !hasBridge || deleting) return
    if (typeof teamBridge.teamDelete !== 'function') {
      pushToast('Team deletion is unavailable in this build.', 'error')
      return
    }
    setConfirmAction(null)
    setDeleting(true)
    try {
      const targetId = team.teamId
      const res = await teamBridge.teamDelete(targetId)
      pushToast(res.message, res.ok ? 'info' : 'error')
      if (res.ok) {
        const nextTeam = teams.find((t) => t.teamId !== targetId)
        setDeletedIds((prev) => {
          const next = new Set(prev)
          next.add(targetId)
          return next
        })
        setPickedId(nextTeam?.teamId)
        refreshTeams()
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setDeleting(false)
    }
  }

  const clearFinishedTeams = async (): Promise<void> => {
    if (!hasBridge || deleting || finishedTeams.length === 0) return
    if (typeof teamBridge.teamClearFinished !== 'function') {
      pushToast('Clearing finished teams is unavailable in this build.', 'error')
      return
    }
    setConfirmAction(null)
    setDeleting(true)
    try {
      const res = await teamBridge.teamClearFinished(workspace)
      pushToast(res.message, res.ok ? 'info' : 'error')
      if (res.ok) {
        const cleared = new Set(finishedTeams.map((t) => t.teamId))
        const nextRunning = teams.find((t) => !cleared.has(t.teamId))
        setDeletedIds((prev) => {
          const next = new Set(prev)
          for (const id of cleared) next.add(id)
          return next
        })
        setPickedId(nextRunning?.teamId)
        refreshTeams()
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setDeleting(false)
    }
  }

  if (teams.length === 0) {
    return (
      <div className="cdx-terr cdx-terr--empty">
        <Users size={22} />
        <p>No subagent teams yet.</p>
        <span>
          When the orchestrator splits work across subagents (or runs Collaborative Mode in the Code workspace), the team
          appears here: Planners, Squad Workers, Area Dossiers, the Shared Board, isolated Git worktrees, and every file change.
        </span>
      </div>
    )
  }

  const rows = team ? buildFileRows(team) : []
  const running = team ? countBy(team, 'running') : 0
  const holding = team ? countBy(team, 'holding') : 0
  const blocked = team ? countBy(team, 'blocked') : 0
  const done = team ? countBy(team, 'done') : 0
  const failed = team ? countBy(team, 'failed') : 0
  const queued = team ? countBy(team, 'pending') : 0
  const resumable = team ? team.members.filter((m) => m.resumable || isResumableMemberStatus(m.status)).length : 0
  const leadMember = team?.leadAgentId ? team.members.find((m) => m.agentId === team.leadAgentId) : undefined
  const chairMember = team?.chairAgentId ? team.members.find((m) => m.agentId === team.chairAgentId) : undefined
  const isLongGoal = Boolean(team && (team.goal.length > 180 || team.goal.includes('\n')))

  return (
    <div className="cdx-terr">
      <div className="cdx-terr__bar">
        <Users size={13} />
        <span className="cdx-terr__heading">Agent Territory</span>
        {isCollab && <span className="cdx-terr__mode-pill">Collaborative Mode</span>}
        <div className="cdx-terr__bar-actions">
          {teams.length > 1 && (
            <select className="cdx-terr__select" value={team?.teamId} onChange={(e) => setPickedId(e.target.value)} aria-label="Team">
              {teams.map((t) => (
                <option key={t.teamId} value={t.teamId}>
                  {t.title} · {t.mode === 'collaborative' ? `collab (${t.collabPhase ?? t.status})` : t.status}
                </option>
              ))}
            </select>
          )}
          {team &&
            (confirmAction === 'delete' ? (
              <span className="cdx-terr__confirm-bar" role="alert">
                <span>Delete team &amp; worktrees?</span>
                <button
                  type="button"
                  className="cdx-terr__clear-btn"
                  onClick={() => { void deleteCurrentTeam().catch((err) => swallow(err, 'ui.team_delete_unhandled')) }}
                  disabled={deleting}
                >
                  Confirm delete
                </button>
                <button type="button" className="cdx-team__btn" onClick={() => setConfirmAction(null)}>
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="cdx-terr__icon-btn cdx-terr__icon-btn--danger"
                onClick={() => setConfirmAction('delete')}
                disabled={deleting}
                title={`Delete "${team.title}"`}
                aria-label={`Delete team ${team.title}`}
              >
                <Trash2 size={13} />
              </button>
            ))}
          {finishedTeams.length > 0 &&
            (confirmAction === 'clear' ? (
              <span className="cdx-terr__confirm-bar" role="alert">
                <span>Clear {finishedTeams.length} finished?</span>
                <button
                  type="button"
                  className="cdx-terr__clear-btn"
                  onClick={() => { void clearFinishedTeams().catch((err) => swallow(err, 'ui.team_clear_unhandled')) }}
                  disabled={deleting}
                >
                  Confirm clear
                </button>
                <button type="button" className="cdx-team__btn" onClick={() => setConfirmAction(null)}>
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="cdx-terr__clear-btn"
                onClick={() => setConfirmAction('clear')}
                disabled={deleting}
                title={`Clear ${finishedTeams.length} finished team${finishedTeams.length === 1 ? '' : 's'}`}
              >
                Clear finished ({finishedTeams.length})
              </button>
            ))}
        </div>
      </div>

      {team && (
        <>
          <section className="cdx-terr__summary">
            <div className="cdx-terr__titleline">
              <strong>{team.title}</strong>
              <span className={`cdx-terr__status cdx-terr__status--${team.status}`}>{team.status}</span>
              {isCollab && team.collabPhase && (
                <span className="cdx-terr__phase-badge">
                  Phase: {team.collabPhase}
                  {(team.collabPhase === 'review' || team.collabPhase === 'refine') && (team.reviewRound ?? 1) > 1
                    ? ` (R${team.reviewRound})`
                    : ''}
                </span>
              )}
              {isCollab && team.boardOwner && (
                <span className="cdx-terr__owner-badge">
                  <Shield size={11} />
                  Board: {team.boardOwner === 'planners' ? 'Planners Only (Workers Watching)' : team.boardOwner === 'workers' ? 'Lead & Joined Workers (Planners Holding)' : 'Runtime Gate'}
                </span>
              )}
            </div>

            <div className="cdx-terr__goal-wrap">
              <p className={`cdx-terr__goal${isLongGoal && !goalExpanded ? ' cdx-terr__goal--clamped' : ''}`}>
                {team.goal}
              </p>
              {isLongGoal && (
                <button
                  type="button"
                  className="cdx-terr__goal-toggle"
                  onClick={() => setGoalExpanded((v) => !v)}
                  aria-expanded={goalExpanded}
                >
                  {goalExpanded ? (
                    <>
                      Hide full prompt <ChevronUp size={12} />
                    </>
                  ) : (
                    <>
                      Show full prompt <ChevronDown size={12} />
                    </>
                  )}
                </button>
              )}
            </div>

            {/* Collaborative Mode 10-Phase Pipeline Stepper */}
            {isCollab && (
              <div className="cdx-terr__stepper" role="list" aria-label="Collaborative mode lifecycle">
                {COLLAB_PHASES.map((step) => {
                  const curIdx = PHASE_ORDER[team.collabPhase ?? 'audit'] ?? 1
                  const stepIdx = PHASE_ORDER[step.id] ?? 1
                  const state =
                    team.status === 'failed' && stepIdx === curIdx
                      ? 'failed'
                      : team.status === 'done' || stepIdx < curIdx
                        ? 'done'
                        : stepIdx === curIdx
                          ? 'active'
                          : 'upcoming'
                  return (
                    <div key={step.id} className={`cdx-terr__step cdx-terr__step--${state}`} role="listitem">
                      {state === 'done' ? <CheckCircle2 size={11} /> : state === 'active' ? <Clock size={11} /> : null}
                      <span>{step.label}</span>
                    </div>
                  )
                })}
              </div>
            )}

            <div className="cdx-terr__counts">
              <span>{team.members.length} agents</span>
              {running > 0 && <span className="cdx-terr__count--run">{running} running</span>}
              {holding > 0 && <span className="cdx-terr__count--hold">{holding} holding</span>}
              {queued > 0 && <span>{queued} queued</span>}
              {blocked > 0 && <span className="cdx-terr__count--warn">{blocked} blocked</span>}
              <span>{done} done</span>
              {failed > 0 && <span className="cdx-terr__count--bad">{failed} failed</span>}
              <span>
                {rows.length} file{rows.length === 1 ? '' : 's'} changed
              </span>
              <span>{team.isolation === 'worktree' ? 'isolated git worktrees' : 'shared tree · ownership enforced'}</span>
              {chairMember && <span>Chair: {chairMember.name}</span>}
              {leadMember && <span className="cdx-terr__count--lead">★ Lead Worker: {leadMember.name}</span>}
            </div>

            {isCollab &&
              team.integrationBranch &&
              (team.collabPhase === 'verify' || team.collabPhase === 'complete' || team.status === 'done') && (
                <div className="cdx-terr__integrate">
                  <div className="cdx-terr__integrate-head">
                    <span className="cdx-terr__worktree">
                      <GitBranch size={12} />
                      <code>{team.integrationBranch}</code>
                    </span>
                    <div className="cdx-terr__integrate-actions">
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => { void previewIntegration().catch((err) => swallow(err, 'ui.team_preview_unhandled')) }}
                        disabled={integrationBusy !== null}
                      >
                        {integrationBusy === 'preview' ? 'Checking…' : 'Preview Diff'}
                      </Button>
                      <Button
                        size="xs"
                        variant="solid"
                        onClick={() => { void promoteIntegration('merge').catch((err) => swallow(err, 'ui.team_merge_unhandled')) }}
                        disabled={integrationBusy !== null}
                      >
                        {integrationBusy === 'merge' ? 'Merging…' : 'Merge into Repo'}
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => { void promoteIntegration('squash').catch((err) => swallow(err, 'ui.team_squash_unhandled')) }}
                        disabled={integrationBusy !== null}
                      >
                        {integrationBusy === 'squash' ? 'Applying…' : 'Squash & Stage'}
                      </Button>
                    </div>
                  </div>
                  {integrationPreview && integrationPreview.teamId === team.teamId && (
                    <div className="cdx-terr__integrate-preview">
                      <div className="cdx-terr__integrate-meta">
                        <span>
                          {integrationPreview.promoted
                            ? 'Promoted into open repository'
                            : `${integrationPreview.files.length} changed file${integrationPreview.files.length === 1 ? '' : 's'} vs HEAD`}
                        </span>
                        <button
                          type="button"
                          className="cdx-team__btn"
                          onClick={() => setIntegrationPreview(null)}
                        >
                          Hide
                        </button>
                      </div>
                      {integrationPreview.message && <div className="cdx-terr__muted">{integrationPreview.message}</div>}
                      {integrationPreview.files.length > 0 && (
                        <ul className="cdx-terr__integrate-files">
                          {integrationPreview.files.slice(0, 25).map((f) => (
                            <li key={`${f.status}:${f.path}`}>
                              <span className="cdx-terr__board-kind">{f.status}</span>
                              <code>{f.path}</code>
                            </li>
                          ))}
                          {integrationPreview.files.length > 25 && (
                            <li className="cdx-terr__muted">+{integrationPreview.files.length - 25} more files</li>
                          )}
                        </ul>
                      )}
                      {integrationPreview.stat && <pre className="cdx-terr__integrate-stat">{integrationPreview.stat}</pre>}
                    </div>
                  )}
                </div>
              )}

            <div className="cdx-terr__actions">
              {resumable > 0 && (
                <Button size="xs" variant="solid" onClick={() => { void resumeAll().catch((err) => swallow(err, 'ui.team_resume_all_unhandled')) }}>
                  Resume {resumable === team.members.length ? 'all agents' : `${resumable} stopped agent${resumable === 1 ? '' : 's'}`}
                </Button>
              )}
              {team.status === 'running' &&
                (confirmAction === 'stop' ? (
                  <span className="cdx-terr__confirm-bar" role="alert">
                    <span>Stop all running agents? (Files stay intact)</span>
                    <button type="button" className="cdx-terr__clear-btn" onClick={() => { void stop().catch((err) => swallow(err, 'ui.team_stop_unhandled')) }}>
                      Confirm stop
                    </button>
                    <button type="button" className="cdx-team__btn" onClick={() => setConfirmAction(null)}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <Button size="xs" variant="ghost" onClick={() => setConfirmAction('stop')}>
                    Stop team
                  </Button>
                ))}
            </div>
          </section>

          <nav className="cdx-terr__tabs" role="tablist" aria-label="Team views">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={`cdx-terr__tab${tab === t.id ? ' active' : ''}`}
                onClick={() => setTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </nav>

          <div className="cdx-terr__body">
            {tab === 'agents' && (
              <div className="cdx-terr__table-wrap">
                <AgentsTable
                  team={team}
                  workspace={workspace}
                  onResume={(id) => { void resumeMember(id).catch((err) => swallow(err, 'ui.team_resume_member_unhandled', { id })) }}
                  onStop={(id) => { void stopMember(id).catch((err) => swallow(err, 'ui.team_stop_member_unhandled', { id })) }}
                />
              </div>
            )}
            {tab === 'changes' && (
              <div className="cdx-terr__table-wrap">
                <ChangesTable rows={rows} activePath={diff?.path} onOpen={(r) => { void openDiff(r).catch((err) => swallow(err, 'ui.team_open_diff_unhandled', { path: r.path })) }} />
              </div>
            )}
            {tab === 'board' && isCollab && (
              <CollabBoardView
                team={team}
                channel={boardChannel}
                onChannelChange={setBoardChannel}
                rawMarkdown={doc}
              />
            )}
            {(tab === 'tasks' ||
              tab === 'ownership' ||
              tab === 'plan' ||
              tab === 'contracts' ||
              tab === 'dossiers' ||
              (tab === 'board' && !isCollab)) && (
              <div className="cdx-terr__doc">
                <SafeMarkdown>{doc || '_Nothing recorded yet._'}</SafeMarkdown>
              </div>
            )}
            {tab === 'output' && <OutputsList team={team} />}
          </div>
          {diff && tab === 'changes' && (
            <div className="cdx-terr__diff">
              <DiffPane diffId={diff.id} path={diff.path} before={diff.before} after={diff.after} onClose={() => setDiff(null)} />
            </div>
          )}
        </>
      )}
    </div>
  )
}

function CollabBoardView({
  team,
  channel,
  onChannelChange,
  rawMarkdown
}: {
  team: TeamView
  channel: 'all' | TeamBoardChannel
  onChannelChange: (c: 'all' | TeamBoardChannel) => void
  rawMarkdown: string
}) {
  const countFor = (id: TeamBoardChannel): number => team.board.filter((e) => e.channel === id).length
  const channels: ReadonlyArray<{ id: 'all' | TeamBoardChannel; label: string }> = [
    { id: 'all', label: `All (${team.board.length})` },
    { id: 'council', label: `#council (${countFor('council')})` },
    { id: 'review', label: `#review (${countFor('review')})` },
    { id: 'mobilize', label: `#mobilize (${countFor('mobilize')})` },
    { id: 'contracts', label: `#contracts (${countFor('contracts')})` },
    { id: 'workroom', label: `#workroom (${countFor('workroom')})` }
  ]
  const filtered = useMemo(
    () => (channel === 'all' ? team.board : team.board.filter((e) => e.channel === channel)),
    [team.board, channel]
  )

  return (
    <div className="cdx-terr__collab-board">
      <div className="cdx-terr__chan-bar" role="tablist" aria-label="Board channels">
        {channels.map((c) => (
          <button
            key={c.id}
            type="button"
            className={`cdx-terr__chan-pill${channel === c.id ? ' active' : ''}`}
            onClick={() => onChannelChange(c.id)}
          >
            {c.label}
          </button>
        ))}
      </div>
      {filtered.length === 0 ? (
        channel !== 'all' ? (
          <div className="cdx-terr__board-empty">
            No messages in <code>#{channel}</code> yet.
          </div>
        ) : (
          <div className="cdx-terr__doc">
            <SafeMarkdown>{rawMarkdown || '_No messages on the board yet._'}</SafeMarkdown>
          </div>
        )
      ) : (
        <div className="cdx-terr__board-list">
          {filtered.map((e) => {
            const sender = team.members.find((m) => m.agentId === e.from)?.name ?? e.from
            const recipient = e.to ? (team.members.find((m) => m.agentId === e.to)?.name ?? e.to) : 'everyone'
            return (
              <div key={e.id} className={`cdx-terr__board-msg cdx-terr__board-msg--${e.kind}`}>
                <div className="cdx-terr__board-meta">
                  {e.channel && <span className="cdx-terr__board-chan">#{e.channel}</span>}
                  <span className="cdx-terr__board-kind">{e.kind.toUpperCase()}</span>
                  <strong>{sender}</strong>
                  <span className="cdx-terr__muted">→ {recipient}</span>
                  {e.path && <code className="cdx-terr__board-path">{e.path}</code>}
                </div>
                <div className="cdx-terr__board-body">
                  <SafeMarkdown>{e.text}</SafeMarkdown>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function AgentsTable({
  team,
  workspace,
  onResume,
  onStop
}: {
  team: TeamView
  workspace: WorkspaceId
  onResume: (agentId: string) => void
  onStop: (agentId: string) => void
}) {
  const isCollab = team.mode === 'collaborative'
  return (
    <table className="cdx-terr__table">
      <thead>
        <tr>
          <th>Agent</th>
          {isCollab && <th>Squad / Role</th>}
          <th>Status</th>
          <th>Doing now / Hold state</th>
          <th>Owns / Worktree</th>
          <th>Calls</th>
          <th>Tokens</th>
          <th>Files</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        {team.members.map((m) => {
          const isResumable = m.resumable || isResumableMemberStatus(m.status)
          const isLead = team.leadAgentId === m.agentId || m.collabRole === 'lead'
          const isChair = team.chairAgentId === m.agentId || m.collabRole === 'chair'
          return (
            <tr key={m.agentId}>
              <td>
                <button
                  type="button"
                  className="cdx-terr__link"
                  onClick={() => setSubagentFocus(workspace, { teamId: team.teamId, agentId: m.agentId })}
                  title="Open this agent's session"
                >
                  {isLead ? '★ ' : ''}
                  {m.name}
                </button>
                <div className="cdx-terr__muted">{m.role}</div>
              </td>
              {isCollab && (
                <td>
                  <div className="cdx-terr__badges">
                    {m.collabRole && (
                      <span className={`cdx-terr__role-badge cdx-terr__role-badge--${m.collabRole}`}>
                        {isChair ? 'CHAIR PLANNER' : isLead ? 'LEAD WORKER' : m.collabRole.toUpperCase()}
                      </span>
                    )}
                    {m.squadId && <span className="cdx-terr__squad-badge">{m.squadId}</span>}
                    {m.reviewVote && (
                      <span className={`cdx-terr__vote-badge cdx-terr__vote-badge--${m.reviewVote.toLowerCase()}`}>
                        {m.reviewVote}
                      </span>
                    )}
                  </div>
                </td>
              )}
              <td>
                <span className={`cdx-team__dot cdx-team__dot--${m.status}`} aria-hidden="true" />
                {m.status}
                {m.stage ? <span className="cdx-terr__muted"> · {m.stage}</span> : null}
              </td>
              <td className="cdx-terr__doing">
                {m.status === 'running'
                  ? (m.activity ?? m.stage)
                  : m.status === 'holding'
                    ? `${m.holdState?.replace(/_/g, ' ') ?? 'holding'}${m.dossierReady ? ' · dossier saved' : ''}${m.workOrderReady ? ' · worktree ready' : ''}`
                    : (m.error ?? m.progress ?? '—')}
              </td>
              <td className="cdx-terr__muted">
                <div>{m.owns.length ? m.owns.join(', ') : '—'}</div>
                {m.worktree && (
                  <div className="cdx-terr__worktree">
                    <GitBranch size={10} /> <code>{m.worktree.branch}</code>
                  </div>
                )}
              </td>
              <td>{m.toolCalls}</td>
              <td className="cdx-terr__muted">
                {tokens(m.tokens.input)} in · {tokens(m.tokens.output)} out
              </td>
              <td>{m.files.length}</td>
              <td>
                {m.status === 'running' && (
                  <Button size="xs" variant="ghost" onClick={() => onStop(m.agentId)}>
                    Stop
                  </Button>
                )}
                {isResumable && (
                  <Button size="xs" variant="ghost" onClick={() => onResume(m.agentId)}>
                    Resume
                  </Button>
                )}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

function ChangesTable({ rows, activePath, onOpen }: { rows: FileRow[]; activePath?: string; onOpen: (r: FileRow) => void }) {
  if (rows.length === 0) return <p className="cdx-terr__muted">No file changes yet.</p>
  return (
    <table className="cdx-terr__table">
      <thead>
        <tr>
          <th>File</th>
          <th>Changed by</th>
          <th>Owner</th>
          <th>+ / −</th>
          <th>Flags</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.path} className={activePath === r.path ? 'active' : undefined}>
            <td>
              <button type="button" className="cdx-terr__link" onClick={() => onOpen(r)} title={`Open the change to ${r.path}`}>
                {r.path}
              </button>
            </td>
            <td>{r.by.map((b) => `${b.name} (${b.edits})`).join(', ')}</td>
            <td>{r.ownerName ?? '—'}</td>
            <td>
              <span className="cdx-terr__add">+{r.added}</span> <span className="cdx-terr__del">−{r.removed}</span>
            </td>
            <td>
              {r.undeclared ? (
                <span className="cdx-terr__count--bad">undeclared cross-file edit</span>
              ) : r.by.some((b) => b.cross) ? (
                <span className="cdx-terr__muted">declared cross-file</span>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function OutputsList({ team }: { team: TeamView }) {
  return (
    <div className="cdx-terr__outputs">
      {team.members.map((m) => (
        <details key={m.agentId} className="cdx-terr__out" open={m.status === 'done' && team.members.length <= 3}>
          <summary>
            <span className={`cdx-team__dot cdx-team__dot--${m.status}`} aria-hidden="true" />
            {m.name} {m.collabRole ? <span className="cdx-terr__muted">[{m.collabRole}]</span> : null}{' '}
            <span className="cdx-terr__muted">{m.status}</span>
          </summary>
          {m.error && <p className="cdx-terr__error">{m.error}</p>}
          {m.report ? <SafeMarkdown>{m.report}</SafeMarkdown> : <p className="cdx-terr__muted">No report yet.</p>}
        </details>
      ))}
    </div>
  )
}

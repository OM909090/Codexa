import { useState } from 'react'
import { ArrowUpRight, ChevronDown, ChevronRight, Loader2, RotateCcw, Square, Users } from 'lucide-react'
import { isResumableMemberStatus, type TeamMemberView } from '@shared/team'
import type { WorkspaceId } from '@shared/types'
import { codexa } from '../../lib/api'
import { pushToast } from '../../components/Toast'
import type { TimelineItem } from '../../lib/restoreTimeline'
import { useTeamForTool } from '../../lib/teamStore'
import { setSubagentFocus, useSubagentFocus } from '../../lib/subagentFocus'
import { useApprovals } from '../../hooks/useApprovals'
import { ToolCard } from '../../components/ToolCard'
import './team.css'

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>

/** What a member is doing, in a few words, for the compact row. */
function stageText(m: TeamMemberView): string {
  switch (m.status) {
    case 'pending':
      return m.stage === 'queued' ? 'queued' : m.stage
    case 'holding':
      return m.stage || 'holding'
    case 'running':
    case 'blocked':
      return m.status === 'blocked' ? `blocked · ${m.progress ?? m.stage}` : (m.activity ?? m.stage)
    case 'done':
      return 'done'
    case 'failed':
      return m.error ? `failed · ${m.error.slice(0, 80)}` : 'failed'
    case 'cancelled':
      return 'stopped'
  }
}

/**
 * The compact launch card a `spawn_subagents` or `launch_collaborative_team` call leaves
 * in the parent transcript: one header line for the team and one row per member.
 */
export function TeamLaunchCard({ item, workspace, taskId }: { item: ToolItem; workspace: WorkspaceId; taskId?: string }) {
  const team = useTeamForTool(item.toolId, workspace, taskId)
  const focus = useSubagentFocus(workspace)
  const { approvals } = useApprovals()
  const [open, setOpen] = useState(true)

  if (!team) {
    if (item.result !== undefined) return <ToolCard item={item} />
    return (
      <div className="cdx-team cdx-team--pending">
        <Loader2 size={12} className="cdx-spin" />
        <span>Launching subagents…</span>
      </div>
    )
  }

  const isCollab = team.mode === 'collaborative'
  const done = team.members.filter((m) => m.status === 'done').length
  const holding = team.members.filter((m) => m.status === 'holding').length
  const working = team.members.filter((m) => m.status === 'running' || m.status === 'blocked').length
  const resumableCount = team.members.filter((m) => m.resumable || isResumableMemberStatus(m.status)).length
  const waitingRuns = new Set([...approvals.values()].map((a) => a.taskId))
  const openTerritory = (): void => {
    window.dispatchEvent(new CustomEvent('codexa:open-territory', { detail: { teamId: team.teamId, workspace } }))
  }

  const handleResumeMember = async (e: React.MouseEvent, agentId: string): Promise<void> => {
    e.stopPropagation()
    const res = await codexa.teamResume(team.teamId, agentId)
    pushToast(res.message, res.ok ? 'info' : 'error')
  }

  const handleStopMember = async (e: React.MouseEvent, agentId: string): Promise<void> => {
    e.stopPropagation()
    const res = await codexa.teamCancel(team.teamId, agentId)
    pushToast(res.message, res.ok ? 'info' : 'error')
  }

  const handleResumeAll = async (e: React.MouseEvent): Promise<void> => {
    e.stopPropagation()
    const res = await codexa.teamResume(team.teamId)
    pushToast(res.message, res.ok ? 'info' : 'error')
  }

  return (
    <div className={`cdx-team cdx-team--${team.status}${isCollab ? ' cdx-team--collab' : ''}`}>
      <div className="cdx-team__head">
        <button type="button" className="cdx-team__toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <Users size={12} />
          <span className="cdx-team__title">{team.title}</span>
          {isCollab && (
            <span className="cdx-team__collab-tag">
              Collab{team.collabPhase ? ` · ${team.collabPhase}` : ''}
            </span>
          )}
          <span className="cdx-team__count">
            {done}/{team.members.length} done
            {working > 0 ? ` · ${working} working` : ''}
            {holding > 0 ? ` · ${holding} holding` : ''}
            {team.status !== 'running' ? ` · ${team.status}` : ''}
          </span>
        </button>
        {resumableCount > 0 && (
          <button
            type="button"
            className="cdx-team__link cdx-team__link--resume"
            onClick={(e) => void handleResumeAll(e)}
            title="Resume stopped or interrupted subagents"
          >
            <RotateCcw size={11} />
            Resume
          </button>
        )}
        {workspace !== 'whatsapp' && (
          <button type="button" className="cdx-team__link" onClick={openTerritory} title="Open the Agent Territory for this team">
            Territory
            <ArrowUpRight size={11} />
          </button>
        )}
      </div>
      {open && (
        <ul className="cdx-team__rows">
          {team.members.map((m) => {
            const active = focus?.teamId === team.teamId && focus.agentId === m.agentId
            const needsApproval = Boolean(m.runId && waitingRuns.has(m.runId))
            const isResumable = m.resumable || isResumableMemberStatus(m.status)
            const isLead = team.leadAgentId === m.agentId || m.collabRole === 'lead'
            const roleLabel = isLead
              ? '★ lead'
              : m.collabRole === 'chair'
                ? 'chair'
                : m.collabRole
                  ? m.collabRole
                  : m.role
            return (
              <li key={m.agentId} style={{ display: 'flex', alignItems: 'center' }}>
                <button
                  type="button"
                  className={`cdx-team__row${active ? ' active' : ''}`}
                  onClick={() => setSubagentFocus(workspace, { teamId: team.teamId, agentId: m.agentId })}
                  title={`Open ${m.name}'s session`}
                >
                  <span className={`cdx-team__dot cdx-team__dot--${m.status}`} aria-hidden="true" />
                  <span className="cdx-team__name">{m.name}</span>
                  <span className="cdx-team__role">{roleLabel}</span>
                  <span className="cdx-team__stage">{stageText(m)}</span>
                  {needsApproval && <span className="cdx-team__flag">needs approval</span>}
                  <span className="cdx-team__calls">{m.toolCalls}</span>
                </button>
                {m.status === 'running' && (
                  <button
                    type="button"
                    className="cdx-team__btn"
                    style={{ marginRight: 6 }}
                    onClick={(e) => void handleStopMember(e, m.agentId)}
                    title={`Stop ${m.name}`}
                  >
                    <Square size={10} />
                    <span>Stop</span>
                  </button>
                )}
                {isResumable && (
                  <button
                    type="button"
                    className="cdx-team__btn cdx-team__btn--resume"
                    style={{ marginRight: 6 }}
                    onClick={(e) => void handleResumeMember(e, m.agentId)}
                    title={`Resume ${m.name} from where it stopped`}
                  >
                    <RotateCcw size={10} />
                    <span>Resume</span>
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

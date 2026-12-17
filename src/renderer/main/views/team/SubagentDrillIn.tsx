import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, RotateCcw, Square } from 'lucide-react'
import type { ContextState, WorkspaceId } from '@shared/types'
import type { ModelInfo } from '@shared/ipc'
import { isResumableMemberStatus, type TeamMemberView } from '@shared/team'
import { codexa, hasBridge } from '../../lib/api'
import { pushToast } from '../../components/Toast'
import { useAgentStream } from '../../hooks/useAgentStream'
import { useStickToBottom } from '../../hooks/useStickToBottom'
import { useTeam } from '../../lib/teamStore'
import { setSubagentFocus, useSubagentFocus } from '../../lib/subagentFocus'
import { MessageList } from '../../components/MessageList'
import './team.css'

const WORKSPACE_LABEL: Record<WorkspaceId, string> = {
  code: 'Code',
  assistant: 'Assistant',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp'
}

function statusLine(m: TeamMemberView): string {
  switch (m.status) {
    case 'running':
      return m.activity ? `${m.stage} · ${m.activity}` : m.stage
    case 'holding':
      return m.stage || (m.holdState ? `holding · ${m.holdState.replace(/_/g, ' ')}` : 'holding')
    case 'blocked':
      return `blocked${m.progress ? ` · ${m.progress}` : ''}`
    case 'pending':
      return 'queued'
    case 'done':
      return 'done'
    case 'failed':
      return `failed${m.error ? ` · ${m.error}` : ''}`
    case 'cancelled':
      return 'stopped'
    default:
      return String(m.status)
  }
}

function tokens(n: number): string {
  if (n < 1000) return String(n)
  return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
}

type SubagentContextBarState = Pick<
  ContextState,
  'contextTokens' | 'contextWindow' | 'usableContext' | 'compactionThreshold' | 'model' | 'compactions'
>

/** The member's live context fill, from the same ledger the parent meter uses. */
function SessionContextBar({ sessionId }: { sessionId: string }) {
  const [state, setState] = useState<SubagentContextBarState | null>(null)
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa
      .getContextState(sessionId)
      .then((s) => {
        if (alive) setState(s)
      })
      .catch(() => undefined)
    const unsub = codexa.onAgentEvent((e) => {
      if (e.type === 'context_state' && e.sessionId === sessionId) {
        setState((prev) => ({
          contextTokens: e.contextTokens,
          contextWindow: e.contextWindow,
          usableContext: e.usableContext,
          compactionThreshold: e.compactionThreshold,
          model: e.model,
          compactions: prev?.compactions ?? 0
        }))
      }
    })
    return () => {
      alive = false
      unsub()
    }
  }, [sessionId])
  if (!state || state.usableContext <= 0) return null
  const pct = Math.min(100, Math.round((state.contextTokens / state.usableContext) * 100))
  const tick = Math.min(100, Math.round((state.compactionThreshold / state.usableContext) * 100))
  return (
    <div
      className="cdx-drill__ctx"
      title={`${state.contextTokens.toLocaleString()} of ${state.usableContext.toLocaleString()} usable tokens. Compacts at ${tick}%.`}
    >
      <span className="cdx-drill__ctx-label">Context</span>
      {state.model && <span className="cdx-drill__ctx-model" title={`Effective model: ${state.model}`}>{state.model}</span>}
      <span className="cdx-drill__ctx-bar" aria-hidden="true">
        <span className="cdx-drill__ctx-fill" style={{ width: `${pct}%` }} />
        <span className="cdx-drill__ctx-tick" style={{ left: `${tick}%` }} />
      </span>
      <span className="cdx-drill__ctx-num">
        {tokens(state.contextTokens)} / {tokens(state.usableContext)} · {pct}% · {tokens(Math.max(0, state.usableContext - state.contextTokens))} usable left · {tokens(Math.max(0, state.compactionThreshold - state.contextTokens))} to compact
      </span>
      {state.compactions > 0 && <span className="cdx-drill__ctx-note">{state.compactions} compaction{state.compactions === 1 ? '' : 's'}</span>}
    </div>
  )
}

/**
 * A subagent's OWN session, shown inside the workspace's agent panel.
 *
 * Read-only by design: there is no prompt box. The transcript is the member's
 * real persisted conversation plus its live events; the header is the breadcrumb
 * back to the parent ("Code / api-builder"), the member's status, and its context
 * meter. To change its work the owner talks to the orchestrator.
 */
export function SubagentDrillIn({
  workspace,
  teamId,
  agentId,
  onOpenFile,
  onShowDiff
}: {
  workspace: WorkspaceId
  teamId: string
  agentId: string
  onOpenFile?: (path: string, line?: number, taskId?: string) => void
  onShowDiff?: (path: string, toolId?: string, taskId?: string) => void
}) {
  const team = useTeam(teamId)
  const member = team?.members.find((m) => m.agentId === agentId)
  const { tasks } = useAgentStream(workspace, { sessionId: member?.sessionId ?? null })
  const streamRef = useStickToBottom(tasks, member?.sessionId ?? `${teamId}:${agentId}`)
  const back = (): void => setSubagentFocus(workspace, null)
  const isResumable = Boolean(member && (member.resumable || isResumableMemberStatus(member.status)))
  const [chatModels, setChatModels] = useState<ModelInfo[]>([])
  const [modelSaving, setModelSaving] = useState(false)
  useEffect(() => {
    let alive = true
    void codexa.listModels().then((models) => {
      if (alive) setChatModels(models.filter((m) => !m.kind || m.kind === 'chat'))
    }).catch(() => undefined)
    return () => { alive = false }
  }, [])

  const handleResume = async (): Promise<void> => {
    if (!member) return
    const res = await codexa.teamResume(teamId, member.agentId)
    pushToast(res.message, res.ok ? 'info' : 'error')
  }

  const handleStop = async (): Promise<void> => {
    if (!member) return
    const res = await codexa.teamCancel(teamId, member.agentId)
    pushToast(res.message, res.ok ? 'info' : 'error')
  }

  const handleModelChange = async (model: string): Promise<void> => {
    if (!member || modelSaving) return
    setModelSaving(true)
    try {
      const res = await codexa.teamSetModel(teamId, member.agentId, model)
      pushToast(res.message, res.ok ? 'info' : 'error')
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setModelSaving(false)
    }
  }

  return (
    <div className="cdx-drill">
      <header className="cdx-drill__head">
        <button type="button" className="cdx-drill__back" onClick={back} aria-label="Back to the conversation" title="Back">
          <ArrowLeft size={13} />
        </button>
        <nav className="cdx-drill__crumbs" aria-label="Breadcrumb">
          <button type="button" className="cdx-drill__crumb" onClick={back}>
            {WORKSPACE_LABEL[workspace]}
          </button>
          <span className="cdx-drill__sep">/</span>
          <span className="cdx-drill__crumb cdx-drill__crumb--here">{member?.name ?? 'Subagent'}</span>
        </nav>
        {member && <span className={`cdx-team__dot cdx-team__dot--${member.status}`} aria-hidden="true" />}
        {member && <span className="cdx-drill__status" title={statusLine(member)}>{statusLine(member)}</span>}
        {member?.status === 'running' && (
          <button
            type="button"
            className="cdx-team__btn"
            style={{ marginLeft: 6 }}
            onClick={() => void handleStop()}
            title="Stop this agent"
          >
            <Square size={10} />
            <span>Stop</span>
          </button>
        )}
        {isResumable && (
          <button
            type="button"
            className="cdx-team__btn cdx-team__btn--resume"
            style={{ marginLeft: 6 }}
            onClick={() => void handleResume()}
            title="Resume this agent from where it stopped"
          >
            <RotateCcw size={10} />
            <span>Resume</span>
          </button>
        )}
      </header>
      {member && (
        <div className="cdx-drill__facts">
          <span>{member.role}</span>
          <span>{member.toolCalls} tool calls</span>
          <span>
            {tokens(member.tokens.input)} in · {tokens(member.tokens.output)} out
          </span>
          <span>{member.files.length} file{member.files.length === 1 ? '' : 's'} changed</span>
          {member.owns.length > 0 && <span title={member.owns.join(', ')}>owns {member.owns.join(', ')}</span>}
          <label className="cdx-drill__model">
            <span>Model</span>
            <select
              value={member.requestedModel || 'inherit'}
              disabled={modelSaving || member.status === 'done' || member.status === 'failed' || member.status === 'cancelled'}
              onChange={(event) => void handleModelChange(event.target.value)}
              aria-label={`Model for ${member.name}`}
              title={`Effective model: ${member.effectiveModel || 'provider default'}. Changes apply at the next generation boundary.`}
            >
              <option value="inherit">Inherit ({member.effectiveModel || 'orchestrator default'})</option>
              {chatModels.map((model) => <option key={model.id} value={model.id}>{model.name || model.id}</option>)}
            </select>
            {modelSaving && <span>Applying…</span>}
          </label>
        </div>
      )}
      {member?.sessionId && <SessionContextBar sessionId={member.sessionId} />}
      <div className="cdx-drill__stream" ref={streamRef}>
        {!member ? (
          <p className="cdx-drill__empty">Loading subagent…</p>
        ) : tasks.length === 0 ? (
          <p className="cdx-drill__empty">No activity yet.</p>
        ) : (
          <MessageList tasks={tasks} onOpenFile={onOpenFile} onShowDiff={onShowDiff} />
        )}
      </div>
      <p className="cdx-drill__readonly">Read-only: this is a subagent&apos;s own session. Ask the orchestrator to change its work.</p>
    </div>
  )
}

/**
 * Shared by every workspace panel: while a subagent is focused the panel shows
 * its drill-in; otherwise the children render unchanged. The parent subtree stays
 * MOUNTED (hidden), so the composer's draft and scroll position survive a visit.
 */
export function SubagentFocusSwitch({
  workspace,
  children,
  onOpenFile,
  onShowDiff
}: {
  workspace: WorkspaceId
  children: ReactNode
  onOpenFile?: (path: string, line?: number, taskId?: string) => void
  onShowDiff?: (path: string, toolId?: string, taskId?: string) => void
}) {
  const focus = useSubagentFocus(workspace)
  return (
    <div className="cdx-subfocus">
      {focus && (
        <SubagentDrillIn
          key={`${focus.teamId}:${focus.agentId}`}
          workspace={workspace}
          teamId={focus.teamId}
          agentId={focus.agentId}
          {...(onOpenFile ? { onOpenFile } : {})}
          {...(onShowDiff ? { onShowDiff } : {})}
        />
      )}
      <div className="cdx-subfocus__parent" style={focus ? { display: 'none' } : undefined}>
        {children}
      </div>
    </div>
  )
}

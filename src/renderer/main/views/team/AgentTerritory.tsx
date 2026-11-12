import { useCallback, useEffect, useMemo, useState } from 'react'
import { Users } from 'lucide-react'
import { isResumableMemberStatus, type TeamDocName, type TeamMemberView, type TeamView } from '@shared/team'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../../lib/api'
import { pushToast } from '../../components/Toast'
import { SafeMarkdown } from '../../components/SafeMarkdown'
import { Button } from '../../components/Button'
import { DiffPane } from '../code/DiffPane'
import { nextDiffId } from '../code/helpers'
import { useTeams } from '../../lib/teamStore'
import { setSubagentFocus } from '../../lib/subagentFocus'
import './team.css'

type Tab = 'agents' | 'changes' | 'tasks' | 'ownership' | 'board' | 'output'

const TABS: ReadonlyArray<{ id: Tab; label: string }> = [
  { id: 'agents', label: 'Agents' },
  { id: 'changes', label: 'Who changed what' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'ownership', label: 'Ownership' },
  { id: 'board', label: 'Board' },
  { id: 'output', label: 'Outputs' }
]

/** The shared document each documentary tab reads (written by the team runtime). */
const DOC_FOR: Partial<Record<Tab, TeamDocName>> = { tasks: 'tasks', ownership: 'ownership', board: 'board' }

/** One file, with every agent that touched it. */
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
 * The Agent Territory: the task page for a subagent team. Who is doing what and
 * at which stage, what each agent produced, who changed which file (with the diff
 * one click away), and the team's shared documents — TASKS.md, FILE_OWNERSHIP.md
 * and the board. Live: it re-renders on every `team:changed` push.
 */
export function AgentTerritory({ workspace, initialTeamId }: { workspace: WorkspaceId; initialTeamId?: string }) {
  const all = useTeams()
  const teams = useMemo(() => all.filter((t) => t.workspace === workspace), [all, workspace])
  const [pickedId, setPickedId] = useState<string | undefined>(initialTeamId)
  const team = teams.find((t) => t.teamId === pickedId) ?? teams[0]
  const [tab, setTab] = useState<Tab>('agents')
  const [doc, setDoc] = useState('')
  const [diff, setDiff] = useState<{ id: number; path: string; before: string; after: string } | null>(null)

  // The documents change whenever the team's shape does (status, stage, board, files).
  const shape = team
    ? `${team.status}|${team.board.length}|${team.members.map((m) => `${m.status}/${m.stage}/${m.files.length}`).join(',')}`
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
      .catch(() => undefined)
    return () => {
      alive = false
    }
    // `team` is read through its id and `shape`, which are the values that matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, team?.teamId, shape])

  const openDiff = useCallback(
    async (row: FileRow) => {
      if (!team || row.by.length === 0) return
      const latest = [...row.by].sort((a, b) => b.lastAt - a.lastAt)[0]!
      try {
        const d = await codexa.teamFileDiff(team.teamId, latest.agentId, row.path)
        if (!d) {
          pushToast('No diff is available for this file.', 'info')
          return
        }
        setDiff({ id: nextDiffId(), path: row.path, before: d.before, after: d.after })
      } catch {
        pushToast('Could not read that change.', 'error')
      }
    },
    [team]
  )

  const stop = async (): Promise<void> => {
    if (!team) return
    if (!window.confirm(`Stop every running agent in "${team.title}"?\n\nWork the agents already wrote to the project stays there.`)) return
    const res = await codexa.teamCancel(team.teamId)
    pushToast(res.message, res.ok ? 'info' : 'error')
  }

  const resumeAll = async (): Promise<void> => {
    if (!team) return
    const res = await codexa.teamResume(team.teamId)
    pushToast(res.message, res.ok ? 'info' : 'error')
  }

  const resumeMember = async (agentId: string): Promise<void> => {
    if (!team) return
    const res = await codexa.teamResume(team.teamId, agentId)
    pushToast(res.message, res.ok ? 'info' : 'error')
  }

  const stopMember = async (agentId: string): Promise<void> => {
    if (!team) return
    const res = await codexa.teamCancel(team.teamId, agentId)
    pushToast(res.message, res.ok ? 'info' : 'error')
  }

  if (teams.length === 0) {
    return (
      <div className="cdx-terr cdx-terr--empty">
        <Users size={22} />
        <p>No subagent teams yet.</p>
        <span>
          When the orchestrator splits work across subagents, the team appears here: who owns what, what each agent is
          doing, what it produced, and every file it changed.
        </span>
      </div>
    )
  }

  const rows = team ? buildFileRows(team) : []
  const running = team ? countBy(team, 'running') : 0
  const blocked = team ? countBy(team, 'blocked') : 0
  const done = team ? countBy(team, 'done') : 0
  const failed = team ? countBy(team, 'failed') : 0
  const queued = team ? countBy(team, 'pending') : 0
  const resumable = team ? team.members.filter((m) => m.resumable || isResumableMemberStatus(m.status)).length : 0

  return (
    <div className="cdx-terr">
      <div className="cdx-terr__bar">
        <Users size={13} />
        <span className="cdx-terr__heading">Agent Territory</span>
        {teams.length > 1 && (
          <select className="cdx-terr__select" value={team?.teamId} onChange={(e) => setPickedId(e.target.value)} aria-label="Team">
            {teams.map((t) => (
              <option key={t.teamId} value={t.teamId}>
                {t.title} · {t.status}
              </option>
            ))}
          </select>
        )}
      </div>
      {team && (
        <>
          <section className="cdx-terr__summary">
            <div className="cdx-terr__titleline">
              <strong>{team.title}</strong>
              <span className={`cdx-terr__status cdx-terr__status--${team.status}`}>{team.status}</span>
            </div>
            <p className="cdx-terr__goal">{team.goal}</p>
            <div className="cdx-terr__counts">
              <span>{team.members.length} agents</span>
              {running > 0 && <span className="cdx-terr__count--run">{running} running</span>}
              {queued > 0 && <span>{queued} queued</span>}
              {blocked > 0 && <span className="cdx-terr__count--warn">{blocked} blocked</span>}
              <span>{done} done</span>
              {failed > 0 && <span className="cdx-terr__count--bad">{failed} failed</span>}
              <span>{rows.length} file{rows.length === 1 ? '' : 's'} changed</span>
              <span>{team.isolation === 'worktree' ? 'isolated worktrees' : 'shared tree · ownership enforced'}</span>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              {resumable > 0 && (
                <Button size="xs" variant="solid" onClick={() => void resumeAll()}>
                  Resume {resumable === team.members.length ? 'all agents' : `${resumable} stopped agent${resumable === 1 ? '' : 's'}`}
                </Button>
              )}
              {team.status === 'running' && (
                <Button size="xs" variant="ghost" onClick={() => void stop()}>
                  Stop team
                </Button>
              )}
            </div>
          </section>
          <nav className="cdx-terr__tabs" role="tablist" aria-label="Team views">
            {TABS.map((t) => (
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
            {tab === 'agents' && <AgentsTable team={team} workspace={workspace} onResume={(id) => void resumeMember(id)} onStop={(id) => void stopMember(id)} />}
            {tab === 'changes' && <ChangesTable rows={rows} activePath={diff?.path} onOpen={(r) => void openDiff(r)} />}
            {(tab === 'tasks' || tab === 'ownership' || tab === 'board') && (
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
  return (
    <table className="cdx-terr__table">
      <thead>
        <tr>
          <th>Agent</th>
          <th>Status</th>
          <th>Doing now</th>
          <th>Owns</th>
          <th>Calls</th>
          <th>Tokens</th>
          <th>Files</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>
        {team.members.map((m) => {
          const isResumable = m.resumable || isResumableMemberStatus(m.status)
          return (
            <tr key={m.agentId}>
              <td>
                <button
                  type="button"
                  className="cdx-terr__link"
                  onClick={() => setSubagentFocus(workspace, { teamId: team.teamId, agentId: m.agentId })}
                  title="Open this agent's session"
                >
                  {m.name}
                </button>
                <div className="cdx-terr__muted">{m.role}</div>
              </td>
              <td>
                <span className={`cdx-team__dot cdx-team__dot--${m.status}`} aria-hidden="true" />
                {m.status}
                {m.stage ? <span className="cdx-terr__muted"> · {m.stage}</span> : null}
              </td>
              <td className="cdx-terr__doing">
                {m.status === 'running' ? (m.activity ?? m.stage) : (m.error ?? m.progress ?? '—')}
              </td>
              <td className="cdx-terr__muted">{m.owns.length ? m.owns.join(', ') : '—'}</td>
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
            {m.name} <span className="cdx-terr__muted">{m.status}</span>
          </summary>
          {m.error && <p className="cdx-terr__error">{m.error}</p>}
          {m.report ? <SafeMarkdown>{m.report}</SafeMarkdown> : <p className="cdx-terr__muted">No report yet.</p>}
        </details>
      ))}
    </div>
  )
}

import type { TeamBoardEntry, TeamDeclaration, TeamMemberView, TeamView } from '@shared/team'

/**
 * The team's shared documents, rendered from its record.
 *
 * Markdown is what agents (and the owner) read; `team.json` is the source. The
 * docs are re-rendered from it on every change, so they can never drift from
 * the state the runtime enforces (ownership in particular is ENFORCED from the
 * record, not parsed back from FILE_OWNERSHIP.md).
 */

export interface TeamChangeLogEntry {
  at: number
  agentId: string
  path: string
  added: number
  removed: number
  cross: boolean
  declared: boolean
  owner?: string
}

const STATUS_MARK: Record<TeamMemberView['status'], string> = {
  pending: '[ ] pending',
  running: '[~] running',
  blocked: '[!] blocked',
  done: '[x] done',
  failed: '[✗] failed',
  cancelled: '[-] cancelled'
}

function stamp(ms: number | undefined): string {
  if (!ms) return '—'
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}

function nameOf(team: TeamView, agentId: string | undefined): string {
  if (!agentId) return 'everyone'
  if (agentId === 'orchestrator' || agentId === 'system') return agentId
  return team.members.find((m) => m.agentId === agentId)?.name ?? agentId
}

export function renderTasks(team: TeamView): string {
  const lines = [
    `# TASKS — ${team.title}`,
    '',
    `Team \`${team.teamId}\` · ${team.status} · started ${stamp(team.createdAt)}${team.endedAt ? ` · ended ${stamp(team.endedAt)}` : ''}`,
    '',
    `**Goal:** ${team.goal}`,
    '',
    `Isolation: ${team.isolation === 'worktree' ? 'one git worktree per agent' : 'shared project tree, ownership-enforced'}`,
    ''
  ]
  team.members.forEach((m, i) => {
    lines.push(`## ${i + 1}. ${m.name} — ${STATUS_MARK[m.status]}`)
    lines.push('')
    lines.push(`- **Role:** ${m.role}`)
    lines.push(`- **Agent id:** \`${m.agentId}\` · session \`${m.sessionId}\``)
    lines.push(`- **Owns:** ${m.owns.length ? m.owns.map((p) => `\`${p}\``).join(', ') : '_no project files_'}`)
    if (m.dependsOn.length) lines.push(`- **Depends on:** ${m.dependsOn.map((d) => nameOf(team, d)).join(', ')}`)
    lines.push(`- **Stage:** ${m.stage || '—'}${m.progress ? ` — ${m.progress}` : ''}`)
    if (m.startedAt) lines.push(`- **Started:** ${stamp(m.startedAt)}${m.endedAt ? ` · **ended:** ${stamp(m.endedAt)}` : ''}`)
    if (m.worktree) lines.push(`- **Worktree:** \`${m.worktree.path}\` on \`${m.worktree.branch}\``)
    lines.push(`- **Private folder:** \`${m.privateDir}\``)
    lines.push('')
    lines.push('### Task')
    lines.push('')
    lines.push(m.brief)
    lines.push('')
    if (m.report) {
      lines.push('### Output')
      lines.push('')
      lines.push(m.report)
      lines.push('')
    }
    if (m.error) {
      lines.push(`> **Error:** ${m.error}`)
      lines.push('')
    }
  })
  return `${lines.join('\n').trimEnd()}\n`
}

export function renderOwnership(team: TeamView): string {
  const lines = [
    `# FILE OWNERSHIP — ${team.title}`,
    '',
    'Only the owner of a path writes to it. To change another agent\'s file, declare it first with `team_declare`',
    '(path, lines, reason): the owner is notified and the change is recorded under your name below.',
    '',
    '| Path | Owner | Role |',
    '|---|---|---|'
  ]
  for (const m of team.members) {
    for (const p of m.owns) lines.push(`| \`${p}\` | ${m.name} (\`${m.agentId}\`) | ${m.role} |`)
  }
  if (!team.members.some((m) => m.owns.length)) lines.push('| _none_ | — | — |')
  lines.push('', 'Paths not listed belong to the orchestrator (the parent session).', '')
  lines.push('## Declared cross-file changes', '')
  if (team.declarations.length === 0) lines.push('_None yet._')
  else {
    lines.push('| When | Agent | Path | Lines | Owner | Why |', '|---|---|---|---|---|---|')
    for (const d of team.declarations) lines.push(declarationRow(team, d))
  }
  return `${lines.join('\n').trimEnd()}\n`
}

function declarationRow(team: TeamView, d: TeamDeclaration): string {
  const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
  return `| ${stamp(d.at)} | ${nameOf(team, d.agentId)} | \`${cell(d.path)}\` | ${cell(d.lines || '—')} | ${nameOf(team, d.owner)} | ${cell(d.reason)} |`
}

export function renderBoard(team: TeamView): string {
  const lines = [`# BOARD — ${team.title}`, '', 'The team\'s shared channel: notes, issues, questions and answers. Newest last.', '']
  if (team.board.length === 0) lines.push('_Nothing posted yet._')
  for (const e of team.board) lines.push(boardLine(team, e))
  return `${lines.join('\n').trimEnd()}\n`
}

function boardLine(team: TeamView, e: TeamBoardEntry): string {
  const head = `- **${stamp(e.at)}** · ${e.kind.toUpperCase()} · ${nameOf(team, e.from)} → ${nameOf(team, e.to)}`
  const where = e.path ? ` · \`${e.path}\`${e.lines ? ` (${e.lines})` : ''}` : ''
  const body = e.text.replace(/\n/g, '\n  ')
  return `${head}${where}${e.resolved ? ' · resolved' : ''}\n  ${body}`
}

export function renderChanges(team: TeamView, log: readonly TeamChangeLogEntry[]): string {
  const lines = [`# CHANGES — ${team.title}`, '', 'Every file change a team member made, in order. ⚠ marks an undeclared edit of another agent\'s file.', '']
  if (log.length === 0) lines.push('_No file changes yet._')
  else {
    lines.push('| When | Agent | Path | +/− | Note |', '|---|---|---|---|---|')
    for (const c of log) {
      const note = c.cross ? (c.declared ? `declared edit of ${nameOf(team, c.owner)}'s file` : `⚠ undeclared edit of ${nameOf(team, c.owner)}'s file`) : ''
      lines.push(`| ${stamp(c.at)} | ${nameOf(team, c.agentId)} | \`${c.path}\` | +${c.added} −${c.removed} | ${note} |`)
    }
  }
  return `${lines.join('\n').trimEnd()}\n`
}

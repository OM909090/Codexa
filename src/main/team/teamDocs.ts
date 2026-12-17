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
  holding: '[⏸] holding',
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
  if (agentId === 'orchestrator' || agentId === 'system' || agentId === 'planners' || agentId === 'workers') return agentId
  return team.members.find((m) => m.agentId === agentId)?.name ?? agentId
}

function budgetLine(team: TeamView): string | null {
  const b = team.budget
  if (!b) return null
  const tokens = team.members.reduce((s, m) => s + (m.tokens.input || 0) + (m.tokens.output || 0), 0)
  const steps = team.members.reduce((s, m) => s + (m.toolCalls || 0), 0)
  const finiteTokens = b.maxTokens > 0
  const finiteSteps = b.maxSteps > 0
  const pctT = finiteTokens ? Math.floor((tokens / b.maxTokens) * 100) : 0
  const pctS = finiteSteps ? Math.floor((steps / b.maxSteps) * 100) : 0
  const over80 = !b.exhausted && ((finiteTokens && pctT >= 80) || (finiteSteps && pctS >= 80))
  const state = b.exhausted ? ` — EXHAUSTED (${b.exhaustedBy ?? 'budget'})` : over80 ? ' — ⚠ over 80% used' : ''
  const tokenPart = finiteTokens
    ? `${tokens.toLocaleString()} / ${b.maxTokens.toLocaleString()} tokens (${pctT}%)`
    : `${tokens.toLocaleString()} tokens (unlimited)`
  const stepPart = finiteSteps
    ? `${steps.toLocaleString()} / ${b.maxSteps.toLocaleString()} steps (${pctS}%)`
    : `${steps.toLocaleString()} steps (unlimited)`
  return `**Budget (whole team, all attempts):** ${tokenPart}, ${stepPart}${state}`
}

export function renderTasks(team: TeamView): string {
  const isCollab = team.mode === 'collaborative'
  const lines = [
    `# TASKS — ${team.title}`,
    '',
    `Team \`${team.teamId}\` · ${team.status}${isCollab ? ` · collaborative mode (phase: **${team.collabPhase ?? 'audit'}**)` : ''} · started ${stamp(team.createdAt)}${team.endedAt ? ` · ended ${stamp(team.endedAt)}` : ''}`,
    '',
    `**Goal:** ${team.goal}`,
    '',
    ...(budgetLine(team) ? [budgetLine(team) as string, ''] : []),
    `Isolation: ${team.isolation === 'worktree' ? 'one git worktree per agent' : 'shared project tree, ownership-enforced'}`,
    ...(isCollab
      ? [
          `Board control: **${team.boardOwner ?? 'runtime'}**${team.leadAgentId ? ` · Lead Worker: **${nameOf(team, team.leadAgentId)}**` : ''}${team.chairAgentId ? ` · Council Chair: **${nameOf(team, team.chairAgentId)}**` : ''}`
        ]
      : []),
    ''
  ]
  team.members.forEach((m, i) => {
    const roleBadge = m.collabRole ? ` [${m.collabRole.toUpperCase()}]` : ''
    lines.push(`## ${i + 1}. ${m.name}${roleBadge} — ${STATUS_MARK[m.status]}`)
    lines.push('')
    lines.push(`- **Role:** ${m.role}`)
    lines.push(`- **Agent id:** \`${m.agentId}\` · session \`${m.sessionId}\``)
    if (m.squadId) lines.push(`- **Squad:** \`${m.squadId}\`${m.plannerId ? ` · **Planner:** ${nameOf(team, m.plannerId)} (\`${m.plannerId}\`)` : ''}`)
    if (m.holdState) lines.push(`- **Hold state:** \`${m.holdState}\``)
    if (m.reviewVote) lines.push(`- **Plan review vote:** **${m.reviewVote}**${m.reviewNote ? ` — ${m.reviewNote}` : ''}`)
    if (m.acceptance || m.verifyCommand || m.expectedFiles?.length) {
      lines.push(
        `- **Done when:** ${m.acceptance ?? 'not specified'}${m.verifyCommand ? ` · **verify:** \`${m.verifyCommand}\`` : ''}${m.expectedFiles?.length ? ` · **expected files:** ${m.expectedFiles.map((p) => `\`${p}\``).join(', ')}` : ''}`
      )
    }
    lines.push(`- **Owns:** ${m.owns.length ? m.owns.map((p) => `\`${p}\``).join(', ') : '_no project files_'}`)
    lines.push(
      `- **Tokens:** ${((m.tokens.input || 0) + (m.tokens.output || 0)).toLocaleString()} (in ${(m.tokens.input || 0).toLocaleString()} / out ${(m.tokens.output || 0).toLocaleString()}) · **Tool calls:** ${m.toolCalls || 0}`
    )
    if (m.watchdogBlockedAt !== undefined) {
      lines.push(`- **Watchdog:** blocked for idleness (no tool call / team_update) — partial work kept; resume with \`resume_subagents\`.`)
    }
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
    if (m.workOrder) {
      lines.push('### Assigned Work Order (Phase 7)')
      lines.push('')
      lines.push(m.workOrder)
      lines.push('')
    }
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
    // F13 — say the scope out loud: a team with no ownership is read-only
    // on the project unless the launch explicitly opted into unscoped writes.
    ...(team.allowUnscopedWrites
      ? ['⚠ **Unscoped writes explicitly allowed at launch** — this team declared no ownership, so members may write any project file.', '']
      : !team.members.some((m) => m.owns.length)
        ? ['**No member owns project files** — members may not write the project (read-only). They can still write their private/team folders, and gain a single file via `team_declare` (hot files and files owned by a running member need lead approval).', '']
        : []),
    '| Path | Owner | Role |',
    '|---|---|---|'
  ]
  for (const m of team.members) {
    for (const p of m.owns) lines.push(`| \`${p}\` | ${m.name} (\`${m.agentId}\`) | ${m.role} |`)
  }
  if (!team.members.some((m) => m.owns.length)) lines.push('| _none_ | — | — |')
  if (team.hotFiles && team.hotFiles.length > 0) {
    lines.push('', '## Shared Hot Files (Lead / Merge Train gated)', '')
    for (const hf of team.hotFiles) lines.push(`- \`${hf}\``)
  }
  lines.push('', 'Paths not listed belong to the orchestrator (the parent session).', '')
  // F14 — pending declarations are the lead's actionable queue; they also
  // render in the Territory UI Ownership tab (it renders this document).
  const pending = team.declarations.filter((d) => d.status === 'pending')
  if (pending.length > 0) {
    lines.push('## Declarations awaiting lead approval', '')
    lines.push('These grant NOTHING yet — the file stays restricted until the lead approves with `team_approve_declaration` (or denies with `team_reject_declaration`).', '')
    lines.push('| ID | Agent | Path | Lines | Owner | Why it needs approval | Why |', '|---|---|---|---|---|---|---|')
    for (const d of pending) lines.push(pendingDeclarationRow(team, d))
    lines.push('')
  }
  lines.push('## Declared cross-file changes', '')
  if (team.declarations.length === 0) lines.push('_None yet._')
  else {
    lines.push('| When | Agent | Path | Lines | Owner | Why | Status |', '|---|---|---|---|---|---|---|')
    for (const d of team.declarations) lines.push(declarationRow(team, d))
  }
  return `${lines.join('\n').trimEnd()}\n`
}

function pendingDeclarationRow(team: TeamView, d: TeamDeclaration): string {
  const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
  return `| \`${cell(d.id)}\` | ${nameOf(team, d.agentId)} | \`${cell(d.path)}\` | ${cell(d.lines || '—')} | ${nameOf(team, d.owner)} | ${cell(d.pendingReason ?? 'needs approval')} | ${cell(d.reason)} |`
}

function declarationRow(team: TeamView, d: TeamDeclaration): string {
  const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
  const status =
    d.status === 'pending'
      ? `⏳ pending (${d.pendingReason ?? 'needs approval'})`
      : d.status === 'denied'
        ? `✗ denied${d.decisionNote ? `: ${d.decisionNote}` : ''}`
        : 'granted'
  return `| ${stamp(d.at)} | ${nameOf(team, d.agentId)} | \`${cell(d.path)}\` | ${cell(d.lines || '—')} | ${nameOf(team, d.owner)} | ${cell(d.reason)} | ${cell(status)} |`
}

export function renderBoard(team: TeamView): string {
  const isCollab = team.mode === 'collaborative'
  const lines = [
    `# BOARD — ${team.title}`,
    '',
    isCollab
      ? `Collaborative shared board · Active phase: **${team.collabPhase ?? 'audit'}** · Current board authority: **${team.boardOwner ?? 'runtime'}**.`
      : "The team's shared channel: notes, issues, questions and answers. Newest last.",
    ''
  ]
  if (team.board.length === 0) lines.push('_Nothing posted yet._')
  for (const e of team.board) lines.push(boardLine(team, e))
  return `${lines.join('\n').trimEnd()}\n`
}

function boardLine(team: TeamView, e: TeamBoardEntry): string {
  const chan = e.channel ? ` [#${e.channel}] ·` : ''
  const head = `- **${stamp(e.at)}** ·${chan} ${e.kind.toUpperCase()} · ${nameOf(team, e.from)} → ${nameOf(team, e.to)}`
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

/** Render PLAN.md for Collaborative Mode (Planner Council Plan + Worker Review Votes + Lead Election). */
export function renderPlan(team: TeamView): string {
  const lines = [
    `# COLLABORATIVE PLAN — ${team.title}`,
    '',
    `Phase: **${team.collabPhase ?? 'audit'}** · Chair: **${nameOf(team, team.chairAgentId)}** · Lead Worker: **${team.leadAgentId ? nameOf(team, team.leadAgentId) : 'pending election'}**${team.deputyAgentId ? ` · Deputy: **${nameOf(team, team.deputyAgentId)}**` : ''}`,
    '',
    `**Goal:** ${team.goal}`,
    '',
    '## Planned Work Items',
    ''
  ]
  const items = team.planItems ?? []
  if (items.length === 0) {
    lines.push('_Planner Council has not published the plan items yet._', '')
  } else {
    lines.push('| ID | Title | Area Owner | Target Files | Interface Contract | Acceptance Check | Status |')
    lines.push('|---|---|---|---|---|---|---|')
    const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
    for (const it of items) {
      lines.push(
        `| \`${cell(it.id)}\` | ${cell(it.title)} | ${nameOf(team, it.areaOwnerId)} (\`${it.areaOwnerId}\`) | ${it.files.map((f) => `\`${cell(f)}\``).join(', ') || '—'} | ${cell(it.interfaceContract)} | ${cell(it.acceptanceCheck)} | **${it.status}** |`
      )
    }
    lines.push('')
  }

  const workers = team.members.filter((m) => m.collabRole && m.collabRole !== 'planner' && m.collabRole !== 'chair' && m.collabRole !== 'verifier')
  if (team.planFrozenWithObjections) {
    lines.push('## Plan Freeze Status — FROZEN WITH UNRESOLVED OBJECTIONS', '')
    lines.push(
      'This plan was **not** agreed by all workers. It was frozen after the maximum review rounds with the following unresolved objections recorded — the Lead Worker must address them in CONTRACTS.md:',
      ''
    )
    for (const u of team.planFrozenWithObjections.unresolved) lines.push(`- ${u}`)
    lines.push('')
  }
  lines.push('## Worker Review Round (Phase 4 Honest Feedback)', '')
  if (!workers.some((w) => w.reviewVote)) {
    lines.push('_No worker review votes recorded yet._', '')
  } else {
    lines.push('| Worker | Squad | Vote | Feedback & Evidence |', '|---|---|---|---|')
    const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
    for (const w of workers) {
      lines.push(`| ${w.name} (\`${w.agentId}\`) | \`${w.squadId ?? '—'}\` | **${w.reviewVote ?? 'PENDING'}** | ${cell(w.reviewNote ?? '—')} |`)
    }
    lines.push('')
  }

  if (team.verifierVerdict) {
    lines.push('## Independent Verifier Verdict (Phase 9)', '')
    lines.push(
      `- **Verifier report:** ${team.verifierVerdict.passed ? 'REPORTED PASS' : 'GAPS FOUND'} (${stamp(team.verifierVerdict.checkedAt)})`,
      `- **Summary:** ${team.verifierVerdict.summary}`,
      ''
    )
  }

  return `${lines.join('\n').trimEnd()}\n`
}

/** Render CONTRACTS.md for Collaborative Mode (Lead Worker Interface Pack & Per-Worker Work Orders). */
export function renderContracts(team: TeamView): string {
  const lines = [
    `# INTERFACE PACK & WORK ORDERS — ${team.title}`,
    '',
    `Lead Worker: **${team.leadAgentId ? nameOf(team, team.leadAgentId) : 'pending'}** · Integration Branch: \`${team.integrationBranch ?? `collab/${team.teamId}-integration`}\``,
    '',
    '## Published Interface Pack (`CONTRACTS.md`)',
    '',
    team.interfacePack?.trim() || '_No interface pack published yet. The Lead Worker publishes exact signatures before parallel worktree edits begin._',
    '',
    '## Mobilized Worker Work Orders',
    ''
  ]
  const mobilized = team.members.filter((m) => m.joinedExecution || m.collabRole === 'lead' || m.workOrder)
  if (mobilized.length === 0) {
    lines.push('_No workers mobilized yet._')
  } else {
    for (const m of mobilized) {
      lines.push(`### ${m.name} (\`${m.agentId}\`) — ${m.workOrderReady ? '[x] READY FOR MERGE TRAIN' : '[~] IN WORKTREE'}`)
      if (m.worktree) lines.push(`- **Worktree branch:** \`${m.worktree.branch}\` (\`${m.worktree.path}\`)`)
      lines.push(`- **Owned paths:** ${m.owns.map((p) => `\`${p}\``).join(', ') || '—'}`)
      lines.push('')
      lines.push(m.workOrder?.trim() || m.brief)
      lines.push('')
    }
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/** Render DOSSIERS.md for Collaborative Mode (Aggregated L1 Area Dossiers grouped by Squad). */
export function renderDossiers(team: TeamView): string {
  const lines = [
    `# AREA DOSSIERS — ${team.title}`,
    '',
    'Durable L1 area dossiers produced by Squad Workers in Phase 1–2 before entering Cold Hold.',
    ''
  ]
  const planners = team.members.filter((m) => m.collabRole === 'chair' || m.collabRole === 'planner')
  if (planners.length === 0) {
    for (const m of team.members) {
      lines.push(`## ${m.name} (\`${m.agentId}\`) — ${m.owns.join(', ') || 'no paths'}`)
      lines.push('', m.dossier?.trim() || m.report?.trim() || '_Dossier pending._', '')
    }
  } else {
    for (const p of planners) {
      lines.push(`## ${p.squadId?.toUpperCase() ?? 'SQUAD'} — Supervised by ${p.name} (\`${p.agentId}\`)`, '')
      const squadWorkers = team.members.filter((w) => w.plannerId === p.agentId)
      for (const w of squadWorkers) {
        lines.push(`### Worker: ${w.name} (\`${w.agentId}\`) · Owns: ${w.owns.map((x) => `\`${x}\``).join(', ')}`)
        lines.push(`- **Dossier status:** ${w.dossierReady ? 'Ready (Worker in Hold)' : w.stage}`)
        lines.push('')
        lines.push(w.dossier?.trim() || w.report?.trim() || '_Auditing area…_')
        lines.push('')
      }
    }
  }
  return `${lines.join('\n').trimEnd()}\n`
}

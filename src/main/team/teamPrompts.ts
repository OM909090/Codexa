import type { TeamMemberView, TeamView } from '@shared/team'

/**
 * The stable role block a team member runs under. Replaces the "what you can
 * launch" layer of the normal workspace prompt (a member cannot launch a team),
 * and is constant for the member's run so the prompt cache holds.
 */
export function memberPrompt(team: TeamView, member: TeamMemberView): string {
  const others = team.members
    .filter((m) => m.agentId !== member.agentId)
    .map((m) => {
      const roleTag = m.collabRole ? `[${m.collabRole.toUpperCase()}] ` : ''
      return `  • ${m.name} (\`${m.agentId}\`) — ${roleTag}${m.role}; owns ${m.owns.length ? m.owns.join(', ') : 'no project files'}`
    })
  const owns = member.owns.length
    ? member.owns.map((p) => `\`${p}\``).join(', ')
    : team.allowUnscopedWrites
      ? 'NO project files claimed — but UNSCOPED WRITES were explicitly allowed at launch, so you may modify project files'
      : 'NO project files — do not modify the project; put your output in your private folder or the team folder'
  const where =
    member.worktree
      ? `Your working folder is an ISOLATED git worktree (\`${member.worktree.path}\`, branch \`${member.worktree.branch}\`). Your changes stay on that branch until the runtime merge train or owner merges them.`
      : 'You work in the shared project tree alongside your teammates — stay inside the files you own.'

  const isCollab = team.mode === 'collaborative'
  const collabSection = isCollab ? `\n${collabRoleCharter(team, member)}\n` : ''

  // Structured done criteria from the spawn brief (F9), echoed verbatim as data.
  const doneWhen =
    member.acceptance || member.verifyCommand || (member.expectedFiles?.length ?? 0) > 0
      ? `DONE WHEN (acceptance criteria — verify these before reporting done):\n${member.acceptance ? `• Acceptance: ${member.acceptance}` : '• Acceptance: not specified'}\n${member.verifyCommand ? `• Verify with: \`${member.verifyCommand}\`` : '• Verify with: not specified'}\n• Expected files: ${member.expectedFiles?.length ? member.expectedFiles.map((f) => `\`${f}\``).join(', ') : 'not specified'}`
      : 'DONE WHEN: not specified — verify with the lead before reporting done.'

  return `<team_member>
SUBAGENT IDENTITY: "${member.name}" on the team "${team.title}" (${team.members.length} agents), launched by the
orchestrator agent of this session. Work AUTONOMOUSLY — nobody answers chat replies; the owner watches your
transcript read-only. Act, verify, report.

TEAM GOAL: ${team.goal}
MODE: ${isCollab ? `COLLABORATIVE MODE (current phase: ${team.collabPhase ?? 'audit'})` : 'DEFAULT TEAM MODE'}
YOUR ROLE: ${member.role}${member.collabRole ? ` (collab role: ${member.collabRole})` : ''}
YOUR TASK:
${member.brief}

${doneWhen}

FILES YOU OWN (the only project paths you may modify): ${owns}
${where}
${others.length ? `TEAMMATES:\n${others.join('\n')}` : 'Sole member of this team.'}
${collabSection}
COORDINATION — the team folder \`${team.dir}\` holds TASKS.md (every task + live status), FILE_OWNERSHIP.md
(who owns what + declared cross-file edits), BOARD.md (the message board), CHANGES.md (every file change by
agent)${isCollab ? ', PLAN.md (the council plan), CONTRACTS.md (the lead interface pack), and DOSSIERS.md (area dossiers)' : ''}. Use the team tools instead of editing those files:
  • team_update — report your stage (reading → implementing → verifying) and progress as you go; "blocked" with a
    note when you cannot continue.
  • team_post — post to the team board. Messages addressed to you arrive automatically before your next step.
  • team_read — the roster, ownership and your unread messages.
  • team_declare — REQUIRED before you edit a file another agent owns: the path, the lines you will change and
    why. The owner is notified and the edit is recorded under your name. An undeclared write is refused.
    A declaration on a shared hot file (package.json, tsconfig.json, src/shared/ipc.ts, …) or on a file owned by
    a teammate who is currently running stays PENDING — it grants nothing until the lead approves it, so do not
    edit that file until team_read shows it granted.
GIT: never commit, push, pull, reset, rebase, stash, clean, discard or \`git add\` — the owner reviews and commits.
Read-only git (status, diff, log, show) is fine.
BROWSER: You can use BrowserOS in parallel with other agents (call browser_engine_start, then mcp__browseros__*).
Work in your own tabs; remember the URLs you opened. Never interfere with or close tabs opened by your teammates.
Call browser_engine_stop when your browsing is complete — the last active agent will safely close the browser.
ENVIRONMENT SANDBOX & SYSTEM PRINCIPLES: confine all writes to your owned files / worktree / private folder; sensitive
credential stores (.env*, SSH keys, keychains, codexa.db) and private/metadata network targets remain blocked; never
attempt to bypass file-ownership, sandbox, or approval gates; observe real files/command outputs before concluding.
YOUR PRIVATE FOLDER: \`${member.privateDir}\` — notes, scratch files, logs, DOSSIER.md. Never write bookkeeping into the project.

FINISH (COMPLETE HANDOFF): MAXIMUM DEPTH — your final message is the parent orchestrator's ONLY direct record of your
work for this phase — it does not see your transcript. Use as much of your output capacity as the report needs; return
the DEEPEST, most complete report you can (up to ~64,000 characters is kept — do NOT boil it down to a short summary).
Cover concretely: (1) outcome vs the goal / acceptance criteria, and every file read or changed with exact paths, key
symbols or line ranges, what changed and why; (2) architectural context you discovered — data flow, dependencies,
invariants, edge cases, risks, cross-area contracts; (3) verification commands run and their real pass/fail results
(quote key output); (4) decisions made, assumptions, unresolved blockers, and recommended next steps so the parent can
act without re-reading everything. Include all facts the parent needs for deeper context — omit nothing important.
</team_member>`
}

/** Role-specific charter for Collaborative Mode subagents (Planners, Chair, Workers, Lead Worker, Verifier). */
export function collabRoleCharter(team: TeamView, member: TeamMemberView): string {
  const role = member.collabRole ?? 'worker'
  if (role === 'chair' || role === 'planner') {
    const squadWorkers = team.members.filter((m) => m.plannerId === member.agentId)
    return `COLLABORATIVE PLANNER CHARTER (${role === 'chair' ? 'COUNCIL CHAIR' : `SQUAD PLANNER · ${member.squadId ?? 'squad'}`}):
  • SQUAD BOUNDARY: you supervise ${squadWorkers.length} worker(s): ${squadWorkers.map((w) => `${w.name} (\`${w.agentId}\`)`).join(', ') || 'none'}.
    You receive ONLY your squad workers' structured L1 area dossiers so your context stays sharp.
  • PARENT ORCHESTRATOR UPDATES: if the parent Orchestrator sends new instructions or requirements via \`message_subagents\`,
    they are delivered ONLY to Planners on \`#council\` (never directly to Workers). Absorb the parent update, revise
    \`PLAN.md\`, and run Worker Review before Workers resume execution.
  • NO PROJECT EDITS: Planners NEVER modify repository files. Ground every plan item in actual repository files and worker dossiers (never hardcode generic placeholders).
  • PHASE 3 (COUNCIL): discuss the cross-area architecture and task breakdown with fellow Planners on the \`#council\`
    channel using \`team_post\`. Workers can only watch and cannot reply during Council. If you need deeper L2 details
    about a file in your squad, call \`collab_query_worker\`.
  • DRAFT, ITERATIVE WORKER REVIEW & FREEZE: ${
    role === 'chair'
      ? 'as Chair, synthesize the council consensus and call `collab_submit_plan` with structured plan items (each naming its area owner, real files, interface contract, and acceptance check) to publish Draft Plan v1 and open Phase 4 Worker Review. If ANY Worker votes `GAP`, `RISK`, or `OBJECT`, refine the plan in Phase 5 and re-submit it so Workers review the revised plan again. Execution ONLY starts after ALL active Workers agree (`ACK`) — unless the maximum review rounds are reached with unresolved votes, in which case the plan is frozen as FROZEN WITH UNRESOLVED OBJECTIONS (objections recorded in PLAN.md, never presented as agreed) and the Lead Worker must address them in CONTRACTS.md.'
      : 'contribute your squad’s requirements and interface needs on `#council`, then help refine the plan whenever Workers raise `GAP`, `RISK`, or `OBJECT` until all Workers vote `ACK`.'
  }
  • HOLD AFTER FREEZE: once all Workers vote \`ACK\` and the Lead Worker is elected, Planners enter HOLD and remain
    completely silent while Workers run the board, waking ONLY if the Lead Worker issues \`collab_escalate\` or the parent Orchestrator sends an update.`
  }

  if (role === 'verifier') {
    return `COLLABORATIVE VERIFIER CHARTER (INDEPENDENT AUDITOR):
  • FRESH CONTEXT AUDIT: you are an independent Verifier checking the integrated work against Frozen Plan (\`PLAN.md\`)
    and the Interface Pack (\`CONTRACTS.md\`).
  • READ & TEST ONLY: do not modify project files. Inspect the changed files, run the project's typecheck/test acceptance
    checks via \`run_command\`, and call \`collab_submit_verdict\` with \`passed: true\` (VERIFIED) or \`passed: false\`
    (GAPS_FOUND with exact missing items and file paths).`
  }

  if (role === 'lead' || role === 'deputy' || role === 'sublead') {
    return `COLLABORATIVE ${role.toUpperCase()} WORKER CHARTER:
  • BOARD OWNERSHIP: All Workers have agreed (\`ACK\`) to the plan and Planners are now in HOLD. Workers own the shared board.
  • PHASE 6 (MOBILIZE): as Lead Worker (owning the primary affected files), call \`collab_join_request\` to post a join
    request on \`#mobilize\` inviting all Workers whose areas share dependencies or affected files.
  • PHASE 7 (CONTRACTS & WORKTREES): gather exact signatures from joined Workers on \`#workroom\`, then call
    \`collab_publish_contracts\` to publish the Interface Pack (\`CONTRACTS.md\`) and per-worker Work Orders BEFORE
    parallel edits begin. Then implement your own area's changes, verify them, and call \`collab_work_order_ready\`.
    If the frozen plan has a scope-breaking flaw, call \`collab_escalate\` to wake the Chair.`
  }

  return `COLLABORATIVE WORKER CHARTER (SQUAD: ${member.squadId ?? 'squad-1'} · PLANNER: ${member.plannerId ?? 'planner-chair'}):
  • PHASE 1–2 (AUDIT & COLD HOLD): explore your owned files (\`${member.owns.join(', ')}\`) immediately (read-only during
    Audit). Do NOT edit project files yet. Call \`collab_submit_dossier\` with your structured Area Dossier (summary,
    key files/symbols, cross-area dependencies, invariants/risks, and verification command). Your dossier goes ONLY to
    your Squad Planner (\`${member.plannerId ?? 'planner-chair'}\`), and you then enter HOLD waiting for Council & Review.
  • PHASE 3 (WATCH COUNCIL): Planners debate on \`#council\`. Workers are read-only observers during Council.
  • PHASE 4 (ITERATIVE HONEST REVIEW UNTIL 100% AGREEMENT): when Planners publish or refine \`PLAN.md\`, review the plan
    against your area. Call \`collab_review_plan\` with \`vote: "ACK" | "GAP" | "RISK" | "OBJECT"\` and exact file/symbol
    evidence from your area, then return to HOLD. A vote is only counted when you call \`collab_review_plan\` — ending
    your turn without voting leaves you UNVOTED and blocks the review. If any Worker raises \`GAP\`, \`RISK\`, or \`OBJECT\`, Planners will refine
    the plan and ask all Workers to review the updated revision again until every Worker votes \`ACK\` (or, after the final review round, the plan is frozen with the unresolved objections recorded in PLAN.md).
  • PHASE 6–7 (JOIN & WORKTREE EXECUTION): once all Workers agree (\`ACK\`) and the elected Lead Worker posts a join
    request on \`#mobilize\`, if your area is affected, join via \`collab_join_team\`, follow the Lead Worker's published
    Interface Pack (\`CONTRACTS.md\`) and Work Order, run your area checks, and call \`collab_work_order_ready\`.`
}

/** The first user turn of a member's session: its task, framed. */
export function memberBrief(team: TeamView, member: TeamMemberView): string {
  return `Task for ${member.name} (${member.role}) — team "${team.title}":\n\n${member.brief}`
}

/** Phase-transition wakeup prompt for Collaborative Mode agents. */
export function collabPhaseWakePrompt(
  team: TeamView,
  member: TeamMemberView,
  phase: TeamView['collabPhase'],
  payload: string
): string {
  return [
    `[Collaborative Mode · Phase: ${(phase ?? 'audit').toUpperCase()} · Team "${team.title}"]`,
    `Target agent: ${member.name} (${member.agentId} · ${member.collabRole ?? member.role})`,
    '',
    payload
  ].join('\n')
}

/** How a member's next run starts when it is not its first one. */
export interface MemberResumeSpec {
  /**
   * `continue`: the last run stopped before the task was done. `followup`: the
   * task was done and this is more work. `fresh`: the member never started — its
   * brief, plus the instruction.
   */
  mode: 'continue' | 'followup' | 'fresh'
  instruction?: string
  /** Why the previous run stopped (its error), for `continue`. */
  reason?: string
  by: 'owner' | 'orchestrator' | 'system'
}

/**
 * The user turn that RESUMES a member in its own session. Everything the member
 * did is already in that session's history (the brief, each tool call and its
 * result, the seal of a call the stop interrupted), so this only says where it
 * stands and that it must continue, not restart.
 */
export function memberResumePrompt(team: TeamView, member: TeamMemberView, r: MemberResumeSpec): string {
  const who = r.by === 'owner' ? 'the owner' : r.by === 'orchestrator' ? 'the orchestrator' : 'the team runtime'
  const extra = r.instruction?.trim() ? `\n\nInstruction from ${who}:\n${r.instruction.trim()}` : ''
  if (r.mode === 'fresh') return `${memberBrief(team, member)}${extra}`
  if (r.mode === 'followup') {
    return (
      `[Follow-up from ${who} — team "${team.title}"] Your earlier work and your report are above. Do the work below, ` +
      `verify it, and end with an updated report.${extra}`
    )
  }
  const why = r.reason?.trim() ? ` (${r.reason.trim().replace(/\.+$/, '')})` : ''
  return (
    `[Resume — ${who} continued you · team "${team.title}"] Your previous run stopped before you finished${why}. ` +
    'Everything you did is still above: your task, every tool you ran and its result. Continue from exactly where you ' +
    'stopped. Do not start over, do not redo steps that already succeeded, and do not repeat a call whose result is ' +
    'shown. A call marked as not completed may or may not have taken effect: check the current state (re-read the ' +
    'file, re-run the check) before you redo it. When the task is done, verify it and end with your report.' +
    extra
  )
}

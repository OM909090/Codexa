import type { TeamMemberView, TeamView } from '@shared/team'

/**
 * The stable role block a team member runs under. Replaces the "what you can
 * launch" layer of the normal workspace prompt (a member cannot launch a team),
 * and is constant for the member's run so the prompt cache holds.
 */
export function memberPrompt(team: TeamView, member: TeamMemberView): string {
  const others = team.members
    .filter((m) => m.agentId !== member.agentId)
    .map((m) => `  • ${m.name} (\`${m.agentId}\`) — ${m.role}; owns ${m.owns.length ? m.owns.join(', ') : 'no project files'}`)
  const owns = member.owns.length
    ? member.owns.map((p) => `\`${p}\``).join(', ')
    : 'NO project files — do not modify the project; put your output in your private folder or the team folder'
  const where =
    member.worktree
      ? `Your working folder is an ISOLATED git worktree (\`${member.worktree.path}\`, branch \`${member.worktree.branch}\`). Your changes stay on that branch until the owner merges them.`
      : 'You work in the shared project tree alongside your teammates — stay inside the files you own.'
  return `<team_member>
YOU ARE A SUBAGENT: "${member.name}" on the team "${team.title}" (${team.members.length} agents), launched by the
orchestrator agent of this session. You work AUTONOMOUSLY — nobody answers chat replies; the owner watches your
transcript read-only. Act, verify, report.

TEAM GOAL: ${team.goal}
YOUR ROLE: ${member.role}
YOUR TASK:
${member.brief}

FILES YOU OWN (the only project paths you may modify): ${owns}
${where}
${others.length ? `TEAMMATES:\n${others.join('\n')}` : 'You are the only member of this team.'}

COORDINATION — the team folder \`${team.dir}\` holds TASKS.md (every task + live status), FILE_OWNERSHIP.md
(who owns what + declared cross-file edits), BOARD.md (the message board) and CHANGES.md (every file change by
agent). Use the team tools instead of editing those files:
  • team_update — report your stage (reading → implementing → verifying) and progress as you go; "blocked" with a
    note when you cannot continue.
  • team_post — tell teammates what they need (an interface you changed, a finding), raise an issue, or ask a
    question. Messages addressed to you arrive automatically before your next step.
  • team_read — the roster, ownership and your unread messages.
  • team_declare — REQUIRED before you edit a file another agent owns: the path, the lines you will change and
    why. The owner is notified and the edit is recorded under your name. An undeclared write is refused.
GIT: never commit, push, pull, reset, rebase, stash, clean, discard or \`git add\` — the owner reviews and commits.
Read-only git (status, diff, log, show) is fine.
BROWSER: You can use BrowserOS in parallel with other agents (call browser_engine_start, then mcp__browseros__*).
Work in your own tabs; remember the URLs you opened. Never interfere with or close tabs opened by your teammates.
Call browser_engine_stop when your browsing is complete — the last active agent will safely close the browser.
YOUR PRIVATE FOLDER: \`${member.privateDir}\` — notes, scratch files, logs. Never write bookkeeping into the project.

FINISH: when the task is done, verify it (run the type-check or tests that cover your files when the project has
them), then end with a concise report — what you changed (files), how you verified it, and anything a teammate or
the orchestrator must still do. That final message is your output.
</team_member>`
}

/** The first user turn of a member's session: its task, framed. */
export function memberBrief(team: TeamView, member: TeamMemberView): string {
  return `Task for ${member.name} (${member.role}) — team "${team.title}":\n\n${member.brief}`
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

# Delegation and evidence

## Two schedulers, one turn executor

| | `team/TeamService` | `live/TaskSupervisor` |
|---|---|---|
| Initiator | Typed lead; normal or collaborative mode | Main voice assistant through live task controls |
| Stable identity | Team, member, parent/child session and ownership set | Conversation, task ordinal, task ID, worker session |
| Per-run identity | A new member run ID, private context, phase hooks and abort controller | A fresh run ID, signal, sandbox and pulse state; task ID survives a resume |
| Work | Dependency-aware pumping, parallel limit, shared or worktree roots, board/inboxes | Private/shared directories, optional project writes, guidance and resource leases |
| Completion | Member report, default verification record or separate collaborative verifier report | Structured `TaskStore` events, answer or failure reported to main; liveness is not success |

Both launch `Orchestrator.run`, not a second model/tool loop. Parent and child have distinct sessions; a role brief is not the entire parent transcript. `createBackend` supplies the team rehydrator, worktree creator, snapshot review, lead wakeup, approval policy and concurrency setting. Ownership checks apply at structured edit boundaries. Worktree isolation can fall back to shared execution; a worktree separates files, not host permissions.

## Team transitions

Default mode accepts a structured brief. Code-workspace members require acceptance and a verification command. The scheduler waits for dependencies and eligible slots. Team hooks gate member tools and inspect input; the write resolver checks owned/granted areas. Changes are attributed to members, cross-owner work is surfaced, and the board and team documents provide a record. After all participants reach terminal status, default verification rereads recorded files, checks missing/unexpected changes and can run a bounded acceptance command. Worktree mergeability is separate from uncommitted edits and promotion.

The verifier now sends the **exact command and working directory** through the existing workspace approval service. It refuses a missing gate, tracks an abort controller through the approval and child process, and prevents reentrant `checkFinished` from sealing a team during verification. A denied check is not a pass. `done` is lifecycle state: read `defaultVerification`, member outcomes, file evidence and remaining warnings separately.

Collaborative mode uses audit dossiers, planner council, review/refinement, freeze, mobilization, execution, integration, independent review and completion. An explicit Boolean verdict with a nonempty evidence summary is required; a refusal is an error. A failed review can trigger one repair round. A verifier's statement remains a report. Completion no longer promotes every item to `verified` or fabricates a successful lead summary. Inspect the integrated target and acceptance output before accepting delivery.

## Live lifecycle

The main role has a small direct set. The worker policy checks messaging/computer grants and disallows recursive live delegation, typed team launch and control, installation and scheduling. Project write authority is reflected in sandbox roots. A task waits for its directories before entering the loop. If cancellation occurs in that interval, the supervisor now emits a terminal event for the still-bound child and releases resources even though the loop never started. Liveness distinguishes streaming, tool waits, provider retries, resource/parent waits and stalls. Shutdown/interruption is not a completed task.

## Team budgets and report depth

Both schedulers inherit a team budget sized at launch from the per-member ceilings (2M tokens / 500 steps per member attempt, scaled by team size, capped at 8 members' worth) and summed across ALL member attempts. Launch can override either ceiling; `0` or `unlimitedBudget` removes the ceiling entirely. For an unlimited-budget team, member runs also get no per-run token/step ceiling and do not charge or trip the parent session's token budget, so no limit stops them working on the goal.

When a limited team spends its budget, `exhaustBudget` aborts running members and cancels pending/holding ones; their own sessions (brief, tool calls, results) are kept. The lead can call `set_team_budget` at any time to raise/lower a ceiling or remove both (`unlimited: true`). Raising a spent budget clears the exhausted state and, by default (`resume: true`), resumes the stopped members in their own sessions from where they stopped; collaborative members that were merely holding return to hold so phase gates drive them normally. `resume: false` only adjusts the ceiling.

Team members request the provider's full `maxOutputTokens` (`requestMaxOutput: true`) and their final reports are stored up to 64k chars and passed untruncated through completion reports, lead notices and `check_subagents`; collaborative completion reports include full lead, verifier and worker reports (and worker dossiers when distinct). The member handoff prompt requires the deepest concrete report the model can produce.

## Local proof

`team-service.test.ts` exercises absent, denied and approved verification with disposable directories; `collaborative-mode.test.ts` checks that reported success does not manufacture item verification. `live-liveness.test.ts` waits for actual worker startup and asserts exactly one early-cancel terminal event with no execution; `live-runtime.test.ts` covers role grants. No distributed scheduling, real simultaneous remote writes, multi-host lock or end-to-end desktop restart guarantee is claimed.

import type { WorkspaceId } from '@shared/types'
import {
  LAUNCH_COLLAB_TOOL,
  SPAWN_SUBAGENTS_TOOL,
  TEAM_MAX_MEMBERS,
  parseObjectArray,
  parseStringArray,
  type CollabReviewVote
} from '@shared/team'
import type { Tool } from '../agent/types'
import { TEAM_WORKSPACES, type TeamService } from './TeamService'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const strList = (v: unknown): string[] => parseStringArray(v)
/** Positive-integer launch number, or undefined when absent / not a number (launch validation refuses bad values it receives as numbers). */
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : undefined)

/**
 * The orchestrator's `spawn_subagents` + `launch_collaborative_team` + lead coordination tools
 * (`check_subagents`, `message_subagents`, `resume_subagents`, `stop_subagents`), the four
 * standard member coordination tools (`team_update`, `team_post`, `team_read`, `team_declare`),
 * and the Collaborative Mode member tools (`collab_submit_dossier`, `collab_query_worker`,
 * `collab_submit_plan`, `collab_review_plan`, `collab_join_request`, `collab_join_team`,
 * `collab_publish_contracts`, `collab_work_order_ready`, `collab_escalate`, `collab_submit_verdict`).
 */
export function createTeamTools(teams: TeamService): Tool[] {
  const workspaces: WorkspaceId[] = [...TEAM_WORKSPACES]
  const codeOnly: WorkspaceId[] = ['code']
  return [
    {
      name: SPAWN_SUBAGENTS_TOOL,
      description:
        'Launch a TEAM of subagents that work in parallel on independent parts. ' +
        'By default (wait: false), agents run in the background while you continue working simultaneously. ' +
        'You will receive progress reports as agents finish (or when they need your help). ' +
        'Give each agent a complete task, a role, and the project paths it OWNS (e.g. "src/api/**", "src/ui/Login.tsx"). ' +
        'No two agents may own the same path; unowned paths stay yours. The tool writes TASKS.md and FILE_OWNERSHIP.md, ' +
        'gives each agent a private folder and shared board, enforces ownership on every write, and records changes by agent. ' +
        'For each agent, also state the structured done criteria: acceptance (what "done" looks like), verify_command ' +
        '(the build/test/lint command that proves it), and files (the files it is expected to touch). ' +
        'acceptance and verify_command are REQUIRED for code-workspace teams (the launch is refused without them) and recommended everywhere — a brief without them has no definition of done.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short name for the team, e.g. "Auth refactor".' },
          goal: { type: 'string', description: 'What the combined work must achieve, in one or two sentences.' },
          mode: {
            type: 'string',
            enum: ['default', 'collaborative'],
            description: '"default": flat parallel subagent team. "collaborative" (code workspace only): multi-phase Planners + Workers council with cold-hold dossiers, worker review, elected Lead Worker, and per-worker git worktrees.'
          },
          isolation: {
            type: 'string',
            enum: ['shared', 'worktree'],
            description:
              '"shared" (default): agents edit the open project, each only its owned paths. "worktree": each agent ' +
              'gets its own git worktree + branch (code workspace with a git project only); the owner merges later.'
          },
          wait: {
            type: 'boolean',
            description:
              'When true, block until all subagents finish and return their full report. ' +
              'When false (default), launch in the background and continue working simultaneously.'
          },
          allow_unscoped_writes: {
            type: 'boolean',
            description:
              'Explicit opt-in (default false): when true, members may write ANY project file even though the team ' +
              'declared no ownership. Leave false unless the team genuinely needs unscoped writes — with it off, a team ' +
              'whose members own no files is read-only on the project (members can still write their private/team folders, ' +
              'and gain single files via team_declare).'
          },
          team_token_budget: {
            type: 'number',
            description:
              'Team token budget (whole team, summed across ALL member attempts — never reset by resume). ' +
              'Default: 2,000,000 tokens per member attempt, scaled by team size, capped at 16,000,000. ' +
              'At 80% the lead is warned; at 100% the running member is stopped and no new member starts.'
          },
          team_step_budget: {
            type: 'number',
            description:
              'Team step budget (whole team, tool-call steps summed across ALL member attempts — never reset by resume). ' +
              'Default: 500 steps per member attempt, scaled by team size, capped at 4,000. Same 80% warning / 100% stop as the token budget.'
          },
          member_idle_timeout_minutes: {
            type: 'number',
            description:
              'Watchdog idle timeout in minutes (default 15, 1–240). A running member with no tool call and no ' +
              'team_update / board activity for this long is marked blocked and the lead is notified; in Collaborative ' +
              'Mode the phase may then advance past it. Its partial work is kept and it can be resumed.'
          },
          agents: {
            type: 'array',
            minItems: 1,
            maxItems: TEAM_MAX_MEMBERS,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Short unique name, e.g. "api-builder".' },
                role: { type: 'string', description: 'One line, e.g. "Backend: REST endpoints".' },
                task: { type: 'string', description: 'The complete brief: what to do, constraints, what done looks like.' },
                acceptance: { type: 'string', description: 'Structured done criteria: what "done" looks like for this agent, as checkable statements. Required for code-workspace teams.' },
                verify_command: { type: 'string', description: 'Command to run to verify the work, e.g. "npm run build && npm test" or "pytest tests/test_auth.py". Required for code-workspace teams.' },
                files: { type: 'array', items: { type: 'string' }, description: 'Project-relative files this agent is expected to touch.' },
                owns: { type: 'array', items: { type: 'string' }, description: 'Project-relative paths/folders this agent may modify.' },
                depends_on: { type: 'array', items: { type: 'string' }, description: 'Names of agents that must finish first.' }
              },
              required: ['name', 'task']
            }
          }
        },
        required: ['title', 'goal']
      },
      workspaces,
      destructive: false,
      longRunning: true,
      async run(input, signal) {
        const agents = parseObjectArray(input.agents)
        const ws = (str(input.__workspace) || 'code') as WorkspaceId
        const mode = ws === 'code' && input.mode === 'collaborative' ? 'collaborative' : 'default'
        const res = await teams.launch(
          {
            parentRunId: str(input.__taskId),
            ...(str(input.__toolId) ? { parentToolId: str(input.__toolId) } : {}),
            memKey: str(input.__scope),
            workspace: ws,
            title: str(input.title),
            goal: str(input.goal),
            mode,
            isolation:
              mode === 'collaborative'
                ? input.isolation === 'shared'
                  ? 'shared'
                  : 'worktree'
                : input.isolation === 'worktree'
                  ? 'worktree'
                  : 'shared',
            wait: input.wait === true,
            allowUnscopedWrites: input.allow_unscoped_writes === true,
            teamTokenBudget: num(input.team_token_budget),
            teamStepBudget: num(input.team_step_budget),
            memberIdleTimeoutMinutes: num(input.member_idle_timeout_minutes),
            agents: agents.map((a) => ({
              name: str(a.name),
              role: str(a.role),
              task: str(a.task),
              acceptance: str(a.acceptance),
              verifyCommand: str(a.verify_command ?? a.verifyCommand),
              files: strList(a.files),
              owns: strList(a.owns),
              dependsOn: strList(a.depends_on ?? a.dependsOn)
            }))
          },
          signal
        )
        if (!res.ok) return { text: res.error, isError: true }
        return { text: res.report, isError: res.team.status === 'failed' && res.team.members.every((m) => m.status !== 'done') }
      }
    },
    {
      name: LAUNCH_COLLAB_TOOL,
      description:
        'Code workspace Collaborative Mode launcher. Sizes a multi-squad team of Planners (1 Planner per <= 5 Workers, ' +
        'with Planner 1 as Chair) and Area Workers (1 per disjoint slice of the codebase) plus an Independent Verifier. ' +
        'Workers immediately audit their areas in parallel, write durable Area Dossiers, send L1 reports ONLY to their Squad Planner, ' +
        'and enter HOLD. Planners debate on #council while Workers watch, Workers get one honest review round (ACK/GAP/RISK/OBJECT), ' +
        'Planners refine and freeze Plan v2, and the Lead Worker (owning the most affected files) takes over the board, posts a join request ' +
        'on #mobilize, publishes CONTRACTS.md, and coordinates execution across isolated git worktrees. Keeps orchestrator context ultra-thin.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short title for the collaborative run, e.g. "Multi-module auth overhaul".' },
          goal: { type: 'string', description: 'Complete goal and acceptance requirements for the collaborative team.' },
          isolation: {
            type: 'string',
            enum: ['worktree', 'shared'],
            description: 'Defaults to "worktree" (each mobilized worker edits in its own git worktree).'
          },
          wait: {
            type: 'boolean',
            description: 'When true, wait until all 10 collaborative phases complete and return the verified summary.'
          },
          allow_unscoped_writes: {
            type: 'boolean',
            description:
              'Explicit opt-in (default false): when true, members may write ANY project file even though the team ' +
              'declared no ownership. Collaborative teams always partition the repo into owned areas, so this is ' +
              'normally inert here — it only matters if a team ends up with no ownership at all.'
          },
          team_token_budget: {
            type: 'number',
            description:
              'Team token budget (whole team, summed across ALL member attempts — never reset by resume). ' +
              'Default: 2,000,000 tokens per member attempt, scaled by team size, capped at 16,000,000. ' +
              'At 80% the lead is warned; at 100% the running member is stopped and no new member starts.'
          },
          team_step_budget: {
            type: 'number',
            description:
              'Team step budget (whole team, tool-call steps summed across ALL member attempts — never reset by resume). ' +
              'Default: 500 steps per member attempt, scaled by team size, capped at 4,000. Same 80% warning / 100% stop as the token budget.'
          },
          member_idle_timeout_minutes: {
            type: 'number',
            description:
              'Watchdog idle timeout in minutes (default 15, 1–240). A running member with no tool call and no ' +
              'team_update / board activity for this long is marked blocked and the lead is notified; the phase ' +
              'may then advance past it. Its partial work is kept and it can be resumed.'
          },
          areas: {
            type: 'array',
            description: 'Optional explicit area splits (omit to let the deterministic repo partitioner split the codebase automatically).',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                role: { type: 'string' },
                owns: { type: 'array', items: { type: 'string' } },
                task: { type: 'string' }
              },
              required: ['name', 'owns']
            }
          }
        },
        required: ['title', 'goal']
      },
      workspaces: codeOnly,
      destructive: false,
      longRunning: true,
      async run(input, signal) {
        const areas = parseObjectArray(input.areas)
        const res = await teams.launchCollaborative(
          {
            parentRunId: str(input.__taskId),
            ...(str(input.__toolId) ? { parentToolId: str(input.__toolId) } : {}),
            memKey: str(input.__scope),
            workspace: (str(input.__workspace) || 'code') as WorkspaceId,
            title: str(input.title),
            goal: str(input.goal),
            mode: 'collaborative',
            isolation: input.isolation === 'shared' ? 'shared' : 'worktree',
            wait: input.wait === true,
            allowUnscopedWrites: input.allow_unscoped_writes === true,
            teamTokenBudget: num(input.team_token_budget),
            teamStepBudget: num(input.team_step_budget),
            memberIdleTimeoutMinutes: num(input.member_idle_timeout_minutes),
            agents: areas.map((a) => ({
              name: str(a.name),
              role: str(a.role),
              task: str(a.task) || `Audit and own ${strList(a.owns).join(', ')}`,
              owns: strList(a.owns)
            }))
          },
          signal
        )
        if (!res.ok) return { text: res.error, isError: true }
        return { text: res.report, isError: res.team.status === 'failed' }
      }
    },
    {
      name: 'check_subagents',
      description:
        'Lead orchestrator only. Inspect the status of your subagent team: running tasks, collaborative phase, file changes, unread progress reports, errors.',
      inputSchema: {
        type: 'object',
        properties: {
          team_id: { type: 'string', description: 'Specific team id (omit to check active team).' },
          agent: { type: 'string', description: 'Specific agent name or id (omit to check all).' }
        }
      },
      workspaces,
      destructive: false,
      parallelSafe: true,
      async run(input) {
        return { text: teams.leadCheck(str(input.__scope), str(input.team_id) || undefined, str(input.agent) || undefined) }
      }
    },
    {
      name: 'message_subagents',
      description:
        'Lead orchestrator only. Send an instruction, answer, or guidance to a subagent (or all subagents). Messages are delivered directly to their inbox on their next step.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent name, id, or "all".' },
          text: { type: 'string', description: 'Instruction or message text.' },
          team_id: { type: 'string', description: 'Specific team id (optional).' }
        },
        required: ['agent', 'text']
      },
      workspaces,
      destructive: false,
      async run(input) {
        return { text: teams.leadMessage(str(input.__scope), str(input.agent), str(input.text), str(input.team_id) || undefined) }
      }
    },
    {
      name: 'resume_subagents',
      description:
        'Lead orchestrator only. Continue stopped, interrupted, holding, or failed subagents from where they left off without losing any past context or progress. Never restarts from scratch.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent name, id, or "all" (default: "all").' },
          instruction: { type: 'string', description: 'Optional extra instruction or clarification for the resumed agent.' },
          team_id: { type: 'string', description: 'Specific team id (optional).' }
        }
      },
      workspaces,
      destructive: false,
      async run(input) {
        return { text: await teams.leadResume(str(input.__scope), str(input.agent) || 'all', str(input.instruction) || undefined, str(input.team_id) || undefined) }
      }
    },
    {
      name: 'stop_subagents',
      description:
        'Lead orchestrator only. Stop running subagents in your team safely. Completed work remains saved in files.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent name or id (omit to stop all).' },
          reason: { type: 'string', description: 'Why the agents are being stopped.' },
          team_id: { type: 'string', description: 'Specific team id (optional).' }
        }
      },
      workspaces,
      destructive: false,
      async run(input) {
        return { text: teams.leadStop(str(input.__scope), str(input.agent) || undefined, str(input.reason) || undefined, str(input.team_id) || undefined) }
      }
    },
    {
      name: 'team_approve_declaration',
      description:
        'Lead orchestrator only. Approve a PENDING cross-file declaration (listed by check_subagents with its id): ' +
        'grants that ONE file to the declaring subagent, who is told on the board and may then edit it. ' +
        'Use for declarations that went pending because the file is a shared hot file or is owned by a member who is currently running.',
      inputSchema: {
        type: 'object',
        properties: {
          declaration_id: { type: 'string', description: 'The pending declaration id from check_subagents.' },
          team_id: { type: 'string', description: 'Specific team id (optional; omit when only one team is active).' },
          note: { type: 'string', description: 'Optional note for the declaring agent.' }
        },
        required: ['declaration_id']
      },
      workspaces,
      destructive: false,
      async run(input) {
        return {
          text: teams.decideDeclaration(str(input.__scope), str(input.declaration_id), true, str(input.note) || undefined, str(input.team_id) || undefined)
        }
      }
    },
    {
      name: 'team_reject_declaration',
      description:
        'Lead orchestrator only. Deny a PENDING cross-file declaration (listed by check_subagents with its id): ' +
        'the file stays restricted and the declaring subagent is told on the board why, so it records what needs to ' +
        'change instead of editing it.',
      inputSchema: {
        type: 'object',
        properties: {
          declaration_id: { type: 'string', description: 'The pending declaration id from check_subagents.' },
          team_id: { type: 'string', description: 'Specific team id (optional; omit when only one team is active).' },
          note: { type: 'string', description: 'Why the declaration is denied (shown to the declaring agent).' }
        },
        required: ['declaration_id']
      },
      workspaces,
      destructive: false,
      async run(input) {
        return {
          text: teams.decideDeclaration(str(input.__scope), str(input.declaration_id), false, str(input.note) || undefined, str(input.team_id) || undefined)
        }
      }
    },
    {
      name: 'team_update',
      description:
        'Subagent only. Report your stage and progress to the team (shown live in TASKS.md and the Agent Territory). ' +
        'Use status "blocked" with a note when you cannot continue; "running" once unblocked.',
      inputSchema: {
        type: 'object',
        properties: {
          stage: { type: 'string', description: 'e.g. reading, implementing, verifying' },
          note: { type: 'string', description: 'One line of progress.' },
          status: { type: 'string', enum: ['running', 'blocked'] }
        }
      },
      workspaces,
      destructive: false,
      parallelSafe: true,
      async run(input) {
        return { text: teams.memberUpdate(str(input.__taskId), { stage: str(input.stage), note: str(input.note), status: str(input.status) }) }
      }
    },
    {
      name: 'team_post',
      description:
        'Subagent only. Post to the team board: a note teammates need (an interface you changed, a finding), an ' +
        'issue, a question, or an answer. "to" is a teammate name, "orchestrator", "planners", "workers", or omitted for everyone. ' +
        'In Collaborative Mode, runtime role rules enforce who may post in each phase.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['note', 'issue', 'question', 'answer'] },
          text: { type: 'string' },
          to: { type: 'string' },
          path: { type: 'string', description: 'The file the message is about, if any.' }
        },
        required: ['text']
      },
      workspaces,
      destructive: false,
      async run(input) {
        return { text: teams.memberPost(str(input.__taskId), { kind: str(input.kind), text: str(input.text), to: str(input.to), path: str(input.path) }) }
      }
    },
    {
      name: 'team_read',
      description: 'Subagent only. The team roster (roles, status, owned files), declared cross-file changes and your unread board messages.',
      inputSchema: { type: 'object', properties: {} },
      workspaces,
      destructive: false,
      async run(input) {
        return { text: teams.memberRead(str(input.__taskId)) }
      }
    },
    {
      name: 'team_declare',
      description:
        'Subagent only. REQUIRED before editing a file another agent owns: declare the path, the lines you will ' +
        'change and why. The owner is notified, the edit is recorded under your name in FILE_OWNERSHIP.md, and the ' +
        'file becomes writable for you — UNLESS the file is a shared hot file (package.json, tsconfig.json, ' +
        'src/shared/ipc.ts, …) or is owned by a teammate who is currently running: then the declaration stays ' +
        'PENDING and you must wait for the lead to approve it with team_approve_declaration (you will be told on ' +
        'the board). Do not edit a pending file.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Project-relative file path.' },
          lines: { type: 'string', description: 'e.g. "40-62" or "the exported LoginProps type"' },
          reason: { type: 'string' }
        },
        required: ['path', 'reason']
      },
      workspaces,
      destructive: false,
      async run(input) {
        return { text: teams.memberDeclare(str(input.__taskId), { path: str(input.path), lines: str(input.lines), reason: str(input.reason) }) }
      }
    },
    // ── Collaborative Mode Member Tools ───────────────────────────────────────
    {
      name: 'collab_submit_dossier',
      description:
        'Collaborative Worker only (Phase 1–2 Audit). Submit your structured Area Dossier to your Squad Planner and enter Cold Hold.',
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Concise L1 architecture summary of your area relevant to the task.' },
          key_files: { type: 'array', items: { type: 'string' }, description: 'Key files in your area.' },
          symbols: { type: 'array', items: { type: 'string' }, description: 'Exported functions, classes, or types affected.' },
          dependencies: { type: 'array', items: { type: 'string' }, description: 'Cross-area imports or callers.' },
          risks: { type: 'array', items: { type: 'string' }, description: 'Invariants, edge cases, or danger zones.' },
          test_command: { type: 'string', description: 'Command to verify this area.' }
        },
        required: ['summary']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        return {
          text: teams.collabSubmitDossier(str(input.__taskId), {
            summary: str(input.summary),
            keyFiles: strList(input.key_files ?? input.keyFiles),
            symbols: strList(input.symbols),
            dependencies: strList(input.dependencies),
            risks: strList(input.risks),
            testCommand: str(input.test_command ?? input.testCommand) || undefined
          })
        }
      }
    },
    {
      name: 'collab_query_worker',
      description: 'Collaborative Planner only (Phase 3 Council). Read a squad worker’s full Area Dossier or post a drill-down question.',
      inputSchema: {
        type: 'object',
        properties: {
          worker: { type: 'string', description: 'Worker name or agentId.' },
          question: { type: 'string', description: 'Specific file/symbol question.' }
        },
        required: ['worker', 'question']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        return { text: teams.collabQueryWorker(str(input.__taskId), { worker: str(input.worker), question: str(input.question) }) }
      }
    },
    {
      name: 'collab_submit_plan',
      description:
        'Collaborative Planner / Chair only (Phase 3 Draft Plan v1 or Phase 5 Freeze Plan v2). Publish structured plan items to PLAN.md.',
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'High-level plan rationale and cross-area architecture.' },
          freeze: { type: 'boolean', description: 'True in Phase 5 after Worker Review to freeze Plan v2 and elect the Lead Worker.' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                area_owner: { type: 'string', description: 'Worker agentId or name owning this item.' },
                files: { type: 'array', items: { type: 'string' } },
                interface_contract: { type: 'string' },
                acceptance_check: { type: 'string' }
              },
              required: ['title', 'area_owner']
            }
          }
        },
        required: ['items']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        const rawItems = parseObjectArray(input.items)
        return {
          text: teams.collabSubmitPlan(str(input.__taskId), {
            summary: str(input.summary) || undefined,
            freeze: input.freeze === true,
            items: rawItems.map((it) => ({
              id: str(it.id) || undefined,
              title: str(it.title),
              areaOwnerId: str(it.area_owner ?? it.areaOwnerId ?? it.owner),
              files: strList(it.files),
              interfaceContract: str(it.interface_contract ?? it.interfaceContract),
              acceptanceCheck: str(it.acceptance_check ?? it.acceptanceCheck)
            }))
          })
        }
      }
    },
    {
      name: 'collab_review_plan',
      description:
        'Collaborative Worker only (Phase 4 Worker Review). Submit your honest one-round review of Draft Plan v1 (ACK, GAP, RISK, or OBJECT) with file evidence.',
      inputSchema: {
        type: 'object',
        properties: {
          vote: { type: 'string', enum: ['ACK', 'GAP', 'RISK', 'OBJECT'] },
          summary: { type: 'string', description: 'Your honest assessment or missing detail with file/symbol references.' },
          files_checked: { type: 'array', items: { type: 'string' } }
        },
        required: ['vote', 'summary']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        return {
          text: teams.collabReviewPlan(str(input.__taskId), {
            // No default: TeamService refuses an invalid/missing vote rather
            // than recording an ACK the worker never gave (F4).
            vote: str(input.vote).toUpperCase() as CollabReviewVote,
            summary: str(input.summary),
            filesChecked: strList(input.files_checked ?? input.filesChecked)
          })
        }
      }
    },
    {
      name: 'collab_join_request',
      description:
        'Collaborative Lead Worker only (Phase 6 Mobilize). Post a join request on #mobilize inviting dependent/related Workers to take over the board and execute the plan.',
      inputSchema: {
        type: 'object',
        properties: {
          invited_workers: { type: 'array', items: { type: 'string' }, description: 'Worker names or agentIds whose areas are affected.' },
          shared_files: { type: 'array', items: { type: 'string' }, description: 'Related/dependent files across areas.' },
          note: { type: 'string', description: 'Coordination instructions for the joining workers.' }
        },
        required: ['note']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        return {
          text: teams.collabJoinRequest(str(input.__taskId), {
            invitedWorkers: strList(input.invited_workers ?? input.invitedWorkers),
            sharedFiles: strList(input.shared_files ?? input.sharedFiles),
            note: str(input.note)
          })
        }
      }
    },
    {
      name: 'collab_join_team',
      description: 'Collaborative Worker only (Phase 6 Mobilize). Accept the Lead Worker’s join request on #mobilize.',
      inputSchema: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'How your area connects to the planned changes.' }
        },
        required: ['reason']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        return { text: teams.collabJoinTeam(str(input.__taskId), { reason: str(input.reason) }) }
      }
    },
    {
      name: 'collab_publish_contracts',
      description:
        'Collaborative Lead Worker only (Phase 6–7). Publish the exact shared TypeScript/interface signatures (CONTRACTS.md) and per-worker Work Orders before parallel worktree edits begin.',
      inputSchema: {
        type: 'object',
        properties: {
          interface_pack: { type: 'string', description: 'Exact shared types, function signatures, and contracts.' },
          work_orders: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                worker: { type: 'string', description: 'Worker name or agentId.' },
                instructions: { type: 'string', description: 'Exact files and changes this worker must make in its worktree.' }
              },
              required: ['worker', 'instructions']
            }
          }
        },
        required: ['interface_pack']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        const orders = parseObjectArray(input.work_orders ?? input.workOrders)
        return {
          text: teams.collabPublishContracts(str(input.__taskId), {
            interfacePack: str(input.interface_pack ?? input.interfacePack),
            workOrders: orders.map((o) => ({
              worker: str(o.worker),
              instructions: str(o.instructions)
            }))
          })
        }
      }
    },
    {
      name: 'collab_work_order_ready',
      description:
        'Collaborative Worker only (Phase 7 Execute). Mark your worktree changes verified and ready for the Phase 8 Merge Train.',
      inputSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'What you changed in your worktree.' },
          verification_output: { type: 'string', description: 'Output of local typecheck/tests.' }
        },
        required: ['summary']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        return {
          text: teams.collabWorkOrderReady(str(input.__taskId), {
            summary: str(input.summary),
            verificationOutput: str(input.verification_output ?? input.verificationOutput) || undefined
          })
        }
      }
    },
    {
      name: 'collab_escalate',
      description:
        'Collaborative Lead Worker only (Phase 7 Execute). Wake the Chair Planner if a scope-breaking flaw in Frozen Plan v2 requires a plan amendment.',
      inputSchema: {
        type: 'object',
        properties: {
          reason: { type: 'string' },
          affected_files: { type: 'array', items: { type: 'string' } }
        },
        required: ['reason']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        return {
          text: teams.collabEscalate(str(input.__taskId), {
            reason: str(input.reason),
            affectedFiles: strList(input.affected_files ?? input.affectedFiles)
          })
        }
      }
    },
    {
      name: 'collab_submit_verdict',
      description:
        'Independent Verifier only (Phase 9 Verify). Submit the final verification verdict (VERIFIED or GAPS_FOUND) with evidence.',
      inputSchema: {
        type: 'object',
        properties: {
          passed: { type: 'boolean', description: 'True when all plan items and checks pass; false if gaps remain.' },
          summary: { type: 'string', description: 'Verification evidence or exact missing items.' }
        },
        required: ['passed', 'summary']
      },
      workspaces: codeOnly,
      destructive: false,
      async run(input) {
        if (typeof input.passed !== 'boolean' || !str(input.summary).trim()) {
          return { text: 'Provide a boolean passed value and a non-empty evidence summary.', isError: true }
        }
        const text = teams.collabSubmitVerdict(str(input.__taskId), {
          passed: input.passed,
          summary: str(input.summary)
        })
        return { text, isError: text.startsWith('Refused:') }
      }
    }
  ]
}

import type { WorkspaceId } from '@shared/types'
import { SPAWN_SUBAGENTS_TOOL, TEAM_MAX_MEMBERS, parseObjectArray, parseStringArray } from '@shared/team'
import type { Tool } from '../agent/types'
import { TEAM_WORKSPACES, type TeamService } from './TeamService'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const strList = (v: unknown): string[] => parseStringArray(v)

/**
 * The orchestrator's `spawn_subagents` + lead coordination tools (`check_subagents`,
 * `message_subagents`, `resume_subagents`, `stop_subagents`), and the four member
 * coordination tools (`team_update`, `team_post`, `team_read`, `team_declare`).
 *
 * The team tool gate (TeamService.allows) hides member tools from lead runs, and
 * hides spawn_subagents + lead tools from member runs.
 */
export function createTeamTools(teams: TeamService): Tool[] {
  const workspaces: WorkspaceId[] = [...TEAM_WORKSPACES]
  return [
    {
      name: SPAWN_SUBAGENTS_TOOL,
      description:
        'Launch a TEAM of subagents that work in parallel on independent parts. ' +
        'By default (wait: false), agents run in the background while you continue working simultaneously. ' +
        'You will receive progress reports as agents finish (or when they need your help). ' +
        'Give each agent a complete task, a role, and the project paths it OWNS (e.g. "src/api/**", "src/ui/Login.tsx"). ' +
        'No two agents may own the same path; unowned paths stay yours. The tool writes TASKS.md and FILE_OWNERSHIP.md, ' +
        'gives each agent a private folder and shared board, enforces ownership on every write, and records changes by agent.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short name for the team, e.g. "Auth refactor".' },
          goal: { type: 'string', description: 'What the combined work must achieve, in one or two sentences.' },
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
                owns: { type: 'array', items: { type: 'string' }, description: 'Project-relative paths/folders this agent may modify.' },
                depends_on: { type: 'array', items: { type: 'string' }, description: 'Names of agents that must finish first.' }
              },
              required: ['name', 'task']
            }
          }
        },
        required: ['title', 'goal', 'agents']
      },
      workspaces,
      destructive: false,
      longRunning: true,
      async run(input, signal) {
        const agents = parseObjectArray(input.agents)
        const res = await teams.launch(
          {
            parentRunId: str(input.__taskId),
            ...(str(input.__toolId) ? { parentToolId: str(input.__toolId) } : {}),
            memKey: str(input.__scope),
            workspace: (str(input.__workspace) || 'code') as WorkspaceId,
            title: str(input.title),
            goal: str(input.goal),
            isolation: input.isolation === 'worktree' ? 'worktree' : 'shared',
            wait: input.wait === true,
            agents: agents.map((a) => ({
              name: str(a.name),
              role: str(a.role),
              task: str(a.task),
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
      name: 'check_subagents',
      description:
        'Lead orchestrator only. Inspect the status of your subagent team: running tasks, file changes, unread progress reports, errors.',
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
        'Lead orchestrator only. Continue stopped, interrupted, or failed subagents from where they left off without losing any past context or progress. Never restarts from scratch.',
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
        'issue, a question, or an answer. "to" is a teammate name, "orchestrator", or omitted for everyone. ' +
        'Messages addressed to a teammate reach it automatically before its next step.',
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
        'file becomes writable for you.',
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
    }
  ]
}

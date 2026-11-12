import type { WorkspaceId } from './types'

/**
 * SUBAGENT TEAMS — the shared contract between the TeamService (main), its tools,
 * and every renderer surface (launch card, read-only drill-in, Agent Territory).
 *
 * A team is launched by one parent ("orchestrator") run with `spawn_subagents`.
 * Its coordination lives on disk, inside the parent session's own data area:
 *
 *   ~/.codexa/workspaces/<ws>/sessions/<session>/
 *     agents/<agentId>/                 ← each subagent's PRIVATE folder
 *     shared/teams/<teamId>/
 *       TASKS.md                        ← who does what, live status per task
 *       FILE_OWNERSHIP.md               ← who owns which files + declared cross-file edits
 *       BOARD.md                        ← the shared message board (notes, issues, questions)
 *       CHANGES.md                      ← every file change, by agent
 *       team.json                       ← the machine-readable source of the four docs
 */

export type TeamMemberStatus = 'pending' | 'running' | 'blocked' | 'done' | 'failed' | 'cancelled'
export type TeamStatus = 'running' | 'done' | 'failed' | 'cancelled'
/** `shared`: work in the open project, ownership-enforced. `worktree`: an isolated git worktree per agent. */
export type TeamIsolation = 'shared' | 'worktree'

export interface TeamFileChange {
  /** Project-relative path. */
  path: string
  added: number
  removed: number
  edits: number
  lastAt: number
  /** The member that OWNS this path, when it is not the member that changed it. */
  owner?: string
  /** The change landed in another member's files. */
  cross: boolean
  /** That cross-file change was declared on the board before it was made. */
  declared: boolean
}

export interface TeamMemberView {
  agentId: string
  name: string
  role: string
  brief: string
  /** Path patterns this member may modify. */
  owns: string[]
  dependsOn: string[]
  /** The member's own (child) session — what the drill-in view shows. */
  sessionId: string
  /** The member's CURRENT run id (its agent events' taskId) while it runs. */
  runId?: string
  status: TeamMemberStatus
  /** Free-text stage the member reports (`reading`, `implementing`, `verifying`…). */
  stage: string
  progress?: string
  /** What it is doing right now (the running tool), while running. */
  activity?: string
  toolCalls: number
  startedAt?: number
  endedAt?: number
  /** The member's final answer. */
  report?: string
  error?: string
  /** Absolute path of the member's private folder. */
  privateDir: string
  files: TeamFileChange[]
  worktree?: { path: string; branch: string }
  tokens: { input: number; output: number }
  /** How many runs the member has had (more than 1 ⇒ it was resumed). */
  runs?: number
  /** A stop was requested and the run is still unwinding. */
  stopping?: boolean
  /**
   * Stopped or failed before it finished. Resuming continues the member in its
   * OWN session — the brief, every tool call and result are kept — instead of
   * starting the task again.
   */
  resumable?: boolean
}

export type TeamBoardKind = 'note' | 'issue' | 'question' | 'answer' | 'declare' | 'status' | 'system'

export interface TeamBoardEntry {
  id: string
  at: number
  /** agentId, `orchestrator`, or `system`. */
  from: string
  /** agentId, `orchestrator`, or absent = everyone. */
  to?: string
  kind: TeamBoardKind
  text: string
  path?: string
  lines?: string
  resolved?: boolean
}

/** A cross-file change a member announced BEFORE touching another member's file. */
export interface TeamDeclaration {
  id: string
  at: number
  agentId: string
  path: string
  lines: string
  reason: string
  /** The member that owns the path (absent = unowned). */
  owner?: string
}

export interface TeamView {
  teamId: string
  title: string
  goal: string
  workspace: WorkspaceId
  parentSessionId: string
  /** The orchestrator run that launched the team. */
  parentRunId: string
  /** The `spawn_subagents` tool call that launched it (links the launch card). */
  parentToolId?: string
  createdAt: number
  endedAt?: number
  status: TeamStatus
  isolation: TeamIsolation
  projectRoot?: string
  /** Absolute path of the team's shared folder. */
  dir: string
  docs: { tasks: string; ownership: string; board: string; changes: string }
  members: TeamMemberView[]
  board: TeamBoardEntry[]
  declarations: TeamDeclaration[]
  /** The parent conversation's memory scope (`<ws>#<id>`): where team updates are delivered. */
  parentMemKey?: string
  /** Launched in the background: the orchestrator kept working and gets each report as it lands. */
  background?: boolean
  /** Updates (reports, questions) the orchestrator has not received yet. */
  pendingUpdates?: number
}

/** What `team:changed` carries — the whole (bounded) view. */
export type TeamSummary = TeamView

export type TeamDocName = 'tasks' | 'ownership' | 'board' | 'changes'

export interface TeamPrivateFile {
  /** Path relative to the member's private folder. */
  rel: string
  size: number
  mtime: number
  dir: boolean
}

export const TEAM_MAX_MEMBERS = Infinity

/** Tool names — one definition for the registry, the gate, the UI and the WhatsApp denylist. */
export const SPAWN_SUBAGENTS_TOOL = 'spawn_subagents'
export const TEAM_TOOL_NAMES = ['team_update', 'team_post', 'team_read', 'team_declare'] as const
export type TeamToolName = (typeof TEAM_TOOL_NAMES)[number]

/**
 * The orchestrator's controls over a team it launched. Offered only to a run
 * whose conversation HAS a team (and never to a member).
 */
export const TEAM_LEAD_TOOL_NAMES = ['check_subagents', 'message_subagents', 'resume_subagents', 'stop_subagents'] as const
export type TeamLeadToolName = (typeof TEAM_LEAD_TOOL_NAMES)[number]

export function isTeamMemberTool(name: string): boolean {
  return (TEAM_TOOL_NAMES as readonly string[]).includes(name)
}

export function isTeamLeadTool(name: string): boolean {
  return (TEAM_LEAD_TOOL_NAMES as readonly string[]).includes(name)
}

export function isTerminalMemberStatus(s: TeamMemberStatus): boolean {
  return s === 'done' || s === 'failed' || s === 'cancelled'
}

/** Stopped or failed before finishing — the member can continue in its own session. */
export function isResumableMemberStatus(s: TeamMemberStatus): boolean {
  return s === 'failed' || s === 'cancelled'
}

/**
 * Transcript tags of the updates a team sends its orchestrator.
 *
 * `team-update`: a turn the runtime STARTED to deliver reports while the
 * orchestrator was idle (it opens a new task). `team-note`: reports that joined
 * a turn already running. Both are persisted as user-role turns — the model must
 * keep them in its context — and both are rendered as team updates, never as
 * something the owner typed.
 */
export const TEAM_UPDATE_SOURCE = 'team-update'
export const TEAM_NOTE_SOURCE = 'team-note'

const TEAM_UPDATE_HEAD = /^\[Team update · "(.+?)" — from your subagents[^\]\n]*\]\s*\n?/

/** The first line of every team update block. */
export function teamUpdateHeader(title: string): string {
  return `[Team update · "${title}" — from your subagents, not from the owner]`
}

/** Split a team update into its team title and body (null when the text is not one). */
export function parseTeamUpdate(text: string): { title: string; body: string } | null {
  const m = TEAM_UPDATE_HEAD.exec(text)
  if (!m) return null
  return { title: m[1] ?? 'Team', body: text.slice(m[0].length).trim() }
}

/**
 * Robustly normalize an argument that models may send as a native array, an
 * XML-wrapped object (`{ item: [...] }`), an index map (`{ "0": {...} }`), or a
 * JSON-encoded string.
 */
export function parseObjectArray(v: unknown): Array<Record<string, unknown>> {
  if (!v) return []
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (!trimmed) return []
    try {
      const parsed = JSON.parse(trimmed)
      return parseObjectArray(parsed)
    } catch {
      return []
    }
  }
  if (Array.isArray(v)) {
    const out: Array<Record<string, unknown>> = []
    for (const item of v) {
      if (typeof item === 'string') {
        try {
          const parsed = JSON.parse(item)
          if (typeof parsed === 'object' && parsed !== null) {
            out.push(parsed as Record<string, unknown>)
            continue
          }
        } catch {
          // not JSON string
        }
        out.push({ name: item, task: item })
      } else if (typeof item === 'object' && item !== null) {
        out.push(item as Record<string, unknown>)
      }
    }
    return out
  }
  if (typeof v === 'object' && v !== null) {
    const obj = v as Record<string, unknown>
    if ('item' in obj) return parseObjectArray(obj.item)
    if ('items' in obj) return parseObjectArray(obj.items)
    if ('agents' in obj) return parseObjectArray(obj.agents)
    // Check if numeric-keyed object { "0": {...}, "1": {...} }
    const values = Object.values(obj)
    if (values.length > 0 && values.every((val) => typeof val === 'object' && val !== null && !Array.isArray(val))) {
      return values as Array<Record<string, unknown>>
    }
    return [obj]
  }
  return []
}

/**
 * Robustly normalize a string-list argument that models may send as a string,
 * comma/newline-separated string, JSON string, or `{ item: string | string[] }`.
 */
export function parseStringArray(v: unknown): string[] {
  if (!v) return []
  if (typeof v === 'string') {
    const trimmed = v.trim()
    if (!trimmed) return []
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        return parseStringArray(parsed)
      } catch {
        // fall through
      }
    }
    if (trimmed.includes('\n')) return trimmed.split('\n').map((s) => s.trim()).filter(Boolean)
    if (trimmed.includes(',')) return trimmed.split(',').map((s) => s.trim()).filter(Boolean)
    return [trimmed]
  }
  if (Array.isArray(v)) {
    const out: string[] = []
    for (const item of v) {
      out.push(...parseStringArray(item))
    }
    return out
  }
  if (typeof v === 'object' && v !== null) {
    const obj = v as Record<string, unknown>
    if ('item' in obj) return parseStringArray(obj.item)
    if ('items' in obj) return parseStringArray(obj.items)
    return Object.values(obj).flatMap((val) => parseStringArray(val))
  }
  return []
}

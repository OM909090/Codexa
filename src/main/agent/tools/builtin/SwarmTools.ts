import { SWARM_CAPABILITIES, isSwarmCapability, type SwarmAgentSpec, type SwarmCapability } from '@shared/swarm'
import type { ISwarmService, ToolResult } from '../../../contracts'
import { coerceList, coerceStringList } from '../argShapes'
import type { Tool } from '../../types'

/**
 * The swarm's tool surface.
 *
 * Split deliberately into two audiences:
 *
 *   ORCHESTRATOR TOOLS — `swarm_map` and `swarm_dispatch`. Visible ONLY in the
 *   `code` workspace, because the swarm operates on the directory that workspace
 *   has open and nowhere else. The Code agent is the orchestrator: it looks at
 *   the project's real shape, decides how to cut the work, and launches agents
 *   over a dependency DAG. There is no fixed pipeline and no invented hierarchy.
 *
 *   AGENT TOOLS — `swarm_note`, `swarm_read_doc`, `swarm_handoff`. Every agent
 *   gets these regardless of its capabilities (see toolPolicy), because they are
 *   how it coordinates. `swarm_map` is `workspaces: ['code']` (it ranks a
 *   CODEBASE into directory scopes); the dispatch/coordination tools are available
 *   on every OWNER surface, since launching subagents is how any master agent
 *   protects its own context. `whatsapp` is excluded on purpose — that agent serves
 *   an external contact, and a third party must not be able to trigger agent
 *   fan-out. They never leak
 *   into another surface's catalog.
 *
 * `swarm_dispatch` is not in any agent's allowlist, so an agent cannot launch
 * agents. Recursion is impossible by construction rather than by instruction.
 */
export function createSwarmTools(swarm: ISwarmService): Tool[] {
  const map: Tool = {
    name: 'swarm_map',
    description:
      'Map the open project into SCOPES (directory clusters) ranked by fan-in, without reading the whole tree ' +
      'into context. WHEN: before dispatching a swarm, or whenever you need to know how the codebase is shaped. ' +
      'RETURNS: a table of scopes with file counts, line counts, and how many other scopes depend on each. ' +
      'Use the scope paths it returns as the `scope` for each agent you dispatch.',
    workspaces: ['code'],
    destructive: false,
    parallelSafe: true,
    timeoutMs: 120_000,
    inputSchema: { type: 'object', properties: {} },
    async run(): Promise<ToolResult> {
      const scopes = await swarm.map()
      if (scopes.length === 0) {
        return {
          text: 'No source files found. Make sure a project folder is open in the Code workspace before dispatching a swarm.',
          isError: true
        }
      }
      return { text: swarm.repoMap() }
    }
  }

  const dispatch: Tool = {
    name: 'swarm_dispatch',
    description:
      'LAUNCH SUBAGENTS — parallel helpers that work parts of a task and report back. Each runs in ITS OWN ' +
      'context with its own tool grant and its own browser/render area, so their reading never enters YOUR ' +
      'context: you receive only their findings. That is the point — this is how you take on work far larger ' +
      'than your context window. Launch as many as the work needs; several NARROW agents beat one broad one. ' +
      'WHEN: research you do not want to read in full, an investigation that spans many files or sources, or ' +
      'work that splits cleanly into independent pieces. DO NOT use it for a single small change — do that ' +
      'yourself. HOW: give each agent a `role` and ONE concrete `task`, grant only the capabilities it needs ' +
      '(read/search by default; add write or shell only if it must), and use `dependsOn` when one genuinely ' +
      'needs another\u2019s result. They coordinate through a shared progress document rather than through you. ' +
      'ON A CODE PROJECT: call swarm_map first and give each agent ONE `scope` from it — that is the ' +
      'large-codebase working style. Elsewhere (or with no project open) omit `scope`; the agents run in this ' +
      'workspace\u2019s own data area. You get each outcome with evidence of what it actually read and wrote.',
    workspaces: ['assistant', 'code', 'telegram'],
    // Read-only by default; the static answer is the safe one.
    destructive: false,
    /**
     * ...but an agent granted `write` or `shell` will edit files and run commands
     * across the project. A blanket `destructive: false` would let a swarm rewrite
     * a repo with no prompt while a one-line `write_file` prompted — so the honest
     * answer is per-input.
     */
    destructiveFor: (input) => grantsMutation(input.agents),
    approvalReason: (input) =>
      grantsMutation(input.agents)
        ? 'launches a swarm of agents that will EDIT files and/or run commands in the open project'
        : undefined,
    // A swarm runs for minutes; abort still propagates via the parent signal.
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'One sentence stating what the whole swarm is for. Recorded as the shared document\u2019s first entry.'
        },
        agents: {
          type: 'array',
          description: 'The agents to launch (2\u20135 well-scoped agents beat one broad one). Max 8 per call.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Short stable id so other agents can declare a dependency on this one, e.g. "auth".' },
              role: { type: 'string', description: 'Short role label shown in the swarm view, e.g. "Auth reader".' },
              task: { type: 'string', description: 'The concrete, self-contained objective for this agent.' },
              scope: {
                type: 'string',
                description:
                  'Directory this agent works in, relative to the project root (from swarm_map). It may read anywhere but may only WRITE inside this scope. Omit or "." for the whole project.'
              },
              dependsOn: {
                type: 'array',
                items: { type: 'string' },
                description: 'Ids of agents that must finish first. A dependent inherits their summaries and changed files.'
              },
              capabilities: {
                type: 'array',
                items: { type: 'string', enum: [...SWARM_CAPABILITIES] },
                description:
                  'What this agent may do: read, search, write, shell, web, browser, docs, knowledge. Defaults to read+search (read-only). Grant the minimum \u2014 the runtime refuses anything outside the grant.'
              }
            },
            required: ['role', 'task']
          }
        }
      },
      required: ['agents']
    },
    async run(input, signal): Promise<ToolResult> {
      const taskId = typeof input.__taskId === 'string' ? input.__taskId : ''
      if (!taskId) {
        return { text: 'Internal error: missing parent task id; cannot dispatch a swarm.', isError: true }
      }
      const specs = normalizeSpecs(input.agents)
      if (specs.length === 0) {
        // Distinguish "nothing usable arrived" from "entries arrived but none had
        // a task" — the same generic message for both sends the model round in
        // circles re-sending a list it believes is already correct.
        const received = agentList(input.agents).length
        return {
          text:
            received > 0
              ? `Received ${received} agent entr${received === 1 ? 'y' : 'ies'} but none had a \`task\`. Every agent needs one concrete, self-contained task.`
              : 'Provide `agents` as a non-empty array of { role, task }. Each needs a concrete task.',
          isError: true
        }
      }
      const capped = specs.length
      // Counted from the coerced list so the "ignored" note stays truthful when
      // the model sent `agents` JSON-encoded.
      const dropped = Math.max(0, agentList(input.agents).length - capped)
      try {
        const report = await swarm.dispatch(specs, signal, {
          taskId,
          goal: typeof input.goal === 'string' ? input.goal : '',
          // Injected by the Orchestrator. Lets a workspace with NO open project
          // still run subagents, rooted in its own agent data area.
          ...(typeof input.__workspace === 'string' ? { workspace: input.__workspace as never } : {}),
          ...(typeof input.__scope === 'string' ? { sessionKey: input.__scope } : {}),
          // The capability grants themselves are the switch: an agent asking for
          // `write` is what opens writing, and the approval prompt above is what
          // the owner sees before it happens.
          allowWrite: specs.some((s) => s.capabilities?.includes('write')),
          allowShell: specs.some((s) => s.capabilities?.includes('shell'))
        })
        return { text: dropped > 0 ? `${report}\n(NOTE: ${dropped} malformed agent entr${dropped === 1 ? 'y was' : 'ies were'} ignored.)` : report }
      } catch (err) {
        return { text: `Swarm dispatch failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  const note: Tool = {
    name: 'swarm_note',
    description:
      'Write an entry into the swarm\u2019s SHARED PROGRESS DOCUMENT. Every other agent is handed your entry ' +
      'automatically at its next step, so this is how the swarm stays coordinated. ' +
      'WHEN: you learn something a peer needs, you make a decision that affects other scopes, you find a ' +
      'problem, or you finish a unit of work. NOT for every step. ' +
      'RETURNS: the document revision your entry became.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: ['plan', 'progress', 'decision', 'finding', 'handoff', 'blocker'],
          description: 'Which part of the document this belongs in.'
        },
        title: { type: 'string', description: 'One short line — what this entry is.' },
        body: { type: 'string', description: 'The detail a peer needs, in plain prose.' },
        refs: {
          type: 'array',
          items: { type: 'string' },
          description: 'File paths this entry is about, relative to the project root.'
        }
      },
      required: ['title', 'body']
    },
    async run(input): Promise<ToolResult> {
      const author = str(input.__swarmAgentId) || 'orchestrator'
      const title = str(input.title)
      const body = str(input.body)
      if (!title || !body) return { text: 'Provide both `title` and `body`.', isError: true }
      const entry = swarm.writeDoc({
        author,
        section: str(input.section) || 'progress',
        title,
        body,
        refs: coerceStringList(input.refs)
      })
      if (!entry) return { text: 'There is no active swarm to write to.', isError: true }
      return { text: `Recorded as document revision #${entry.rev} in "${entry.section}". Every peer will see it.` }
    }
  }

  const readDoc: Tool = {
    name: 'swarm_read_doc',
    description:
      'Read the swarm\u2019s shared progress document — what every agent has planned, decided, found, and ' +
      'finished. WHEN: before starting work that a peer may already have done, or when you need the reasoning ' +
      'behind a decision. New entries reach you automatically, so use this for the FULL record or one section.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          description: 'Limit to one section (plan / progress / decision / finding / handoff / blocker). Omit for everything.'
        }
      }
    },
    async run(input): Promise<ToolResult> {
      return { text: swarm.readDoc(str(input.section) || undefined) }
    }
  }

  const handoff: Tool = {
    name: 'swarm_handoff',
    description:
      'Hand work directly to a named peer agent in this swarm. WHEN: you produced something a specific agent ' +
      'needs, or you discovered work that belongs in another agent\u2019s scope. It is recorded in the shared ' +
      'document too, so it survives even if that agent has already finished.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'The id of the agent to hand off to.' },
        message: { type: 'string', description: 'What they need to know or do, concretely.' }
      },
      required: ['to', 'message']
    },
    async run(input): Promise<ToolResult> {
      const from = str(input.__swarmAgentId) || 'orchestrator'
      const to = str(input.to)
      const message = str(input.message)
      if (!to || !message) return { text: 'Provide both `to` (an agent id) and `message`.', isError: true }
      if (to === from) return { text: 'You cannot hand off to yourself.', isError: true }
      const ok = swarm.handoff(from, to, message)
      if (!ok) {
        return {
          text: `No agent with id "${to}" in this swarm. Use swarm_read_doc to see who is working, or record it with swarm_note instead.`,
          isError: true
        }
      }
      return { text: `Handed off to ${to}. It is also in the shared document under "handoff".` }
    }
  }

  return [map, dispatch, note, readDoc, handoff]
}

/** The agent list as the model meant it, tolerating a stringified `agents`. */
function agentList(raw: unknown): unknown[] {
  return coerceList(raw, AGENT_WRAPPER_KEYS)
}

/** Keys a model reaches for when it wraps the list in an object. */
const AGENT_WRAPPER_KEYS = ['agents', 'items', 'specs', 'tasks'] as const

/**
 * True when any requested agent asks for a capability that mutates the project.
 *
 * This reads the SAME coerced list the executor runs, deliberately: if this saw
 * only real arrays while `normalizeSpecs` also accepted a stringified one, a
 * double-encoded `agents` carrying `write`/`shell` would launch a file-editing
 * swarm with NO approval prompt.
 */
function grantsMutation(raw: unknown): boolean {
  return agentList(raw).some((item) => {
    if (!item || typeof item !== 'object') return false
    const caps = coerceStringList((item as { capabilities?: unknown }).capabilities)
    return caps.some((c) => c === 'write' || c === 'shell')
  })
}

/**
 * Shape and bound the model's agent list. Malformed entries are DROPPED and the
 * count is reported back in the tool result, so a silently-truncated batch can
 * never look like a complete one.
 *
 * The list itself, and the nested `capabilities`/`dependsOn` arrays, are read
 * through `coerceList`/`coerceStringList` because models routinely send them
 * JSON-encoded (see argShapes). A recoverable encoding slip must not cost the
 * caller a whole dispatch round-trip.
 */
export function normalizeSpecs(raw: unknown): SwarmAgentSpec[] {
  const out: SwarmAgentSpec[] = []
  for (const item of agentList(raw).slice(0, 8)) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const task = str(o.task)
    if (!task) continue
    const capabilities: SwarmCapability[] = coerceStringList(o.capabilities).filter(isSwarmCapability)
    const dependsOn = coerceStringList(o.dependsOn, 8)
    out.push({
      ...(str(o.id) ? { id: str(o.id) } : {}),
      role: str(o.role) || 'Agent',
      task,
      ...(str(o.scope) ? { scope: str(o.scope) } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(capabilities.length > 0 ? { capabilities } : {})
    })
  }
  return out
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

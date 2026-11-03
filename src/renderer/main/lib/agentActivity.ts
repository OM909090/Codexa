import type { TimelineTask } from '../hooks/useAgentStream'

/** The live agent phase surfaced near the composer. */
export interface AgentActivityState {
  /** Whether the running task has a phase worth showing right now. */
  active: boolean
  /** Human, present-tense phase label (e.g. "Searching the web"). */
  label: string
}

const IDLE: AgentActivityState = { active: false, label: '' }

/** Exact tool-name → phase label. */
const TOOL_PHASE: Record<string, string> = {
  parallel_web_search: 'Searching the web',
  web_extract: 'Reading web pages',
  read_file: 'Reading files',
  write_file: 'Writing code',
  edit_file: 'Editing code',
  apply_patch: 'Editing code',
  create_file: 'Creating files',
  list_dir: 'Exploring files',
  search_files: 'Searching your code',
  run_command: 'Running commands',
  write_todos: 'Planning the work'
}

/** Prefix → phase label, for tool families (browser_*, whatsapp_*, …). */
const TOOL_PREFIX_PHASE: Array<[string, string]> = [
  // BrowserOS's own tools are `mcp__browseros__*` — the assistant browses with
  // THOSE, not with the `browser_*` lifecycle tools, so without this the phase
  // read "Running mcp browseros act" instead of "Browsing the web".
  ['mcp__browseros__', 'Browsing the web'],
  ['browser_', 'Browsing the web'],
  ['whatsapp_', 'Working in WhatsApp'],
  ['telegram_', 'Working in Telegram']
]

/** Map a tool name to a present-tense phase, falling back to a humanized name. */
function phaseForTool(name: string): string {
  const exact = TOOL_PHASE[name]
  if (exact) return exact
  for (const [prefix, phase] of TOOL_PREFIX_PHASE) if (name.startsWith(prefix)) return phase
  // Humanize an unknown/MCP tool: "some_tool" → "Running some tool".
  const words = name.split(/[_\s]+/).filter(Boolean).join(' ')
  return words ? `Running ${words}` : 'Working'
}

/**
 * Derive the current live phase from a running task by inspecting its most
 * recent meaningful timeline item. Pure + dependency-free so it's trivially
 * testable and reusable across every workspace surface. Returns `active:false`
 * for a missing/finished task (nothing to show).
 */
export function deriveAgentActivity(task?: TimelineTask): AgentActivityState {
  if (!task || task.status !== 'running') return IDLE
  const items = task.items
  // Walk backwards to the last item that actually indicates work, skipping
  // transient notices (retry countdowns) which shouldn't define the phase.
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]
    if (!it || it.kind === 'notice') continue
    if (it.kind === 'tool') {
      // A tool whose result hasn't landed yet is the strongest current signal.
      if (it.result === undefined) return { active: true, label: phaseForTool(it.name) }
      // The most recent tool has completed → the agent is deciding what's next.
      return { active: true, label: 'Working' }
    }
    if (it.kind === 'thinking') return { active: true, label: 'Thinking' }
    if (it.kind === 'text') return { active: true, label: 'Responding' }
    if (it.kind === 'subagent') {
      return it.status === 'spawned' || it.status === 'working'
        ? { active: true, label: 'Coordinating subagents' }
        : { active: true, label: 'Working' }
    }
  }
  // Running, but nothing streamed yet (just started).
  return { active: true, label: 'Working' }
}

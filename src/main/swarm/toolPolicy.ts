import { isSwarmCapability, type SwarmCapability } from '@shared/swarm'

/**
 * Tool isolation for swarm agents.
 *
 * An agent is offered the union of the tool sets its granted capabilities map
 * to — and nothing else. The enforcement point is the RUNTIME (the allowlist is
 * both what the model is shown and what the executor checks), not the prompt, so
 * a model that hallucinates a tool name gets a hard refusal instead of a
 * silently-wider blast radius.
 *
 * Three rules make this safe to reason about:
 *   1. Every agent always gets {@link ALWAYS} — the swarm's own coordination
 *      tools. Without them an agent cannot report progress, which is worse than
 *      any tool it might misuse.
 *   2. Nothing in here can spawn more agents. Recursion is impossible by
 *      construction: `swarm_dispatch` is never in any capability set.
 *   3. Nothing in here can reach another surface (desktop control, messaging,
 *      WhatsApp/Telegram). A swarm agent works on the open
 *      project; it does not drive the owner's machine or talk to their contacts.
 */

/** Coordination tools every agent has, regardless of capabilities. */
const ALWAYS: readonly string[] = ['swarm_note', 'swarm_read_doc', 'swarm_handoff']

const BY_CAPABILITY: Record<SwarmCapability, readonly string[]> = {
  read: ['read_file', 'list_dir', 'read_document'],
  search: ['search_files'],
  write: ['write_file', 'edit_file', 'edit_many'],
  shell: ['run_command'],
  web: ['parallel_web_search', 'web_extract'],
  // BrowserOS is the browser: open/close/inspect it with the engine tools; its
  // actual driving tools are the dynamically-registered mcp__browseros__* set.
  browser: ['browser_engine_start', 'browser_engine_stop', 'browser_engines'],
  docs: ['render_document', 'create_pdf', 'create_docx', 'whiteboard_draw', 'whiteboard_read']
}

/** Capabilities granted when a spec asks for none — strictly read-only. */
export const DEFAULT_CAPABILITIES: readonly SwarmCapability[] = ['read', 'search']

/**
 * Capabilities the swarm as a whole refuses to hand out, derived from the run's
 * options. A swarm started without `allowWrite` cannot grant `write` to ANY
 * agent, no matter what the orchestrator asks for — the run-level switch is the
 * ceiling, the per-agent grant only narrows it further.
 */
export function clampCapabilities(
  requested: readonly SwarmCapability[] | undefined,
  allow: { write: boolean; shell: boolean }
): SwarmCapability[] {
  const raw = (requested ?? []).filter(isSwarmCapability)
  const wanted = new Set<SwarmCapability>(raw.length > 0 ? raw : DEFAULT_CAPABILITIES)
  // Reading and searching are unconditional: an agent that cannot look at the
  // code it was asked about will invent an answer, which is the exact failure
  // mode this system exists to prevent.
  wanted.add('read')
  wanted.add('search')
  if (!allow.write) wanted.delete('write')
  if (!allow.shell) wanted.delete('shell')
  return [...wanted]
}

/**
 * Resolve capabilities to the concrete tool allowlist. Sorted so the value is
 * stable (it is persisted, diffed, and shown in the UI).
 */
export function resolveTools(capabilities: readonly SwarmCapability[]): string[] {
  const out = new Set<string>(ALWAYS)
  for (const cap of capabilities) for (const tool of BY_CAPABILITY[cap] ?? []) out.add(tool)
  return [...out].sort()
}

/**
 * True when `tool` is inside `allowed`. MCP tools are matched by their exact
 * namespaced name, so a server that appears mid-run cannot widen an agent that
 * was already dispatched.
 *
 * EXCEPT for the browser server, and the exception is the whole point of the
 * `browser` capability. BrowserOS's driving tools
 * (`mcp__browseros__snapshot`, `…_act`, `…_run`, …) only EXIST once
 * `browser_engine_start` has run — they are registered dynamically, after the
 * agent was dispatched. Matching them by exact name meant the allowlist could
 * never contain them, so a browser-capable subagent was shown the lifecycle
 * tools but NOT the browser itself: it would call `browser_engines`, be told
 * "MCP tools registered", and then correctly report that it could not drive
 * anything. Matching that one server by prefix lets the capability mean what it
 * says ("drive your own browser") the moment the tools appear.
 *
 * Scoped deliberately to `mcp__browseros__`: every OTHER MCP server stays
 * exact-match, so an unrelated server connecting mid-run still cannot widen an
 * agent that was already dispatched.
 */
const BROWSER_MCP_PREFIX = 'mcp__browseros__'

export function isToolAllowed(tool: string, allowed: readonly string[]): boolean {
  if (allowed.includes(tool)) return true
  if (tool.startsWith(BROWSER_MCP_PREFIX) && allowed.includes('browser_engine_start')) return true
  return false
}

/** Tools that mutate the project, for the "this agent can change your code" badge. */
export function isMutatingCapability(cap: SwarmCapability): boolean {
  return cap === 'write' || cap === 'shell'
}

/** Human label for a capability, used in prompts and the inspector. */
export const CAPABILITY_LABEL: Record<SwarmCapability, string> = {
  read: 'read files',
  search: 'search the codebase',
  write: 'create/edit files in your scope',
  shell: "run the project's own commands",
  web: 'search the web',
  browser: 'drive your own browser',
  docs: 'render documents/diagrams'
}

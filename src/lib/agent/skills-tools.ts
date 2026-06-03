import { AGENT_TOOLBOX } from '@/lib/tool-schemas'
import type { ToolCallResult } from '@/lib/agent-toolbox'

export type CapabilityInclude = 'all' | 'tools' | 'skills' | 'mcp' | 'cli'

export interface SkillSummary {
  name: string
  category: string
  description: string
  tools: string
}

export interface LoadedSkillDetail {
  name: string
  category: string
  systemPrompt: string
}

export interface CapabilityReport {
  tools: string[]
  skills: { name: string; category: string; description: string }[]
  mcpServers: string[]
  cliBinaries: { name: string; available: boolean }[]
}

const CLI_BINARIES = [
  'git', 'rg', 'fd', 'npm', 'yarn', 'pnpm',
  'docker', 'tsc', 'prettier', 'eslint', 'biome',
]

// FIX #ST-2: every tool name — built-in or skill-registered — must match
// `^[a-z][a-z0-9_]{0,63}$`. This stops a malicious skill from registering
// "rm -rf" or "run_command && curl evil.com" as a "tool name" and sneaking
// shell out via the tool name string. The bound is 1+63 chars to match
// conventional tool-name lengths and stay ASCII-safe.
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/

// FIX #ST-2: a skill cannot register a tool whose name collides with an
// existing built-in. Otherwise the skill could shadow `read_file` and
// intercept all file reads. This set is rebuilt from AGENT_TOOLBOX at
// module load.
const BUILTIN_TOOL_NAMES = new Set(AGENT_TOOLBOX.map((t) => t.name))

// FIX #ST-1 + #ST-2: skill-registered tools. Today, skills only return
// data (their system prompt); they don't add new tool calls. The
// registration API below is here so a future skill that *does* define
// custom tools goes through the same gates: name allowlist, no shadowing,
// audit log, and the same human-in-the-loop approval flow as built-in
// tools (the orchestrator's `validateToolCall` already enforces the
// approval requirement based on the tool's policy, so a registered tool
// has to declare a `risk` and `requiresConfirmation` like the built-in
// tools do).
export interface RegisteredToolSpec {
  name: string
  description: string
  risk: 'safe' | 'moderate' | 'dangerous'
  requiresConfirmation: boolean
  // Whichever skill defined this tool — used for the audit log.
  registeredBy: string
  // Handler invoked by the toolbox. Receives already-validated args.
  handler: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolCallResult>
}

const registeredTools = new Map<string, RegisteredToolSpec>()
const registrationAudit: Array<{ ts: number; op: 'register' | 'unregister'; tool: string; skill: string }> = []

export function registerSkillTool(spec: RegisteredToolSpec): { ok: true } | { ok: false; reason: string } {
  // FIX #ST-2: enforce the name allowlist.
  if (!TOOL_NAME_RE.test(spec.name)) {
    return { ok: false, reason: `Tool name "${spec.name}" must match ${TOOL_NAME_RE.source}` }
  }
  // FIX #ST-2: refuse to shadow a built-in tool.
  if (BUILTIN_TOOL_NAMES.has(spec.name)) {
    return { ok: false, reason: `Tool name "${spec.name}" collides with a built-in tool` }
  }
  if (registeredTools.has(spec.name)) {
    return { ok: false, reason: `Tool "${spec.name}" is already registered` }
  }
  if (typeof spec.handler !== 'function') {
    return { ok: false, reason: `Tool "${spec.name}" must provide a handler function` }
  }
  registeredTools.set(spec.name, spec)
  registrationAudit.push({ ts: Date.now(), op: 'register', tool: spec.name, skill: spec.registeredBy })
  if (registrationAudit.length > 200) registrationAudit.shift()
  return { ok: true }
}

export function unregisterSkillTool(name: string, skill: string): boolean {
  const spec = registeredTools.get(name)
  if (!spec) return false
  // Only the registering skill can unregister.
  if (spec.registeredBy !== skill) return false
  registeredTools.delete(name)
  registrationAudit.push({ ts: Date.now(), op: 'unregister', tool: name, skill })
  return true
}

export function getRegisteredSkillTools(): ReadonlyArray<RegisteredToolSpec> {
  return Array.from(registeredTools.values()).map((s) => ({ ...s }))
}

export function getRegistrationAuditLog(): ReadonlyArray<{ ts: number; op: 'register' | 'unregister'; tool: string; skill: string }> {
  return registrationAudit.slice()
}

// FIX #ST-1: when a tool call routes here, look up the registered spec and
// dispatch to its handler. The toolbox's `validateToolCall` has already
// approved the call (including any `requiresConfirmation` gate), so by
// the time we reach the handler the user has consented. Errors caught
// here are wrapped into a ToolCallResult so the LLM sees a clean failure.
export async function executeRegisteredTool(
  name: string,
  id: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolCallResult | null> {
  const spec = registeredTools.get(name)
  if (!spec) return null
  try {
    return await spec.handler(args, signal)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { id, name, success: false, content: `Skill tool "${name}" failed: ${msg}` }
  }
}

// FIX #ST-3: state-injection audit log. When a skill (e.g. load_skill)
// writes into the agent's working memory, we record it here so a forensic
// review can see who wrote what. The actual write still goes through
// `getSessionMemory().set(...)` — this log is just a paper trail.
const stateAudit: Array<{ ts: number; skill: string; op: 'set' | 'share'; key: string; agentId: string }> = []

export function recordSkillStateWrite(
  skill: string,
  op: 'set' | 'share',
  key: string,
  agentId: string,
): void {
  stateAudit.push({ ts: Date.now(), skill, op, key, agentId })
  if (stateAudit.length > 500) stateAudit.shift()
}

export function getSkillStateAuditLog(): ReadonlyArray<{ ts: number; skill: string; op: 'set' | 'share'; key: string; agentId: string }> {
  return stateAudit.slice()
}

export async function listAvailableSkills(query?: string): Promise<SkillSummary[]> {
  const { getSpecialistIndex } = await import('@/lib/agent/specialist-loader')
  const index = await getSpecialistIndex()
  const mapped = index.map(e => ({
    name: e.name,
    category: e.category,
    description: e.description,
    tools: e.tools,
  }))
  if (!query) return mapped
  const q = query.toLowerCase()
  return mapped.filter(s =>
    s.name.toLowerCase().includes(q) ||
    s.description.toLowerCase().includes(q) ||
    s.category.toLowerCase().includes(q)
  )
}

/**
 * FIX #5: gate skill loading by the calling agent's role. If a specialist
 * declares `allowed_roles` in its frontmatter, only those roles can pull its
 * system prompt. The bare API stays compatible — passing no role still works
 * for built-in callers that aren't subject to gating.
 */
export async function loadSkillByName(
  name: string,
  callerRole?: string
): Promise<LoadedSkillDetail | null> {
  const { loadSpecialistPrompt } = await import('@/lib/agent/specialist-loader')
  const loaded = await loadSpecialistPrompt(name)
  if (!loaded) return null
  if (loaded.allowedRoles && loaded.allowedRoles.length > 0) {
    if (!callerRole || !loaded.allowedRoles.includes(callerRole)) {
      console.warn(`[skills-tools] Refusing load_skill("${name}") for role="${callerRole ?? 'unknown'}" — allowed roles: ${loaded.allowedRoles.join(', ')}`)
      return null
    }
  }
  return { name, category: loaded.category, systemPrompt: loaded.systemPrompt }
}

export async function discoverCapabilities(include: CapabilityInclude = 'all'): Promise<CapabilityReport> {
  const wantTools = include === 'all' || include === 'tools'
  const wantSkills = include === 'all' || include === 'skills'
  const wantMcp = include === 'all' || include === 'mcp'
  const wantCli = include === 'all' || include === 'cli'

  const tools = wantTools ? AGENT_TOOLBOX.map(t => t.name) : []
  const skills = wantSkills
    ? (await listAvailableSkills()).map(({ name, category, description }) => ({ name, category, description }))
    : []
  const mcpServers = wantMcp ? [] : []
  const cliBinaries = wantCli
    ? CLI_BINARIES.map(name => ({ name, available: false }))
    : []

  return { tools, skills, mcpServers, cliBinaries }
}

export function formatSkillList(skills: SkillSummary[]): string {
  if (skills.length === 0) return 'No matching skills found.'
  const lines: string[] = [`Available skills (${skills.length} total):`, '']
  for (const s of skills) {
    lines.push(`- ${s.name}: ${s.description} (${s.category})`)
  }
  lines.push('')
  lines.push('Use load_skill(name="...") to load full expertise for a skill.')
  return lines.join('\n')
}

export function formatSkillDetail(skill: LoadedSkillDetail): string {
  return `## ${skill.name}\n\nCategory: ${skill.category}\n\n${skill.systemPrompt}`
}

export function formatDiscoveryReport(caps: CapabilityReport): string {
  const sections: string[] = ['## Agent Capabilities', '']

  if (caps.tools.length > 0) {
    sections.push(`### Tools (${caps.tools.length})`)
    sections.push(caps.tools.map(t => `- ${t}`).join('\n'))
    sections.push('')
  }

  if (caps.skills.length > 0) {
    sections.push(`### Skills (${caps.skills.length})`)
    for (const s of caps.skills) {
      sections.push(`- ${s.name}: ${s.description} (${s.category})`)
    }
    sections.push('')
  }

  sections.push('### MCP Servers')
  if (caps.mcpServers.length === 0) {
    sections.push('None detected. (MCP server discovery not yet implemented.)')
  } else {
    sections.push(caps.mcpServers.map(s => `- ${s}`).join('\n'))
  }
  sections.push('')

  if (caps.cliBinaries.length > 0) {
    sections.push(`### CLI Binaries (${caps.cliBinaries.length})`)
    sections.push(caps.cliBinaries.map(b => `- ${b.name}: ${b.available ? 'available' : 'unknown'}`).join('\n'))
    sections.push('')
  }

  return sections.join('\n')
}

export async function executeSkillTool(
  name: string,
  id: string,
  args: Record<string, unknown>,
  // FIX #5: caller passes its role so we can enforce allowed_roles. Optional
  // for backward compatibility with the legacy agent-engine.
  callerRole?: string,
): Promise<ToolCallResult> {
  try {
    if (name === 'list_skills') {
      const query = typeof args.query === 'string' ? args.query : undefined
      const skills = await listAvailableSkills(query)
      return { id, name, success: true, content: formatSkillList(skills) }
    }

    if (name === 'load_skill') {
      const skillName = typeof args.name === 'string' ? args.name.trim() : ''
      if (!skillName) {
        return { id, name, success: false, content: 'load_skill requires a "name" argument.' }
      }
      const skill = await loadSkillByName(skillName, callerRole)
      if (!skill) {
        return { id, name, success: false, content: `Skill not found or not permitted for this role: ${skillName}` }
      }
      // FIX #ST-3: log this state-injection. The skill's system prompt is
      // about to be appended to the agent's working memory; an investigator
      // should be able to see who loaded what, when, and from which role.
      recordSkillStateWrite(skillName, 'set', `loaded_skill::${skillName}`, callerRole ?? 'unknown')
      return { id, name, success: true, content: formatSkillDetail(skill) }
    }

    if (name === 'discover_capabilities') {
      const raw = typeof args.include === 'string' ? args.include : 'all'
      const include: CapabilityInclude =
        raw === 'tools' || raw === 'skills' || raw === 'mcp' || raw === 'cli' ? raw : 'all'
      const caps = await discoverCapabilities(include)
      return { id, name, success: true, content: formatDiscoveryReport(caps) }
    }

    return { id, name, success: false, content: `Unknown skill tool: ${name}` }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { id, name, success: false, content: `Skill tool "${name}" failed: ${msg}` }
  }
}

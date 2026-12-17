import type { Tool, ToolDefinition } from '../types'
import type { ToolResult } from '../../contracts'

/**
 * Lazy tool-group disclosure — the token lever that matters.
 *
 * WHY: the full tool catalog (built-ins + MCP) is ~20k+ tokens of JSON schema,
 * and it was re-sent on EVERY ReAct step. That single fact dominated the
 * per-turn context (far more than the system prompt or memory). Most turns use a
 * handful of tools, so shipping all ~60–130 of them every step is pure waste.
 *
 * FIX: keep a small CORE set always available (files, shell, search, web,
 * memory-recall, planning, skills discovery, cross-agent messaging, and the
 * channel send tools), and put the heavy, situational capabilities behind LAZY
 * GROUPS the agent activates on demand with the `load_tools` meta-tool. Once a
 * group is activated for a conversation it stays active for that conversation.
 *
 * This is the same progressive-disclosure idea the skills system already uses:
 * advertise the menu cheaply, load the detail only when it is actually needed.
 *
 * SAFE BY DEFAULT: {@link toolGroupOf} returns a lazy group ONLY for KNOWN heavy
 * patterns; every unrecognized tool is treated as CORE and therefore always
 * offered. A mis-tag can never make a core tool silently vanish — the failure
 * direction is "kept", never "lost".
 */

/** The lazy group ids, in the order the `load_tools` menu presents them. */
export type LazyGroupId =
  | 'browser'
  | 'computer'
  | 'video'
  | 'documents'
  | 'team'
  | 'memory'
  | 'extras'
  | 'skills'
  | 'mcp'

/**
 * The lazy groups, in menu order.
 *  • `label`   — a few words naming what the group is FOR; the system prompt lists
 *                every group by id + label (generated from here, so it cannot drift);
 *  • `summary` — the one-line `load_tools` menu entry: what it holds and how to start
 *                it. Kept short on purpose — the menu ships in the core catalog on
 *                every step, and the group's own tools carry the details once loaded.
 */
export const LAZY_GROUPS: ReadonlyArray<{ id: LazyGroupId; label: string; summary: string }> = [
  { id: 'browser', label: 'web pages behind JS or a login', summary: 'BrowserOS with the owner\u2019s real Chrome logins — browser_engine_start, then mcp__browseros__*' },
  { id: 'computer', label: 'desktop apps', summary: 'native desktop control in the background (Cua Driver) — computer_use_start, then mcp__cua-driver__*' },
  { id: 'video', label: 'Remotion renders', summary: 'Remotion motion-graphics renders — remotion_start, then mcp__remotion-studio__*' },
  { id: 'documents', label: 'PDF/DOCX, whiteboard, artifacts', summary: 'create/read PDF and DOCX, the whiteboard, shared artifacts' },
  { id: 'team', label: 'subagent teams', summary: 'spawn_subagents, launch_collaborative_team, check/message/resume/stop_subagents, set_team_budget, model pickers' },
  { id: 'memory', label: 'memory library curation', summary: 'create_book, add_chapter, supersede_fact, open/review/resolve_branch, restructure_chapter' },
  { id: 'extras', label: 'scheduling, speech, calls, issue reports', summary: 'schedule_wake, report_issue, transcribe_audio, synthesize_speech, request_human_voice_call, verify_knowledge' },
  { id: 'skills', label: 'skill marketplace', summary: 'install NEW skills — search_skill_marketplace, install_marketplace_skill, discover_skill_repos, install_skill_repo' },
  { id: 'mcp', label: 'MCP servers', summary: 'configured MCP server tools, and discover/inspect/install_mcp_server' }
]

const LAZY_GROUP_IDS: ReadonlySet<string> = new Set(LAZY_GROUPS.map((g) => g.id))

/** Explicit membership for lazy tools that are NOT identified by a name prefix. */
const DOCUMENTS_TOOLS: ReadonlySet<string> = new Set([
  'create_pdf',
  'create_docx',
  'read_document',
  'open_file',
  'write_artifact',
  'read_artifact',
  'list_artifacts',
  'whiteboard_draw',
  'whiteboard_read'
])

/**
 * MCP capability-discovery tools. Grouped with `mcp` rather than left always-on:
 * they are three tools with long descriptions that matter only when the agent has
 * hit a genuine capability gap, so making them lazy keeps the per-turn catalog
 * cost at zero for every other turn. The system prompt tells the agent to
 * `load_tools(["mcp"])` at exactly that moment, so they stay reachable.
 *
 * They do NOT match the `mcp__` prefix rule below (that one is for a server's own
 * namespaced tools), which is why they need naming here.
 */
const MCP_DISCOVERY_TOOLS: ReadonlySet<string> = new Set([
  'discover_mcp_servers',
  'inspect_mcp_server',
  'install_mcp_server',
  'register_mcp_server'
])

/**
 * Skill GROWTH tools — acquiring a NEW playbook, as opposed to using an installed
 * one.
 *
 * Lazy for the same reason as {@link MCP_DISCOVERY_TOOLS}: four tools with long
 * descriptions (~500 tokens of schema) that matter only at the moment the agent
 * has established a genuine skill gap. Shipping them on every ReAct step of every
 * turn taxed the whole session to pay for a rare escalation.
 *
 * `find_skills` and `load_skill` deliberately stay CORE — they are the everyday
 * path over the library the agent already has, and are consulted before most
 * non-trivial work. Only the ACQUISITION half is deferred, and the system prompt
 * names `load_tools(groups:["skills"])` at exactly the point the agent needs it.
 */
const SKILL_GROWTH_TOOLS: ReadonlySet<string> = new Set([
  'search_skill_marketplace',
  'install_marketplace_skill',
  'discover_skill_repos',
  'install_skill_repo'
])

/**
 * Subagent & Collaborative Team orchestration controls — separated from `extras`
 * so Collaborative Mode activates ONLY team orchestration while keeping the
 * thin-orchestrator tool catalog lean (never dumping scheduling/speech/call tools).
 */
const TEAM_TOOLS: ReadonlySet<string> = new Set([
  'spawn_subagents',
  'launch_collaborative_team',
  'list_subagent_models',
  'set_subagent_model',
  'check_subagents',
  'message_subagents',
  'resume_subagents',
  'stop_subagents',
  'set_team_budget',
  'team_approve_declaration',
  'team_reject_declaration'
])

/**
 * Structural Memory Library librarian tools. Everyday recall and filing
 * (`search_memory`, `read_memory_book`, `remember_fact`, `update_notes`,
 * `get_source`, `search_knowledge`) remain CORE; structural book/chapter/branch
 * edits load on demand so they do not tax every ReAct step across all workspaces
 * and subagents.
 */
const MEMORY_ADMIN_TOOLS: ReadonlySet<string> = new Set([
  'create_book',
  'add_chapter',
  'supersede_fact',
  'open_branch',
  'review_branches',
  'resolve_branch',
  'restructure_chapter',
  'publish_shared_note'
])

/**
 * `extras` — situational tools, lazy so they cost nothing on the steps that do not
 * use them. Includes scheduling, issue reports, knowledge verification/graph hops,
 * local audio transcription/synthesis, and owner voice-call escalation.
 */
const EXTRAS_TOOLS: ReadonlySet<string> = new Set([
  'report_issue',
  'schedule_wake',
  'restart_codexa',
  'verify_knowledge',
  'knowledge_neighbors',
  'transcribe_audio',
  'synthesize_speech',
  'request_human_voice_call'
])

/**
 * The lazy group a tool belongs to, or `null` when the tool is CORE (always
 * offered). Prefix-matched groups first (the big, unmistakable families), then
 * the explicit name sets. Unknown ⇒ CORE.
 *
 * MCP DOMAIN selectors (`mcp:<server>` / `mcp:<server>:<domain>`) are NOT groups
 * returned here — `toolGroupOf('mcp__x__y')` stays `'mcp'` so every existing
 * caller (idle-expiry, menus, counts) keeps working. Domain narrowing happens in
 * {@link toolVisibleForGroups} via the `partitioned` set the caller passes.
 */
export function toolGroupOf(name: string): LazyGroupId | null {
  // BrowserOS's own MCP tools are BROWSER tools — group them with the built-in
  // browser so activating 'browser' surfaces BOTH engines at once and the agent
  // picks one. Checked before the generic mcp__ rule.
  if (name.startsWith('mcp__browseros__')) return 'browser'
  // Cua Driver's own MCP tools are COMPUTER-control tools — group them with the
  // lifecycle tools so `load_tools(["computer"])` surfaces both.
  if (name.startsWith('mcp__cua-driver__')) return 'computer'
  // Remotion Studio's own MCP tools are VIDEO tools — group them with the
  // remotion_* lifecycle tools so `load_tools(["video"])` surfaces both at once.
  // Checked before the generic mcp__ rule.
  if (name.startsWith('mcp__remotion-studio__')) return 'video'
  if (name.startsWith('mcp__')) return 'mcp'
  // Covers browser_* AND the engine lifecycle tools (browser_engine_start/stop,
  // browser_engines) — all one capability the agent loads once.
  if (name.startsWith('browser_')) return 'browser'
  if (name === 'browser_engines') return 'browser'
  if (name.startsWith('computer_use_')) return 'computer'
  if (name.startsWith('remotion_')) return 'video'
  if (MCP_DISCOVERY_TOOLS.has(name)) return 'mcp'
  if (DOCUMENTS_TOOLS.has(name)) return 'documents'
  if (TEAM_TOOLS.has(name)) return 'team'
  if (MEMORY_ADMIN_TOOLS.has(name)) return 'memory'
  if (EXTRAS_TOOLS.has(name)) return 'extras'
  if (SKILL_GROWTH_TOOLS.has(name)) return 'skills'
  return null
}

/** True when the tool is always offered (not behind a lazy group). */
export function isCoreTool(name: string): boolean {
  // `load_tools` itself is core — it is how every other group is reached.
  return name === LOAD_TOOLS_NAME || toolGroupOf(name) === null
}

/**
 * Tools that are CORE on one specific workspace although they sit in a lazy group
 * everywhere else.
 *
 * WhatsApp: the whatsapp MCP read tools (`mcp__whatsapp__*` — search the chat,
 * look a contact up, get older messages) ground EVERY WhatsApp turn. Behind the
 * lazy `mcp` group the model never saw them: the prompt taught them by name, the
 * schemas were absent, and the agent concluded it had no way to look anything
 * up. On the assistant workspace they stay lazy (rarely needed there).
 */
export function isWorkspaceCoreTool(name: string, workspace: string | undefined): boolean {
  if (workspace === 'whatsapp') return name.startsWith('mcp__whatsapp__')
  return false
}

/**
 * MCP server id → the lazy group that IS that engine.
 *
 * The ids are written out here (rather than imported from the engine modules)
 * for the same reason the name prefixes above are: this module is imported by
 * the tool registry and the orchestrator, and the engines import the registry —
 * an import back would close the cycle. The ids are the same constants the
 * engines pass to `mcp.connect` (`cua-driver`, `browseros`, `remotion-studio`).
 */
const ENGINE_GROUP_SERVERS: ReadonlyMap<string, LazyGroupId> = new Map([
  ['cua-driver', 'computer'],
  ['browseros', 'browser'],
  ['remotion-studio', 'video']
])

/**
 * Engine MCP servers, by their sanitized id segment (see {@link mcpServerSegment}).
 * Code Mode never puts these behind the tool index: they load through their own
 * lazy groups (`browser` / `computer` / `video`) exactly as today, so the agent
 * can start the driver/browser/studio and drive it without a `find_mcp_tools`
 * round-trip. Shared with the Code Mode index renderer, which omits them.
 */
export const ENGINE_MCP_SERVERS: ReadonlySet<string> = new Set(ENGINE_GROUP_SERVERS.keys())

/**
 * Whether a tool definition should be offered this turn, given the set of lazy
 * groups activated for the conversation.
 *
 * `activeGroups === undefined` means "no gating" (the full catalog). It is
 * kept ONLY for catalog ENUMERATION — callers that need the whole registered
 * catalog to derive something else from it (the live capability manifest in
 * `TaskSupervisor.promptFor`, the Code Mode tool index) — and for tests.
 * NO production run offers tools with `undefined` anymore: the Orchestrator's
 * `activeGroupsFor` always returns an explicit set (CORE-only baseline, the
 * live-main set, or the voice defaults, unioned with whatever the conversation
 * activated), so `undefined` can never again silently flood a run's catalog.
 *
 * `partitioned` names the MCP servers whose tools load BY DOMAIN (see
 * `MCP_DOMAIN_PARTITION_THRESHOLD`): for those servers a blanket `mcp` does NOT
 * admit their tools — only `mcp:<server>` (the whole server) or
 * `mcp:<server>:<domain>` (one domain) does. Servers outside the set keep the
 * legacy behavior (`mcp` admits all their tools). Non-MCP tools are unaffected.
 */
export function toolVisibleForGroups(
  name: string,
  activeGroups: ReadonlySet<string> | undefined,
  workspace?: string,
  partitioned?: ReadonlySet<string>
): boolean {
  if (activeGroups === undefined) return true
  if (isWorkspaceCoreTool(name, workspace)) return true
  const mcpSel = mcpSelectorOf(name)
  // SINGLE-TOOL selector (`mcp:<server>:<domain>:<tool>`, Code Mode): loads
  // EXACTLY this one tool's schema — never the whole domain or server. Checked
  // BEFORE the partitioned/engine rules below, so it also admits an engine
  // tool (e.g. one cua-driver action) without its whole group, and a tool on a
  // partitioned server without its whole domain. Comparison is case-insensitive:
  // `normalizeGroups` lowercases selectors while registered tool names keep
  // their server-supplied case. A blanket `mcp` never satisfies this check —
  // that is the whole point of the single-tool form.
  if (mcpSel) {
    const single = mcpSingleToolOf(name)
    if (single) {
      const want = `mcp:${single.server}:${single.domain}:${single.tool}`.toLowerCase()
      for (const g of activeGroups) {
        if (g.toLowerCase() === want) return true
      }
    }
  }
  const group = toolGroupOf(name)
  // A PARTITIONED server's tools are admitted ONLY by an explicit server or
  // domain selector — blanket `mcp` never floods them. Without a partition set
  // (legacy callers: subagents, tests, ToolRegistry without inventory) the old
  // blanket-`mcp` behavior applies so nothing silently vanishes.
  if (mcpSel && partitioned && partitioned.has(mcpSel.server)) {
    // …EXCEPT for an ENGINE server's own group. The partition exists so a big
    // GENERIC server cannot flood the catalog; but the driver/browser/video
    // groups exist precisely to surface one engine's tools, and the group
    // summary, the tool description, the system prompt and the app's own
    // "unknown tool" recovery all promise that they arrive together.
    //
    // WITHOUT this exemption the flow breaks exactly when the agent follows
    // it: Cua Driver crossed the partition threshold (36 tools), so
    // `load_tools(["computer"])` showed the three lifecycle tools and HID the
    // driving tools behind `mcp:cua-driver` — the agent could start the
    // driver and then not see a single one of its tools.
    const engineGroup = ENGINE_GROUP_SERVERS.get(mcpSel.server)
    if (engineGroup && group === engineGroup) return activeGroups.has(engineGroup)
    return (
      activeGroups.has(`mcp:${mcpSel.server}`) ||
      activeGroups.has(`mcp:${mcpSel.server}:${mcpSel.domain}`)
    )
  }
  return group === null || activeGroups.has(group)
}

/**
 * Google Workspace (`workspace-mcp`) service names — the values its `--tools`
 * flag accepts. v2 names tools VERB-first (`search_gmail_messages`,
 * `create_calendar`), so the legacy "prefix before the first underscore" rule
 * yields ~25 verb buckets (`get`, `manage`, `list`…) instead of services.
 * Matching the service as a whole token / token-segment first recovers the real
 * partition (`gmail`, `drive`, …); anything without one keeps the prefix rule.
 *
 * SINGULAR ≠ PLURAL: several services also appear in tool names in singular
 * form (`modify_sheet_values`, `get_page_thumbnail`), so the matcher covers
 * those aliases too and maps them back to the canonical `--tools` name
 * (`sheet` → `sheets`, `slide` → `slides`, `doc` → `docs`, `form` → `forms`,
 * `task` → `tasks`, `contact` → `contacts`, `event` → `calendar`).
 * The canonical name is what the domain index prints AND what `mcp:<server>:`
 * selectors accept — one vocabulary on both sides, or gating and inventory
 * disagree about what a domain names.
 *
 * Shared by `mcpSelectorOf` (visibility gating) and `McpService.mcpToolDomain`
 * (inventory) so both agree — two domain rules would admit in one place what the
 * other names differently. The shared `start_google_auth` helper matches no
 * service and falls through on purpose: it is one tool the owner runs once, not
 * a domain worth loading.
 */
export const WORKSPACE_SERVICE_DOMAINS: ReadonlyArray<string> = [
  'gmail', 'drive', 'calendar', 'docs', 'sheets', 'chat',
  'forms', 'slides', 'tasks', 'contacts', 'search', 'appscript'
]

/**
 * Singular/token aliases mapped to their canonical `--tools` service name.
 * Checked only when no canonical name matched, and only as whole `_`-separated
 * tokens (so `task` matches `manage_task` but never `multitask_x`).
 */
const WORKSPACE_SERVICE_ALIASES: Readonly<Record<string, string>> = {
  sheet: 'sheets',
  slide: 'slides',
  doc: 'docs',
  form: 'forms',
  task: 'tasks',
  contact: 'contacts',
  event: 'calendar',
  events: 'calendar',
  spreadsheet: 'sheets',
  presentation: 'slides',
  message: 'chat',
  space: 'chat',
  script: 'appscript',
  deployment: 'appscript',
  trigger: 'appscript'
}

/**
 * The Workspace service a server-local tool name belongs to, or undefined when
 * it carries no service token. Pure — exported for McpService + tests.
 */
export function serviceDomainOf(serverLocalName: string): string | undefined {
  const raw = (serverLocalName ?? '').trim().toLowerCase()
  if (!raw) return undefined
  for (const svc of WORKSPACE_SERVICE_DOMAINS) {
    if (raw === svc || raw.startsWith(`${svc}_`) || raw.endsWith(`_${svc}`) || raw.includes(`_${svc}_`)) {
      return svc
    }
  }
  for (const token of raw.split('_')) {
    const hit = WORKSPACE_SERVICE_ALIASES[token]
    if (hit) return hit
  }
  return undefined
}

/**
 * Parse a namespaced MCP tool name into its server + domain selectors.
 * Returns undefined for non-MCP names. The server id here is the SANITIZED
 * prefix segment (dots → underscores); callers comparing against live server
 * ids must sanitize the same way (see `mcpServerIdForSelector` in McpService).
 * The domain prefers a Workspace service token (`serviceDomainOf`) and falls
 * back to the prefix-before-underscore rule — the same order
 * `McpService.mcpToolDomain` uses, so gating and inventory agree.
 */
export function mcpSelectorOf(name: string): { server: string; domain: string } | undefined {
  const m = /^mcp__([^_](?:[^_]|_(?!_))*)__(.+)$/.exec(name)
  if (!m) return undefined
  const tool = m[2] as string
  const domain = serviceDomainOf(tool) ?? prefixDomainOf(tool)
  return { server: m[1] as string, domain }
}

/**
 * Parse a namespaced MCP tool name into server + domain + server-local tool
 * name. Returns undefined for non-MCP names. The `tool` is the name the
 * single-tool `load_tools` selector (`mcp:<server>:<domain>:<tool>`) addresses —
 * the same segment `mcpSelectorOf` parses the server/domain from, so the
 * selector and the gate can never disagree about which tool it names.
 */
export function mcpSingleToolOf(name: string): { server: string; domain: string; tool: string } | undefined {
  const sel = mcpSelectorOf(name)
  if (!sel) return undefined
  const prefix = `mcp__${sel.server}__`
  if (!name.startsWith(prefix)) return undefined
  return { ...sel, tool: name.slice(prefix.length) }
}

/** Server-local tool name of a namespaced MCP tool (`mcp__<server>__<tool>`), or undefined. */
export function mcpToolLocalName(name: string): string | undefined {
  return mcpSingleToolOf(name)?.tool
}

/** Legacy rule: the prefix before the first underscore, lowercased. */
function prefixDomainOf(tool: string): string {
  const us = tool.indexOf('_')
  return (us <= 0 ? 'general' : tool.slice(0, us) || 'general').toLowerCase()
}

/**
 * Segment of a namespaced MCP tool for the SERVER id — the same rule the tool
 * registry uses to namespace (`mcp__<segment>__<tool>`). Everything that can be
 * compared against a `mcp:<server>` selector MUST pass through this, or a raw
 * record id with dots/spaces never matches the tool name parsed by
 * {@link mcpSelectorOf}.
 */
export function mcpServerSegment(id: string): string {
  return (id ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase()
}

/**
 * Every `mcp:<server>` (and `mcp:<server>:<domain>`) selector implied by a tool
 * catalog — used to widen the `load_tools` enum so the agent may actually ask
 * for the MCP servers it can see. Sorted, unique, bounded. Whole-server
 * selectors sort before domain selectors so a caller truncating the list keeps
 * the coarsest (most useful) entries.
 */
export const MAX_MCP_SELECTORS = 64

export function collectMcpSelectors(toolNames: Iterable<string>): string[] {
  const servers = new Set<string>()
  const selectors = new Set<string>()
  for (const name of toolNames) {
    const sel = mcpSelectorOf(name)
    if (!sel) continue
    // Dedicated engine servers (cua-driver, browseros, remotion-studio) already
    // belong to the `computer`, `browser`, and `video` groups — duplicating them
    // here inflated `load_tools`'s enum and description on every single core step.
    if (ENGINE_GROUP_SERVERS.has(sel.server)) continue
    servers.add(sel.server)
    selectors.add(`mcp:${sel.server}`)
    selectors.add(`mcp:${sel.server}:${sel.domain}`)
  }
  const whole = [...servers].sort().map((s) => `mcp:${s}`)
  const domains = [...selectors]
    .filter((s) => s.split(':').length === 3)
    .sort()
  return [...whole, ...domains].slice(0, MAX_MCP_SELECTORS)
}

/**
 * Normalize a caller-supplied list into the set of KNOWN lazy group ids PLUS
 * MCP selectors (`mcp:<server>` / `mcp:<server>:<domain>` /
 * `mcp:<server>:<domain>:<tool>` — the last is Code Mode's single-tool load,
 * which admits exactly one tool's schema). Unknown strings are dropped, so a
 * typo'd group can never widen the catalog.
 */
export function normalizeGroups(input: unknown): Array<LazyGroupId | string> {
  const raw = Array.isArray(input) ? input : typeof input === 'string' ? [input] : []
  const seen = new Set<LazyGroupId | string>()
  for (const g of raw) {
    const s = String(g).trim().toLowerCase()
    if (LAZY_GROUP_IDS.has(s)) seen.add(s)
    else if (/^mcp:[a-z0-9_-]+(?::[a-z0-9-]+(?::[a-z0-9_-]+)?)?$/.test(s)) seen.add(s)
  }
  return [...seen]
}

export const LOAD_TOOLS_NAME = 'load_tools'

/** The lazy groups that have at least one tool among `toolNames` (menu order). */
export function groupsPresent(toolNames: Iterable<string>): LazyGroupId[] {
  const present = new Set<LazyGroupId>()
  for (const name of toolNames) {
    const g = toolGroupOf(name)
    if (g) present.add(g)
  }
  return LAZY_GROUPS.map((g) => g.id).filter((id) => present.has(id))
}

/** The `load_tools` description for a menu of `groups` (all groups by default). */
function loadToolsDescription(groups: readonly LazyGroupId[]): string {
  const menu = LAZY_GROUPS.filter((g) => groups.includes(g.id))
    .map((g) => `• ${g.id} — ${g.summary}`)
    .join('\n')
  return (
    'Activate tool groups for this conversation. Core tools (files, shell, search, web, memory, planning, ' +
    'skills, messaging) are always present; these load on demand and appear on your next step:\n' +
    menu +
    '\nA single MCP tool can also be loaded on its own with "mcp:<server>:<domain>:<tool>" ' +
    '(see find_mcp_tools for the exact selector) — it loads ONLY that tool, never the whole server.'
  )
}

/** A compact menu line for one MCP selector (whole-server or domain). */
function mcpSelectorMenuLine(selector: string): string {
  const parts = selector.split(':')
  const server = parts[1] ?? ''
  const domain = parts[2]
  return domain ? `• ${selector} (${server}/${domain})` : `• ${selector} (all ${server})`
}

/** Max MCP selector lines rendered inline in the `load_tools` description. */
export const MAX_MCP_DESC_LINES = 15
/** Max total characters allowed for the inline MCP selector menu in `load_tools`. */
export const MAX_MCP_DESC_CHARS = 1_200

/** Render a bounded, token-safe MCP selector menu for `load_tools`. */
function formatMcpSelectorMenu(selectors: readonly string[]): string {
  if (selectors.length === 0) return ''
  const header = '\nConfigured MCP servers (select with "mcp:<server>" or one domain):\n'
  const rendered: string[] = []
  let chars = header.length
  for (const sel of selectors) {
    if (rendered.length >= MAX_MCP_DESC_LINES) break
    const line = mcpSelectorMenuLine(sel)
    const nextChars = chars + line.length + 1
    if (rendered.length > 0 && nextChars > MAX_MCP_DESC_CHARS) break
    rendered.push(line)
    chars = nextChars
  }
  const omitted = selectors.length - rendered.length
  if (omitted > 0) {
    rendered.push(`… and ${omitted} more MCP selector(s) — use find_mcp_tools to discover`)
  }
  return header + rendered.join('\n')
}

/**
 * The `load_tools` definition for ONE workspace's turn: the menu and the enum list
 * only the groups that actually hold tools there. The static definition lists every
 * group, so a workspace was offered groups that load nothing for it (and paid for
 * their menu lines on every step). Built by the Orchestrator per turn.
 *
 * `mcpSelectors` widens the enum/menu with the `mcp:<server>[:<domain>]` selectors
 * the workspace's catalog actually contains.
 */
export function loadToolsDefinitionFor(groups: readonly LazyGroupId[], mcpSelectors: readonly string[] = []): ToolDefinition {
  const selectors = [...new Set(mcpSelectors.filter((s) => /^mcp:[a-z0-9_-]+(?::[a-z0-9-]+)?$/.test(s)))].slice(0, MAX_MCP_SELECTORS)
  return {
    type: 'function',
    function: {
      name: LOAD_TOOLS_NAME,
      description: loadToolsDescription(groups) + formatMcpSelectorMenu(selectors),
      parameters: loadToolsSchema(groups, selectors)
    }
  }
}

function loadToolsSchema(groups: readonly LazyGroupId[], mcpSelectors: readonly string[] = []): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      groups: {
        type: 'array',
        items: { type: 'string', enum: [...groups, ...mcpSelectors] },
        description: 'Group ids to activate, e.g. ["browser"]; "mcp:<server>" or "mcp:<server>:<domain>" for one MCP server; "mcp:<server>:<domain>:<tool>" loads exactly ONE tool (find its selector with find_mcp_tools).'
      }
    },
    required: ['groups']
  }
}
/**
 * The smallest working tool set: read/write/inspect files, search, run a command,
 * and reach everything else through `load_tools`.
 *
 * Offered ONLY when the model's window is too small to afford even the core set
 * (see `needsMinimalTools`). The core set is ~3.4k tokens of JSON schema, which on
 * an 8K window competes directly with the conversation; this set is ~1.6k.
 *
 * Chosen as the set an agent cannot do useful work without — every other
 * capability is reachable in one `load_tools` call, so this constrains cost, not
 * ability. `load_tools` is included for exactly that reason: without it the small
 * window would be a hard capability ceiling instead of a lazy-loading trade.
 */
export const MINIMAL_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'search_files',
  'run_command',
  LOAD_TOOLS_NAME
])

/**
 * The `load_tools` meta-tool. In the main agent the Orchestrator INTERCEPTS this
 * call (it owns the per-conversation active-group state), so this `run` is only
 * a fallback for contexts without interception — it reports the groups as
 * already available there rather than activating anything. Team members are
 * ordinary gated runs (CORE-only at start, widened via `load_tools` through
 * the Orchestrator like a typed turn), NOT full-catalog runs: activating a
 * group for a member is real, never a no-op.
 */
export function createToolLoaderTools(): Tool[] {
  const all = LAZY_GROUPS.map((g) => g.id)
  const menu = LAZY_GROUPS.map((g) => `• ${g.id} — ${g.summary}`).join('\n')
  const load: Tool = {
    name: LOAD_TOOLS_NAME,
    description: loadToolsDescription(all),
    workspaces: 'all',
    destructive: false,
    parallelSafe: true,
    inputSchema: loadToolsSchema(all),
    run: async (input): Promise<ToolResult> => {
      const groups = normalizeGroups((input as { groups?: unknown }).groups)
      if (groups.length === 0) {
        return { text: `No known group named. Available groups:\n${menu}`, isError: true }
      }
      return { text: `Tool group(s) already available here: ${groups.join(', ')}.` }
    }
  }
  return [load]
}

/** Tool name off a definition (mirrors the Orchestrator helper). */
export function defName(d: ToolDefinition): string {
  return d.function?.name ?? ''
}

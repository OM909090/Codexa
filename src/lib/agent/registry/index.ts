/**
 * Tool Registry — Central registry with parameter validation, sandboxing,
 * Anthropic format export, category grouping, and permission gating.
 *
 * Spec Sections 3 + 5: ToolRegistry must validate input schemas,
 * sandbox dangerous calls, cache cacheable results, and export
 * tools in Anthropic's tool_use format (input_schema key).
 */

import { AGENT_TOOLBOX, type AgentTool, type ToolCallResult } from '@/lib/agent-toolbox'

export type ToolPermission = 'read' | 'write' | 'execute' | 'delete'
export type ToolRisk = 'safe' | 'moderate' | 'dangerous'

export interface ToolPolicy {
  toolName: string
  permissions: ToolPermission[]
  risk: ToolRisk
  requiresConfirmation: boolean
  rateLimit?: { maxPerMinute: number; maxPerSession: number }
  allowedPaths?: string[]
  blockedPaths?: string[]
  blockedCommands?: string[]
}

export interface ToolDefinition {
  name: string
  description: string
  category: string
  permissions: ToolPermission[]
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  source: 'builtin' | 'mcp' | 'extension'
  timeout: number
  cacheable: boolean
}

// ── Policy Configuration ──

const toolPolicies: ToolPolicy[] = [
  { toolName: 'read_file', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'list_directory', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'get_file_info', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'search_codebase', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'find_files', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'count_lines', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'analyze_ast', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'code_complexity', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'dependency_analysis', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'git_status', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'git_diff', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'git_log', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'git_blame', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'find_dead_code', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'web_fetch', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'check_browser_setup', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'screenshot', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'navigate_to', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'click_at', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'type_at', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'write_file', permissions: ['write'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'edit_file', permissions: ['write'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'create_file', permissions: ['write'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'format_code', permissions: ['write'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'lint_code', permissions: ['read', 'write'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'git_branch', permissions: ['write'], risk: 'moderate', requiresConfirmation: true },
  { toolName: 'git_commit', permissions: ['write'], risk: 'moderate', requiresConfirmation: true },
  { toolName: 'git_add', permissions: ['write'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'git_stash', permissions: ['write'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'git_push', permissions: ['write'], risk: 'dangerous', requiresConfirmation: true },
  { toolName: 'git_pull', permissions: ['write'], risk: 'moderate', requiresConfirmation: true },
  { toolName: 'run_tests', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'build_project', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'run_script', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'install_deps', permissions: ['execute', 'write'], risk: 'moderate', requiresConfirmation: true },
  { toolName: 'type_check', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'delete_file', permissions: ['delete'], risk: 'dangerous', requiresConfirmation: true },
  { toolName: 'run_command', permissions: ['execute'], risk: 'dangerous', requiresConfirmation: true },

  // Browser control — autonomous (no per-action confirmation) for low latency.
  // These act inside a sandboxed headless/embedded browser, not the host OS.
  { toolName: 'browser_vision_control', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'double_click_at', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'right_click_at', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'drag_at', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'press_key', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'scroll_at', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'navigate_back', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'read_page', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'click_text', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'click_selector', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'type_in_selector', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'get_dom_summary', permissions: ['read'], risk: 'safe', requiresConfirmation: false },

  // Desktop (host OS) control — higher risk since it drives the real mouse/keyboard/screen.
  // Reads (screen_capture, get_window_list) are safe. Writes/execute require confirmation.
  { toolName: 'screen_capture', permissions: ['read'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'get_window_list', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'focus_window', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'mouse_move', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'scroll', permissions: ['execute'], risk: 'moderate', requiresConfirmation: false },
  { toolName: 'desktop_click', permissions: ['execute'], risk: 'dangerous', requiresConfirmation: true },
  { toolName: 'desktop_type', permissions: ['execute'], risk: 'dangerous', requiresConfirmation: true },
  { toolName: 'mouse_drag', permissions: ['execute'], risk: 'dangerous', requiresConfirmation: true },
  { toolName: 'key_press', permissions: ['execute'], risk: 'dangerous', requiresConfirmation: true },
  { toolName: 'type_text', permissions: ['execute'], risk: 'dangerous', requiresConfirmation: true },

  // System/control flow
  { toolName: 'wait_seconds', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'finished', permissions: ['read'], risk: 'safe', requiresConfirmation: false },

  // Skills & capability discovery
  { toolName: 'list_skills', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'load_skill', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
  { toolName: 'discover_capabilities', permissions: ['read'], risk: 'safe', requiresConfirmation: false },
]

const usageCounts: Record<string, { minute: number; session: number }> = {}

// Reset minute counters
if (typeof setInterval !== 'undefined') {
  setInterval(() => {
    for (const key of Object.keys(usageCounts)) {
      usageCounts[key].minute = 0
    }
  }, 60000)
}

function usageKey(toolName: string, sessionId?: string): string {
  return sessionId ? `${sessionId}:${toolName}` : toolName
}

export function getToolPolicy(toolName: string): ToolPolicy | undefined {
  return toolPolicies.find(p => p.toolName === toolName)
}

export function getToolDefinitions(): AgentTool[] {
  return AGENT_TOOLBOX.map(t => ({ ...t }))
}

export function getToolByName(name: string): AgentTool | undefined {
  const tool = AGENT_TOOLBOX.find(t => t.name === name)
  return tool ? { ...tool } : undefined
}

export function getAllToolNames(): string[] {
  return [...AGENT_TOOLBOX.map(t => t.name)]
}

export function getToolsByCategory(): Record<string, AgentTool[]> {
  const cats: Record<string, AgentTool[]> = {}
  for (const tool of AGENT_TOOLBOX) {
    const cat = tool.category
    if (!cats[cat]) cats[cat] = []
    cats[cat].push({ ...tool })
  }
  return cats
}

// ── Validation ───────────────────────────────────────────────────────────

export interface ToolCallRequest {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export function validateToolCall(
  tool: ToolCallRequest,
  sessionId?: string,
  // FIX #2: the caller (subagent/orchestrator) can pass its allowed/forbidden
  // tool lists so we enforce them centrally rather than letting them be purely
  // decorative. Names not in `allowed` (when provided) or present in
  // `forbidden` are hard-rejected before any policy/parameter checks run.
  agentAllowlist?: { allowed?: string[]; forbidden?: string[] },
): { allowed: boolean; reason?: string; requiresConfirmation?: boolean; risk?: ToolRisk; toolName?: string } {
  // FIX #2: enforce per-agent allow/forbid lists.
  if (agentAllowlist) {
    if (agentAllowlist.forbidden && agentAllowlist.forbidden.includes(tool.name)) {
      return { allowed: false, reason: `Tool "${tool.name}" is in the agent's forbidden list` }
    }
    if (agentAllowlist.allowed && agentAllowlist.allowed.length > 0 && !agentAllowlist.allowed.includes(tool.name)) {
      return { allowed: false, reason: `Tool "${tool.name}" is not in the agent's allowed list` }
    }
  }

  const policy = getToolPolicy(tool.name)
  if (!policy) return { allowed: false, reason: `Unknown tool: ${tool.name}` }

  // Rate limiting
  if (policy.rateLimit) {
    const key = usageKey(tool.name, sessionId)
    if (!usageCounts[key]) usageCounts[key] = { minute: 0, session: 0 }
    const counts = usageCounts[key]
    if (counts.minute >= (policy.rateLimit.maxPerMinute || Infinity)) {
      return { allowed: false, reason: `Rate limit exceeded for ${tool.name}` }
    }
    if (counts.session >= (policy.rateLimit.maxPerSession || Infinity)) {
      return { allowed: false, reason: `Session limit exceeded for ${tool.name}` }
    }
  }

  // Confirmation required — signal caller to prompt user
  if (policy.requiresConfirmation) {
    return { allowed: true, requiresConfirmation: true, risk: policy.risk, toolName: tool.name }
  }

  // Path allow/block lists
  if (policy.allowedPaths?.length || policy.blockedPaths?.length) {
    const path = (tool.arguments.path as string) || ''
    if (policy.blockedPaths?.some(b => path.startsWith(b))) {
      return { allowed: false, reason: `Path "${path}" is blocked` }
    }
    if (policy.allowedPaths?.length && !policy.allowedPaths.some(a => path.startsWith(a))) {
      return { allowed: false, reason: `Path "${path}" not in allowed list` }
    }
  }

  // Parameter validation — check required fields exist
  const toolDef = getToolByName(tool.name)
  if (toolDef && toolDef.input_schema?.type === 'object') {
    const schema = toolDef.input_schema as { required?: string[]; properties?: Record<string, { type: string }> }
    if (schema.required) {
      for (const req of schema.required) {
        if (!(req in tool.arguments)) {
          return { allowed: false, reason: `Missing required parameter "${req}" for tool "${tool.name}"` }
        }
      }
    }
    // Type check parameters
    if (schema.properties) {
      for (const [key, value] of Object.entries(tool.arguments)) {
        const prop = schema.properties[key]
        if (!prop) continue
        if (prop.type === 'string' && typeof value !== 'string') {
          return { allowed: false, reason: `Parameter "${key}" must be a string` }
        }
        if (prop.type === 'number' && typeof value !== 'number') {
          return { allowed: false, reason: `Parameter "${key}" must be a number` }
        }
        if (prop.type === 'boolean' && typeof value !== 'boolean') {
          return { allowed: false, reason: `Parameter "${key}" must be a boolean` }
        }
      }
    }
  }

  return { allowed: true }
}

export function recordToolUsage(toolName: string, sessionId?: string): void {
  const key = usageKey(toolName, sessionId)
  if (!usageCounts[key]) usageCounts[key] = { minute: 0, session: 0 }
  usageCounts[key].minute++
  usageCounts[key].session++
}

export function validateToolResult(tool: ToolCallRequest, result: ToolCallResult): ToolCallResult {
  if (!result.id || !result.name) {
    return { ...result, success: false, content: `Malformed tool result for ${tool.name}` }
  }
  return result
}

// ── Anthropic Format Export (CRITICAL for tool_use) ─────────────────────

export interface AnthropicToolDef {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

/**
 * Export all tools or a filtered subset in the format Anthropic's API expects.
 * This is THE format the LLM sees — names, descriptions, input_schemas.
 */
export function toAnthropicFormat(names?: string[]): AnthropicToolDef[] {
  const tools = names
    ? AGENT_TOOLBOX.filter(t => names.includes(t.name))
    : AGENT_TOOLBOX

  return tools.map(t => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }))
}

// ── OpenAI/Groq/DeepSeek Format Export ──────────────────────────────────

export interface OpenAIToolDef {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export function toOpenAIFormat(names?: string[]): OpenAIToolDef[] {
  const tools = names
    ? AGENT_TOOLBOX.filter(t => names.includes(t.name))
    : AGENT_TOOLBOX

  return tools.map(t => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }))
}

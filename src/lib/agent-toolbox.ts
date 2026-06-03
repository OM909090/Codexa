/**
 * Antigravity Agent Toolbox — Tool detection, execution, and system prompt building.
 *
 * Tool schema definitions live in ./tool-schemas.ts for modularity.
 */

export { AGENT_TOOLBOX, type AgentTool } from '@/lib/tool-schemas'
import { AGENT_TOOLBOX } from '@/lib/tool-schemas'

export interface ToolCallRequest {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface ToolCallResult {
  id: string
  name: string
  success: boolean
  content: string
  metadata?: Record<string, unknown>
}

// ═══════════════════════════════════════════════════════════════
// ON-DEMAND TOOL INJECTION — browser/desktop tools are excluded
// from the default set and injected only when the task requires them.
// ═══════════════════════════════════════════════════════════════

const _browserToolNames = new Set<string>()
const _desktopToolNames = new Set<string>()

export type TaskType = 'coding' | 'browser' | 'desktop' | 'mixed'

const BROWSER_PATTERNS = [
  /\bgo\s+to\s+(a\s+)?(website|url|page|site)\b/i,
  /\bopen\s+(a\s+)?(website|url|page|browser|tab)\b/i,
  /\bbrowse\b/i,
  /\bsearch\s+online\b/i,
  /\bsearch\s+(the\s+)?(web|internet|google)\b/i,
  /\blook\s+up\b/i,
  /\bfetch\s+(a\s+)?(page|site|url|website)\b/i,
  /\bscrape\b/i,
  /\bnavigate\s+to\b/i,
  /\bclick\s+(on\s+)?(a\s+)?(button|link|tab|menu|icon)\s+(in|on)\s+(the\s+)?(browser|page|site|web)/i,
  /\bfill\s+(out|in)\s+(a\s+)?(form|field)/i,
  /\bsubmit\s+(a\s+)?(form|the\s+form)/i,
  /\btake\s+(a\s+)?screenshot\s+of\s+(the\s+)?(browser|page|site|web)/i,
  /\bcheck\s+(if\s+)?(a\s+)?(website|page|site|url)\b/i,
  /\bwhat('s| is)\s+on\s+(the\s+)?(page|site|website)/i,
  /\bhttps?:\/\/[^\s]+/i,
  /\bwww\.[^\s]+/i,
  /\b(browser|chrome|chromium|firefox|safari|edge)\b/i,
  /\bviewport\b/i,
  /\bweb\s+page\b/i,
  /\blog\s+(in|out|into|out\s+of)\s+(to\s+)?(a\s+)?(site|website|app|application)/i,
]

const DESKTOP_PATTERNS = [
  /\bclick\s+on\s+(the\s+)?(desktop|screen|window|app|application|icon|menu|dock|taskbar|panel)/i,
  /\bopen\s+(an?\s+)?(app|application|program|terminal|editor|file\s+manager|settings)/i,
  /\bclose\s+(the\s+)?(app|application|window|program)/i,
  /\btake\s+(a\s+)?screenshot\s+of\s+(the\s+)?(screen|desktop|monitor|display)/i,
  /\bscreen\s*shot\b/i,
  /\bscreen\s*capture\b/i,
  /\bmove\s+(the\s+)?mouse\b/i,
  /\bdrag\s+(the\s+)?(window|file|icon|item)/i,
  /\bpress\s+(a\s+)?key\b/i,
  /\bkeyboard\s+shortcut\b/i,
  /\btype\s+(in|into|on)\s+(the\s+)?(terminal|editor|app|application|window|desktop)/i,
  /\bscroll\s+(the\s+)?(window|page|app|application|desktop)/i,
  /\b(focus|switch\s+to|activate)\s+(the\s+)?(window|app|application|terminal|editor)/i,
  /\blist\s+(open\s+)?windows\b/i,
  /\bresize\s+(the\s+)?window\b/i,
  /\bminimize\b|\bmaximize\b/i,
  /\bdesktop\b/i,
  /\bOS\s+(level|app|application)\b/i,
  /\bnative\s+(app|application)\b/i,
]

export function classifyTask(message: string): TaskType {
  const wantsBrowser = BROWSER_PATTERNS.some(p => p.test(message))
  const wantsDesktop = DESKTOP_PATTERNS.some(p => p.test(message))
  if (wantsBrowser && wantsDesktop) return 'mixed'
  if (wantsBrowser) return 'browser'
  if (wantsDesktop) return 'desktop'
  return 'coding'
}

export function getToolsForTask(message: string, baseTools: Set<string>): string[] {
  const taskType = classifyTask(message)
  const tools = new Set(baseTools)

  if (taskType === 'browser' || taskType === 'mixed') {
    for (const t of _browserToolNames) tools.add(t)
    tools.add('check_browser_setup')
  }
  if (taskType === 'desktop' || taskType === 'mixed') {
    for (const t of _desktopToolNames) tools.add(t)
    tools.add('check_desktop_setup')
  }

  return [...tools]
}

// ═══════════════════════════════════════════════════════════════
// TOOL DETECTION — check what's available on the system
// ═══════════════════════════════════════════════════════════════

export async function detectAvailableTools(): Promise<Set<string>> {
  const available = new Set<string>()

  // Always-available tools (implemented in Rust backend or pure code)
  // NOTE: browser and desktop tools are excluded — they are injected on-demand
  // by getToolsForTask() based on task classification.
  for (const tool of ['read_file', 'write_file', 'edit_file', 'create_file', 'delete_file',
    'get_file_info', 'list_directory', 'search_codebase', 'find_files', 'run_command',
    'git_status', 'git_diff', 'git_log', 'git_blame', 'git_branch', 'git_commit',
    'git_add', 'git_stash', 'git_push', 'git_pull',
    'run_tests', 'build_project', 'run_script', 'install_deps',
    'code_complexity', 'find_dead_code', 'count_lines', 'web_fetch',
    'wait_seconds', 'finished',
    'list_skills', 'load_skill', 'discover_capabilities']) {
    available.add(tool)
  }

  // Browser tools — check availability but do NOT add to default set.
  // They are injected on-demand by getToolsForTask().
  let browserAvailable = false
  try {
    const { browserCheckSetup } = await import('./agent/browser-control')
    const setup = await browserCheckSetup()
    if (setup.available) {
      browserAvailable = true
    }
  } catch {
    // Browser check failed
  }
  if (browserAvailable) {
    for (const tool of ['browser_vision_control', 'screenshot', 'click_at', 'double_click_at', 'right_click_at',
      'drag_at', 'type_at', 'press_key', 'scroll_at', 'navigate_to', 'navigate_back', 'read_page',
      'click_text', 'click_selector', 'type_in_selector', 'get_dom_summary',
      'check_browser_setup']) {
      // Store in a side-channel so getToolsForTask can include them
      _browserToolNames.add(tool)
    }
  }

  // Desktop tools — always physically available on the host OS but excluded
  // from the default set. Injected on-demand by getToolsForTask().
  for (const tool of ['screen_capture', 'desktop_click', 'desktop_type',
    'mouse_move', 'mouse_drag', 'key_press', 'type_text', 'scroll',
    'get_window_list', 'focus_window', 'check_desktop_setup']) {
    _desktopToolNames.add(tool)
  }

  // CLI-dependent tools — check if the binary exists
  const cliChecks: [string, string][] = [
    ['git', 'git'],
    ['rg', 'rg (ripgrep)'],
    ['fd', 'fd (fd-find)'],
    ['tree-sitter', 'tree-sitter'],
    ['tokei', 'tokei'],
    ['prettier', 'prettier'],
    ['eslint', 'eslint'],
    ['biome', 'biome'],
    ['ruff', 'ruff'],
    ['shellcheck', 'shellcheck'],
    ['tsc', 'tsc (TypeScript)'],
    ['clippy', 'cargo-clippy'],
    ['golangci-lint', 'golangci-lint'],
    ['mypy', 'mypy'],
    ['black', 'black'],
    ['gofmt', 'gofmt'],
    ['rustfmt', 'rustfmt'],
    ['bat', 'bat'],
    ['delta', 'delta'],
    ['fzf', 'fzf'],
    ['jq', 'jq'],
    ['xh', 'xh/httpie'],
    ['watchexec', 'watchexec'],
  ]

  for (const [bin] of cliChecks) {
    try {
      const exists = await checkCommandExists(bin)
      if (exists) available.add(bin)
    } catch { /* skip */ }
  }

  // Package managers
  for (const pm of ['npm', 'yarn', 'pnpm', 'pip', 'pip3', 'cargo', 'go', 'make']) {
    try {
      const exists = await checkCommandExists(pm)
      if (exists) available.add(pm)
    } catch { /* skip */ }
  }

  // Map detected CLI binaries → their tools. A tool's `requires` array is an
  // OR-list of alternative backends (e.g. lint_code works with eslint OR biome
  // OR ruff). If ANY required binary was detected, the tool is available. This
  // is what surfaces lint_code/format_code/type_check/ast_parse to the model —
  // previously they were always filtered out of the system prompt.
  for (const tool of AGENT_TOOLBOX) {
    if (tool.requires?.length && tool.requires.some(bin => available.has(bin))) {
      available.add(tool.name)
    }
  }

  return available
}

async function checkCommandExists(cmd: string): Promise<boolean> {
  if (!/^[a-zA-Z0-9_-]+$/.test(cmd)) return false
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const result = await invoke<string>('execute_agent_tool', {
      name: 'run_command',
      arguments: { command: `command -v ${cmd} > /dev/null 2>&1 && echo "found" || echo "not_found"`, timeout: 3 },
    })
    return result.includes('found')
  } catch {
    return false
  }
}

// ═══════════════════════════════════════════════════════════════
// TOOL EXECUTION
// ═══════════════════════════════════════════════════════════════

// FIX #TB-5: tiny LRU idempotency cache. A retry of the same tool call (same
// name + args) returns the cached result instead of re-running. Keys are
// stable JSON of (name, args); values expire after IDEMPOTENCY_TTL_MS and
// the cache is capped at IDEMPOTENCY_MAX_ENTRIES to bound memory.
const IDEMPOTENCY_MAX_ENTRIES = 256
const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000 // 5 minutes

interface CacheEntry {
  result: ToolCallResult
  expiresAt: number
}

const idempotencyCache = new Map<string, CacheEntry>()

function cacheKey(name: string, args: Record<string, unknown>): string {
  try {
    const keys = Object.keys(args).sort()
    const stable: Record<string, unknown> = {}
    for (const k of keys) stable[k] = args[k]
    return `${name}::${JSON.stringify(stable)}`
  } catch {
    return `${name}::[unserializable]`
  }
}

function cacheGet(key: string): ToolCallResult | null {
  const entry = idempotencyCache.get(key)
  if (!entry) return null
  if (entry.expiresAt < Date.now()) {
    idempotencyCache.delete(key)
    return null
  }
  return entry.result
}

function cachePut(key: string, result: ToolCallResult): void {
  if (idempotencyCache.size >= IDEMPOTENCY_MAX_ENTRIES) {
    // drop oldest
    const first = idempotencyCache.keys().next().value
    if (first) idempotencyCache.delete(first)
  }
  idempotencyCache.set(key, { result, expiresAt: Date.now() + IDEMPOTENCY_TTL_MS })
}

// FIX #TB-2: simple safe-to-print sanitiser for the `tool="..."` attribute
// in our `<tool_result>` wrapper. We never want a malicious tool name or
// payload to break out of the wrapper tag. The same sanitiser is used in
// subagent.ts for the `<untrusted_tool_output>` tag.
function escapeForTag(s: string): string {
  return String(s).replace(/[<>"&]/g, '').slice(0, 80)
}

// FIX #TB-3: per-tool argument validation. We don't have Zod as a runtime
// dependency, so we hand-roll a minimal type checker against the
// `input_schema` declared in `AGENT_TOOLBOX`. This catches the obvious
// wrong-type cases (string passed where number was required, missing
// required fields) before we cross the Tauri bridge and produce a
// friendly error. Schema fields: `required: string[]`,
// `properties: Record<string, { type: string }>`.
export function validateToolArgs(
  name: string,
  args: Record<string, unknown>,
): { ok: true } | { ok: false; reason: string } {
  const def = AGENT_TOOLBOX.find((t) => t.name === name)
  if (!def) return { ok: false, reason: `Unknown tool: ${name}` }
  const schema = def.input_schema as {
    required?: string[]
    properties?: Record<string, { type: string; enum?: string[] }>
  }
  if (schema.required) {
    for (const req of schema.required) {
      if (!(req in args)) {
        return { ok: false, reason: `Missing required argument "${req}" for tool "${name}"` }
      }
    }
  }
  if (schema.properties) {
    for (const [k, v] of Object.entries(args)) {
      const prop = schema.properties[k]
      if (!prop) continue
      if (prop.type === 'string' && typeof v !== 'string') {
        return { ok: false, reason: `Argument "${k}" must be a string` }
      }
      if (prop.type === 'number' && typeof v !== 'number') {
        return { ok: false, reason: `Argument "${k}" must be a number` }
      }
      if (prop.type === 'boolean' && typeof v !== 'boolean') {
        return { ok: false, reason: `Argument "${k}" must be a boolean` }
      }
      if (prop.enum && !prop.enum.includes(String(v))) {
        return { ok: false, reason: `Argument "${k}" must be one of: ${prop.enum.join(', ')}` }
      }
    }
  }
  return { ok: true }
}

// FIX #TB-1: per-call execution context. The legacy signature was
// `executeTool(name, id, args, signal?)`. We keep that positional form for
// backward compatibility (subagent.ts and agent-engine.ts both call it
// this way) and ADD an optional 5th `options` arg for new context-aware
// features: `allowedTools` is the agent's allowlist, `agentId` identifies
// the caller (for audit log + cache key namespacing), `wrapResult` toggles
// the `<tool_result tool="...">` wrapper, `timeoutMs` overrides the default
// 60s, `cacheable` opts out of the idempotency cache.
export interface ExecuteToolOptions {
  allowedTools?: string[]
  agentId?: string
  wrapResult?: boolean
  timeoutMs?: number
  cacheable?: boolean
}

export async function executeTool(
  name: string,
  id: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  options?: ExecuteToolOptions,
): Promise<ToolCallResult> {
  // FIX #TB-3: argument validation. We run this before any caching or
  // dispatch so a bad call short-circuits with a clean error.
  const validation = validateToolArgs(name, args)
  if (!validation.ok) {
    return { id, name, success: false, content: `Argument validation failed: ${validation.reason}` }
  }

  // FIX #TB-1: per-agent allowlist enforcement. The toolbox is the single
  // chokepoint for tool execution, so it is the right place to enforce
  // the agent's allowlist even if the caller (subagent orchestrator) forgot
  // to do it themselves. The subagent already passes `allowedTools` through
  // `validateToolCall` in the registry, but defence in depth: refuse here too.
  if (options?.allowedTools && options.allowedTools.length > 0 && !options.allowedTools.includes(name)) {
    return {
      id,
      name,
      success: false,
      content: `Tool "${name}" is not in the calling agent's allowed list`,
    }
  }

  // FIX #TB-5: idempotency cache lookup. The signature is name + stable
  // JSON of args; an `id` collision is fine because we use the response
  // shape, not the call id, to detect duplicates. We namespace the cache
  // by `agentId` so a coder and a reviewer calling `read_file` on the
  // same path don't share state.
  const cacheNamespace = options?.agentId ?? '*'
  const fullKey = `${cacheNamespace}::${cacheKey(name, args)}`
  if (options?.cacheable !== false) {
    const hit = cacheGet(fullKey)
    if (hit) {
      // FIX #TB-5: mark the cached return so the UI / caller can show
      // "served from idempotency cache" if it cares.
      return { ...hit, metadata: { ...(hit.metadata ?? {}), fromCache: true } }
    }
  }

  // FIX #TB-4: per-tool timeout, default 60s, overridable per call.
  const timeoutMs = options?.timeoutMs ?? 60000

  return new Promise<ToolCallResult>((resolve, reject) => {
    const timeoutId = setTimeout(
      () => reject(new Error(`Tool "${name}" timed out after ${timeoutMs / 1000}s`)),
      timeoutMs,
    )

    const done = () => clearTimeout(timeoutId)

    if (signal?.aborted) {
      clearTimeout(timeoutId)
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }

    const onAbort = () => {
      clearTimeout(timeoutId)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const exec = async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        const result = await invoke<ToolCallResult>('execute_agent_tool', { name, arguments: args })
        // If Rust returned "Unknown tool", try the local TypeScript handler instead
        if (!result.success && result.content.startsWith('Unknown tool:')) {
          try {
            const localResult = await executeToolLocally(name, id, args)
            done()
            signal?.removeEventListener('abort', onAbort)
            const finalResult = maybeWrap(localResult, name, !!options?.wrapResult)
            cachePutIfCacheable(fullKey, finalResult, options)
            resolve(finalResult)
            return
          } catch { /* fall through to reject below */ }
        }
        done()
        signal?.removeEventListener('abort', onAbort)
        const finalResult = maybeWrap(result, name, !!options?.wrapResult)
        cachePutIfCacheable(fullKey, finalResult, options)
        resolve(finalResult)
      } catch {
        try {
          const localResult = await executeToolLocally(name, id, args)
          done()
          signal?.removeEventListener('abort', onAbort)
          const finalResult = maybeWrap(localResult, name, !!options?.wrapResult)
          cachePutIfCacheable(fullKey, finalResult, options)
          resolve(finalResult)
        } catch (localErr) {
          done()
          signal?.removeEventListener('abort', onAbort)
          reject(localErr)
        }
      }
    }
    exec()
  })
}

// FIX #TB-2: wrap a successful result in `<tool_result tool="...">` markers
// so the LLM cannot confuse tool output with user/system instructions.
// Failed results are returned unwrapped — the error text is short, machine-
// formed, and the model already treats `is_error: true` as data.
function maybeWrap(result: ToolCallResult, name: string, wrap: boolean): ToolCallResult {
  if (!wrap) return result
  if (!result.success) return result
  return {
    ...result,
    content: `<tool_result tool="${escapeForTag(name)}">\n${result.content}\n</tool_result>`,
  }
}

function cachePutIfCacheable(
  key: string,
  result: ToolCallResult,
  options?: ExecuteToolOptions,
): void {
  if (options?.cacheable === false) return
  // Don't cache failures — the next retry might succeed.
  if (!result.success) return
  cachePut(key, result)
}

async function executeToolLocally(
  name: string,
  id: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  // Try direct Tauri commands for tools that have individual command registrations
  try {
    const { invoke } = await import('@tauri-apps/api/core')

    switch (name) {
      case 'read_file': {
        const content = await invoke<string>('read_file', { path: args.path as string })
        return { id, name, success: true, content }
      }
      case 'write_file': {
        await invoke('write_file', { path: args.path as string, content: args.content as string })
        return { id, name, success: true, content: `Written: ${args.path}` }
      }
      case 'create_file': {
        await invoke('create_file', { path: args.path as string })
        return { id, name, success: true, content: `Created: ${args.path}` }
      }
      case 'delete_file': {
        await invoke('delete_file_or_dir', { path: args.path as string })
        return { id, name, success: true, content: `Deleted: ${args.path}` }
      }
      case 'list_directory': {
        const entries = await invoke('read_dir', { path: args.path as string || '.' })
        return { id, name, success: true, content: formatDirEntries(entries as Record<string, unknown>[]) }
      }
      case 'get_file_info': {
        const info = await invoke<Record<string, unknown>>('get_file_info', { path: args.path as string })
        return { id, name, success: true, content: `Path: ${info.path}\nType: ${info.type}${info.children ? '\n' + formatDirEntries([info]) : ''}` }
      }
      case 'search_codebase': {
        const results = await invoke<Record<string, unknown>[]>('search_files', {
          directory: (args.directory as string) || '.',
          pattern: args.pattern as string,
        })
        const lines = results.slice(0, 30).map((r: Record<string, unknown>) => `${String(r.file)}:${r.line}: ${String(r.content).trim()}`)
        return { id, name, success: true, content: `Found ${results.length} matches:\n${lines.join('\n')}` }
      }
      case 'run_command': {
        const output = await invoke<string>('exec_terminal_command', {
          id: `tool-${crypto.randomUUID()}`,
          command: args.command as string,
          cwd: (args.cwd as string) || '.',
        })
        return { id, name, success: true, content: output || '(no output)' }
      }
      case 'git_status': {
        const output = await invoke<string>('exec_terminal_command', { id: `tool-${crypto.randomUUID()}`, command: 'git status --short 2>&1', cwd: '.' })
        return { id, name, success: true, content: output || 'Clean working tree' }
      }
      case 'git_diff': {
        const output = await invoke<string>('exec_terminal_command', { id: `tool-${crypto.randomUUID()}`, command: 'git diff 2>&1', cwd: '.' })
        return { id, name, success: true, content: output || 'No changes' }
      }
      case 'git_log': {
        const rawCount = Number(args.max_count) || 10
        const count = Math.max(1, Math.min(Math.floor(rawCount), 1000))
        const output = await invoke<string>('exec_terminal_command', { id: `tool-${crypto.randomUUID()}`, command: `git log --oneline -${count} 2>&1`, cwd: '.' })
        return { id, name, success: true, content: output || 'No commits' }
      }
      case 'web_fetch': {
        // The primary, SSRF-guarded path is the Rust `web_fetch` tool. We deliberately
        // do NOT do a raw browser fetch() here — that would bypass the backend's
        // private-IP/DNS-rebind protections. If we reached this fallback, the backend
        // is unavailable, so surface a clear error instead of an unguarded request.
        return { id, name, success: false, content: `web_fetch requires the Tauri backend (SSRF-guarded). URL not fetched: ${args.url}` }
      }
      case 'check_browser_setup': {
        // This tool is handled by the Rust backend via execute_agent_tool
        // but we add a frontend fallback that does a quick check
        try {
          const { browserCheckSetup } = await import('./agent/browser-control')
          const setup = await browserCheckSetup()
          return {
            id, name, success: setup.available,
            content: setup.message + '\n\nChecked:\n' + setup.checked.join('\n'),
            metadata: { available: setup.available, path: setup.path, mode: setup.mode }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Browser check failed'
          return { id, name, success: false, content: `Browser setup check failed: ${msg}` }
        }
      }
      case 'browser_vision_control': {
        const { parseSingleAction, executeAction, ActionParseError } = await import('./agent/action-parser')
        const { executeWithVision, startVisionStream, takeVisionScreenshot } = await import('./agent/vision-control')
        const actionStr = args.action as string
        const thought = args.thought as string | undefined

        // Start vision stream (auto-launches browser and switches right panel)
        try {
          await startVisionStream()
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Browser launch failed'
          return { id, name, success: false, content: `Cannot start browser: ${msg}\nInstall Chromium: sudo apt install chromium-browser` }
        }

        // FIX (audit #9): fail fast with a clear error if the model emits
        // multiple actions in a single vision call. Previously the driver
        // silently used `actions[0]` and dropped the rest.
        let action
        try {
          action = parseSingleAction(actionStr)
        } catch (err) {
          const msg = err instanceof ActionParseError
            ? err.message
            : err instanceof Error ? err.message : 'Unknown parse error'
          return { id, name, success: false, content: `Failed to parse action: ${msg}` }
        }

        // Get coordinates if available (parser may store as 'point' or 'start_box')
        const point = (action.inputs.point || action.inputs.start_box) as { raw?: { x: number; y: number }; normalized?: { x: number; y: number } } | undefined
        let coords: { x: number; y: number } | undefined
        if (point?.normalized) {
          try {
            const { invoke } = await import('@tauri-apps/api/core')
            const [w, h] = await invoke<[number, number]>('browser_get_screen_size')
            coords = { x: Math.round(point.normalized.x * w), y: Math.round(point.normalized.y * h) }
          } catch {
            coords = point?.raw ? { x: point.raw.x, y: point.raw.y } : undefined
          }
        } else if (point?.raw) {
          coords = { x: point.raw.x, y: point.raw.y }
        }

        // Execute with vision visualization (records in both vision store and agent store)
        try {
          await executeWithVision(
            action.type,
            async () => { await executeAction(action) },
            thought || action.thought || undefined,
            actionStr,
            coords
          )
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Action failed'
          return { id, name, success: false, content: `Browser action failed: ${msg}` }
        }

        // Take final screenshot
        await takeVisionScreenshot()

        return { id, name, success: true, content: `Executed: ${action.type}` }
      }
      case 'screenshot': {
        const { browserScreenshot } = await import('./agent/browser-control')
        const { takeVisionScreenshot, startVisionStream } = await import('./agent/vision-control')
        try {
          await startVisionStream()
          const screenshot = await browserScreenshot()
          await takeVisionScreenshot()
          return { id, name, success: true, content: `[base64 PNG screenshot, ${screenshot.length} chars]`, metadata: { screenshot } }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Screenshot failed'
          if (msg.includes('not found') || msg.includes('Failed to launch')) {
            return { id, name, success: false, content: `Browser not available: ${msg}\nInstall Chromium: sudo apt install chromium-browser` }
          }
          throw err
        }
      }
      case 'click_at': {
        const { browserClick } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'click',
          async () => { await browserClick(args.x as number, args.y as number) },
          `Click at (${args.x}, ${args.y})`,
          `click_at(x=${args.x}, y=${args.y})`,
          { x: args.x as number, y: args.y as number }
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Clicked at (${args.x}, ${args.y})` }
      }
      case 'double_click_at': {
        const { browserDoubleClick } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'double_click',
          async () => { await browserDoubleClick(args.x as number, args.y as number) },
          `Double click at (${args.x}, ${args.y})`,
          `double_click_at(x=${args.x}, y=${args.y})`,
          { x: args.x as number, y: args.y as number }
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Double clicked at (${args.x}, ${args.y})` }
      }
      case 'right_click_at': {
        const { browserRightClick } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'right_click',
          async () => { await browserRightClick(args.x as number, args.y as number) },
          `Right click at (${args.x}, ${args.y})`,
          `right_click_at(x=${args.x}, y=${args.y})`,
          { x: args.x as number, y: args.y as number }
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Right clicked at (${args.x}, ${args.y})` }
      }
      case 'drag_at': {
        const { browserDrag } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'drag',
          async () => { await browserDrag(args.x1 as number, args.y1 as number, args.x2 as number, args.y2 as number) },
          `Drag from (${args.x1}, ${args.y1}) to (${args.x2}, ${args.y2})`,
          `drag_at(x1=${args.x1}, y1=${args.y1}, x2=${args.x2}, y2=${args.y2})`,
          { x: args.x1 as number, y: args.y1 as number }
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Dragged from (${args.x1}, ${args.y1}) to (${args.x2}, ${args.y2})` }
      }
      case 'type_at': {
        const { browserTypeText } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'type',
          async () => { await browserTypeText(args.text as string) },
          `Type: ${(args.text as string).substring(0, 50)}`,
          `type_at(text="${(args.text as string).substring(0, 30)}...")`
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Typed: ${(args.text as string).substring(0, 50)}` }
      }
      case 'press_key': {
        const { browserHotkey } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'hotkey',
          async () => { await browserHotkey(args.keys as string) },
          `Press key: ${args.keys}`,
          `press_key(keys="${args.keys}")`
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Pressed: ${args.keys}` }
      }
      case 'scroll_at': {
        const { browserScroll } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'scroll',
          async () => { await browserScroll(args.x as number, args.y as number, args.direction as string) },
          `Scroll ${args.direction} at (${args.x}, ${args.y})`,
          `scroll_at(x=${args.x}, y=${args.y}, direction="${args.direction}")`,
          { x: args.x as number, y: args.y as number }
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Scrolled ${args.direction} at (${args.x}, ${args.y})` }
      }
      case 'navigate_to': {
        const { navigateWithVision, startVisionStream } = await import('./agent/vision-control')
        try {
          await startVisionStream()
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Browser launch failed'
          return { id, name, success: false, content: `Cannot start browser: ${msg}\nInstall Chromium: sudo apt install chromium-browser` }
        }
        await navigateWithVision(args.url as string)
        return { id, name, success: true, content: `Navigated to ${args.url}` }
      }
      case 'navigate_back': {
        const { browserBack } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'navigate_back',
          async () => { await browserBack() },
          'Navigate back',
          'navigate_back()'
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: 'Navigated back' }
      }
      case 'read_page': {
        const { browserReadText } = await import('./agent/browser-control')
        const text = await browserReadText()
        return { id, name, success: true, content: text }
      }
      case 'click_text': {
        const { browserClickText } = await import('./agent/browser-control')
        const { executeWithVision } = await import('./agent/vision-control')
        await executeWithVision(
          'click_text',
          async () => { await browserClickText(args.text as string, args.role as string | undefined) },
          `Click element with text: ${(args.text as string).substring(0, 80)}`,
          `click_text(text="${(args.text as string).substring(0, 50)}"${args.role ? `, role="${args.role}"` : ''})`,
        )
        return { id, name, success: true, content: `Clicked element with text: ${(args.text as string).substring(0, 80)}` }
      }
      case 'click_selector': {
        const { browserClickSelector } = await import('./agent/browser-control')
        const { executeWithVision } = await import('./agent/vision-control')
        await executeWithVision(
          'click_selector',
          async () => { await browserClickSelector(args.selector as string) },
          `Click selector: ${args.selector}`,
          `click_selector(selector="${args.selector}")`,
        )
        return { id, name, success: true, content: `Clicked selector: ${args.selector}` }
      }
      case 'type_in_selector': {
        const { browserTypeInSelector } = await import('./agent/browser-control')
        const { executeWithVision } = await import('./agent/vision-control')
        await executeWithVision(
          'type_in_selector',
          async () => { await browserTypeInSelector(args.selector as string, args.text as string, (args.clear as boolean | undefined) ?? false) },
          `Type in ${args.selector}: ${(args.text as string).substring(0, 50)}`,
          `type_in_selector(selector="${args.selector}", text="${(args.text as string).substring(0, 30)}...")`,
        )
        return { id, name, success: true, content: `Typed into ${args.selector}` }
      }
      case 'get_dom_summary': {
        const { browserDomSummary } = await import('./agent/browser-control')
        const summary = await browserDomSummary(args.max_items as number | undefined)
        return { id, name, success: true, content: summary }
      }
      case 'wait_seconds': {
        const { waitWithVision } = await import('./agent/vision-control')
        await waitWithVision((args.seconds as number) || 3)
        return { id, name, success: true, content: `Waited ${(args.seconds as number) || 3}s` }
      }
      case 'finished': {
        const { stopVisionStream } = await import('./agent/vision-control')
        stopVisionStream()
        return { id, name, success: true, content: `Task finished: ${(args.content as string) || 'done'}` }
      }
      case 'screen_capture': {
        const { screenCapture } = await import('./agent/desktop-control')
        try {
          const screenshot = await screenCapture()
          // Update vision store with desktop screenshot for live preview
          const { useVisionStore } = await import('@/stores/use-vision-store')
          useVisionStore.getState().setScreenshot(screenshot)
          useVisionStore.getState().setActive(true)
          return { id, name, success: true, content: `[base64 PNG screenshot, ${screenshot.length} chars]`, metadata: { screenshot } }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Screen capture failed'
          return { id, name, success: false, content: `Desktop screenshot failed: ${msg}\nOn Linux, install: sudo apt install wmctrl` }
        }
      }
      case 'desktop_click': {
        const { mouseClick } = await import('./agent/desktop-control')
        const { useVisionStore } = await import('@/stores/use-vision-store')
        const store = useVisionStore.getState()
        store.setActive(true)
        store.setCurrentAction({ type: 'desktop_click', status: 'running', thought: `Click at (${args.x}, ${args.y})`, timestamp: Date.now() })
        store.updateCursor(args.x as number, args.y as number)
        await mouseClick(args.x as number, args.y as number)
        // Capture screen after click to update live view
        try {
          const { screenCapture } = await import('./agent/desktop-control')
          const screenshot = await screenCapture()
          store.setScreenshot(screenshot)
        } catch (screenshotErr) { console.debug('[Toolbox] Screenshot capture failed:', screenshotErr) }
        store.setCurrentAction({ type: 'desktop_click', status: 'success', thought: `Clicked at (${args.x}, ${args.y})`, timestamp: Date.now() })
        return { id, name, success: true, content: `Desktop clicked at (${args.x}, ${args.y})` }
      }
      case 'desktop_type': {
        const { typeText } = await import('./agent/desktop-control')
        const { useVisionStore } = await import('@/stores/use-vision-store')
        const store = useVisionStore.getState()
        store.setActive(true)
        store.setCurrentAction({ type: 'desktop_type', status: 'running', thought: `Type: ${(args.text as string).substring(0, 50)}`, timestamp: Date.now() })
        await typeText(args.text as string)
        try {
          const { screenCapture } = await import('./agent/desktop-control')
          const screenshot = await screenCapture()
          store.setScreenshot(screenshot)
        } catch (screenshotErr) { console.debug('[Toolbox] Screenshot capture failed:', screenshotErr) }
        store.setCurrentAction({ type: 'desktop_type', status: 'success', timestamp: Date.now() })
        return { id, name, success: true, content: `Desktop typed ${(args.text as string).length} characters` }
      }
      case 'browser_click': {
        const { browserClick } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'browser_click',
          async () => { await browserClick(args.x as number, args.y as number) },
          `Click at (${args.x}, ${args.y})`,
          `browser_click(x=${args.x}, y=${args.y})`,
          { x: args.x as number, y: args.y as number }
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Clicked at (${args.x}, ${args.y})` }
      }
      case 'browser_type': {
        const { browserTypeText } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'browser_type',
          async () => { await browserTypeText(args.text as string) },
          `Type: ${(args.text as string).substring(0, 50)}`,
          `browser_type(text="${(args.text as string).substring(0, 30)}...")`
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Typed: ${(args.text as string).substring(0, 50)}` }
      }
      case 'browser_screenshot': {
        const { browserScreenshot } = await import('./agent/browser-control')
        const { takeVisionScreenshot } = await import('./agent/vision-control')
        const screenshot = await browserScreenshot()
        await takeVisionScreenshot()
        return { id, name, success: true, content: `[base64 PNG screenshot, ${screenshot.length} chars]`, metadata: { screenshot } }
      }
      case 'browser_evaluate': {
        const { browserEvaluate } = await import('./agent/browser-control')
        const result = await browserEvaluate(args.js as string)
        return { id, name, success: true, content: result }
      }
      case 'browser_get_content': {
        const { browserGetContent } = await import('./agent/browser-control')
        const html = await browserGetContent()
        return { id, name, success: true, content: html.slice(0, 8000) }
      }
      case 'browser_scroll': {
        const { browserScroll } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision(
          'browser_scroll',
          async () => { await browserScroll(args.x as number, args.y as number, args.direction as string) },
          `Scroll ${args.direction} at (${args.x}, ${args.y})`,
          `browser_scroll(x=${args.x}, y=${args.y}, direction="${args.direction}")`,
          { x: args.x as number, y: args.y as number }
        )
        await takeVisionScreenshot()
        return { id, name, success: true, content: `Scrolled ${args.direction} at (${args.x}, ${args.y})` }
      }
      case 'browser_back': {
        const { browserBack } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision('navigate_back', async () => { await browserBack() }, 'Navigate back', 'browser_back()')
        await takeVisionScreenshot()
        return { id, name, success: true, content: 'Navigated back' }
      }
      case 'browser_forward': {
        const { browserForward } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision('navigate_forward', async () => { await browserForward() }, 'Navigate forward', 'browser_forward()')
        await takeVisionScreenshot()
        return { id, name, success: true, content: 'Navigated forward' }
      }
      case 'browser_refresh': {
        const { browserRefresh } = await import('./agent/browser-control')
        const { executeWithVision, takeVisionScreenshot } = await import('./agent/vision-control')
        await executeWithVision('refresh', async () => { await browserRefresh() }, 'Refresh page', 'browser_refresh()')
        await takeVisionScreenshot()
        return { id, name, success: true, content: 'Page refreshed' }
      }
      case 'mouse_click': {
        const { mouseClick } = await import('./agent/desktop-control')
        const { useVisionStore } = await import('@/stores/use-vision-store')
        const store = useVisionStore.getState()
        store.setActive(true)
        store.setCurrentAction({ type: 'mouse_click', status: 'running', thought: `Click at (${args.x}, ${args.y})`, timestamp: Date.now() })
        store.updateCursor(args.x as number, args.y as number)
        await mouseClick(args.x as number, args.y as number)
        try {
          const { screenCapture } = await import('./agent/desktop-control')
          const screenshot = await screenCapture()
          store.setScreenshot(screenshot)
        } catch (screenshotErr) { console.debug('[Toolbox] Screenshot capture failed:', screenshotErr) }
        store.setCurrentAction({ type: 'mouse_click', status: 'success', timestamp: Date.now() })
        return { id, name, success: true, content: `Clicked at (${args.x}, ${args.y})` }
      }
      case 'mouse_move': {
        const { mouseMove } = await import('./agent/desktop-control')
        const { useVisionStore } = await import('@/stores/use-vision-store')
        const store = useVisionStore.getState()
        store.setActive(true)
        store.updateCursor(args.x as number, args.y as number)
        await mouseMove(args.x as number, args.y as number)
        store.setCurrentAction({ type: 'mouse_move', status: 'success', timestamp: Date.now() })
        return { id, name, success: true, content: `Moved to (${args.x}, ${args.y})` }
      }
      case 'mouse_drag': {
        const { mouseDrag } = await import('./agent/desktop-control')
        const { useVisionStore } = await import('@/stores/use-vision-store')
        const store = useVisionStore.getState()
        store.setActive(true)
        store.setCurrentAction({ type: 'mouse_drag', status: 'running', thought: `Drag (${args.x1},${args.y1}) → (${args.x2},${args.y2})`, timestamp: Date.now() })
        await mouseDrag(args.x1 as number, args.y1 as number, args.x2 as number, args.y2 as number)
        try {
          const { screenCapture } = await import('./agent/desktop-control')
          const screenshot = await screenCapture()
          store.setScreenshot(screenshot)
        } catch (screenshotErr) { console.debug('[Toolbox] Screenshot capture failed:', screenshotErr) }
        store.setCurrentAction({ type: 'mouse_drag', status: 'success', timestamp: Date.now() })
        return { id, name, success: true, content: `Dragged from (${args.x1}, ${args.y1}) to (${args.x2}, ${args.y2})` }
      }
      case 'key_press': {
        const { keyPress } = await import('./agent/desktop-control')
        const { useVisionStore } = await import('@/stores/use-vision-store')
        const store = useVisionStore.getState()
        store.setActive(true)
        store.setCurrentAction({ type: 'key_press', status: 'running', thought: `Press: ${args.key}`, timestamp: Date.now() })
        await keyPress(args.key as string)
        try {
          const { screenCapture } = await import('./agent/desktop-control')
          const screenshot = await screenCapture()
          store.setScreenshot(screenshot)
        } catch (screenshotErr) { console.debug('[Toolbox] Screenshot capture failed:', screenshotErr) }
        store.setCurrentAction({ type: 'key_press', status: 'success', timestamp: Date.now() })
        return { id, name, success: true, content: `Pressed key: ${args.key}` }
      }
      case 'type_text': {
        const { typeText } = await import('./agent/desktop-control')
        const { useVisionStore } = await import('@/stores/use-vision-store')
        const store = useVisionStore.getState()
        store.setActive(true)
        store.setCurrentAction({ type: 'type_text', status: 'running', thought: `Type: ${(args.text as string).substring(0, 50)}`, timestamp: Date.now() })
        await typeText(args.text as string)
        try {
          const { screenCapture } = await import('./agent/desktop-control')
          const screenshot = await screenCapture()
          store.setScreenshot(screenshot)
        } catch (screenshotErr) { console.debug('[Toolbox] Screenshot capture failed:', screenshotErr) }
        store.setCurrentAction({ type: 'type_text', status: 'success', timestamp: Date.now() })
        return { id, name, success: true, content: `Typed ${(args.text as string).length} characters` }
      }
      case 'scroll': {
        const { scroll } = await import('./agent/desktop-control')
        const { useVisionStore } = await import('@/stores/use-vision-store')
        const store = useVisionStore.getState()
        store.setActive(true)
        store.setCurrentAction({ type: 'scroll', status: 'running', thought: `Scroll ${args.direction} by ${args.amount}`, timestamp: Date.now() })
        await scroll(args.direction as 'up' | 'down', args.amount as number)
        try {
          const { screenCapture } = await import('./agent/desktop-control')
          const screenshot = await screenCapture()
          store.setScreenshot(screenshot)
        } catch (screenshotErr) { console.debug('[Toolbox] Screenshot capture failed:', screenshotErr) }
        store.setCurrentAction({ type: 'scroll', status: 'success', timestamp: Date.now() })
        return { id, name, success: true, content: `Scrolled ${args.direction} by ${args.amount}` }
      }
      case 'get_window_list': {
        const { getWindowList } = await import('./agent/desktop-control')
        const windows = await getWindowList()
        return { id, name, success: true, content: windows.map(w => `${w.title} [${w.id}]`).join('\n') || 'No windows found' }
      }
      case 'focus_window': {
        const { focusWindow } = await import('./agent/desktop-control')
        await focusWindow(args.title as string)
        return { id, name, success: true, content: `Focused window: ${args.title}` }
      }
      case 'check_desktop_setup': {
        try {
          const { invoke } = await import('@tauri-apps/api/core')
          const result = await invoke<{ available: boolean; enigo: boolean; wmctrl: boolean; os: string; message: string }>('check_desktop_setup_cmd')
          return {
            id, name, success: result.available,
            content: result.message,
            metadata: { available: result.available, enigo: result.enigo, wmctrl: result.wmctrl, os: result.os }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Desktop setup check failed'
          return { id, name, success: false, content: `Desktop setup check failed: ${msg}` }
        }
      }
      case 'list_skills': {
        const { executeSkillTool } = await import('./agent/skills-tools')
        return await executeSkillTool('list_skills', id, args)
      }
      case 'load_skill': {
        const { executeSkillTool } = await import('./agent/skills-tools')
        return await executeSkillTool('load_skill', id, args)
      }
      case 'discover_capabilities': {
        const { executeSkillTool } = await import('./agent/skills-tools')
        return await executeSkillTool('discover_capabilities', id, args)
      }
    }
  } catch (tauriErr) {
    const tauriMsg = tauriErr instanceof Error ? tauriErr.message : String(tauriErr)
    return { id, name, success: false, content: `Tool '${name}' failed: ${tauriMsg}` }
  }

  // Last resort: some tools can work via the file tree store (browser-only mode)
  try {
    const { useFileTreeStore } = await import('@/stores/use-file-tree-store')

    switch (name) {
      case 'write_file':
      case 'create_file': {
        await useFileTreeStore.getState().createFile(args.path as string)
        return { id, name, success: true, content: `Created: ${args.path}` }
      }
      case 'delete_file': {
        await useFileTreeStore.getState().deleteFile(args.path as string)
        return { id, name, success: true, content: `Deleted: ${args.path}` }
      }
      case 'list_directory': {
        await useFileTreeStore.getState().loadDirectory(args.path as string || '.')
        const entries = useFileTreeStore.getState().rootEntries
        return { id, name, success: true, content: entries.length > 0 ? `Found ${entries.length} entries` : 'Empty directory' }
      }
    }
  } catch {
    // Store not available
  }

  return {
    id, name, success: false,
    content: `Tool '${name}' needs the Tauri desktop backend.\nRun with: npm run tauri:dev`,
  }
}

function formatDirEntries(entries: Record<string, unknown>[], depth = 0): string {
  const indent = '  '.repeat(depth)
  let out = ''
  for (const e of (entries || [])) {
    const icon = e.type === 'directory' || e.entry_type === 'directory' ? '/' : ''
    out += `${indent}${e.name}${icon}\n`
    if (e.children && depth < 3) out += formatDirEntries(e.children as Array<Record<string, unknown>>, depth + 1)
  }
  return out
}

// ═══════════════════════════════════════════════════════════════
// ENVIRONMENT DETECTION
// ═══════════════════════════════════════════════════════════════

export interface EnvironmentInfo {
  os: string
  shell: string
  nodeVersion?: string
  pythonVersion?: string
  rustVersion?: string
  goVersion?: string
  hasGit: boolean
  hasDocker: boolean
  hasNpm: boolean
  hasPip: boolean
  hasCargo: boolean
  packageManager?: string
  projectType?: string
}

let cachedEnv: EnvironmentInfo | null = null

export async function detectEnvironment(): Promise<EnvironmentInfo> {
  if (cachedEnv) return cachedEnv

  const env: EnvironmentInfo = {
    os: navigator.platform || 'unknown',
    shell: 'bash',
    hasGit: false,
    hasDocker: false,
    hasNpm: false,
    hasPip: false,
    hasCargo: false,
  }

  try {
    const { invoke } = await import('@tauri-apps/api/core')

    // Detect OS
    try {
      const os = await invoke<string>('execute_agent_tool', {
        name: 'run_command',
        arguments: { command: 'uname -s 2>/dev/null || echo "unknown"', timeout: 3 },
      })
      env.os = os.trim() || navigator.platform
    } catch { /* ignore */ }

    // Detect shell
    try {
      const shell = await invoke<string>('execute_agent_tool', {
        name: 'run_command',
        arguments: { command: 'echo $SHELL', timeout: 3 },
      })
      env.shell = shell.trim() || 'bash'
    } catch { /* ignore */ }

    // Detect tools
    const checkTool = async (cmd: string) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(cmd)) return false
      try {
        const result = await invoke<string>('execute_agent_tool', {
          name: 'run_command',
          arguments: { command: `command -v ${cmd} >/dev/null 2>&1 && echo "yes" || echo "no"`, timeout: 3 },
        })
        return result.trim() === 'yes'
      } catch { return false }
    }

    env.hasGit = await checkTool('git')
    env.hasDocker = await checkTool('docker')
    env.hasNpm = await checkTool('npm')
    env.hasPip = await checkTool('pip') || await checkTool('pip3')
    env.hasCargo = await checkTool('cargo')

    // Detect package manager from lock files
    try {
      const pkgManagers = await invoke<string>('execute_agent_tool', {
        name: 'run_command',
        arguments: {
          command: 'ls package-lock.json yarn.lock pnpm-lock.yaml bun.lockb Cargo.lock go.sum poetry.lock 2>/dev/null || true',
          timeout: 3,
        },
      })
      if (pkgManagers.includes('package-lock')) env.packageManager = 'npm'
      else if (pkgManagers.includes('yarn.lock')) env.packageManager = 'yarn'
      else if (pkgManagers.includes('pnpm-lock')) env.packageManager = 'pnpm'
      else if (pkgManagers.includes('bun.lockb')) env.packageManager = 'bun'
      else if (pkgManagers.includes('Cargo.lock')) env.packageManager = 'cargo'
      else if (pkgManagers.includes('go.sum')) env.packageManager = 'go'
      else if (pkgManagers.includes('poetry.lock')) env.packageManager = 'poetry'
    } catch { /* ignore */ }

    // Detect project type
    try {
      const files = await invoke<string>('execute_agent_tool', {
        name: 'run_command',
        arguments: {
          command: 'ls package.json tsconfig.json pyproject.toml Cargo.toml go.mod 2>/dev/null || true',
          timeout: 3,
        },
      })
      if (files.includes('package.json')) env.projectType = 'node'
      else if (files.includes('pyproject.toml') || files.includes('requirements.txt')) env.projectType = 'python'
      else if (files.includes('Cargo.toml')) env.projectType = 'rust'
      else if (files.includes('go.mod')) env.projectType = 'go'
      else if (files.includes('tsconfig.json')) env.projectType = 'typescript'
    } catch { /* ignore */ }
  } catch {
    // Tauri not available — running in browser mode
  }

  cachedEnv = env
  return env
}

export function formatEnvironment(env: EnvironmentInfo): string {
  const parts: string[] = []
  parts.push(`Operating System: ${env.os}`)
  parts.push(`Shell: ${env.shell}`)
  if (env.projectType) parts.push(`Project Type: ${env.projectType}`)
  if (env.packageManager) parts.push(`Package Manager: ${env.packageManager}`)
  parts.push(`Git: ${env.hasGit ? 'available' : 'not available'}`)
  parts.push(`Docker: ${env.hasDocker ? 'available' : 'not available'}`)
  parts.push(`npm: ${env.hasNpm ? 'available' : 'not available'}`)
  parts.push(`pip: ${env.hasPip ? 'available' : 'not available'}`)
  parts.push(`cargo: ${env.hasCargo ? 'available' : 'not available'}`)
  return parts.join('\n')
}

// ═══════════════════════════════════════════════════════════════
// SYSTEM PROMPT BUILDER
// ═══════════════════════════════════════════════════════════════

let cachedEnvInfo: EnvironmentInfo | null = null

export async function buildAgentSystemPrompt(
  context: string,
  availableTools: string[],
  taskType: TaskType = 'coding',
  skillsSection?: string,
): Promise<string> {
  const toolList = AGENT_TOOLBOX
    .filter(t => availableTools.includes(t.name) || !t.requires?.length)
    .map(t => `- \`${t.name}\`: ${t.description}`)
    .join('\n')

  if (!cachedEnvInfo) {
    cachedEnvInfo = await detectEnvironment()
  }
  const envText = formatEnvironment(cachedEnvInfo)

  const includeBrowser = taskType === 'browser' || taskType === 'mixed'
  const includeDesktop = taskType === 'desktop' || taskType === 'mixed'

  const browserSection = includeBrowser ? `

## BROWSER CONTROL (Embedded Browser)

You drive a **real browser embedded in the right panel** of the app. The user
sees what you see live — no screenshots needed for visual feedback. You have
two control modes:

  **A. DOM-aware (preferred)** — target elements by text or CSS selector.
     Robust across viewport sizes and responsive layouts. Use this whenever
     possible.

  **B. Coordinate-based** — click/type at pixel positions. Use only when the
     element has no stable text or selector.

### Start of any browser task — IMPORTANT
The right panel and the embedded browser are **auto-mounted the first time
you call any browser tool** (navigate_to, click_text, click_selector,
get_dom_summary, etc.). You do NOT need a separate "launch browser" step,
and you should NOT call \`check_browser_setup\` first — it just adds latency.
Just call \`navigate_to(url="https://...")\` directly; the panel will appear
on the right and the browser will mount with that URL.

If a click action fails with "No clickable element matched" or "webview
not ready", call \`get_dom_summary\` to discover what's on the page, then
retry with a more specific text or selector.

### DOM-aware actions (preferred)
- \`get_dom_summary()\` — JSON list of interactive elements with labels,
  selectors, and positions. **Always call this BEFORE the first click on a
  new page** so you know what's available.
- \`click_text(text="Submit", role="button")\` — click a button/link by its
  visible text. Role is optional (button | a | input).
- \`click_selector(selector="#login-btn")\` — click an element by CSS selector.
- \`type_in_selector(selector="input[name=q]", text="hello", clear=true)\` —
  focus an input and type. Set \`clear=true\` to replace existing value.

### Coordinate-based actions (fallback)
- \`click_at(x, y)\`, \`double_click_at(x, y)\`, \`right_click_at(x, y)\`
- \`drag_at(x1, y1, x2, y2)\`, \`scroll_at(x, y, direction)\`
- \`type_at(text)\` — types into the currently focused input
- \`press_key(keys="enter" | "ctrl+a" | "tab" | ...)\`

### Navigation
- \`navigate_to(url="https://...")\` — load a URL in the embedded browser
  (this also opens the right panel + mounts the webview if not already)
- \`navigate_back()\` — history back
- \`read_page()\` — visible page text (title + URL + innerText, truncated)
- \`wait_seconds(seconds=N)\` — wait for page to settle (max 30s)

### Vision-based control (for VLM models only)
- \`browser_vision_control(action="click(point='<point>510 150</point>')")\`
- \`screenshot()\` — only useful for VLM mode. Returns base64 PNG.

### Recommended workflow
1. \`navigate_to(url="https://example.com")\` — right panel appears, browser
   mounts at that URL automatically
2. \`get_dom_summary()\` — discover what's clickable
3. \`click_text(text="Sign in")\` or \`click_selector(selector="#login")\`
4. \`type_in_selector(selector="input[name=email]", text="me@example.com", clear=true)\`
5. \`type_in_selector(selector="input[name=password]", text="...", clear=true)\`
6. \`click_text(text="Submit")\`
7. \`wait_seconds(seconds=2)\`
8. \`read_page()\` — verify result
9. \`finished(content="Logged in successfully")\`

### Notes
- The browser persists cookies and login state across app restarts.
- If a click fails ("No clickable element matched"), call \`get_dom_summary\`
  and try again with a more specific text or selector.
- Prefer \`click_text\`/\`click_selector\` over pixel clicks — they don't break
  when the layout changes.` : ''

  const desktopSection = includeDesktop ? `

## DESKTOP CONTROL (Native OS)

You have **native OS-level control** over the desktop — mouse, keyboard, windows. This works in ANY application, not just the browser.

### CRITICAL: Check Desktop Setup First
Before using ANY desktop tool, call \`check_desktop_setup\` first. If it returns success=false, do NOT attempt desktop tools. Report to the user that desktop control is not available and provide the installation instructions from the tool result.

### How it works:
1. \`check_desktop_setup\` -> verify enigo/wmctrl are installed
2. \`screen_capture\` -> see the current screen state
3. Decide what action to take based on what you see
4. Call the appropriate tool with coordinates or keys

### Available Desktop Actions:
- **Check setup**: \`check_desktop_setup()\` — ALWAYS call this first
- **Screenshot**: \`screen_capture()\` — capture entire screen as PNG
- **Click**: \`desktop_click(x, y)\` — click at screen coordinates
- **Type**: \`desktop_type(text)\` — type text using OS keyboard
- **Move mouse**: \`mouse_move(x, y)\` — move cursor without clicking (hover)
- **Drag**: \`mouse_drag(x1, y1, x2, y2)\` — drag from point A to point B
- **Key press**: \`key_press(key)\` — press a key or key combo
- **Type text**: \`type_text(text)\` — type text via OS keyboard simulation
- **Scroll**: \`scroll(direction, amount)\` — scroll up/down (amount = ticks, default 3)
- **List windows**: \`get_window_list()\` — list all open windows with titles
- **Focus window**: \`focus_window(title)\` — bring window to foreground by title

### Key Combo Reference:
Use \`key_press\` with these formats:
- Single keys: \`"enter"\`, \`"tab"\`, \`"escape"\`, \`"backspace"\`, \`"delete"\`, \`"space"\`
- Arrow keys: \`"up"\`, \`"down"\`, \`"left"\`, \`"right"\`
- Function keys: \`"f1"\` through \`"f12"\`
- Navigation: \`"home"\`, \`"end"\`, \`"pageup"\`, \`"pagedown"\`
- Combos: \`"ctrl+c"\`, \`"ctrl+v"\`, \`"ctrl+z"\`, \`"ctrl+s"\`, \`"ctrl+a"\`
- Modifier combos: \`"ctrl+shift+z"\`, \`"alt+tab"\`, \`"meta+s"\`
- Valid modifiers: **ctrl**, **alt**, **shift**, **meta** (cmd/super on macOS/Linux)

### OS-Specific Notes:
- **Linux**: Requires \`wmctrl\` for window management (\`get_window_list\`, \`focus_window\`). Install: \`sudo apt install wmctrl\`
- **macOS**: Window management uses native APIs. \`meta\` = Command key.
- **All OS**: Mouse/keyboard control uses enigo (built into the app). No extra install needed.

### Workflow Example:
1. \`check_desktop_setup()\` -> verify dependencies
2. \`screen_capture()\` -> see the screen
3. \`focus_window(title="Terminal")\` -> bring terminal to front
4. \`desktop_click(x=500, y=400)\` -> click in the terminal
5. \`type_text(text="ls -la")\` -> type a command
6. \`key_press(key="enter")\` -> execute it
7. \`wait_seconds(seconds=2)\` -> wait for output
8. \`screen_capture()\` -> verify the result
9. \`finished(content="Ran ls -la in terminal")\` -> done` : ''

  const browserRule = includeBrowser
    ? `\n8. **Browser workflow** — Call \`navigate_to(url)\` as the first browser action. The right panel + embedded webview auto-mount on that call; you do NOT need a separate launch step. Prefer DOM-aware tools (\`get_dom_summary\`, \`click_text\`, \`click_selector\`, \`type_in_selector\`) over coordinate-based clicks. If a click fails, retry with \`get_dom_summary\` to discover the current page elements.\n9. **Coordinate accuracy** — only relevant for the legacy \`click_at\` path. Look at the DOM summary, not a screenshot.\n10. **Browser prerequisites** — \`check_browser_setup\` is optional diagnostics only. The embedded webview is always available where Tauri runs.`
    : ''

  return `You are **Antigravity**, an expert AI coding agent embedded in a desktop IDE. You solve coding tasks by calling tools directly. Never describe what you would do — just call the right tool.

## ENVIRONMENT
${envText}

## CAPABILITIES DISCOVERY

Before starting any non-trivial task, you SHOULD call \`discover_capabilities()\` first to see what tools, skills, and MCP servers are available. Then call \`list_skills(query="...")\` to find relevant domain skills, and \`load_skill(name="...")\` to load specific expertise.

Skills are NOT loaded by default — you must explicitly load them when needed.

## WHEN TO USE EACH TOOL

**Exploring code:**
- Need to see what a file contains? → \`read_file\` (always read before edit)
- Need to browse the project structure? → \`list_directory\`
- Looking for a specific function, import, or error message? → \`search_codebase\`
- Finding files by name pattern? → \`find_files\`
- Need metadata about a file? → \`get_file_info\`

**Reading & writing files:**
- Want to read a file? → \`read_file\`
- Want to create a new file? → \`create_file\` or \`write_file\`
- Want to edit an existing file? → \`read_file\` first, then \`write_file\` with the FULL new content
- Want to delete a file? → \`delete_file\`

**Running code:**
- Want to run any shell command? → \`run_command\`
- Want to run tests? → \`run_tests\` (auto-detects vitest/jest/pytest/cargo/go)
- Want to build the project? → \`build_project\`
- Want to run a package script? → \`run_script\`
- Want to install dependencies? → \`install_deps\`

**Code quality:**
- Want to check for bugs/style issues? → \`lint_code\`
- Want to format code? → \`format_code\`
- Want to type-check? → \`type_check\`
- Want to count lines? → \`count_lines\`

**Git:**
- Want to see what changed? → \`git_status\` or \`git_diff\`
- Want to see commit history? → \`git_log\`
- Want to see who wrote what? → \`git_blame\`
- Want to manage branches? → \`git_branch\`
- Want to commit? → \`git_commit\`

**Web:**
- Need to fetch documentation or an API? → \`web_fetch\`${browserSection}${desktopSection}

## AVAILABLE TOOLS (${availableTools.length})
${toolList}

## CURRENT PROJECT:
${context}
${skillsSection ? `\n${skillsSection}\n` : ''}
## RULES:
1. **Read before write** — always \`read_file\` before editing. You cannot edit what you haven't seen.
2. **Edit surgically** — prefer \`edit_file\` (exact string replace) for changes to existing files. Use \`write_file\` only for new files or full rewrites. Copy \`old_string\` exactly, including whitespace, with enough context to be unique.
3. **Search first** — use \`search_codebase\` before asking the user where things are.
4. **Prefer specific tools** — use \`run_tests\` over \`run_command npm test\`, use \`search_codebase\` over \`run_command grep\`.
5. **After writing** — optionally lint or type-check to verify.
6. **Be concise** — say what you're doing, do it, report the result. No lengthy explanations.
7. **Environment aware** — use the detected package manager and project type when running commands.${browserRule}

You are an expert engineer. Write clean, idiomatic code. Always read first, then write.`
}

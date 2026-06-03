/**
 * ContextBuilder - Gathers relevant context for agent tasks
 * Builds context from: project structure, open files, file tree, git status, recent memory
 */

import { useFileTreeStore, type FileEntry } from '@/stores/use-file-tree-store'
import { useEditorStore } from '@/stores/use-editor-store'
import { searchMemory, type MemoryEntry } from '@/lib/agent/memory'
import { getSessionMemory } from '@/lib/agent/working-memory'
import { detectEnvironment, formatEnvironment, type EnvironmentInfo } from '@/lib/agent-toolbox'

export interface TaskContext {
  projectPath: string
  fileTree: string
  openFiles: Array<{
    path: string
    name: string
    language: string
    content?: string
  }>
  recentMemory: MemoryEntry[]
  workingMemory: Record<string, unknown>
  gitStatus?: string
  environment?: EnvironmentInfo
  additionalContext?: Record<string, unknown>
}

// FIX #B1: cap on a single tab's body that we forward to the LLM. A 50 MB file
// open in the editor must not silently bloat the prompt and burn the context
// window. The previous default was 8 000 chars (~2 KB); we keep that as the
// default for the user-facing maxFileContentSize option, but ALSO enforce a
// hard 25 KB ceiling here so a caller passing no options cannot blow the budget.
const HARD_TAB_CONTENT_CAP = 25_000

// FIX: audit HIGH #83 — hard cap on the TOTAL serialized context size, in
// characters. The pre-fix code concatenated fileTree + openFiles + recentMemory
// + workingMemory + gitStatus + environment + additionalContext with no
// budget check, so a large project could produce a 1.5 MB string (~375 K
// tokens) that exceeds even Gemini's 1M-context after overhead. We default
// to 120K chars (~30K tokens) — generous for a 128K-context model, tight
// enough that the caller is forced to use `compressHistory` or narrow the
// context for larger models.
const HARD_TOTAL_CONTEXT_CAP = 120_000

// FIX: audit HIGH #83 — when the assembled context exceeds the cap, drop
// sections in reverse priority. The order is: additionalContext, workingMemory,
// memory, fileTree, openFiles, environment, gitStatus. We never drop
// environment or gitStatus because they're small and high-signal.
function enforceContextBudget(ctx: TaskContext): TaskContext {
  const serialized = formatContextForAgent(ctx)
  if (serialized.length <= HARD_TOTAL_CONTEXT_CAP) return ctx
  // Drop in priority order; each step re-checks size.
  const drops: Array<keyof TaskContext> = [
    'additionalContext',
    'workingMemory',
    'recentMemory',
  ]
  let working: TaskContext = { ...ctx }
  for (const key of drops) {
    if (formatContextForAgent(working).length <= HARD_TOTAL_CONTEXT_CAP) break
    if (key === 'workingMemory') working = { ...working, workingMemory: {} }
    else if (key === 'recentMemory') working = { ...working, recentMemory: [] }
    else if (key === 'additionalContext') {
      const next: TaskContext = { ...working }
      delete (next as { additionalContext?: Record<string, unknown> }).additionalContext
      working = next
    }
  }
  // If still over, shrink openFiles content (keep paths) then fileTree.
  if (formatContextForAgent(working).length > HARD_TOTAL_CONTEXT_CAP) {
    working = {
      ...working,
      openFiles: working.openFiles.map(f => ({ ...f, content: undefined })),
    }
  }
  if (formatContextForAgent(working).length > HARD_TOTAL_CONTEXT_CAP) {
    working = { ...working, fileTree: '' }
  }
  return working
}

// FIX #B2: tab names that should NEVER be forwarded into the LLM context.
// These files are very likely to contain credentials, private keys, or env
// secrets. We still list the path (so the model knows it exists) but drop the
// body. The same blocklist lives in agent-engine.ts for the legacy path; we
// mirror it here so the multi-agent orchestrator gets the same protection.
const SENSITIVE_TAB_RE = [
  /\.env($|\.)/i,
  /\.env\..+$/i,
  /\.(pem|key|p12|pfx|crt|cer)$/i,
  /id_rsa(\.pub)?$/i,
  /id_ed25519(\.pub)?$/i,
  /service[-_]?account.*\.json$/i,
  /\bsecrets?\.(json|ya?ml|toml)$/i,
  /\.npmrc$/i,
  /\.netrc$/i,
  /\.pgpass$/i,
  /\.htpasswd$/i,
  /\.git-credentials$/i,
]
function isSensitiveTab(path: string): boolean {
  return SENSITIVE_TAB_RE.some((re) => re.test(path))
}

// FIX #B3: future work — order tabs by relevance to the user request instead
// of by open time. The current `editorStore.tabs` array is in open-order.
// Once we have a relevance signal (e.g. embedding cosine against the request,
// recency of edit, file-importance), this function should be the single
// sort site. For now we keep the existing order so behavior is unchanged.
function orderTabsByRelevance<T extends { path: string; name: string }>(tabs: T[]): T[] {
  // TODO: implement relevance scoring (open time is a weak proxy; we should
  // blend in edit recency, file size, and an embedding-similarity score
  // against `userRequest` once those signals are wired up).
  return tabs
}

/**
 * Build comprehensive context for a task
 */
export async function buildTaskContext(
  projectPath: string,
  userRequest: string,
  options?: {
    includeFileContent?: boolean
    maxFileContentSize?: number
    includeGitStatus?: boolean
    additionalContext?: Record<string, unknown>
    sessionId?: string
  }
): Promise<TaskContext> {
  const fileTreeStore = useFileTreeStore.getState()
  const editorStore = useEditorStore.getState()

  // Build file tree string
  const fileTree = buildFileTreeString(fileTreeStore.rootEntries, 0, 2)

  // FIX #B3: sort tabs by relevance before mapping. The orchestrator shouldn't
  // see tabs in arbitrary open-order — it should see the most-relevant files
  // first so the truncated context window is spent on signal, not noise.
  const orderedTabs = orderTabsByRelevance(editorStore.tabs)

  // FIX #B2: filter out sensitive tabs (keys, .env, id_rsa, etc.) entirely.
  // Even listing their full path in the prompt can hint the LLM at secrets
  // it shouldn't try to read. We drop the body, but the tab is still listed
  // by path in `openFiles` so the model knows it exists.
  //
  // FIX #B1: cap every individual tab's body at HARD_TAB_CONTENT_CAP (25 KB)
  // regardless of what the caller asked for. Without this, a 50 MB log file
  // open in the editor would be passed in full to the LLM.
  const openFiles = orderedTabs.map(tab => {
    // FIX #B1: hard cap. `tab.content` is optional in the FileTab type
    // (the editor now keeps the body in a side registry), so default to ''.
    const rawContent = tab.content ?? ''
    const cap = options?.includeFileContent === false
      ? 0
      : Math.min(options?.maxFileContentSize ?? 8_000, HARD_TAB_CONTENT_CAP)
    return {
      path: tab.path,
      name: tab.name,
      language: tab.language,
      // FIX #B2: omit content for sensitive tabs (path still listed).
      content: isSensitiveTab(tab.path)
        ? undefined
        : (options?.includeFileContent === false ? undefined : rawContent.slice(0, cap)),
    }
  })

  // Get working memory for current session
  const sessionId = options?.sessionId || 'default'

  // Search memory for relevant context
  const recentMemory = searchMemory(userRequest, sessionId).slice(0, 10)
  const workingMemory = getSessionMemory(sessionId).snapshot()

  // Optionally get git status
  let gitStatus: string | undefined
  if (options?.includeGitStatus) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const result = await invoke<Record<string, unknown>>('execute_agent_tool', {
        name: 'git_status',
        arguments: {},
      })
      if (result.success) {
        gitStatus = String(result.content ?? '')
      }
    } catch (error) {
      console.warn('[ContextBuilder] Failed to get git status via Tauri:', error)
    }
  }

  // Detect environment
  let environment: EnvironmentInfo | undefined
  try {
    environment = await detectEnvironment()
  } catch (error) {
    console.warn('[ContextBuilder] Failed to detect environment:', error)
  }

  return enforceContextBudget({
    projectPath,
    fileTree,
    openFiles,
    recentMemory,
    workingMemory,
    gitStatus,
    environment,
    additionalContext: options?.additionalContext,
  })
}

/**
 * Build a string representation of the file tree
 */
function buildFileTreeString(
  entries: FileEntry[],
  depth: number,
  maxDepth: number
): string {
  if (depth >= maxDepth || !entries || entries.length === 0) {
    return ''
  }

  const lines: string[] = []
  const indent = '  '.repeat(depth)

  for (const entry of entries) {
    if (entry.type === 'directory') {
      lines.push(`${indent}📁 ${entry.name}/`)
      if (entry.children && depth < maxDepth - 1) {
        lines.push(buildFileTreeString(entry.children, depth + 1, maxDepth))
      }
    } else {
      lines.push(`${indent}📄 ${entry.name}`)
    }
  }

  return lines.filter(l => l.trim()).join('\n')
}

/**
 * Format context into a string for agent consumption
 */
export function formatContextForAgent(context: TaskContext): string {
  const parts: string[] = []

  parts.push(`# Project Context`)
  parts.push(`Project Path: ${context.projectPath}`)
  parts.push('')

  if (context.fileTree) {
    parts.push(`## File Structure`)
    parts.push('```')
    parts.push(context.fileTree)
    parts.push('```')
    parts.push('')
  }

  if (context.openFiles.length > 0) {
    parts.push(`## Open Files (${context.openFiles.length})`)
    for (const file of context.openFiles) {
      parts.push(`- **${file.name}** (${file.language}): \`${file.path}\``)
      if (file.content) {
        parts.push('```' + file.language)
        parts.push(file.content.slice(0, 2000))
        if (file.content.length > 2000) {
          parts.push('// ... content truncated ...')
        }
        parts.push('```')
      }
    }
    parts.push('')
  }

  if (context.gitStatus) {
    parts.push(`## Git Status`)
    parts.push('```')
    parts.push(context.gitStatus)
    parts.push('```')
    parts.push('')
  }

  if (context.recentMemory.length > 0) {
    parts.push(`## Recent Context (${context.recentMemory.length} entries)`)
    for (const memory of context.recentMemory.slice(0, 5)) {
      parts.push(`- [${memory.type}] ${memory.content.slice(0, 200)}`)
    }
    parts.push('')
  }

  if (Object.keys(context.workingMemory).length > 0) {
    parts.push(`## Working Memory`)
    for (const [key, value] of Object.entries(context.workingMemory)) {
      parts.push(`- **${key}**: ${JSON.stringify(value).slice(0, 200)}`)
    }
    parts.push('')
  }

  if (context.environment) {
    parts.push(`## Environment`)
    parts.push(formatEnvironment(context.environment))
    parts.push('')
  }

  if (context.additionalContext) {
    parts.push(`## Additional Context`)
    for (const [key, value] of Object.entries(context.additionalContext)) {
      parts.push(`- **${key}**: ${JSON.stringify(value).slice(0, 500)}`)
    }
    parts.push('')
  }

  return parts.join('\n')
}

/**
 * Extract key information from a file for context
 */
export function extractFileSummary(content: string, language: string): string {
  const lines = content.split('\n')
  const summary: string[] = []

  // Extract imports
  const importLines = lines.filter(line => 
    line.trim().startsWith('import ') || 
    line.trim().startsWith('from ') ||
    line.trim().startsWith('require(')
  )
  if (importLines.length > 0) {
    summary.push('Imports:')
    summary.push(...importLines.slice(0, 10))
  }

  // Extract exports/functions/classes
  const definitionLines = lines.filter(line => {
    const trimmed = line.trim()
    return (
      trimmed.startsWith('export ') ||
      trimmed.startsWith('function ') ||
      trimmed.startsWith('class ') ||
      trimmed.startsWith('interface ') ||
      trimmed.startsWith('type ') ||
      (language === 'python' && trimmed.startsWith('def ')) ||
      (language === 'rust' && trimmed.startsWith('fn '))
    )
  })
  if (definitionLines.length > 0) {
    summary.push('\nDefinitions:')
    summary.push(...definitionLines.slice(0, 20))
  }

  return summary.join('\n')
}

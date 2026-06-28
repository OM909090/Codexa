import type { IslandController } from '../island/IslandController'
import type { WorkspaceId } from '@shared/types'
import type { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'

export interface WorkspaceConfig {
  id: WorkspaceId
  role: string
  accent: string
  systemPromptAddon: string
  allowedTools: string[]
}

const WORKSPACES: Record<WorkspaceId, WorkspaceConfig> = {
  assistant: {
    id: 'assistant',
    role: 'orchestrator',
    accent: '#3b82f6',
    systemPromptAddon: '',
    allowedTools: [
      'list_apps', 'launch_app', 'open_path', 'open_url',
      'read_file', 'write_file', 'list_directory', 'search_files',
      'web_search', 'fetch_page', 'search_code_online',
      'run_command', 'system_info',
      'desktop_screenshot', 'desktop_click', 'desktop_type', 'desktop_key',
      'browser_navigate', 'browser_click', 'browser_type', 'browser_key', 'browser_scroll', 'browser_screenshot', 'browser_extract_text', 'browser_close',
      'git_status', 'git_log',
      'spawn_subagent'
    ]
  },
  code: {
    id: 'code',
    role: 'coder',
    accent: '#a855f7',
    systemPromptAddon: `You are in the Code workspace — a full agentic IDE for building and shipping software, including complete web/SaaS products.

All code tools return structured text — line numbers, symbol names, diagnostics, diffs. You reason about code as text, not by viewing it.

Workflow:
1. Use list_directory to understand project structure
2. Use read_file to read a file before editing it
3. Use apply_patch to make precise, minimal edits (preferred over write_file for existing files)
4. Use get_diagnostics to check your edits compiled/linted cleanly, and fix any errors
5. Use run_tests to verify behavior
6. Use git_status / git_diff to review changes before committing
7. For UI work, the user may pick an element in the live preview — edit the real source file it maps to

For large multi-part builds, use spawn_subagent with the "coder" role, or the SaaS build pipeline.`,
    allowedTools: [
      'read_file', 'write_file', 'apply_patch', 'edit_file', 'get_diagnostics',
      'list_directory', 'delete_file', 'file_exists', 'search_files',
      'web_search', 'fetch_page', 'search_code_online',
      'run_command', 'run_tests',
      'git_status', 'git_diff', 'git_log', 'git_commit',
      'browser_navigate', 'browser_click', 'browser_type', 'browser_key', 'browser_scroll', 'browser_screenshot', 'browser_extract_text', 'browser_close',
      'open_path', 'open_url',
      'spawn_subagent'
    ]
  }
}

/**
 * Routes user input between the two workspaces. Heuristic only — coding intent
 * (or null = stay in assistant/controller). The controller does the real
 * semantic routing via its delegate tool; this just drives the visible view.
 */
export class IntentRouter {
  route(text: string): WorkspaceId | null {
    const lower = text.toLowerCase().trim()

    if (/^\/code\b|switch to code\b/.test(lower)) return 'code'
    if (/^\/assistant\b|switch to assistant\b/.test(lower)) return 'assistant'

    // File-type heuristic → code (only when the path is the primary subject,
    // i.e. the message starts with or is predominantly a file path)
    if (/^[\w./\\-]+\.(ts|tsx|js|jsx|py|rs|go|java|c|cpp|rb|php|html|css|json|vue|svelte)\b/.test(lower)) return 'code'

    // Keyword heuristic → code: only trigger if the message is SHORT and
    // dominated by a code keyword, or if it contains a code-specific phrase.
    // Long messages with incidental keyword mentions should NOT force-switch.
    if (lower.length < 120) {
      if (/\b(code|function|class|bug|tests?|compile|build|deploy|refactor|debug|lint|typescript|python|rust|component|api|endpoint|frontend|backend|saas|app)\b/.test(lower)) {
        return 'code'
      }
    }
    // For longer messages, only switch on explicit code phrases
    if (/\b(write|create|edit|fix|implement|refactor|debug) (a |the |my )?(code|function|class|component|test|feature|bug|endpoint|api|saas|app)\b/.test(lower)) {
      return 'code'
    }

    return null
  }
}

/**
 * Manages the active workspace (assistant ↔ code). Each has its own accent,
 * system prompt addon, and allowed tool set.
 */
export class WorkspaceManager {
  private current: WorkspaceId = 'assistant'
  private readonly router = new IntentRouter()
  onBeforeSwitch?: (oldWorkspace: WorkspaceId) => void

  constructor(private readonly island: IslandController) {}

  getActive(): WorkspaceId {
    return this.current
  }

  getConfig(): WorkspaceConfig {
    return WORKSPACES[this.current]
  }

  getConfigFor(ws: WorkspaceId): WorkspaceConfig {
    return WORKSPACES[ws]
  }

  switch(ws: WorkspaceId, windows: BrowserWindow[]): void {
    if (ws === this.current) return
    const oldWs = this.current
    this.current = ws
    try { this.onBeforeSwitch?.(oldWs) } catch {}
    const config = WORKSPACES[ws]
    this.island.setWorkspace(ws)
    this.island.setAccent(config.accent)
    for (const w of windows) {
      if (!w.isDestroyed()) {
        w.webContents.send(IPC.workspaceActiveChanged, ws)
        w.webContents.send(IPC.workspaceAccentChanged, config.accent)
      }
    }
  }

  maybeRoute(text: string, windows: BrowserWindow[]): boolean {
    const target = this.router.route(text)
    if (target && target !== this.current) {
      this.switch(target, windows)
      return true
    }
    return false
  }

  getAllConfigs(): WorkspaceConfig[] {
    return Object.values(WORKSPACES)
  }
}

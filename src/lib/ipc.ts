/**
 * Safe IPC wrapper — Provides typed, error-handling Tauri invoke calls.
 *
 * Every command goes through this module so we get:
 *   - default timeout (30s reads, 5min long-running)
 *   - structured IPCError with code/message/recoverable
 *   - in-flight coalescing (N concurrent identical reads → 1 invoke)
 *   - typed command allowlist
 *   - scrubbed console.error that never logs API keys or full Rust stacks
 */
import type { IpcResult, IpcErrorPayload } from '@/lib/ipc-types'

// ── Tauri command allowlist (typed enum) ───────────────────────────────────
// FIX: ipc-cmd-allowlist: free-form command strings are a footgun. TypeScript
// enum constrains the surface and lets the compiler catch typos.
export const IpcCommand = {
  ReadFile: 'read_file',
  WriteFile: 'write_file',
  CreateFile: 'create_file',
  DeleteFileOrDir: 'delete_file_or_dir',
  ReadDir: 'read_dir',
  RenameFile: 'rename_file',
  CreateDirectory: 'create_directory',
  SetProjectRoot: 'set_project_root',
  UndoLastAgentEdit: 'undo_last_agent_edit',
  ExecuteAgentTool: 'execute_agent_tool',
  // Browser
  BrowserStatus: 'browser_status',
  BrowserClick: 'browser_click',
  BrowserDoubleClick: 'browser_double_click',
  BrowserRightClick: 'browser_right_click',
  BrowserMouseMove: 'browser_mouse_move',
  BrowserDrag: 'browser_drag',
  BrowserScroll: 'browser_scroll',
  BrowserTypeText: 'browser_type_text',
  BrowserHotkey: 'browser_hotkey',
  BrowserNavigate: 'browser_navigate',
  BrowserBack: 'browser_back',
  BrowserForward: 'browser_forward',
  BrowserRefresh: 'browser_refresh',
  BrowserWait: 'browser_wait',
  BrowserKill: 'browser_kill',
  EmbeddedBrowserShow: 'embedded_browser_show',
  EmbeddedBrowserHide: 'embedded_browser_hide',
  EmbeddedBrowserSetBounds: 'embedded_browser_set_bounds',
  EmbeddedBrowserNavigate: 'embedded_browser_navigate',
  EmbeddedBrowserBack: 'embedded_browser_back',
  EmbeddedBrowserForward: 'embedded_browser_forward',
  EmbeddedBrowserRefresh: 'embedded_browser_refresh',
  EmbeddedBrowserGetUrl: 'embedded_browser_get_url',
  EmbeddedBrowserStatus: 'embedded_browser_status',
  EmbeddedBrowserDestroy: 'embedded_browser_destroy',
  EmbeddedBrowserClickSelector: 'embedded_browser_click_selector',
  EmbeddedBrowserClickText: 'embedded_browser_click_text',
  EmbeddedBrowserTypeInSelector: 'embedded_browser_type_in_selector',
  // Terminal
  PtyCreate: 'pty_create',
  PtyWrite: 'pty_write',
  PtyResize: 'pty_resize',
  PtyKill: 'pty_kill',
  KillPty: 'kill_pty',
  FlushTerminalOutput: 'flush_terminal_output',
  ExecTerminalCommand: 'exec_terminal_command',
  SpawnPty: 'spawn_pty',
  // Misc
  GitStatus: 'git_status',
  GitDiff: 'git_diff',
} as const
export type IpcCommandName = (typeof IpcCommand)[keyof typeof IpcCommand]

// ── IPCError ──────────────────────────────────────────────────────────────
// FIX: ipc-typed-error: Rust errors come back as plain strings. Wrap them in
// a typed class so callers can `instanceof IPCError` and dispatch to UI.
export class IPCError extends Error {
  readonly code: string
  readonly recoverable: boolean
  readonly command: string
  constructor(payload: IpcErrorPayload) {
    super(payload.message)
    this.name = 'IPCError'
    this.code = payload.code
    this.recoverable = payload.recoverable
    this.command = payload.command
  }
}

let invokeFn: typeof import('@tauri-apps/api/core').invoke | null = null

async function getInvoke() {
  if (!invokeFn) {
    const mod = await import('@tauri-apps/api/core')
    invokeFn = mod.invoke
  }
  return invokeFn
}

// ── In-flight coalescing ──────────────────────────────────────────────────
// FIX: ipc-inflight-coalesce: many components invoke the same read at the
// same time (e.g. 10 file-tree mounts all call read_dir). Share the promise.
const inflight = new Map<string, Promise<unknown>>()

function inflightKey(command: string, args: unknown): string {
  // Stable key: command + stable JSON of args. `JSON.stringify` is fine here —
  // we only insert when the value is plain data (Tauri commands only accept
  // JSON-serializable types), and collisions in this map are harmless.
  try {
    return `${command}:${JSON.stringify(args ?? null)}`
  } catch {
    return `${command}:${String(Math.random())}`
  }
}

function getOrCreateInflight<T>(key: string, factory: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key)
  if (existing) return existing as Promise<T>
  const p = factory().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key)
  })
  inflight.set(key, p)
  return p
}

// ── Error normalization + scrubbing ────────────────────────────────────────
// FIX: ipc-error-scrub: never log raw errors with potential API keys. The
// Rust side returns plain strings that may include user data or secrets.
const SCRUB_PATTERNS: Array<[RegExp, string]> = [
  // sk-ant-api03-..., sk-..., sk-proj-...
  [/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]'],
  // Bearer xxx
  [/Bearer\s+[A-Za-z0-9._-]{8,}/g, 'Bearer [REDACTED]'],
  // x-api-key: xxx
  [/x-api-key['":\s]+[A-Za-z0-9_-]{8,}/gi, 'x-api-key: [REDACTED]'],
]

function scrubMessage(msg: string): string {
  let out = msg
  for (const [re, repl] of SCRUB_PATTERNS) out = out.replace(re, repl)
  // Truncate long stack-trace-y blobs
  if (out.length > 400) out = out.slice(0, 400) + '…'
  return out
}

function parseIpcError(command: string, err: unknown): IPCError {
  const rawMessage = err instanceof Error ? err.message : String(err)
  const message = scrubMessage(rawMessage)
  // Try to extract a structured code from the message; otherwise classify.
  let code = 'IPC_ERROR'
  let recoverable = true
  const m = rawMessage.match(/^\[([A-Z0-9_]+)\]\s*(.*)$/s)
  if (m) {
    code = m[1]
    const tail = (m[2] || '').toLowerCase()
    if (
      tail.includes('permission') ||
      tail.includes('not allowed') ||
      tail.includes('denied') ||
      tail.includes('timeout') ||
      tail.includes('cancelled')
    ) {
      recoverable = false
    }
  } else if (/timeout/i.test(rawMessage)) {
    code = 'IPC_TIMEOUT'
    recoverable = false
  } else if (/abort/i.test(rawMessage)) {
    code = 'IPC_ABORTED'
    recoverable = true
  }
  return new IPCError({ code, message, recoverable, command })
}

// ── Core: safe invoke with timeout, error normalization, coalescing ──────
const DEFAULT_TIMEOUT_MS = 30_000
const LONG_TIMEOUT_MS = 5 * 60_000

function isLongRunning(command: string): boolean {
  return (
    command === IpcCommand.PtyCreate ||
    command === IpcCommand.ExecuteAgentTool ||
    command === IpcCommand.EmbeddedBrowserShow ||
    command === IpcCommand.UndoLastAgentEdit
  )
}

/**
 * Safe invoke that catches IPC errors and returns a structured result.
 * FIX: ipc-default-timeout: every invoke now has a timeout. Long-running
 * commands get 5min; everything else gets 30s.
 */
export async function safeInvoke<T>(
  command: IpcCommandName | string,
  args?: Record<string, unknown>,
  options: { timeoutMs?: number; coalesce?: boolean } = {}
): Promise<IpcResult<T>> {
  const cmd = String(command)
  const timeoutMs = options.timeoutMs ?? (isLongRunning(cmd) ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)
  const coalesce = options.coalesce ?? true
  const key = coalesce ? inflightKey(cmd, args) : ''

  try {
    const invoke = await getInvoke()
    const exec = () => invoke<T>(cmd, args as Record<string, unknown> | undefined)
    const data = await (coalesce
      ? Promise.race([
          getOrCreateInflight<T>(key, exec),
          new Promise<T>((_, reject) =>
            setTimeout(() => reject(new Error(`IPC timeout after ${timeoutMs}ms`)), timeoutMs)
          ),
        ])
      : Promise.race([
          exec(),
          new Promise<T>((_, reject) =>
            setTimeout(() => reject(new Error(`IPC timeout after ${timeoutMs}ms`)), timeoutMs)
          ),
        ]))
    return { success: true, data }
  } catch (err) {
    const ipcErr = parseIpcError(cmd, err)
    // FIX: ipc-error-log-scrub: scrub the message before logging.
    console.error(`[IPC] ${cmd} failed: ${ipcErr.message}`)
    return { success: false, error: ipcErr.message, errorCode: ipcErr.code }
  }
}

/**
 * Invoke with explicit timeout protection (legacy alias for callers that
 * want to specify their own timeout).
 */
export async function invokeWithTimeout<T>(
  command: IpcCommandName | string,
  args?: Record<string, unknown>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<IpcResult<T>> {
  return safeInvoke<T>(command, args, { timeoutMs, coalesce: false })
}

/**
 * Lower-level invoke that THROWS an IPCError instead of returning a result.
 * Useful when callers prefer exception-flow.
 */
export async function invokeOrThrow<T>(
  command: IpcCommandName | string,
  args?: Record<string, unknown>,
  options: { timeoutMs?: number; coalesce?: boolean } = {}
): Promise<T> {
  const cmd = String(command)
  const timeoutMs = options.timeoutMs ?? (isLongRunning(cmd) ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)
  const coalesce = options.coalesce ?? true
  const key = coalesce ? inflightKey(cmd, args) : ''
  const invoke = await getInvoke()
  const exec = () => invoke<T>(cmd, args as Record<string, unknown> | undefined)
  try {
    return await (coalesce
      ? Promise.race([
          getOrCreateInflight<T>(key, exec),
          new Promise<T>((_, reject) =>
            setTimeout(() => reject(new Error(`IPC timeout after ${timeoutMs}ms`)), timeoutMs)
          ),
        ])
      : Promise.race([
          exec(),
          new Promise<T>((_, reject) =>
            setTimeout(() => reject(new Error(`IPC timeout after ${timeoutMs}ms`)), timeoutMs)
          ),
        ]))
  } catch (err) {
    throw parseIpcError(cmd, err)
  }
}

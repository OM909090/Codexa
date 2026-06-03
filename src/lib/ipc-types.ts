/**
 * IPC Type Contracts — Shared types for Tauri command boundaries.
 * These mirror the Rust structs in src-tauri/src/*.rs
 */

// ── File System ──
export interface FileEntry {
  path: string
  name: string
  type: 'file' | 'directory'
  size?: number
  modified?: number
}

export interface ReadDirResult {
  entries: FileEntry[]
  root_path: string
}

// ── Agent ──
export interface ToolCall {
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

// ── Browser ──
export interface BrowserStatus {
  status: string
  has_browser: boolean
  has_page: boolean
  url?: string
  last_error?: string
}

// ── Settings ──
export interface SettingsData {
  anthropic_api_key?: string
  openai_api_key?: string
  default_model?: string
  theme?: string
  font_size?: number
  tab_size?: number
}

// ── Terminal ──
export interface TerminalCreateRequest {
  id: string
  cwd: string
  shell?: string
}

export interface TerminalOutput {
  id: string
  data: string
}

// ── Error Wrapper ──
// FIX: ipc-error-payload: structured error fields. The IPC layer uses these
// to instantiate `IPCError` (see /lib/ipc.ts). Backwards-compatible —
// existing callers that only read `result.error` keep working.
export interface IpcResult<T = void> {
  success: boolean
  data?: T
  error?: string
  /** Machine-readable error code, e.g. `IPC_TIMEOUT`, `IPC_ERROR`. */
  errorCode?: string
}

export interface IpcErrorPayload {
  /** Machine-readable code. */
  code: string
  /** Human-readable, scrubbed message (no API keys, no full stacks). */
  message: string
  /** Whether the caller should retry or surface the error to the user. */
  recoverable: boolean
  /** The Tauri command that failed. */
  command: string
}

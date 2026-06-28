import type { ToolDefinitionWire } from '../provider/types'
import type { EventScope } from '@shared/types'

export interface ToolResult {
  text: string
  images?: string[]
  isError?: boolean
  meta?: Record<string, unknown>
  /** Unified diff (when the tool mutated a file). Rendered as an inline diff in the UI. */
  diff?: { path: string; diff: string; added: number; removed: number }
}

export interface ToolContext {
  signal: AbortSignal
  projectRoot: string
  taskId?: string
  toolId?: string
  scope?: EventScope
  /** V10: Sub-agent nesting depth (0 = top-level). Prevents infinite recursion. */
  depth?: number
}

export interface ToolRetryPolicy {
  /** Max attempts including the first try (1 = no retry, 3 = try twice on failure). */
  attempts: number
  /** Initial backoff delay; doubled per attempt. */
  backoffMs: number
}

/**
 * L-7: a function the ToolRegistry calls before executing a destructive
 * tool. It should resolve to `true` if the user allowed the call.
 * Wired by ChatService in main; not used by tests unless explicitly set.
 */
export interface ToolApprovalContext {
  toolName: string
  toolId: string
  taskId: string
  input: Record<string, unknown>
  destructive: boolean
  scope?: EventScope
}

export type ToolApprovalMode = 'destructive' | 'all'

export type ToolApprovalFn = (request: ToolApprovalContext) => Promise<boolean>

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
  execute: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>
  timeoutMs?: number
  /** Optional auto-retry policy for transient failures. */
  retry?: ToolRetryPolicy
  /**
   * L-7: when true, the ToolRegistry pauses execution and asks the user
   * to confirm via the approval modal before running this tool. The exact
   * behavior is driven by `settings.permissions.toolApprovalPolicy`:
   *  - 'auto': never asks
   *  - 'confirm-destructive': asks when this flag is set
   *  - 'confirm-all': asks for every tool (not just destructive)
   */
  destructive?: boolean
}

export function toWire(tools: ToolDefinition[]): ToolDefinitionWire[] {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))
}

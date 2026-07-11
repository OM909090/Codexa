import type { WorkspaceId } from '@shared/types'
import type { ToolResult } from '../contracts'

/**
 * A single executable tool surfaced to the model. Shared by the registry and
 * every builtin tool factory.
 *
 * `inputSchema` is a JSON Schema object describing the tool's parameters; the
 * registry forwards it verbatim as the `parameters` of an OpenAI/Anthropic
 * function definition. `workspaces` scopes which workspaces may see the tool
 * (`'all'` = every workspace). `destructive` flags tools that mutate state and
 * therefore may require approval before running.
 */
export interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly workspaces: WorkspaceId[] | 'all'
  readonly destructive: boolean
  /**
   * When true, the registry does NOT apply its per-tool timeout — for tools
   * that legitimately run long (e.g. orchestrating subagents). Abort still
   * propagates via the parent signal, so cancellation works. Defaults to false.
   */
  readonly longRunning?: boolean
  /**
   * Optional: produce a human-readable reason string for the destructive-tool
   * approval prompt, derived from the concrete input. Lets a tool warn about a
   * consequence the generic prompt can't convey — e.g. that a media send will
   * transmit a LOCAL FILE off-device (bugfix.md §2.2). Returning undefined
   * keeps the default prompt.
   */
  approvalReason?(input: Record<string, unknown>): string | undefined
  run(input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>
}

/** OpenAI/Anthropic-style function tool definition produced by `listFor`. */
export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

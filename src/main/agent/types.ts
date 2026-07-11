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
   * Optional per-tool timeout (ms) overriding the registry default. Fast local
   * reads can fail quicker; genuinely slow tools (deep web search) get more
   * headroom without opting out of the timeout entirely via `longRunning`.
   */
  readonly timeoutMs?: number
  /**
   * When true, the tool is a pure READ with no shared-state side effects and is
   * safe to run concurrently with other parallel-safe tools in the same turn.
   * Mutations, approval-gated tools, and shared-singleton tools (browser/
   * desktop) MUST leave this false so the orchestrator runs them serially.
   */
  readonly parallelSafe?: boolean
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

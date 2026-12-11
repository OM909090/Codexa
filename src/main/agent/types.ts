import type { WorkspaceId } from '@shared/types'
import type { ToolResult } from '../contracts'
import type { ToolExecutionContext } from './toolDispatchHelpers'

export type { ToolExecutionContext }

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
  /**
   * Whether this tool can change something the user cares about. Drives the
   * approval prompt under the `confirm-destructive` policy, so a mislabel here
   * is a silently missing prompt — not a cosmetic issue.
   *
   * This is the STATIC answer. A tool whose destructiveness depends on its
   * arguments must also implement `destructiveFor` and set this to the value for
   * the safe default (helper agents are harmless when they are
   * read-only but able to edit the project when one is granted `write`).
   */
  readonly destructive: boolean
  /**
   * Optional: decide destructiveness from the CONCRETE input, overriding
   * `destructive` for this one call.
   *
   * Mirrors `approvalReason` below — same per-input shape, same optionality — so
   * a tool that is safe by default but dangerous under a flag can say so instead
   * of having to choose between prompting always or never.
   */
  destructiveFor?(input: Record<string, unknown>): boolean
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
  /**
   * Optional OBSERVE-BEFORE-ASSERT gate (probe 2): after `run` reports success,
   * the registry calls this to READ BACK the effect from the system of record —
   * bytes on disk, row in DB, ack/receipt — before success is asserted to the
   * agent loop. Returning `{ observed: false }` converts the success into a
   * visible error ("claimed success but the effect was not observed — do not
   * advance"), which is what stops false completion: a write that threw
   * silently, a send with a dropped ack, a persist that never landed.
   *
   * Conservative by contract: only EXPLICIT negative evidence (the file is
   * gone, the content is absent) fails. An observation that itself errors
   * (transient read failure) PASSES with a logged warning — a failed read is
   * not proof of absence, and failing closed here would convert real successes
   * into errors. Tools without a `readBack` keep current behavior; their gap
   * is tracked in the verification matrix, never silently claimed.
   */
  readBack?(input: Record<string, unknown>, result: ToolResult): Promise<{ observed: boolean; detail?: string }>
  run(input: Record<string, unknown>, signal: AbortSignal, ctx?: ToolExecutionContext): Promise<ToolResult>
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

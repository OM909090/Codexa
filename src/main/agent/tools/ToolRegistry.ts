import type { WorkspaceId } from '@shared/types'
import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { IToolRegistry, ToolResult } from '../../contracts'
import type { Tool, ToolDefinition } from '../types'

const log = createLogger('tools:registry')

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * In-memory registry of executable tools.
 *
 * Tools are keyed by name. `listFor` projects the registry into the
 * OpenAI/Anthropic function-tool shape, filtered by workspace visibility.
 * `execute` runs a tool with a hard 30s timeout and normalises any thrown
 * error (or timeout) into a `ToolResult` with `isError: true` so the
 * orchestrator never has to try/catch around tool dispatch.
 */
export class ToolRegistry implements IToolRegistry {
  private readonly tools = new Map<string, Tool>()

  constructor(private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS) {}

  register(tool: Tool): void {
    const existing = this.tools.get(tool.name)
    if (existing && existing !== tool) {
      // Last-writer-wins would silently shadow a builtin with an MCP tool (or
      // vice-versa); at least surface it so a collision is diagnosable.
      log.warn(`tool name collision: "${tool.name}" is being overwritten`)
    }
    this.tools.set(tool.name, tool)
  }

  registerAll(tools: Tool[]): void {
    for (const tool of tools) this.register(tool)
  }

  /** Remove a tool (used to unregister MCP tools when a server disconnects). */
  unregister(name: string): void {
    this.tools.delete(name)
  }

  /** Remove every tool whose name starts with `prefix` (e.g. `mcp__github__`). */
  unregisterByPrefix(prefix: string): void {
    for (const name of [...this.tools.keys()]) {
      if (name.startsWith(prefix)) this.tools.delete(name)
    }
  }

  has(name: string): boolean {
    return this.tools.has(name)
  }

  /**
   * Whether a registered tool mutates state and should be gated behind
   * approval. Not part of `IToolRegistry`; the orchestrator consults it
   * structurally when present. Unknown tools are treated as non-destructive.
   */
  isDestructive(name: string, input?: Record<string, unknown>): boolean {
    const tool = this.tools.get(name)
    if (!tool) return false
    // A tool whose danger depends on its arguments gets to decide per call; the
    // static flag is the fallback. `input` is optional so callers that only know
    // the name (catalog filtering) still work.
    if (input && tool.destructiveFor) return tool.destructiveFor(input)
    return tool.destructive
  }

  /**
   * Optional human-readable approval reason for a tool given its concrete
   * input (e.g. "sends a LOCAL FILE off-device"). Consulted structurally by the
   * orchestrator/subagent approval build (bugfix.md §2.2). Undefined = use the
   * default prompt.
   */
  approvalReason(name: string, input: Record<string, unknown>): string | undefined {
    return this.tools.get(name)?.approvalReason?.(input)
  }

  listFor(workspace: WorkspaceId): ToolDefinition[] {
    const defs: ToolDefinition[] = []
    for (const tool of this.tools.values()) {
      if (!ToolRegistry.visibleIn(tool, workspace)) continue
      defs.push({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema
        }
      })
    }
    return defs
  }

  async execute(
    name: string,
    input: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<ToolResult> {
    const tool = this.tools.get(name)
    if (!tool) {
      logEvent('tool', 'unknown', { name }, 'warn')
      return { text: `Unknown tool: ${name}`, isError: true }
    }

    if (signal.aborted) {
      return { text: `Tool ${name} aborted before execution`, isError: true }
    }

    // Trace every dispatch (name + duration + outcome ONLY — never the input or
    // result body, which can carry file contents / secrets) so the log shows
    // exactly which tool ran, how long it took, and whether it failed. An error
    // is logged at `warn` (visible), a success stays debug-only (file trace).
    const startedAt = Date.now()
    logEvent('tool', 'start', { name })
    try {
      // Long-running tools (e.g. subagent orchestration) opt out of the hard
      // timeout — they'd otherwise be killed mid-flight. Abort still propagates.
      const result = tool.longRunning
        ? await tool.run(input, signal)
        : await this.withTimeout(tool, input, signal)
      logEvent(
        'tool',
        result.isError ? 'error' : 'end',
        { name, ms: Date.now() - startedAt, ok: !result.isError },
        result.isError ? 'warn' : 'debug'
      )
      return result
    } catch (err) {
      logEvent('tool', 'error', { name, ms: Date.now() - startedAt, error: errorMessage(err) }, 'warn')
      return { text: `Tool ${name} failed: ${errorMessage(err)}`, isError: true }
    }
  }

  /** Whether a registered tool is a pure read safe to run concurrently in a
   *  turn (consulted structurally by the orchestrator's parallel dispatch). */
  isParallelSafe(name: string): boolean {
    return this.tools.get(name)?.parallelSafe === true
  }

  /**
   * Whether a tool opted out of the registry timeout because it is expected to
   * run for a long time (subagent swarms, web search, …).
   *
   * Read by the voice runtime, which turns such a call into a detached task so
   * the assistant can narrate progress instead of going silent for a minute. The
   * information already exists here; this only exposes it, alongside the existing
   * `destructive` and `isParallelSafe` accessors.
   */
  isLongRunning(name: string): boolean {
    return this.tools.get(name)?.longRunning === true
  }

  private withTimeout(
    tool: Tool,
    input: Record<string, unknown>,
    parentSignal: AbortSignal
  ): Promise<ToolResult> {
    const controller = new AbortController()
    const onAbort = (): void => controller.abort()
    parentSignal.addEventListener('abort', onAbort, { once: true })

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutMs = tool.timeoutMs && tool.timeoutMs > 0 ? tool.timeoutMs : this.timeoutMs

    const timeout = new Promise<ToolResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve({
          text: `Tool ${tool.name} timed out after ${timeoutMs}ms`,
          isError: true
        })
      }, timeoutMs)
    })

    const execution = tool.run(input, controller.signal)
    // If the timeout wins the race, `execution` is still pending; a later
    // rejection from it would be an unhandledRejection (the race result already
    // resolved). It is discarded here — but COUNTED and traced, because this was
    // the single worst swallow in the repo: every tool-execution rejection that
    // lost the timeout race vanished with no record at all, so a tool that
    // consistently failed just after its deadline looked like a clean timeout.
    execution.catch((err) =>
      swallow(err, 'tool.rejected_after_timeout', { name: tool.name, timeoutMs }, 'warn')
    )

    return Promise.race([execution, timeout]).finally(() => {
      if (timer) clearTimeout(timer)
      parentSignal.removeEventListener('abort', onAbort)
    })
  }

  private static visibleIn(tool: Tool, workspace: WorkspaceId): boolean {
    // Each tool's `workspaces` field is the SINGLE source of truth for where it
    // is exposed — there is no blanket per-workspace override. This is what
    // makes the per-tool restrictions actually hold:
    //   • assistant / code / telegram are owner-driven surfaces and list the
    //     full capability set (file, shell, search, web, desktop + browser
    //     control, subagents/swarm, MCP, memory, media).
    //   • whatsapp is the external-contact surface: it lists every capability
    //     tool EXCEPT the device-control ones (`desktop_*` / `browser_*`), so an
    //     external contact can never drive the owner's screen or embedded
    //     browser. That exclusion is expressed by those tools simply omitting
    //     'whatsapp' from their `workspaces` array.
    // Runtime gates still apply on top of visibility (e.g. `say` is hidden on
    // non-voice turns, screenshots on non-vision models, destructive tools are
    // approval-prompted in the UI workspaces).
    return tool.workspaces === 'all' || tool.workspaces.includes(workspace)
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { IToolRegistry, ToolResult } from '../../contracts'
import type { Tool, ToolDefinition } from '../types'
import { toolGroupOf, toolVisibleForGroups } from './toolGroups'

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
   * Resolve a possibly-mangled tool name to the exact registered one.
   *
   * A model often reproduces an MCP tool name from MEMORY (the skill / system
   * prompt / tool descriptions taught it the awkward `mcp__<id>__<tool>` token)
   * instead of copying the exact catalog entry, and normalizes the doubled
   * namespace underscores down to single ones → `mcp_<id>_<tool>`. That purely
   * cosmetic diff otherwise fails the verbatim {@link has} lookup, so a
   * perfectly good call is thrown away as "Unknown tool" even though the tool is
   * registered and ready.
   *
   * Strategy, fail-safe by construction:
   *   1. exact match wins immediately;
   *   2. else match a registered tool whose underscore-RUNS collapse to the same
   *      key — but ONLY when that collapsed key is UNIQUE, so an ambiguous guess
   *      is never silently mis-dispatched to the wrong tool.
   * Returns the canonical registered name, or `undefined` when nothing resolves.
   */
  resolve(name: string): string | undefined {
    if (this.tools.has(name)) return name
    const collapse = (s: string): string => s.replace(/_+/g, '_')
    const key = collapse(name)
    let match: string | undefined
    for (const registered of this.tools.keys()) {
      if (collapse(registered) !== key) continue
      if (match) return undefined // ambiguous — refuse to guess
      match = registered
    }
    return match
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

  /**
   * Project the registry into the OpenAI/Anthropic function-tool shape, filtered
   * by workspace visibility AND — when `activeGroups` is provided — by lazy tool
   * groups: CORE tools are always included, and a tool behind a lazy group is
   * included only when that group is in `activeGroups`. Pass `undefined` (the
   * default) to get the FULL catalog with no lazy gating (subagents/tests, and
   * any caller that has not opted into lazy loading).
   *
   * `partitioned` names the MCP servers whose tools load BY DOMAIN; their tools
   * are admitted only by an explicit `mcp:<server>` / `mcp:<server>:<domain>`
   * selector, never by blanket `mcp`. Absent ⇒ legacy blanket behavior.
   */
  listFor(
    workspace: WorkspaceId,
    activeGroups?: ReadonlySet<string>,
    partitioned?: ReadonlySet<string>
  ): ToolDefinition[] {
    const defs: ToolDefinition[] = []
    for (const tool of this.tools.values()) {
      if (!ToolRegistry.visibleIn(tool, workspace)) continue
      if (!toolVisibleForGroups(tool.name, activeGroups, workspace, partitioned)) continue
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

    // AUTHORIZATION, not just visibility.
    //
    // `visibleIn` was applied ONLY when building the tool list handed to the model
    // (`listFor`), and this method took no workspace at all — so a tool's
    // `workspaces` array filtered what the model was TOLD about and never checked
    // what it was ALLOWED to run. Any tool_call naming a registered tool executed,
    // whatever surface it came from.
    //
    // That gap matters most on `whatsapp`, the one surface a third party drives:
    // `computer_use_*` and the browser tools deliberately omit 'whatsapp' from
    // their `workspaces`, and the comment on `visibleIn` claimed that omission was
    // what stopped "an external contact driving the owner's screen". It was not —
    // a model only has to emit the name, which a prompt-injected message can
    // supply verbatim and a hallucinating model produces by accident.
    //
    // The workspace comes from the orchestrator-injected `__workspace` (present on
    // every tool input, and the same value the jail and approval checks read). It
    // is VALIDATED, not trusted: an absent or unrecognized value is refused for a
    // workspace-restricted tool, so this fails CLOSED.
    if (tool.workspaces !== 'all') {
      const raw = input.__workspace
      const workspace = WORKSPACE_IDS.find((w) => w === raw)
      if (!workspace || !ToolRegistry.visibleIn(tool, workspace)) {
        logEvent('tool', 'denied', { name, workspace: String(raw ?? '(none)') }, 'warn')
        return { text: `Tool ${name} is not available in this workspace.`, isError: true }
      }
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
      // INTENT SNAPSHOT (probe 2 — intentPreservedAcrossRetry). Freeze the
      // dispatched input so the run holds the ORIGINAL intent, not a working
      // copy a tool could mutate mid-flight: any retry replays this frozen
      // snapshot rather than mutated partial state. No builtin mutates its
      // input (verified by grep); a future tool that tries throws HERE, inside
      // the try, and surfaces as a visible error instead of silently corrupting
      // the intent every later retry would replay.
      const intentSnapshot: Record<string, unknown> = Object.freeze({ ...input })
      // Long-running tools (e.g. subagent orchestration) opt out of the hard
      // timeout — they'd otherwise be killed mid-flight. Abort still propagates.
      const result = tool.longRunning
        ? await tool.run(intentSnapshot, signal)
        : await this.withTimeout(tool, intentSnapshot, signal)
      // OBSERVE-BEFORE-ASSERT (probe 2 — effectObserved/readBack). A tool that
      // reports success must have its effect OBSERVED in the system of record
      // before the loop advances on it. Tools that declare `readBack` get it
      // enforced here — the single dispatch choke point every caller (typed
      // turns, helper agents, channels) passes through, so no path can skip
      // the gate. Unobserved success becomes a VISIBLE error, never a silent
      // advance: that conversion is the whole point (failure must be visible).
      if (!result.isError && tool.readBack) {
        let observation: { observed: boolean; detail?: string }
        try {
          observation = await tool.readBack(intentSnapshot, result)
        } catch (err) {
          // The OBSERVATION failed, not the effect: a read that errors is not
          // proof of absence. Pass with a logged warning (fail-loud, per the
          // readBack contract) rather than converting a real success to error.
          logEvent('tool', 'readback_unavailable', { name }, 'warn')
          swallow(err, 'tool.readback_failed', { name }, 'warn')
          observation = { observed: true }
        }
        if (!observation.observed) {
          const text =
            `Tool ${name} reported success, but its effect was NOT observed` +
            `${observation.detail ? ` (${observation.detail})` : ''}. ` +
            `Do not advance on this result — retry the call or verify manually.`
          logEvent('tool', 'effect_unobserved', { name }, 'warn')
          return { ...result, text, isError: true }
        }
      }
      logEvent(
        'tool',
        result.isError ? 'error' : 'end',
        {
          name,
          ms: Date.now() - startedAt,
          ok: !result.isError,
          // On FAILURE, carry the reason. A tool that RETURNS `{isError:true}` used
          // to log only `ok=false`, while the `catch` below logged `error=…` — so
          // every failure that came back as a value instead of a throw was
          // textless in the log. That is the majority of them: an MCP tool answers
          // with an error result, and the whole diagnosis then lived only in the
          // model's transcript. A run of `mcp__cua-driver__click ms=3 ok=false`
          // was indistinguishable from a driver outage, a rejected argument and a
          // stale element index.
          //
          // Only on the error path, and `logEvent` truncates every value to 200
          // chars — so this keeps the deliberate rule that a SUCCESS body (which
          // can carry file contents / secrets) is never logged.
          ...(result.isError && result.text ? { error: result.text } : {})
        },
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
    // Each tool's `workspaces` field is the source of truth for where it is
    // exposed. Used by BOTH `listFor` (what the model is told about) and
    // `execute` (what it is permitted to run), so a tool hidden here cannot be
    // dispatched either.
    if (tool.workspaces === 'all') return true
    // OWNER OPT-IN: the WhatsApp agent is granted the SAME capability set as the
    // `assistant` workspace — every tool the assistant can see (file, shell,
    // search, web, device + browser control, subagents, MCP, memory, media) PLUS
    // its own whatsapp-only messaging tools. The owner chose to run the WhatsApp
    // agent autonomously (see WORKSPACE_AUTONOMY.whatsapp = 'owner'); the contact
    // allowlist is the entry gate, and the credential scan + path jail
    // (HARD_ISOLATED_WORKSPACES) remain in force on top of this.
    //
    // EXCEPT desktop control. The assistant rule used
    // to hand WhatsApp `computer_use_*` / `mcp__cua-driver__*` (drive the owner's
    // screen) — to a surface a third party drives. Those are
    // withheld here, which also withholds them from `execute`.
    if (workspace === 'whatsapp') {
      if (!tool.workspaces.includes('whatsapp') && isWhatsAppWithheld(tool.name)) return false
      return tool.workspaces.includes('whatsapp') || tool.workspaces.includes('assistant')
    }
    return tool.workspaces.includes(workspace)
  }
}

/**
 * Assistant tools the WhatsApp agent does NOT inherit (see `visibleIn`):
 *   • anything that COMMANDS the owner's other agents or runs work unattended on
 *     his behalf — `message_agent` / `send_file` to an agent / subagents /
 *     self-scheduled wakes. The owner's assistant HAS desktop control, so a
 *     contact able to hand it a task would have desktop control by proxy;
 *   • desktop UI that waits on the owner (`ask_questions`) or reports into his
 *     Control Room (`report_issue`).
 */
const WHATSAPP_WITHHELD = new Set([
  'message_agent',
  'send_file',
  'schedule_wake',
  'ask_questions',
  'report_issue',
  // Subagent teams (TeamTools). The lead tools launch/steer owner-side agents
  // that run with the full assistant toolset; the member tools only make sense
  // inside such a team. TeamService refuses a WhatsApp team at spawn time, but a
  // tool the agent can see and not use is still a tool it will try.
  'spawn_subagents',
  'check_subagents',
  'message_subagents',
  'resume_subagents',
  'stop_subagents',
  'team_update',
  'team_post',
  'team_read',
  'team_declare',
  // Live background tasks (LiveTools): unattended workers with shell/desktop/
  // browser access, plus `open_app` on the owner's desktop — exactly the
  // "runs work unattended on his behalf" class described above.
  'delegate_task',
  'check_tasks',
  'answer_subagent',
  'steer_task',
  'cancel_task',
  'report_progress',
  'ask_parent',
  'open_app'
])

function isWhatsAppWithheld(name: string): boolean {
  const group = toolGroupOf(name)
  return group === 'computer' || WHATSAPP_WITHHELD.has(name)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

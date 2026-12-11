import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'
import { isOwnerPrivilegedInput } from '@shared/waMaster'
import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { errorMessage } from '@shared/utils'
import type { IToolRegistry, ToolResult } from '../../contracts'
import type { Tool, ToolDefinition, ToolExecutionContext } from '../types'
import { extractLegacyContext } from '../toolDispatchHelpers'
import { toolGroupOf, toolVisibleForGroups } from './toolGroups'

const log = createLogger('tools:registry')

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Universal soft ceiling for any single tool's returned text.
 * Outputs exceeding this limit are NEVER silently truncated: the full text is
 * spilled to a file on disk and a structured footer with the exact file path
 * and byte/line counts is appended so the agent can inspect the remainder.
 */
export const TOOL_OUTPUT_CEILING_CHARS = 16_000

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
   * Logs ambiguous candidates at `warn` level so silent MCP collisions are diagnosable.
   */
  resolve(name: string): string | undefined {
    if (this.tools.has(name)) return name
    const collapse = (s: string): string => s.replace(/_+/g, '_')
    const key = collapse(name)
    const candidates: string[] = []
    for (const registered of this.tools.keys()) {
      if (collapse(registered) === key) candidates.push(registered)
    }
    if (candidates.length === 1) return candidates[0]
    if (candidates.length > 1) {
      log.warn('ambiguous mangled tool name — refusing to guess', { requested: name, candidates })
      logEvent('tool', 'resolve_ambiguous', { requested: name, candidates }, 'warn')
    }
    return undefined
  }

  /**
   * Whether a registered tool mutates state and should be gated behind
   * approval. Not part of `IToolRegistry`; the orchestrator consults it
   * structurally when present. Unknown tools are treated as non-destructive.
   */
  isDestructive(name: string, input?: Record<string, unknown>): boolean {
    const tool = this.tools.get(name)
    if (!tool) return false
    if (input && tool.destructiveFor) return tool.destructiveFor(input)
    return tool.destructive
  }

  /**
   * Optional human-readable approval reason for a tool given its concrete
   * input (e.g. "sends a LOCAL FILE off-device").
   */
  approvalReason(name: string, input: Record<string, unknown>): string | undefined {
    return this.tools.get(name)?.approvalReason?.(input)
  }

  /**
   * Project the registry into the OpenAI/Anthropic function-tool shape, filtered
   * by workspace visibility AND — when `activeGroups` is provided — by lazy tool
   * groups. When `ownerPrivileged` is true on `whatsapp` (e.g. `whatsapp#wa-master`
   * or an owner-driven relay), full owner tools (`write_file`, `edit_file`,
   * `run_command`, `spawn_subagents`, etc.) are exposed alongside WhatsApp tools.
   *
   * `activeGroups` omitted ⇒ the FULL catalog. That is for catalog ENUMERATION
   * only (the live capability manifest, the Code Mode tool index, the
   * `load_tools` menu) — no production RUN offers tools this way; the
   * Orchestrator always passes an explicit set (see `activeGroupsFor`).
   */
  listFor(
    workspace: WorkspaceId,
    activeGroups?: ReadonlySet<string>,
    partitioned?: ReadonlySet<string>,
    ownerPrivileged = false
  ): ToolDefinition[] {
    const defs: ToolDefinition[] = []
    for (const tool of this.tools.values()) {
      if (!ToolRegistry.visibleIn(tool, workspace, ownerPrivileged)) continue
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
    signal: AbortSignal,
    ctx?: ToolExecutionContext
  ): Promise<ToolResult> {
    const tool = this.tools.get(name)
    if (!tool) {
      logEvent('tool', 'unknown', { name }, 'warn')
      return { text: `Unknown tool: ${name}`, isError: true }
    }

    const ownerPrivileged = ctx?.ownerRelay === true || isOwnerPrivilegedInput(input)

    const rawWorkspace = ctx?.workspace ?? input.__workspace
    const workspace = WORKSPACE_IDS.find((w) => w === rawWorkspace)
    if (tool.workspaces !== 'all' || (workspace === 'whatsapp' && !ownerPrivileged)) {
      if (!workspace || !ToolRegistry.visibleIn(tool, workspace, ownerPrivileged)) {
        logEvent('tool', 'denied', { name, workspace: String(rawWorkspace ?? '(none)') }, 'warn')
        return { text: `Tool ${name} is not available in this workspace.`, isError: true }
      }
    }

    if (signal.aborted) {
      return { text: `Tool ${name} aborted before execution`, isError: true }
    }

    const resolvedCtx = ctx ?? extractLegacyContext(input, workspace)
    const startedAt = Date.now()
    logEvent('tool', 'start', { name })
    try {
      const intentSnapshot: Record<string, unknown> = Object.freeze({ ...input })
      const result = tool.longRunning
        ? await tool.run(intentSnapshot, signal, resolvedCtx)
        : await this.withTimeout(tool, intentSnapshot, signal, resolvedCtx)
      if (!result.isError && tool.readBack) {
        let observation: { observed: boolean; detail?: string }
        try {
          observation = await tool.readBack(intentSnapshot, result)
        } catch (err) {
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
          ...(result.isError && result.text ? { error: result.text } : {})
        },
        result.isError ? 'warn' : 'debug'
      )
      return applyOutputCeiling(name, tool, input, result)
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
    parentSignal: AbortSignal,
    ctx?: ToolExecutionContext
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

    const execution = tool.run(input, controller.signal, ctx)
    execution.catch((err) =>
      swallow(err, 'tool.rejected_after_timeout', { name: tool.name, timeoutMs }, 'warn')
    )

    return Promise.race([execution, timeout]).finally(() => {
      if (timer) clearTimeout(timer)
      parentSignal.removeEventListener('abort', onAbort)
    })
  }

  private static visibleIn(tool: Tool, workspace: WorkspaceId, ownerPrivileged = false): boolean {
    if (workspace === 'whatsapp') {
      // Master WhatsApp Agent (`whatsapp#wa-master`) and owner-relayed turns run
      // on behalf of the local owner and receive full system + assistant + code +
      // whatsapp tools without third-party withholding.
      if (ownerPrivileged) {
        if (tool.workspaces === 'all') return true
        return (
          tool.workspaces.includes('whatsapp') ||
          tool.workspaces.includes('assistant') ||
          tool.workspaces.includes('code')
        )
      }
      // Non-privileged WhatsApp turns (external contacts) NEVER inherit
      // `'assistant'` tools wholesale and are blocked from `WHATSAPP_WITHHELD`
      // even if a tool declares `workspaces: 'all'`.
      if (isWhatsAppWithheld(tool.name)) return false
      if (tool.workspaces === 'all') return true
      return tool.workspaces.includes('whatsapp')
    }
    if (tool.workspaces === 'all') return true
    return tool.workspaces.includes(workspace)
  }
}

/**
 * Tools an external WhatsApp contact worker must NEVER access (defense-in-depth):
 *   • anything that commands the owner's other agents or runs work unattended on
 *     their behalf (`message_agent`, `send_file`, `schedule_wake`, subagents);
 *   • desktop UI that waits on the owner (`ask_questions`) or reports into Control Room;
 *   • raw file mutation / shell execution / app lifecycle / MCP & skill installation.
 */
const WHATSAPP_WITHHELD = new Set([
  'message_agent',
  'send_file',
  'schedule_wake',
  'ask_questions',
  'report_issue',
  'spawn_subagents',
  'check_subagents',
  'message_subagents',
  'resume_subagents',
  'stop_subagents',
  'team_update',
  'team_post',
  'team_read',
  'team_declare',
  'delegate_task',
  'check_tasks',
  'answer_subagent',
  'steer_task',
  'cancel_task',
  'report_progress',
  'ask_parent',
  'open_app',
  'write_file',
  'edit_file',
  'edit_many',
  'run_command',
  'check_command',
  'terminate_command',
  'render_document',
  'publish_shared_note',
  'restart_codexa',
  'install_mcp_server',
  'register_mcp_server',
  'install_marketplace_skill',
  'install_skill_repo',
  'launch_collaborative_team'
])

function isWhatsAppWithheld(name: string): boolean {
  const group = toolGroupOf(name)
  return group === 'computer' || WHATSAPP_WITHHELD.has(name)
}

function resolveOutputCeiling(tool: Tool, input: Record<string, unknown>): number {
  const override = (tool as { outputCeilingChars?: unknown }).outputCeilingChars ?? input.__outputCeilingChars
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override)
  }
  return TOOL_OUTPUT_CEILING_CHARS
}

function applyOutputCeiling(
  name: string,
  tool: Tool,
  input: Record<string, unknown>,
  result: ToolResult
): ToolResult {
  const text = result.text
  if (typeof text !== 'string') return result
  const ceiling = resolveOutputCeiling(tool, input)
  if (text.length <= ceiling) return result

  const totalChars = text.length
  const totalLines = text.split('\n').length

  const headRaw = text.slice(0, ceiling)
  const lastNewline = headRaw.lastIndexOf('\n')
  const cutAt = lastNewline >= Math.floor(ceiling * 0.7) ? lastNewline : ceiling
  const kept = text.slice(0, cutAt)
  const keptLines = kept.length === 0 ? 0 : kept.split('\n').length
  const omittedChars = totalChars - kept.length
  const omittedLines = Math.max(0, totalLines - keptLines)

  const safeToolName = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'tool'
  const timestamp = Date.now()
  const rand4 = randomBytes(2).toString('hex')
  const rawSpillDir = typeof input.__spillDir === 'string' ? input.__spillDir.trim() : ''
  const spillDir = rawSpillDir
    ? join(rawSpillDir, '.codexa-tool-outputs')
    : join(tmpdir(), 'codexa-tool-outputs')
  const filePath = join(spillDir, `${safeToolName}-${timestamp}-${rand4}.txt`)

  try {
    mkdirSync(spillDir, { recursive: true })
    writeFileSync(filePath, text, 'utf8')
    const footer =
      `\n\n--- [TOOL OUTPUT CEILING: ${totalChars} chars / ${totalLines} lines total; ${omittedChars} chars / ${omittedLines} lines omitted] ---\n` +
      `Full output was saved to \`${filePath}\` so nothing is lost. ` +
      `Use \`read_file\` (with \`startLine\`/\`endLine\`) or \`search_files\` on that path if you need to inspect or verify the remaining content — never guess omitted lines.`
    logEvent('tool', 'output_spilled', { name, totalChars, totalLines, omittedChars, omittedLines, filePath }, 'debug')
    return { ...result, text: kept + footer }
  } catch (spillErr) {
    swallow(spillErr, 'tool.output_spill_failed', { name, filePath }, 'warn')
    const footer =
      `\n\n--- [TOOL OUTPUT TRUNCATED: ${totalChars} chars / ${totalLines} lines total; ${omittedChars} chars / ${omittedLines} lines omitted] ---\n` +
      `Warning: could not spill full output to disk (${errorMessage(spillErr)}). ` +
      `Do not guess omitted lines — narrow your command or query to inspect the remaining content.`
    return { ...result, text: kept + footer }
  }
}



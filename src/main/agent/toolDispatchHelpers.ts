import { sessionIdForScopeKey, type WorkspaceId } from '@shared/types'
import type { ITeamRunHooks, IToolRegistry, LiveRunRef, ToolResult } from '../contracts'

/**
 * Typed execution context passed alongside model-supplied tool arguments so
 * tools can consume trusted runtime metadata without prefix-scraping `input`.
 *
 * Legacy tools that still read `__scope` / `__workspace` / `__taskId` from
 * `input` continue to receive those injected fields via
 * {@link attachLegacyContextFields} for backwards compatibility.
 */
export interface ToolExecutionContext {
  readonly scope: string
  readonly workspace: WorkspaceId
  readonly conversationId: string
  readonly sessionId: string
  readonly taskId: string
  readonly toolId: string
  readonly seeMcpTools: boolean
  readonly subAgentId?: string
  readonly spillDir?: string
  readonly step?: number
  readonly ownerRelay?: boolean
}

export interface BuildToolContextParams {
  memoryKey: string
  sessionId?: string
  workspace: WorkspaceId
  taskId: string
  toolId: string
  seeMcpTools: boolean
  subAgentId?: string
  spillDir?: string
  step?: number
  ownerRelay?: boolean
}

/** Construct a frozen {@link ToolExecutionContext} from trusted orchestrator state. */
export function buildToolExecutionContext(params: BuildToolContextParams): ToolExecutionContext {
  const conversationId = params.memoryKey.includes('#')
    ? params.memoryKey.slice(params.memoryKey.indexOf('#') + 1)
    : ''
  const sessionId = params.sessionId ?? sessionIdForScopeKey(params.memoryKey) ?? conversationId
  return Object.freeze({
    scope: params.memoryKey,
    workspace: params.workspace,
    conversationId,
    sessionId,
    taskId: params.taskId,
    toolId: params.toolId,
    seeMcpTools: params.seeMcpTools,
    ...(params.subAgentId ? { subAgentId: params.subAgentId } : {}),
    ...(params.spillDir ? { spillDir: params.spillDir } : {}),
    ...(params.step !== undefined ? { step: params.step } : {}),
    ...(params.ownerRelay ? { ownerRelay: true } : {})
  })
}

/** Merge trusted {@link ToolExecutionContext} into sanitized `modelInput` as
 *  legacy `__`-prefixed fields so existing builtin tools remain 100% compatible. */
export function attachLegacyContextFields(
  modelInput: Record<string, unknown>,
  ctx: ToolExecutionContext
): Record<string, unknown> {
  return {
    ...modelInput,
    __scope: ctx.scope,
    __workspace: ctx.workspace,
    __conversationId: ctx.conversationId,
    __sessionId: ctx.sessionId,
    ...(ctx.subAgentId ? { __subAgentId: ctx.subAgentId } : {}),
    ...(ctx.spillDir ? { __spillDir: ctx.spillDir } : {}),
    __taskId: ctx.taskId,
    __toolId: ctx.toolId,
    __seeMcpTools: ctx.seeMcpTools,
    ...(ctx.step !== undefined ? { __step: ctx.step } : {}),
    ...(ctx.ownerRelay ? { __ownerRelay: true } : {})
  }
}

/** Best-effort extraction of a {@link ToolExecutionContext} from legacy
 *  `__`-prefixed fields when a caller invokes `ToolRegistry.execute` directly
 *  without passing an explicit `ctx` argument. */
export function extractLegacyContext(
  input: Record<string, unknown>,
  workspace?: WorkspaceId
): ToolExecutionContext | undefined {
  const ws = workspace ?? (typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined)
  if (!ws) return undefined
  const scope = typeof input.__scope === 'string' ? input.__scope : ws
  const conversationId = typeof input.__conversationId === 'string' ? input.__conversationId : ''
  const sessionId = typeof input.__sessionId === 'string' ? input.__sessionId : conversationId
  const taskId = typeof input.__taskId === 'string' ? input.__taskId : ''
  const toolId = typeof input.__toolId === 'string' ? input.__toolId : ''
  const seeMcpTools = input.__seeMcpTools === true
  const subAgentId = typeof input.__subAgentId === 'string' ? input.__subAgentId : undefined
  const spillDir = typeof input.__spillDir === 'string' ? input.__spillDir : undefined
  const step = typeof input.__step === 'number' ? input.__step : undefined
  const ownerRelay = input.__ownerRelay === true ? true : undefined
  return Object.freeze({
    scope,
    workspace: ws,
    conversationId,
    sessionId,
    taskId,
    toolId,
    seeMcpTools,
    ...(subAgentId ? { subAgentId } : {}),
    ...(spillDir ? { spillDir } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(ownerRelay ? { ownerRelay } : {})
  })
}

export interface ToolDispatchPolicyParams {
  taskId: string
  toolName: string
  modelInput: Record<string, unknown>
  rawInput: Record<string, unknown>
  parseErrorKey: string
  toolAllowed: (name: string) => boolean
  registry: Pick<IToolRegistry, 'has'>
  teamHooks?: ITeamRunHooks
  live?: LiveRunRef
  unknownToolHelp: (name: string) => string
}

/**
 * Pure pre-execution policy gate extracted from `Orchestrator.handleToolCall`.
 * Evaluates workspace/live/team allowlists, per-call team vetoes, tool existence,
 * and malformed JSON argument rejection in deterministic order.
 * Returns a denial {@link ToolResult} when blocked, or `null` to proceed.
 */
export function evaluateToolDispatchPolicy(params: ToolDispatchPolicyParams): ToolResult | null {
  const { taskId, toolName, modelInput, rawInput, parseErrorKey, toolAllowed, registry, teamHooks, live, unknownToolHelp } = params

  if (!toolAllowed(toolName)) {
    const deniedByTeam = Boolean(teamHooks && !teamHooks.allows(taskId, toolName))
    const text = deniedByTeam
      ? `Tool ${toolName} is not permitted for your current team role or collaborative phase.`
      : live?.role === 'worker'
        ? `Tool ${toolName} is not available to a background task. Do the work with your own tools, or say in your report what is missing.`
        : live?.role === 'main'
          ? `Tool ${toolName} is not yours to call — delegate_task the work instead, and answer the owner meanwhile.`
          : `Tool ${toolName} is only available in a live voice session.`
    return { text, isError: true }
  }

  const veto = teamHooks?.vetCall(taskId, toolName, modelInput) ?? null
  if (veto) {
    return { text: veto, isError: true }
  }

  if (!registry.has(toolName)) {
    return { text: unknownToolHelp(toolName), isError: true }
  }

  if (rawInput[parseErrorKey]) {
    return {
      text: `Tool ${toolName}: arguments were not valid JSON. Re-issue the call with a well-formed JSON object.`,
      isError: true
    }
  }

  return null
}

import { toWire, type ToolDefinition, type ToolContext, type ToolResult, type ToolRetryPolicy, type ToolApprovalFn, type ToolApprovalMode } from '../types'
import type { ToolDefinitionWire } from '../../provider/types'
import { createLogger } from '@shared/logger'

const log = createLogger('tool-registry')

/**
 * Patterns we treat as transient and auto-retry. Conservative on purpose:
 * false positives cost latency; false negatives are just the existing behavior.
 */
const TRANSIENT_PATTERNS: RegExp[] = [
  /timed out/i,
  /ETIMEDOUT/,
  /ECONNRESET/,
  /ECONNREFUSED/,
  /EAI_AGAIN/,
  /ENETUNREACH/,
  /EPIPE/,
  /EAGAIN/,
  /ENOTFOUND/,
  /EBUSY/,
  /EPERM/i,
  /resource temporarily unavailable/i
]

function isTransient(err: string): boolean {
  return TRANSIENT_PATTERNS.some((p) => p.test(err))
}

function validateInput(input: Record<string, unknown>, schema: ToolDefinition['inputSchema']): string | null {
  const required = schema.required ?? []
  for (const field of required) {
    if (input[field] === undefined || input[field] === null) {
      return `Missing required field: '${field}'`
    }
    if (typeof input[field] === 'string' && input[field] === '') {
      return `Missing required field: '${field}' (empty string)`
    }
  }
  if (schema.properties) {
    for (const [key, value] of Object.entries(schema.properties)) {
      if (input[key] === undefined) continue
      const prop = value as { type?: string }
      if (prop.type === 'string' && typeof input[key] !== 'string') return `Field '${key}' must be a string`
      if (prop.type === 'number' && typeof input[key] !== 'number') return `Field '${key}' must be a number`
      if (prop.type === 'boolean' && typeof input[key] !== 'boolean') return `Field '${key}' must be a boolean`
    }
  }
  return null
}

async function withRetry<T>(
  fn: () => Promise<T>,
  policy: ToolRetryPolicy,
  isAbort: () => boolean
): Promise<T> {
  let lastErr: unknown
  for (let attempt = 1; attempt <= policy.attempts; attempt++) {
    if (isAbort()) throw new Error('Cancelled.')
    try {
      return await fn()
    } catch (e) {
      lastErr = e
      const msg = (e as Error)?.message ?? String(e)
      if (!isTransient(msg) || attempt === policy.attempts) break
      const backoff = policy.backoffMs * Math.pow(2, attempt - 1)
      await new Promise((r) => setTimeout(r, backoff))
    }
  }
  throw lastErr
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>()
  private wireCache: ToolDefinitionWire[] | null = null
  /**
   * L-7: optional approval gate. If set, the registry consults it before
   * executing a tool marked `destructive: true`. The function should
   * resolve to `true` if the user allowed the call, `false` otherwise.
   */
  private approvalFn: ToolApprovalFn | null = null
  private approvalMode: ToolApprovalMode = 'destructive'

  setApprovalGate(fn: ToolApprovalFn | null, mode: ToolApprovalMode = 'destructive'): void {
    this.approvalFn = fn
    this.approvalMode = mode
  }

  getApprovalFn(): ToolApprovalFn | null {
    return this.approvalFn
  }

  register(tool: ToolDefinition): void {
    if (!tool.name || typeof tool.name !== 'string') {
      throw new Error('Tool must have a non-empty string name')
    }
    if (typeof tool.execute !== 'function') {
      throw new Error(`Tool '${tool.name}' must have an execute function`)
    }
    if (!tool.inputSchema || tool.inputSchema.type !== 'object') {
      throw new Error(`Tool '${tool.name}' must have an inputSchema with type: 'object'`)
    }
    if (this.tools.has(tool.name)) {
      log.warn(`overwriting existing tool '${tool.name}'`)
    }
    this.tools.set(tool.name, tool)
    this.wireCache = null
  }

  registerAll(tools: ToolDefinition[]): void {
    for (const t of tools) this.register(t)
  }

  unregister(name: string): boolean {
    const removed = this.tools.delete(name)
    if (removed) this.wireCache = null
    return removed
  }

  unregisterByPrefix(prefix: string): number {
    let removed = 0
    for (const name of [...this.tools.keys()]) {
      if (name.startsWith(prefix)) {
        this.tools.delete(name)
        removed++
      }
    }
    if (removed > 0) this.wireCache = null
    return removed
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()]
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  toWireFormat(): ToolDefinitionWire[] {
    if (!this.wireCache) this.wireCache = toWire(this.list())
    return this.wireCache
  }

  async execute(name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name)
    if (!tool) return { text: `Error: unknown tool '${name}'`, isError: true } as ToolResult

    // Validate input against schema before execution
    const validationError = validateInput(input, tool.inputSchema)
    if (validationError) {
      return { text: `Error executing '${name}': ${validationError}`, isError: true } as ToolResult
    }

    const timeoutMs = tool.timeoutMs ?? 30_000
    const retry = tool.retry ?? { attempts: 1, backoffMs: 0 }
    const approvalFn = this.approvalFn

    const executeWithApproval = async (): Promise<ToolResult> => {
      // Approval gate inside retry loop — every retry attempt re-asks
      const needsApproval = approvalFn && (this.approvalMode === 'all' || tool.destructive)
      if (needsApproval) {
        try {
          const approved = await approvalFn({
            toolName: name,
            toolId: ctx.toolId ?? name,
            taskId: ctx.taskId ?? 'unknown-task',
            input,
            destructive: !!tool.destructive,
            scope: ctx.scope
          })
          if (!approved) return { text: `Cancelled by user: '${name}' was not approved.`, isError: true } as ToolResult
        } catch (e) {
          return { text: `Approval gate error: ${(e as Error).message}`, isError: true } as ToolResult
        }
      }
      return await tool.execute(input, ctx)
    }

    try {
      const result = await withRetry(
        () => withTimeout(executeWithApproval(), timeoutMs),
        retry,
        () => ctx.signal.aborted
      )
      return result
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e)
      if (ctx.signal.aborted) return { text: 'Cancelled.', isError: true } as ToolResult
      // Treat a thrown error from the tool as an error result so the LLM can
      // see a structured failure (not a transport-level rejection).
      return { text: `Error executing '${name}': ${msg}`, isError: true } as ToolResult
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    })
  ]).finally(() => clearTimeout(timer))
}
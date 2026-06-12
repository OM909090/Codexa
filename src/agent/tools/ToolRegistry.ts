// src/agent/tools/ToolRegistry.ts
import { ToolDefinition, ToolCall, ToolResult, ToolDefinitionSchema } from '../types'
import { EventEmitter } from 'eventemitter3'
import { truncate } from '../../utils/helpers'

export type ToolExecutorFn = (
  input: Record<string, unknown>,
  context: { agentId: string; projectRoot: string; conversationId: string }
) => Promise<string>

interface RegisteredTool {
  definition: ToolDefinition
  executor: ToolExecutorFn
}

const MAX_HISTORY = 500
const MAX_CONCURRENT_EXECUTIONS = 16
const RATE_LIMIT_PER_MINUTE = 120

export class ToolRegistry extends EventEmitter {
  private tools = new Map<string, RegisteredTool>()
  private callHistory: ToolResult[] = []
  private rateLimitCounts = new Map<string, number>()
  private rateLimitTimestamp = Date.now()
  private activeExecutions = 0

  register(definition: ToolDefinition, executor: ToolExecutorFn): void {
    const parsed = ToolDefinitionSchema.safeParse(definition)
    if (!parsed.success) {
      throw new Error(
        `Invalid tool definition for "${definition.name}": ${parsed.error.issues.map((i) => i.message).join(', ')}`,
      )
    }
    if (this.tools.has(definition.name)) {
      this.emit('tool_will_be_overwritten', definition.name)
    }
    this.tools.set(definition.name, { definition: parsed.data, executor })
    this.emit('tool_registered', definition.name)
  }

  unregister(toolName: string): void {
    if (!this.tools.has(toolName)) return
    this.tools.delete(toolName)
    this.emit('tool_unregistered', toolName)
  }

  unregisterBySource(source: 'mcp', mcpServerId: string): void {
    const toDelete: string[] = []
    for (const [name, { definition }] of this.tools) {
      if (definition.source === source && definition.mcpServerId === mcpServerId) {
        toDelete.push(name)
      }
    }
    for (const name of toDelete) {
      this.tools.delete(name)
      this.emit('tool_unregistered', name)
    }
  }

  has(toolName: string): boolean {
    return this.tools.has(toolName)
  }

  getDefinition(toolName: string): ToolDefinition | undefined {
    return this.tools.get(toolName)?.definition
  }

  getAllDefinitions(): ToolDefinition[] {
    return Array.from(this.tools.values()).map((t) => t.definition)
  }

  getDefinitionsForAnthropicAPI(): Array<{
    name: string
    description: string
    input_schema: {
      type: 'object'
      properties: Record<string, unknown>
      required: string[]
    }
  }> {
    return this.getAllDefinitions().map((def) => ({
      name: def.name,
      description: def.description,
      input_schema: {
        type: 'object' as const,
        properties: def.inputSchema.properties,
        required: def.inputSchema.required,
      },
    }))
  }

  getDefinitionsForOpenAIAPI(): Array<{
    type: 'function'
    function: { name: string; description: string; parameters: { type: 'object'; properties: Record<string, unknown>; required?: string[] } }
  }> {
    return this.getAllDefinitions().map((def) => ({
      type: 'function' as const,
      function: {
        name: def.name,
        description: def.description,
        parameters: {
          type: 'object' as const,
          properties: def.inputSchema.properties,
          required: def.inputSchema.required,
        },
      },
    }))
  }

  getDefinitionsByNames(names: string[]): ToolDefinition[] {
    return names
      .map((name) => this.tools.get(name)?.definition)
      .filter((d): d is ToolDefinition => d !== undefined)
  }

  async execute(
    toolCall: ToolCall,
    context: { projectRoot: string },
  ): Promise<ToolResult> {
    const startTime = Date.now()
    const registered = this.tools.get(toolCall.toolName)

    const baseResult = (overrides: Partial<ToolResult>): ToolResult => {
      const result: ToolResult = {
        toolCallId: toolCall.id,
        output: '',
        success: false,
        durationMs: Date.now() - startTime,
        ...overrides,
      }
      this.pushHistory(result)
      return result
    }

    if (!registered) {
      return baseResult({
        error: `Tool "${toolCall.toolName}" is not registered. Available: ${Array.from(this.tools.keys()).join(', ')}`,
      })
    }

    this.refreshRateLimitWindow()
    const count = this.rateLimitCounts.get(toolCall.toolName) ?? 0
    if (count >= RATE_LIMIT_PER_MINUTE) {
      return baseResult({
        error: `Rate limit exceeded for tool "${toolCall.toolName}". Max ${RATE_LIMIT_PER_MINUTE}/minute.`,
      })
    }
    this.rateLimitCounts.set(toolCall.toolName, count + 1)

    const validationError = this.validateInput(toolCall.input, registered.definition)
    if (validationError) {
      return baseResult({ error: `Input validation failed: ${validationError}` })
    }

    if (this.activeExecutions >= MAX_CONCURRENT_EXECUTIONS) {
      return baseResult({ error: `Tool "${toolCall.toolName}" rejected: too many concurrent executions` })
    }
    this.activeExecutions++
    this.emit('tool_executing', toolCall)

    try {
      const timeoutMs = registered.definition.timeout ?? 30000
      let timeoutId: ReturnType<typeof setTimeout> | undefined
      const output = await Promise.race([
        registered.executor(toolCall.input, {
          agentId: toolCall.agentId,
          projectRoot: context.projectRoot,
          conversationId: toolCall.conversationId,
        }),
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error(`Tool "${toolCall.toolName}" timed out after ${timeoutMs}ms`)),
            timeoutMs,
          )
        }),
      ])
      if (timeoutId !== undefined) clearTimeout(timeoutId)

      const result: ToolResult = {
        toolCallId: toolCall.id,
        output: typeof output === 'string' ? output : String(output),
        success: true,
        durationMs: Date.now() - startTime,
      }
      this.pushHistory(result)
      this.emit('tool_executed', result)
      return result
    } catch (err: any) {
      const result: ToolResult = {
        toolCallId: toolCall.id,
        output: '',
        success: false,
        error: err?.message ?? String(err),
        durationMs: Date.now() - startTime,
      }
      this.pushHistory(result)
      this.emit('tool_error', result)
      return result
    } finally {
      this.activeExecutions--
    }
  }

  private pushHistory(result: ToolResult): void {
    this.callHistory.push(result)
    if (this.callHistory.length > MAX_HISTORY) {
      this.callHistory.splice(0, this.callHistory.length - MAX_HISTORY)
    }
  }

  private validateInput(input: Record<string, unknown>, definition: ToolDefinition): string | null {
    if (!input || typeof input !== 'object') {
      return 'input must be an object'
    }
    const schema = definition.inputSchema
    for (const requiredField of schema.required ?? []) {
      if (!(requiredField in input) || input[requiredField] === undefined) {
        return `Missing required field: "${requiredField}"`
      }
    }
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined) continue
      const propSchema = (schema.properties ?? {})[key] as
        | { type?: string; enum?: unknown[]; items?: { type?: string } }
        | undefined
      if (!propSchema) {
        return `Unknown field: "${key}"`
      }
      const actualType = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value
      if (propSchema.type && propSchema.type !== actualType) {
        if (!(propSchema.type === 'number' && actualType === 'string' && /^-?\d+(\.\d+)?$/.test(String(value)))) {
          return `Field "${key}" should be ${propSchema.type} but got ${actualType}`
        }
      }
      if (propSchema.enum && !propSchema.enum.includes(value as string)) {
        return `Field "${key}" must be one of: ${propSchema.enum.join(', ')}`
      }
    }
    return null
  }

  private refreshRateLimitWindow(): void {
    const now = Date.now()
    if (now - this.rateLimitTimestamp > 60_000) {
      this.rateLimitCounts.clear()
      this.rateLimitTimestamp = now
    }
  }

  getCallHistory(): ToolResult[] {
    return [...this.callHistory]
  }

  summarizeCallHistory(maxItems = 20): string {
    const recent = this.callHistory.slice(-maxItems)
    return recent
      .map((r) => `[${r.success ? '✓' : '✗'}] ${truncate(r.output, 80)} (${r.durationMs}ms)${r.error ? ' err=' + r.error : ''}`)
      .join('\n')
  }

  clearHistory(): void {
    this.callHistory = []
  }
}

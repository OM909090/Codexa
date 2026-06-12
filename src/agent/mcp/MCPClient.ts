// src/agent/mcp/MCPClient.ts
import { ChildProcess, spawn } from 'child_process'
import { EventEmitter } from 'eventemitter3'
import { MCPServerConfig, MCPServerState, ToolDefinition } from '../types'

interface JSONRPCRequest {
  jsonrpc: '2.0'
  id: number
  method: string
  params?: unknown
}

interface JSONRPCResponse {
  jsonrpc: '2.0'
  id: number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface MCPToolInfo {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, { type: string; description: string }>
    required?: string[]
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timeout: ReturnType<typeof setTimeout>
}

const PROTOCOL_VERSION = '2024-11-05'
const MAX_BUFFERED_LINES = 1000
const MAX_LINE_BYTES = 4 * 1024 * 1024

export class MCPClient extends EventEmitter {
  private process: ChildProcess | null = null
  private requestId = 1
  private pendingRequests = new Map<number, PendingRequest>()
  private buffer = ''
  private lineByteCount = 0
  private state: MCPServerState
  private initialized = false
  private closed = false
  private connectResolve: ((tools: ToolDefinition[]) => void) | null = null
  private connectReject: ((err: Error) => void) | null = null

  constructor(private config: MCPServerConfig) {
    super()
    this.state = { config, status: 'disconnected', tools: [] }
  }

  async connect(): Promise<ToolDefinition[]> {
    if (this.closed) throw new Error(`MCP client for "${this.config.name}" is closed`)
    if (this.config.transport !== 'stdio') {
      throw new Error(`Transport "${this.config.transport}" not yet supported. Use stdio.`)
    }
    if (!this.config.command) {
      throw new Error(`MCP server "${this.config.name}" has no command configured`)
    }

    this.state.status = 'connecting'
    this.emit('status', this.state)

    return new Promise<ToolDefinition[]>((resolve, reject) => {
      this.connectResolve = resolve
      this.connectReject = reject

      const proc = spawn(this.config.command!, this.config.args ?? [], {
        env: { ...process.env, ...(this.config.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      this.process = proc

      proc.on('error', (err) => {
        this.failWith(new Error(`MCP process error: ${err.message}`))
      })

      proc.on('exit', (code, signal) => {
        this.handleProcessExit(code, signal)
      })

      proc.stdout!.setEncoding('utf-8')
      proc.stdout!.on('data', (chunk: string) => this.handleStdout(chunk))
      proc.stderr!.setEncoding('utf-8')
      proc.stderr!.on('data', (chunk: string) => this.emit('stderr', chunk))

      this.initialize().then(
        (tools) => {
          if (this.closed) {
            this.killProcess()
            return
          }
          this.state.status = 'connected'
          this.state.tools = tools
          this.state.connectedAt = Date.now()
          this.initialized = true
          this.emit('status', this.state)
          this.connectResolve?.(tools)
          this.connectResolve = null
          this.connectReject = null
        },
        (err) => this.failWith(err),
      )
    })
  }

  private failWith(err: Error): void {
    if (this.state.status === 'error' || this.closed) return
    this.state.status = 'error'
    this.state.lastError = err.message
    this.emit('status', this.state)
    this.killProcess()
    const reject = this.connectReject
    this.connectResolve = null
    this.connectReject = null
    if (reject) reject(err)
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout)
      pending.reject(err)
      this.pendingRequests.delete(id)
    }
  }

  private handleProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed) return
    const exitMsg = `MCP server "${this.config.name}" exited (code=${code}, signal=${signal})`
    this.state.status = 'disconnected'
    this.initialized = false
    this.emit('status', this.state)
    const reject = this.connectReject
    this.connectResolve = null
    this.connectReject = null
    if (reject) reject(new Error(exitMsg))
    for (const [id, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout)
      pending.reject(new Error(exitMsg))
      this.pendingRequests.delete(id)
    }
  }

  private async initialize(): Promise<ToolDefinition[]> {
    await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      clientInfo: { name: 'Codexa', version: '1.0.0' },
    })
    this.notify('notifications/initialized', {})
    const toolsResult = (await this.request('tools/list', {})) as { tools: MCPToolInfo[] }
    return (toolsResult.tools ?? []).map((tool) => this.mcpToolToDefinition(tool))
  }

  async callTool(toolName: string, args: Record<string, unknown>): Promise<string> {
    if (this.closed) throw new Error(`MCP client for "${this.config.name}" is closed`)
    if (!this.initialized) {
      throw new Error(`MCP client for "${this.config.name}" is not initialized`)
    }
    const result = (await this.request('tools/call', {
      name: toolName,
      arguments: args,
    })) as { content: Array<{ type: string; text?: string }> }
    const textContent = (result.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n')
    return textContent || JSON.stringify(result.content ?? [])
  }

  disconnect(): void {
    this.closed = true
    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout)
      pending.reject(new Error('MCP client disconnected'))
    }
    this.pendingRequests.clear()
    this.killProcess()
    this.initialized = false
    this.state.status = 'disconnected'
    this.emit('status', this.state)
  }

  private killProcess(): void {
    if (this.process) {
      try {
        this.process.stdout?.removeAllListeners()
        this.process.stderr?.removeAllListeners()
        this.process.removeAllListeners()
        if (this.process.stdin && !this.process.stdin.destroyed) {
          this.process.stdin.end()
        }
        if (!this.process.killed) this.process.kill('SIGTERM')
        setTimeout(() => {
          if (this.process && !this.process.killed) {
            try { this.process.kill('SIGKILL') } catch { /* ignore */ }
          }
        }, 2000)
      } catch { /* ignore */ }
      this.process = null
    }
  }

  getState(): MCPServerState {
    return { ...this.state }
  }

  getTools(): ToolDefinition[] {
    return [...this.state.tools]
  }

  isConnected(): boolean {
    return this.state.status === 'connected' && !this.closed
  }

  private request(method: string, params: unknown, timeoutMs = 30000): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('MCP client is closed'))
    return new Promise<unknown>((resolve, reject) => {
      const id = this.requestId++
      const msg: JSONRPCRequest = { jsonrpc: '2.0', id, method, params }
      const timeout = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id)
          reject(new Error(`MCP request "${method}" (id=${id}) timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)
      this.pendingRequests.set(id, { resolve, reject, timeout })
      try {
        this.send(msg)
      } catch (err) {
        clearTimeout(timeout)
        this.pendingRequests.delete(id)
        reject(err as Error)
      }
    })
  }

  private notify(method: string, params: unknown): void {
    const msg = { jsonrpc: '2.0', method, params }
    try { this.send(msg) } catch { /* ignore */ }
  }

  private send(msg: unknown): void {
    if (!this.process?.stdin || this.process.stdin.destroyed) {
      throw new Error('MCP process stdin is not writable')
    }
    const line = JSON.stringify(msg) + '\n'
    this.process.stdin.write(line)
  }

  private handleStdout(chunk: string): void {
    this.buffer += chunk
    this.lineByteCount += Buffer.byteLength(chunk, 'utf-8')
    if (this.lineByteCount > MAX_LINE_BYTES) {
      this.buffer = ''
      this.lineByteCount = 0
      this.failWith(new Error('MCP stdout buffer exceeded safety limit; resetting'))
      return
    }
    const lines = this.buffer.split('\n')
    if (lines.length > MAX_BUFFERED_LINES) {
      this.failWith(new Error(`MCP stdout too chatty: ${lines.length} buffered lines`))
      this.buffer = ''
      this.lineByteCount = 0
      return
    }
    this.buffer = lines.pop() ?? ''
    this.lineByteCount = Buffer.byteLength(this.buffer, 'utf-8')
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const msg = JSON.parse(line) as JSONRPCResponse
        this.handleResponse(msg)
      } catch { /* not JSON, ignore */ }
    }
  }

  private handleResponse(response: JSONRPCResponse): void {
    const pending = this.pendingRequests.get(response.id)
    if (!pending) return
    clearTimeout(pending.timeout)
    this.pendingRequests.delete(response.id)
    if (response.error) {
      pending.reject(new Error(`MCP error ${response.error.code}: ${response.error.message}`))
    } else {
      pending.resolve(response.result)
    }
  }

  private mcpToolToDefinition(tool: MCPToolInfo): ToolDefinition {
    const properties: Record<string, {
      type: 'string' | 'number' | 'boolean' | 'array' | 'object'
      description: string
    }> = {}
    for (const [key, val] of Object.entries(tool.inputSchema.properties ?? {})) {
      properties[key] = {
        type: (val.type as any) ?? 'string',
        description: val.description ?? key,
      }
    }
    return {
      name: tool.name,
      description: tool.description || `MCP tool from ${this.config.name}`,
      inputSchema: {
        type: 'object',
        properties,
        required: tool.inputSchema.required ?? [],
      },
      permissionLevel: 'auto',
      timeout: 30000,
      source: 'mcp',
      mcpServerId: this.config.id,
    }
  }
}

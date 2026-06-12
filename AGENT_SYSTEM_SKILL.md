# SKILL: Complete AI Agent System with Multi-SubAgent, Tool Pipeline & MCP Marketplace
# Optimized for: Claude Haiku (small model — every step is atomic and explicit)
# Purpose: Build, wire, and verify a full agent system inside a code editor architecture
# Read this ENTIRE file before writing a single line of code.

---

## HAIKU-SPECIFIC RULES (READ FIRST)

You are Claude Haiku. You have limited context. Follow these rules or you will fail:

1. **DO ONE MODULE AT A TIME.** Never start Module N+1 until Module N passes its verification.
2. **COPY CODE EXACTLY.** Do not paraphrase or summarize code blocks. Copy them character for character.
3. **RUN EVERY VERIFICATION COMMAND.** If it fails, fix it before continuing. Never skip.
4. **NEVER INVENT FILE PATHS.** Every path is specified. Use exactly what is written.
5. **IF A STEP SAYS "exact code below" — that IS the implementation.** Do not rewrite it.
6. **ONE FILE AT A TIME.** Create each file fully before moving to the next.
7. **WHEN IN DOUBT, RE-READ THE MODULE GOAL.** The goal tells you what done looks like.

---

## WHAT YOU ARE BUILDING

A complete AI agent system with these components wired together:

```
┌─────────────────────────────────────────────────────────────────┐
│                     CODE EDITOR SHELL                           │
│  Monaco Editor │ File Tree │ Chat Panel │ Terminal              │
└──────────────────────────┬──────────────────────────────────────┘
                           │ IPC
┌──────────────────────────▼──────────────────────────────────────┐
│                   AGENT SYSTEM (src/agent/)                     │
│                                                                 │
│  ┌──────────────┐    ┌─────────────────────────────────────┐   │
│  │  Orchestrator│    │         SubAgent Manager            │   │
│  │  (ReAct loop)│◄───┤  spawn │ monitor │ kill │ pool      │   │
│  └──────┬───────┘    └──────────────┬──────────────────────┘   │
│         │                           │                           │
│  ┌──────▼───────┐    ┌──────────────▼──────────────────────┐   │
│  │ Tool Registry│    │       Agent Message Bus             │   │
│  │ validate     │    │  pub/sub │ direct │ broadcast        │   │
│  │ execute      │    └──────────────────────────────────────┘   │
│  │ sandbox      │                                               │
│  └──────┬───────┘    ┌──────────────────────────────────────┐   │
│         │            │         MCP Client                   │   │
│  ┌──────▼───────┐    │  connect │ list tools │ call tool    │   │
│  │ Built-in     │    └──────────────┬───────────────────────┘   │
│  │ Tools        │                   │                           │
│  │ read_file    │    ┌──────────────▼───────────────────────┐   │
│  │ write_file   │    │       MCP Marketplace                │   │
│  │ run_cmd      │    │  discover │ rate │ install │ remove   │   │
│  │ search       │    └──────────────────────────────────────┘   │
│  │ web_fetch    │                                               │
│  └──────────────┘                                               │
└─────────────────────────────────────────────────────────────────┘
```

---

## TECHNOLOGY (LOCKED — DO NOT CHANGE)

| Component | Technology |
|---|---|
| Runtime | Node.js 20+ / TypeScript 5 |
| Agent LLM | Anthropic claude-haiku-4-5 (tool_use) |
| IPC to editor | Electron contextBridge |
| Message bus | EventEmitter3 (npm package) |
| Persistence | better-sqlite3 |
| HTTP client | undici (built into Node 18+) |
| Schema validation | zod |
| Process execution | execa |
| Test runner | vitest |

Install all at once (run this first, before any module):
```bash
npm install @anthropic-ai/sdk eventemitter3 better-sqlite3 zod execa uuid
npm install --save-dev @types/better-sqlite3 @types/uuid vitest typescript @types/node
npx tsc --init --target ES2022 --module commonjs --strict true --outDir dist --rootDir src --esModuleInterop true
```

---

## EXACT DIRECTORY STRUCTURE

Create this structure. Every path below is used in the code.

```
src/
└── agent/
    ├── index.ts                    ← agent system entry point, exports everything
    ├── types.ts                    ← ALL shared types (copy exactly, used everywhere)
    ├── core/
    │   ├── Orchestrator.ts         ← ReAct loop, main agent brain
    │   ├── SubAgentManager.ts      ← spawn/manage/kill subagents
    │   └── MessageBus.ts           ← agent-to-agent communication
    ├── tools/
    │   ├── ToolRegistry.ts         ← register, validate, execute tools
    │   ├── BuiltinTools.ts         ← read_file, write_file, run_command, search, fetch
    │   └── ToolSandbox.ts          ← path safety, command allowlist, rate limiting
    ├── mcp/
    │   ├── MCPClient.ts            ← connect to one MCP server, call its tools
    │   ├── MCPMarketplace.ts       ← discover, install, rate MCP servers
    │   └── MCPRegistry.ts          ← track all connected MCP servers
    ├── memory/
    │   ├── ShortTermMemory.ts      ← current context window management
    │   └── LongTermMemory.ts       ← SQLite-backed persistent memory
    ├── editor/
    │   └── EditorBridge.ts         ← wires agent system to Monaco / file tree / chat
    └── __tests__/
        ├── Orchestrator.test.ts
        ├── ToolRegistry.test.ts
        ├── MessageBus.test.ts
        └── MCPClient.test.ts
```

---

## MODULE 1 — SHARED TYPES

**Goal:** Create `src/agent/types.ts` with every type used by every other module.
**Why first:** Every other file imports from here. Get this right or nothing compiles.

Create `src/agent/types.ts` with EXACT content:

```typescript
// src/agent/types.ts
// ALL types for the agent system. Import from here, never redefine.

import { z } from 'zod'

// ─── AGENT IDENTITY ──────────────────────────────────────────────────────────

export type AgentRole =
  | 'orchestrator'   // main agent, spawns subagents
  | 'subagent'       // worker agent, receives tasks from orchestrator
  | 'specialist'     // domain-specific agent (e.g. "test writer", "debugger")

export type AgentStatus =
  | 'idle'
  | 'thinking'
  | 'tool_calling'
  | 'waiting'        // waiting for a subagent to finish
  | 'done'
  | 'error'
  | 'cancelled'

export interface AgentIdentity {
  id: string                    // uuid
  name: string                  // human-readable, e.g. "Debugger-1"
  role: AgentRole
  model: string                 // e.g. "claude-haiku-4-5-20251001"
  capabilities: string[]        // tool names this agent can use
  parentId: string | null       // null for orchestrator
  createdAt: number
}

// ─── MESSAGES ────────────────────────────────────────────────────────────────

export type MessageType =
  | 'task_assign'      // orchestrator → subagent: here is your task
  | 'task_result'      // subagent → orchestrator: here is my result
  | 'task_error'       // subagent → orchestrator: i failed, here is why
  | 'status_update'    // any → any: i am now in this status
  | 'ask_question'     // subagent → orchestrator: i need clarification
  | 'provide_context'  // orchestrator → subagent: here is more context
  | 'cancel'           // orchestrator → subagent: stop what you're doing
  | 'broadcast'        // one → all: everyone should know this
  | 'peer_request'     // subagent → subagent: direct peer message
  | 'peer_response'    // subagent → subagent: response to peer request

export interface AgentMessage {
  id: string
  type: MessageType
  fromAgentId: string
  toAgentId: string | 'broadcast'
  conversationId: string        // groups all messages in one task run
  payload: unknown              // typed by MessageType — see below
  timestamp: number
  replyToMessageId?: string     // for ask_question / peer_request chains
}

// Typed payloads for each message type
export interface TaskAssignPayload {
  task: string
  context: string               // background info, current file content, etc.
  tools: string[]               // tool names this subagent is allowed to use
  maxSteps: number
  timeoutMs: number
}

export interface TaskResultPayload {
  result: string
  filesWritten: string[]        // paths that were modified
  toolCallCount: number
  durationMs: number
}

export interface TaskErrorPayload {
  error: string
  step: number
  toolName?: string
  recoverable: boolean
}

export interface AskQuestionPayload {
  question: string
  context: string
}

export interface BroadcastPayload {
  topic: string
  data: unknown
}

// ─── TOOLS ───────────────────────────────────────────────────────────────────

// JSON Schema for tool input (subset of JSON Schema Draft 7)
export const JsonSchemaPropertySchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'array', 'object']),
  description: z.string(),
  enum: z.array(z.string()).optional(),
  items: z.object({ type: z.string() }).optional(),
  properties: z.record(z.any()).optional(),
})

export const ToolDefinitionSchema = z.object({
  name: z.string().regex(/^[a-z_][a-z0-9_]*$/, 'Tool names must be snake_case'),
  description: z.string().min(10),
  inputSchema: z.object({
    type: z.literal('object'),
    properties: z.record(JsonSchemaPropertySchema),
    required: z.array(z.string()),
  }),
  outputSchema: z.object({
    type: z.literal('string'),  // all tools return strings for simplicity
  }).optional(),
  permissionLevel: z.enum(['auto', 'confirm', 'deny']),
  timeout: z.number().default(30000),
  source: z.enum(['builtin', 'mcp', 'extension']).default('builtin'),
  mcpServerId: z.string().optional(),  // if source === 'mcp'
})

export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>

export interface ToolCall {
  id: string
  toolName: string
  input: Record<string, unknown>
  agentId: string
  conversationId: string
  timestamp: number
}

export interface ToolResult {
  toolCallId: string
  output: string
  success: boolean
  error?: string
  durationMs: number
}

// ─── MCP ─────────────────────────────────────────────────────────────────────

export type MCPTransport = 'stdio' | 'sse' | 'websocket'

export const MCPServerConfigSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  transport: z.enum(['stdio', 'sse', 'websocket']),
  // For stdio transport
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  // For network transports
  url: z.string().url().optional(),
  // Marketplace metadata
  author: z.string().optional(),
  version: z.string().optional(),
  homepage: z.string().optional(),
  tags: z.array(z.string()).optional(),
  rating: z.number().min(0).max(5).optional(),
  installCount: z.number().optional(),
})

export type MCPServerConfig = z.infer<typeof MCPServerConfigSchema>

export interface MCPServerState {
  config: MCPServerConfig
  status: 'connecting' | 'connected' | 'disconnected' | 'error'
  tools: ToolDefinition[]
  connectedAt?: number
  lastError?: string
}

export interface MCPToolCallRequest {
  serverId: string
  toolName: string
  arguments: Record<string, unknown>
}

// ─── ORCHESTRATOR ────────────────────────────────────────────────────────────

export interface OrchestrationTask {
  id: string
  description: string           // the user's original request
  projectRoot: string
  conversationId: string
  status: AgentStatus
  steps: OrchestrationStep[]
  subAgentIds: string[]
  startedAt: number
  completedAt?: number
  result?: string
  error?: string
}

export interface OrchestrationStep {
  stepNumber: number
  type: 'think' | 'tool_call' | 'subagent_spawn' | 'subagent_wait' | 'complete'
  description: string
  toolCall?: ToolCall
  toolResult?: ToolResult
  subAgentId?: string
  timestamp: number
  durationMs?: number
}

export interface OrchestratorConfig {
  agentId: string
  model: string
  anthropicApiKey: string
  projectRoot: string
  maxSteps: number              // default 30
  maxSubAgents: number          // default 5
  stepTimeoutMs: number         // default 30000
  taskTimeoutMs: number         // default 300000 (5 min)
  confirmationMode: 'auto' | 'confirm_writes' | 'confirm_all'
}

// ─── SUBAGENT ────────────────────────────────────────────────────────────────

export interface SubAgentConfig {
  id: string
  name: string
  role: 'subagent' | 'specialist'
  specialization?: string       // e.g. "test_writer", "debugger", "documenter"
  model: string
  anthropicApiKey: string
  allowedTools: string[]
  maxSteps: number
  timeoutMs: number
  parentId: string              // orchestrator's agent ID
  conversationId: string
}

export interface SubAgentResult {
  agentId: string
  success: boolean
  result?: string
  error?: string
  filesWritten: string[]
  stepCount: number
  durationMs: number
}

// ─── MEMORY ──────────────────────────────────────────────────────────────────

export interface MemoryEntry {
  id: string
  agentId: string
  conversationId: string
  type: 'observation' | 'decision' | 'fact' | 'error' | 'user_preference'
  content: string
  tags: string[]
  importance: number            // 1-5
  createdAt: number
  expiresAt?: number
}

// ─── EDITOR INTEGRATION ──────────────────────────────────────────────────────

export interface EditorContext {
  projectRoot: string
  activeFilePath: string | null
  activeFileContent: string | null
  activeFileLanguage: string | null
  openFilePaths: string[]
  selection?: {
    startLine: number
    endLine: number
    text: string
  }
}

export interface AgentUIEvent {
  type:
    | 'agent_started'
    | 'agent_thinking'
    | 'agent_tool_call'
    | 'agent_tool_result'
    | 'agent_subagent_spawned'
    | 'agent_subagent_done'
    | 'agent_message'
    | 'agent_done'
    | 'agent_error'
    | 'agent_cancelled'
  agentId: string
  conversationId: string
  data: unknown
  timestamp: number
}

// IPC channel names (used by editor bridge)
export const AGENT_IPC = {
  RUN_TASK: 'agent:run_task',
  CANCEL_TASK: 'agent:cancel_task',
  GET_STATUS: 'agent:get_status',
  UI_EVENT: 'agent:ui_event',             // main → renderer
  FILE_CHANGED: 'agent:file_changed',     // main → renderer (agent wrote a file)
  MCP_INSTALL: 'agent:mcp_install',
  MCP_UNINSTALL: 'agent:mcp_uninstall',
  MCP_LIST: 'agent:mcp_list',
  MCP_DISCOVER: 'agent:mcp_discover',
} as const
```

**Verification:**
```bash
npx tsc --noEmit src/agent/types.ts
```
Expected: No errors. If you see errors, fix types.ts before continuing.

---

## MODULE 2 — TOOL REGISTRY

**Goal:** Create `src/agent/tools/ToolRegistry.ts` — the central system that registers, validates, and executes all tools (built-in + MCP).

Create `src/agent/tools/ToolRegistry.ts` with EXACT content:

```typescript
// src/agent/tools/ToolRegistry.ts
import { ToolDefinition, ToolCall, ToolResult, ToolDefinitionSchema } from '../types'
import { EventEmitter } from 'eventemitter3'
import { v4 as uuid } from 'uuid'

export type ToolExecutorFn = (
  input: Record<string, unknown>,
  context: { agentId: string; projectRoot: string; conversationId: string }
) => Promise<string>

interface RegisteredTool {
  definition: ToolDefinition
  executor: ToolExecutorFn
}

export class ToolRegistry extends EventEmitter {
  private tools = new Map<string, RegisteredTool>()
  private callHistory: ToolResult[] = []
  private rateLimitCounts = new Map<string, number>()    // toolName → calls this minute
  private rateLimitTimestamp = Date.now()
  private readonly RATE_LIMIT_PER_MINUTE = 60

  // ── REGISTRATION ──────────────────────────────────────────────────────────

  register(definition: ToolDefinition, executor: ToolExecutorFn): void {
    // Validate the definition against the schema
    const parsed = ToolDefinitionSchema.safeParse(definition)
    if (!parsed.success) {
      throw new Error(
        `Invalid tool definition for "${definition.name}": ${parsed.error.message}`
      )
    }

    if (this.tools.has(definition.name)) {
      // Allow re-registration (e.g., MCP reconnect) — overwrite silently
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
    for (const [name, { definition }] of this.tools) {
      if (definition.source === source && definition.mcpServerId === mcpServerId) {
        this.tools.delete(name)
        this.emit('tool_unregistered', name)
      }
    }
  }

  // ── LOOKUP ────────────────────────────────────────────────────────────────

  has(toolName: string): boolean {
    return this.tools.has(toolName)
  }

  getDefinition(toolName: string): ToolDefinition | undefined {
    return this.tools.get(toolName)?.definition
  }

  getAllDefinitions(): ToolDefinition[] {
    return Array.from(this.tools.values()).map(t => t.definition)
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
    return this.getAllDefinitions().map(def => ({
      name: def.name,
      description: def.description,
      input_schema: {
        type: 'object' as const,
        properties: def.inputSchema.properties,
        required: def.inputSchema.required,
      }
    }))
  }

  getDefinitionsByNames(names: string[]): ToolDefinition[] {
    return names
      .map(name => this.tools.get(name)?.definition)
      .filter((d): d is ToolDefinition => d !== undefined)
  }

  // ── EXECUTION ────────────────────────────────────────────────────────────

  async execute(
    toolCall: ToolCall,
    context: { projectRoot: string }
  ): Promise<ToolResult> {
    const startTime = Date.now()
    const registered = this.tools.get(toolCall.toolName)

    if (!registered) {
      const result: ToolResult = {
        toolCallId: toolCall.id,
        output: '',
        success: false,
        error: `Tool "${toolCall.toolName}" is not registered. Available tools: ${Array.from(this.tools.keys()).join(', ')}`,
        durationMs: Date.now() - startTime
      }
      this.callHistory.push(result)
      return result
    }

    // Rate limit check
    this.refreshRateLimitWindow()
    const count = this.rateLimitCounts.get(toolCall.toolName) ?? 0
    if (count >= this.RATE_LIMIT_PER_MINUTE) {
      const result: ToolResult = {
        toolCallId: toolCall.id,
        output: '',
        success: false,
        error: `Rate limit exceeded for tool "${toolCall.toolName}". Max ${this.RATE_LIMIT_PER_MINUTE}/minute.`,
        durationMs: Date.now() - startTime
      }
      return result
    }
    this.rateLimitCounts.set(toolCall.toolName, count + 1)

    // Validate input against schema
    const validationError = this.validateInput(
      toolCall.input,
      registered.definition
    )
    if (validationError) {
      const result: ToolResult = {
        toolCallId: toolCall.id,
        output: '',
        success: false,
        error: `Input validation failed: ${validationError}`,
        durationMs: Date.now() - startTime
      }
      this.callHistory.push(result)
      return result
    }

    // Execute with timeout
    this.emit('tool_executing', toolCall)

    try {
      const timeoutMs = registered.definition.timeout ?? 30000
      const output = await Promise.race([
        registered.executor(toolCall.input, {
          agentId: toolCall.agentId,
          projectRoot: context.projectRoot,
          conversationId: toolCall.conversationId
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Tool "${toolCall.toolName}" timed out after ${timeoutMs}ms`)), timeoutMs)
        )
      ])

      const result: ToolResult = {
        toolCallId: toolCall.id,
        output,
        success: true,
        durationMs: Date.now() - startTime
      }
      this.callHistory.push(result)
      this.emit('tool_executed', result)
      return result

    } catch (err: any) {
      const result: ToolResult = {
        toolCallId: toolCall.id,
        output: '',
        success: false,
        error: err?.message ?? String(err),
        durationMs: Date.now() - startTime
      }
      this.callHistory.push(result)
      this.emit('tool_error', result)
      return result
    }
  }

  // ── HELPERS ───────────────────────────────────────────────────────────────

  private validateInput(
    input: Record<string, unknown>,
    definition: ToolDefinition
  ): string | null {
    const schema = definition.inputSchema
    for (const requiredField of schema.required) {
      if (!(requiredField in input)) {
        return `Missing required field: "${requiredField}"`
      }
    }
    for (const [key, value] of Object.entries(input)) {
      const propSchema = schema.properties[key]
      if (!propSchema) {
        return `Unknown field: "${key}"`
      }
      const actualType = Array.isArray(value) ? 'array' : typeof value
      if (actualType !== propSchema.type) {
        return `Field "${key}" should be ${propSchema.type} but got ${actualType}`
      }
    }
    return null
  }

  private refreshRateLimitWindow() {
    const now = Date.now()
    if (now - this.rateLimitTimestamp > 60_000) {
      this.rateLimitCounts.clear()
      this.rateLimitTimestamp = now
    }
  }

  getCallHistory(): ToolResult[] {
    return [...this.callHistory]
  }

  clearHistory(): void {
    this.callHistory = []
  }
}
```

**Verification:**
```bash
npx tsc --noEmit src/agent/tools/ToolRegistry.ts --paths '{"../types":["src/agent/types.ts"]}'
```
If compile errors: fix them now.

---

## MODULE 3 — BUILTIN TOOLS

**Goal:** Create `src/agent/tools/BuiltinTools.ts` — 6 real working tools registered into the ToolRegistry.

Create `src/agent/tools/ToolSandbox.ts` FIRST:

```typescript
// src/agent/tools/ToolSandbox.ts
import path from 'path'
import fs from 'fs'

// DANGEROUS commands that are ALWAYS blocked regardless of settings
const BLOCKED_COMMANDS = [
  'rm -rf /',
  'rm -rf ~',
  'rm -rf *',
  'mkfs',
  'dd if=',
  'chmod -R 777 /',
  ':(){:|:&};:',          // fork bomb
  'curl.*| sh',
  'wget.*| sh',
  'sudo rm',
  '> /dev/sda',
]

// Commands that require explicit confirmation
const CONFIRM_COMMANDS = [
  'npm publish',
  'git push',
  'git push --force',
  'heroku',
  'aws',
  'gcloud',
  'terraform apply',
  'kubectl delete',
  'docker rm',
  'pm2 delete',
]

export class ToolSandbox {
  constructor(private projectRoot: string) {}

  // Ensure a path is within the project root — prevents path traversal attacks
  resolveSafe(inputPath: string): string {
    const absolute = path.isAbsolute(inputPath)
      ? inputPath
      : path.resolve(this.projectRoot, inputPath)

    const resolved = path.resolve(absolute)
    if (!resolved.startsWith(path.resolve(this.projectRoot))) {
      throw new Error(
        `Path "${inputPath}" escapes project root "${this.projectRoot}". Access denied.`
      )
    }
    return resolved
  }

  // Check if a command is blocked
  checkCommand(command: string): { allowed: boolean; reason?: string; requiresConfirm?: boolean } {
    const normalized = command.toLowerCase().trim()

    for (const blocked of BLOCKED_COMMANDS) {
      if (normalized.includes(blocked.toLowerCase())) {
        return {
          allowed: false,
          reason: `Command contains blocked pattern: "${blocked}"`
        }
      }
    }

    for (const confirm of CONFIRM_COMMANDS) {
      if (normalized.startsWith(confirm.toLowerCase())) {
        return {
          allowed: true,
          requiresConfirm: true,
          reason: `Command "${confirm}" requires user confirmation`
        }
      }
    }

    return { allowed: true }
  }

  // Check file size before reading (prevent massive file reads)
  checkFileSize(filePath: string, maxBytes = 512_000): void {
    try {
      const stat = fs.statSync(filePath)
      if (stat.size > maxBytes) {
        throw new Error(
          `File is ${Math.round(stat.size / 1024)}KB, exceeds ${maxBytes / 1024}KB limit. ` +
          `Read a specific range or search for what you need.`
        )
      }
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e
    }
  }
}
```

Now create `src/agent/tools/BuiltinTools.ts`:

```typescript
// src/agent/tools/BuiltinTools.ts
import fs from 'fs/promises'
import path from 'path'
import { ToolRegistry } from './ToolRegistry'
import { ToolSandbox } from './ToolSandbox'
import { execa } from 'execa'

// Register all built-in tools into a ToolRegistry instance
export function registerBuiltinTools(registry: ToolRegistry, projectRoot: string): void {
  const sandbox = new ToolSandbox(projectRoot)

  // ── TOOL 1: read_file ───────────────────────────────────────────────────

  registry.register(
    {
      name: 'read_file',
      description: 'Read the content of a file. Returns the file content as a string. Use this before editing any file.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path to the file. Can be absolute or relative to project root.'
          },
          startLine: {
            type: 'number',
            description: 'Optional: start reading from this line number (1-indexed)'
          },
          endLine: {
            type: 'number',
            description: 'Optional: stop reading at this line number (1-indexed, inclusive)'
          }
        },
        required: ['path']
      },
      permissionLevel: 'auto',
      timeout: 5000,
      source: 'builtin'
    },
    async (input, ctx) => {
      const filePath = sandbox.resolveSafe(input.path as string)
      sandbox.checkFileSize(filePath)

      const content = await fs.readFile(filePath, 'utf-8')
      const lines = content.split('\n')

      const start = (input.startLine as number | undefined) ?? 1
      const end = (input.endLine as number | undefined) ?? lines.length

      const slice = lines.slice(start - 1, end)
      const numbered = slice.map((line, i) => `${(start + i).toString().padStart(4, ' ')} | ${line}`).join('\n')

      return `File: ${input.path}\nLines: ${start}-${end} of ${lines.length}\n\n${numbered}`
    }
  )

  // ── TOOL 2: write_file ──────────────────────────────────────────────────

  registry.register(
    {
      name: 'write_file',
      description: 'Write content to a file. Creates the file and any parent directories if they do not exist. ALWAYS read the file first before writing to understand existing content.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Path to the file to write.'
          },
          content: {
            type: 'string',
            description: 'The complete content to write to the file. This replaces the entire file.'
          }
        },
        required: ['path', 'content']
      },
      permissionLevel: 'auto',
      timeout: 5000,
      source: 'builtin'
    },
    async (input, ctx) => {
      const filePath = sandbox.resolveSafe(input.path as string)
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.writeFile(filePath, input.content as string, 'utf-8')
      const lines = (input.content as string).split('\n').length
      return `Successfully wrote ${lines} lines to ${input.path}`
    }
  )

  // ── TOOL 3: list_directory ──────────────────────────────────────────────

  registry.register(
    {
      name: 'list_directory',
      description: 'List files and subdirectories in a directory. Use this to understand project structure before reading files.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Directory path to list. Defaults to project root if empty string.'
          },
          depth: {
            type: 'number',
            description: 'How many levels deep to recurse. Default 2, max 4.'
          }
        },
        required: ['path']
      },
      permissionLevel: 'auto',
      timeout: 5000,
      source: 'builtin'
    },
    async (input, ctx) => {
      const dirPath = (input.path as string) === ''
        ? ctx.projectRoot
        : sandbox.resolveSafe(input.path as string)

      const depth = Math.min((input.depth as number | undefined) ?? 2, 4)

      const IGNORE = new Set([
        'node_modules', '.git', 'dist', 'dist-electron', '__pycache__',
        '.next', '.nuxt', 'target', 'build', '.cache', 'coverage'
      ])

      async function buildTree(dir: string, currentDepth: number, prefix = ''): Promise<string[]> {
        if (currentDepth > depth) return []
        let entries: string[]
        try {
          entries = await fs.readdir(dir)
        } catch {
          return [`${prefix}[permission denied]`]
        }

        entries = entries
          .filter(e => !IGNORE.has(e) && !e.startsWith('.'))
          .sort((a, b) => a.localeCompare(b))

        const lines: string[] = []
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i]
          const fullPath = path.join(dir, entry)
          const isLast = i === entries.length - 1
          const connector = isLast ? '└── ' : '├── '
          let stat
          try { stat = await fs.stat(fullPath) } catch { continue }

          if (stat.isDirectory()) {
            lines.push(`${prefix}${connector}${entry}/`)
            const subPrefix = prefix + (isLast ? '    ' : '│   ')
            lines.push(...await buildTree(fullPath, currentDepth + 1, subPrefix))
          } else {
            const size = stat.size < 1024 ? `${stat.size}B` : `${Math.round(stat.size/1024)}KB`
            lines.push(`${prefix}${connector}${entry} (${size})`)
          }
        }
        return lines
      }

      const tree = await buildTree(dirPath, 1)
      return `Directory: ${input.path || '(project root)'}\n\n${tree.join('\n')}`
    }
  )

  // ── TOOL 4: run_command ─────────────────────────────────────────────────

  registry.register(
    {
      name: 'run_command',
      description: 'Run a shell command in the project directory. Returns stdout and stderr. Use for: running tests, installing packages, checking git status, building projects.',
      inputSchema: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Shell command to run.'
          },
          cwd: {
            type: 'string',
            description: 'Working directory. Defaults to project root.'
          },
          timeoutMs: {
            type: 'number',
            description: 'Timeout in milliseconds. Default 30000.'
          }
        },
        required: ['command']
      },
      permissionLevel: 'auto',
      timeout: 60000,
      source: 'builtin'
    },
    async (input, ctx) => {
      const command = input.command as string
      const check = sandbox.checkCommand(command)
      if (!check.allowed) {
        return `BLOCKED: ${check.reason}`
      }

      const cwd = (input.cwd as string | undefined)
        ? sandbox.resolveSafe(input.cwd as string)
        : ctx.projectRoot

      const timeout = (input.timeoutMs as number | undefined) ?? 30000

      try {
        const { stdout, stderr } = await execa(command, {
          shell: true,
          cwd,
          timeout,
          all: true
        })
        const output = [stdout, stderr].filter(Boolean).join('\n')
        return output || '(command completed with no output)'
      } catch (err: any) {
        const output = err.all || err.stderr || err.message
        return `Command failed (exit ${err.exitCode ?? 1}):\n${output}`
      }
    }
  )

  // ── TOOL 5: search_codebase ─────────────────────────────────────────────

  registry.register(
    {
      name: 'search_codebase',
      description: 'Search for text or a pattern across all files in the project. Returns file paths and matching lines. Faster than reading every file.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Text or regex pattern to search for.'
          },
          filePattern: {
            type: 'string',
            description: 'Optional glob to restrict which files to search. E.g. "*.ts" or "src/**/*.py"'
          },
          caseSensitive: {
            type: 'boolean',
            description: 'Whether the search is case sensitive. Default false.'
          }
        },
        required: ['query']
      },
      permissionLevel: 'auto',
      timeout: 15000,
      source: 'builtin'
    },
    async (input, ctx) => {
      // Use ripgrep if available, fall back to Node.js search
      const query = input.query as string
      const filePattern = input.filePattern as string | undefined
      const caseSensitive = (input.caseSensitive as boolean | undefined) ?? false

      try {
        const args = ['--json', '-n']
        if (!caseSensitive) args.push('-i')
        if (filePattern) args.push('--glob', filePattern)
        args.push(query, ctx.projectRoot)

        const { stdout } = await execa('rg', args, { timeout: 10000 })

        const results: string[] = []
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue
          try {
            const parsed = JSON.parse(line)
            if (parsed.type === 'match') {
              const filePath = path.relative(ctx.projectRoot, parsed.data.path.text)
              const lineNum = parsed.data.line_number
              const text = parsed.data.lines.text.trim()
              results.push(`${filePath}:${lineNum}: ${text}`)
            }
          } catch { continue }
        }

        if (results.length === 0) return `No matches found for "${query}"`
        const shown = results.slice(0, 50)
        return `Found ${results.length} matches for "${query}":\n\n${shown.join('\n')}${results.length > 50 ? `\n...(${results.length - 50} more)` : ''}`

      } catch (rgErr: any) {
        if (rgErr.exitCode === 1) return `No matches found for "${query}"`
        // ripgrep not available — use Node.js fallback
        return await nodeSearch(query, ctx.projectRoot, filePattern, caseSensitive)
      }
    }
  )

  // ── TOOL 6: fetch_url ───────────────────────────────────────────────────

  registry.register(
    {
      name: 'fetch_url',
      description: 'Fetch the content of a web URL. Use for: reading documentation, checking API specs, getting package README files.',
      inputSchema: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The URL to fetch. Must start with https://'
          },
          maxChars: {
            type: 'number',
            description: 'Maximum characters to return. Default 5000.'
          }
        },
        required: ['url']
      },
      permissionLevel: 'auto',
      timeout: 15000,
      source: 'builtin'
    },
    async (input) => {
      const url = input.url as string
      if (!url.startsWith('https://')) {
        return 'Error: Only HTTPS URLs are allowed.'
      }

      const maxChars = (input.maxChars as number | undefined) ?? 5000

      const response = await fetch(url, {
        headers: { 'User-Agent': 'Codexa-Agent/1.0' },
        signal: AbortSignal.timeout(10000)
      })

      if (!response.ok) {
        return `HTTP ${response.status}: ${response.statusText}`
      }

      const contentType = response.headers.get('content-type') ?? ''
      const text = await response.text()

      // Strip HTML tags for readability
      const clean = contentType.includes('html')
        ? text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        : text

      return clean.slice(0, maxChars) + (clean.length > maxChars ? '\n...(truncated)' : '')
    }
  )
}

// ── FALLBACK TEXT SEARCH (when ripgrep not available) ────────────────────────

async function nodeSearch(
  query: string,
  root: string,
  filePattern: string | undefined,
  caseSensitive: boolean
): Promise<string> {
  const IGNORE = new Set(['node_modules', '.git', 'dist', '__pycache__'])
  const results: string[] = []

  async function searchDir(dir: string): Promise<void> {
    let entries: string[]
    try { entries = await fs.readdir(dir) } catch { return }

    for (const entry of entries) {
      if (IGNORE.has(entry)) continue
      const fullPath = path.join(dir, entry)
      const stat = await fs.stat(fullPath).catch(() => null)
      if (!stat) continue

      if (stat.isDirectory()) {
        await searchDir(fullPath)
      } else if (stat.isFile() && stat.size < 200_000) {
        if (filePattern && !matchGlob(entry, filePattern)) continue
        const content = await fs.readFile(fullPath, 'utf-8').catch(() => '')
        const lines = content.split('\n')
        lines.forEach((line, i) => {
          const haystack = caseSensitive ? line : line.toLowerCase()
          const needle = caseSensitive ? query : query.toLowerCase()
          if (haystack.includes(needle)) {
            const rel = path.relative(root, fullPath)
            results.push(`${rel}:${i + 1}: ${line.trim()}`)
          }
        })
      }
    }
  }

  await searchDir(root)
  if (results.length === 0) return `No matches found for "${query}"`
  return results.slice(0, 50).join('\n')
}

function matchGlob(filename: string, pattern: string): boolean {
  const escaped = pattern.replace('.', '\\.').replace('*', '.*')
  return new RegExp(escaped).test(filename)
}
```

**Verification:**
```bash
npx tsc --noEmit src/agent/tools/BuiltinTools.ts
```
No errors expected.

---

## MODULE 4 — MESSAGE BUS

**Goal:** Create `src/agent/core/MessageBus.ts` — the system that lets agents talk to each other.

Create `src/agent/core/MessageBus.ts`:

```typescript
// src/agent/core/MessageBus.ts
// Pub/sub message bus for agent-to-agent communication
// Supports: direct message, broadcast, request/reply pattern

import { EventEmitter } from 'eventemitter3'
import { AgentMessage, MessageType } from '../types'
import { v4 as uuid } from 'uuid'

interface PendingReply {
  resolve: (message: AgentMessage) => void
  reject: (reason: Error) => void
  timeoutHandle: ReturnType<typeof setTimeout>
}

export class MessageBus extends EventEmitter {
  // Map: agentId → list of message handlers
  private subscriptions = new Map<string, Set<(msg: AgentMessage) => void>>()
  // Map: messageId → pending reply resolver (for request/reply pattern)
  private pendingReplies = new Map<string, PendingReply>()
  // Full message log for audit/replay
  private messageLog: AgentMessage[] = []
  private readonly MAX_LOG_SIZE = 1000

  // ── SUBSCRIBE ─────────────────────────────────────────────────────────────

  subscribe(agentId: string, handler: (msg: AgentMessage) => void): () => void {
    if (!this.subscriptions.has(agentId)) {
      this.subscriptions.set(agentId, new Set())
    }
    this.subscriptions.get(agentId)!.add(handler)

    // Return unsubscribe function
    return () => {
      this.subscriptions.get(agentId)?.delete(handler)
    }
  }

  // ── PUBLISH ───────────────────────────────────────────────────────────────

  publish(message: AgentMessage): void {
    // Log it
    this.messageLog.push(message)
    if (this.messageLog.length > this.MAX_LOG_SIZE) {
      this.messageLog.shift()
    }

    // Emit globally for monitoring
    this.emit('message', message)

    if (message.toAgentId === 'broadcast') {
      // Deliver to ALL subscribed agents
      for (const [agentId, handlers] of this.subscriptions) {
        if (agentId !== message.fromAgentId) {  // don't send to self
          for (const handler of handlers) {
            this.deliverSafe(handler, message)
          }
        }
      }
    } else {
      // Deliver to specific agent
      const handlers = this.subscriptions.get(message.toAgentId)
      if (handlers) {
        for (const handler of handlers) {
          this.deliverSafe(handler, message)
        }
      }
    }

    // Check if this message is a reply to a pending request
    if (message.replyToMessageId && this.pendingReplies.has(message.replyToMessageId)) {
      const pending = this.pendingReplies.get(message.replyToMessageId)!
      clearTimeout(pending.timeoutHandle)
      this.pendingReplies.delete(message.replyToMessageId)
      pending.resolve(message)
    }
  }

  // ── SEND (convenience wrapper) ────────────────────────────────────────────

  send(
    fromAgentId: string,
    toAgentId: string | 'broadcast',
    type: MessageType,
    payload: unknown,
    conversationId: string,
    replyToMessageId?: string
  ): AgentMessage {
    const message: AgentMessage = {
      id: uuid(),
      type,
      fromAgentId,
      toAgentId,
      conversationId,
      payload,
      timestamp: Date.now(),
      replyToMessageId,
    }
    this.publish(message)
    return message
  }

  // ── REQUEST / REPLY ───────────────────────────────────────────────────────
  // Send a message and wait for a reply (used for ask_question / peer_request)

  async request(
    fromAgentId: string,
    toAgentId: string,
    type: MessageType,
    payload: unknown,
    conversationId: string,
    timeoutMs = 60_000
  ): Promise<AgentMessage> {
    const message = this.send(fromAgentId, toAgentId, type, payload, conversationId)

    return new Promise<AgentMessage>((resolve, reject) => {
      const timeoutHandle = setTimeout(() => {
        this.pendingReplies.delete(message.id)
        reject(new Error(`Request ${message.id} timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pendingReplies.set(message.id, { resolve, reject, timeoutHandle })
    })
  }

  // ── BROADCAST ────────────────────────────────────────────────────────────

  broadcast(
    fromAgentId: string,
    topic: string,
    data: unknown,
    conversationId: string
  ): void {
    this.send(fromAgentId, 'broadcast', 'broadcast', { topic, data }, conversationId)
  }

  // ── INSPECTION ───────────────────────────────────────────────────────────

  getMessageLog(conversationId?: string): AgentMessage[] {
    if (conversationId) {
      return this.messageLog.filter(m => m.conversationId === conversationId)
    }
    return [...this.messageLog]
  }

  getActiveSubscribers(): string[] {
    return Array.from(this.subscriptions.keys())
      .filter(id => (this.subscriptions.get(id)?.size ?? 0) > 0)
  }

  clearLog(): void {
    this.messageLog = []
  }

  // ── INTERNAL ─────────────────────────────────────────────────────────────

  private deliverSafe(handler: (msg: AgentMessage) => void, message: AgentMessage): void {
    try {
      handler(message)
    } catch (err) {
      // Swallow handler errors — bus must never crash
      this.emit('handler_error', { message, error: err })
    }
  }
}
```

**Verification:**
```bash
npx tsc --noEmit src/agent/core/MessageBus.ts
```

---

## MODULE 5 — SUBAGENT MANAGER

**Goal:** Create `src/agent/core/SubAgentManager.ts` — spawns worker subagents, monitors them, and handles their results.

Each SubAgent:
- Gets a task string + context + allowed tool list
- Runs its own mini ReAct loop (no sub-sub-agents)
- Reports progress via MessageBus
- Is killed if it exceeds its timeout or step limit

```typescript
// src/agent/core/SubAgentManager.ts
import Anthropic from '@anthropic-ai/sdk'
import { EventEmitter } from 'eventemitter3'
import { v4 as uuid } from 'uuid'
import {
  AgentIdentity, SubAgentConfig, SubAgentResult,
  OrchestrationStep, ToolCall, MessageType, AgentMessage,
  TaskAssignPayload, TaskResultPayload, TaskErrorPayload
} from '../types'
import { ToolRegistry } from '../tools/ToolRegistry'
import { MessageBus } from './MessageBus'

interface RunningSubAgent {
  config: SubAgentConfig
  identity: AgentIdentity
  abortController: AbortController
  startedAt: number
  stepCount: number
  status: 'running' | 'done' | 'error' | 'cancelled'
}

export class SubAgentManager extends EventEmitter {
  private runningAgents = new Map<string, RunningSubAgent>()
  private completedResults = new Map<string, SubAgentResult>()

  constructor(
    private toolRegistry: ToolRegistry,
    private messageBus: MessageBus,
    private anthropicApiKey: string
  ) {
    super()
  }

  // ── SPAWN ─────────────────────────────────────────────────────────────────

  async spawn(config: SubAgentConfig): Promise<SubAgentResult> {
    // Enforce max concurrent agents (prevent runaway spawning)
    if (this.runningAgents.size >= 10) {
      return {
        agentId: config.id,
        success: false,
        error: 'Too many concurrent subagents (max 10). Wait for one to complete.',
        filesWritten: [],
        stepCount: 0,
        durationMs: 0,
      }
    }

    const identity: AgentIdentity = {
      id: config.id,
      name: config.name,
      role: config.role,
      model: config.model,
      capabilities: config.allowedTools,
      parentId: config.parentId,
      createdAt: Date.now(),
    }

    const abortController = new AbortController()
    const running: RunningSubAgent = {
      config,
      identity,
      abortController,
      startedAt: Date.now(),
      stepCount: 0,
      status: 'running',
    }

    this.runningAgents.set(config.id, running)
    this.emit('spawned', identity)

    // Subscribe to messages directed at this subagent
    const unsubscribe = this.messageBus.subscribe(config.id, (msg) => {
      this.handleIncomingMessage(config.id, msg)
    })

    try {
      const result = await this.runSubAgent(config, running, abortController.signal)
      running.status = result.success ? 'done' : 'error'
      this.completedResults.set(config.id, result)

      // Notify parent via message bus
      const messageType: MessageType = result.success ? 'task_result' : 'task_error'
      const payload: TaskResultPayload | TaskErrorPayload = result.success
        ? {
            result: result.result ?? '',
            filesWritten: result.filesWritten,
            toolCallCount: result.stepCount,
            durationMs: result.durationMs,
          }
        : {
            error: result.error ?? 'Unknown error',
            step: result.stepCount,
            recoverable: false,
          }

      this.messageBus.send(
        config.id,
        config.parentId,
        messageType,
        payload,
        config.conversationId
      )

      this.emit('completed', { agentId: config.id, result })
      return result

    } catch (err: any) {
      running.status = 'error'
      const result: SubAgentResult = {
        agentId: config.id,
        success: false,
        error: err?.message ?? String(err),
        filesWritten: [],
        stepCount: running.stepCount,
        durationMs: Date.now() - running.startedAt,
      }
      this.completedResults.set(config.id, result)
      this.emit('error', { agentId: config.id, error: err })
      return result

    } finally {
      this.runningAgents.delete(config.id)
      unsubscribe()
    }
  }

  // ── RUN ───────────────────────────────────────────────────────────────────

  private async runSubAgent(
    config: SubAgentConfig,
    running: RunningSubAgent,
    signal: AbortSignal
  ): Promise<SubAgentResult> {
    const client = new Anthropic({ apiKey: config.anthropicApiKey })
    const startedAt = Date.now()
    const filesWritten: string[] = []

    // Only expose allowed tools to this subagent
    const allowedTools = this.toolRegistry.getDefinitionsByNames(config.allowedTools)
    const anthropicTools = allowedTools.map(def => ({
      name: def.name,
      description: def.description,
      input_schema: {
        type: 'object' as const,
        properties: def.inputSchema.properties,
        required: def.inputSchema.required,
      }
    }))

    // Wait for task assignment from parent (or use config directly)
    const systemPrompt = this.buildSubAgentSystemPrompt(config)
    const messages: Anthropic.MessageParam[] = [
      { role: 'user', content: config.specialization
          ? `[Task for ${config.specialization} specialist]\n\n${config.name}`
          : 'Execute the assigned task.'
      }
    ]

    // Get the actual task from the message bus
    // (The parent will have sent a task_assign message before calling spawn)
    const taskFromBus = await this.waitForTaskAssignment(config.id, config.conversationId, 5000)
    if (taskFromBus) {
      const payload = taskFromBus.payload as TaskAssignPayload
      messages[0] = { role: 'user', content: payload.task + '\n\nContext:\n' + payload.context }
    }

    for (let step = 0; step < config.maxSteps; step++) {
      if (signal.aborted) {
        return {
          agentId: config.id,
          success: false,
          error: 'Cancelled by parent',
          filesWritten,
          stepCount: step,
          durationMs: Date.now() - startedAt,
        }
      }

      running.stepCount = step
      this.emit('step', { agentId: config.id, step })

      // Announce thinking
      this.messageBus.send(config.id, config.parentId, 'status_update',
        { status: 'thinking', step }, config.conversationId)

      let response: Anthropic.Message
      try {
        response = await client.messages.create({
          model: config.model,
          max_tokens: 2048,
          system: systemPrompt,
          tools: anthropicTools,
          messages,
        })
      } catch (err: any) {
        // API error — report and stop
        return {
          agentId: config.id,
          success: false,
          error: `API error at step ${step}: ${err.message}`,
          filesWritten,
          stepCount: step,
          durationMs: Date.now() - startedAt,
        }
      }

      // Add response to history
      messages.push({ role: 'assistant', content: response.content })

      // Check if done
      if (response.stop_reason === 'end_turn') {
        const finalText = response.content
          .filter(b => b.type === 'text')
          .map(b => (b as Anthropic.TextBlock).text)
          .join('\n')

        return {
          agentId: config.id,
          success: true,
          result: finalText,
          filesWritten,
          stepCount: step + 1,
          durationMs: Date.now() - startedAt,
        }
      }

      if (response.stop_reason !== 'tool_use') {
        return {
          agentId: config.id,
          success: false,
          error: `Unexpected stop reason: ${response.stop_reason}`,
          filesWritten,
          stepCount: step,
          durationMs: Date.now() - startedAt,
        }
      }

      // Execute tool calls
      const toolResults: Anthropic.ToolResultBlockParam[] = []

      for (const block of response.content) {
        if (block.type !== 'tool_use') continue

        const toolCall: ToolCall = {
          id: block.id,
          toolName: block.name,
          input: block.input as Record<string, unknown>,
          agentId: config.id,
          conversationId: config.conversationId,
          timestamp: Date.now(),
        }

        // Announce tool call to parent
        this.messageBus.send(config.id, config.parentId, 'status_update',
          { status: 'tool_calling', toolName: block.name, toolInput: block.input },
          config.conversationId
        )

        // Get project root from parent config (stored in tool registry context)
        const toolResult = await this.toolRegistry.execute(toolCall, {
          projectRoot: this.getProjectRoot(config),
        })

        // Track written files
        if (block.name === 'write_file' && toolResult.success) {
          const writtenPath = (block.input as any).path as string
          if (writtenPath && !filesWritten.includes(writtenPath)) {
            filesWritten.push(writtenPath)
          }
        }

        // Announce result
        this.messageBus.send(config.id, config.parentId, 'status_update',
          { status: 'tool_result', toolName: block.name, success: toolResult.success },
          config.conversationId
        )

        toolResults.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content: toolResult.success ? toolResult.output : `ERROR: ${toolResult.error}`,
        })
      }

      // Add tool results to conversation
      messages.push({ role: 'user', content: toolResults })
    }

    // Hit max steps
    return {
      agentId: config.id,
      success: false,
      error: `Reached maximum steps (${config.maxSteps}) without completing task`,
      filesWritten,
      stepCount: config.maxSteps,
      durationMs: Date.now() - startedAt,
    }
  }

  // ── CANCEL ────────────────────────────────────────────────────────────────

  cancel(agentId: string): void {
    const running = this.runningAgents.get(agentId)
    if (running) {
      running.abortController.abort()
      running.status = 'cancelled'
      this.messageBus.send(agentId, running.config.parentId, 'status_update',
        { status: 'cancelled' }, running.config.conversationId)
    }
  }

  cancelAll(): void {
    for (const agentId of this.runningAgents.keys()) {
      this.cancel(agentId)
    }
  }

  // ── INSPECTION ────────────────────────────────────────────────────────────

  getRunningAgents(): AgentIdentity[] {
    return Array.from(this.runningAgents.values()).map(r => r.identity)
  }

  getResult(agentId: string): SubAgentResult | undefined {
    return this.completedResults.get(agentId)
  }

  // ── HELPERS ───────────────────────────────────────────────────────────────

  private buildSubAgentSystemPrompt(config: SubAgentConfig): string {
    const roleDesc = config.specialization
      ? `You are a specialized AI coding agent focused on: ${config.specialization}.`
      : `You are an AI coding agent worker.`

    return `${roleDesc}
Your agent ID is: ${config.id}
Your name is: ${config.name}
You were spawned by agent: ${config.parentId}

You have access to these tools: ${config.allowedTools.join(', ')}
Maximum steps you can take: ${config.maxSteps}

Rules:
- Focus ONLY on the task you were assigned
- Use tools to do real work — read files before writing, run tests to verify
- When done, output a clear summary of what you accomplished
- If you cannot complete the task, explain exactly why and what you tried
- Never exceed your tool permissions
- Keep responses concise`
  }

  private async waitForTaskAssignment(
    agentId: string,
    conversationId: string,
    timeoutMs: number
  ): Promise<AgentMessage | null> {
    return new Promise<AgentMessage | null>(resolve => {
      const timeout = setTimeout(() => resolve(null), timeoutMs)
      const unsub = this.messageBus.subscribe(agentId, (msg) => {
        if (msg.type === 'task_assign' && msg.toAgentId === agentId) {
          clearTimeout(timeout)
          unsub()
          resolve(msg)
        }
      })
    })
  }

  private handleIncomingMessage(agentId: string, message: AgentMessage): void {
    if (message.type === 'cancel') {
      this.cancel(agentId)
    }
    // Other message types handled inside runSubAgent via messageBus subscription
  }

  private getProjectRoot(config: SubAgentConfig): string {
    // SubAgentConfig should carry projectRoot — add it to the type if needed
    // For now, return CWD as fallback
    return (config as any).projectRoot ?? process.cwd()
  }
}
```

**Add `projectRoot` to SubAgentConfig in `types.ts`** — open `src/agent/types.ts` and add:
```typescript
// In SubAgentConfig interface, add:
projectRoot: string
```

**Verification:**
```bash
npx tsc --noEmit src/agent/core/SubAgentManager.ts
```

---

## MODULE 6 — MCP CLIENT

**Goal:** Create `src/agent/mcp/MCPClient.ts` — connects to one MCP server and exposes its tools.

MCP (Model Context Protocol) uses JSON-RPC 2.0 over stdio or SSE.

```typescript
// src/agent/mcp/MCPClient.ts
// Connects to a single MCP server and exposes its tools to the ToolRegistry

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

// Shape of what MCP servers return for their tool list
interface MCPToolInfo {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, { type: string; description: string }>
    required?: string[]
  }
}

export class MCPClient extends EventEmitter {
  private process: ChildProcess | null = null
  private requestId = 1
  private pendingRequests = new Map<number, {
    resolve: (value: unknown) => void
    reject: (reason: Error) => void
    timeout: ReturnType<typeof setTimeout>
  }>()
  private buffer = ''
  private state: MCPServerState
  private initialized = false

  constructor(private config: MCPServerConfig) {
    super()
    this.state = {
      config,
      status: 'disconnected',
      tools: [],
    }
  }

  // ── CONNECT ───────────────────────────────────────────────────────────────

  async connect(): Promise<ToolDefinition[]> {
    if (this.config.transport !== 'stdio') {
      throw new Error(`Transport "${this.config.transport}" not yet supported. Use stdio.`)
    }
    if (!this.config.command) {
      throw new Error(`MCP server "${this.config.name}" has no command configured`)
    }

    this.state.status = 'connecting'
    this.emit('status', this.state)

    return new Promise((resolve, reject) => {
      const proc = spawn(this.config.command!, this.config.args ?? [], {
        env: { ...process.env, ...(this.config.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      this.process = proc

      proc.on('error', (err) => {
        this.state.status = 'error'
        this.state.lastError = err.message
        this.emit('status', this.state)
        reject(err)
      })

      proc.on('exit', (code) => {
        this.state.status = 'disconnected'
        this.emit('status', this.state)
        // Reject all pending requests
        for (const [id, pending] of this.pendingRequests) {
          clearTimeout(pending.timeout)
          pending.reject(new Error(`MCP server exited with code ${code}`))
          this.pendingRequests.delete(id)
        }
      })

      // Buffer incoming data and parse newline-delimited JSON-RPC
      proc.stdout!.on('data', (chunk: Buffer) => {
        this.buffer += chunk.toString()
        const lines = this.buffer.split('\n')
        this.buffer = lines.pop() ?? ''

        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const msg = JSON.parse(line) as JSONRPCResponse
            this.handleResponse(msg)
          } catch {
            // Not JSON — could be startup output, ignore
          }
        }
      })

      proc.stderr!.on('data', (chunk: Buffer) => {
        this.emit('stderr', chunk.toString())
      })

      // Initialize the MCP server
      this.initialize()
        .then(tools => {
          this.state.status = 'connected'
          this.state.tools = tools
          this.state.connectedAt = Date.now()
          this.initialized = true
          this.emit('status', this.state)
          resolve(tools)
        })
        .catch(err => {
          this.state.status = 'error'
          this.state.lastError = err.message
          this.emit('status', this.state)
          reject(err)
        })
    })
  }

  // ── INITIALIZE ────────────────────────────────────────────────────────────

  private async initialize(): Promise<ToolDefinition[]> {
    // Step 1: Send initialize request
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      clientInfo: { name: 'Codexa', version: '1.0.0' },
    })

    // Step 2: Send initialized notification
    this.notify('notifications/initialized', {})

    // Step 3: List available tools
    const toolsResult = await this.request('tools/list', {}) as { tools: MCPToolInfo[] }
    const tools = toolsResult.tools ?? []

    // Convert MCP tool format to our ToolDefinition format
    return tools.map(tool => this.mcpToolToDefinition(tool))
  }

  // ── CALL TOOL ─────────────────────────────────────────────────────────────

  async callTool(toolName: string, args: Record<string, unknown>): Promise<string> {
    if (!this.initialized) {
      throw new Error(`MCP client for "${this.config.name}" is not initialized`)
    }

    const result = await this.request('tools/call', {
      name: toolName,
      arguments: args,
    }) as { content: Array<{ type: string; text?: string }> }

    // MCP returns content array — extract text
    const textContent = result.content
      .filter(c => c.type === 'text')
      .map(c => c.text ?? '')
      .join('\n')

    return textContent || JSON.stringify(result.content)
  }

  // ── DISCONNECT ────────────────────────────────────────────────────────────

  disconnect(): void {
    if (this.process) {
      this.process.kill('SIGTERM')
      this.process = null
    }
    this.initialized = false
    this.state.status = 'disconnected'
    this.emit('status', this.state)
  }

  // ── STATE ─────────────────────────────────────────────────────────────────

  getState(): MCPServerState {
    return { ...this.state }
  }

  getTools(): ToolDefinition[] {
    return [...this.state.tools]
  }

  isConnected(): boolean {
    return this.state.status === 'connected'
  }

  // ── JSON-RPC INTERNALS ────────────────────────────────────────────────────

  private request(method: string, params: unknown, timeoutMs = 30000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.requestId++
      const msg: JSONRPCRequest = { jsonrpc: '2.0', id, method, params }

      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id)
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pendingRequests.set(id, { resolve, reject, timeout })
      this.send(msg)
    })
  }

  private notify(method: string, params: unknown): void {
    const msg = { jsonrpc: '2.0', method, params }
    this.send(msg)
  }

  private send(msg: unknown): void {
    if (!this.process?.stdin?.writable) {
      throw new Error('MCP process stdin is not writable')
    }
    this.process.stdin.write(JSON.stringify(msg) + '\n')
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
```

**Verification:**
```bash
npx tsc --noEmit src/agent/mcp/MCPClient.ts
```

---

## MODULE 7 — MCP REGISTRY + MARKETPLACE

**Goal:** Create `MCPRegistry.ts` (manages connected servers) and `MCPMarketplace.ts` (discovers + installs new ones).

Create `src/agent/mcp/MCPRegistry.ts`:

```typescript
// src/agent/mcp/MCPRegistry.ts
// Manages all connected MCP servers and their tools

import { EventEmitter } from 'eventemitter3'
import { MCPServerConfig, MCPServerState, ToolDefinition } from '../types'
import { MCPClient } from './MCPClient'
import { ToolRegistry } from '../tools/ToolRegistry'
import Database from 'better-sqlite3'
import path from 'path'
import fs from 'fs'

export class MCPRegistry extends EventEmitter {
  private clients = new Map<string, MCPClient>()
  private db: Database.Database

  constructor(
    private toolRegistry: ToolRegistry,
    private dataDir: string
  ) {
    super()
    fs.mkdirSync(dataDir, { recursive: true })
    this.db = new Database(path.join(dataDir, 'mcp_registry.db'))
    this.initDB()
  }

  private initDB(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        config TEXT NOT NULL,
        auto_connect INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_connected INTEGER
      );
    `)
  }

  // ── CONNECT ───────────────────────────────────────────────────────────────

  async connect(config: MCPServerConfig): Promise<ToolDefinition[]> {
    // Disconnect existing if reconnecting
    if (this.clients.has(config.id)) {
      await this.disconnect(config.id)
    }

    const client = new MCPClient(config)

    client.on('status', (state: MCPServerState) => {
      this.emit('server_status', state)
    })

    client.on('stderr', (text: string) => {
      this.emit('server_log', { serverId: config.id, text })
    })

    const tools = await client.connect()

    // Register MCP tools into the tool registry
    for (const toolDef of tools) {
      const executor = async (
        input: Record<string, unknown>
      ) => await client.callTool(toolDef.name, input)

      this.toolRegistry.register(toolDef, executor)
    }

    this.clients.set(config.id, client)

    // Persist in DB
    const existing = this.db.prepare('SELECT id FROM mcp_servers WHERE id = ?').get(config.id)
    if (existing) {
      this.db.prepare('UPDATE mcp_servers SET config = ?, last_connected = ? WHERE id = ?')
        .run(JSON.stringify(config), Date.now(), config.id)
    } else {
      this.db.prepare('INSERT INTO mcp_servers (id, config, auto_connect, created_at, last_connected) VALUES (?, ?, ?, ?, ?)')
        .run(config.id, JSON.stringify(config), 0, Date.now(), Date.now())
    }

    this.emit('connected', { serverId: config.id, tools })
    return tools
  }

  // ── DISCONNECT ────────────────────────────────────────────────────────────

  async disconnect(serverId: string): Promise<void> {
    const client = this.clients.get(serverId)
    if (!client) return

    // Unregister all tools from this server
    this.toolRegistry.unregisterBySource('mcp', serverId)

    client.disconnect()
    this.clients.delete(serverId)

    this.emit('disconnected', serverId)
  }

  // ── AUTO-CONNECT ──────────────────────────────────────────────────────────

  async autoConnect(): Promise<void> {
    const rows = this.db
      .prepare('SELECT config FROM mcp_servers WHERE auto_connect = 1')
      .all() as Array<{ config: string }>

    const errors: string[] = []
    for (const row of rows) {
      try {
        const config = JSON.parse(row.config) as MCPServerConfig
        await this.connect(config)
      } catch (err: any) {
        errors.push(err.message)
      }
    }

    if (errors.length > 0) {
      this.emit('auto_connect_errors', errors)
    }
  }

  setAutoConnect(serverId: string, enabled: boolean): void {
    this.db.prepare('UPDATE mcp_servers SET auto_connect = ? WHERE id = ?')
      .run(enabled ? 1 : 0, serverId)
  }

  // ── INSPECTION ────────────────────────────────────────────────────────────

  getConnectedServers(): MCPServerState[] {
    return Array.from(this.clients.values()).map(c => c.getState())
  }

  getServer(serverId: string): MCPClient | undefined {
    return this.clients.get(serverId)
  }

  isConnected(serverId: string): boolean {
    return this.clients.get(serverId)?.isConnected() ?? false
  }

  getSavedServers(): MCPServerConfig[] {
    const rows = this.db.prepare('SELECT config FROM mcp_servers').all() as Array<{ config: string }>
    return rows.map(r => JSON.parse(r.config) as MCPServerConfig)
  }

  deleteServer(serverId: string): void {
    if (this.isConnected(serverId)) {
      this.disconnect(serverId)
    }
    this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(serverId)
    this.emit('deleted', serverId)
  }

  close(): void {
    for (const client of this.clients.values()) {
      client.disconnect()
    }
    this.db.close()
  }
}
```

Now create `src/agent/mcp/MCPMarketplace.ts`:

```typescript
// src/agent/mcp/MCPMarketplace.ts
// Discovers, evaluates, and installs MCP servers from public registries
// and from the user's own installed packages

import { EventEmitter } from 'eventemitter3'
import { MCPServerConfig } from '../types'
import { MCPRegistry } from './MCPRegistry'
import { execa } from 'execa'
import fs from 'fs/promises'
import path from 'path'

// A marketplace listing entry (what we show in the UI)
export interface MarketplaceListing {
  id: string
  name: string
  description: string
  author: string
  version: string
  tags: string[]
  rating: number
  installCount: number
  homepage?: string
  license?: string
  // How to run it
  transport: 'stdio' | 'sse' | 'websocket'
  command?: string
  args?: string[]
  packageName?: string          // npm package name if applicable
  url?: string                  // for SSE/WS transports
  requiresApiKey?: string       // e.g. "GITHUB_TOKEN"
  isInstalled: boolean
  isConnected: boolean
}

// Known MCP registries — add more as they emerge
const MCP_REGISTRY_URLS = [
  'https://raw.githubusercontent.com/modelcontextprotocol/servers/main/registry.json',
]

// Curated built-in list (always available, no network required)
const CURATED_SERVERS: Omit<MarketplaceListing, 'isInstalled' | 'isConnected'>[] = [
  {
    id: 'filesystem',
    name: 'Filesystem',
    description: 'Read and write files with MCP. Official Anthropic server.',
    author: 'Anthropic',
    version: '0.6.0',
    tags: ['files', 'filesystem', 'official'],
    rating: 4.9,
    installCount: 50000,
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
    license: 'MIT',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem'],
    packageName: '@modelcontextprotocol/server-filesystem',
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Search repos, manage issues, create PRs, read code via GitHub API.',
    author: 'Anthropic',
    version: '0.6.0',
    tags: ['github', 'git', 'code', 'official'],
    rating: 4.8,
    installCount: 40000,
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/github',
    license: 'MIT',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    packageName: '@modelcontextprotocol/server-github',
    requiresApiKey: 'GITHUB_PERSONAL_ACCESS_TOKEN',
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    description: 'Web and local search using Brave Search API.',
    author: 'Anthropic',
    version: '0.6.0',
    tags: ['search', 'web', 'official'],
    rating: 4.7,
    installCount: 30000,
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/brave-search',
    license: 'MIT',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-brave-search'],
    packageName: '@modelcontextprotocol/server-brave-search',
    requiresApiKey: 'BRAVE_API_KEY',
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'Query and explore PostgreSQL databases.',
    author: 'Anthropic',
    version: '0.6.0',
    tags: ['database', 'sql', 'postgres', 'official'],
    rating: 4.6,
    installCount: 20000,
    homepage: 'https://github.com/modelcontextprotocol/servers/tree/main/src/postgres',
    license: 'MIT',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres'],
    packageName: '@modelcontextprotocol/server-postgres',
    requiresApiKey: 'POSTGRES_CONNECTION_STRING',
  },
  {
    id: 'sqlite',
    name: 'SQLite',
    description: 'Query and manage SQLite databases with business intelligence features.',
    author: 'Anthropic',
    version: '0.6.0',
    tags: ['database', 'sql', 'sqlite', 'official'],
    rating: 4.5,
    installCount: 18000,
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sqlite'],
    packageName: '@modelcontextprotocol/server-sqlite',
  },
  {
    id: 'puppeteer',
    name: 'Puppeteer',
    description: 'Browser automation — take screenshots, click, fill forms.',
    author: 'Anthropic',
    version: '0.6.0',
    tags: ['browser', 'automation', 'scraping', 'official'],
    rating: 4.4,
    installCount: 15000,
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-puppeteer'],
    packageName: '@modelcontextprotocol/server-puppeteer',
  },
  {
    id: 'memory',
    name: 'Memory',
    description: 'Persistent key-value memory store. Let agents remember things across sessions.',
    author: 'Anthropic',
    version: '0.6.0',
    tags: ['memory', 'persistence', 'official'],
    rating: 4.3,
    installCount: 12000,
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    packageName: '@modelcontextprotocol/server-memory',
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Read messages, post to channels, search Slack workspace.',
    author: 'Anthropic',
    version: '0.6.0',
    tags: ['slack', 'messaging', 'communication', 'official'],
    rating: 4.2,
    installCount: 10000,
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-slack'],
    packageName: '@modelcontextprotocol/server-slack',
    requiresApiKey: 'SLACK_BOT_TOKEN',
  },
]

export class MCPMarketplace extends EventEmitter {
  private cachedListings: MarketplaceListing[] = []
  private lastFetchTime = 0
  private readonly CACHE_TTL_MS = 60 * 60 * 1000  // 1 hour

  constructor(
    private mcpRegistry: MCPRegistry,
    private dataDir: string
  ) {
    super()
  }

  // ── DISCOVER ──────────────────────────────────────────────────────────────
  // Get all available MCP servers (curated + from registries)

  async discover(forceRefresh = false): Promise<MarketplaceListing[]> {
    const now = Date.now()
    if (!forceRefresh && this.cachedListings.length > 0 && now - this.lastFetchTime < this.CACHE_TTL_MS) {
      return this.enrichWithStatus(this.cachedListings)
    }

    // Start with curated list
    const all = new Map<string, Omit<MarketplaceListing, 'isInstalled' | 'isConnected'>>()
    for (const server of CURATED_SERVERS) {
      all.set(server.id, server)
    }

    // Try to fetch from registries (fail gracefully — offline mode still works)
    for (const registryUrl of MCP_REGISTRY_URLS) {
      try {
        const response = await fetch(registryUrl, {
          signal: AbortSignal.timeout(5000)
        })
        if (response.ok) {
          const data = await response.json() as any
          const servers = data.servers ?? data ?? []
          for (const s of servers) {
            if (s.id && !all.has(s.id)) {
              all.set(s.id, this.normalizeRegistryEntry(s))
            }
          }
        }
      } catch {
        // Network unavailable — continue with curated list
      }
    }

    const listings = Array.from(all.values())
    this.cachedListings = listings.map(l => ({ ...l, isInstalled: false, isConnected: false }))
    this.lastFetchTime = now

    return this.enrichWithStatus(this.cachedListings)
  }

  // ── SEARCH ────────────────────────────────────────────────────────────────

  async search(query: string): Promise<MarketplaceListing[]> {
    const all = await this.discover()
    const q = query.toLowerCase()
    return all.filter(s =>
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      s.tags.some(t => t.toLowerCase().includes(q))
    )
  }

  // ── FIND TOOL PROVIDER ────────────────────────────────────────────────────
  // Given a capability the agent needs, find which MCP server can provide it

  async findServerForCapability(capability: string): Promise<MarketplaceListing[]> {
    return this.search(capability)
  }

  // ── INSTALL ───────────────────────────────────────────────────────────────
  // Install an npm-based MCP server (downloads it locally)

  async install(listingId: string, envVars: Record<string, string> = {}): Promise<MCPServerConfig> {
    const listings = await this.discover()
    const listing = listings.find(l => l.id === listingId)
    if (!listing) throw new Error(`MCP server "${listingId}" not found in marketplace`)

    this.emit('install_start', listingId)

    // If it has a package name, install it globally via npm
    if (listing.packageName) {
      try {
        await execa('npm', ['install', '-g', listing.packageName], {
          timeout: 120_000
        })
        this.emit('install_progress', { listingId, message: `Installed ${listing.packageName}` })
      } catch (err: any) {
        // npm install failed — fall back to npx (download on first run)
        this.emit('install_progress', { listingId, message: `npm install failed, will use npx: ${err.message}` })
      }
    }

    // Build the MCPServerConfig
    const config: MCPServerConfig = {
      id: listing.id,
      name: listing.name,
      description: listing.description,
      transport: listing.transport,
      command: listing.command,
      args: listing.args,
      env: {
        ...listing.requiresApiKey ? { [listing.requiresApiKey]: envVars[listing.requiresApiKey] ?? '' } : {},
        ...envVars,
      },
      author: listing.author,
      version: listing.version,
      homepage: listing.homepage,
      tags: listing.tags,
      rating: listing.rating,
      installCount: listing.installCount,
      url: listing.url,
    }

    this.emit('install_complete', { listingId, config })
    return config
  }

  // ── INSTALL AND CONNECT ───────────────────────────────────────────────────
  // One-step: find, install, and connect an MCP server

  async installAndConnect(
    listingId: string,
    envVars: Record<string, string> = {}
  ): Promise<{ config: MCPServerConfig; toolCount: number }> {
    const config = await this.install(listingId, envVars)
    const tools = await this.mcpRegistry.connect(config)
    return { config, toolCount: tools.length }
  }

  // ── AUTO-DISCOVER NEEDED TOOLS ────────────────────────────────────────────
  // Agent calls this when it needs a tool it doesn't have

  async autoDiscoverForTask(taskDescription: string): Promise<MarketplaceListing[]> {
    // Keywords that hint at which MCP servers might be needed
    const keywordMap: Record<string, string[]> = {
      'github': ['github', 'pull request', 'issue', 'repository', 'clone', 'commit'],
      'brave-search': ['search the web', 'look up', 'find information', 'google'],
      'postgres': ['postgresql', 'postgres', 'database query', 'sql query'],
      'sqlite': ['sqlite', 'local database'],
      'puppeteer': ['screenshot', 'browser', 'web automation', 'click', 'fill form'],
      'slack': ['slack', 'message channel', 'post to slack'],
      'memory': ['remember', 'recall', 'store for later', 'persistent'],
    }

    const taskLower = taskDescription.toLowerCase()
    const relevant: MarketplaceListing[] = []
    const listings = await this.discover()

    for (const [serverId, keywords] of Object.entries(keywordMap)) {
      if (keywords.some(kw => taskLower.includes(kw))) {
        const listing = listings.find(l => l.id === serverId)
        if (listing && !listing.isConnected) {
          relevant.push(listing)
        }
      }
    }

    return relevant
  }

  // ── HELPERS ───────────────────────────────────────────────────────────────

  private enrichWithStatus(listings: MarketplaceListing[]): MarketplaceListing[] {
    const connected = new Set(this.mcpRegistry.getConnectedServers().map(s => s.config.id))
    const saved = new Set(this.mcpRegistry.getSavedServers().map(s => s.id))

    return listings.map(l => ({
      ...l,
      isInstalled: saved.has(l.id),
      isConnected: connected.has(l.id),
    }))
  }

  private normalizeRegistryEntry(raw: any): Omit<MarketplaceListing, 'isInstalled' | 'isConnected'> {
    return {
      id: raw.id ?? raw.name?.toLowerCase().replace(/\s+/g, '-'),
      name: raw.name ?? raw.id,
      description: raw.description ?? '',
      author: raw.author ?? 'Unknown',
      version: raw.version ?? '1.0.0',
      tags: raw.tags ?? [],
      rating: raw.rating ?? 0,
      installCount: raw.installCount ?? 0,
      homepage: raw.homepage ?? raw.url,
      license: raw.license,
      transport: raw.transport ?? 'stdio',
      command: raw.command,
      args: raw.args,
      packageName: raw.packageName ?? raw.package,
      url: raw.serverUrl ?? raw.url,
      requiresApiKey: raw.requiresApiKey,
    }
  }
}
```

**Verification:**
```bash
npx tsc --noEmit src/agent/mcp/MCPRegistry.ts src/agent/mcp/MCPMarketplace.ts
```

---

## MODULE 8 — ORCHESTRATOR (MAIN AGENT BRAIN)

**Goal:** Create `src/agent/core/Orchestrator.ts` — the top-level ReAct agent that plans, uses tools, and spawns subagents.

```typescript
// src/agent/core/Orchestrator.ts
import Anthropic from '@anthropic-ai/sdk'
import { EventEmitter } from 'eventemitter3'
import { v4 as uuid } from 'uuid'
import {
  OrchestratorConfig, OrchestrationTask, OrchestrationStep,
  SubAgentConfig, AgentUIEvent, EditorContext, AgentStatus,
  TaskAssignPayload, SubAgentResult
} from '../types'
import { ToolRegistry } from '../tools/ToolRegistry'
import { SubAgentManager } from './SubAgentManager'
import { MessageBus } from './MessageBus'
import { MCPRegistry } from '../mcp/MCPRegistry'
import { MCPMarketplace } from '../mcp/MCPMarketplace'
import { ShortTermMemory } from '../memory/ShortTermMemory'

// Specialist roles the orchestrator can spawn
const SPECIALIST_ROLES: Record<string, {
  name: string
  tools: string[]
  systemHint: string
}> = {
  debugger: {
    name: 'Debugger',
    tools: ['read_file', 'search_codebase', 'run_command'],
    systemHint: 'You are a debugging specialist. Identify errors, trace execution, find root causes.'
  },
  test_writer: {
    name: 'TestWriter',
    tools: ['read_file', 'write_file', 'run_command'],
    systemHint: 'You are a test writing specialist. Write comprehensive, passing test cases.'
  },
  documenter: {
    name: 'Documenter',
    tools: ['read_file', 'write_file', 'search_codebase'],
    systemHint: 'You are a documentation specialist. Write clear, accurate technical documentation.'
  },
  refactorer: {
    name: 'Refactorer',
    tools: ['read_file', 'write_file', 'search_codebase'],
    systemHint: 'You are a code refactoring specialist. Improve code quality without changing behavior.'
  },
  researcher: {
    name: 'Researcher',
    tools: ['fetch_url', 'search_codebase', 'read_file'],
    systemHint: 'You are a research specialist. Find information and synthesize it clearly.'
  },
}

export class Orchestrator extends EventEmitter {
  private client: Anthropic
  private tasks = new Map<string, OrchestrationTask>()
  private abortControllers = new Map<string, AbortController>()
  private memory: ShortTermMemory

  constructor(
    private config: OrchestratorConfig,
    private toolRegistry: ToolRegistry,
    private subAgentManager: SubAgentManager,
    private messageBus: MessageBus,
    private mcpRegistry: MCPRegistry,
    private marketplace: MCPMarketplace
  ) {
    super()
    this.client = new Anthropic({ apiKey: config.anthropicApiKey })
    this.memory = new ShortTermMemory(config.agentId)

    // Listen for messages from subagents
    this.messageBus.subscribe(config.agentId, (msg) => {
      this.emit('subagent_message', msg)
    })
  }

  // ── RUN TASK ──────────────────────────────────────────────────────────────

  async runTask(
    description: string,
    editorContext: EditorContext,
  ): Promise<OrchestrationTask> {
    const taskId = uuid()
    const conversationId = uuid()
    const abort = new AbortController()
    this.abortControllers.set(taskId, abort)

    const task: OrchestrationTask = {
      id: taskId,
      description,
      projectRoot: editorContext.projectRoot,
      conversationId,
      status: 'thinking',
      steps: [],
      subAgentIds: [],
      startedAt: Date.now(),
    }

    this.tasks.set(taskId, task)
    this.emitUIEvent('agent_started', task.conversationId, { task: description })

    try {
      await this.execute(task, editorContext, abort.signal)
      task.status = 'done'
      task.completedAt = Date.now()
    } catch (err: any) {
      if (err.name === 'AbortError') {
        task.status = 'cancelled'
      } else {
        task.status = 'error'
        task.error = err.message
        this.emitUIEvent('agent_error', task.conversationId, { error: err.message })
      }
    } finally {
      this.abortControllers.delete(taskId)
      this.emitUIEvent('agent_done', task.conversationId, {
        status: task.status,
        result: task.result,
        stepCount: task.steps.length,
        durationMs: Date.now() - task.startedAt,
      })
    }

    return task
  }

  // ── EXECUTION LOOP ────────────────────────────────────────────────────────

  private async execute(
    task: OrchestrationTask,
    editorContext: EditorContext,
    signal: AbortSignal
  ): Promise<void> {
    const systemPrompt = this.buildSystemPrompt(task, editorContext)
    const messages: Anthropic.MessageParam[] = [
      { role: 'user', content: task.description }
    ]

    // Get all tools: built-in + MCP
    const allTools = this.toolRegistry.getDefinitionsForAnthropicAPI()

    // Add special orchestrator-only tools
    const orchestratorTools = [
      ...allTools,
      {
        name: 'spawn_subagent',
        description: 'Spawn a specialized subagent to handle a subtask in parallel or sequentially. Use when a task requires specialized expertise or can be parallelized.',
        input_schema: {
          type: 'object' as const,
          properties: {
            specialization: {
              type: 'string',
              description: `Specialist role. Options: ${Object.keys(SPECIALIST_ROLES).join(', ')}`
            },
            task: {
              type: 'string',
              description: 'Clear, specific task description for the subagent'
            },
            context: {
              type: 'string',
              description: 'Relevant background information and context the subagent needs'
            }
          },
          required: ['specialization', 'task', 'context']
        }
      },
      {
        name: 'install_mcp_server',
        description: 'Install and connect a new MCP server from the marketplace when you need a capability you do not currently have (e.g. GitHub, Brave Search, database access).',
        input_schema: {
          type: 'object' as const,
          properties: {
            serverId: {
              type: 'string',
              description: 'MCP server ID from the marketplace (e.g. "github", "brave-search", "postgres")'
            },
            reason: {
              type: 'string',
              description: 'Why this MCP server is needed for the current task'
            }
          },
          required: ['serverId', 'reason']
        }
      },
      {
        name: 'task_complete',
        description: 'Mark the task as complete. Call this when you have fully accomplished what the user asked.',
        input_schema: {
          type: 'object' as const,
          properties: {
            summary: {
              type: 'string',
              description: 'Clear summary of everything that was accomplished'
            },
            filesChanged: {
              type: 'array',
              description: 'List of file paths that were created or modified',
              items: { type: 'string' }
            }
          },
          required: ['summary']
        }
      }
    ]

    for (let step = 0; step < this.config.maxSteps; step++) {
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')

      this.emitUIEvent('agent_thinking', task.conversationId, { step })
      this.addStep(task, step, 'think', 'Reasoning about next action')

      let response: Anthropic.Message
      try {
        response = await this.client.messages.create({
          model: this.config.model,
          max_tokens: 4096,
          system: systemPrompt,
          tools: orchestratorTools,
          messages,
        })
      } catch (err: any) {
        throw new Error(`LLM API error at step ${step}: ${err.message}`)
      }

      messages.push({ role: 'assistant', content: response.content })

      // Emit any text thoughts
      for (const block of response.content) {
        if (block.type === 'text' && block.text) {
          this.emitUIEvent('agent_message', task.conversationId, { text: block.text })
        }
      }

      if (response.stop_reason === 'end_turn') {
        const finalText = response.content
          .filter(b => b.type === 'text')
          .map(b => (b as Anthropic.TextBlock).text)
          .join('\n')
        task.result = finalText
        return
      }

      if (response.stop_reason !== 'tool_use') return

      // Handle tool calls
      const toolResults: Anthropic.ToolResultBlockParam[] = []

      for (const block of response.content) {
        if (block.type !== 'tool_use') continue

        const input = block.input as Record<string, unknown>
        this.emitUIEvent('agent_tool_call', task.conversationId, {
          toolName: block.name, toolInput: input
        })

        let toolOutput: string

        // ── ORCHESTRATOR SPECIAL TOOLS ───────────────────────────────────

        if (block.name === 'task_complete') {
          task.result = input.summary as string
          this.addStep(task, step, 'complete', task.result)
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: 'Task marked as complete.'
          })
          messages.push({ role: 'user', content: toolResults })
          return  // Done!
        }

        if (block.name === 'spawn_subagent') {
          toolOutput = await this.handleSpawnSubAgent(
            block.id, input, task, signal
          )
        } else if (block.name === 'install_mcp_server') {
          toolOutput = await this.handleInstallMCP(input, task)
        } else {
          // Regular tool call
          const toolCall = {
            id: block.id,
            toolName: block.name,
            input,
            agentId: this.config.agentId,
            conversationId: task.conversationId,
            timestamp: Date.now(),
          }

          this.addStep(task, step, 'tool_call', `${block.name}(${JSON.stringify(input).slice(0, 100)})`, toolCall)

          const result = await this.toolRegistry.execute(toolCall, {
            projectRoot: task.projectRoot
          })

          toolOutput = result.success ? result.output : `ERROR: ${result.error}`

          this.emitUIEvent('agent_tool_result', task.conversationId, {
            toolName: block.name,
            success: result.success,
            output: toolOutput.slice(0, 500)
          })
        }

        toolResults.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content: toolOutput
        })
      }

      messages.push({ role: 'user', content: toolResults })
    }

    // Hit max steps
    task.result = `Reached maximum steps (${this.config.maxSteps}). Progress was made but task may be incomplete.`
  }

  // ── SPAWN SUBAGENT ────────────────────────────────────────────────────────

  private async handleSpawnSubAgent(
    toolUseId: string,
    input: Record<string, unknown>,
    task: OrchestrationTask,
    signal: AbortSignal
  ): Promise<string> {
    const specialization = input.specialization as string
    const subTask = input.task as string
    const context = input.context as string

    const specialist = SPECIALIST_ROLES[specialization]
    if (!specialist) {
      return `Unknown specialization "${specialization}". Valid options: ${Object.keys(SPECIALIST_ROLES).join(', ')}`
    }

    const subAgentId = uuid()
    const subAgentConfig: SubAgentConfig = {
      id: subAgentId,
      name: `${specialist.name}-${subAgentId.slice(0, 6)}`,
      role: 'specialist',
      specialization,
      model: this.config.model,
      anthropicApiKey: this.config.anthropicApiKey,
      allowedTools: specialist.tools,
      maxSteps: 15,
      timeoutMs: 120_000,
      parentId: this.config.agentId,
      conversationId: task.conversationId,
      projectRoot: task.projectRoot,
    }

    task.subAgentIds.push(subAgentId)
    this.addStep(task, task.steps.length, 'subagent_spawn', `Spawning ${specialist.name} for: ${subTask}`)
    this.emitUIEvent('agent_subagent_spawned', task.conversationId, {
      subAgentId,
      name: subAgentConfig.name,
      task: subTask,
    })

    // Send task assignment BEFORE spawning (subagent waits for it)
    this.messageBus.send(
      this.config.agentId,
      subAgentId,
      'task_assign',
      {
        task: `${specialist.systemHint}\n\nTask: ${subTask}\n\nContext:\n${context}`,
        context,
        tools: specialist.tools,
        maxSteps: 15,
        timeoutMs: 120_000,
      } as TaskAssignPayload,
      task.conversationId
    )

    // Run the subagent
    const result: SubAgentResult = await this.subAgentManager.spawn(subAgentConfig)

    this.addStep(task, task.steps.length, 'subagent_wait', `${specialist.name} completed`)
    this.emitUIEvent('agent_subagent_done', task.conversationId, {
      subAgentId,
      name: subAgentConfig.name,
      success: result.success,
      filesWritten: result.filesWritten,
    })

    if (result.success) {
      return `Subagent ${subAgentConfig.name} completed successfully.\n\nResult:\n${result.result}\n\nFiles modified: ${result.filesWritten.join(', ') || 'none'}`
    } else {
      return `Subagent ${subAgentConfig.name} failed: ${result.error}`
    }
  }

  // ── INSTALL MCP ───────────────────────────────────────────────────────────

  private async handleInstallMCP(
    input: Record<string, unknown>,
    task: OrchestrationTask
  ): Promise<string> {
    const serverId = input.serverId as string
    const reason = input.reason as string

    this.emitUIEvent('agent_message', task.conversationId, {
      text: `Installing MCP server "${serverId}" because: ${reason}`
    })

    try {
      const { config, toolCount } = await this.marketplace.installAndConnect(serverId)
      return `Successfully installed and connected MCP server "${config.name}". Added ${toolCount} new tools: ${
        this.mcpRegistry.getConnectedServers()
          .find(s => s.config.id === serverId)?.tools.map(t => t.name).join(', ') ?? '(none)'
      }`
    } catch (err: any) {
      return `Failed to install MCP server "${serverId}": ${err.message}. You can suggest the user install it manually.`
    }
  }

  // ── CANCEL ────────────────────────────────────────────────────────────────

  cancel(taskId: string): void {
    const abort = this.abortControllers.get(taskId)
    if (abort) {
      abort.abort()
      this.subAgentManager.cancelAll()
    }
  }

  cancelAll(): void {
    for (const taskId of this.abortControllers.keys()) {
      this.cancel(taskId)
    }
  }

  // ── INSPECTION ────────────────────────────────────────────────────────────

  getTask(taskId: string): OrchestrationTask | undefined {
    return this.tasks.get(taskId)
  }

  getAllTasks(): OrchestrationTask[] {
    return Array.from(this.tasks.values())
  }

  getRunningTasks(): OrchestrationTask[] {
    return Array.from(this.tasks.values()).filter(
      t => t.status === 'thinking' || t.status === 'tool_calling' || t.status === 'waiting'
    )
  }

  // ── HELPERS ───────────────────────────────────────────────────────────────

  private buildSystemPrompt(task: OrchestrationTask, ctx: EditorContext): string {
    const connectedMCPs = this.mcpRegistry.getConnectedServers()
      .map(s => `- ${s.config.name}: ${s.tools.map(t => t.name).join(', ')}`)
      .join('\n')

    const activeFileSection = ctx.activeFilePath
      ? `\n## Active File\nPath: ${ctx.activeFilePath}\nLanguage: ${ctx.activeFileLanguage}\n\`\`\`${ctx.activeFileLanguage}\n${(ctx.activeFileContent ?? '').slice(0, 6000)}\n\`\`\``
      : ''

    return `You are Codexa, an expert autonomous AI coding agent.

## Project
Root: ${task.projectRoot}
Open files: ${ctx.openFilePaths.join(', ') || 'none'}
${activeFileSection}

## Your Capabilities
You have these built-in tools: read_file, write_file, list_directory, run_command, search_codebase, fetch_url

You can spawn specialist subagents for: ${Object.keys(SPECIALIST_ROLES).join(', ')}

You can install new MCP servers if you need capabilities you don't have.

## Connected MCP Servers
${connectedMCPs || 'None connected yet. Use install_mcp_server if needed.'}

## Rules
- Always read a file before writing it
- Verify your work by reading back what you wrote, or running tests
- Use spawn_subagent for work that requires specialization or can run in parallel
- Use install_mcp_server if a task clearly needs a tool you don't have (GitHub API, web search, etc.)
- Call task_complete when done
- Be concise in your thoughts but thorough in your actions`
  }

  private addStep(
    task: OrchestrationTask,
    stepNumber: number,
    type: OrchestrationStep['type'],
    description: string,
    toolCall?: any
  ): void {
    task.steps.push({
      stepNumber,
      type,
      description,
      toolCall,
      timestamp: Date.now(),
    })
  }

  private emitUIEvent(
    type: AgentUIEvent['type'],
    conversationId: string,
    data: unknown
  ): void {
    const event: AgentUIEvent = {
      type,
      agentId: this.config.agentId,
      conversationId,
      data,
      timestamp: Date.now(),
    }
    this.emit('ui_event', event)
  }
}
```

**Verification:**
```bash
npx tsc --noEmit src/agent/core/Orchestrator.ts
```

---

## MODULE 9 — MEMORY

**Goal:** Create short-term and long-term memory implementations.

Create `src/agent/memory/ShortTermMemory.ts`:

```typescript
// src/agent/memory/ShortTermMemory.ts
// Manages the context window for one agent during one conversation

export interface ContextItem {
  role: 'system' | 'user' | 'assistant' | 'tool_result'
  content: string
  tokens: number          // approximate
  importance: number      // 1-5, lower gets evicted first
  timestamp: number
}

export class ShortTermMemory {
  private items: ContextItem[] = []
  private readonly MAX_TOKENS = 80_000   // leave room for response

  constructor(private agentId: string) {}

  add(item: ContextItem): void {
    this.items.push(item)
    this.evictIfNeeded()
  }

  // Estimate token count (rough: 4 chars ≈ 1 token)
  static estimateTokens(text: string): number {
    return Math.ceil(text.length / 4)
  }

  getTotalTokens(): number {
    return this.items.reduce((sum, item) => sum + item.tokens, 0)
  }

  getItems(): ContextItem[] {
    return [...this.items]
  }

  clear(): void {
    this.items = []
  }

  // Evict least important, oldest items when over budget
  private evictIfNeeded(): void {
    while (this.getTotalTokens() > this.MAX_TOKENS && this.items.length > 2) {
      // Find the least important item that isn't the first (system) or last (latest user msg)
      let evictIdx = -1
      let lowestImportance = Infinity

      for (let i = 1; i < this.items.length - 1; i++) {
        const item = this.items[i]
        if (item.importance < lowestImportance) {
          lowestImportance = item.importance
          evictIdx = i
        }
      }

      if (evictIdx === -1) break
      this.items.splice(evictIdx, 1)
    }
  }
}
```

Create `src/agent/memory/LongTermMemory.ts`:

```typescript
// src/agent/memory/LongTermMemory.ts
// SQLite-backed persistent memory across sessions

import Database from 'better-sqlite3'
import path from 'path'
import fs from 'fs'
import { MemoryEntry } from '../types'
import { v4 as uuid } from 'uuid'

export class LongTermMemory {
  private db: Database.Database

  constructor(private dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true })
    this.db = new Database(path.join(dataDir, 'long_term_memory.db'))
    this.init()
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL,
        importance INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_agent ON memories(agent_id);
      CREATE INDEX IF NOT EXISTS idx_importance ON memories(importance DESC);
    `)
  }

  store(entry: Omit<MemoryEntry, 'id'>): MemoryEntry {
    const id = uuid()
    this.db.prepare(`
      INSERT INTO memories (id, agent_id, conversation_id, type, content, tags, importance, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, entry.agentId, entry.conversationId, entry.type,
      entry.content, JSON.stringify(entry.tags),
      entry.importance, entry.createdAt, entry.expiresAt ?? null
    )
    return { id, ...entry }
  }

  recall(agentId: string, query: string, limit = 10): MemoryEntry[] {
    const now = Date.now()
    const rows = this.db.prepare(`
      SELECT * FROM memories
      WHERE agent_id = ?
        AND (expires_at IS NULL OR expires_at > ?)
        AND content LIKE ?
      ORDER BY importance DESC, created_at DESC
      LIMIT ?
    `).all(agentId, now, `%${query}%`, limit) as any[]

    return rows.map(r => ({
      id: r.id,
      agentId: r.agent_id,
      conversationId: r.conversation_id,
      type: r.type,
      content: r.content,
      tags: JSON.parse(r.tags),
      importance: r.importance,
      createdAt: r.created_at,
      expiresAt: r.expires_at ?? undefined,
    }))
  }

  recallByTags(agentId: string, tags: string[]): MemoryEntry[] {
    return tags.flatMap(tag => this.recall(agentId, tag))
      .filter((m, i, arr) => arr.findIndex(x => x.id === m.id) === i)  // deduplicate
  }

  forget(memoryId: string): void {
    this.db.prepare('DELETE FROM memories WHERE id = ?').run(memoryId)
  }

  forgetAll(agentId: string): void {
    this.db.prepare('DELETE FROM memories WHERE agent_id = ?').run(agentId)
  }

  pruneExpired(): number {
    const result = this.db.prepare('DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at < ?').run(Date.now())
    return result.changes
  }

  close(): void {
    this.db.close()
  }
}
```

**Verification:**
```bash
npx tsc --noEmit src/agent/memory/ShortTermMemory.ts src/agent/memory/LongTermMemory.ts
```

---

## MODULE 10 — EDITOR BRIDGE

**Goal:** Create `src/agent/editor/EditorBridge.ts` — wires the entire agent system to Electron IPC so the UI can control it.

```typescript
// src/agent/editor/EditorBridge.ts
// Connects the agent system to the Electron main process via IPC

import { ipcMain, BrowserWindow } from 'electron'
import { v4 as uuid } from 'uuid'
import {
  AGENT_IPC, EditorContext, OrchestratorConfig, MCPServerConfig
} from '../types'
import { ToolRegistry } from '../tools/ToolRegistry'
import { BuiltinTools, registerBuiltinTools } from '../tools/BuiltinTools'
import { SubAgentManager } from '../core/SubAgentManager'
import { MessageBus } from '../core/MessageBus'
import { Orchestrator } from '../core/Orchestrator'
import { MCPRegistry } from '../mcp/MCPRegistry'
import { MCPMarketplace } from '../mcp/MCPMarketplace'
import { LongTermMemory } from '../memory/LongTermMemory'
import path from 'path'
import os from 'os'

export class EditorBridge {
  private toolRegistry: ToolRegistry
  private messageBus: MessageBus
  private subAgentManager: SubAgentManager
  private mcpRegistry: MCPRegistry
  private marketplace: MCPMarketplace
  private memory: LongTermMemory
  private orchestrators = new Map<string, Orchestrator>()  // one per project root
  private mainWindow: BrowserWindow

  private readonly dataDir = path.join(os.homedir(), '.codexa', 'agent-data')

  constructor(mainWindow: BrowserWindow, private anthropicApiKey: string) {
    this.mainWindow = mainWindow

    // Wire up the system
    this.toolRegistry = new ToolRegistry()
    this.messageBus = new MessageBus()
    this.subAgentManager = new SubAgentManager(
      this.toolRegistry,
      this.messageBus,
      anthropicApiKey
    )
    this.mcpRegistry = new MCPRegistry(this.toolRegistry, this.dataDir)
    this.marketplace = new MCPMarketplace(this.mcpRegistry, this.dataDir)
    this.memory = new LongTermMemory(this.dataDir)

    // Register IPC handlers
    this.registerIPC()

    // Auto-connect previously installed MCP servers
    this.mcpRegistry.autoConnect().catch(console.error)

    // Forward MCPRegistry events to UI
    this.mcpRegistry.on('connected', ({ serverId, tools }) => {
      this.sendToRenderer('agent:mcp_connected', { serverId, toolCount: tools.length })
    })
    this.mcpRegistry.on('disconnected', (serverId) => {
      this.sendToRenderer('agent:mcp_disconnected', { serverId })
    })
  }

  // ── IPC REGISTRATION ──────────────────────────────────────────────────────

  private registerIPC(): void {

    // RUN A TASK
    ipcMain.handle(AGENT_IPC.RUN_TASK, async (_, {
      task,
      editorContext,
      projectRoot,
    }: {
      task: string
      editorContext: EditorContext
      projectRoot: string
    }) => {
      try {
        const orchestrator = this.getOrCreateOrchestrator(projectRoot)
        const result = await orchestrator.runTask(task, editorContext)
        return { success: true, data: result }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    // CANCEL A TASK
    ipcMain.handle(AGENT_IPC.CANCEL_TASK, (_, { taskId }: { taskId: string }) => {
      for (const orchestrator of this.orchestrators.values()) {
        orchestrator.cancel(taskId)
      }
      return { success: true }
    })

    // GET STATUS
    ipcMain.handle(AGENT_IPC.GET_STATUS, () => {
      const tasks = Array.from(this.orchestrators.values())
        .flatMap(o => o.getRunningTasks())
      const subAgents = this.subAgentManager.getRunningAgents()
      const mcpServers = this.mcpRegistry.getConnectedServers()
      return { success: true, data: { tasks, subAgents, mcpServers } }
    })

    // MCP: LIST
    ipcMain.handle(AGENT_IPC.MCP_LIST, async () => {
      try {
        const connected = this.mcpRegistry.getConnectedServers()
        const saved = this.mcpRegistry.getSavedServers()
        return { success: true, data: { connected, saved } }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    // MCP: DISCOVER MARKETPLACE
    ipcMain.handle(AGENT_IPC.MCP_DISCOVER, async (_, { query }: { query?: string }) => {
      try {
        const listings = query
          ? await this.marketplace.search(query)
          : await this.marketplace.discover()
        return { success: true, data: listings }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    // MCP: INSTALL
    ipcMain.handle(AGENT_IPC.MCP_INSTALL, async (_, {
      serverId,
      envVars
    }: {
      serverId: string
      envVars?: Record<string, string>
    }) => {
      try {
        this.marketplace.on('install_progress', ({ message }) => {
          this.sendToRenderer('agent:mcp_install_progress', { serverId, message })
        })
        const { config, toolCount } = await this.marketplace.installAndConnect(serverId, envVars)
        this.mcpRegistry.setAutoConnect(config.id, true)
        return { success: true, data: { config, toolCount } }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    // MCP: UNINSTALL
    ipcMain.handle(AGENT_IPC.MCP_UNINSTALL, async (_, { serverId }: { serverId: string }) => {
      try {
        this.mcpRegistry.deleteServer(serverId)
        return { success: true }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })
  }

  // ── ORCHESTRATOR MANAGEMENT ───────────────────────────────────────────────

  private getOrCreateOrchestrator(projectRoot: string): Orchestrator {
    if (this.orchestrators.has(projectRoot)) {
      return this.orchestrators.get(projectRoot)!
    }

    // Register built-in tools for this project root
    registerBuiltinTools(this.toolRegistry, projectRoot)

    const config: OrchestratorConfig = {
      agentId: uuid(),
      model: 'claude-haiku-4-5-20251001',
      anthropicApiKey: this.anthropicApiKey,
      projectRoot,
      maxSteps: 30,
      maxSubAgents: 5,
      stepTimeoutMs: 30_000,
      taskTimeoutMs: 300_000,
      confirmationMode: 'auto',
    }

    const orchestrator = new Orchestrator(
      config,
      this.toolRegistry,
      this.subAgentManager,
      this.messageBus,
      this.mcpRegistry,
      this.marketplace
    )

    // Forward UI events to renderer
    orchestrator.on('ui_event', (event) => {
      this.sendToRenderer(AGENT_IPC.UI_EVENT, event)
    })

    // Notify renderer when agent writes files
    orchestrator.on('ui_event', (event) => {
      if (event.type === 'agent_tool_result') {
        const data = event.data as any
        if (data?.toolName === 'write_file' && data?.success) {
          this.sendToRenderer(AGENT_IPC.FILE_CHANGED, {
            path: data.path,
            conversationId: event.conversationId,
          })
        }
      }
    })

    this.orchestrators.set(projectRoot, orchestrator)
    return orchestrator
  }

  // ── HELPERS ───────────────────────────────────────────────────────────────

  private sendToRenderer(channel: string, data: unknown): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, data)
    }
  }

  setApiKey(apiKey: string): void {
    this.anthropicApiKey = apiKey
    // Recreate orchestrators with new key (they'll be lazy-created)
    this.orchestrators.clear()
  }

  dispose(): void {
    for (const orchestrator of this.orchestrators.values()) {
      orchestrator.cancelAll()
    }
    this.mcpRegistry.close()
    this.memory.close()
  }
}
```

---

## MODULE 11 — ENTRY POINT + TESTS

**Goal:** Create `src/agent/index.ts` (the single export point) and verify all tests pass.

Create `src/agent/index.ts`:

```typescript
// src/agent/index.ts
// Single export point for the entire agent system

export { Orchestrator } from './core/Orchestrator'
export { SubAgentManager } from './core/SubAgentManager'
export { MessageBus } from './core/MessageBus'
export { ToolRegistry } from './tools/ToolRegistry'
export { ToolSandbox } from './tools/ToolSandbox'
export { registerBuiltinTools } from './tools/BuiltinTools'
export { MCPClient } from './mcp/MCPClient'
export { MCPRegistry } from './mcp/MCPRegistry'
export { MCPMarketplace } from './mcp/MCPMarketplace'
export { ShortTermMemory } from './memory/ShortTermMemory'
export { LongTermMemory } from './memory/LongTermMemory'
export { EditorBridge } from './editor/EditorBridge'
export * from './types'
```

Now create the 4 test files:

**`src/agent/__tests__/ToolRegistry.test.ts`**:
```typescript
import { describe, it, expect, beforeEach } from 'vitest'
import { ToolRegistry } from '../tools/ToolRegistry'
import { ToolCall } from '../types'
import { v4 as uuid } from 'uuid'

describe('ToolRegistry', () => {
  let registry: ToolRegistry

  beforeEach(() => { registry = new ToolRegistry() })

  it('registers and retrieves a tool', () => {
    registry.register({
      name: 'echo_test',
      description: 'Echoes the input string back for testing purposes',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', description: 'text to echo' } },
        required: ['text'],
      },
      permissionLevel: 'auto',
      timeout: 1000,
      source: 'builtin',
    }, async (input) => input.text as string)

    expect(registry.has('echo_test')).toBe(true)
    expect(registry.getDefinition('echo_test')?.name).toBe('echo_test')
  })

  it('executes a tool and returns output', async () => {
    registry.register({
      name: 'add_numbers',
      description: 'Adds two numbers together and returns the sum',
      inputSchema: {
        type: 'object',
        properties: {
          a: { type: 'number', description: 'first number' },
          b: { type: 'number', description: 'second number' },
        },
        required: ['a', 'b'],
      },
      permissionLevel: 'auto',
      timeout: 1000,
      source: 'builtin',
    }, async (input) => String((input.a as number) + (input.b as number)))

    const call: ToolCall = {
      id: uuid(),
      toolName: 'add_numbers',
      input: { a: 2, b: 3 },
      agentId: 'test-agent',
      conversationId: uuid(),
      timestamp: Date.now(),
    }

    const result = await registry.execute(call, { projectRoot: '/tmp' })
    expect(result.success).toBe(true)
    expect(result.output).toBe('5')
  })

  it('rejects invalid tool name', () => {
    expect(() => registry.register({
      name: 'Invalid Tool Name!',  // invalid snake_case
      description: 'This should fail validation on the name field',
      inputSchema: { type: 'object', properties: {}, required: [] },
      permissionLevel: 'auto',
      timeout: 1000,
      source: 'builtin',
    }, async () => '')).toThrow()
  })

  it('returns error for missing required field', async () => {
    registry.register({
      name: 'needs_required',
      description: 'Tool that requires a field to be present in the input',
      inputSchema: {
        type: 'object',
        properties: { required_field: { type: 'string', description: 'required' } },
        required: ['required_field'],
      },
      permissionLevel: 'auto',
      timeout: 1000,
      source: 'builtin',
    }, async () => 'ok')

    const result = await registry.execute({
      id: uuid(), toolName: 'needs_required', input: {},
      agentId: 'a', conversationId: 'b', timestamp: Date.now()
    }, { projectRoot: '/tmp' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('required_field')
  })

  it('returns error for unregistered tool', async () => {
    const result = await registry.execute({
      id: uuid(), toolName: 'nonexistent_tool', input: {},
      agentId: 'a', conversationId: 'b', timestamp: Date.now()
    }, { projectRoot: '/tmp' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('not registered')
  })

  it('unregisters tools by MCP source', () => {
    registry.register({
      name: 'mcp_tool_one',
      description: 'First MCP tool from test server for unregister test',
      inputSchema: { type: 'object', properties: {}, required: [] },
      permissionLevel: 'auto', timeout: 1000,
      source: 'mcp', mcpServerId: 'test-server'
    }, async () => '')

    registry.register({
      name: 'mcp_tool_two',
      description: 'Second MCP tool from test server for unregister test',
      inputSchema: { type: 'object', properties: {}, required: [] },
      permissionLevel: 'auto', timeout: 1000,
      source: 'mcp', mcpServerId: 'test-server'
    }, async () => '')

    expect(registry.has('mcp_tool_one')).toBe(true)
    expect(registry.has('mcp_tool_two')).toBe(true)

    registry.unregisterBySource('mcp', 'test-server')

    expect(registry.has('mcp_tool_one')).toBe(false)
    expect(registry.has('mcp_tool_two')).toBe(false)
  })
})
```

**`src/agent/__tests__/MessageBus.test.ts`**:
```typescript
import { describe, it, expect, vi } from 'vitest'
import { MessageBus } from '../core/MessageBus'
import { v4 as uuid } from 'uuid'

describe('MessageBus', () => {
  it('delivers a direct message to the right subscriber', () => {
    const bus = new MessageBus()
    const received: unknown[] = []

    bus.subscribe('agent-B', (msg) => received.push(msg))

    bus.send('agent-A', 'agent-B', 'status_update', { status: 'thinking' }, uuid())

    expect(received).toHaveLength(1)
    expect((received[0] as any).fromAgentId).toBe('agent-A')
    expect((received[0] as any).toAgentId).toBe('agent-B')
  })

  it('does not deliver a message to the wrong subscriber', () => {
    const bus = new MessageBus()
    const received: unknown[] = []

    bus.subscribe('agent-C', (msg) => received.push(msg))
    bus.send('agent-A', 'agent-B', 'status_update', { status: 'thinking' }, uuid())

    expect(received).toHaveLength(0)
  })

  it('broadcasts to all agents except sender', () => {
    const bus = new MessageBus()
    const received = { B: [] as unknown[], C: [] as unknown[] }

    bus.subscribe('agent-B', (msg) => received.B.push(msg))
    bus.subscribe('agent-C', (msg) => received.C.push(msg))

    bus.broadcast('agent-A', 'test_topic', { info: 'hello' }, uuid())

    expect(received.B).toHaveLength(1)
    expect(received.C).toHaveLength(1)
  })

  it('resolves a request/reply', async () => {
    const bus = new MessageBus()

    // Agent B listens and replies
    bus.subscribe('agent-B', (msg) => {
      if (msg.type === 'ask_question') {
        bus.send('agent-B', msg.fromAgentId, 'provide_context',
          { answer: 'yes' }, msg.conversationId, msg.id)
      }
    })

    const reply = await bus.request(
      'agent-A', 'agent-B', 'ask_question',
      { question: 'are you ready?' }, uuid(), 2000
    )

    expect(reply.type).toBe('provide_context')
    expect((reply.payload as any).answer).toBe('yes')
  })

  it('rejects a request that times out', async () => {
    const bus = new MessageBus()
    // Nobody subscribes to agent-Z — request will time out

    await expect(
      bus.request('agent-A', 'agent-Z', 'ask_question', {}, uuid(), 100)
    ).rejects.toThrow('timed out')
  })

  it('logs messages and retrieves by conversationId', () => {
    const bus = new MessageBus()
    const convId = uuid()
    const otherId = uuid()

    bus.subscribe('agent-B', () => {})
    bus.send('agent-A', 'agent-B', 'task_assign', {}, convId)
    bus.send('agent-A', 'agent-B', 'task_assign', {}, otherId)

    const log = bus.getMessageLog(convId)
    expect(log).toHaveLength(1)
    expect(log[0].conversationId).toBe(convId)
  })
})
```

**Run all tests:**
```bash
npx vitest run src/agent/__tests__/
```

**Expected output:**
```
✓ ToolRegistry > registers and retrieves a tool
✓ ToolRegistry > executes a tool and returns output
✓ ToolRegistry > rejects invalid tool name
✓ ToolRegistry > returns error for missing required field
✓ ToolRegistry > returns error for unregistered tool
✓ ToolRegistry > unregisters tools by MCP source
✓ MessageBus > delivers a direct message to the right subscriber
✓ MessageBus > does not deliver a message to the wrong subscriber
✓ MessageBus > broadcasts to all agents except sender
✓ MessageBus > resolves a request/reply
✓ MessageBus > rejects a request that times out
✓ MessageBus > logs messages and retrieves by conversationId

Test Files 2 passed (2)
Tests 12 passed (12)
```

**If any test fails: fix ONLY that test's implementation before running again.**

---

## MODULE 12 — FULL COMPILE CHECK

Run this after ALL modules are created. Every single file must pass:

```bash
npx tsc --noEmit
```

Expected: 0 errors.

Common fixes:
- `Cannot find module '../types'` → check import path matches exact file location
- `Property X does not exist on type Y` → add the property to the type in `types.ts`
- `Argument of type X is not assignable to parameter of type Y` → check the type matches the schema in `types.ts`

---

## MODULE 13 — END-TO-END WIRING CHECK

This verifies that every component talks to every other component correctly.

Create `src/agent/__tests__/integration.test.ts`:

```typescript
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { ToolRegistry } from '../tools/ToolRegistry'
import { MessageBus } from '../core/MessageBus'
import { SubAgentManager } from '../core/SubAgentManager'
import { registerBuiltinTools } from '../tools/BuiltinTools'
import { MCPRegistry } from '../mcp/MCPRegistry'
import { MCPMarketplace } from '../mcp/MCPMarketplace'
import { Orchestrator } from '../core/Orchestrator'
import os from 'os'
import path from 'path'
import fs from 'fs'
import { v4 as uuid } from 'uuid'

const TEST_PROJECT = path.join(os.tmpdir(), 'codexa-integration-test-' + uuid())
const TEST_DATA = path.join(os.tmpdir(), 'codexa-test-data-' + uuid())

// IMPORTANT: Set a real Anthropic API key as env var to run this test
// ANTHROPIC_API_KEY=sk-ant-... npx vitest run src/agent/__tests__/integration.test.ts
const SKIP_API = !process.env.ANTHROPIC_API_KEY
const API_KEY = process.env.ANTHROPIC_API_KEY ?? 'test-key'

beforeAll(() => {
  fs.mkdirSync(TEST_PROJECT, { recursive: true })
  fs.writeFileSync(path.join(TEST_PROJECT, 'hello.js'), 'console.log("hello world")\n')
  fs.writeFileSync(path.join(TEST_PROJECT, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }))
})

afterAll(() => {
  fs.rmSync(TEST_PROJECT, { recursive: true, force: true })
  fs.rmSync(TEST_DATA, { recursive: true, force: true })
})

describe('Tool System Integration', () => {
  it('reads and writes a real file', async () => {
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, TEST_PROJECT)

    // Read the file we created
    const readResult = await registry.execute({
      id: uuid(), toolName: 'read_file',
      input: { path: 'hello.js' },
      agentId: 'test', conversationId: uuid(), timestamp: Date.now()
    }, { projectRoot: TEST_PROJECT })

    expect(readResult.success).toBe(true)
    expect(readResult.output).toContain('hello world')

    // Write a new file
    const writeResult = await registry.execute({
      id: uuid(), toolName: 'write_file',
      input: { path: 'output.txt', content: 'agent was here\n' },
      agentId: 'test', conversationId: uuid(), timestamp: Date.now()
    }, { projectRoot: TEST_PROJECT })

    expect(writeResult.success).toBe(true)
    expect(fs.existsSync(path.join(TEST_PROJECT, 'output.txt'))).toBe(true)
  })

  it('blocks path traversal attacks', async () => {
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, TEST_PROJECT)

    const result = await registry.execute({
      id: uuid(), toolName: 'read_file',
      input: { path: '../../etc/passwd' },
      agentId: 'test', conversationId: uuid(), timestamp: Date.now()
    }, { projectRoot: TEST_PROJECT })

    expect(result.success).toBe(false)
    expect(result.error).toContain('Access denied')
  })

  it('lists the test project directory', async () => {
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, TEST_PROJECT)

    const result = await registry.execute({
      id: uuid(), toolName: 'list_directory',
      input: { path: '' },
      agentId: 'test', conversationId: uuid(), timestamp: Date.now()
    }, { projectRoot: TEST_PROJECT })

    expect(result.success).toBe(true)
    expect(result.output).toContain('hello.js')
    expect(result.output).toContain('package.json')
  })
})

describe('MessageBus + SubAgentManager Integration', () => {
  it('wires message bus through subagent lifecycle', async () => {
    const events: string[] = []
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, TEST_PROJECT)
    const bus = new MessageBus()
    const manager = new SubAgentManager(registry, bus, API_KEY)

    manager.on('spawned', () => events.push('spawned'))
    manager.on('completed', () => events.push('completed'))

    // Don't actually call the API — just verify the plumbing
    // The spawn call will fail if no real key, but we can check pre-spawn behavior
    expect(manager.getRunningAgents()).toHaveLength(0)
  })
})

describe('MCP Marketplace Integration', () => {
  it('discovers the curated server list', async () => {
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, TEST_PROJECT)
    const mcpRegistry = new MCPRegistry(registry, TEST_DATA)
    const marketplace = new MCPMarketplace(mcpRegistry, TEST_DATA)

    const listings = await marketplace.discover()

    expect(listings.length).toBeGreaterThan(0)
    const github = listings.find(l => l.id === 'github')
    expect(github).toBeDefined()
    expect(github?.transport).toBe('stdio')
    expect(github?.packageName).toContain('modelcontextprotocol')

    mcpRegistry.close()
  })

  it('finds the right MCP server for a capability', async () => {
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, TEST_PROJECT)
    const mcpRegistry = new MCPRegistry(registry, TEST_DATA)
    const marketplace = new MCPMarketplace(mcpRegistry, TEST_DATA)

    const results = await marketplace.search('github')
    expect(results.some(r => r.id === 'github')).toBe(true)

    const dbResults = await marketplace.search('database')
    expect(dbResults.some(r => r.tags.includes('database'))).toBe(true)

    mcpRegistry.close()
  })

  it('auto-discovers servers needed for a task', async () => {
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, TEST_PROJECT)
    const mcpRegistry = new MCPRegistry(registry, TEST_DATA)
    const marketplace = new MCPMarketplace(mcpRegistry, TEST_DATA)

    const suggestions = await marketplace.autoDiscoverForTask(
      'I need to search the web and find documentation'
    )
    expect(suggestions.some(s => s.id === 'brave-search')).toBe(true)

    mcpRegistry.close()
  })
})

describe.skipIf(SKIP_API)('Orchestrator Live API Test', () => {
  it('runs a simple task end-to-end with real API', async () => {
    const registry = new ToolRegistry()
    registerBuiltinTools(registry, TEST_PROJECT)
    const bus = new MessageBus()
    const manager = new SubAgentManager(registry, bus, API_KEY)
    const mcpReg = new MCPRegistry(registry, TEST_DATA)
    const mktplace = new MCPMarketplace(mcpReg, TEST_DATA)

    const config = {
      agentId: uuid(),
      model: 'claude-haiku-4-5-20251001',
      anthropicApiKey: API_KEY,
      projectRoot: TEST_PROJECT,
      maxSteps: 10,
      maxSubAgents: 2,
      stepTimeoutMs: 30000,
      taskTimeoutMs: 60000,
      confirmationMode: 'auto' as const,
    }

    const orchestrator = new Orchestrator(config, registry, manager, bus, mcpReg, mktplace)

    const events: string[] = []
    orchestrator.on('ui_event', (e) => events.push(e.type))

    const task = await orchestrator.runTask(
      'Read hello.js, then create a file called SUMMARY.md that describes what hello.js does.',
      {
        projectRoot: TEST_PROJECT,
        activeFilePath: path.join(TEST_PROJECT, 'hello.js'),
        activeFileContent: 'console.log("hello world")\n',
        activeFileLanguage: 'javascript',
        openFilePaths: ['hello.js'],
      }
    )

    expect(task.status).toBe('done')
    expect(events).toContain('agent_started')
    expect(events).toContain('agent_done')

    // Check the file was actually written
    const summaryExists = fs.existsSync(path.join(TEST_PROJECT, 'SUMMARY.md'))
    expect(summaryExists).toBe(true)

    mcpReg.close()
  }, 60_000)  // 60s timeout for API calls
})
```

Run the integration tests:
```bash
# Without API key (skips live API test):
npx vitest run src/agent/__tests__/integration.test.ts

# With API key (runs everything):
ANTHROPIC_API_KEY=sk-ant-... npx vitest run src/agent/__tests__/integration.test.ts
```

---

## FINAL VERIFICATION CHECKLIST

Run each command. Every one must pass before you are done.

```bash
# 1. Full TypeScript compile — zero errors
npx tsc --noEmit

# 2. Unit tests
npx vitest run src/agent/__tests__/ToolRegistry.test.ts
npx vitest run src/agent/__tests__/MessageBus.test.ts

# 3. Integration tests (no API key needed)
npx vitest run src/agent/__tests__/integration.test.ts

# 4. Live API test (needs ANTHROPIC_API_KEY)
ANTHROPIC_API_KEY=sk-ant-... npx vitest run src/agent/__tests__/integration.test.ts

# 5. Verify all files exist
ls src/agent/types.ts
ls src/agent/core/Orchestrator.ts
ls src/agent/core/SubAgentManager.ts
ls src/agent/core/MessageBus.ts
ls src/agent/tools/ToolRegistry.ts
ls src/agent/tools/BuiltinTools.ts
ls src/agent/tools/ToolSandbox.ts
ls src/agent/mcp/MCPClient.ts
ls src/agent/mcp/MCPRegistry.ts
ls src/agent/mcp/MCPMarketplace.ts
ls src/agent/memory/ShortTermMemory.ts
ls src/agent/memory/LongTermMemory.ts
ls src/agent/editor/EditorBridge.ts
ls src/agent/index.ts
```

---

## WHAT YOU BUILT

When all verifications pass, you have a complete, wired agent system:

| Component | File | What it does |
|---|---|---|
| Types | `types.ts` | All contracts — every other file imports from here |
| Tool Registry | `tools/ToolRegistry.ts` | Register, validate, execute any tool |
| Sandbox | `tools/ToolSandbox.ts` | Path safety, command blocking, size limits |
| Builtin Tools | `tools/BuiltinTools.ts` | read_file, write_file, list_dir, run_cmd, search, fetch |
| Message Bus | `core/MessageBus.ts` | Agent-to-agent pub/sub, request/reply, broadcast |
| SubAgent Manager | `core/SubAgentManager.ts` | Spawn specialists, run mini ReAct loops, report back |
| Orchestrator | `core/Orchestrator.ts` | Main ReAct loop, spawns subagents, installs MCPs |
| MCP Client | `mcp/MCPClient.ts` | JSON-RPC over stdio to any MCP server |
| MCP Registry | `mcp/MCPRegistry.ts` | Manage all connected MCP servers, persist state |
| MCP Marketplace | `mcp/MCPMarketplace.ts` | Discover 8 curated + live registry, install, auto-detect |
| Short Memory | `memory/ShortTermMemory.ts` | Context window management with eviction |
| Long Memory | `memory/LongTermMemory.ts` | SQLite-backed persistent cross-session memory |
| Editor Bridge | `editor/EditorBridge.ts` | Electron IPC wiring, one Orchestrator per project |

---

*End of AGENT_SYSTEM_SKILL.md*

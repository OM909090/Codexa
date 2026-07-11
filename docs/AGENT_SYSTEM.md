# SKILL: Full Multi-Agent System with MCP Marketplace
# For: AI Coding Agent Desktop Applications (Cursor / Windsurf class)
# Read this entire file before writing a single line of code.
# Version: 1.0 | Scope: Agent infrastructure only (not UI, not editor)

---

## WHAT THIS SKILL BUILDS

A production-grade multi-agent orchestration system where:

- An **Orchestrator Agent** receives user tasks and decomposes them
- **Specialist Subagents** execute subtasks in parallel or sequence
- Every agent has access to a **Tool Registry** with typed, sandboxed tools
- Subagents **communicate with each other** via a typed message bus
- When an agent needs a tool it doesn't have, it queries the **MCP Marketplace**, installs the server, and uses it — all autonomously
- The **MCP Client** maintains live connections to all installed MCP servers

This skill file is a machine-executable specification. Every section is a build step.
Follow the sections in order. Do not skip verification steps.

---

## SYSTEM TOPOLOGY

```
User Task
    │
    ▼
┌─────────────────────────────────────────────────────────────┐
│                    ORCHESTRATOR AGENT                        │
│  - Receives task, builds execution plan                      │
│  - Spawns subagents, assigns subtasks                        │
│  - Monitors progress, handles failures                       │
│  - Aggregates results, responds to user                      │
└────────────┬──────────────────────────────────┬─────────────┘
             │ spawns                            │ spawns
             ▼                                  ▼
┌────────────────────┐              ┌────────────────────────┐
│   SUBAGENT: Coder  │◄────────────►│  SUBAGENT: Researcher  │
│  - Writes code     │  message bus │  - Reads docs/web      │
│  - Runs tests      │              │  - Finds examples      │
│  - Fixes errors    │              │  - Answers questions   │
└────────┬───────────┘              └───────────┬────────────┘
         │                                      │
         ▼                                      ▼
┌─────────────────────────────────────────────────────────────┐
│                      TOOL REGISTRY                           │
│  Static tools: read_file, write_file, run_command, search   │
│  Dynamic tools: loaded from MCP servers at runtime          │
└──────────────────────────┬──────────────────────────────────┘
                           │ when tool not found
                           ▼
┌─────────────────────────────────────────────────────────────┐
│                    MCP MARKETPLACE                           │
│  - Search registry (npm, mcp.run, custom)                   │
│  - Install MCP server packages                              │
│  - Connect via stdio or SSE                                  │
│  - Expose new tools to registry                             │
└─────────────────────────────────────────────────────────────┘
```

---

## TECHNOLOGY DECISIONS (LOCKED)

| Concern | Technology | Reason |
|---|---|---|
| Agent runtime | TypeScript (Node.js 20+) | Best LLM SDK support, async streams |
| AI provider | `@anthropic-ai/sdk` (primary) | Best tool_use, streaming |
| AI fallback | `openai` npm package | GPT-4o fallback |
| Message bus | `EventEmitter3` + typed channels | Zero-dep, fast, synchronous |
| MCP client | `@modelcontextprotocol/sdk` | Official MCP TypeScript SDK |
| Tool sandbox | Node.js `vm` module | Built-in, no extra deps |
| Persistence | `better-sqlite3` | Sync, embedded, fast |
| Process runner | `execa` | Cross-platform shell, streams |
| Schema validation | `zod` | Runtime type safety on all IPC |
| Logging | `pino` | Structured JSON logs, fast |
| Testing | `vitest` | Fast, ESM-native |

Install all at once:
```bash
npm install @anthropic-ai/sdk openai @modelcontextprotocol/sdk \
  eventemitter3 better-sqlite3 execa zod pino uuid \
  @types/better-sqlite3 @types/node typescript tsx vitest
```

---

## DIRECTORY STRUCTURE

Create this exact structure under `src/agent/`:

```
src/agent/
├── index.ts                    ← Public API: export everything users import
│
├── types/
│   ├── agent.types.ts          ← Agent, SubAgent, Task, Plan types
│   ├── tool.types.ts           ← Tool, ToolCall, ToolResult types
│   ├── message.types.ts        ← Inter-agent message bus types
│   ├── mcp.types.ts            ← MCP server, capability, marketplace types
│   └── events.types.ts         ← All typed EventEmitter channel names
│
├── core/
│   ├── Orchestrator.ts         ← Master agent: planning, spawning, aggregating
│   ├── SubAgent.ts             ← Base class all subagents extend
│   ├── AgentRegistry.ts        ← Tracks all live subagent instances
│   ├── AgentFactory.ts         ← Creates the right subagent type for a task
│   └── AgentSession.ts         ← One user task = one session with full audit log
│
├── agents/
│   ├── CoderAgent.ts           ← Writes, edits, debugs code
│   ├── ResearchAgent.ts        ← Reads files, searches, reads docs
│   ├── TestAgent.ts            ← Runs tests, reports failures
│   ├── PlannerAgent.ts         ← Decomposes complex tasks into subtasks
│   └── ReviewAgent.ts          ← Reviews code, suggests improvements
│
├── bus/
│   ├── MessageBus.ts           ← Typed pub/sub between agents
│   ├── MessageRouter.ts        ← Routes messages to correct agent instance
│   └── MessageQueue.ts         ← Persistent queue for async delivery
│
├── tools/
│   ├── ToolRegistry.ts         ← Central registry: register, lookup, execute tools
│   ├── ToolExecutor.ts         ← Validates input, runs tool, validates output
│   ├── ToolSandbox.ts          ← Sandboxes dangerous tool calls
│   └── builtin/
│       ├── FileTools.ts        ← read_file, write_file, create_file, delete_file, list_dir
│       ├── ShellTools.ts       ← run_command, run_tests, check_syntax
│       ├── SearchTools.ts      ← search_codebase, search_web, find_symbol
│       ├── GitTools.ts         ← git_status, git_diff, git_commit, git_log
│       └── ContextTools.ts     ← get_file_tree, get_diagnostics, get_active_file
│
├── mcp/
│   ├── MCPClient.ts            ← Connects to MCP servers, lists/calls tools
│   ├── MCPMarketplace.ts       ← Discovers, installs, manages MCP packages
│   ├── MCPRegistry.ts          ← Installed MCP servers and their capabilities
│   ├── MCPBridge.ts            ← Bridges MCP tools → ToolRegistry
│   └── servers/
│       └── MCPServerProcess.ts ← Manages a single MCP server subprocess lifecycle
│
├── planning/
│   ├── TaskPlanner.ts          ← Converts user goal into DAG of subtasks
│   ├── ExecutionPlan.ts        ← Plan data structure with dependency tracking
│   └── PlanValidator.ts        ← Validates plan before execution starts
│
├── memory/
│   ├── ShortTermMemory.ts      ← Active context: current task + recent results
│   ├── LongTermMemory.ts       ← SQLite: past tasks, agent decisions, user prefs
│   └── WorkingMemory.ts        ← Shared blackboard all agents in a session can read
│
├── prompt/
│   ├── PromptBuilder.ts        ← Assembles system prompt for each agent type
│   ├── ContextAssembler.ts     ← Selects and formats context for each LLM call
│   └── templates/
│       ├── orchestrator.txt    ← Orchestrator system prompt template
│       ├── coder.txt           ← Coder agent system prompt template
│       ├── researcher.txt      ← Researcher system prompt template
│       └── planner.txt         ← Planner system prompt template
│
├── db/
│   └── AgentDB.ts              ← All SQLite operations: sessions, logs, memory
│
└── __tests__/
    ├── orchestrator.test.ts
    ├── tool-registry.test.ts
    ├── message-bus.test.ts
    └── mcp-client.test.ts
```

---

## SECTION 1 — TYPE SYSTEM

**Build these first. Every other file imports from here.**

### `src/agent/types/agent.types.ts`

```typescript
import { z } from 'zod'

// ─── Agent Identity ─────────────────────────────────────────────────────────

export const AgentRole = z.enum([
  'orchestrator',
  'coder',
  'researcher',
  'tester',
  'planner',
  'reviewer',
  'custom',
])
export type AgentRole = z.infer<typeof AgentRole>

export const AgentStatus = z.enum([
  'idle',
  'thinking',
  'executing',
  'waiting',    // waiting for a message from another agent
  'done',
  'error',
  'cancelled',
])
export type AgentStatus = z.infer<typeof AgentStatus>

export const AgentConfig = z.object({
  id: z.string().uuid(),
  role: AgentRole,
  model: z.string().default('claude-sonnet-4-20250514'),
  maxSteps: z.number().int().min(1).max(100).default(30),
  maxTokensPerStep: z.number().int().default(4096),
  stepTimeoutMs: z.number().int().default(30_000),
  taskTimeoutMs: z.number().int().default(300_000),
  allowedTools: z.array(z.string()).optional(),   // undefined = all tools
  forbiddenTools: z.array(z.string()).default([]),
  confirmBeforeWrite: z.boolean().default(false),
  parallelTools: z.boolean().default(false),
  temperature: z.number().min(0).max(1).default(0),
})
export type AgentConfig = z.infer<typeof AgentConfig>

// ─── Task ───────────────────────────────────────────────────────────────────

export const TaskPriority = z.enum(['low', 'normal', 'high', 'critical'])
export type TaskPriority = z.infer<typeof TaskPriority>

export const Task = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  parentTaskId: z.string().uuid().optional(),   // if this is a subtask
  title: z.string(),
  description: z.string(),
  context: z.record(z.unknown()).optional(),    // arbitrary k/v context
  priority: TaskPriority.default('normal'),
  assignedTo: AgentRole.optional(),             // which agent type should handle this
  dependsOn: z.array(z.string()).default([]),   // task IDs this must wait for
  createdAt: z.number(),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
  status: z.enum(['pending', 'running', 'done', 'failed', 'cancelled']).default('pending'),
  result: z.string().optional(),
  error: z.string().optional(),
})
export type Task = z.infer<typeof Task>

// ─── Agent Step (one LLM call + tool calls) ─────────────────────────────────

export const AgentStep = z.object({
  id: z.string().uuid(),
  agentId: z.string().uuid(),
  taskId: z.string().uuid(),
  sessionId: z.string().uuid(),
  stepNumber: z.number().int(),
  thought: z.string().optional(),        // agent's reasoning text
  toolCalls: z.array(z.any()).default([]),
  toolResults: z.array(z.any()).default([]),
  inputTokens: z.number().int().default(0),
  outputTokens: z.number().int().default(0),
  durationMs: z.number().int().default(0),
  createdAt: z.number(),
})
export type AgentStep = z.infer<typeof AgentStep>

// ─── Session ─────────────────────────────────────────────────────────────────

export const AgentSession = z.object({
  id: z.string().uuid(),
  userRequest: z.string(),
  projectPath: z.string(),
  status: z.enum(['running', 'done', 'failed', 'cancelled']),
  createdAt: z.number(),
  completedAt: z.number().optional(),
  totalInputTokens: z.number().int().default(0),
  totalOutputTokens: z.number().int().default(0),
  totalSteps: z.number().int().default(0),
  result: z.string().optional(),
})
export type AgentSession = z.infer<typeof AgentSession>

// ─── Execution Plan ──────────────────────────────────────────────────────────

export const PlanStep = z.object({
  id: z.string().uuid(),
  title: z.string(),
  description: z.string(),
  agentRole: AgentRole,
  dependsOn: z.array(z.string()).default([]),  // step IDs
  estimatedComplexity: z.enum(['trivial', 'simple', 'medium', 'complex']).default('simple'),
  requiredTools: z.array(z.string()).default([]),
})
export type PlanStep = z.infer<typeof PlanStep>

export const ExecutionPlan = z.object({
  sessionId: z.string().uuid(),
  goal: z.string(),
  steps: z.array(PlanStep),
  parallel: z.boolean().default(false),
  createdAt: z.number(),
})
export type ExecutionPlan = z.infer<typeof ExecutionPlan>
```

### `src/agent/types/tool.types.ts`

```typescript
import { z } from 'zod'

export const ToolPermission = z.enum([
  'read',         // read-only filesystem access
  'write',        // write filesystem access
  'execute',      // run shell commands
  'network',      // make HTTP requests
  'dangerous',    // requires explicit user confirmation
])
export type ToolPermission = z.infer<typeof ToolPermission>

export const ToolDefinition = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),   // snake_case
  description: z.string().min(10),
  category: z.string().default('general'),
  permissions: z.array(ToolPermission),
  inputSchema: z.record(z.unknown()),   // JSON Schema object
  outputSchema: z.record(z.unknown()).optional(),
  // The actual implementation function — NOT in the schema sent to LLM
  execute: z.function().optional(),
  source: z.enum(['builtin', 'mcp', 'extension']).default('builtin'),
  mcpServer: z.string().optional(),     // if source === 'mcp'
  timeout: z.number().int().default(30_000),
  cacheable: z.boolean().default(false),
})
export type ToolDefinition = z.infer<typeof ToolDefinition>

export const ToolCall = z.object({
  id: z.string(),
  name: z.string(),
  input: z.record(z.unknown()),
  agentId: z.string(),
  taskId: z.string(),
  sessionId: z.string(),
  calledAt: z.number(),
})
export type ToolCall = z.infer<typeof ToolCall>

export const ToolResult = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  success: z.boolean(),
  output: z.string(),         // always string — LLM reads strings
  error: z.string().optional(),
  durationMs: z.number().int(),
  fromCache: z.boolean().default(false),
})
export type ToolResult = z.infer<typeof ToolResult>
```

### `src/agent/types/message.types.ts`

```typescript
import { z } from 'zod'

// Every message between agents goes through the typed message bus.
// No agent calls another agent's methods directly.

export const MessageType = z.enum([
  // Orchestrator → Subagent
  'task:assign',          // give a task to a subagent
  'task:cancel',          // cancel a running task
  'task:pause',           // pause (keep state)
  'task:resume',          // resume paused task
  // Subagent → Orchestrator
  'task:progress',        // progress update (non-blocking)
  'task:complete',        // task is done, here is the result
  'task:failed',          // task failed, here is the error
  'task:needs_input',     // agent is blocked, needs user/orchestrator input
  // Subagent ↔ Subagent
  'query:request',        // agent A asks agent B a question
  'query:response',       // agent B answers agent A's question
  'artifact:share',       // share a produced artifact (code, data) with another agent
  'artifact:request',     // request an artifact from another agent
  // Broadcast (any agent → all agents in session)
  'context:update',       // new information all agents should know
  'error:broadcast',      // non-fatal error all agents should be aware of
  // System
  'agent:ready',          // subagent finished initializing
  'agent:shutdown',       // agent is shutting down
  'heartbeat',            // liveness ping
])
export type MessageType = z.infer<typeof MessageType>

export const AgentMessage = z.object({
  id: z.string().uuid(),
  type: MessageType,
  fromAgentId: z.string(),         // 'orchestrator' or UUID
  toAgentId: z.string(),           // agent UUID, 'orchestrator', or 'broadcast'
  sessionId: z.string().uuid(),
  payload: z.record(z.unknown()),
  replyToMessageId: z.string().optional(),   // for query:response
  priority: z.enum(['low', 'normal', 'high']).default('normal'),
  timestamp: z.number(),
  ttl: z.number().optional(),               // message expires after N ms
})
export type AgentMessage = z.infer<typeof AgentMessage>

// Specific payload shapes for each message type:

export interface TaskAssignPayload {
  task: import('./agent.types').Task
  allowedTools: string[]
  contextSnapshot: Record<string, unknown>  // working memory snapshot
}

export interface TaskCompletePayload {
  taskId: string
  result: string
  artifacts: Array<{ type: string; path?: string; content?: string }>
  stepCount: number
  tokenUsage: { input: number; output: number }
}

export interface QueryRequestPayload {
  question: string
  context?: string
  expectedFormat?: 'text' | 'json' | 'code'
  responseTimeoutMs?: number
}

export interface ArtifactSharePayload {
  artifactId: string
  artifactType: 'file' | 'code_block' | 'data' | 'plan'
  path?: string
  content?: string
  language?: string
  description: string
}
```

### `src/agent/types/mcp.types.ts`

```typescript
import { z } from 'zod'

export const MCPTransport = z.enum(['stdio', 'sse', 'http'])
export type MCPTransport = z.infer<typeof MCPTransport>

export const MCPServerConfig = z.object({
  id: z.string(),                           // unique slug: 'github', 'postgres', etc.
  name: z.string(),
  version: z.string(),
  description: z.string(),
  transport: MCPTransport,
  // For stdio transport:
  command: z.string().optional(),           // e.g. 'npx'
  args: z.array(z.string()).default([]),    // e.g. ['-y', '@modelcontextprotocol/server-github']
  env: z.record(z.string()).default({}),   // e.g. { GITHUB_TOKEN: '...' }
  // For SSE/HTTP transport:
  url: z.string().optional(),
  headers: z.record(z.string()).default({}),
  // Metadata
  installedAt: z.number(),
  lastUsedAt: z.number().optional(),
  enabled: z.boolean().default(true),
  autoConnect: z.boolean().default(true),
  requiredEnvVars: z.array(z.string()).default([]),
})
export type MCPServerConfig = z.infer<typeof MCPServerConfig>

export const MCPCapability = z.object({
  serverId: z.string(),
  tools: z.array(z.object({
    name: z.string(),
    description: z.string(),
    inputSchema: z.record(z.unknown()),
  })),
  resources: z.array(z.object({
    uri: z.string(),
    name: z.string(),
    description: z.string().optional(),
    mimeType: z.string().optional(),
  })).default([]),
  prompts: z.array(z.object({
    name: z.string(),
    description: z.string().optional(),
  })).default([]),
})
export type MCPCapability = z.infer<typeof MCPCapability>

// Marketplace listing — what the marketplace API returns
export const MCPMarketplaceListing = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  packageName: z.string(),       // npm package name
  version: z.string(),
  author: z.string(),
  tags: z.array(z.string()),
  weeklyDownloads: z.number().int().optional(),
  stars: z.number().int().optional(),
  transport: MCPTransport,
  requiredEnvVars: z.array(z.object({
    name: z.string(),
    description: z.string(),
    required: z.boolean(),
  })).default([]),
  installCommand: z.string(),    // e.g. 'npx -y @modelcontextprotocol/server-github'
  sourceUrl: z.string().optional(),
  verified: z.boolean().default(false),
})
export type MCPMarketplaceListing = z.infer<typeof MCPMarketplaceListing>
```

---

## SECTION 2 — MESSAGE BUS

The message bus is the nervous system. Build it before any agents.

### `src/agent/bus/MessageBus.ts`

```typescript
import EventEmitter from 'eventemitter3'
import { AgentMessage, MessageType } from '../types/message.types'
import { v4 as uuid } from 'uuid'
import pino from 'pino'

const log = pino({ name: 'MessageBus' })

type MessageHandler = (message: AgentMessage) => void | Promise<void>

export class MessageBus {
  private emitter = new EventEmitter()
  private messageLog: AgentMessage[] = []
  private pendingReplies = new Map<string, {
    resolve: (msg: AgentMessage) => void
    reject: (err: Error) => void
    timeout: NodeJS.Timeout
  }>()

  /**
   * Subscribe to all messages of a given type directed at a specific agent.
   * Returns an unsubscribe function.
   */
  subscribe(
    agentId: string,
    messageType: MessageType | '*',
    handler: MessageHandler
  ): () => void {
    const channel = messageType === '*'
      ? `agent:${agentId}`
      : `agent:${agentId}:${messageType}`

    const wrappedHandler = async (message: AgentMessage) => {
      try {
        await handler(message)
      } catch (err) {
        log.error({ err, messageId: message.id, agentId }, 'Message handler threw')
      }
    }

    this.emitter.on(channel, wrappedHandler)
    return () => this.emitter.off(channel, wrappedHandler)
  }

  /**
   * Publish a message. Delivers to the addressed agent and to broadcast listeners.
   */
  publish(message: Omit<AgentMessage, 'id' | 'timestamp'>): AgentMessage {
    const fullMessage: AgentMessage = {
      ...message,
      id: uuid(),
      timestamp: Date.now(),
    }

    this.messageLog.push(fullMessage)
    log.debug({ messageId: fullMessage.id, type: fullMessage.type, to: fullMessage.toAgentId }, 'Message published')

    if (fullMessage.toAgentId === 'broadcast') {
      this.emitter.emit('broadcast', fullMessage)
    } else {
      // Deliver to specific agent
      this.emitter.emit(`agent:${fullMessage.toAgentId}`, fullMessage)
      this.emitter.emit(`agent:${fullMessage.toAgentId}:${fullMessage.type}`, fullMessage)
    }

    // Also deliver to the sender so they can see their own publishes in the log
    this.emitter.emit('all', fullMessage)

    // Resolve pending reply if this is a response
    if (fullMessage.replyToMessageId) {
      const pending = this.pendingReplies.get(fullMessage.replyToMessageId)
      if (pending) {
        clearTimeout(pending.timeout)
        this.pendingReplies.delete(fullMessage.replyToMessageId)
        pending.resolve(fullMessage)
      }
    }

    return fullMessage
  }

  /**
   * Send a query and wait for a response. Used for agent-to-agent questions.
   */
  async request(
    message: Omit<AgentMessage, 'id' | 'timestamp'>,
    timeoutMs = 30_000
  ): Promise<AgentMessage> {
    const sentMessage = this.publish(message)

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingReplies.delete(sentMessage.id)
        reject(new Error(`Message ${sentMessage.id} timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pendingReplies.set(sentMessage.id, { resolve, reject, timeout })
    })
  }

  /**
   * Subscribe to ALL messages (for logging/debugging).
   */
  subscribeAll(handler: MessageHandler): () => void {
    this.emitter.on('all', handler)
    return () => this.emitter.off('all', handler)
  }

  /**
   * Get message history for a session.
   */
  getSessionLog(sessionId: string): AgentMessage[] {
    return this.messageLog.filter(m => m.sessionId === sessionId)
  }

  /**
   * Clear log entries older than N ms.
   */
  pruneLog(maxAgeMs = 3_600_000) {
    const cutoff = Date.now() - maxAgeMs
    this.messageLog = this.messageLog.filter(m => m.timestamp > cutoff)
  }
}

// Singleton — one bus per app process
export const globalBus = new MessageBus()
```

---

## SECTION 3 — TOOL REGISTRY

### `src/agent/tools/ToolRegistry.ts`

```typescript
import { ToolDefinition, ToolCall, ToolResult } from '../types/tool.types'
import { ToolExecutor } from './ToolExecutor'
import pino from 'pino'
import { v4 as uuid } from 'uuid'

const log = pino({ name: 'ToolRegistry' })

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>()
  private executor: ToolExecutor
  private resultCache = new Map<string, { result: ToolResult; expiresAt: number }>()

  constructor(executor: ToolExecutor) {
    this.executor = executor
  }

  /**
   * Register a tool. Overwrites if name already exists (allows MCP to override builtins).
   */
  register(tool: ToolDefinition): void {
    if (!tool.name.match(/^[a-z][a-z0-9_]*$/)) {
      throw new Error(`Invalid tool name: ${tool.name}. Must be snake_case.`)
    }
    this.tools.set(tool.name, tool)
    log.info({ toolName: tool.name, source: tool.source }, 'Tool registered')
  }

  registerMany(tools: ToolDefinition[]): void {
    tools.forEach(t => this.register(t))
  }

  unregister(name: string): void {
    this.tools.delete(name)
    log.info({ toolName: name }, 'Tool unregistered')
  }

  /**
   * Unregister all tools from a specific MCP server.
   */
  unregisterByServer(serverId: string): void {
    for (const [name, tool] of this.tools.entries()) {
      if (tool.mcpServer === serverId) this.tools.delete(name)
    }
  }

  /**
   * Get a tool's definition. Returns undefined if not found.
   */
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  /**
   * Get all tools (or a filtered subset by names).
   */
  getAll(names?: string[]): ToolDefinition[] {
    const all = Array.from(this.tools.values())
    if (!names) return all
    return all.filter(t => names.includes(t.name))
  }

  /**
   * Get tools in the format Anthropic's API expects (tool_use parameter).
   */
  toAnthropicFormat(names?: string[]): Array<{
    name: string
    description: string
    input_schema: Record<string, unknown>
  }> {
    return this.getAll(names).map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }))
  }

  /**
   * Check if a tool exists.
   */
  has(name: string): boolean {
    return this.tools.has(name)
  }

  /**
   * Find tools by category.
   */
  getByCategory(category: string): ToolDefinition[] {
    return Array.from(this.tools.values()).filter(t => t.category === category)
  }

  /**
   * Execute a tool call. Handles caching, permissions, sandboxing.
   */
  async execute(call: Omit<ToolCall, 'calledAt'>): Promise<ToolResult> {
    const tool = this.tools.get(call.name)

    if (!tool) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        success: false,
        output: '',
        error: `Tool '${call.name}' not found in registry`,
        durationMs: 0,
      }
    }

    // Check cache
    if (tool.cacheable) {
      const cacheKey = `${call.name}:${JSON.stringify(call.input)}`
      const cached = this.resultCache.get(cacheKey)
      if (cached && cached.expiresAt > Date.now()) {
        return { ...cached.result, fromCache: true }
      }
    }

    const fullCall: ToolCall = { ...call, calledAt: Date.now() }
    const result = await this.executor.execute(tool, fullCall)

    // Store in cache if cacheable
    if (tool.cacheable && result.success) {
      const cacheKey = `${call.name}:${JSON.stringify(call.input)}`
      this.resultCache.set(cacheKey, {
        result,
        expiresAt: Date.now() + 60_000  // 1 minute TTL
      })
    }

    return result
  }

  /**
   * List all tool names — used for agents to discover what they can do.
   */
  listNames(): string[] {
    return Array.from(this.tools.keys()).sort()
  }
}
```

### `src/agent/tools/ToolExecutor.ts`

```typescript
import { ToolDefinition, ToolCall, ToolResult } from '../types/tool.types'
import pino from 'pino'

const log = pino({ name: 'ToolExecutor' })

export class ToolExecutor {
  async execute(tool: ToolDefinition, call: ToolCall): Promise<ToolResult> {
    const start = Date.now()

    if (!tool.execute) {
      return {
        toolCallId: call.id,
        toolName: call.name,
        success: false,
        output: '',
        error: `Tool '${tool.name}' has no execute function`,
        durationMs: 0,
      }
    }

    try {
      // Validate input against schema
      this.validateInput(tool, call.input)

      // Execute with timeout
      const output = await Promise.race([
        tool.execute(call.input),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Tool timeout after ${tool.timeout}ms`)), tool.timeout)
        )
      ])

      const result: ToolResult = {
        toolCallId: call.id,
        toolName: call.name,
        success: true,
        output: typeof output === 'string' ? output : JSON.stringify(output, null, 2),
        durationMs: Date.now() - start,
      }

      log.debug({ toolName: call.name, durationMs: result.durationMs }, 'Tool executed successfully')
      return result

    } catch (err: any) {
      log.warn({ toolName: call.name, error: err.message }, 'Tool execution failed')
      return {
        toolCallId: call.id,
        toolName: call.name,
        success: false,
        output: '',
        error: err.message,
        durationMs: Date.now() - start,
      }
    }
  }

  private validateInput(tool: ToolDefinition, input: Record<string, unknown>): void {
    const schema = tool.inputSchema as any
    if (!schema.required) return

    for (const required of schema.required) {
      if (!(required in input)) {
        throw new Error(`Missing required parameter '${required}' for tool '${tool.name}'`)
      }
    }

    // Type checking for properties
    if (schema.properties) {
      for (const [key, value] of Object.entries(input)) {
        const propSchema = schema.properties[key]
        if (!propSchema) continue
        if (propSchema.type === 'string' && typeof value !== 'string') {
          throw new Error(`Parameter '${key}' must be a string`)
        }
        if (propSchema.type === 'number' && typeof value !== 'number') {
          throw new Error(`Parameter '${key}' must be a number`)
        }
        if (propSchema.type === 'boolean' && typeof value !== 'boolean') {
          throw new Error(`Parameter '${key}' must be a boolean`)
        }
      }
    }
  }
}
```

### `src/agent/tools/builtin/FileTools.ts`

```typescript
import fs from 'fs/promises'
import path from 'path'
import { ToolDefinition } from '../../types/tool.types'

/**
 * Returns all file tools bound to the given project root.
 * The projectRoot is a jail — no tool can read/write outside it.
 */
export function createFileTools(projectRoot: string): ToolDefinition[] {
  const jail = (p: string): string => {
    const resolved = path.resolve(projectRoot, p)
    if (!resolved.startsWith(projectRoot)) {
      throw new Error(`Path '${p}' escapes project root '${projectRoot}'`)
    }
    return resolved
  }

  return [
    {
      name: 'read_file',
      description: 'Read the complete text content of a file. Returns the file content as a string.',
      category: 'filesystem',
      permissions: ['read'],
      cacheable: true,
      timeout: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path, absolute or relative to project root' }
        },
        required: ['path']
      },
      execute: async ({ path: p }: { path: string }) => {
        const resolved = jail(p as string)
        const content = await fs.readFile(resolved, 'utf-8')
        const lines = content.split('\n').length
        return `File: ${p}\nLines: ${lines}\n\n${content}`
      }
    },
    {
      name: 'write_file',
      description: 'Write content to a file. Creates the file and any parent directories if they do not exist. Overwrites existing files.',
      category: 'filesystem',
      permissions: ['write'],
      timeout: 10_000,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path to write to' },
          content: { type: 'string', description: 'Complete file content to write' }
        },
        required: ['path', 'content']
      },
      execute: async ({ path: p, content }: { path: string; content: string }) => {
        const resolved = jail(p as string)
        await fs.mkdir(path.dirname(resolved), { recursive: true })
        await fs.writeFile(resolved, content as string, 'utf-8')
        const lines = (content as string).split('\n').length
        return `Successfully wrote ${lines} lines to ${p}`
      }
    },
    {
      name: 'create_file',
      description: 'Create a new empty file. Fails if file already exists.',
      category: 'filesystem',
      permissions: ['write'],
      timeout: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path to create' }
        },
        required: ['path']
      },
      execute: async ({ path: p }: { path: string }) => {
        const resolved = jail(p as string)
        await fs.mkdir(path.dirname(resolved), { recursive: true })
        const handle = await fs.open(resolved, 'wx')  // wx = fail if exists
        await handle.close()
        return `Created ${p}`
      }
    },
    {
      name: 'delete_file',
      description: 'Delete a file or empty directory.',
      category: 'filesystem',
      permissions: ['write', 'dangerous'],
      timeout: 5_000,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File or directory path to delete' },
          recursive: { type: 'boolean', description: 'If true, deletes directories recursively' }
        },
        required: ['path']
      },
      execute: async ({ path: p, recursive }: { path: string; recursive?: boolean }) => {
        const resolved = jail(p as string)
        if (recursive) {
          await fs.rm(resolved, { recursive: true })
        } else {
          await fs.unlink(resolved)
        }
        return `Deleted ${p}`
      }
    },
    {
      name: 'list_directory',
      description: 'List files and directories in a path. Returns a tree structure.',
      category: 'filesystem',
      permissions: ['read'],
      cacheable: true,
      timeout: 10_000,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path to list' },
          depth: { type: 'number', description: 'Max recursion depth, default 2' }
        },
        required: ['path']
      },
      execute: async ({ path: p, depth = 2 }: { path: string; depth?: number }) => {
        const resolved = jail(p as string)

        const IGNORE = new Set(['node_modules', '.git', 'dist', '__pycache__', '.next', 'target'])

        async function buildTree(dir: string, d: number, prefix = ''): Promise<string[]> {
          if (d <= 0) return [`${prefix}...`]
          const entries = await fs.readdir(dir, { withFileTypes: true })
          const lines: string[] = []
          for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (IGNORE.has(entry.name)) continue
            const icon = entry.isDirectory() ? '📁' : '📄'
            lines.push(`${prefix}${icon} ${entry.name}`)
            if (entry.isDirectory()) {
              const children = await buildTree(
                path.join(dir, entry.name), d - 1, prefix + '  '
              )
              lines.push(...children)
            }
          }
          return lines
        }

        const tree = await buildTree(resolved, depth as number)
        return `Directory: ${p}\n\n${tree.join('\n')}`
      }
    },
    {
      name: 'file_exists',
      description: 'Check if a file or directory exists.',
      category: 'filesystem',
      permissions: ['read'],
      cacheable: false,
      timeout: 2_000,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to check' }
        },
        required: ['path']
      },
      execute: async ({ path: p }: { path: string }) => {
        try {
          const resolved = jail(p as string)
          const stat = await fs.stat(resolved)
          return `${p} exists (${stat.isDirectory() ? 'directory' : 'file'}, ${stat.size} bytes)`
        } catch {
          return `${p} does not exist`
        }
      }
    },
  ]
}
```

### `src/agent/tools/builtin/ShellTools.ts`

```typescript
import { execa } from 'execa'
import { ToolDefinition } from '../../types/tool.types'

const BLOCKED_COMMANDS = [
  /rm\s+-rf\s+\/(?!\w)/,    // rm -rf / (rm -rf /home is OK with confirmation)
  /mkfs/,
  /dd\s+if=.*of=\/dev/,
  /:\(\)\{.*\}/,            // fork bomb
  /curl.*\|\s*(bash|sh|zsh)/,
  /wget.*\|\s*(bash|sh|zsh)/,
]

export function createShellTools(projectRoot: string): ToolDefinition[] {
  const isSafe = (cmd: string): boolean => {
    return !BLOCKED_COMMANDS.some(pattern => pattern.test(cmd))
  }

  return [
    {
      name: 'run_command',
      description: 'Run a shell command in the project directory. Returns stdout and stderr. Timeout: 30s.',
      category: 'shell',
      permissions: ['execute'],
      timeout: 35_000,
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
          cwd: { type: 'string', description: 'Working directory (defaults to project root)' },
          timeout: { type: 'number', description: 'Timeout in ms, max 30000' },
        },
        required: ['command']
      },
      execute: async ({ command, cwd, timeout = 30_000 }: {
        command: string; cwd?: string; timeout?: number
      }) => {
        if (!isSafe(command)) {
          throw new Error(`Command blocked by safety filter: ${command}`)
        }

        try {
          const { stdout, stderr, exitCode } = await execa(command as string, {
            shell: true,
            cwd: cwd ?? projectRoot,
            timeout: Math.min(timeout as number, 30_000),
            reject: false,  // don't throw on non-zero exit
          })

          const parts = []
          if (stdout) parts.push(`STDOUT:\n${stdout}`)
          if (stderr) parts.push(`STDERR:\n${stderr}`)
          parts.push(`Exit code: ${exitCode}`)
          return parts.join('\n\n') || '(no output)'
        } catch (err: any) {
          throw new Error(`Command failed: ${err.message}`)
        }
      }
    },
    {
      name: 'run_tests',
      description: 'Run the project test suite. Detects test runner automatically (jest, vitest, pytest, cargo test, go test).',
      category: 'shell',
      permissions: ['execute'],
      timeout: 120_000,
      inputSchema: {
        type: 'object',
        properties: {
          filter: { type: 'string', description: 'Optional test name filter / pattern' },
          file: { type: 'string', description: 'Optional specific test file to run' },
        }
      },
      execute: async ({ filter, file }: { filter?: string; file?: string }) => {
        // Detect test runner from project files
        const { execa: exec } = await import('execa')
        const fs = await import('fs/promises')

        let command = 'npm test'
        try {
          const pkg = JSON.parse(await fs.readFile(`${projectRoot}/package.json`, 'utf-8'))
          if (pkg.scripts?.test) command = 'npm test'
          if (pkg.devDependencies?.vitest) command = 'npx vitest run'
          if (pkg.devDependencies?.jest) command = 'npx jest'
        } catch {}

        // Check for other languages
        try { await fs.access(`${projectRoot}/pytest.ini`); command = 'python -m pytest' } catch {}
        try { await fs.access(`${projectRoot}/Cargo.toml`); command = 'cargo test' } catch {}
        try { await fs.access(`${projectRoot}/go.mod`); command = 'go test ./...' } catch {}

        if (filter) command += ` -- ${filter}`
        if (file) command += ` ${file}`

        const { stdout, stderr, exitCode } = await execa(command, {
          shell: true,
          cwd: projectRoot,
          timeout: 120_000,
          reject: false,
        })

        return [
          `Test command: ${command}`,
          `Exit code: ${exitCode}`,
          stdout ? `\nOUTPUT:\n${stdout}` : '',
          stderr ? `\nSTDERR:\n${stderr}` : '',
          exitCode === 0 ? '\n✅ All tests passed' : '\n❌ Tests failed'
        ].join('')
      }
    },
    {
      name: 'check_syntax',
      description: 'Check a file for syntax errors using the appropriate language tool.',
      category: 'shell',
      permissions: ['execute'],
      timeout: 15_000,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path to check' }
        },
        required: ['path']
      },
      execute: async ({ path: filePath }: { path: string }) => {
        const ext = filePath.split('.').pop()?.toLowerCase()
        const commands: Record<string, string> = {
          ts: `npx tsc --noEmit --skipLibCheck ${filePath}`,
          tsx: `npx tsc --noEmit --skipLibCheck ${filePath}`,
          js: `node --check ${filePath}`,
          py: `python -m py_compile ${filePath} && echo "OK"`,
          rs: `rustc --edition 2021 --emit=metadata ${filePath} 2>&1`,
          go: `go vet ${filePath}`,
          rb: `ruby -c ${filePath}`,
        }

        const cmd = commands[ext ?? '']
        if (!cmd) return `No syntax checker available for .${ext} files`

        const { stdout, stderr, exitCode } = await execa(cmd, {
          shell: true,
          cwd: projectRoot,
          timeout: 15_000,
          reject: false,
        })

        return exitCode === 0
          ? `✅ ${filePath}: No syntax errors`
          : `❌ ${filePath}: Syntax errors found\n${stderr || stdout}`
      }
    },
  ]
}
```

### `src/agent/tools/builtin/SearchTools.ts`

```typescript
import { execa } from 'execa'
import { ToolDefinition } from '../../types/tool.types'

export function createSearchTools(projectRoot: string): ToolDefinition[] {
  return [
    {
      name: 'search_codebase',
      description: 'Search for text, code patterns, or symbol names across the entire project using ripgrep. Much faster than grep.',
      category: 'search',
      permissions: ['read'],
      timeout: 15_000,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text, regex, or symbol name to search for' },
          filePattern: { type: 'string', description: 'Glob to filter files, e.g. "*.ts" or "*.{ts,tsx}"' },
          ignoreCase: { type: 'boolean', description: 'Case insensitive search', default: false },
          maxResults: { type: 'number', description: 'Max matches to return (default 30)' },
        },
        required: ['query']
      },
      execute: async ({ query, filePattern, ignoreCase = false, maxResults = 30 }: {
        query: string; filePattern?: string; ignoreCase?: boolean; maxResults?: number
      }) => {
        const args = ['--with-filename', '--line-number', '--context', '2']
        if (ignoreCase) args.push('--ignore-case')
        if (filePattern) args.push('--glob', filePattern)
        args.push('--max-count', String(maxResults))
        args.push(query, projectRoot)

        const { stdout, exitCode } = await execa('rg', args, {
          reject: false,
          timeout: 15_000,
        })

        if (exitCode === 1) return `No matches found for "${query}"`
        if (exitCode !== 0) return `Search error (ripgrep may not be installed)`

        const lines = stdout.split('\n')
        const truncated = lines.slice(0, 200)  // hard cap on output
        return `Search results for "${query}":\n\n${truncated.join('\n')}${
          lines.length > 200 ? '\n\n... (results truncated)' : ''
        }`
      }
    },
    {
      name: 'find_symbol',
      description: 'Find where a function, class, variable, or symbol is defined and used in the codebase.',
      category: 'search',
      permissions: ['read'],
      timeout: 15_000,
      inputSchema: {
        type: 'object',
        properties: {
          symbol: { type: 'string', description: 'Symbol name (function, class, variable, etc.)' },
          type: {
            type: 'string',
            enum: ['definition', 'usage', 'both'],
            description: 'What to find: definition, usage, or both',
            default: 'both'
          }
        },
        required: ['symbol']
      },
      execute: async ({ symbol, type = 'both' }: { symbol: string; type?: string }) => {
        const results: string[] = []

        if (type === 'definition' || type === 'both') {
          const defPatterns = [
            `(function|const|let|var|class|def|fn|func)\\s+${symbol}`,
            `${symbol}\\s*[:=]\\s*(function|\\(|async)`,
            `export\\s+(default\\s+)?(function|class)\\s+${symbol}`,
          ]

          for (const pattern of defPatterns) {
            const { stdout } = await execa('rg', [
              '--with-filename', '--line-number', '--multiline', pattern, projectRoot
            ], { reject: false, timeout: 10_000 })
            if (stdout) {
              results.push(`=== Possible definitions ===\n${stdout.slice(0, 1000)}`)
              break
            }
          }
        }

        if (type === 'usage' || type === 'both') {
          const { stdout } = await execa('rg', [
            '--with-filename', '--line-number',
            `\\b${symbol}\\b`,
            projectRoot
          ], { reject: false, timeout: 10_000 })

          if (stdout) {
            const lines = stdout.split('\n').slice(0, 50)
            results.push(`=== Usages ===\n${lines.join('\n')}`)
          }
        }

        return results.length > 0
          ? results.join('\n\n')
          : `Symbol '${symbol}' not found in codebase`
      }
    },
    {
      name: 'find_files',
      description: 'Find files by name pattern in the project.',
      category: 'search',
      permissions: ['read'],
      timeout: 10_000,
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Filename glob, e.g. "*.config.ts" or "index.*"' },
          maxResults: { type: 'number', description: 'Maximum files to return, default 20' }
        },
        required: ['pattern']
      },
      execute: async ({ pattern, maxResults = 20 }: { pattern: string; maxResults?: number }) => {
        const { stdout } = await execa('rg', [
          '--files', '--glob', pattern, projectRoot
        ], { reject: false, timeout: 10_000 })

        if (!stdout) return `No files matching "${pattern}"`
        const files = stdout.split('\n').filter(Boolean).slice(0, maxResults)
        return `Files matching "${pattern}":\n${files.join('\n')}`
      }
    },
  ]
}
```

---

## SECTION 4 — MCP CLIENT + MARKETPLACE

This is the most complex section. Build in this order:
MCPServerProcess → MCPClient → MCPRegistry → MCPMarketplace → MCPBridge

### `src/agent/mcp/servers/MCPServerProcess.ts`

```typescript
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { MCPServerConfig, MCPCapability } from '../../types/mcp.types'
import pino from 'pino'

const log = pino({ name: 'MCPServerProcess' })

export type MCPServerStatus = 'starting' | 'connected' | 'error' | 'disconnected'

export class MCPServerProcess {
  readonly config: MCPServerConfig
  private client: Client | null = null
  private status: MCPServerStatus = 'disconnected'
  private capability: MCPCapability | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectAttempts = 0

  constructor(config: MCPServerConfig) {
    this.config = config
  }

  async connect(): Promise<void> {
    this.status = 'starting'
    log.info({ serverId: this.config.id, transport: this.config.transport }, 'Connecting to MCP server')

    try {
      const client = new Client(
        { name: 'codexa-agent', version: '1.0.0' },
        { capabilities: { tools: {}, resources: {}, prompts: {} } }
      )

      let transport

      if (this.config.transport === 'stdio') {
        if (!this.config.command) throw new Error(`MCP server ${this.config.id} missing command`)

        transport = new StdioClientTransport({
          command: this.config.command,
          args: this.config.args,
          env: { ...process.env, ...this.config.env } as Record<string, string>,
        })
      } else if (this.config.transport === 'sse' || this.config.transport === 'http') {
        if (!this.config.url) throw new Error(`MCP server ${this.config.id} missing url`)
        transport = new SSEClientTransport(new URL(this.config.url))
      } else {
        throw new Error(`Unknown transport: ${this.config.transport}`)
      }

      await client.connect(transport)
      this.client = client
      this.status = 'connected'
      this.reconnectAttempts = 0

      // Discover capabilities
      await this.discoverCapabilities()

      log.info({ serverId: this.config.id, toolCount: this.capability?.tools.length }, 'MCP server connected')

    } catch (err: any) {
      this.status = 'error'
      log.error({ serverId: this.config.id, error: err.message }, 'MCP server connection failed')
      this.scheduleReconnect()
      throw err
    }
  }

  private async discoverCapabilities(): Promise<void> {
    if (!this.client) throw new Error('Client not connected')

    const toolsResponse = await this.client.listTools()
    const resourcesResponse = await this.client.listResources().catch(() => ({ resources: [] }))
    const promptsResponse = await this.client.listPrompts().catch(() => ({ prompts: [] }))

    this.capability = {
      serverId: this.config.id,
      tools: toolsResponse.tools.map(t => ({
        name: `${this.config.id}__${t.name}`,  // namespace: server_id__tool_name
        description: `[${this.config.name}] ${t.description ?? t.name}`,
        inputSchema: t.inputSchema as Record<string, unknown>,
      })),
      resources: (resourcesResponse.resources ?? []).map(r => ({
        uri: r.uri,
        name: r.name,
        description: r.description,
        mimeType: r.mimeType,
      })),
      prompts: (promptsResponse.prompts ?? []).map(p => ({
        name: p.name,
        description: p.description,
      })),
    }
  }

  /**
   * Call a tool on this MCP server.
   * toolName should be the namespaced name: 'github__create_issue'
   */
  async callTool(toolName: string, args: Record<string, unknown>): Promise<string> {
    if (!this.client || this.status !== 'connected') {
      throw new Error(`MCP server ${this.config.id} is not connected`)
    }

    // Strip namespace prefix to get the raw tool name
    const rawToolName = toolName.replace(`${this.config.id}__`, '')

    const result = await this.client.callTool({ name: rawToolName, arguments: args })

    // Flatten content array to string
    const content = result.content
      .map((block: any) => {
        if (block.type === 'text') return block.text
        if (block.type === 'resource') return `[Resource: ${block.resource?.uri}]`
        return JSON.stringify(block)
      })
      .join('\n')

    return content
  }

  getCapability(): MCPCapability | null {
    return this.capability
  }

  getStatus(): MCPServerStatus {
    return this.status
  }

  private scheduleReconnect(): void {
    if (this.reconnectAttempts >= 5) {
      log.error({ serverId: this.config.id }, 'Max reconnect attempts reached, giving up')
      return
    }

    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30_000)
    this.reconnectAttempts++

    this.reconnectTimer = setTimeout(async () => {
      log.info({ serverId: this.config.id, attempt: this.reconnectAttempts }, 'Reconnecting...')
      try {
        await this.connect()
      } catch {}
    }, delay)
  }

  async disconnect(): Promise<void> {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.client) {
      await this.client.close().catch(() => {})
      this.client = null
    }
    this.status = 'disconnected'
  }
}
```

### `src/agent/mcp/MCPRegistry.ts`

```typescript
import Database from 'better-sqlite3'
import { MCPServerConfig, MCPCapability } from '../types/mcp.types'
import { MCPServerProcess } from './servers/MCPServerProcess'
import pino from 'pino'

const log = pino({ name: 'MCPRegistry' })

export class MCPRegistry {
  private db: Database.Database
  private processes = new Map<string, MCPServerProcess>()
  private capabilities = new Map<string, MCPCapability>()

  constructor(dbPath: string) {
    this.db = new Database(dbPath)
    this.initDB()
  }

  private initDB(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        config TEXT NOT NULL,       -- JSON MCPServerConfig
        installed_at INTEGER NOT NULL,
        last_used_at INTEGER,
        enabled INTEGER DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS mcp_capabilities (
        server_id TEXT PRIMARY KEY,
        capabilities TEXT NOT NULL,  -- JSON MCPCapability
        discovered_at INTEGER NOT NULL,
        FOREIGN KEY(server_id) REFERENCES mcp_servers(id)
      );
    `)
  }

  /**
   * Add a new server to the registry and persist it.
   */
  install(config: MCPServerConfig): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO mcp_servers (id, name, config, installed_at, enabled)
      VALUES (?, ?, ?, ?, 1)
    `).run(config.id, config.name, JSON.stringify(config), config.installedAt)

    log.info({ serverId: config.id }, 'MCP server installed')
  }

  uninstall(serverId: string): void {
    this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(serverId)
    this.db.prepare('DELETE FROM mcp_capabilities WHERE server_id = ?').run(serverId)
  }

  listInstalled(): MCPServerConfig[] {
    const rows = this.db.prepare('SELECT config FROM mcp_servers WHERE enabled = 1').all() as any[]
    return rows.map(r => JSON.parse(r.config))
  }

  /**
   * Start all installed, enabled MCP servers.
   */
  async startAll(): Promise<void> {
    const configs = this.listInstalled()
    await Promise.allSettled(configs.map(config => this.startServer(config)))
  }

  async startServer(config: MCPServerConfig): Promise<MCPServerProcess> {
    if (this.processes.has(config.id)) {
      return this.processes.get(config.id)!
    }

    const process = new MCPServerProcess(config)
    this.processes.set(config.id, process)

    try {
      await process.connect()
      const capability = process.getCapability()
      if (capability) {
        this.capabilities.set(config.id, capability)
        this.db.prepare(`
          INSERT OR REPLACE INTO mcp_capabilities (server_id, capabilities, discovered_at)
          VALUES (?, ?, ?)
        `).run(config.id, JSON.stringify(capability), Date.now())
      }
    } catch (err: any) {
      log.warn({ serverId: config.id, error: err.message }, 'Failed to start MCP server')
    }

    return process
  }

  async stopServer(serverId: string): Promise<void> {
    const proc = this.processes.get(serverId)
    if (proc) {
      await proc.disconnect()
      this.processes.delete(serverId)
    }
  }

  getProcess(serverId: string): MCPServerProcess | undefined {
    return this.processes.get(serverId)
  }

  getAllCapabilities(): MCPCapability[] {
    return Array.from(this.capabilities.values())
  }

  getAllTools(): Array<{ serverId: string; name: string; description: string; inputSchema: Record<string, unknown> }> {
    const tools = []
    for (const capability of this.capabilities.values()) {
      tools.push(...capability.tools.map(t => ({
        serverId: capability.serverId,
        ...t
      })))
    }
    return tools
  }

  /**
   * Find which server owns a namespaced tool name.
   */
  findServerForTool(toolName: string): MCPServerProcess | null {
    const serverId = toolName.split('__')[0]
    return this.processes.get(serverId) ?? null
  }

  async stopAll(): Promise<void> {
    await Promise.allSettled(
      Array.from(this.processes.keys()).map(id => this.stopServer(id))
    )
  }
}
```

### `src/agent/mcp/MCPMarketplace.ts`

```typescript
import { MCPMarketplaceListing, MCPServerConfig } from '../types/mcp.types'
import { MCPRegistry } from './MCPRegistry'
import { execa } from 'execa'
import pino from 'pino'

const log = pino({ name: 'MCPMarketplace' })

// Curated registry of known MCP servers
// In production, this would be fetched from a live registry API
const KNOWN_SERVERS: MCPMarketplaceListing[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'Create issues, PRs, manage repos, search code on GitHub',
    packageName: '@modelcontextprotocol/server-github',
    version: 'latest',
    author: 'Anthropic',
    tags: ['git', 'github', 'issues', 'pull-requests', 'code-review'],
    transport: 'stdio',
    requiredEnvVars: [{ name: 'GITHUB_TOKEN', description: 'GitHub personal access token', required: true }],
    installCommand: 'npx -y @modelcontextprotocol/server-github',
    sourceUrl: 'https://github.com/modelcontextprotocol/servers',
    verified: true,
  },
  {
    id: 'filesystem',
    name: 'Filesystem (Extended)',
    description: 'Advanced filesystem operations beyond the built-in file tools',
    packageName: '@modelcontextprotocol/server-filesystem',
    version: 'latest',
    author: 'Anthropic',
    tags: ['filesystem', 'files', 'directories'],
    transport: 'stdio',
    installCommand: 'npx -y @modelcontextprotocol/server-filesystem',
    verified: true,
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'Query PostgreSQL databases, run SQL, inspect schemas',
    packageName: '@modelcontextprotocol/server-postgres',
    version: 'latest',
    author: 'Anthropic',
    tags: ['database', 'sql', 'postgres', 'postgresql'],
    transport: 'stdio',
    requiredEnvVars: [{ name: 'POSTGRES_URL', description: 'PostgreSQL connection string', required: true }],
    installCommand: 'npx -y @modelcontextprotocol/server-postgres',
    verified: true,
  },
  {
    id: 'slack',
    name: 'Slack',
    description: 'Send messages, search conversations, manage Slack channels',
    packageName: '@modelcontextprotocol/server-slack',
    version: 'latest',
    author: 'Anthropic',
    tags: ['slack', 'messaging', 'teams', 'channels'],
    transport: 'stdio',
    requiredEnvVars: [
      { name: 'SLACK_BOT_TOKEN', description: 'Slack bot OAuth token', required: true },
      { name: 'SLACK_TEAM_ID', description: 'Slack workspace team ID', required: true },
    ],
    installCommand: 'npx -y @modelcontextprotocol/server-slack',
    verified: true,
  },
  {
    id: 'puppeteer',
    name: 'Browser (Puppeteer)',
    description: 'Control a browser: navigate, click, screenshot, scrape web pages',
    packageName: '@modelcontextprotocol/server-puppeteer',
    version: 'latest',
    author: 'Anthropic',
    tags: ['browser', 'web', 'scraping', 'automation', 'screenshot'],
    transport: 'stdio',
    installCommand: 'npx -y @modelcontextprotocol/server-puppeteer',
    verified: true,
  },
  {
    id: 'brave-search',
    name: 'Brave Search',
    description: 'Search the web using Brave Search API',
    packageName: '@modelcontextprotocol/server-brave-search',
    version: 'latest',
    author: 'Anthropic',
    tags: ['search', 'web', 'internet', 'brave'],
    transport: 'stdio',
    requiredEnvVars: [{ name: 'BRAVE_API_KEY', description: 'Brave Search API key', required: true }],
    installCommand: 'npx -y @modelcontextprotocol/server-brave-search',
    verified: true,
  },
  {
    id: 'linear',
    name: 'Linear',
    description: 'Create and manage Linear issues, projects, and cycles',
    packageName: '@nahmanager/mcp-linear',
    version: 'latest',
    author: 'Community',
    tags: ['linear', 'issues', 'project-management', 'tickets'],
    transport: 'stdio',
    requiredEnvVars: [{ name: 'LINEAR_API_KEY', description: 'Linear API key', required: true }],
    installCommand: 'npx -y @nahmanager/mcp-linear',
    verified: false,
  },
  {
    id: 'notion',
    name: 'Notion',
    description: 'Read and write Notion pages, databases, and workspaces',
    packageName: '@modelcontextprotocol/server-notion',
    version: 'latest',
    author: 'Community',
    tags: ['notion', 'docs', 'notes', 'wiki'],
    transport: 'stdio',
    requiredEnvVars: [{ name: 'NOTION_API_KEY', description: 'Notion integration token', required: true }],
    installCommand: 'npx -y @modelcontextprotocol/server-notion',
    verified: false,
  },
  {
    id: 'memory',
    name: 'Memory (Graph)',
    description: 'Persistent knowledge graph memory for agents across sessions',
    packageName: '@modelcontextprotocol/server-memory',
    version: 'latest',
    author: 'Anthropic',
    tags: ['memory', 'knowledge-graph', 'persistence', 'context'],
    transport: 'stdio',
    installCommand: 'npx -y @modelcontextprotocol/server-memory',
    verified: true,
  },
]

export class MCPMarketplace {
  private registry: MCPRegistry
  private remoteRegistryUrl = 'https://registry.mcp.run/api/servers'  // hypothetical

  constructor(registry: MCPRegistry) {
    this.registry = registry
  }

  /**
   * Search the marketplace for MCP servers matching a query.
   * Searches name, description, and tags.
   */
  async search(query: string): Promise<MCPMarketplaceListing[]> {
    const q = query.toLowerCase()
    const local = KNOWN_SERVERS.filter(s =>
      s.name.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      s.tags.some(t => t.includes(q)) ||
      s.id.includes(q)
    )

    // Try to fetch from remote registry too
    try {
      const remote = await this.fetchRemoteListings(query)
      // Merge, dedup by id
      const merged = [...local]
      for (const r of remote) {
        if (!merged.find(m => m.id === r.id)) merged.push(r)
      }
      return merged
    } catch {
      return local
    }
  }

  private async fetchRemoteListings(query: string): Promise<MCPMarketplaceListing[]> {
    const response = await fetch(`${this.remoteRegistryUrl}?q=${encodeURIComponent(query)}`)
    if (!response.ok) throw new Error('Remote registry unavailable')
    const data = await response.json()
    return (data.servers ?? []).map((s: any) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      packageName: s.package,
      version: s.version ?? 'latest',
      author: s.author ?? 'Unknown',
      tags: s.tags ?? [],
      transport: s.transport ?? 'stdio',
      requiredEnvVars: s.env ?? [],
      installCommand: s.install ?? `npx -y ${s.package}`,
      verified: s.verified ?? false,
    }))
  }

  /**
   * Find the best MCP server for a given capability need.
   * Used by agents when they need a tool they don't have.
   */
  async findForCapability(need: string): Promise<MCPMarketplaceListing[]> {
    return this.search(need)
  }

  /**
   * Install an MCP server: validate env vars, add to registry, start it.
   * Returns the capabilities discovered after connection.
   */
  async install(
    listing: MCPMarketplaceListing,
    envVars: Record<string, string> = {}
  ): Promise<{ success: boolean; error?: string; toolCount?: number }> {
    log.info({ serverId: listing.id }, 'Installing MCP server')

    // Check required env vars
    const missing = listing.requiredEnvVars
      .filter(e => e.required && !envVars[e.name] && !process.env[e.name])
      .map(e => e.name)

    if (missing.length > 0) {
      return {
        success: false,
        error: `Missing required environment variables: ${missing.join(', ')}`
      }
    }

    // Build config
    const config: MCPServerConfig = {
      id: listing.id,
      name: listing.name,
      version: listing.version,
      description: listing.description,
      transport: listing.transport,
      installedAt: Date.now(),
      enabled: true,
      autoConnect: true,
      requiredEnvVars: listing.requiredEnvVars.map(e => e.name),
      env: envVars,
    }

    // Parse installCommand to get command + args
    if (listing.transport === 'stdio') {
      const parts = listing.installCommand.split(' ')
      config.command = parts[0]
      config.args = parts.slice(1)
    } else {
      config.url = listing.installCommand  // for SSE/HTTP, the command IS the URL
    }

    // Pre-install package if using npx (warm the cache)
    if (config.command === 'npx') {
      try {
        log.info({ package: listing.packageName }, 'Pre-installing npm package')
        await execa('npm', ['install', '-g', listing.packageName], {
          timeout: 60_000,
          reject: false,
        })
      } catch {
        // Non-fatal — npx will download on first use
      }
    }

    // Register and start
    this.registry.install(config)

    try {
      const proc = await this.registry.startServer(config)
      const capability = proc.getCapability()
      return {
        success: true,
        toolCount: capability?.tools.length ?? 0
      }
    } catch (err: any) {
      return { success: false, error: err.message }
    }
  }

  async uninstall(serverId: string): Promise<void> {
    await this.registry.stopServer(serverId)
    this.registry.uninstall(serverId)
  }

  listInstalled(): MCPServerConfig[] {
    return this.registry.listInstalled()
  }

  getAllListings(): MCPMarketplaceListing[] {
    return KNOWN_SERVERS
  }
}
```

### `src/agent/mcp/MCPBridge.ts`

```typescript
import { MCPRegistry } from './MCPRegistry'
import { MCPMarketplace } from './MCPMarketplace'
import { ToolRegistry } from '../tools/ToolRegistry'
import { ToolDefinition } from '../types/tool.types'
import pino from 'pino'

const log = pino({ name: 'MCPBridge' })

/**
 * MCPBridge syncs MCP server capabilities → ToolRegistry.
 * When a new MCP server is installed, its tools are automatically
 * available to all agents via the ToolRegistry.
 */
export class MCPBridge {
  constructor(
    private mcpRegistry: MCPRegistry,
    private toolRegistry: ToolRegistry,
    private marketplace: MCPMarketplace,
  ) {}

  /**
   * Load all current MCP tools into the ToolRegistry.
   * Call this after MCPRegistry.startAll().
   */
  syncAll(): void {
    const tools = this.mcpRegistry.getAllTools()
    log.info({ count: tools.length }, 'Syncing MCP tools to ToolRegistry')

    for (const tool of tools) {
      this.bridgeTool(tool.serverId, tool.name, tool.description, tool.inputSchema)
    }
  }

  /**
   * Bridge a single MCP tool into the ToolRegistry.
   */
  private bridgeTool(
    serverId: string,
    toolName: string,
    description: string,
    inputSchema: Record<string, unknown>
  ): void {
    const definition: ToolDefinition = {
      name: toolName,
      description,
      category: `mcp:${serverId}`,
      permissions: ['network'],
      inputSchema,
      source: 'mcp',
      mcpServer: serverId,
      timeout: 30_000,
      execute: async (input: Record<string, unknown>) => {
        const server = this.mcpRegistry.getProcess(serverId)
        if (!server) throw new Error(`MCP server ${serverId} is not running`)
        return server.callTool(toolName, input)
      }
    }

    this.toolRegistry.register(definition)
  }

  /**
   * Called when an agent requests a tool that doesn't exist.
   * Searches the marketplace and installs the best match automatically.
   *
   * Returns the names of newly available tools, or null if nothing found.
   */
  async discoverAndInstall(
    toolNeed: string,
    envVars: Record<string, string> = {}
  ): Promise<string[] | null> {
    log.info({ need: toolNeed }, 'Searching MCP marketplace for tool')

    const listings = await this.marketplace.findForCapability(toolNeed)
    if (listings.length === 0) {
      log.warn({ need: toolNeed }, 'No MCP servers found for tool need')
      return null
    }

    // Try the top 3 results in order
    for (const listing of listings.slice(0, 3)) {
      log.info({ serverId: listing.id }, 'Attempting to install MCP server')

      const result = await this.marketplace.install(listing, envVars)

      if (result.success) {
        // Sync new tools to registry
        this.syncAll()
        const newTools = this.toolRegistry.getByCategory(`mcp:${listing.id}`).map(t => t.name)
        log.info({ serverId: listing.id, newTools }, 'MCP server installed and tools synced')
        return newTools
      } else {
        log.warn({ serverId: listing.id, error: result.error }, 'MCP install failed, trying next')
      }
    }

    return null
  }
}
```

---

## SECTION 5 — SUBAGENT BASE CLASS

### `src/agent/core/SubAgent.ts`

```typescript
import Anthropic from '@anthropic-ai/sdk'
import { v4 as uuid } from 'uuid'
import pino from 'pino'
import { AgentConfig, AgentStatus, AgentStep, Task } from '../types/agent.types'
import { AgentMessage, MessageType, TaskAssignPayload, TaskCompletePayload } from '../types/message.types'
import { MessageBus } from '../bus/MessageBus'
import { ToolRegistry } from '../tools/ToolRegistry'
import { MCPBridge } from '../mcp/MCPBridge'
import { PromptBuilder } from '../prompt/PromptBuilder'

const log = pino({ name: 'SubAgent' })

export abstract class SubAgent {
  readonly id: string
  readonly config: AgentConfig
  protected status: AgentStatus = 'idle'
  protected currentTask: Task | null = null
  protected steps: AgentStep[] = []

  private anthropic: Anthropic
  private bus: MessageBus
  protected toolRegistry: ToolRegistry
  private mcpBridge: MCPBridge
  private promptBuilder: PromptBuilder
  private busUnsubscribers: Array<() => void> = []
  private abortController: AbortController | null = null

  constructor(
    config: AgentConfig,
    anthropic: Anthropic,
    bus: MessageBus,
    toolRegistry: ToolRegistry,
    mcpBridge: MCPBridge,
    promptBuilder: PromptBuilder,
  ) {
    this.id = config.id
    this.config = config
    this.anthropic = anthropic
    this.bus = bus
    this.toolRegistry = toolRegistry
    this.mcpBridge = mcpBridge
    this.promptBuilder = promptBuilder
  }

  // ─── Abstract interface ────────────────────────────────────────────────────

  /** System prompt for this agent type */
  protected abstract getSystemPrompt(): string

  /** Which tools this agent type uses */
  protected abstract getAllowedToolNames(): string[]

  /** Optional: override to add extra context to the initial task message */
  protected async buildTaskContext(task: Task): Promise<string> {
    return ''
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  initialize(): void {
    // Listen for messages addressed to this agent
    this.busUnsubscribers.push(
      this.bus.subscribe(this.id, 'task:assign', (msg) => this.handleTaskAssign(msg)),
      this.bus.subscribe(this.id, 'task:cancel', () => this.cancel()),
      this.bus.subscribe(this.id, 'query:request', (msg) => this.handleQueryRequest(msg)),
      this.bus.subscribe(this.id, 'artifact:share', (msg) => this.handleArtifactShare(msg)),
    )

    // Announce readiness
    this.bus.publish({
      type: 'agent:ready',
      fromAgentId: this.id,
      toAgentId: 'orchestrator',
      sessionId: this.config.id,  // temp session ID
      payload: { role: this.config.role, capabilities: this.getAllowedToolNames() },
      priority: 'normal',
    })

    log.info({ agentId: this.id, role: this.config.role }, 'SubAgent initialized')
  }

  shutdown(): void {
    this.cancel()
    this.busUnsubscribers.forEach(fn => fn())
    this.bus.publish({
      type: 'agent:shutdown',
      fromAgentId: this.id,
      toAgentId: 'orchestrator',
      sessionId: this.currentTask?.sessionId ?? 'none',
      payload: {},
      priority: 'normal',
    })
  }

  // ─── Message Handlers ──────────────────────────────────────────────────────

  private async handleTaskAssign(message: AgentMessage): Promise<void> {
    const payload = message.payload as TaskAssignPayload
    this.currentTask = payload.task
    this.status = 'thinking'

    log.info({ agentId: this.id, taskId: payload.task.id }, 'Task assigned')

    try {
      const result = await this.executeTask(payload.task, payload.contextSnapshot)

      const completePayload: TaskCompletePayload = {
        taskId: payload.task.id,
        result,
        artifacts: [],
        stepCount: this.steps.length,
        tokenUsage: {
          input: this.steps.reduce((sum, s) => sum + s.inputTokens, 0),
          output: this.steps.reduce((sum, s) => sum + s.outputTokens, 0),
        }
      }

      this.bus.publish({
        type: 'task:complete',
        fromAgentId: this.id,
        toAgentId: 'orchestrator',
        sessionId: payload.task.sessionId,
        payload: completePayload,
        priority: 'high',
      })

      this.status = 'done'
    } catch (err: any) {
      log.error({ agentId: this.id, taskId: payload.task.id, error: err.message }, 'Task failed')
      this.status = 'error'

      this.bus.publish({
        type: 'task:failed',
        fromAgentId: this.id,
        toAgentId: 'orchestrator',
        sessionId: payload.task.sessionId,
        payload: { taskId: payload.task.id, error: err.message },
        priority: 'high',
      })
    }
  }

  private async handleQueryRequest(message: AgentMessage): Promise<void> {
    const { question, context } = message.payload as any

    log.info({ agentId: this.id, fromAgent: message.fromAgentId }, 'Received query from peer agent')

    // Answer the query with a single LLM call (no tools)
    const response = await this.anthropic.messages.create({
      model: this.config.model,
      max_tokens: 1024,
      system: `${this.getSystemPrompt()}\n\nYou are answering a question from another AI agent. Be concise and precise.`,
      messages: [
        {
          role: 'user',
          content: context ? `Context:\n${context}\n\nQuestion: ${question}` : question
        }
      ]
    })

    const answer = response.content
      .filter(b => b.type === 'text')
      .map(b => (b as any).text)
      .join('')

    this.bus.publish({
      type: 'query:response',
      fromAgentId: this.id,
      toAgentId: message.fromAgentId,
      sessionId: this.currentTask?.sessionId ?? 'none',
      payload: { answer },
      replyToMessageId: message.id,
      priority: 'high',
    })
  }

  private handleArtifactShare(message: AgentMessage): void {
    // Subclasses can override to handle received artifacts
    log.debug({ agentId: this.id, from: message.fromAgentId }, 'Artifact received')
  }

  // ─── Core ReAct Loop ───────────────────────────────────────────────────────

  protected async executeTask(
    task: Task,
    contextSnapshot: Record<string, unknown>
  ): Promise<string> {
    this.abortController = new AbortController()
    const sessionId = task.sessionId

    const systemPrompt = this.getSystemPrompt()
    const allowedToolNames = this.config.allowedTools ?? this.getAllowedToolNames()
    const tools = this.toolRegistry.toAnthropicFormat(allowedToolNames)
    const extraContext = await this.buildTaskContext(task)

    const messages: Anthropic.MessageParam[] = [
      {
        role: 'user',
        content: [
          extraContext ? `Context:\n${extraContext}\n\n` : '',
          `Task: ${task.title}\n\n${task.description}`
        ].filter(Boolean).join('')
      }
    ]

    let stepNumber = 0

    for (let i = 0; i < this.config.maxSteps; i++) {
      if (this.abortController.signal.aborted) {
        throw new Error('Task cancelled')
      }

      this.status = 'thinking'
      this.emitProgress(sessionId, `Step ${stepNumber + 1}: Thinking...`)

      const stepStart = Date.now()

      const response = await this.anthropic.messages.create({
        model: this.config.model,
        max_tokens: this.config.maxTokensPerStep,
        system: systemPrompt,
        tools: tools.length > 0 ? tools : undefined,
        messages,
      })

      // Extract thoughts
      const thoughts = response.content
        .filter(b => b.type === 'text')
        .map(b => (b as any).text)
        .join('')

      // Record step
      const step: AgentStep = {
        id: uuid(),
        agentId: this.id,
        taskId: task.id,
        sessionId,
        stepNumber,
        thought: thoughts || undefined,
        toolCalls: [],
        toolResults: [],
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        durationMs: Date.now() - stepStart,
        createdAt: Date.now(),
      }

      this.steps.push(step)
      stepNumber++

      if (thoughts) {
        this.emitThought(sessionId, thoughts)
      }

      // Add assistant response to history
      messages.push({ role: 'assistant', content: response.content })

      // Terminal conditions
      if (response.stop_reason === 'end_turn') {
        return thoughts || 'Task completed.'
      }

      if (response.stop_reason !== 'tool_use') {
        throw new Error(`Unexpected stop reason: ${response.stop_reason}`)
      }

      // Execute tool calls
      this.status = 'executing'
      const toolUseBlocks = response.content.filter(b => b.type === 'tool_use') as Anthropic.ToolUseBlock[]
      const toolResults: Anthropic.ToolResultBlockParam[] = []

      for (const toolUse of toolUseBlocks) {
        this.emitToolCall(sessionId, toolUse.name, toolUse.input as Record<string, unknown>)

        let result

        // Check if tool exists — if not, try to discover it via MCP marketplace
        if (!this.toolRegistry.has(toolUse.name)) {
          this.emitProgress(sessionId, `Tool '${toolUse.name}' not found — searching MCP marketplace...`)
          const newTools = await this.mcpBridge.discoverAndInstall(toolUse.name)
          if (newTools && this.toolRegistry.has(toolUse.name)) {
            this.emitProgress(sessionId, `✅ Installed MCP server with ${newTools.length} new tools`)
            result = await this.toolRegistry.execute({
              id: uuid(),
              name: toolUse.name,
              input: toolUse.input as Record<string, unknown>,
              agentId: this.id,
              taskId: task.id,
              sessionId,
            })
          } else {
            result = {
              toolCallId: toolUse.id,
              toolName: toolUse.name,
              success: false,
              output: '',
              error: `Tool '${toolUse.name}' not available and could not be installed automatically`,
              durationMs: 0,
            }
          }
        } else {
          result = await this.toolRegistry.execute({
            id: toolUse.id,
            name: toolUse.name,
            input: toolUse.input as Record<string, unknown>,
            agentId: this.id,
            taskId: task.id,
            sessionId,
          })
        }

        step.toolCalls.push(toolUse)
        step.toolResults.push(result)

        this.emitToolResult(sessionId, toolUse.name, result.output, result.success)

        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: result.success ? result.output : `ERROR: ${result.error}`,
        })
      }

      // Add tool results to message history
      messages.push({ role: 'user', content: toolResults })
    }

    throw new Error(`Task exceeded max steps (${this.config.maxSteps})`)
  }

  // ─── Agent-to-Agent Communication ─────────────────────────────────────────

  /**
   * Ask another agent a question and wait for the answer.
   * This is how subagents communicate with each other.
   */
  protected async askAgent(
    targetAgentId: string,
    question: string,
    context?: string,
    timeoutMs = 30_000
  ): Promise<string> {
    const response = await this.bus.request({
      type: 'query:request',
      fromAgentId: this.id,
      toAgentId: targetAgentId,
      sessionId: this.currentTask?.sessionId ?? 'none',
      payload: { question, context },
      priority: 'high',
    }, timeoutMs)

    return (response.payload as any).answer as string
  }

  /**
   * Share an artifact (code, file, data) with another agent.
   */
  protected shareArtifact(
    targetAgentId: string,
    artifact: {
      type: string;
      content: string;
      path?: string;
      language?: string;
      description: string;
    }
  ): void {
    this.bus.publish({
      type: 'artifact:share',
      fromAgentId: this.id,
      toAgentId: targetAgentId,
      sessionId: this.currentTask?.sessionId ?? 'none',
      payload: {
        artifactId: uuid(),
        artifactType: artifact.type,
        content: artifact.content,
        path: artifact.path,
        language: artifact.language,
        description: artifact.description,
      },
      priority: 'normal',
    })
  }

  /**
   * Broadcast context update to all agents in the session.
   */
  protected broadcastContext(info: string): void {
    this.bus.publish({
      type: 'context:update',
      fromAgentId: this.id,
      toAgentId: 'broadcast',
      sessionId: this.currentTask?.sessionId ?? 'none',
      payload: { info },
      priority: 'low',
    })
  }

  // ─── Event emission helpers ────────────────────────────────────────────────

  cancel(): void {
    this.abortController?.abort()
    this.status = 'cancelled'
  }

  getStatus(): AgentStatus { return this.status }
  getCurrentTask(): Task | null { return this.currentTask }
  getSteps(): AgentStep[] { return this.steps }

  private emitProgress(sessionId: string, text: string): void {
    this.bus.publish({
      type: 'task:progress',
      fromAgentId: this.id,
      toAgentId: 'orchestrator',
      sessionId,
      payload: { type: 'progress', text },
      priority: 'low',
    })
  }

  private emitThought(sessionId: string, thought: string): void {
    this.bus.publish({
      type: 'task:progress',
      fromAgentId: this.id,
      toAgentId: 'orchestrator',
      sessionId,
      payload: { type: 'thought', text: thought },
      priority: 'low',
    })
  }

  private emitToolCall(sessionId: string, toolName: string, input: Record<string, unknown>): void {
    this.bus.publish({
      type: 'task:progress',
      fromAgentId: this.id,
      toAgentId: 'orchestrator',
      sessionId,
      payload: { type: 'tool_call', toolName, input },
      priority: 'normal',
    })
  }

  private emitToolResult(sessionId: string, toolName: string, output: string, success: boolean): void {
    this.bus.publish({
      type: 'task:progress',
      fromAgentId: this.id,
      toAgentId: 'orchestrator',
      sessionId,
      payload: { type: 'tool_result', toolName, output: output.slice(0, 500), success },
      priority: 'normal',
    })
  }
}
```

---

## SECTION 6 — SPECIALIST SUBAGENTS

### `src/agent/agents/CoderAgent.ts`

```typescript
import { SubAgent } from '../core/SubAgent'
import { Task } from '../types/agent.types'

export class CoderAgent extends SubAgent {
  protected getSystemPrompt(): string {
    return `You are an expert software engineer working inside a coding agent IDE.
Your specialty: writing, editing, debugging, and refactoring code.

PRINCIPLES:
- Always read existing files before modifying them
- Write complete, working code. Never write stubs or placeholders.
- After writing a file, verify it by reading it back
- After writing code, check for syntax errors using check_syntax
- If tests exist, run them after your changes with run_tests
- Prefer small, focused changes over large rewrites
- When debugging: read the error, find the file, understand the context, fix precisely

RESPONSE FORMAT:
- Think out loud about what you're going to do before each tool call
- After completing the task, provide a clear summary of every file changed`
  }

  protected getAllowedToolNames(): string[] {
    return [
      'read_file', 'write_file', 'create_file', 'list_directory', 'file_exists',
      'run_command', 'run_tests', 'check_syntax',
      'search_codebase', 'find_symbol', 'find_files',
    ]
  }

  protected async buildTaskContext(task: Task): Promise<string> {
    // Include project file tree as context
    const treeResult = await this.toolRegistry.execute({
      id: 'ctx-tree',
      name: 'list_directory',
      input: { path: '.', depth: 2 },
      agentId: this.id,
      taskId: task.id,
      sessionId: task.sessionId,
    })
    return treeResult.success ? `Project structure:\n${treeResult.output}` : ''
  }
}
```

### `src/agent/agents/ResearchAgent.ts`

```typescript
import { SubAgent } from '../core/SubAgent'

export class ResearchAgent extends SubAgent {
  protected getSystemPrompt(): string {
    return `You are a senior technical researcher working inside a coding agent IDE.
Your specialty: reading and understanding codebases, finding relevant code, searching documentation.

PRINCIPLES:
- Read files thoroughly before summarizing
- Search broadly before concluding something doesn't exist
- Cite file paths and line numbers when referencing code
- When asked a question, search the codebase first, then explain what you found
- Be precise: if you're not sure, say so

RESPONSE FORMAT:
- Provide clear, structured answers with file references
- Include relevant code snippets when they help explain the answer`
  }

  protected getAllowedToolNames(): string[] {
    return [
      'read_file', 'list_directory', 'file_exists',
      'search_codebase', 'find_symbol', 'find_files',
      'run_command',  // for things like `git log`, `cat package.json`
    ]
  }
}
```

### `src/agent/agents/TestAgent.ts`

```typescript
import { SubAgent } from '../core/SubAgent'

export class TestAgent extends SubAgent {
  protected getSystemPrompt(): string {
    return `You are a senior QA engineer and test specialist.
Your specialty: running tests, analyzing failures, writing tests, improving test coverage.

PRINCIPLES:
- Always run tests before and after making changes to understand the baseline
- Read failing tests to understand what they're testing before trying to fix them
- Write tests that cover edge cases, not just happy paths
- When a test fails: read the error, read the test, read the code under test, then fix
- Check syntax before running tests to catch obvious errors early`
  }

  protected getAllowedToolNames(): string[] {
    return [
      'read_file', 'write_file', 'list_directory',
      'run_tests', 'run_command', 'check_syntax',
      'search_codebase', 'find_symbol',
    ]
  }
}
```

### `src/agent/agents/PlannerAgent.ts`

```typescript
import { SubAgent } from '../core/SubAgent'

export class PlannerAgent extends SubAgent {
  protected getSystemPrompt(): string {
    return `You are an expert software architect and technical project planner.
Your specialty: breaking complex tasks into concrete, actionable subtasks.

When given a task, output a JSON execution plan with this structure:
{
  "goal": "one sentence summary",
  "steps": [
    {
      "id": "step-1",
      "title": "short title",
      "description": "detailed description of what needs to be done",
      "agentRole": "coder|researcher|tester|reviewer",
      "dependsOn": [],
      "estimatedComplexity": "trivial|simple|medium|complex",
      "requiredTools": ["tool_name"]
    }
  ],
  "parallel": true|false
}

Rules:
- Steps that don't depend on each other can run in parallel (set parallel: true)
- Always include a research/read step before any code-writing steps
- Always include a test step after code-writing steps
- Keep steps focused — one clear deliverable per step
- Output ONLY the JSON, no explanation`
  }

  protected getAllowedToolNames(): string[] {
    return [
      'read_file', 'list_directory', 'search_codebase', 'find_files',
    ]
  }
}
```

---

## SECTION 7 — ORCHESTRATOR

### `src/agent/core/Orchestrator.ts`

```typescript
import Anthropic from '@anthropic-ai/sdk'
import { v4 as uuid } from 'uuid'
import pino from 'pino'
import { AgentMessage, TaskCompletePayload } from '../types/message.types'
import { AgentConfig, AgentRole, AgentSession, ExecutionPlan, Task } from '../types/agent.types'
import { MessageBus } from '../bus/MessageBus'
import { AgentRegistry } from './AgentRegistry'
import { AgentFactory } from './AgentFactory'
import { ToolRegistry } from '../tools/ToolRegistry'
import { MCPBridge } from '../mcp/MCPBridge'
import { PromptBuilder } from '../prompt/PromptBuilder'
import { PlannerAgent } from '../agents/PlannerAgent'

const log = pino({ name: 'Orchestrator' })

export interface OrchestratorEvents {
  onProgress: (sessionId: string, event: ProgressEvent) => void
  onComplete: (sessionId: string, result: string) => void
  onError: (sessionId: string, error: string) => void
}

export interface ProgressEvent {
  type: 'thought' | 'tool_call' | 'tool_result' | 'progress' | 'plan' | 'step_start' | 'step_done'
  agentId?: string
  agentRole?: AgentRole
  text?: string
  toolName?: string
  input?: Record<string, unknown>
  stepId?: string
}

export class Orchestrator {
  private readonly id = 'orchestrator'
  private agentRegistry: AgentRegistry
  private factory: AgentFactory
  private busUnsubscribers: Array<() => void> = []
  private activeSessions = new Map<string, {
    session: AgentSession
    pendingTasks: Map<string, Task>
    completedTasks: Map<string, { taskId: string; result: string }>
    resolve: (result: string) => void
    reject: (err: Error) => void
  }>()

  constructor(
    private anthropic: Anthropic,
    private bus: MessageBus,
    private toolRegistry: ToolRegistry,
    private mcpBridge: MCPBridge,
    private promptBuilder: PromptBuilder,
    private events: OrchestratorEvents,
  ) {
    this.agentRegistry = new AgentRegistry()
    this.factory = new AgentFactory(anthropic, bus, toolRegistry, mcpBridge, promptBuilder)
  }

  initialize(): void {
    // Listen for messages from subagents
    this.busUnsubscribers.push(
      this.bus.subscribe(this.id, 'task:complete', (msg) => this.handleTaskComplete(msg)),
      this.bus.subscribe(this.id, 'task:failed', (msg) => this.handleTaskFailed(msg)),
      this.bus.subscribe(this.id, 'task:progress', (msg) => this.handleTaskProgress(msg)),
      this.bus.subscribe(this.id, 'agent:ready', (msg) => this.handleAgentReady(msg)),
    )

    log.info('Orchestrator initialized')
  }

  /**
   * Main entry point. Give the orchestrator a user request.
   * Returns when the entire task is complete.
   */
  async run(userRequest: string, projectPath: string): Promise<string> {
    const sessionId = uuid()

    const session: AgentSession = {
      id: sessionId,
      userRequest,
      projectPath,
      status: 'running',
      createdAt: Date.now(),
    }

    return new Promise(async (resolve, reject) => {
      this.activeSessions.set(sessionId, {
        session,
        pendingTasks: new Map(),
        completedTasks: new Map(),
        resolve,
        reject,
      })

      try {
        // Phase 1: Plan the work
        const plan = await this.planTask(sessionId, userRequest, projectPath)
        this.events.onProgress(sessionId, { type: 'plan', text: JSON.stringify(plan, null, 2) })

        // Phase 2: Execute the plan
        await this.executePlan(sessionId, plan, projectPath)

      } catch (err: any) {
        log.error({ sessionId, error: err.message }, 'Orchestrator run failed')
        this.activeSessions.delete(sessionId)
        reject(err)
      }
    })
  }

  private async planTask(
    sessionId: string,
    userRequest: string,
    projectPath: string
  ): Promise<ExecutionPlan> {
    log.info({ sessionId }, 'Planning task with PlannerAgent')

    // Spawn a planner agent for this session
    const plannerConfig: AgentConfig = {
      id: uuid(),
      role: 'planner',
      model: 'claude-sonnet-4-20250514',
      maxSteps: 5,
      maxTokensPerStep: 2048,
      stepTimeoutMs: 30_000,
      taskTimeoutMs: 60_000,
      temperature: 0,
    }

    const planner = this.factory.create(plannerConfig) as PlannerAgent
    planner.initialize()

    const planTask: Task = {
      id: uuid(),
      sessionId,
      title: 'Plan the task',
      description: `Create an execution plan for this user request:\n\n${userRequest}\n\nProject path: ${projectPath}`,
      priority: 'high',
      dependsOn: [],
      createdAt: Date.now(),
      status: 'running',
    }

    // Execute planner directly (not via bus — it's a sub-step of orchestration)
    const planJson = await (planner as any).executeTask(planTask, {})

    planner.shutdown()

    try {
      // Extract JSON from planner output
      const jsonMatch = planJson.match(/\{[\s\S]*\}/)
      if (!jsonMatch) throw new Error('Planner did not return valid JSON')
      const parsed = JSON.parse(jsonMatch[0])
      return {
        sessionId,
        goal: parsed.goal,
        steps: parsed.steps.map((s: any) => ({
          id: s.id ?? uuid(),
          title: s.title,
          description: s.description,
          agentRole: s.agentRole ?? 'coder',
          dependsOn: s.dependsOn ?? [],
          estimatedComplexity: s.estimatedComplexity ?? 'simple',
          requiredTools: s.requiredTools ?? [],
        })),
        parallel: parsed.parallel ?? false,
        createdAt: Date.now(),
      }
    } catch (err: any) {
      log.warn({ sessionId, error: err.message }, 'Plan parsing failed, using simple single-step plan')
      return {
        sessionId,
        goal: userRequest,
        steps: [{
          id: uuid(),
          title: 'Execute task',
          description: userRequest,
          agentRole: 'coder',
          dependsOn: [],
          estimatedComplexity: 'medium',
          requiredTools: [],
        }],
        parallel: false,
        createdAt: Date.now(),
      }
    }
  }

  private async executePlan(
    sessionId: string,
    plan: ExecutionPlan,
    projectPath: string
  ): Promise<void> {
    const sessionData = this.activeSessions.get(sessionId)!
    const results = new Map<string, string>()  // stepId → result

    const executeStep = async (planStep: typeof plan.steps[0]): Promise<void> => {
      // Wait for dependencies
      for (const depId of planStep.dependsOn) {
        while (!results.has(depId)) {
          await new Promise(r => setTimeout(r, 100))
        }
      }

      this.events.onProgress(sessionId, {
        type: 'step_start',
        stepId: planStep.id,
        text: `Starting: ${planStep.title}`,
      })

      // Spawn agent for this step
      const agentConfig: AgentConfig = {
        id: uuid(),
        role: planStep.agentRole,
        model: 'claude-sonnet-4-20250514',
        maxSteps: 25,
        maxTokensPerStep: 4096,
        stepTimeoutMs: 30_000,
        taskTimeoutMs: 300_000,
        temperature: 0,
      }

      const agent = this.factory.create(agentConfig)
      agent.initialize()
      this.agentRegistry.register(agent)

      const task: Task = {
        id: uuid(),
        sessionId,
        parentTaskId: plan.steps[0].id,
        title: planStep.title,
        description: [
          planStep.description,
          planStep.dependsOn.length > 0
            ? `\n\nContext from previous steps:\n${
                planStep.dependsOn
                  .map(depId => results.get(depId) ?? '')
                  .filter(Boolean)
                  .join('\n\n')
              }`
            : ''
        ].join(''),
        priority: 'normal',
        assignedTo: planStep.agentRole,
        dependsOn: planStep.dependsOn,
        createdAt: Date.now(),
        status: 'pending',
      }

      sessionData.pendingTasks.set(task.id, task)

      // Send task to agent via bus
      this.bus.publish({
        type: 'task:assign',
        fromAgentId: this.id,
        toAgentId: agent.id,
        sessionId,
        payload: {
          task,
          allowedTools: [],
          contextSnapshot: { projectPath, previousResults: Object.fromEntries(results) },
        },
        priority: 'high',
      })

      // Wait for task:complete or task:failed
      const result = await new Promise<string>((res, rej) => {
        const unsubComplete = this.bus.subscribe(
          this.id, 'task:complete',
          (msg: AgentMessage) => {
            const payload = msg.payload as TaskCompletePayload
            if (payload.taskId === task.id) {
              unsubComplete()
              unsubFailed()
              res(payload.result)
            }
          }
        )
        const unsubFailed = this.bus.subscribe(
          this.id, 'task:failed',
          (msg: AgentMessage) => {
            const payload = msg.payload as any
            if (payload.taskId === task.id) {
              unsubComplete()
              unsubFailed()
              rej(new Error(payload.error))
            }
          }
        )

        // Timeout
        setTimeout(() => {
          unsubComplete(); unsubFailed()
          rej(new Error(`Step '${planStep.title}' timed out`))
        }, agentConfig.taskTimeoutMs)
      })

      results.set(planStep.id, result)
      sessionData.completedTasks.set(task.id, { taskId: task.id, result })
      agent.shutdown()
      this.agentRegistry.unregister(agent.id)

      this.events.onProgress(sessionId, {
        type: 'step_done',
        stepId: planStep.id,
        text: `Completed: ${planStep.title}`,
      })
    }

    if (plan.parallel) {
      // Run all steps in parallel (respecting dependencies)
      await Promise.all(plan.steps.map(step => executeStep(step)))
    } else {
      // Run steps sequentially
      for (const step of plan.steps) {
        await executeStep(step)
      }
    }

    // Aggregate all results
    const finalResult = plan.steps
      .map(step => `### ${step.title}\n${results.get(step.id) ?? 'No result'}`)
      .join('\n\n')

    sessionData.session.status = 'done'
    sessionData.session.completedAt = Date.now()
    sessionData.session.result = finalResult
    sessionData.resolve(finalResult)
    this.activeSessions.delete(sessionId)
    this.events.onComplete(sessionId, finalResult)
  }

  private handleTaskComplete(msg: AgentMessage): void {
    // Handled inline in executePlan's subscribe
    log.debug({ from: msg.fromAgentId }, 'Task complete received by orchestrator')
  }

  private handleTaskFailed(msg: AgentMessage): void {
    log.error({ from: msg.fromAgentId, payload: msg.payload }, 'Task failed')
  }

  private handleTaskProgress(msg: AgentMessage): void {
    const sessionId = msg.sessionId
    const payload = msg.payload as any
    const agentRole = this.agentRegistry.get(msg.fromAgentId)?.config.role

    this.events.onProgress(sessionId, {
      type: payload.type,
      agentId: msg.fromAgentId,
      agentRole,
      text: payload.text,
      toolName: payload.toolName,
      input: payload.input,
    })
  }

  private handleAgentReady(msg: AgentMessage): void {
    log.debug({ agentId: msg.fromAgentId }, 'Subagent ready')
  }

  cancelSession(sessionId: string): void {
    const agents = this.agentRegistry.getAll()
    agents.forEach(a => {
      const task = a.getCurrentTask()
      if (task?.sessionId === sessionId) {
        a.cancel()
        this.bus.publish({
          type: 'task:cancel',
          fromAgentId: this.id,
          toAgentId: a.id,
          sessionId,
          payload: {},
          priority: 'critical' as any,
        })
      }
    })

    const session = this.activeSessions.get(sessionId)
    if (session) {
      session.reject(new Error('Cancelled by user'))
      this.activeSessions.delete(sessionId)
    }
  }

  shutdown(): void {
    this.busUnsubscribers.forEach(fn => fn())
    this.agentRegistry.getAll().forEach(a => a.shutdown())
  }
}
```

### `src/agent/core/AgentRegistry.ts`

```typescript
import { SubAgent } from './SubAgent'

export class AgentRegistry {
  private agents = new Map<string, SubAgent>()

  register(agent: SubAgent): void {
    this.agents.set(agent.id, agent)
  }

  unregister(agentId: string): void {
    this.agents.delete(agentId)
  }

  get(agentId: string): SubAgent | undefined {
    return this.agents.get(agentId)
  }

  getAll(): SubAgent[] {
    return Array.from(this.agents.values())
  }

  count(): number {
    return this.agents.size
  }
}
```

### `src/agent/core/AgentFactory.ts`

```typescript
import Anthropic from '@anthropic-ai/sdk'
import { AgentConfig, AgentRole } from '../types/agent.types'
import { SubAgent } from './SubAgent'
import { MessageBus } from '../bus/MessageBus'
import { ToolRegistry } from '../tools/ToolRegistry'
import { MCPBridge } from '../mcp/MCPBridge'
import { PromptBuilder } from '../prompt/PromptBuilder'
import { CoderAgent } from '../agents/CoderAgent'
import { ResearchAgent } from '../agents/ResearchAgent'
import { TestAgent } from '../agents/TestAgent'
import { PlannerAgent } from '../agents/PlannerAgent'
import { ReviewAgent } from '../agents/ReviewAgent'

export class AgentFactory {
  constructor(
    private anthropic: Anthropic,
    private bus: MessageBus,
    private toolRegistry: ToolRegistry,
    private mcpBridge: MCPBridge,
    private promptBuilder: PromptBuilder,
  ) {}

  create(config: AgentConfig): SubAgent {
    const args = [config, this.anthropic, this.bus, this.toolRegistry, this.mcpBridge, this.promptBuilder] as const

    switch (config.role) {
      case 'coder': return new CoderAgent(...args)
      case 'researcher': return new ResearchAgent(...args)
      case 'tester': return new TestAgent(...args)
      case 'planner': return new PlannerAgent(...args)
      case 'reviewer': return new ReviewAgent(...args)
      default: return new CoderAgent(...args)
    }
  }
}
```

---

## SECTION 8 — WORKING MEMORY

### `src/agent/memory/WorkingMemory.ts`

```typescript
/**
 * WorkingMemory is a shared blackboard all agents in a session can read/write.
 * It's NOT persisted — it lives only for the duration of the session.
 * Use it to share state: "file X was modified", "test Y is failing", "user prefers TypeScript".
 */
export class WorkingMemory {
  private store = new Map<string, { value: unknown; setBy: string; setAt: number }>()

  set(key: string, value: unknown, agentId: string): void {
    this.store.set(key, { value, setBy: agentId, setAt: Date.now() })
  }

  get<T = unknown>(key: string): T | undefined {
    return this.store.get(key)?.value as T | undefined
  }

  has(key: string): boolean {
    return this.store.has(key)
  }

  delete(key: string): void {
    this.store.delete(key)
  }

  // Get everything — agents can scan the full blackboard
  snapshot(): Record<string, unknown> {
    const result: Record<string, unknown> = {}
    for (const [key, entry] of this.store.entries()) {
      result[key] = entry.value
    }
    return result
  }

  // Pattern matching — find all keys matching a prefix
  getByPrefix(prefix: string): Array<{ key: string; value: unknown }> {
    const results = []
    for (const [key, entry] of this.store.entries()) {
      if (key.startsWith(prefix)) {
        results.push({ key, value: entry.value })
      }
    }
    return results
  }

  clear(): void {
    this.store.clear()
  }
}
```

---

## SECTION 9 — PUBLIC API

### `src/agent/index.ts`

```typescript
import Anthropic from '@anthropic-ai/sdk'
import { v4 as uuid } from 'uuid'
import { Orchestrator, OrchestratorEvents, ProgressEvent } from './core/Orchestrator'
import { MessageBus, globalBus } from './bus/MessageBus'
import { ToolRegistry } from './tools/ToolRegistry'
import { ToolExecutor } from './tools/ToolExecutor'
import { MCPRegistry } from './mcp/MCPRegistry'
import { MCPMarketplace } from './mcp/MCPMarketplace'
import { MCPBridge } from './mcp/MCPBridge'
import { PromptBuilder } from './prompt/PromptBuilder'
import { createFileTools } from './tools/builtin/FileTools'
import { createShellTools } from './tools/builtin/ShellTools'
import { createSearchTools } from './tools/builtin/SearchTools'

export { ProgressEvent, OrchestratorEvents }
export type { AgentRole, AgentStatus, AgentSession } from './types/agent.types'
export type { MCPMarketplaceListing, MCPServerConfig } from './types/mcp.types'

export interface AgentSystemConfig {
  anthropicApiKey: string
  openaiApiKey?: string
  projectPath: string
  dbPath: string
}

/**
 * AgentSystem is the single entry point for the entire multi-agent system.
 * Instantiate once per app process.
 */
export class AgentSystem {
  private orchestrator: Orchestrator
  private toolRegistry: ToolRegistry
  private mcpRegistry: MCPRegistry
  private mcpMarketplace: MCPMarketplace
  private mcpBridge: MCPBridge
  private bus: MessageBus
  private initialized = false

  constructor(private config: AgentSystemConfig) {
    const anthropic = new Anthropic({ apiKey: config.anthropicApiKey })
    const executor = new ToolExecutor()

    this.bus = globalBus
    this.toolRegistry = new ToolRegistry(executor)
    this.mcpRegistry = new MCPRegistry(config.dbPath)
    this.mcpMarketplace = new MCPMarketplace(this.mcpRegistry)
    this.mcpBridge = new MCPBridge(this.mcpRegistry, this.toolRegistry, this.mcpMarketplace)

    const promptBuilder = new PromptBuilder()

    this.orchestrator = new Orchestrator(
      anthropic,
      this.bus,
      this.toolRegistry,
      this.mcpBridge,
      promptBuilder,
      {
        onProgress: () => {},
        onComplete: () => {},
        onError: () => {},
      }
    )
  }

  async initialize(): Promise<void> {
    if (this.initialized) return

    // Register all built-in tools
    this.toolRegistry.registerMany([
      ...createFileTools(this.config.projectPath),
      ...createShellTools(this.config.projectPath),
      ...createSearchTools(this.config.projectPath),
    ])

    // Start all installed MCP servers
    await this.mcpRegistry.startAll()

    // Sync MCP tools into ToolRegistry
    this.mcpBridge.syncAll()

    // Initialize orchestrator
    this.orchestrator.initialize()

    this.initialized = true
  }

  /**
   * Run a user task. Returns a promise that resolves with the final result.
   * Events are emitted via the callbacks.
   */
  async run(
    userRequest: string,
    events?: Partial<OrchestratorEvents>
  ): Promise<string> {
    if (!this.initialized) await this.initialize()

    // Wire events — replace the no-op handlers
    Object.assign((this.orchestrator as any).events, {
      onProgress: events?.onProgress ?? (() => {}),
      onComplete: events?.onComplete ?? (() => {}),
      onError: events?.onError ?? (() => {}),
    })

    return this.orchestrator.run(userRequest, this.config.projectPath)
  }

  cancelSession(sessionId: string): void {
    this.orchestrator.cancelSession(sessionId)
  }

  /** Install a new MCP server by searching the marketplace */
  async installMCP(
    query: string,
    envVars: Record<string, string> = {}
  ): Promise<{ success: boolean; toolCount?: number; error?: string }> {
    const listings = await this.mcpMarketplace.search(query)
    if (listings.length === 0) return { success: false, error: `No MCP servers found for: ${query}` }
    const result = await this.mcpMarketplace.install(listings[0], envVars)
    if (result.success) this.mcpBridge.syncAll()
    return result
  }

  /** Search the MCP marketplace */
  async searchMCP(query: string) {
    return this.mcpMarketplace.search(query)
  }

  /** List installed MCP servers */
  listInstalledMCP() {
    return this.mcpMarketplace.listInstalled()
  }

  /** Get all available tools (builtin + MCP) */
  listTools() {
    return this.toolRegistry.listNames()
  }

  /** Get the message bus (for observability/debugging) */
  getBus(): MessageBus {
    return this.bus
  }

  async shutdown(): Promise<void> {
    this.orchestrator.shutdown()
    await this.mcpRegistry.stopAll()
  }
}

// ─── Convenience factory ────────────────────────────────────────────────────

export function createAgentSystem(config: AgentSystemConfig): AgentSystem {
  return new AgentSystem(config)
}
```

---

## SECTION 10 — TESTS

Write these tests. Run with `npx vitest run`.

### `src/agent/__tests__/message-bus.test.ts`

```typescript
import { describe, it, expect, vi } from 'vitest'
import { MessageBus } from '../bus/MessageBus'

describe('MessageBus', () => {
  it('delivers message to subscribed agent', async () => {
    const bus = new MessageBus()
    const received: any[] = []

    bus.subscribe('agent-1', 'task:assign', (msg) => received.push(msg))
    bus.publish({
      type: 'task:assign',
      fromAgentId: 'orchestrator',
      toAgentId: 'agent-1',
      sessionId: 'session-1',
      payload: { task: { id: 'task-1' } },
      priority: 'normal',
    })

    await new Promise(r => setTimeout(r, 10))
    expect(received).toHaveLength(1)
    expect(received[0].type).toBe('task:assign')
  })

  it('resolves request when reply arrives', async () => {
    const bus = new MessageBus()

    bus.subscribe('agent-2', 'query:request', (msg) => {
      bus.publish({
        type: 'query:response',
        fromAgentId: 'agent-2',
        toAgentId: msg.fromAgentId,
        sessionId: msg.sessionId,
        payload: { answer: '42' },
        replyToMessageId: msg.id,
        priority: 'high',
      })
    })

    const response = await bus.request({
      type: 'query:request',
      fromAgentId: 'agent-1',
      toAgentId: 'agent-2',
      sessionId: 'session-1',
      payload: { question: 'What is the answer?' },
      priority: 'normal',
    }, 5000)

    expect((response.payload as any).answer).toBe('42')
  })

  it('times out if no reply', async () => {
    const bus = new MessageBus()
    await expect(bus.request({
      type: 'query:request',
      fromAgentId: 'a', toAgentId: 'b',
      sessionId: 's', payload: {}, priority: 'normal',
    }, 100)).rejects.toThrow('timed out')
  })
})
```

### `src/agent/__tests__/tool-registry.test.ts`

```typescript
import { describe, it, expect } from 'vitest'
import { ToolRegistry } from '../tools/ToolRegistry'
import { ToolExecutor } from '../tools/ToolExecutor'

describe('ToolRegistry', () => {
  it('registers and retrieves tools', () => {
    const registry = new ToolRegistry(new ToolExecutor())
    registry.register({
      name: 'echo',
      description: 'Echoes the input string back',
      category: 'test',
      permissions: [],
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      execute: async ({ text }: any) => `echo: ${text}`,
      source: 'builtin',
      timeout: 1000,
    })

    expect(registry.has('echo')).toBe(true)
    expect(registry.get('echo')?.name).toBe('echo')
  })

  it('executes a tool successfully', async () => {
    const registry = new ToolRegistry(new ToolExecutor())
    registry.register({
      name: 'add',
      description: 'Adds two numbers',
      category: 'math',
      permissions: [],
      inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
      execute: async ({ a, b }: any) => String(a + b),
      source: 'builtin',
      timeout: 1000,
    })

    const result = await registry.execute({
      id: 'call-1', name: 'add', input: { a: 3, b: 4 },
      agentId: 'agent-1', taskId: 'task-1', sessionId: 'session-1',
    })

    expect(result.success).toBe(true)
    expect(result.output).toBe('7')
  })

  it('returns error for unknown tool', async () => {
    const registry = new ToolRegistry(new ToolExecutor())
    const result = await registry.execute({
      id: 'x', name: 'nonexistent', input: {},
      agentId: 'a', taskId: 't', sessionId: 's',
    })
    expect(result.success).toBe(false)
    expect(result.error).toContain('not found')
  })

  it('converts to Anthropic format', () => {
    const registry = new ToolRegistry(new ToolExecutor())
    registry.register({
      name: 'ping',
      description: 'Ping test tool that does nothing',
      category: 'test',
      permissions: [],
      inputSchema: { type: 'object', properties: {} },
      source: 'builtin',
      timeout: 1000,
    })

    const formatted = registry.toAnthropicFormat()
    expect(formatted[0]).toMatchObject({
      name: 'ping',
      description: 'Ping test tool that does nothing',
      input_schema: { type: 'object', properties: {} },
    })
  })
})
```

---

## SECTION 11 — INTEGRATION + VERIFICATION

### End-to-end smoke test

Create `src/agent/__tests__/e2e.test.ts`:

```typescript
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createAgentSystem } from '../index'
import path from 'path'
import os from 'os'
import fs from 'fs/promises'

describe('AgentSystem E2E', () => {
  let system: any
  let testDir: string

  beforeAll(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codexa-test-'))
    await fs.writeFile(path.join(testDir, 'hello.ts'), 'export function hello(name: string) { return `Hello, ${name}!` }')

    system = createAgentSystem({
      anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? 'test-key',
      projectPath: testDir,
      dbPath: path.join(testDir, 'test.db'),
    })

    await system.initialize()
  })

  afterAll(async () => {
    await system.shutdown()
    await fs.rm(testDir, { recursive: true })
  })

  it('lists built-in tools', () => {
    const tools = system.listTools()
    expect(tools).toContain('read_file')
    expect(tools).toContain('write_file')
    expect(tools).toContain('run_command')
    expect(tools).toContain('search_codebase')
  })

  it('searches MCP marketplace', async () => {
    const results = await system.searchMCP('github')
    expect(results.length).toBeGreaterThan(0)
    expect(results[0].id).toBe('github')
  })

  // Only run with real API key:
  it.skipIf(!process.env.ANTHROPIC_API_KEY)('runs a simple agent task', async () => {
    const events: any[] = []
    const result = await system.run(
      'Read hello.ts and tell me what it does in one sentence.',
      { onProgress: (sid: string, e: any) => events.push(e) }
    )
    expect(result).toBeTruthy()
    expect(result.toLowerCase()).toContain('hello')
    expect(events.some(e => e.toolName === 'read_file')).toBe(true)
  }, 60_000)
})
```

### Verification checklist

Run all of these before marking the system complete:

```bash
# 1. Unit tests pass
npx vitest run src/agent/__tests__/message-bus.test.ts
npx vitest run src/agent/__tests__/tool-registry.test.ts

# 2. TypeScript compiles with no errors
npx tsc --noEmit

# 3. All tools are registered
node -e "
const { createAgentSystem } = require('./src/agent/index.ts')
// list tool names
"

# 4. MCP search returns results
node -e "
import { createAgentSystem } from './src/agent/index.ts'
const s = createAgentSystem({ anthropicApiKey: 'x', projectPath: '.', dbPath: './test.db' })
s.initialize().then(() => s.searchMCP('github')).then(r => console.log(r.map(x => x.id)))
"

# 5. Message bus delivers messages
npx vitest run src/agent/__tests__/message-bus.test.ts

# 6. Full e2e with real key
ANTHROPIC_API_KEY=sk-ant-... npx vitest run src/agent/__tests__/e2e.test.ts
```

**All 6 checks must pass before this skill is considered complete.**

---

## COMMON FAILURE MODES AND FIXES

| Failure | Cause | Fix |
|---|---|---|
| `Tool 'X' not found` | Tool name mismatch between LLM output and registry | Log all tool names at startup, check snake_case |
| MCP server won't start | Missing env var, npm package not installed | Check `requiredEnvVars`, run `npm install` manually first |
| Agent loop never terminates | No `end_turn` condition | Ensure `task_complete` tool is in registry, check `maxSteps` |
| Messages not delivered | Wrong `toAgentId` | Log the bus, verify agent IDs match exactly |
| `AbortError` in tool | Tool timeout too short | Increase `timeout` on ToolDefinition |
| `Path escapes project root` | Agent trying to access files outside jail | Agent's prompt needs clearer path instructions |
| Subagent deadlock on `query:request` | Agent A asks B, B asks A | Detect circular dependencies in AgentFactory |
| High token usage | Context too large | Truncate tool results in message history beyond 10 steps |

---

## EXTENDING THE SYSTEM

### Adding a new builtin tool

1. Add implementation to the appropriate file in `tools/builtin/`
2. Add the tool name to the relevant agent's `getAllowedToolNames()` list
3. Register in `AgentSystem.initialize()`
4. Write a test in `__tests__/tool-registry.test.ts`

### Adding a new agent type

1. Create `src/agent/agents/YourAgent.ts` extending `SubAgent`
2. Implement `getSystemPrompt()` and `getAllowedToolNames()`
3. Add case in `AgentFactory.create()`
4. Add role to `AgentRole` enum in `agent.types.ts`

### Adding a new MCP server to the marketplace

Add to `KNOWN_SERVERS` array in `MCPMarketplace.ts`:
```typescript
{
  id: 'your-server-id',
  name: 'Display Name',
  description: 'What it does',
  packageName: 'npm-package-name',
  version: 'latest',
  author: 'Author',
  tags: ['tag1', 'tag2'],
  transport: 'stdio',
  requiredEnvVars: [{ name: 'API_KEY', description: 'API key for the service', required: true }],
  installCommand: 'npx -y npm-package-name',
  verified: false,
}
```

### Connecting a custom SSE MCP server

```typescript
await system.installMCP('my-server', {}, {
  id: 'my-server',
  name: 'My Custom Server',
  transport: 'sse',
  url: 'http://localhost:3001/mcp',
})
```

---

*End of SKILL: Full Multi-Agent System with MCP Marketplace*
*This file is machine-executable. An AI agent reading this file has everything it needs to build the full system.*

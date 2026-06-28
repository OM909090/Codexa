# 🔍 Codexa Backend — Complete Architecture Audit & Refactoring Plan

> **Project**: Codexa (Electron + React + TypeScript, 168 source files, ~26,500 LOC)
> **Audit Date**: 2025-06-28
> **Scope**: `src/main/` (backend/main process) — 90+ files across 10 modules

---

## 📊 Executive Summary

The codebase is a **well-engineered, security-conscious Electron app** with solid foundations: clean repository pattern, strong path validation, FTS5-backed LTM, a ReAct orchestrator loop, sub-agent pipelines, and a layered IPC architecture. However, as it has grown from a simple chat app into a full AI desktop assistant with voice, Telegram, MCP, sub-agents, pipelines, and multi-workspace support, **structural debt has accumulated** in several areas.

**Key Finding**: The codebase has **no critical bugs** but has **7 major architectural problems**, **11 medium issues**, and **6 minor/style issues** that will compound as features are added.

---

## 🔴 CRITICAL: 7 Major Architectural Problems

### 🔴 P1: God Object — `bootstrap.ts` (450+ lines, 30+ imports)

**Location**: `src/main/bootstrap.ts`

The `createBackend()` function is a **450-line monolith** that:
- Instantiates 25+ services manually
- Wires up MCP connections with a polling `setInterval`
- Creates windows, sets up IPC, starts Telegram bot, voice engine
- Contains inline business logic (reconnect timer, window minimize/restore)

**Why it's a problem**:
- Impossible to test — you must boot the entire app to test any service
- No lifecycle management — `LifecycleManager` exists but is barely used
- Tight coupling — every service creation is interleaved with wiring logic
- The DI container (`Container.ts`) exists but is **never used** in bootstrap

**Refactoring prescription**:
```
bootstrap.ts (450 lines) → split into:
├── core/app-context.ts       — AppContext interface + creation
├── core/service-registry.ts — Service registration (uses Container)
├── core/window-factory.ts   — Window creation + minimize/restore
├── core/mcp-bootstrap.ts    — MCP connection + reconnect loop
├── core/voice-bootstrap.ts  — Voice engine setup
├── core/telegram-bootstrap.ts— Telegram bot setup
└── bootstrap.ts             — Orchestrator: ~50 lines, calls the above
```

---

### 🔴 P2: `ChatService` is a God Service (250+ lines, 11 constructor params)

**Location**: `src/main/chat/ChatService.ts`

`ChatService` does too much:
- Session dispatch & routing
- Provider client creation
- System prompt assembly
- Tool filtering & approval gating
- Sub-agent tool registration
- Voice mode handling
- Telegram platform handling
- Workspace session management
- LTM context building

**Why it's a problem**:
- 11 constructor parameters — a smell that it violates Single Responsibility
- Mixes orchestration with business logic
- The `runController()` and `runWorkspaceSession()` methods are 80-line methods with deeply nested logic
- System prompt assembly is scattered and hard to test

**Refactoring prescription**:
```
ChatService → split into:
├── chat/dispatch-service.ts    — Route to controller vs workspace
├── chat/prompt-builder.ts      — Assemble system prompts (base + LTM + skills + addon)
├── chat/session-runner.ts      — runController() + runWorkspaceSession() — the actual run logic
├── chat/voice-session.ts       — Voice-specific session logic
└── chat-service.ts            — Thin facade, ~60 lines
```

---

### 🔴 P3: `DatabaseService` Leaks Repository Pattern + Missing Abstraction

**Location**: `src/main/core/DatabaseService.ts`

`DatabaseService` is both a **database connection holder** AND a **repository aggregator**. It:
- Manages the SQLite connection
- Runs migrations
- Exposes 6 repository instances as public properties
- Also has static `computeCost()` — a utility function

**Why it's a problem**:
- If you ever need to swap SQLite for PostgreSQL, you must touch every file that imports `DatabaseService`
- No interface — consumers depend on concrete class
- `computeCost()` is a static method on a service class (violates SRP)
- Repositories are instantiated eagerly even if never used

**Refactoring prescription**:
```
DatabaseService → refactor into:
├── db/database.ts              — Connection factory + migration runner (thin)
├── db/unit-of-work.ts          — Unit-of-work pattern for transactions
├── db/repositories/*           — Keep as-is (already well-structured)
├── db/cost-calculator.ts       — Move computeCost() here
└── core/database-service.ts    — Thin facade over repositories (optional)
```

---

### 🔴 P4: `Container.ts` (DI System) Exists But Is Never Used

**Location**: `src/main/di/Container.ts`

A full DI container with `register()`, `registerFactory()`, `resolve()`, lazy singletons, and optional resolution — **but `bootstrap.ts` doesn't use it at all**. All 25+ services are manually instantiated and wired.

**Why it's a problem**:
- Dead code that looks alive — developers think DI is in use
- Manual wiring means testing requires spinning up the entire app
- No lifecycle management (no `dispose()` pattern for services)

**Refactoring prescription**:
```
Either:
A) Integrate Container into bootstrap.ts (preferred):
   - Register all services in Container
   - bootstrap.ts calls container.resolve() for each
   - Add dispose() to Container for cleanup
B) Delete Container.ts entirely to avoid confusion
```

---

### 🔴 P5: `Orchestrator` Has Unbounded Tool Execution with No Concurrency Limit

**Location**: `src/main/agent/Orchestrator.ts`

The tool execution loop runs ALL tool calls in a single assistant turn concurrently via `Promise.allSettled()`:
```typescript
const results = await Promise.allSettled(toolResultsPromise)
```

**Why it's a problem**:
- If the LLM returns 10 tool calls, all 10 run simultaneously
- Each tool can spawn subprocesses (run_command), make network requests (web_search), or hold file handles
- No resource limits — can exhaust file descriptors, memory, or CPU
- `SubAgentManager` has a concurrency limit (5) but `Orchestrator` doesn't

**Refactoring prescription**:
```
Add concurrency limiter to Orchestrator:
├── agent/concurrency-limiter.ts — Semaphore/p-limit utility
├── Orchestrator constructor: add maxConcurrentTools (default 3)
└── Replace Promise.allSettled with p-limit(toolResultsPromise, { concurrency: 3 })
```

---

### 🔴 P6: `ApprovalService` Has Memory Leak — Timer + Map Entry

**Location**: `src/main/chat/ApprovalService.ts`

In `requestApproval()`:
```typescript
const timer = setTimeout(() => {
  this.approvalGates.delete(key)
  this.approvalTaskWorkspace.delete(req.taskId)
  resolve(false)
}, 5 * 60_000)
this.approvalGates.set(key, (approved: boolean) => {
  clearTimeout(timer)
  resolve(approved)
})
```

**Why it's a problem**:
- If `resolve()` is called from the timer callback, the closure captures `resolve` and the `set` callback — both hold references
- The `approvalTaskWorkspace` map is keyed by `taskId` but only cleaned up on approval/timeout, not on cancel
- If a task is cancelled (not approved/denied), the entry stays in both maps until the 5-minute timer fires
- Under heavy use, this accumulates stale entries

**Refactoring prescription**:
```
ApprovalService → fix:
├── Add cancel(taskId) method that cleans both maps + clears timer
├── Use a single Map<key, { resolve, timer }> instead of two maps
├── Call cancel() when AbortSignal fires in Orchestrator
└── Add a periodic sweep for stale entries (optional safety net)
```

---

### 🔴 P7: `FileService` Polling Fallback + Recursive Watchers = Resource Hog

**Location**: `src/main/services/FileService.ts`

`watchTree()` does TWO things simultaneously:
1. Attaches recursive `fs.watch()` on every directory (inotify on Linux)
2. Starts a 500ms polling interval as "fallback"

**Why it's a problem**:
- Recursive inotify on large trees (e.g. `/home/user/projects`) hits the OS watcher limit (`fs.inotify.max_user_watches`)
- The polling fallback snapshots ALL paths every 500ms — O(n) where n = all files in tree
- Both run simultaneously, doubling resource usage
- No debounce on the polling — fires every 500ms regardless of actual changes
- `disposeWatchers()` doesn't clear `knownPaths` until `watchTree()` is called again

**Refactoring prescription**:
```
FileService.watchTree → refactor:
├── Remove polling fallback entirely (inotify is reliable on Linux)
├── Add configurable debounce (default 300ms) to watcher events
├── Add maxDepth limit to prevent watching huge trees
├── Add graceful fallback: if inotify hits limit, warn user (don't poll)
└── Properly dispose knownPaths in disposeWatchers()
```

---

## 🟠 MEDIUM: 11 Issues

### 🟠 M1: `registerHandlers.ts` Uses `require()` in an ESM Project

```typescript
const { SettingsHandler } = require('./SettingsHandler')
```

The project is `"type": "module"` (ESM) but `registerHandlers.ts` uses CommonJS `require()`. This works in Electron's main process due to bundler magic, but:
- Breaks tree-shaking
- Inconsistent with the rest of the codebase
- Will break if the project moves to a stricter bundler config

**Fix**: Convert to `import` statements (dynamic `import()` if lazy loading is desired).

---

### 🟠 M2: `ToolService.filteredRegistry()` Creates New Registry Per Call

Every call to `filteredRegistry()` creates a brand new `ToolRegistry` and copies tool definitions. In `ChatService.runController()`, this is called per request. The `SubAgentManager.spawn()` also creates new registries per spawn.

**Fix**: Cache filtered registries by `allowedTools` key (sorted join). Or use a registry view/filter pattern instead of copying.

---

### 🟠 M3: `WorkspaceManager` Has Hardcoded Workspace Configs

`WORKSPACES` is a const object inside `WorkspaceManager.ts`. Adding a new workspace requires:
1. Adding to the `WorkspaceId` type in `shared/types.ts`
2. Adding config in `WorkspaceManager.ts`
3. Adding system prompts in `SystemPrompts.ts`
4. Adding tools in `bootstrap.ts`

**Fix**: Move workspace configs to a `workspaces.config.ts` file. Consider loading from JSON for extensibility.

---

### 🟠 M4: `LongTermMemory` Directly Accesses `db.db` (Raw SQLite Handle)

```typescript
this.db.db.prepare('SELECT ...').all()
```

`LongTermMemory` reaches through the `DatabaseService` facade to access the raw `better-sqlite3` handle. This:
- Bypasses any future connection pooling or transaction management
- Makes `LongTermMemory` tightly coupled to `better-sqlite3` API
- If `DatabaseService` changes its internal structure, LTM breaks silently

**Fix**: Either expose prepared statement methods on `DatabaseService`, or pass the raw db handle explicitly with a clear interface.

---

### 🟠 M5: `ProviderClient` Has Duplicated SSE Parsing Logic

`parseSSE()` and `parseOpenAISSE()` in `stream.ts` + `translate.ts` handle two separate SSE formats with significant duplication. The `ProviderClient` also has a 150-line `for await` switch statement that processes events.

**Fix**: Extract a unified stream event handler. Consider a strategy pattern for Anthropic vs OpenAI wire formats.

---

### 🟠 M6: `SessionService` Has No Transaction Support

Multiple operations like `persistSession()` + `persistMessage()` are separate DB calls with no transaction wrapping. If the app crashes between them, you get orphaned messages or sessions without messages.

**Fix**: Add a `transaction(fn)` method to `DatabaseService` and wrap related operations.

---

### 🟠 M7: `EventBus` Has No Type-Safe Generic Emit

```typescript
emit<K extends BackendEventName>(event: K, payload: BackendEventMap[K]): void
```

The `emit` method is type-safe in signature but the underlying `EventEmitter` is not. Listeners receive `unknown` payloads. There's no compile-time guarantee that the payload matches the event.

**Fix**: Consider a typed event bus or at minimum, add runtime payload validation with Zod schemas.

---

### 🟠 M8: `SecurityGateway` Is a Thin Facade Over Multiple Modules

`SecurityGateway` delegates to `PathValidator`, `RateLimiter`, and `InputSanitizer` — but most consumers call `SecurityGateway.sanitize()` directly, bypassing the gateway. The gateway pattern adds indirection without adding value.

**Fix**: Either make SecurityGateway the single entry point (enforce it), or remove it and let consumers use `InputSanitizer` directly.

---

### 🟠 M9: `SubAgentManager` Has Hardcoded Role-to-Tool Mapping

`ROLE_TOOLS` is a 60-line const mapping roles to tool names. Adding a new role requires updating this map AND `SystemPrompts.ts` AND `types.ts`.

**Fix**: Move role configurations to a `roles.config.ts` file. Consider making it data-driven.

---

### 🟠 M10: `PipelineRunner` Has Inline Topo Sort (50 Lines)

The topological sort implementation is a 50-line iterative DFS inside `PipelineRunner`. This algorithm is reusable and should be extracted.

**Fix**: Extract to `agent/core/topo-sort.ts` utility.

---

### 🟠 M11: `VoiceEngine` Has Complex State Machine with Timer Leaks

`VoiceEngine` has 8 states, multiple timers (`transitionTimer`, `maxSpeakTimer`), and complex transition logic. Timers are not always cleaned up on every state transition path.

**Fix**: Use a proper state machine library (e.g. XState) or extract transitions into a transition table with guaranteed timer cleanup.

---

## 🟡 MINOR: 6 Issues

### 🟡 Mi1: `DatabaseService.computeCost()` Is Static on a Service Class
Move to a standalone `cost-calculator.ts` utility.

### 🟡 Mi2: `FileTools.ts` Exports `PROTECTED_PATHS` Re-Export Chain
`FileTools` re-exports `PROTECTED_PATHS` from `@shared/path-utils` "for FileService". This creates a confusing import chain. Import directly from the source.

### 🟡 Mi3: `Container.ts` Has Dual Overload Signatures
The `register()` and `registerFactory()` methods have 3 overload signatures each. Simplify to a single generic signature with a type guard.

### 🟡 Mi4: `Orchestrator` Has Magic Number `300_000` for Timeout
```typescript
const TIMEOUT_MS = 300_000
```
Should be a named constant or constructor parameter.

### 🟡 Mi5: `ShortTermMemory` Token Estimation Is Approximate
`APPROX_CHARS_PER_TOKEN = 4` is a rough heuristic. For production, consider a proper tokenizer or at least document the approximation.

### 🟡 Mi6: `bootstrap.ts` Has Inline `require()` Calls
```typescript
const projectRoot = require('node:os').homedir()
```
Should use top-level `import { homedir } from 'node:os'`.

---

## 🏗️ Architecture Diagram (Current)

```
index.ts
  └── bootstrap.ts (GOD OBJECT — 450 lines)
        ├── ConfigService
        ├── DatabaseService (connection + 6 repositories)
        ├── SecurityGateway → PathValidator, RateLimiter, InputSanitizer
        ├── EventBus (EventEmitter wrapper)
        ├── RendererFanout
        ├── ToolRegistry → 8 builtin tool factories
        ├── ToolService
        ├── ProviderService → ProviderClient
        ├── MCPRegistry → MCPClient
        ├── SessionService → SessionRegistry → Session[]
        ├── ApprovalService
        ├── PipelineService
        ├── ChatService (GOD SERVICE — 250 lines)
        ├── WorkspaceManager → WorkspaceService
        ├── IslandController
        ├── VoiceEngine → VoiceServerManager
        ├── TerminalService
        ├── TelegramBotService
        ├── FileService → FileWorkspaceService
        ├── AppIndexer
        ├── 2 Windows (main + island)
        └── registerHandlers() → 12 IPC handlers
```

---

## 🏗️ Architecture Diagram (Target)

```
index.ts
  └── bootstrap.ts (~50 lines — orchestrator only)
        ├── Container (DI — used!)
        │     ├── core/*
        │     ├── chat/*
        │     ├── agent/*
        │     ├── services/*
        │     └── ...
        ├── lifecycle-manager.ts (boot + shutdown hooks)
        ├── window-factory.ts
        ├── mcp-bootstrap.ts
        ├── voice-bootstrap.ts
        └── telegram-bootstrap.ts

core/
  ├── app-context.ts          — BackendContext interface
  ├── service-registry.ts     — Container registration
  ├── database.ts             — Connection + migrations
  ├── cost-calculator.ts      — Token cost computation
  ├── event-bus.ts            — (keep, already clean)
  ├── config-service.ts       — (keep, already clean)
  └── lifecycle-manager.ts    — (keep, already clean)

chat/
  ├── dispatch-service.ts     — Route to controller vs workspace
  ├── prompt-builder.ts       — System prompt assembly
  ├── session-runner.ts       — Run logic (controller + workspace)
  ├── voice-session.ts        — Voice-specific logic
  └── chat-service.ts         — Thin facade

agent/
  ├── orchestrator.ts         — (refactored: extract concurrency limiter)
  ├── concurrency-limiter.ts  — NEW: semaphore/p-limit
  ├── session.ts              — (keep, already clean)
  ├── session-registry.ts     — (keep, already clean)
  ├── sub-agent-manager.ts    — (refactored: extract role config)
  ├── pipeline-runner.ts      — (refactored: extract topo sort)
  ├── topo-sort.ts            — NEW: extracted algorithm
  ├── roles.config.ts         — NEW: role → tools + prompts
  ├── tool-registry.ts        — (keep, already clean)
  ├── tool-service.ts         — (refactored: cache filtered registries)
  └── memory/                 — (keep, already clean)

db/
  ├── database.ts             — Thin connection + migrations
  ├── unit-of-work.ts         — NEW: transaction support
  └── repositories/           — (keep, already clean)

security/
  ├── security-gateway.ts     — (keep or remove — decide)
  ├── path-validator.ts       — (keep, already clean)
  ├── rate-limiter.ts         — (keep, already clean)
  ├── input-sanitizer.ts      — (keep, already clean)
  └── mcp-command-validator.ts— (keep, already clean)

services/
  ├── file-service.ts         — (refactored: remove polling)
  ├── terminal-service.ts     — (keep, already clean)
  └── telegram-bot-service.ts — (keep, already clean)
```

---

## 📋 Prioritized Refactoring Roadmap

### Phase 1: Foundation (Low Risk, High Impact)
| # | Task | Effort | Risk |
|---|------|--------|------|
| 1.1 | Delete or integrate `Container.ts` into bootstrap | Medium | Low |
| 1.2 | Split `bootstrap.ts` into focused modules | Medium | Medium |
| 1.3 | Convert `require()` → `import` in registerHandlers | Low | Low |
| 1.4 | Fix `ApprovalService` memory leak | Low | Low |
| 1.5 | Remove polling fallback from `FileService` | Low | Low |

### Phase 2: Service Decomposition (Medium Risk, High Impact)
| # | Task | Effort | Risk |
|---|------|--------|------|
| 2.1 | Split `ChatService` into focused services | High | Medium |
| 2.2 | Add concurrency limiter to `Orchestrator` | Low | Low |
| 2.3 | Extract `DatabaseService` interface + transaction support | Medium | Medium |
| 2.4 | Cache filtered registries in `ToolService` | Low | Low |

### Phase 3: Extensibility (Low Risk, Medium Impact)
| # | Task | Effort | Risk |
|---|------|--------|------|
| 3.1 | Extract workspace configs to data file | Low | Low |
| 3.2 | Extract role configs to data file | Low | Low |
| 3.3 | Extract topo-sort utility | Low | Low |
| 3.4 | Move `computeCost()` to utility | Low | Low |

### Phase 4: Polish (Low Risk, Low Impact)
| # | Task | Effort | Risk |
|---|------|--------|------|
| 4.1 | Add proper token estimation | Medium | Low |
| 4.2 | Refactor VoiceEngine state machine | High | Medium |
| 4.3 | Add typed EventBus payloads | Low | Low |
| 4.4 | Clean up import chains (PROTECTED_PATHS) | Low | Low |

---

## ✅ What's Already Good (Don't Touch)

1. **Repository Pattern** (`db/repositories/`) — Clean, single-responsibility, well-indexed
2. **Security Layer** — `PathValidator`, `InputSanitizer`, `RateLimiter`, `SecurityGateway` — thorough and well-tested
3. **Tool Registry** — Validation, retry, timeout, approval gates — production-grade
4. **ShortTermMemory** — Sliding window with token budget — well-designed
5. **LongTermMemory** — FTS5 with LIKE fallback, pruning, sanitization — solid
6. **Provider Client** — Idle timeout, error handling, stream parsing — robust
7. **IPC Layer** — BaseHandler pattern, typed events — clean
8. **EventBus** — Typed events, subscribe/unsubscribe — good
9. **Migration Runner** — Idempotent, versioned — correct
10. **System Prompts** — Structured, role-specific, honest — excellent

---

## 📐 Code Quality Metrics

| Metric | Value |
|--------|-------|
| Total source files | 168 |
| Total LOC | ~26,500 |
| Main process files | 90 |
| Main process LOC | ~9,800 |
| Average file size | ~158 LOC |
| Largest file | `bootstrap.ts` (450 lines) |
| Files > 200 lines | 8 |
| `require()` calls in ESM | 3 |
| God objects identified | 2 |
| Unused modules | 1 (`Container.ts`) |
| Missing interfaces | 2 (`DatabaseService`, `BackendContext`) |
| Magic numbers | 5+ |
| TODO/FIXME comments | 0 (clean!) |

---

## 🎯 Recommended First Step

**Start with Phase 1, Task 1.2: Split `bootstrap.ts`**

This is the highest-impact, most-visible change. It:
- Makes the codebase navigable
- Enables unit testing of individual service creation
- Forces you to clarify service dependencies
- Has clear, mechanical decomposition boundaries

The target: `bootstrap.ts` should be **under 80 lines** — just calling factory functions and returning the context object.

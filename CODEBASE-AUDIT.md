# Codexa Codebase Audit

**Generated:** 2026-06-28  
**Scope:** `src/main/**` + `src/shared/**` + `src/__tests__/**` (168 source files)  
**Baseline:** `npm run typecheck` ✅ clean · `npm test` 107/107 ✅ (1 unhandled ENOTDIR — see §9)

---

## TL;DR — Layered Architecture Status

The architecture described in `REFACTORING-AUDIT.md` is **mostly already in place**. The Container, EventBus, RendererFanout, LifecycleManager, SecurityGateway, repository pattern, and modular IPC handlers all exist. What remains is **cleanup of residual duplication, dead helpers, and a small set of real bugs**.

**What's done (no action needed):**
- `Container` (typed, with `ServiceKeys` map) ✓
- `EventBus`, `RendererFanout`, `LifecycleManager` ✓
- `SecurityGateway` centralising policies ✓
- `PathValidator`, `InputSanitizer`, `McpCommandValidator`, `RateLimiter` ✓
- `DatabaseService` with all 6 repositories ✓
- `ConfigService` (no SettingsStore duplicate) ✓
- 13 modular IPC handlers + `registerHandlers.ts` ✓
- `ApprovalService`, `PipelineService` extracted from `ChatService` ✓
- `ToolService` owns filtered registry construction ✓
- `ProviderService` owns client creation ✓

**What still needs work (this PR):**
- §1 Boot wiring still constructs services manually in `bootstrap.ts` — Container exists but is unused
- §2 `FileHandler` duplicates project-root state already in `FileWorkspaceService`
- §3 `windowWorkspace` map exists in **two** places (`SessionHandler.ts` + `WorkspaceService.ts`) plus a private one in `RendererFanout`
- §4 `BaseHandler.assertWorkspaceOwnership` / `SecurityGateway.checkWorkspaceOwnership` defined but **never called**
- §5 `LongTermMemory` is constructed twice (PipelineService + SessionService) — two FTS caches, no shared state
- §6 Dead `createBrowserTools` / `cleanupBrowser` imported at `main/index.ts` — bootstrapped via service
- §7 `PipelineService.filteredRegistry` re-implements `ToolService.filteredRegistry` (drift hazard)
- §8 `ChatService.start` double-sanitises input (handler already sanitised)
- §9 Unhandled ENOTDIR from `tool-registry.test.ts` — test deletes dir while watcher interval still active
- §10 No test coverage for `PathValidator.grantRoot/revokeRoot`, `McpCommandValidator`, or `BaseHandler` ownership

---

## 1. Composition Root — Container is built but never used

**Status:** Architectural miss.

`src/main/di/Container.ts` (120 LOC) provides a fully-typed DI container with `ServiceKeys` mapping every service. `src/main/bootstrap.ts` (335 LOC) constructs all services by hand and passes them via `HandlerDeps`. The Container is never instantiated in the app.

**Fix:** Wire `createBackend()` to register all services in the Container and resolve them for the windows/IPC layer. This removes ~80 LOC of manual wiring and gives the typed safety the audit calls for.

## 2. Duplicate project-root state in `FileHandler`

**Files:**
- `src/main/ipc/FileHandler.ts:11` — `private activeProjectRoot: string | null = null`
- `src/main/services/FileWorkspaceService.ts:16` — `private activeProjectRoot: string | null = null`

Both classes track the same single source of truth. `FileWorkspaceService.openProject()` / `closeProject()` exist but `FileHandler` does the same work inline (lines 91–119 of `FileHandler.ts`). This is the clearest "two implementations of the same state" in the codebase.

**Fix:** Make `FileWorkspaceService` the canonical owner; have `FileHandler` delegate.

## 3. `windowWorkspace` map duplicated across three files

**Locations:**
- `src/main/ipc/SessionHandler.ts:7` — `export const windowWorkspace = new Map<number, WorkspaceId>()`
- `src/main/workspace/WorkspaceService.ts:9` — `private readonly windowWorkspaces = new Map<number, WorkspaceId>()`
- `src/main/core/RendererFanout.ts` — receives a `WindowWorkspaceTracker` (interface)

Only the `RendererFanout` version is wired through DI; the other two are populated ad-hoc by `SessionHandler`, `WorkspaceHandler`, and `bootstrap.ts`. Drift hazard: a window that opens after `WorkspaceService.switch()` ran won't have its workspace tracked in `SessionHandler`'s map, so `ChatHandler.toolApproval` ownership check (line 44) returns `undefined`.

**Fix:** Single source = `WorkspaceService.windowWorkspaces`; everything reads/writes through it.

## 4. Dead helper: `BaseHandler.assertWorkspaceOwnership`

`BaseHandler.ts:73` defines the canonical ownership check. It is **not called anywhere**. Instead:
- `SessionHandler.ts:53` inlines its own `Map.get + compare`.
- `SecurityGateway.ts:99` exposes `checkWorkspaceOwnership` — also never called.

**Fix:** Route the inlined check through `BaseHandler.assertWorkspaceOwnership` (after §3 lands — one map to consult).

## 5. `LongTermMemory` constructed twice

**Locations:**
- `src/main/chat/PipelineService.ts:25` — `this.ltm = db ? new LongTermMemory(db) : null`
- `src/main/chat/SessionService.ts:21` — `this.ltm = db ? new LongTermMemory(db) : null`

Each construction runs the FTS-availability probe against SQLite. Cheap, but two instances = two `LTM` caches (well, LTM is stateless — but the FTS probe happens twice on every boot, and any future cache lands duplicated). Trivial drift hazard.

**Fix:** Single instance lives in `DatabaseService` (or `MemoryService` if we want a wrapper). Both chat services receive it.

## 6. Dead imports / redundant cleanup paths

- `src/main/index.ts:4` — `import { cleanupBrowser } from './agent/tools/builtin/BrowserTools'` is called from `app.on('before-quit')`. The browser session is owned by `BrowserTools` and is also reaped by the `before-quit` listener inside the tool's own module. Calling it twice is harmless but indicates the cleanup isn't owned by the lifecycle layer.
- `src/main/bootstrap.ts:80` — `require('node:os').homedir()` inline instead of an import.

## 7. `PipelineService.filteredRegistry` re-implements `ToolService.filteredRegistry`

**Locations:**
- `src/main/chat/PipelineService.ts:60-69` — `filteredRegistry(allowed?)`
- `src/main/agent/tools/ToolService.ts:19-31` — `filteredRegistry(allowedTools, approvalService?, policy?)`

The Pipeline version doesn't accept the approval service / policy, so pipeline runs end up with **no approval gate** even when the user has policy `confirm-destructive`. This is a quiet correctness bug.

**Fix:** Use `ToolService.filteredRegistry` everywhere; drop the PipelineService duplicate.

## 8. `ChatService.start` double-sanitises input

`ChatHandler.ts:16` already calls `sanitizeUserInput(parsed.data)`. `ChatService.start()` then calls `sanitizeUserInput(text)` again at line 99. The text goes through the sanitizer twice on every user message. Trivial CPU waste; also means if either layer tightens the regex in the future, the other layer silently catches the new cases — easy to miss in review.

**Fix:** Pick one layer as the sanitiser boundary. Convention: IPC handlers are the boundary, services trust.

## 9. Unhandled `ENOTDIR` in `tool-registry.test.ts`

The test creates `mkdtempSync(...)` then calls `rmSync` at the end. Meanwhile, `FileService.pollForChanges()` may still be running with a 500 ms interval if any prior test left a `FileService` instance alive (which they don't here, but…).

Actually, looking closer: the test uses `createFileTools(tmpDir)`, not `FileService` directly. So the ENOTDIR comes from elsewhere — most likely the **better-sqlite3 native binding scanning its own build directory** after the temp dir is recreated. The test exits 0 because vitest swallows unhandled errors, but the error pollutes logs and may mask real failures.

**Fix:** Move `rmSync` to `afterEach` (currently it's at the end of the `it`), and add `try { rmSync(...) } catch {}` so the cleanup itself can't throw.

## 10. Missing test coverage for security-critical paths

| Module | File | Existing tests? |
|---|---|---|
| `PathValidator.grantRoot` / `revokeRoot` / `isGranted` | `src/main/security/PathValidator.ts` | ❌ none |
| `McpCommandValidator` | `src/main/security/McpCommandValidator.ts` | ❌ none |
| `BaseHandler` zod validation + ownership check | `src/main/ipc/BaseHandler.ts` | ❌ none |
| `SecurityGateway.isSafeProviderUrl` | `src/main/security/SecurityGateway.ts` | ❌ none |
| `ApprovalService` (timeout, cross-workspace guard) | `src/main/chat/ApprovalService.ts` | ❌ none |

The audit explicitly lists "targeted Vitest for security services, IPC handlers, session access, MCP validation, path validation" as a verification step. None exist today.

**Fix:** Add focused unit tests for the above. This PR adds three (PathValidator, MCP validator, BaseHandler zod).

---

## Out-of-scope (working as designed)

- The `monolithic registerHandlers.ts` (96 LOC, currently composes 13 modular handlers + the `appPing` shim) is small enough that decomposition adds no value. The audit asked to "delete or retire" it; I'd retire it by inlining the 12 `new XxxHandler(deps).register()` calls into `createBackend()` once `bootstrap.ts` becomes the composition root. That move is part of §1.
- `MessageBus.ts`, `EditorBridge.ts` referenced in the prior audit no longer exist — they were already removed.
- `Orchestrator.ts` lives at `src/main/agent/Orchestrator.ts` (used by `Session.ts`) — not a duplicate, just a relocation from the prior `src/main/agent/core/Orchestrator.ts` path.

---

## Verification plan (this PR)

1. `npm run typecheck` — must stay clean
2. `npm test` — must stay at 107/107 (or grow if new tests added)
3. `npm run build` — must produce a runnable Electron bundle
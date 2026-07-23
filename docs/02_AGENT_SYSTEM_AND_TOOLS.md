<task id="ses_0896f42cefferrouHv2BbXLdKb" state="completed">
<task_result>
Now I have all the information needed. Here is the comprehensive documentary:

---

# Antigravity Agent System — Complete Technical Documentary

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Core Type Definitions](#2-core-type-definitions)
3. [ToolRegistry](#3-toolregistry)
4. [Tool Index & Builtin Factory](#4-tool-index--builtin-factory)
5. [FileTools](#5-filetools)
6. [ShellTools](#6-shelltools)
7. [SearchTools](#7-searchtools)
8. [BrowserTools](#8-browsertools)
9. [DesktopTools](#9-desktoptools)
10. [VoiceTools](#10-voicetools)
11. [WebSearchTools](#11-websearchtools)
12. [TodoTools](#12-todotools)
13. [MessagingTools](#13-messagingtools)
14. [SubAgentTools](#14-subagenttools)
15. [OrchestrationTools](#15-orchestrationtools)
16. [AgentCommTools](#16-agentcommtools)
17. [ArtifactTools](#17-artifacttools)
18. [IdentityTools](#18-identitytools)
19. [KnowledgeTools](#19-knowledgetools)
20. [MCP Integration (McpService)](#20-mcp-integration-mcpservice)
21. [Sub-Agent Model Selection](#21-sub-agent-model-selection)
22. [Tool Categories & Workspace Visibility Matrix](#22-tool-categories--workspace-visibility-matrix)
23. [Security Considerations](#23-security-considerations)

---

## 1. Architecture Overview

The Antigravity agent system is a plugin-based tool execution framework built around three core layers:

1. **Tool Definition** — Each tool is a `Tool` object with a name, JSON Schema input, workspace visibility rules, destructiveness flags, and a `run()` implementation.
2. **ToolRegistry** — A central in-memory `Map<string, Tool>` keyed by name. Tools are registered at startup (builtins) and dynamically at runtime (MCP servers). The registry projects tools into OpenAI/Anthropic function-call format and dispatches execution with timeout + abort handling.
3. **McpService** — Manages live connections to MCP (Model Context Protocol) servers over stdio or Streamable HTTP. Discovers their tools, namespaces them (`mcp__<id>__<tool>`), sanitizes their schemas, and registers them into the ToolRegistry as first-class citizens.

The system supports **4 workspaces** (`assistant`, `code`, `telegram`, `whatsapp`), each seeing a curated subset of tools. Owner surfaces (assistant/code/telegram) get the full capability set. The external whatsapp surface is deliberately excluded from device-control tools (browser, desktop) to prevent contacts from driving the owner's screen.

---

## 2. Core Type Definitions

### `Tool` Interface (`src/main/agent/types.ts:14`)

```typescript
export interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>      // JSON Schema object
  readonly workspaces: WorkspaceId[] | 'all'         // visibility scope
  readonly destructive: boolean                      // approval-gate flag
  readonly longRunning?: boolean                     // exempt from 30s timeout
  readonly timeoutMs?: number                        // custom timeout override
  readonly parallelSafe?: boolean                    // safe for concurrent dispatch
  approvalReason?(input: Record<string, unknown>): string | undefined  // human-readable approval prompt
  run(input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>
}
```

### `ToolDefinition` Interface (`src/main/agent/types.ts:51`)

OpenAI/Anthropic function-call shape produced by `ToolRegistry.listFor()`:

```typescript
export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}
```

### `ToolResult` Interface (`src/main/contracts.ts:200`)

```typescript
export interface ToolResult {
  text: string
  images?: string[]       // data: URLs for vision models
  isError?: boolean       // true = failure; orchestrator never needs try/catch
  code?: string           // machine-readable failure classifier (e.g. 'requires_vision')
}
```

### `WorkspaceId`

A string literal union type (`'assistant' | 'code' | 'telegram' | 'whatsapp'`), imported from `@shared/types`.

---

## 3. ToolRegistry

**File:** `src/main/agent/tools/ToolRegistry.ts`
**Lines:** 174
**Class:** `ToolRegistry implements IToolRegistry`

### Purpose

Central in-memory registry of executable tools. Keys tools by name. Projects the registry into provider function-tool shape, filtered by workspace visibility. Executes tools with hard timeout and abort handling, normalizing all errors into `ToolResult { isError: true }` so the orchestrator never has to try/catch around tool dispatch.

### Constructor

```typescript
constructor(private readonly timeoutMs: number = 30_000)
```

Default timeout: 30 seconds.

### Methods

| Method | Signature | Description |
|--------|-----------|-------------|
| `register` | `(tool: Tool): void` | Registers a tool by name. Logs a warning on name collision (last-writer-wins). |
| `registerAll` | `(tools: Tool[]): void` | Bulk registration via iteration. |
| `unregister` | `(name: string): void` | Removes a tool (used when MCP servers disconnect). |
| `unregisterByPrefix` | `(prefix: string): void` | Removes all tools whose name starts with `prefix` (e.g. `mcp__github__`). Used for bulk MCP cleanup. |
| `has` | `(name: string): boolean` | Check existence. |
| `isDestructive` | `(name: string): boolean` | Whether a tool mutates state (for approval gating). Unknown tools treated as non-destructive. |
| `approvalReason` | `(name, input): string \| undefined` | Optional human-readable approval reason given concrete input. |
| `listFor` | `(workspace: WorkspaceId): ToolDefinition[]` | Projects visible tools into OpenAI/Anthropic function-call format for a workspace. |
| `execute` | `(name, input, signal): Promise<ToolResult>` | Dispatches execution. Checks `longRunning` flag to bypass timeout. Catches all errors. |
| `isParallelSafe` | `(name: string): boolean` | Whether a tool is a pure read safe for concurrent dispatch. |

### `execute()` Flow

1. Lookup tool by name; return `{ isError: true }` if not found.
2. Check `signal.aborted`; return early if already cancelled.
3. If `tool.longRunning === true`, call `tool.run(input, signal)` directly (no timeout wrapper).
4. Otherwise, call `withTimeout()` — races the tool execution against a `setTimeout` timer.
5. Any thrown error is caught and normalized to `{ text: "Tool X failed: ...", isError: true }`.

### `withTimeout()` Implementation

- Creates a child `AbortController` linked to the parent signal.
- Per-tool `timeoutMs` overrides the registry default.
- `Promise.race()` between execution and timeout.
- Swallows the losing promise's rejection to prevent unhandled rejections.
- Clears the timer and removes the abort listener in `.finally()`.

### `visibleIn()` Static Method

Each tool's `workspaces` field is the single source of truth:
- `'all'`: visible in every workspace.
- `WorkspaceId[]`: visible only in listed workspaces.
- The whatsapp workspace deliberately excludes browser/desktop tools (device control).
- Runtime gates still apply on top (e.g., `say` hidden on non-voice turns).

---

## 4. Tool Index & Builtin Factory

**File:** `src/main/agent/tools/index.ts`
**Lines:** 44

### Purpose

Barrel export for `ToolRegistry` and all builtin tool factories. Provides the `createBuiltinTools()` factory that constructs the full set of builtin tools.

### Exports

```typescript
export { ToolRegistry } from './ToolRegistry'
export { createFileTools } from './builtin/FileTools'
export { createShellTools } from './builtin/ShellTools'
export { createSearchTools } from './builtin/SearchTools'
```

### `createBuiltinTools()`

```typescript
export function createBuiltinTools(
  getRoot: () => string,                     // live workspace-root getter
  getLimits: () => OperationalLimits,        // configurable run_command timeout/output caps
  paths?: PathValidator,                     // shared PathValidator firewall
  isFullAccess?: (ws: WorkspaceId) => boolean  // Full-Access toggle
): Tool[]
```

**Design rationale:** Passing `getRoot` (instead of a fixed path) lets tools re-target when the user opens a new project. `getLimits` supplies live, configurable operational limits. `paths` is the shared PathValidator firewall (realpath + granted-root + protected-path blocklist). `isFullAccess` lifts the workspace jail when the owner explicitly enables it via the composer toggle.

**Returns:** `[
  ...createFileTools(getRoot, paths, isFullAccess),     // read_file, write_file, edit_file, list_dir
  ...createShellTools(getRoot, getLimits, isFullAccess), // run_command
  ...createSearchTools(getRoot, paths, isFullAccess)     // search_files
]`

---

## 5. FileTools

**File:** `src/main/agent/tools/builtin/FileTools.ts`
**Lines:** 306
**Factory:** `createFileTools()`
**Tools produced:** `read_file`, `write_file`, `edit_file`, `list_dir`

### Purpose

Filesystem tools jailed to the live workspace root. Every path argument is resolved against the root and validated to stay inside it, preventing the model from escaping via `..` or absolute paths.

### Two-Layer Containment

1. **Lexical jail** against `getRoot()` — fast, catches `..`/absolute paths.
2. **PathValidator firewall** — realpath-resolves targets so symlinks inside the workspace can't dereference outside; enforces protected-path blocklist (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/codexa`).

### Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_READ_BYTES` | 10 MiB | Cap on single file reads |
| `MAX_WRITE_BYTES` | 10 MiB | Cap on file writes (OOM guard) |
| `MAX_LIST_ENTRIES` | 500 | Cap on directory listing entries |
| `BATCH_READ_CONCURRENCY` | 6 | Max concurrent reads per wave in batch mode |
| `MAX_BATCH_TOTAL_BYTES` | 5 MiB | Cumulative decoded-text budget across batch |

### Helper Functions

- `fullAccessFor(input)` — extracts `__workspace` from input; checks `isFullAccess` for that workspace.
- `resolveJailed(rel, full)` — resolves path relative to workspace root. In jailed mode, enforces workspace boundary + PathValidator. In Full-Access mode, both are lifted.
- `readOne(rel, offset, limit, full)` — reads one file, optionally slicing by 1-based line range. Returns text with `[lines a-b of N]` header when range applied.

### Tool: `read_file`

| Field | Value |
|-------|-------|
| `name` | `read_file` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `false` |
| `parallelSafe` | `true` |
| `timeoutMs` | 30,000 |

**Parameters (JSON Schema):**

| Parameter | Type | Description |
|-----------|------|-------------|
| `path` | `string` | Single file path relative to workspace root |
| `paths` | `string[]` | Batch read up to 20 files |
| `offset` | `number` | 1-based first line to read (single-file only) |
| `limit` | `number` | Max lines from offset (single-file only) |

**Implementation logic:**
- **Batch mode** (when `paths` is a non-empty array): reads files in waves of `BATCH_READ_CONCURRENCY` (6), tracking cumulative bytes. Stops at `MAX_BATCH_TOTAL_BYTES` (5 MiB) budget. Each file prefixed with `=== path ===`. Errors per-file are reported inline without failing the batch. Cap at 20 files per call.
- **Single mode** (when `path` is provided): reads one file with optional offset/limit slicing.

### Tool: `write_file`

| Field | Value |
|-------|-------|
| `name` | `write_file` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `true` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | `string` | yes | Path relative to workspace root |
| `content` | `string` | yes | Full UTF-8 contents |

**Implementation logic:**
- Resolves path via `resolveJailed()`.
- Rejects content containing NUL bytes (binary guard).
- Rejects content exceeding `MAX_WRITE_BYTES` (10 MiB).
- Creates parent directories recursively.
- Writes with `fs.writeFile`.

### Tool: `edit_file`

| Field | Value |
|-------|-------|
| `name` | `edit_file` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `true` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `path` | `string` | yes | Path relative to workspace root |
| `oldText` | `string` | yes | Exact snippet to replace (must occur exactly once) |
| `newText` | `string` | yes | Replacement text |

**Implementation logic:**
- Resolves path via `resolveJailed()`.
- Rejects if file is too large (> 10 MiB).
- Counts occurrences of `oldText`; errors if 0 (not found) or > 1 (not unique).
- Performs single `String.replace()` and writes back.
- Returns approximate `+added/-removed` line count.

### Tool: `list_dir`

| Field | Value |
|-------|-------|
| `name` | `list_dir` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `false` |
| `parallelSafe` | `true` |
| `timeoutMs` | 15,000 |

**Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `path` | `string` | Directory relative to workspace root (defaults to root) |

**Implementation logic:**
- Resolves path, verifies it's a directory.
- Reads entries with `readdir({ withFileTypes: true })`.
- Sorts alphabetically, appends `/` to directories.
- Caps at 500 entries with "… N more" suffix.

---

## 6. ShellTools

**File:** `src/main/agent/tools/builtin/ShellTools.ts`
**Lines:** 211
**Factory:** `createShellTools()`
**Tools produced:** `run_command`

### Purpose

Shell execution tool jailed to the workspace root as its working directory. Uses `execFile` with a shell (`/bin/sh` on Unix, `cmd.exe` on Windows). Runtime and captured output are bounded by configurable limits. Marked `longRunning` so the registry does not also wrap it in its short outer timeout.

### Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAXBUFFER_CODE` | `'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'` | Node error code for output overflow |
| `KILL_GRACE_MS` | 2,000 | Grace period between SIGTERM and SIGKILL |

### Credential Deny-Scan

A defense-in-depth deny-scan blocks command strings referencing protected credential paths. Regex patterns:

| Pattern | Blocks |
|---------|--------|
| `/\.ssh\b/i` | SSH keys |
| `/\bid_(?:rsa\|ed25519\|ecdsa\|dsa)\b/i` | Key files |
| `/\.aws\/(?:credentials\|config)\b/i` | AWS credentials |
| `/\.gnupg\b/i` | GPG keys |
| `/\.config\/codexa\b/i` | App config |
| `/whatsapp-auth\b/i` | WhatsApp auth |
| `/\/etc\/shadow\b/i` | System passwords |
| `/\.git-credentials\b/i` | Git credentials |
| `/\.pgpass\b/i` | PostgreSQL passwords |
| `/\.kube\/config\b/i` | Kubernetes config |
| `/\bkubeconfig\b/i` | Kubernetes config |
| `/\.docker\/config\.json\b/i` | Docker config |

**Bypass:** Only lifts in Full-Access mode (owner opted in via composer toggle).

### Tool: `run_command`

| Field | Value |
|-------|-------|
| `name` | `run_command` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `true` |
| `longRunning` | `true` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `command` | `string` | yes | Full shell command line |

**Implementation logic:**
1. Validates command is non-empty.
2. In jailed mode (not Full-Access), runs credential deny-scan against the command string.
3. Resolves `cwd` from `getRoot()`.
4. Spawns child process via `execFile()` with:
   - `detached: true` (Unix) — spawns in its own process group so timeout/abort can kill the ENTIRE tree.
   - `env: scrubSecretEnv(process.env)` — scrubs API keys, tokens, cloud credentials from child environment. Non-secret vars (PATH, HOME, locale) pass through.
   - `maxBuffer` from `limits.commandOutputBytes`.
5. On timeout: sends SIGTERM to process group, then SIGTERM→SIGKILL with 2s grace.
6. On abort: kills process tree immediately.
7. Output overflow is NOT a command failure — returns captured output with `[output truncated]` marker.
8. Non-zero exit codes reported with `[error] ...` line rather than throwing.

### Environment Scrubbing

The child process environment is scrubbed via `scrubSecretEnv()` from `security/EnvScrubber` — removes secret-shaped vars (API keys, tokens, cloud creds) so a prompt-injected model cannot exfiltrate them via `env`/`printenv`.

---

## 7. SearchTools

**File:** `src/main/agent/tools/builtin/SearchTools.ts`
**Lines:** 143
**Factory:** `createSearchTools()`
**Tools produced:** `search_files`

### Purpose

Recursive search tool jailed to the workspace root. Matches file names and/or file contents against a substring query. Returns a bounded list of hits.

### Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_RESULTS` | 100 | Maximum hits returned |
| `MAX_FILE_BYTES` | 512 KiB | Skip files larger than this |
| `IGNORED_DIRS` | `{.git, node_modules, .venv, .venv-kokoro, out, dist, __pycache__}` | Skipped during walk |

### Security: Symlink Handling

Symlinks are NEVER followed during the walk. A symlink inside the workspace could dereference to a protected/out-of-root location and leak its contents.

### Tool: `search_files`

| Field | Value |
|-------|-------|
| `name` | `search_files` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `false` |
| `parallelSafe` | `true` |
| `timeoutMs` | 30,000 |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | `string` | yes | Case-insensitive substring to search for |
| `mode` | `'content' \| 'name' \| 'both'` | no | What to match (default: `'both'`) |
| `maxResults` | `number` | no | Max hits (default/capped at 100) |

**Implementation logic:**
1. Resolves base from `getRoot()`, firewall-validates via PathValidator (unless Full-Access).
2. Walks directory tree recursively via `fs.readdir()`.
3. Skips `.git*` prefixed entries, symlinks, ignored directories.
4. For `name` mode: checks if entry name contains the query.
5. For `content` mode: reads file (skipping files > 512 KiB), splits by lines, matches line-by-line. Returns `path:line: <trimmed line>` format.
6. Returns up to `maxResults` hits with "… results capped" note when truncated.

---

## 8. BrowserTools

**File:** `src/main/agent/tools/builtin/BrowserTools.ts`
**Lines:** 230
**Factory:** `createBrowserTools(browser: IBrowserController)`
**Tools produced:** 13 tools

### Purpose

Tools for the embedded, agent-controlled browser. Navigation/reads are safe; clicks/typing are destructive. Available on owner surfaces (assistant/code/telegram) only; whatsapp is excluded.

### Coordinate System

All coordinates are normalized `[0,1]` — `(0,0)` = top-left, `(1,1)` = bottom-right.

### Tool Inventory

| Tool | Destructive | Description |
|------|-------------|-------------|
| `browser_navigate` | No | Open a URL and reveal it |
| `browser_screenshot` | No | Capture page as image (vision models) |
| `browser_extract_text` | No | Read visible text (no vision needed) |
| `browser_snapshot` | No | List interactive elements as numbered map |
| `browser_click_ref` | Yes | Click element by `#ref` from snapshot |
| `browser_fill` | Yes | Type text into input/textarea by `#ref` |
| `browser_click` | Yes | Click at normalized coordinates (vision fallback) |
| `browser_type` | Yes | Type into currently focused element |
| `browser_key` | Yes | Press key/combo (e.g. "Return", "ctrl+a") |
| `browser_scroll` | No | Scroll at normalized coordinates |
| `browser_back` | No | Navigate back in history |
| `browser_reload` | No | Hard-reload bypassing cache |
| `browser_close` | No | Close the embedded browser |

**All tools:** `workspaces: ['assistant', 'code', 'telegram']`

### Implementation Details

- `browser_navigate`: Calls `browser.show(true)` then `browser.navigate(url)`. Returns resolved URL and title.
- `browser_screenshot`: Returns `dataUrl` in `images[]` array for vision models. Handles blank/loading pages gracefully.
- `browser_extract_text`: Returns readable text via `browser.extractText()`. No vision needed.
- `browser_snapshot`: Lists interactive elements as `#ref <tag> label [href]` — the reference-based interaction model that doesn't need vision.
- `browser_click_ref` / `browser_fill`: Reference-based actions preferred over coordinate-based. Handle stale refs gracefully.
- `browser_click` / `browser_type`: Coordinate-based fallbacks for vision-capable models.
- `browser_reload`: 600ms delay after reload to let page start loading, then reports fresh state.

---

## 9. DesktopTools

**File:** `src/main/agent/tools/builtin/DesktopTools.ts`
**Lines:** 338
**Factory:** `createDesktopTools(desktop: IDesktopController, deps?: DesktopToolsDeps)`
**Tools produced:** 13 tools

### Purpose

Computer-use tools (UI-TARS style). The model perceives via `desktop_screenshot` and acts via normalized-coordinate pointer/keyboard tools. Scoped to owner surfaces only (assistant/code/telegram).

### Capability Gating

Coordinate-driven pointer tools are gated on model capability:

- **`modelVision()`**: `'yes' | 'no' | 'unknown'` — vision capability of the active model.
- **`hasElementCoordinateSource()`**: Whether a non-vision element-tree source exists.

Pointer tools (`desktop_click`, `desktop_move`, `desktop_drag`, `desktop_scroll`) **fail loud** with a structured `requires_vision` error when the model has no vision AND no element-coordinate source. Non-coordinate tools are never gated.

### Control Character Stripping

`CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/g` — strips C0/C1 control characters EXCEPT tab/newline before typing, preventing embedded ESC/etc. from firing shortcuts.

### Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_TYPE_CHARS` | 2000 | Max chars per `desktop_type` call (xdotool types char-by-char) |

### Tool Inventory

| Tool | Destructive | Gated | Description |
|------|-------------|-------|-------------|
| `desktop_screenshot` | No | No | Capture screen as image |
| `desktop_click` | Yes | Yes | Click at normalized coords |
| `desktop_move` | No | Yes | Move mouse without clicking |
| `desktop_drag` | Yes | Yes | Press-hold-drag-release |
| `desktop_cursor_position` | No | No | Get current mouse position |
| `desktop_wait` | No | No | Pause (0-10000ms) for UI to settle |
| `desktop_type` | Yes | No | Type text at keyboard focus |
| `desktop_key` | Yes | No | Press key combo (xdotool syntax) |
| `desktop_scroll` | No | Yes | Scroll at normalized coords |
| `desktop_list_windows` | No | No | List open windows by title |
| `desktop_focus_window` | Yes | No | Raise and focus a window by name |
| `desktop_active_window` | No | No | Get focused window title |
| `desktop_snapshot` | No | No | List on-screen UI elements via accessibility tree |

**All tools:** `workspaces: ['assistant', 'code', 'telegram']`

### `requires_vision` Error

A structured, fail-loud error returned instead of a false "Clicked at (x,y)" success:

```typescript
{
  text: "Cannot click: the active model has no vision...",
  isError: true,
  code: 'requires_vision'
}
```

The `code` field lets the orchestrator branch on the KIND of failure without string-matching.

### `desktop_snapshot`

The non-vision analogue of `browser_snapshot`. Reads the desktop accessibility tree and returns numbered elements with roles, labels, and center coordinates. Returns a graceful "unavailable" note (never an error) when no accessibility bridge is present.

---

## 10. VoiceTools

**File:** `src/main/agent/tools/builtin/VoiceTools.ts`
**Lines:** 60
**Factory:** `createVoiceTools(bus: IEventBus)`
**Tools produced:** `say`

### Purpose

The agent's voice output channel. In voice turns, the agent's raw text reply is NOT auto-synthesized. Instead, the agent decides WHAT to voice and WHEN by calling `say(text)`.

### Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_SAY_CHARS` | 400 | Max characters per spoken line |

### Tool: `say`

| Field | Value |
|-------|-------|
| `name` | `say` |
| `workspaces` | `['assistant']` |
| `destructive` | `false` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `text` | `string` | yes | The spoken line (1-2 natural sentences) |

**Implementation logic:**
- Truncates to `MAX_SAY_CHARS` with ellipsis.
- Emits `voice:say` event to the VoiceEngine via the event bus.
- Fire-and-forget: returns immediately while the engine synthesizes/plays asynchronously.
- Hidden from non-voice turns by the Orchestrator (`voice=false → filtered out`); workspace restriction is defense-in-depth.

---

## 11. WebSearchTools

**File:** `src/main/agent/tools/builtin/WebSearchTools.ts`
**Lines:** 354
**Factory:** `createWebSearchTools(getSearch: () => SearchSettings)`
**Tools produced:** `parallel_web_search`, `web_extract`

### Purpose

Free, unlimited web search + extract tools backed by a self-hosted SearXNG instance. No API keys, no rate limits.

### Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_PARALLEL_QUERIES` | 8 | Max concurrent search queries |
| `MAX_PARALLEL_URLS` | 6 | Max concurrent URL extractions |
| `MAX_EXTRACT_CHARS` | 20,000 | Max characters per extracted page |
| `SEARCH_TIMEOUT_MS` | 20,000 | Per-search request timeout |
| `EXTRACT_TIMEOUT_MS` | 18,000 | Per-extract request timeout |

### Helper Functions

- `htmlToText(html)` — Strips scripts, styles, noscript, comments, tags, and HTML entities. Produces coarse readable text without DOM dependency.
- `searxngQuery()` — Runs a SearXNG JSON query, paging up to 4 pages until `limit` results collected. Deduplicates by URL.
- `formatHits()` — Formats search results as numbered list with title, URL, snippet, and engine attribution.
- `friendlyError()` / `extractError()` — Human-readable error messages for search/extract failures.

### SSRF Protection

Search uses `safeFetch()` with `allowHosts` restricted to the SearXNG endpoint host. Extract uses `safeFetch()` which enforces public http/https URLs only (blocks private/internal addresses).

### Tool: `parallel_web_search`

| Field | Value |
|-------|-------|
| `name` | `parallel_web_search` |
| `workspaces` | `'all'` |
| `destructive` | `false` |
| `parallelSafe` | `true` |
| `timeoutMs` | 120,000 |

**Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `queries` | `string[]` | Search queries to run in parallel (up to 8) |
| `query` | `string` | Single search query |
| `engines` | `string` | Comma-separated engine filter |
| `categories` | `string` | Category filter (general/news/images/videos/science/it) |
| `time_range` | `'day' \| 'week' \| 'month' \| 'year'` | Recency filter |
| `max_results` | `number` | Max results per query (1-30) |
| `processor` | `'lite-fast' \| 'ultra'` | Effort preset (sets default result count) |

**Implementation:**
- Deduplicates and caps queries at 8.
- Resolves `limit` from `max_results` > `processor` preset > settings default.
- Runs all queries via `Promise.allSettled()`.
- Returns per-query sections with ranked, deduplicated results.

### Tool: `web_extract`

| Field | Value |
|-------|-------|
| `name` | `web_extract` |
| `workspaces` | `'all'` |
| `destructive` | `false` |
| `parallelSafe` | `true` |
| `timeoutMs` | 90,000 |

**Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `urls` | `string[]` | URLs to extract in parallel (up to 6) |
| `url` | `string` | Single URL |
| `max_chars` | `number` | Max chars per page (default 20,000) |

**Implementation:**
- Fetches via `safeFetch()` with 4 MiB max response size.
- Detects JSON responses; otherwise strips HTML to text.
- Returns per-page sections with HTTP status and truncation markers.

---

## 12. TodoTools

**File:** `src/main/agent/tools/builtin/TodoTools.ts`
**Lines:** 83
**Factory:** `createTodoTools(bus: IEventBus)`
**Tools produced:** `write_todos`

### Purpose

The agent's live plan/checklist for the current task. The model passes the FULL list each call (overwrite semantics), marking items pending → in_progress → completed. Broadcast as a `todos` agent event so the UI renders a ticking checklist.

### Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_TODOS` | 30 | Maximum checklist items |

### Tool: `write_todos`

| Field | Value |
|-------|-------|
| `name` | `write_todos` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `false` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `todos` | `Array<{text: string, status: 'pending' \| 'in_progress' \| 'completed'}>` | yes | Full ordered checklist |

**Implementation:**
- Extracts `__workspace` and `__taskId` (injected by orchestrator).
- Normalizes items via `normalizeTodos()`: truncates to 30, coerces invalid statuses to `'pending'`.
- Emits `agent:event` with type `todos` to the event bus.
- Returns progress summary with done count and current item.

---

## 13. MessagingTools

**File:** `src/main/agent/tools/builtin/MessagingTools.ts`
**Lines:** 425
**Factory:** `createMessagingTools(wa, tg, paths, captures?)`
**Tools produced:** `whatsapp_find_contact`, `whatsapp_send_media`, `whatsapp_send_message`, `telegram_send_message`, `telegram_send_media`

### Purpose

Rich media and text messaging tools for WhatsApp and Telegram workspaces. Available inside a messaging thread (recipient = current conversation) and from the assistant workspace (recipient selected via `to` parameter).

### Interfaces

- `WhatsAppMediaSender` — `isConnected()`, `sendMedia()`, `sendMessage()`, `findContacts()`
- `TelegramMediaSender` — `isConnected()`, `sendMedia()`, `sendMessage()`, `currentChatId()`
- `MediaCaptures` — Optional server-side capture for `screen`/`browser` virtual sources

### Media Source Classification

`classifyMediaSource(source, platform)` classifies a media source:

| Source Type | Classification |
|-------------|---------------|
| `http(s):` / `data:` URLs | `remote` |
| Telegram numeric `file_id` | `remote` (Telegram only) |
| `file://` protocol | `local` (extracted pathname) |
| Everything else | `local` |

### Path Firewall

`guardMediaSource()` validates local file sources against `PathValidator` — prevents exfiltration of protected credential stores to external contacts.

### Virtual Source Resolution

`resolveMediaSource()` handles `"screen"` / `"browser"` / `"screenshot"` / `"page"` keywords by calling server-side capture providers, returning data: URLs.

### Security: WhatsApp Contact Gating

From the `whatsapp` workspace (external contact surface), virtual screen/browser captures are BLOCKED — a contact must never capture the owner's live screen to send off-device.

### Tool Inventory

| Tool | Destructive | Timeout | Description |
|------|-------------|---------|-------------|
| `whatsapp_find_contact` | No | default | Look up WhatsApp contacts by name/number |
| `whatsapp_send_media` | Yes | 120s | Send media attachment over WhatsApp |
| `whatsapp_send_message` | Yes | default | Send plain text over WhatsApp |
| `telegram_send_message` | Yes | default | Send plain text to Telegram chat |
| `telegram_send_media` | Yes | 120s | Send media attachment over Telegram |

**All tools:** `workspaces: ['assistant', 'code', 'telegram', 'whatsapp']`

### Approval Reasons

Media send tools provide context-aware approval reasons:
- For virtual captures: "Captures a browser-page capture and sends it to X on WhatsApp."
- For local files: "Sends LOCAL FILE /resolved/path off-device to X on WhatsApp." (uses firewall-resolved path, not raw).

### WhatsApp Recipient Resolution

`resolveWaRecipient()` handles three input types:
1. Already a JID (`…@s.whatsapp.net`) → use directly.
2. Contact name/phone → `wa.findContacts()` for lookup.
3. Multiple matches → error with disambiguation list (prevents wrong-recipient sends).

### Telegram Chat ID Validation

Rejects non-integer / precision-losing IDs. Large channel IDs (`-100…`) exceed `MAX_SAFE_INTEGER` and would silently round to the wrong chat.

---

## 14. SubAgentTools

**File:** `src/main/agent/tools/builtin/SubAgentTools.ts`
**Lines:** 116
**Factory:** `createSubAgentTools(subagents: ISubAgentService)`
**Tools produced:** `spawn_subagents`

### Purpose

The parent orchestrator's tool for delegating focused subtasks to parallel subagents. Each subagent runs in an isolated context with a restricted tool set and full error recovery. The aggregated result comes back as this tool's output.

### Tool: `spawn_subagents`

| Field | Value |
|-------|-------|
| `name` | `spawn_subagents` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `false` |
| `longRunning` | `true` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `agents` | `SubAgentSpec[]` | yes | Subagents to spawn (run in parallel) |

Each `SubAgentSpec`:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `role` | `string` | no | Subagent persona (e.g. "Backend Engineer") |
| `task` | `string` | yes | Concrete, self-contained task |
| `goal` | `string` | no | Higher-level goal for context |
| `constraints` | `string[]` | no | Hard constraints (max 20) |
| `context` | `string` | no | Extra context (spec/API snippet) |
| `id` | `string` | no | Stable ID for dependency edges |
| `dependsOn` | `string[]` | no | IDs of subagents that must finish first (max 8) |

**Implementation:**
1. Extracts `__taskId` and `__workspace` (injected by orchestrator).
2. Validates parent task ID exists (rejects missing to prevent collapsed budgets).
3. Normalizes specs via `normalizeSpecs()` — caps at 8 agents.
4. Calls `subagents.spawnBatch()` which handles isolation, tool filtering, and error recovery.
5. Returns aggregated summary.

### DAG Dependencies

The `dependsOn` field creates a directed acyclic graph. A dependent receives its upstreams' summaries + shared artifacts as context. This enables sequencing (e.g. analyzer dependsOn mapper) without assuming execution order.

---

## 15. OrchestrationTools

**File:** `src/main/agent/tools/builtin/OrchestrationTools.ts`
**Lines:** 77
**Factory:** `createOrchestrationTools(orchestration: IOrchestrationService)`
**Tools produced:** `run_swarm`

### Purpose

Gateway to the multi-agent Swarm orchestrator for large, cross-cutting codebase jobs. The parent agent stays in control — it decides WHEN a job is big enough to delegate (whole-codebase audit/upgrade/cross-cutting fix).

### Tool: `run_swarm`

| Field | Value |
|-------|-------|
| `name` | `run_swarm` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `false` |
| `longRunning` | `true` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `goal` | `string` | yes | Concrete objective for the codebase |
| `deep` | `boolean` | no | Run LLM mapping + analysis waves (slower, richer) |
| `fix` | `boolean` | no | Run fixing + verifying waves (implies `deep`) |
| `commit` | `boolean` | no | Commit each fix atomically (implies `fix`) |

**Implementation:**
1. Validates goal is non-empty.
2. Thread parent task ID so swarm subagents count against the same per-task spawn budget.
3. Calls `orchestration.orchestrate(goal, opts, signal, parentTaskId)`.
4. Returns consolidated report.

### Swarm Pipeline

The swarm internally handles: bootstrap → mapping → analysis → fixing → verifying → report. It spawns/manages its own subagents, file locks, contracts, and commits — all streamed live to the Swarm view.

---

## 16. AgentCommTools

**File:** `src/main/agent/tools/builtin/AgentCommTools.ts`
**Lines:** 99
**Factory:** `createAgentCommTools(comm: IAgentCommService)`
**Tools produced:** `message_agent`

### Purpose

The owner-facing edge of the agent network. Lets the assistant/code/telegram agent hand a task to a NEIGHBOUR workspace agent and get its response, without the owner leaving their current workspace.

### Relay Targets

```typescript
const RELAY_TARGETS: WorkspaceId[] = ['assistant', 'code', 'whatsapp', 'telegram']
```

### Tool: `message_agent`

| Field | Value |
|-------|-------|
| `name` | `message_agent` |
| `workspaces` | `['assistant', 'code', 'telegram']` |
| `destructive` | `true` |
| `longRunning` | `true` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `to` | `WorkspaceId` (enum) | yes | Target workspace agent |
| `message` | `string` | yes | Task/instruction for target agent |
| `conversationId` | `string` | no | WhatsApp JID or Telegram chat id |

**Implementation:**
1. Validates target is in `RELAY_TARGETS`.
2. Calls `comm.relay()` with `fromWorkspace`, `fromTaskId`, `toWorkspace`, `intent`.
3. Returns target agent's response, or error status (timeout/declined/failed).

### Security: Initiation Restriction

Only owner-trusted workspaces (assistant/code/telegram) can INITIATE relays. A WhatsApp contact's agent is a TARGET but never an initiator — preventing contacts from driving the owner's network.

### Approval Reason

```
Relays a task to the whatsapp agent (12345@s.whatsapp.net) — it may send messages or run tools on your behalf.
```

---

## 17. ArtifactTools

**File:** `src/main/agent/tools/builtin/ArtifactTools.ts`
**Lines:** 109
**Factory:** `createArtifactTools(store: ArtifactPersistence)`
**Tools produced:** `write_artifact`, `read_artifact`, `list_artifacts`

### Purpose

Shared artifact store for parent + subagents. Instead of pasting large specs/results between agents, work is written ONCE as a named artifact and referenced by name — the durable hand-off surface.

### Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_ARTIFACT_CHARS` | 200,000 | Hard cap on artifact body size |

### Tool: `write_artifact`

| Field | Value |
|-------|-------|
| `name` | `write_artifact` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `false` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | `string` | yes | Logical artifact name (e.g. "api_spec.yaml") |
| `content` | `string` | yes | Artifact body |
| `kind` | `string` | no | Kind tag: 'spec', 'plan', 'result', 'note', 'file' |

**Implementation:**
- Scope injected by runtime as `__scope`; producer as `__subAgentId` (or `'parent'`).
- Writing an existing name overwrites it and bumps its version.
- Rejects empty content (prevents blank artifacts reported as success).
- Rejects content exceeding 200K chars.

### Tool: `read_artifact`

| Field | Value |
|-------|-------|
| `name` | `read_artifact` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `false` |
| `parallelSafe` | `true` |

Returns artifact content with version header and producer attribution.

### Tool: `list_artifacts`

| Field | Value |
|-------|-------|
| `name` | `list_artifacts` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | `false` |
| `parallelSafe` | `true` |

Lists all artifacts (up to 200) with name, version, kind, and producer.

---

## 18. IdentityTools

**File:** `src/main/agent/tools/builtin/IdentityTools.ts`
**Lines:** 173
**Factory:** `createIdentityTools(identity: IIdentityService)`
**Tools produced:** `remember_contact`, `remember_owner`, `remember`, `forget`

### Purpose

Tools that let the agent persist who it's working for and who it's talking to. The conversation scope is injected by the orchestrator as `__scope`, so the model never has to know the underlying JID/chat id.

### Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_NOTE_CHARS` | 2,000 | Max characters for a durable memory note |

### Tool: `remember_contact`

| Field | Value |
|-------|-------|
| `name` | `remember_contact` |
| `workspaces` | `['whatsapp']` |
| `destructive` | `false` |

**Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `name` | `string` | The person's name |
| `callThem` | `string` | What they want to be called |
| `relation` | `string` | Their relationship to the owner |
| `notes` | `string` | Anything else worth remembering |

**Security:** WhatsApp-only — the external contact surface. Telegram is the owner's own channel.

### Tool: `remember_owner`

| Field | Value |
|-------|-------|
| `name` | `remember_owner` |
| `workspaces` | `['assistant', 'code', 'telegram']` |
| `destructive` | `false` |

**Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `name` | `string` | Owner's name |
| `callMe` | `string` | What owner wants to be called |
| `about` | `string` | Lasting fact or preference about owner |

**Security:** Owner surfaces only. Excludes whatsapp — an untrusted contact must not overwrite who the assistant thinks it works for (spoofing).

### Tool: `remember`

| Field | Value |
|-------|-------|
| `name` | `remember` |
| `workspaces` | `'all'` |
| `destructive` | `true` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `note` | `string` | yes | Information to remember |
| `label` | `string` | no | Short tag (e.g. 'command', 'secret', 'preference') |
| `scopeToThisChat` | `boolean` | no | Remember only for current conversation |

**Implementation:**
- Cap: 2,000 chars per note (prevents memory poisoning via unbounded context bloat).
- **Scope enforcement:** WhatsApp contacts are FORCED to conversation scope — cannot write global memories. Owner surfaces honor `scopeToThisChat`.

**Security:** Destructive because durable memories are pinned into EVERY future system prompt via `identity.contextFor()`. A prompt-injected model could otherwise call this to silently persist malicious instructions.

### Tool: `forget`

| Field | Value |
|-------|-------|
| `name` | `forget` |
| `workspaces` | `['assistant', 'code', 'telegram']` |
| `destructive` | `true` |

Deletes a previously remembered item. Owner surfaces only — WhatsApp contacts cannot wipe the owner's data.

---

## 19. KnowledgeTools

**File:** `src/main/agent/tools/builtin/KnowledgeTools.ts`
**Lines:** 165
**Factory:** `createKnowledgeTools(knowledge: IKnowledgeService)`
**Tools produced:** `search_knowledge`, `knowledge_neighbors`

### Purpose

Agent-callable knowledge-graph query tools. The graph is otherwise PUSH-only (`KnowledgeService.contextFor` pins a lexically-ranked slice into the system prompt every turn, bounded to ~800 tokens / 24 nodes). These tools close the gap: `search_knowledge` finds nodes by query; `knowledge_neighbors` expands one node's immediate relations.

### Privacy Rules

- Owner surfaces (assistant/code/telegram) may read owner-private nodes.
- The whatsapp contact surface never sees owner-private nodes.
- Secret-flagged nodes are always excluded.

### Helper Functions

- `isSensitive(n)` — checks `n.props?.sensitive === true`.
- `allowsPrivate(input)` — checks workspace from `__workspace` or `__scope`.
- `renderNode(n)` — compact `[type] name — summary` (summary clipped at 200 chars).
- `humanizeRel(rel)` — converts `WORKS_ON` → "works on".

### Tool: `search_knowledge`

| Field | Value |
|-------|-------|
| `name` | `search_knowledge` |
| `workspaces` | `'all'` |
| `destructive` | `false` |
| `parallelSafe` | `true` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | `string` | yes | What to recall |
| `type` | `string` | no | Filter to one kind: person/project/decision/fact/topic/organization/file/tool/url/event |
| `limit` | `number` | no | Max results (default 8, max 20) |

**Implementation:**
- Over-fetches 3x to account for post-filtering (privacy + secrets).
- Filters out owner-private nodes (when not on owner surfaces) and sensitive nodes.
- Returns top matches with type, name, summary, and id.

### Tool: `knowledge_neighbors`

| Field | Value |
|-------|-------|
| `name` | `knowledge_neighbors` |
| `workspaces` | `'all'` |
| `destructive` | `false` |
| `parallelSafe` | `true` |

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | `string` | yes | Node id from `search_knowledge` |

**Implementation:**
- Fetches node detail with neighbors and edges.
- Gates node itself (contact thread must not read owner-private node by direct id).
- Filters neighbors by privacy and sensitivity.
- Sorts edges by weight (strongest relationships first).
- Renders as `→ works on · [type] name (id: …)` for outgoing, `←` for incoming.
- Caps at 40 relationship rows.

---

## 20. MCP Integration (McpService)

**File:** `src/main/agent/mcp/McpService.ts`
**Lines:** 564
**Class:** `McpService implements IMcpService`

### Purpose

Live MCP client manager. Spawns/connects MCP servers (stdio or remote Streamable HTTP), lists their tools, and registers each into the ToolRegistry namespaced `mcp__<id>__<tool>` so the agent can call them like any builtin.

### Constructor

```typescript
constructor(
  private readonly tools: ToolRegistry,
  private readonly bus: IEventBus
)
```

### Hardening Constants

| Constant | Value | Purpose |
|----------|-------|---------|
| `MAX_SERVERS` | 20 | Maximum concurrent MCP server connections |
| `MAX_TOOLS_PER_SERVER` | 100 | Maximum tools per server |
| `MAX_RESULT_TEXT_BYTES` | 1 MiB | Max text in tool result |
| `MAX_RESULT_IMAGE_BYTES` | 5 MiB | Max image data per image |
| `MAX_RESULT_IMAGES` | 10 | Max images in single result |
| `SERVER_RATE_LIMIT` | 120 | Per-server calls per minute |
| `SERVER_RATE_WINDOW_MS` | 60,000 | Per-server rate window |
| `GLOBAL_RATE_LIMIT` | 600 | Global calls per minute (all servers) |
| `GLOBAL_RATE_WINDOW_MS` | 60,000 | Global rate window |
| `MAX_SCHEMA_BYTES` | 64 KiB | Max serialized inputSchema from server |
| `CONNECT_TIMEOUT_MS` | 30,000 | Connection timeout |
| `TOOL_CALL_TIMEOUT_MS` | 60,000 | Per-tool-call timeout |
| `MAX_SCHEMA_DEPTH` | 8 | Max recursion in schema sanitization |
| `MAX_SCHEMA_TEXT_LEN` | 1024 | Max free-text in schema strings |
| `MAX_SCHEMA_ARRAY_ITEMS` | 100 | Max enum/subschema array entries |
| `MAX_SCHEMA_PROPS` | 200 | Max object properties per schema node |

### SDK Loading

```typescript
function loadSdk(): { Client: any; Stdio: any; Http: any }
```

Loads MCP SDK via `createRequire()` (CJS build at runtime). Handles dual CJS/ESM shipping. Tries to load `StreamableHTTPClientTransport` — returns `null` if unavailable.

### Namespace Prefixing

```typescript
function nsPrefix(id: string): string {
  return `mcp__${id.replace(/[^a-zA-Z0-9_-]/g, '_')}__`
}
```

Sanitizes dots in server IDs (e.g. `mcp.github` → `mcp_github`) to comply with provider function-call name regex `^[a-zA-Z0-9_-]{1,64}$`.

### Schema Sanitization

`sanitizeSchemaNode()` recursively walks server-supplied JSON Schema:
- Only forwards `ALLOWED_SCHEMA_KEYS` (type, properties, required, items, enum, etc.).
- Drops `$comment`, `$ref`, `$schema`, `$id`, `examples`, `deprecated`, vendor `x-*` keys.
- Bounds recursion to `MAX_SCHEMA_DEPTH` (8).
- Truncates free-text to 1024 chars.
- Caps arrays and property maps.

`sanitizeInputSchema()` wraps the recursive sanitizer, enforcing type `'object'` + plain `properties` map, falling back to `{ type: 'object', properties: {} }` for malformed schemas.

### `connect(id, name, spec)` Flow

1. **Server count cap:** Rejects if > 20 servers and id is new.
2. Disconnects any prior connection for this id.
3. Creates `Live` record with `status: 'connecting'`.
4. **Identity check:** `isCurrent()` verifies this record is still the live one after every `await` (handles race with disconnect).
5. **Transport setup:**
   - **Remote (URL):** Requires HTTPS. Runs `assertPublicHost()` for SSRF prevention (DNS-resolving firewall, not literal-string check).
   - **Stdio (command):** Validates via `McpCommandValidator` (rejects `NODE_OPTIONS`, `PYTHONSTARTUP`, `LD_PRELOAD`, etc.). Scrubs secrets from base env, then applies user-configured env.
6. Creates MCP `Client` with identity `codexa/1.0.0`.
7. Connects with 30s timeout.
8. Lists tools with 30s timeout.
9. **Tool registration:**
   - Caps at 100 tools per server.
   - Sanitizes tool names (replaces non-alphanumeric with `_`).
   - Creates `Tool` objects via `makeTool()`.
   - Registers into `ToolRegistry`.
10. **Lifecycle hooks:** `onclose`/`onerror` flip status to error and drop tools from registry.

### `makeTool()` — MCP Tool Factory

Creates a `Tool` object for each MCP server tool:

| Field | Value |
|-------|-------|
| `name` | `mcp__<id>__<safeName>` (capped at 64 chars) |
| `description` | `[MCP: <serverName>] <description>` |
| `workspaces` | `['assistant', 'code', 'telegram', 'whatsapp']` |
| `destructive` | Derived from annotations: `readOnlyHint === true → false`; `destructiveHint === false → false`; else `true` (fail-closed) |
| `timeoutMs` | 60,000 (aligns with MCP client timeout) |
| `inputSchema` | Sanitized via `sanitizeInputSchema()` |

**Run logic:**
1. Checks global rate limit, then per-server rate limit.
2. Strips `__`-prefixed injected scope fields from input.
3. Calls `client.callTool()` with original `def.name` (not the namespaced name).
4. Maps result via `mapMcpResult()`.

### Rate Limiting

- **Per-server:** 120 calls per 60-second sliding window.
- **Global:** 600 calls per 60-second sliding window (prevents flood spread thinly across many servers).

### `mapMcpResult()` — Result Mapping

Maps MCP `CallToolResult` content array:
- `text` parts → concatenated, capped at 1 MiB per part and total.
- `image` parts → converted to `data:` URLs, capped at 10 images and 5 MiB each.
- `resource` parts → text extracted and capped.

### `disconnect(id)` Flow

1. Unregisters all tools by prefix.
2. Closes client (best-effort).
3. Removes from servers map.
4. Emits `marketplace:changed`.

---

## 21. Sub-Agent Model Selection

**File:** `src/main/agent/subAgentModelSelect.ts`
**Lines:** 151
**Function:** `selectSubAgentModel()`

### Purpose

Pure, deterministic pick of the model tier a spawned subagent runs on. An explicit `provider.subAgentModel` override wins verbatim; otherwise the tier is derived from the provider registry.

### Input Interface

```typescript
export interface SubAgentModelSelectInput extends SubAgentModelContext {
  override?: string          // explicit provider.subAgentModel
  models: ModelInfo[]        // snapshot of known models
}
```

### Heuristic Dimensions

1. **Task type** — Read/summarize roles prefer cheaper/smaller-context models; edit/build roles prefer stronger/larger ones.
2. **Capability** — `requiresVision` restricts pool to `vision === true`.
3. **Context size** — Large task/context body biases toward more headroom.

### Classification Keywords

**READ_HINTS** (prefer cheaper/smaller):
```
mapper, analyz, analys, review, research, summar, inspect, audit, explor, scan, triage, classif, read
```

**BUILD_HINTS** (prefer stronger/larger):
```
fixer, engineer, builder, build, implement, develop, refactor, writer, author, architect, migrat, coder
```

**VISION_HINTS** (require vision model):
```
screenshot, screen shot, visual, photo, picture, diagram, ocr, see the screen, look at the screen, on-screen, ui mockup, design mockup
```

### `selectSubAgentModel()` Algorithm

1. If `override` is non-empty → return it verbatim.
2. If `models` is empty → return `undefined` (caller uses main model).
3. If `requiresVision` → filter pool to `vision === true`. If nothing qualifies → return `undefined`.
4. Classify subtask via `biasFor()`:
   - If `task.length + context.length >= 2000` → `'large'`.
   - Check BUILD_HINTS first (ambiguous errs toward stronger model).
   - Then READ_HINTS.
   - Unclassifiable → default to `'small'`.
5. `pickByContext()`: Sort models by `contextLength` ascending. Pick first (smallest) or last (largest) based on bias. Ties break by `id` for determinism.

### `inferRequiresVision()`

Checks if a subtask text contains any vision hint keywords. Used by the composition-root wiring to derive `requiresVision` for `selectSubAgentModel()`. Conservative — a miss just means "no vision requirement".

---

## 22. Tool Categories & Workspace Visibility Matrix

### Category Organization

| Category | Tools | Factory |
|----------|-------|---------|
| **File I/O** | `read_file`, `write_file`, `edit_file`, `list_dir` | `FileTools.ts` |
| **Shell** | `run_command` | `ShellTools.ts` |
| **Search** | `search_files` | `SearchTools.ts` |
| **Browser** | `browser_navigate`, `browser_screenshot`, `browser_extract_text`, `browser_snapshot`, `browser_click_ref`, `browser_fill`, `browser_click`, `browser_type`, `browser_key`, `browser_scroll`, `browser_back`, `browser_reload`, `browser_close` | `BrowserTools.ts` |
| **Desktop** | `desktop_screenshot`, `desktop_click`, `desktop_move`, `desktop_drag`, `desktop_cursor_position`, `desktop_wait`, `desktop_type`, `desktop_key`, `desktop_scroll`, `desktop_list_windows`, `desktop_focus_window`, `desktop_active_window`, `desktop_snapshot` | `DesktopTools.ts` |
| **Voice** | `say` | `VoiceTools.ts` |
| **Web Search** | `parallel_web_search`, `web_extract` | `WebSearchTools.ts` |
| **Task Planning** | `write_todos` | `TodoTools.ts` |
| **Messaging** | `whatsapp_find_contact`, `whatsapp_send_media`, `whatsapp_send_message`, `telegram_send_message`, `telegram_send_media` | `MessagingTools.ts` |
| **Sub-Agents** | `spawn_subagents` | `SubAgentTools.ts` |
| **Swarm** | `run_swarm` | `OrchestrationTools.ts` |
| **Agent Network** | `message_agent` | `AgentCommTools.ts` |
| **Artifacts** | `write_artifact`, `read_artifact`, `list_artifacts` | `ArtifactTools.ts` |
| **Identity** | `remember_contact`, `remember_owner`, `remember`, `forget` | `IdentityTools.ts` |
| **Knowledge** | `search_knowledge`, `knowledge_neighbors` | `KnowledgeTools.ts` |

### Workspace Visibility Matrix

| Tool | assistant | code | telegram | whatsapp |
|------|:---------:|:----:|:--------:|:--------:|
| `read_file` | ✓ | ✓ | ✓ | ✓ |
| `write_file` | ✓ | ✓ | ✓ | ✓ |
| `edit_file` | ✓ | ✓ | ✓ | ✓ |
| `list_dir` | ✓ | ✓ | ✓ | ✓ |
| `run_command` | ✓ | ✓ | ✓ | ✓ |
| `search_files` | ✓ | ✓ | ✓ | ✓ |
| `browser_*` (13) | ✓ | ✓ | ✓ | ✗ |
| `desktop_*` (13) | ✓ | ✓ | ✓ | ✗ |
| `say` | ✓ | — | — | — |
| `parallel_web_search` | ✓ | ✓ | ✓ | ✓ |
| `web_extract` | ✓ | ✓ | ✓ | ✓ |
| `write_todos` | ✓ | ✓ | ✓ | ✓ |
| `whatsapp_find_contact` | ✓ | ✓ | ✓ | ✓ |
| `whatsapp_send_media` | ✓ | ✓ | ✓ | ✓ |
| `whatsapp_send_message` | ✓ | ✓ | ✓ | ✓ |
| `telegram_send_message` | ✓ | ✓ | ✓ | ✓ |
| `telegram_send_media` | ✓ | ✓ | ✓ | ✓ |
| `spawn_subagents` | ✓ | ✓ | ✓ | ✓ |
| `run_swarm` | ✓ | ✓ | ✓ | ✓ |
| `message_agent` | ✓ | ✓ | ✓ | ✗ |
| `write_artifact` | ✓ | ✓ | ✓ | ✓ |
| `read_artifact` | ✓ | ✓ | ✓ | ✓ |
| `list_artifacts` | ✓ | ✓ | ✓ | ✓ |
| `remember_contact` | ✗ | ✗ | ✗ | ✓ |
| `remember_owner` | ✓ | ✓ | ✓ | ✗ |
| `remember` | ✓ | ✓ | ✓ | ✓ |
| `forget` | ✓ | ✓ | ✓ | ✗ |
| `search_knowledge` | ✓ | ✓ | ✓ | ✓ |
| `knowledge_neighbors` | ✓ | ✓ | ✓ | ✓ |
| `mcp__*` | ✓ | ✓ | ✓ | ✓ |

---

## 23. Security Considerations

### Workspace Isolation

- Each tool declares its `workspaces` — the registry's `visibleIn()` enforces per-tool visibility.
- WhatsApp (external contact) is excluded from ALL device-control tools (browser, desktop).
- `remember_owner` / `forget` are owner-surface only — contacts cannot overwrite identity or wipe memories.

### Path Validation (FileTools, SearchTools)

1. **Lexical jail** — resolves path against `getRoot()`, rejects `..`/absolute escapes.
2. **PathValidator firewall** — realpath-resolves to defeat symlink escapes; enforces protected-path blocklist (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/codexa`).
3. **Full-Access mode** — owner opt-in via composer toggle; lifts both layers.

### Shell Security (ShellTools)

- **Credential deny-scan** — regex blocks commands referencing `.ssh`, `.aws`, `.gnupg`, `/etc/shadow`, etc.
- **Environment scrubbing** — `scrubSecretEnv()` removes API keys, tokens, cloud creds from child process environment.
- **Process group isolation** — `detached: true` spawns in own process group for tree-wide kill on timeout/abort.
- **Graceful teardown** — SIGTERM → 2s grace → SIGKILL.

### Web Security (WebSearchTools, WebExtract)

- **SSRF protection** — `safeFetch()` blocks private/internal addresses; DNS-resolving firewall prevents DNS rebinding.
- **SearXNG host allowlist** — search queries only reach the configured SearXNG endpoint.
- **Response size caps** — 4 MiB max response body for extracts.

### MCP Security (McpService)

- **Schema sanitization** — drops non-standard JSON Schema keys to prevent prompt injection.
- **Tool name sanitization** — replaces dots/non-alphanumerics for provider compliance.
- **Fail-closed destructiveness** — MCP tools are destructive by default unless `readOnlyHint === true`.
- **Environment scrubbing** — stdio child processes get scrubbed env.
- **Command validation** — `McpCommandValidator` blocks `NODE_OPTIONS`, `PYTHONSTARTUP`, `LD_PRELOAD`.
- **SSRF for remote MCP** — `assertPublicHost()` blocks private/internal URLs.
- **Rate limiting** — per-server (120/min) and global (600/min).
- **Server count cap** — max 20 concurrent connections.
- **Tool count cap** — max 100 tools per server.
- **Result size caps** — 1 MiB text, 5 MiB per image, 10 images max.

### Memory Poisoning Prevention (IdentityTools)

- **Scope enforcement** — WhatsApp contacts forced to conversation scope; cannot write global memories.
- **Size cap** — 2,000 chars per durable memory note.
- **Approval gating** — `remember` is destructive (memories pinned into every future prompt).

### Messaging Security (MessagingTools)

- **Path firewall for media** — local file sources validated via PathValidator before sending.
- **Screen capture gating** — WhatsApp workspace cannot capture owner's screen/browser.
- **Recipient validation** — WhatsApp: disambiguation required on multiple matches. Telegram: integer-only chat IDs, `MAX_SAFE_INTEGER` check.
- **TOCTOU prevention** — bridge receives firewall-resolved path, not raw user input.

### Approval System

Destructive tools provide `approvalReason()` callbacks that generate context-aware prompts:
- File writes: standard approval.
- Media sends: "Sends LOCAL FILE /path off-device to X on WhatsApp."
- Agent relays: "Relays a task to the whatsapp agent — it may send messages or run tools on your behalf."
- Memory writes: approval-gated because durable memories are pinned into every future system prompt.

### Timeout Architecture

- **Registry default:** 30 seconds.
- **Per-tool override:** `timeoutMs` field (e.g. web search: 120s, web extract: 90s, messaging: 120s).
- **Long-running exemption:** `longRunning: true` bypasses the timeout wrapper (used by `run_command`, `spawn_subagents`, `run_swarm`, `message_agent`).
- **MCP tools:** 60 seconds (aligns with `TOOL_CALL_TIMEOUT_MS`).

### Abort Propagation

All tools receive an `AbortSignal`. The registry links child abort controllers to the parent signal. `longRunning` tools still receive abort — only the timeout wrapper is bypassed. Process trees (shell) are killed via process-group signals.

---

*End of documentary.*
</task_result>
</task>
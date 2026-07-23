<task id="ses_0896f5627ffeAqwdCaim3U7dRA" state="completed">
<task_result>
Now I have all the source material. Here is the comprehensive documentary:

---

# Electron Main Process — Architecture Documentary

## Table of Contents

1. [Entry Point: `src/main/index.ts`](#1-entry-point-srcmaints)
2. [Contracts: `src/main/contracts.ts`](#2-contracts-srcmaincontractsts)
3. [DI Container: `src/main/di/Container.ts`](#3-di-container-srcmaindicontainerts)
4. [Main Window: `src/main/windows/mainWindow.ts`](#4-main-window-srcmainwindowsmainwindowts)
5. [Island Window: `src/main/windows/islandWindow.ts`](#5-island-window-srcmainwindowsislandwindowts)
6. [Security Lockdown: `src/main/windows/lockdown.ts`](#6-security-lockdown-srcmainwindowslockdownts)
7. [Backend Composition Root: `src/main/backend/createBackend.ts`](#7-backend-composition-root-srcmainbackendcreatebackendts)
8. [IPC Registry: `src/main/backend/ipc.ts`](#8-ipc-registry-srcmainbackendipcts)
9. [Artifact Store: `src/main/backend/artifactStore.ts`](#9-artifact-store-srcmainbackendartifactstorets)
10. [Cross-File Dependency Graph](#10-cross-file-dependency-graph)
11. [Startup Lifecycle Timeline](#11-startup-lifecycle-timeline)

---

## 1. Entry Point: `src/main/index.ts`

**File:** `src/main/index.ts` — 236 lines  
**Purpose:** The Electron main process entry point. Initializes logging, enforces single-instance, sets up global crash handlers, configures media permissions, creates windows via the backend composition root, and manages the quit/teardown lifecycle.

### 1.1 Imports

| Import | Source | Purpose |
|--------|--------|---------|
| `./core/processWarnings` | local (side-effect) | Installed BEFORE any dependency loads to filter out the unactionable punycode deprecation warning via `process.emitWarning` override |
| `app, BrowserWindow, ipcMain, session` | `electron` | Core Electron APIs — app lifecycle, window management, IPC, session permissions |
| `createLogger` | `@shared/logger` | Logger factory for structured logging |
| `pathToFileURL` | `node:url` | Converts a file path to a `file://` URL for sender trust validation |
| `join` | `node:path` | Path joining for preload/renderer entry paths |
| `initFileLogging, disposeFileLogging` | `./core/fileLogger` | Persists logs to `~/.config/codexa/logs/codexa.log` |
| `configureTrustedSenderEntries` | `./security/IpcSenderGuard` | Pins the exact renderer entry URLs that IPC messages must originate from |
| `createBackend, BackendContext` | `./backend/createBackend` | The single composition root — constructs and wires all services |
| `reportError` | `./core/ErrorReporter` | Unified error reporting through the bus for UI toast surfacing |

### 1.2 Module-Level Initialization (Lines 15–79)

**File Logging (line 15–18):**  
`initFileLogging()` is called immediately on load. Returns the path to the log file (or null). The logger (`createLogger('main')`) logs the path.

**Global Crash Backstop (lines 26–49):**  
Function `reportUncaught(code: string, err: unknown): void` — a hoisted declaration that routes uncaught errors through `reportError` onto the event bus. The bus reference (`ctx?.bus`) is resolved at call time (null until boot completes). Guarded with a try/catch — a crash handler must never itself throw.

Two process-level listeners:
- `process.on('uncaughtException', ...)` — logs the error, reports via `reportUncaught('process.uncaught_exception', err)`
- `process.on('unhandledRejection', ...)` — logs the reason, reports via `reportUncaught('process.unhandled_rejection', reason)`

**App Name (line 51):**  
`app.setName('Codexa')` — sets the application name for macOS dock, notifications, etc.

**Trusted Sender Entries (lines 56–61):**  
Production only (`!process.env.ELECTRON_RENDERER_URL`). Pins two exact `file://` URLs:
1. `../renderer/index.html` (main workspace)
2. `../renderer/island.html` (island pill)

These are the ONLY origins from which IPC invoke calls are accepted. Any other local file is rejected.

**Autoplay Policy (line 69):**  
`app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')` — The island window plays TTS audio via `<audio>` in `showInactive()` (no user gesture). Without this, Chromium blocks `play()`. Set BEFORE `app-ready`.

**Single Instance Lock (lines 75–79):**  
`app.requestSingleInstanceLock()` — Enforces a single running instance. Two instances would share the WhatsApp auth session, SQLite DB, and microphone, causing endless connect/disconnect flapping. A second launch just focuses the existing window. If lock acquisition fails, `app.quit()` is called immediately.

### 1.3 State Variables

| Variable | Type | Purpose |
|----------|------|---------|
| `ctx` | `BackendContext \| null` | The backend context (container, windows, config, bus). Null until boot completes. |
| `booting` | `Promise<void> \| null` | Deduplicates concurrent boot calls — only one boot runs at a time. |
| `quitting` | `boolean` (line 199) | Guards against re-entrant `before-quit` handling. |

### 1.4 `boot()` Function (Lines 84–110)

```ts
async function boot(): Promise<void>
```

- **Deduplication:** Returns immediately if `ctx` is already set, or if `booting` is in-flight.
- **Backend creation:** Calls `await createBackend()` which constructs and wires ALL services.
- **Main window close handler:** `ctx.mainWindow.on('closed', () => { if (!quitting) app.quit() })` — Closing the main window quits the entire app. This is critical because the island window (always-on-top) would otherwise keep the process alive after the main window closes, orphaning spawned workers (voice/MCP/PTY) that hold the microphone.
- **Error handling:** On failure, logs and rethrows. The `finally` block clears `booting`.

### 1.5 `app.whenReady()` Handler (Lines 112–179)

Runs after Electron is initialized.

**Second-instance handler (lines 115–123):**  
Focuses/restores the existing window when a second instance attempts to launch.

**Media Permission Handler (lines 127–160):**  
Restricts microphone access to ONLY the app's own windows. The `isAppWindow(url)` helper:
- Production: checks if the URL includes `island.html` or `index.html`
- Dev: matches the exact Vite dev-server origin (not any `localhost` page)

Two session-level handlers:
- `setPermissionRequestHandler` — grants `media` only if the requesting window is an app window
- `setPermissionCheckHandler` — same logic for synchronous permission checks

**Boot failure (lines 166–169):**  
`void boot().catch(...)` — If boot fails, calls `app.exit(1)` to release the single-instance lock so a retry can start clean.

**activate handler (lines 171–178):**  
macOS dock re-activation. If no windows exist, calls `boot()`.

### 1.6 `window-all-closed` Handler (Lines 181–183)

Standard Electron pattern: quits on all platforms except macOS (where the app stays alive in the dock).

### 1.7 POSIX Signal Teardown (Lines 192–197)

Intercepts `SIGINT`, `SIGTERM`, `SIGHUP` and routes them through `app.quit()`. Without this, a SIGINT (dev Ctrl-C) or SIGTERM would kill the parent WITHOUT teardown, orphaning voice/MCP/PTY child processes.

### 1.8 `before-quit` Handler (Lines 199–236)

The most critical lifecycle handler:

1. **Guard:** `if (quitting) return` — prevents re-entrant handling
2. **Prevent default:** `e.preventDefault()` — defers the quit so teardown can complete
3. **Remove all IPC listeners:** `ipcMain.removeAllListeners()` — prevents new invokes during teardown
4. **Async teardown (lines 208–235):**
   - Calls `ctx.container.dispose()` with a 5-second timeout (raced against a `setTimeout`) so a stuck disposer (hung PTY, stuck socket) can't wedge the app
   - Disposes file logging
   - **Unconditional exit:** `app.exit(0)` in `finally` — guarantees the process exits even if `disposeFileLogging()` throws

---

## 2. Contracts: `src/main/contracts.ts`

**File:** `src/main/contracts.ts` — 1222 lines  
**Purpose:** The integration spine — defines every service interface and the container key registry. Domain folders depend on THESE INTERFACES, never on each other's concrete classes. This is what makes parallel domain implementation safe.

### 2.1 Container Keys (`KEYS` constant, lines 59–104)

A frozen `const` object mapping logical service names to typed string keys:

| Key | String Value | Category |
|-----|-------------|----------|
| `config` | `core.config` | Core |
| `eventBus` | `core.eventBus` | Core |
| `lifecycle` | `core.lifecycle` | Core |
| `fanout` | `core.fanout` | Core |
| `channelHealth` | `core.channelHealth` | Core |
| `database` | `core.database` | Core |
| `security` | `security.gateway` | Security |
| `pathValidator` | `security.pathValidator` | Security |
| `access` | `security.access-mode` | Security |
| `toolRegistry` | `agent.toolRegistry` | Agent |
| `orchestrator` | `agent.orchestrator` | Agent |
| `subAgents` | `agent.subAgents` | Agent |
| `orchestration` | `agent.orchestration` | Agent |
| `artifacts` | `agent.artifacts` | Agent |
| `provider` | `agent.provider` | Agent |
| `mcp` | `agent.mcp` | Agent |
| `memory` | `memory.service` | Memory |
| `embedding` | `agent.embedding` | Agent |
| `retrieval` | `memory.retrieval` | Memory |
| `identity` | `identity.service` | Identity |
| `chat` | `chat.service` | Chat |
| `approval` | `chat.approval` | Chat |
| `session` | `chat.session` | Chat |
| `episodes` | `memory.episodes` | Memory |
| `workspace` | `workspace.service` | Workspace |
| `projectRoot` | `workspace.root` | Workspace |
| `searchEngine` | `search.engine` | Search |
| `island` | `island.controller` | Island |
| `voice` | `voice.engine` | Voice |
| `desktop` | `system.desktop` | System |
| `browser` | `system.browser` | Browser |
| `file` | `services.file` | Services |
| `terminal` | `services.terminal` | Services |
| `telegram` | `services.telegram` | Messaging |
| `whatsapp` | `services.whatsapp` | Messaging |
| `knowledge` | `knowledge.service` | Knowledge |
| `marketplace` | `agent.marketplace` | Agent |
| `appIndexer` | `system.appIndexer` | System |
| `agentComm` | `agent.comm` | Agent |
| `windowMain` | `windows.main` | Windows |
| `windowIsland` | `windows.island` | Windows |

### 2.2 Interface Summary

The file defines **30+ interfaces** organized by domain:

**Core:**
- `IConfigService` — get/redacted/save/lastChange for Settings
- `IEventBus` — emit/on/removeAllListeners (generic typed event bus)
- `ILifecycleManager` — phase-based boot hooks (pre-init/init/post-init)
- `IDatabaseService` — path + close()

**Provider:**
- `ProviderStreamEvent` — discriminated union: text | reasoning | tool_use | tool_input | stop | usage | error | notice
- `ProviderUsage` — inputTokens, outputTokens, costUsd?, model?, latencyMs?, cachedTokens?, reasoningTokens?
- `ProviderCallOptions` — per-call model/reasoningEffort overrides
- `IProviderService` — listModels, modelVision, contextWindowFor, stream (AsyncIterable)

**Agent/Tools:**
- `ToolResult` — text, images?, isError?, code?
- `IToolRegistry` — listFor, execute, has
- `RunOptions` — taskId, workspace, prompt, signal, memoryKey?, voice?, island?, ephemeralPrompt?
- `IOrchestrator` — run(RunOptions)
- `SubAgentSpec` — id?, role, task, goal?, constraints?, context?, dependsOn?
- `SubAgentRunResult` — id, status, summary, filesTouched, error?
- `ISubAgentService` — spawnBatch, spawnBatchDetailed, prompt
- `IOrchestrationService` — start, orchestrate, cancel, state, clear

**MCP:**
- `McpConnectSpec` — command?, args?, env?, url?
- `McpServerStatus` — status, error?, toolCount
- `IMcpService` — list, connect, disconnect, disconnectAll, serverStatus

**Marketplace:**
- `MarketplaceRecord` — persisted installed record
- `IMarketplaceService` — catalog, install, addMcpServer, uninstall, setEnabled, browseSkills, installSkill, skillContextFor, initEnabled

**Memory:**
- `IMemoryService` — remember, recall, digest, clear, reset, compactToTokenBudget

**Semantic Retrieval (RAG):**
- `IEmbeddingService` — available(), embed()
- `IRetrievalService` — enabled, index, retrieve
- `RetrievalRecord` — id, scope, role?, text, vector (Float32Array), createdAt

**Identity:**
- `IIdentityService` — getOwner, setOwner, getProfile, updateProfile, getSummary, saveSummary, addMemory, listMemories, forgetMemory, contextFor

**Chat/Approval/Session:**
- `IChatService` — start, cancel, cancelWorkspace, clearSessionMemory, resetConversation, openVoiceSession
- `IApprovalService` — request, respond
- `ISessionService` — list, listState, activitySnapshot, restoreActiveSessions, latestForWorkspace, sessionForConversation, bindConversation, messages, create, ensure, bindTask, sessionForTask, append, appendForTask, restore, deleteSession, clearTranscript, usageTotal, usageForSession, lastTurnUsage, usageStats
- `IAgentCommService` — relay, recent

**Persistence Seams** (interface-only, implemented by SQLite adapters):
- `SessionPersistence`, `ArtifactPersistence`, `SubAgentPersistence`, `RetrievalPersistence`, `MarketplacePersistence`, `KnowledgePersistence`, `EpisodePersistence`, `WhatsAppPersistence`

**Workspace/Island:**
- `IWorkspaceService` — active(), switch(), onBeforeSwitch?
- `IIslandController` — setMode, setState, state

**Voice:**
- `IVoiceEngine` — start, stop, ingestAudio, ingestInterim, bargeIn, enterIslandMode, onPlaybackIdle, state, listVoices, catalog, preview

**Messaging:**
- `ITelegramService` — start, stop, reconfigure
- `IWhatsAppService` — start, stop, reconfigure, connect, disconnect, state, contacts, messages, setPaused, setAutoReply

**Knowledge Graph:**
- `IKnowledgeService` — graph, node, search, reindex, reindexBehind, contextFor
- `KgNodeDraft`, `KgEdgeDraft`, `KgSourceDraft`, `KgExtractState` — extraction types

**Episodic Memory:**
- `IEpisodeService` — record, recent, experienceFor, dispose
- `EpisodeDraft` — task material for recording

**Desktop/Browser:**
- `IDesktopController` — screenshot, click, move, drag, mouseDown/Up, cursorPosition, type, key, scroll, wait, listWindows, focusWindow, activeWindow, elementSourceAvailable, elementTree
- `IBrowserController` — navigate, setBounds, show, goBack/Forward, reload, click, type, key, scroll, screenshot, extractText, snapshot, clickRef, fillRef, inspectAt, state

**Files/Terminal:**
- `IFileService` — read, write, tree
- `ITerminalService` — create, input, resize, kill, killAll

**App Indexer:**
- `IAppIndexer` — refresh, list

---

## 3. DI Container: `src/main/di/Container.ts`

**File:** `src/main/di/Container.ts` — 63 lines  
**Purpose:** A tiny string-keyed service container with LIFO disposal. Services are registered as already-constructed singletons. No lazy factories, no reflection. `resolve` throws on missing keys so wiring mistakes fail loud at boot.

### 3.1 Type

```ts
type Disposer = () => void | Promise<void>
```

### 3.2 Class: `Container`

**Private fields:**
- `services: Map<string, unknown>` — the service registry
- `disposers: { key: string; fn: Disposer }[]` — ordered list of cleanup functions
- `disposed: boolean` — prevents double-dispose

**Methods:**

| Method | Signature | Behavior |
|--------|-----------|----------|
| `register<T>` | `(key: string, value: T): T` | Stores the value. Warns (does not throw) on duplicate key — last writer wins. Returns the value for chaining. |
| `resolve<T>` | `(key: string): T` | Returns the service or throws `Error("Container: no service registered for '${key}'")`. |
| `resolveOptional<T>` | `(key: string): T \| null` | Returns the service or null. Never throws. |
| `has` | `(key: string): boolean` | Check existence. |
| `registerDisposable` | `(key: string, fn: Disposer): void` | Appends to the disposer list. |
| `dispose` | `async (): Promise<void>` | Runs disposers in **reverse registration order** (LIFO). Each disposer is individually try/caught so one failure doesn't block others. Then clears the services map. Idempotent (checks `disposed` flag). |

**Design rationale:** LIFO disposal ensures services that depend on others are cleaned up first (like a stack). The DB is registered last among disposers so everything above it can still write during their own cleanup.

---

## 4. Main Window: `src/main/windows/mainWindow.ts`

**File:** `src/main/windows/mainWindow.ts` — 49 lines  
**Purpose:** Creates the primary workspace BrowserWindow — a frameless window with the renderer-drawn titlebar and context-isolated preload bridge.

### 4.1 Imports

| Import | Purpose |
|--------|---------|
| `BrowserWindow` | Electron window class |
| `join` | Path construction |
| `applyWindowLockdown` | Security lockdown from `./lockdown` |

### 4.2 Function: `createMainWindow()`

**Returns:** `BrowserWindow`

**Window configuration:**

| Property | Value | Purpose |
|----------|-------|---------|
| `width` | 1280 | Default width |
| `height` | 832 | Default height |
| `minWidth` | 880 | Minimum width |
| `minHeight` | 560 | Minimum height |
| `show` | `false` | Hidden until `ready-to-show` |
| `frame` | `false` | Frameless — renderer draws its own titlebar |
| `backgroundColor` | `#09090b` | Near-black background (prevents white flash) |
| `titleBarStyle` | `hidden` | macOS traffic-light buttons visible, titlebar hidden |

**WebPreferences:**

| Preference | Value | Purpose |
|------------|-------|---------|
| `preload` | `join(__dirname, '../preload/index.js')` | Context-isolated preload bridge |
| `contextIsolation` | `true` | Renderer cannot access preload's global scope |
| `nodeIntegration` | `false` | Renderer has no Node.js APIs |
| `sandbox` | `true` | Preload runs in sandbox — only contextBridge + ipcRenderer |
| `autoplayPolicy` | `no-user-gesture-required` | Allows audio playback without gesture |

**Lifecycle:**
1. `ready-to-show` → `win.show()` (one-shot)
2. `applyWindowLockdown(win)` — attached BEFORE loadURL
3. Dev: `win.loadURL(devUrl)` (Vite dev server)
4. Prod: `win.loadFile(join(__dirname, '../renderer/index.html'))`

---

## 5. Island Window: `src/main/windows/islandWindow.ts`

**File:** `src/main/windows/islandWindow.ts` — 56 lines  
**Purpose:** Creates the "dynamic island" — a small, frameless, transparent, always-on-top pill anchored to the top-center of the primary display. Used for persistent voice mode / minimize-to-island.

### 5.1 Imports

| Import | Purpose |
|--------|---------|
| `BrowserWindow, screen` | Window class + screen dimensions |
| `join` | Path construction |
| `applyWindowLockdown` | Security lockdown |

### 5.2 Function: `createIslandWindow()`

**Returns:** `BrowserWindow`

**Positioning:**
- Width: 420px, Height: 220px
- X: centered on primary display `Math.round((screenW - w) / 2)`
- Y: 12px from top

**Window configuration:**

| Property | Value | Purpose |
|----------|-------|---------|
| `frame` | `false` | No OS chrome |
| `transparent` | `true` | Transparent background for pill shape |
| `resizable` | `false` | Fixed size |
| `movable` | `true` | User can drag |
| `skipTaskbar` | `true` | Not shown in taskbar |
| `alwaysOnTop` | `true` | Stays above all windows |
| `hasShadow` | `false` | No drop shadow |
| `show` | `false` | Hidden by default |

**`setAlwaysOnTop(true, 'floating')`** — uses the `floating` level (above normal, below modal).

**Same preload/sandbox config as main window.**  
**Same lockdown applied before load.**  
**Dev:** loads `${devUrl}/island.html`  
**Prod:** loads `join(__dirname, '../renderer/island.html')`

---

## 6. Security Lockdown: `src/main/windows/lockdown.ts`

**File:** `src/main/windows/lockdown.ts` — 237 lines  
**Purpose:** Multi-layer security hardening for every window that hosts the privileged preload bridge. Contains three exported functions: per-window lockdown, CSP header injection, and session-level lockdown.

### 6.1 Constants

**`APP_ENTRY_SUFFIXES` (line 7):**
```ts
const APP_ENTRY_SUFFIXES: readonly string[] = ['/renderer/index.html', '/renderer/island.html']
```
Only these exact path suffixes are considered valid navigation targets.

**`CSP_POLICY` (lines 26–43):**

| Directive | Value | Notes |
|-----------|-------|-------|
| `default-src` | `'self'` | Baseline: same-origin only |
| `script-src` | `'self' 'unsafe-eval'` | `unsafe-eval` required by Monaco editor; `unsafe-inline` OMITTED to block injected `<script>` |
| `style-src` | `'self' 'unsafe-inline'` | Allows inline styles (React CSS-in-JS) |
| `img-src` | `'self' data: blob: https:` | Images from app, data URIs, blobs, HTTPS |
| `font-src` | `'self' data:` | Fonts from app or inline |
| `connect-src` | `'self' https: http://localhost:* ws://localhost:*` | XHR/fetch to app, HTTPS (LLM providers), localhost dev servers |
| `media-src` | `'self' blob: data:` | Audio/video from app or blobs (voice) |
| `worker-src` | `'self' blob:` | Workers from app or blobs (Monaco) |
| `frame-src` | `'none'` | No iframes |
| `object-src` | `'none'` | No plugins/embeds |
| `base-uri` | `'self'` | Prevents base-tag hijacking |
| `form-action` | `'self'` | Forms only submit to the app |

**`DENIED_PERMISSIONS` (lines 49–66):**
```ts
'geolocation', 'notifications', 'midi', 'midiSysex', 'pointerLock',
'fullscreen', 'openExternal', 'serial', 'hid', 'usb', 'bluetooth',
'idle-detection', 'clipboard-sanitized-write', 'window-management',
'local-fonts', 'display-capture'
```

**`ALLOWED_PERMISSIONS` (lines 69–72):**
```ts
'media'           // Microphone for voice
'clipboard-read'  // Paste support
```

### 6.2 Function: `applyWindowLockdown(win: BrowserWindow)`

Applied to EVERY window before loading content.

**`isAppUrl(url)` helper (lines 102–114):**
- `file://` protocol: checks if pathname ends with one of `APP_ENTRY_SUFFIXES`
- Dev origin: checks exact origin match
- Everything else: rejected

**Event handlers registered:**

1. **`will-navigate`** (line 117): Blocks navigation to non-app URLs. External `http(s)` links are diverted to the OS browser via `shell.openExternal`. Everything else is dropped.

2. **`setWindowOpenHandler`** (line 124): `window.open` / `target=_blank` — external http(s) goes to OS browser, everything else denied. Never creates a child BrowserWindow.

3. **`will-attach-webview`** (line 130): Blocks `<webview>` attachment entirely.

4. **`certificate-error`** (line 136): Rejects invalid certificates — never bypasses.

5. **`devtools-opened`** (line 144, prod only): Immediately closes DevTools.

### 6.3 Function: `applyCspHeaders(ses: Session)`

Standalone CSP application for the app's default session. Injects on every response:
- `Content-Security-Policy`: the full CSP_POLICY
- `X-Content-Type-Options`: `nosniff`
- `X-Frame-Options`: `DENY`
- `Referrer-Policy`: `strict-origin-when-cross-origin`

### 6.4 Function: `applySessionLockdown()`

Session-level lockdown (called once during initialization):

1. **CSP via response headers** — same as `applyCspHeaders` plus `X-XSS-Protection: 1; mode=block`
2. **Permission request handler** — allows `ALLOWED_PERMISSIONS`, denies everything else (including unknown permissions — fail-closed)
3. **Permission check handler** — synchronous check, allows only `ALLOWED_PERMISSIONS`
4. **File protocol interception** — intercepts `file://` protocol. Only allows loading files whose path includes `APP_ENTRY_SUFFIXES`, `/renderer/`, or `/preload/`. Everything else gets `NET::ERR_ACCESS_DENIED` (error code -10).

---

## 7. Backend Composition Root: `src/main/backend/createBackend.ts`

**File:** `src/main/backend/createBackend.ts` — 718 lines  
**Purpose:** THE SINGLE COMPOSITION ROOT. Constructs every service, registers it in the Container under its typed key, wires lifecycle/IPC/event-fanout, creates windows, and boots. Nothing else touches the Container directly.

### 7.1 Imports (Lines 1–93)

93 lines of imports organized into groups:

**Electron/Node:** `BrowserWindow`, `electronSession`, `homedir`, `join`, `mkdirSync`, `execFile`  
**Shared:** `createLogger`, `Container`, shared types (`ChatMessage`, `WorkspaceId`), `KEYS` + all persistence/service interfaces  
**Core services:** `ConfigService`, `EventBus`, `LifecycleManager`, `RendererFanout`, `ChannelHealthRegistry`, `changedUnder`, `reportError`, `DatabaseService`  
**Repositories:** `SessionRepository`, `MessageRepository`, `UsageRepository`, `WhatsAppRepository`, `KnowledgeRepository`, `EpisodeRepository`, `MarketplaceRepository`, `OrchestrationRepository`, `SubAgentResultsRepository`, `RetrievalRepository`  
**Security:** `PathValidator`, `SecurityGateway`  
**Agent:** `ProviderService`, `EmbeddingService`, `ToolRegistry`, all builtin tool factories, `Orchestrator`, `SubAgentService`, `OrchestrationService`, `McpService`, `AgentControlCoordinator`  
**Services:** `MemoryService`, `RetrievalService`, `EpisodeService`, `MarketplaceService`, `IdentityService`, `KnowledgeService`, `ApprovalService`, `SessionService`, `ChatService`, `WorkspaceService`, `IslandController`, `VoiceEngine`, `WakeWordEngine`, `AppIndexer`, `DesktopController`, `BrowserController`, `FileService`, `TerminalService`, `TelegramBotService`, `WhatsAppBridge`  
**Windows:** `createMainWindow`, `createIslandWindow`, `applyCspHeaders`  
**IPC:** `registerIpc`

### 7.2 `BackendContext` Interface (Lines 97–105)

```ts
export interface BackendContext {
  container: Container
  mainWindow: BrowserWindow
  islandWindow: BrowserWindow
  config: ConfigService
  bus: EventBus
}
```

Returned to the entry point. The `bus` field is exposed so process-level crash handlers can report through the unified error contract.

### 7.3 `createBackend()` Function (Lines 112–517)

**Signature:**
```ts
export async function createBackend(container = new Container()): Promise<BackendContext>
```

The function proceeds through these phases:

#### Phase 1: Core + Security (Lines 114–131)

```
ConfigService → KEYS.config
EventBus → KEYS.eventBus
PathValidator → KEYS.pathValidator
SecurityGateway(pathValidator) → KEYS.security
```

- `pathValidator.grantRoot(homedir())` — grants access to the user's home directory
- Agent home dir: `~/.config/codexa/agent-home` — created and granted access

#### Phase 2: Database (Lines 133–139)

```
DatabaseService → KEYS.database
```

Optional — if SQLite native binding is missing, `db` is null and persistence seams degrade to in-memory/no-op.

#### Phase 3: Agent Brain (Lines 142–337)

A long sequence of service construction and registration:

1. **ProviderService** → `KEYS.provider`
2. **ToolRegistry** — mutable tool registry
3. **projectRoot** → `KEYS.projectRoot` — `{ path: homedir() }`, re-pointed on project open
4. **access** → `KEYS.access` — `{ full: {} }` runtime per-workspace full-access flags
5. **Builtin tools** registered with closures over projectRoot, limits, pathValidator, isFullAccess
6. **SearchEngineService** → `KEYS.searchEngine`
7. **WebSearchTools** registered
8. **DesktopController** → `KEYS.desktop`
9. **BrowserController** → `KEYS.browser`
10. **DesktopTools** registered with vision/element-source guards
11. **BrowserTools** registered
12. **IdentityService** → `KEYS.identity`
13. **IdentityTools** registered
14. **ToolRegistry** → `KEYS.toolRegistry`
15. **MemoryService** → `KEYS.memory` — with db, identity, and memoryWindowSize config
16. **ApprovalService** → `KEYS.approval` — with bus and isFullAccess guard
17. **Artifact store** → `KEYS.artifacts` — via `buildArtifactStore(db, bus)`, null if no db
18. **ArtifactTools** registered (if store exists)
19. **TodoTools** registered
20. **VoiceTools** registered
21. **SubAgentService** → `KEYS.subAgents` — with provider, tools, bus, projectRoot, approval, artifactStore, lazy resolvers for identity/knowledge/episodes/marketplace, model selection callback
22. **SubAgentTools** registered
23. **OrchestrationService** → `KEYS.orchestration` — with bus, projectRoot, subAgents, orchestrationStore, artifactStore
24. **OrchestrationTools** registered
25. **KnowledgeService** → `KEYS.knowledge` — with knowledgeStore, bus, identity, projectRoot, lazy session lookup
26. **KnowledgeTools** registered
27. **EpisodeService** → `KEYS.episodes` — with episodeStore, bus, lazy session-for-task lookup
28. **EmbeddingService** → `KEYS.embedding`
29. **RetrievalService** → `KEYS.retrieval` — with embedding, retrievalStore, config
30. **Orchestrator** → `KEYS.orchestrator` — with provider, tools, bus, approval, memory, identity, projectRoot, knowledge, episodes, persistTurn, skillContext, limits, retrieval
31. **SessionService** → `KEYS.session`
32. **ChatService** → `KEYS.chat` — with orchestrator, memory, session, bus, knowledge.reindex hook
33. **McpService** → `KEYS.mcp`
34. **MarketplaceService** → `KEYS.marketplace`

#### Phase 4: Workspace / Island / Voice / Services (Lines 339–397)

35. **WorkspaceService** → `KEYS.workspace` — with `onBeforeSwitch` hook that clears session memory
36. **IslandController** → `KEYS.island` — with bus, initial mode, accent color
37. **VoiceEngine** → `KEYS.voice`
38. **WakeWordEngine** — constructed with onWake/onUtterance callbacks, synced to settings via bus listener
39. **AppIndexer** → `KEYS.appIndexer`
40. **FileService** → `KEYS.file`
41. **TerminalService** → `KEYS.terminal`
42. **TelegramBotService** → `KEYS.telegram` — reconfigured on `settings:changed`
43. **WhatsAppBridge** → `KEYS.whatsapp` — reconfigured on `settings:changed`
44. **MessagingTools** registered — with screen/browser capture providers
45. **RendererFanout** → `KEYS.fanout` — bus→all windows, started immediately
46. **ChannelHealthRegistry** → `KEYS.channelHealth` — passive bus subscriber

#### Phase 5: Lifecycle Hooks (Lines 406–457)

**LifecycleManager** constructed with error reporter callback.

Registered `post-init` hooks (in order):

| Hook Name | Action | Blocking? |
|-----------|--------|-----------|
| `app-indexer.refresh` | `setTimeout(() => appIndexer.refresh(), 100)` | No |
| `sessions.restore` | `session.restoreActiveSessions()` | Sync |
| `telegram.start` | `void telegram.start()` | Fire-and-forget |
| `whatsapp.start` | `void whatsapp.start()` | Fire-and-forget |
| `kg.backfill` | `setTimeout(() => knowledge.reindexIfBehind(), 1500)` | No |
| `marketplace.init` | `setTimeout(() => marketplace.initEnabled(), 2000)` | No |
| `search.start` | `void searchEngine.start()` | Fire-and-forget |
| `wakeword.start` | Conditionally starts wake word engine | No |
| `dep.check` | `checkDependencies(bus)` — probes for ffmpeg, xdotool, wmctrl, import | No |

**Cleanup registration:** `registerCleanup(container, fanout, bus, db)` — registers LIFO disposers.

#### Phase 6: Windows + IPC (Lines 459–516)

47. **CSP headers** applied to default session (prod only)
48. **MainWindow** created via `createMainWindow()`
49. **IslandWindow** created via `createIslandWindow()`
50. Both registered in container as `KEYS.windowMain` and `KEYS.windowIsland`
51. **BrowserController.attach(mainWindow)** — attaches the WebContentsView
52. **Terminal cleanup** on `render-process-gone` and `closed` for main window
53. **AgentControlCoordinator** registered as `'agent.control'`
54. **`registerIpc(container)`** — registers all IPC handlers
55. **`lifecycle.boot()`** — runs all lifecycle hooks
56. **Island visibility** — if `island.mode === 'persistent'`, shows the island pill (with `ready-to-show` one-shot + immediate show-if-loaded guard)

**Returns:** `{ container, mainWindow, islandWindow, config, bus }`

### 7.4 Private Helper Functions

**`buildSessionStore(db)`** (lines 520–543): Adapts `SessionRepository`, `MessageRepository`, `UsageRepository` into a `SessionPersistence` interface. Null-safe (returns null if no db).

**`buildKnowledgeStore(db)`** (lines 550–580): Adapts `KnowledgeRepository` into `KnowledgePersistence`.

**`buildRetrievalStore(db)`** (lines 587–596): Adapts `RetrievalRepository` into `RetrievalPersistence`.

**`buildMarketplaceStore(db)`** (lines 599–609): Adapts `MarketplaceRepository` into `MarketplacePersistence`.

**`buildOrchestrationStore(db)`** (lines 612–614): Wraps `OrchestrationRepository` directly (it already implements the seam).

**`buildSubAgentStore(db)`** (lines 621–628): Adapts `SubAgentResultsRepository` into `SubAgentPersistence`.

**`buildEpisodeStore(db)`** (lines 631–640): Adapts `EpisodeRepository` into `EpisodePersistence`.

**`buildWhatsAppStore(db)`** (lines 643–657): Adapts `WhatsAppRepository` into `WhatsAppPersistence`.

**`registerCleanup(container, fanout, bus, db)`** (lines 660–686): Registers LIFO disposers in registration order (so they run reverse):

| Disposer Key | Cleanup Action |
|-------------|----------------|
| `db` | `db.close()` — registered LAST so everything above can still write |
| `search` | `searchEngine.stop()` |
| `telegram` | `telegram.stop()` |
| `whatsapp` | `whatsapp.stop()` |
| `mcp` | `mcp.disconnectAll()` |
| `knowledge` | `knowledge.dispose?.()` |
| `episodes` | `episodes.dispose?.()` |
| `terminal` | `terminal.killAll()` |
| `voice` | `voice.dispose?.()` |
| `fanout` | `fanout.stop()` |
| `bus` | `bus.removeAllListeners()` |

**`checkDependencies(bus)`** (lines 693–711): Probes for `ffmpeg`, `xdotool`, `wmctrl`, `import` via `which` with a 4-second timeout. Emits `dep:check-result` on the bus with `{ missing, present }`.

**`pathAugmentedEnv()`** (lines 714–718): Builds an augmented PATH with `/usr/local/bin`, `/opt/homebrew/bin`, `~/.local/bin` — compensates for thin PATH when launched from GUI.

---

## 8. IPC Registry: `src/main/backend/ipc.ts`

**File:** `src/main/backend/ipc.ts` — 480 lines  
**Purpose:** Registers every renderer→main `invoke` channel as a thin controller: validate input, call the owning service, return a DTO. No business logic lives here. Main→renderer push events are handled by `RendererFanout`.

### 8.1 Imports

| Import | Purpose |
|--------|---------|
| `app, ipcMain, dialog, BrowserWindow` | Electron APIs |
| `IPC` | IPC channel name constants |
| `WindowControl, VoiceControl, ChatAttachment, KgFilter, AddMcpInput` | IPC payload types |
| `DeepPartialSettings` | Settings patch type |
| `isWorkspaceId, WorkspaceId` | Workspace validation |
| `createLogger` | Logging |
| `KEYS` + all service interfaces | Container resolution |
| `Container` | DI container type |
| `SecurityGateway, PathValidator` | Security validation |
| `IpcGuard, RateLimiter, assertTrustedIpcSender` | IPC security |
| `sanitizeVoiceAudioPayload` | Voice payload sanitization |
| `reportError` | Error reporting |
| `IChannelHealthRegistry` | Channel health cache |

### 8.2 Function: `registerIpc(c: Container)`

Resolves 16 services from the container and registers all IPC handlers.

### 8.3 Security Infrastructure

**Rate Limiter + Guard (lines 52–53):**
```ts
const guardRateLimiter = new RateLimiter()
const guard = new IpcGuard(guardRateLimiter)
```

**Wrapped `handle` function (lines 60–73):**  
Wraps `ipcMain.handle` with three security layers:
1. `assertTrustedIpcSender(e, channel)` — verifies the sender is from a trusted renderer entry
2. `guard.checkLockout(e.sender.id)` — checks if the sender is rate-limited/locked out
3. `guard.checkChannel(e.sender.id, channel)` — checks if the channel is allowed

Plus error boundary: catches all thrown errors, logs them, re-throws as sanitized `Error` (no stack/internal paths leak).

### 8.4 Helper Functions

**`sanitizeRect(v)`** (lines 77–81): Coerces an untrusted Rect to finite non-negative numbers, capped at 100,000.

**`ws(v)`** (line 83): Validates a value as a `WorkspaceId`, defaults to `'assistant'`.

**`str(v)`** (line 84): Coerces to string, clamped to 100,000 chars via `security.clamp`.

**`clampLimit(v, fallback, max)`** (lines 88–91): Clamps a paging limit to `[1, max]` (default max: 1,000).

**Attachment firewall (lines 96–121):**
- `MAX_ATTACHMENTS = 8`
- `MAX_IMAGE_B64 = 8 * 1024 * 1024` (~6 MiB decoded)
- `MAX_TEXT_CHARS = 200_000`
- `IMAGE_MIME = /^image\/(png|jpe?g|gif|webp|bmp|svg\+xml)$/i`
- `IMAGE_DATA_URL = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i`

**`body(v)`** (line 125): Passes through file bodies verbatim (no length clamping — PathValidator gates which paths are writable).

**`rl(e, channel, limit, windowMs)`** (lines 132–133): Per-window rate limiting on abuse-prone channels.

### 8.5 IPC Channel Handlers

#### App
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.appPing` | Returns `{ pong: true, versions: { app, electron, chrome, node, platform } }` | None |

#### Settings
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.settingsGet` | `config.redacted()` | None |
| `IPC.settingsSave` | `config.save(patch)` + emit `settings:changed` | 120/10s |

#### Window/Island
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.windowControl` | Dispatches: close/minimize/maximize/to-island/restore | None |
| `IPC.islandSetMode` | Validates mode enum, sets island mode, saves config, emits `settings:changed` | None |

#### Chat
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.chatSend` | `chat.start('assistant', text, { attachments })` | 40/10s |
| `IPC.chatSendToWorkspace` | `chat.start(workspace, text, { attachments })` | 40/10s |
| `IPC.chatCancel` | `chat.cancel(taskId)` | None |
| `IPC.chatCancelWorkspace` | `chat.cancelWorkspace(workspace)` | None |

#### Workspace
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.workspaceSwitch` | `workspace.switch(workspace)` | None |

#### Permissions
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.permissionsGet` | Returns the `access.full` map | None |
| `IPC.permissionsSet` | Sets `access.full[workspace]` | None |

#### Sessions
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.sessionList` | `session.list(limit)` | None |
| `IPC.sessionListState` | `session.listState()` | None |
| `IPC.activitySnapshot` | `session.activitySnapshot()` | None |
| `IPC.channelGetHealth` | `channelHealth.snapshot()` | None |
| `IPC.sessionMessages` | `session.messages(id)` | None |
| `IPC.sessionNew` | `session.create(workspace)` | None |
| `IPC.sessionRestore` | `session.restore(id)` | None |
| `IPC.sessionDelete` | `knowledge.reindex()` then `session.deleteSession(id)` | 30/60s |
| `IPC.usageTotal` | `session.usageTotal()` | None |
| `IPC.usageSession` | `session.usageForSession(id)` | None |
| `IPC.usageLastTurn` | `session.lastTurnUsage(id)` | None |
| `IPC.usageStats` | `session.usageStats()` | None |

#### Episodes
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.episodesList` | `episodes.recent(workspace, limit)` | None |

#### Subagents
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.subagentPrompt` | `subAgents.prompt(id, text)` | 60/10s |

#### Artifacts
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.artifactsList` | `artifacts.list(scope)` | None |

#### Marketplace
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.marketplaceCatalog` | `marketplace.catalog()` | None |
| `IPC.marketplaceInstall` | `marketplace.install(id)` | 30/10s |
| `IPC.marketplaceUninstall` | `marketplace.uninstall(id)` | None |
| `IPC.marketplaceSetEnabled` | `marketplace.setEnabled(id, enabled)` | None |
| `IPC.marketplaceAddMcp` | `marketplace.addMcpServer(sanitizedInput)` | 20/10s |
| `IPC.marketplaceBrowseSkills` | `marketplace.browseSkills(q, sort, cursor)` | 90/10s |
| `IPC.marketplaceInstallSkill` | `marketplace.installSkill(slug)` | 30/10s |

#### Models/Apps
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.modelsList` | `provider.listModels()` | None |
| `IPC.appsList` | `appIndexer.list(query)` | None |

#### Files/Project
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.projectOpen` | `dialog.showOpenDialog` → `paths.grantRoot(dir)` → re-point projectRoot | None |
| `IPC.fileRead` | `file.read(path)` | 240/10s |
| `IPC.fileWrite` | `file.write(path, content)` | 120/10s |
| `IPC.fileTree` | `file.tree(root)` | 120/10s |

#### Terminal
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.terminalCreate` | `terminal.create(cwd?)` | 20/10s |
| `IPC.terminalInput` | `terminal.input(id, data)` | 2000/10s |
| `IPC.terminalResize` | `terminal.resize(id, cols, rows)` | None |
| `IPC.terminalKill` | `terminal.kill(id)` | None |

#### Voice
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.voiceControl` | start/stop/bargeIn dispatch | None |
| `IPC.voiceAudio` | `voice.ingestAudio(sanitizedB64)` | 30/10s |
| `IPC.voiceAudioInterim` | `voice.ingestInterim(sanitizedB64)` | 120/10s |
| `IPC.voicePlaybackIdle` | `voice.onPlaybackIdle()` | 120/10s |
| `IPC.voiceListVoices` | `voice.listVoices()` | None |
| `IPC.voiceCatalog` | `voice.catalog()` | 30/10s |
| `IPC.voicePreview` | `voice.preview(voice)` | None |

#### MCP/Approval
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.mcpList` | `mcp.list()` | None |
| `IPC.toolApprovalRespond` | `approval.respond(taskId, toolId, approved)` | None |

#### Browser
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.browserNavigate` | `browser.navigate(url)` | 60/10s |
| `IPC.browserSetBounds` | `browser.setBounds(sanitizedRect)` | None |
| `IPC.browserShow` | `browser.show(visible)` | None |
| `IPC.browserBack` | `browser.goBack()` | None |
| `IPC.browserForward` | `browser.goForward()` | None |
| `IPC.browserReload` | `browser.reload()` | None |
| `IPC.browserGetState` | `browser.state()` | None |
| `IPC.browserScreenshot` | `browser.screenshot()` | 60/10s |
| `IPC.browserInspectAt` | `browser.inspectAt(nx, ny)` | 120/10s |

#### WhatsApp
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.whatsappConnect` | `whatsapp.connect()` | None |
| `IPC.whatsappDisconnect` | `whatsapp.disconnect()` | None |
| `IPC.whatsappGetState` | `whatsapp.state()` | None |
| `IPC.whatsappListContacts` | `whatsapp.contacts()` | None |
| `IPC.whatsappListMessages` | `whatsapp.messages(jid)` | None |
| `IPC.whatsappPauseContact` | `whatsapp.setPaused(jid, paused)` | None |
| `IPC.whatsappSetAutoReply` | `whatsapp.setAutoReply(on)` | None |

#### Knowledge Graph
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.knowledgeGraph` | `knowledge.graph(sanitizedFilter)` | None |
| `IPC.knowledgeNode` | `knowledge.node(id)` | None |
| `IPC.knowledgeSearch` | `knowledge.search(query, filter)` | 60/10s |
| `IPC.knowledgeReindex` | `knowledge.reindex()` | 4/60s |

#### Orchestration
| Channel | Handler | Rate Limit |
|---------|---------|------------|
| `IPC.orchestrationStart` | `orchestration.start(goal, opts)` | 12/60s |
| `IPC.orchestrationCancel` | `orchestration.cancel()` | None |
| `IPC.orchestrationState` | `orchestration.state()` | None |
| `IPC.orchestrationClear` | `orchestration.clear()` | None |

### 8.6 Cleanup (Lines 472–477)

Registered as a disposable: removes ALL ipcMain handlers and disposes the rate limiter GC interval.

---

## 9. Artifact Store: `src/main/backend/artifactStore.ts`

**File:** `src/main/backend/artifactStore.ts` — 54 lines  
**Purpose:** Wraps the SQLite-backed artifact persistence so every write emits `artifact:changed` on the bus AFTER the write lands. Kept as a standalone, injectable wrapper for testability.

### 9.1 Imports

| Import | Purpose |
|--------|---------|
| `DatabaseService` | DB type |
| `ArtifactPersistence, IEventBus` | Interface types |
| `ArtifactRepository` | SQLite repository |

### 9.2 Function: `withArtifactChanged(inner, bus)`

```ts
export function withArtifactChanged(inner: ArtifactPersistence, bus: IEventBus): ArtifactPersistence
```

A decorator/wrapper that:
- Delegates `get`, `list`, `listVersions`, `getVersion` straight through
- On `put`: calls `inner.put(input)`, then emits `bus.emit('artifact:changed', art.scope)` AFTER the atomic put so subscribers see the new head + freshly-superseded history

### 9.3 Function: `buildArtifactStore(db, bus)`

```ts
export function buildArtifactStore(db: DatabaseService | null, bus: IEventBus): ArtifactPersistence | null
```

- Returns `null` if no db
- Creates `ArtifactRepository(db)`, wraps its methods into an `ArtifactPersistence` interface
- Wraps the result with `withArtifactChanged(inner, bus)`
- Returns the bus-notifying adapter

---

## 10. Cross-File Dependency Graph

```
index.ts
  ├── core/processWarnings (side-effect)
  ├── core/fileLogger
  ├── security/IpcSenderGuard
  ├── core/ErrorReporter
  ├── backend/createBackend ──────────────────────────────────────┐
  │     ├── di/Container                                          │
  │     ├── contracts.ts (KEYS + all interfaces)                  │
  │     ├── core/ (ConfigService, EventBus, LifecycleManager,     │
  │     │         RendererFanout, ChannelHealthRegistry,          │
  │     │         DatabaseService, ErrorReporter)                 │
  │     ├── db/repositories/* (8 repositories)                    │
  │     ├── security/ (PathValidator, SecurityGateway)            │
  │     ├── provider/ (ProviderService)                           │
  │     ├── embedding/ (EmbeddingService)                         │
  │     ├── agent/ (ToolRegistry, Orchestrator, SubAgentService,  │
  │     │          OrchestrationService, McpService,              │
  │     │          AgentControlCoordinator, + 8 tool factories)   │
  │     ├── memory/ (MemoryService, RetrievalService,             │
  │     │           EpisodeService)                               │
  │     ├── marketplace/ (MarketplaceService)                     │
  │     ├── identity/ (IdentityService)                           │
  │     ├── knowledge/ (KnowledgeService)                         │
  │     ├── chat/ (ApprovalService, SessionService, ChatService)  │
  │     ├── workspace/ (WorkspaceService)                         │
  │     ├── island/ (IslandController)                            │
  │     ├── voice/ (VoiceEngine, WakeWordEngine)                  │
  │     ├── system/ (AppIndexer, DesktopController)               │
  │     ├── browser/ (BrowserController)                          │
  │     ├── search/ (SearchEngineService)                         │
  │     ├── services/ (FileService, TerminalService,              │
  │     │              TelegramBridge, WhatsAppBridge)            │
  │     ├── backend/artifactStore.ts                              │
  │     ├── windows/mainWindow.ts ─── windows/lockdown.ts         │
  │     ├── windows/islandWindow.ts ── windows/lockdown.ts        │
  │     ├── windows/lockdown.ts                                   │
  │     └── backend/ipc.ts ──────────────────────────────────────┘
  │           └── security/ (IpcGuard, RateLimiter, assertTrustedIpcSender)
  │           └── voice/audioPayload
  └── shared/logger
```

**Key architectural boundaries:**
- Domain folders depend on `contracts.ts` interfaces, never on each other's concrete classes
- `createBackend.ts` is the ONLY file that imports concrete service classes
- `ipc.ts` depends only on interfaces (resolved from the Container)
- `lockdown.ts` is shared by both windows
- `artifactStore.ts` wraps repository + bus for testability

---

## 11. Startup Lifecycle Timeline

```
1. import './core/processWarnings'     ← Side-effect: filter punycode warning
2. initFileLogging()                   ← Open log file
3. createLogger('main')                ← Create logger
4. process.on('uncaughtException')     ← Global crash handler
5. process.on('unhandledRejection')    ← Global crash handler
6. app.setName('Codexa')
7. configureTrustedSenderEntries(...)  ← Pin renderer entry URLs (prod)
8. app.commandLine.appendSwitch(...)   ← Autoplay policy
9. app.requestSingleInstanceLock()     ← Single instance enforcement
10. app.whenReady()
    ├── second-instance handler
    ├── media permission handlers
    ├── boot()
    │   ├── createBackend()
    │   │   ├── ConfigService, EventBus
    │   │   ├── PathValidator, SecurityGateway
    │   │   ├── DatabaseService
    │   │   ├── ProviderService, ToolRegistry
    │   │   ├── All builtin tools
    │   │   ├── DesktopController, BrowserController
    │   │   ├── IdentityService, MemoryService
    │   │   ├── ApprovalService, ArtifactStore
    │   │   ├── SubAgentService, OrchestrationService
    │   │   ├── KnowledgeService, EpisodeService
    │   │   ├── EmbeddingService, RetrievalService
    │   │   ├── Orchestrator
    │   │   ├── SessionService, ChatService
    │   │   ├── McpService, MarketplaceService
    │   │   ├── WorkspaceService, IslandController
    │   │   ├── VoiceEngine, WakeWordEngine
    │   │   ├── FileService, TerminalService
    │   │   ├── TelegramBotService, WhatsAppBridge
    │   │   ├── MessagingTools
    │   │   ├── RendererFanout, ChannelHealthRegistry
    │   │   ├── LifecycleManager
    │   │   │   └── post-init hooks registered
    │   │   ├── registerCleanup (LIFO disposers)
    │   │   ├── applyCspHeaders (prod)
    │   │   ├── createMainWindow()
    │   │   ├── createIslandWindow()
    │   │   ├── BrowserController.attach(mainWindow)
    │   │   ├── registerIpc(container)
    │   │   ├── lifecycle.boot()
    │   │   │   ├── sessions.restoreActiveSessions()
    │   │   │   ├── telegram.start()
    │   │   │   ├── whatsapp.start()
    │   │   │   ├── kg.reindexIfBehind() (1.5s delay)
    │   │   │   ├── marketplace.initEnabled() (2s delay)
    │   │   │   ├── search.start()
    │   │   │   ├── wakeword.start()
    │   │   │   └── dep.check
    │   │   └── Show island if persistent mode
    │   └── ctx.mainWindow.on('closed') → app.quit()
    └── activate handler
11. window-all-closed → app.quit() (non-macOS)
12. SIGINT/SIGTERM/SIGHUP → app.quit()
13. before-quit
    ├── e.preventDefault()
    ├── ipcMain.removeAllListeners()
    ├── container.dispose() (5s timeout)
    ├── disposeFileLogging()
    └── app.exit(0)
```

---

*Document generated from source analysis of 9 files totaling ~2,943 lines of code.*
</task_result>
</task>
# Complete Codebase Documentary & Architecture Map

**Project:** Codexa (antigravity) — Personal AI Desktop Assistant
**Stack:** Electron 42 + React 19 + TypeScript + better-sqlite3 + Vite
**Author:** OM PRAKASH | **License:** MIT

---

## Table of Contents

1. [Project Overview](#1-project-overview)
2. [Electron Main Process Architecture](#2-electron-main-process-architecture)
3. [Agent System & Tool Registry](#3-agent-system--tool-registry)
4. [AI Provider Layer](#4-ai-provider-layer)
5. [Voice Engine](#5-voice-engine)
6. [UI Components](#6-ui-components)
7. [Views & Routing](#7-views--routing)
8. [Hooks & State Management](#8-hooks--state-management)
9. [Database & Repositories](#9-database--repositories)
10. [Services Layer](#10-services-layer)
11. [Security Layer](#11-security-layer)
12. [Shared Modules](#12-shared-modules)
13. [Configuration](#13-configuration)
14. [File Tree](#14-file-tree)

---

## 1. Project Overview

Codexa is an Electron-based AI desktop assistant for Linux that integrates:
- Multi-provider AI (Anthropic, OpenAI-compatible, NVIDIA NIM)
- 4 workspaces: Assistant, Code, Telegram, WhatsApp
- Voice engine (STT/TTS with multiple backends)
- Embedded browser control (Playwright)
- Desktop automation (xdotool)
- Knowledge graph (entity extraction + graph query)
- Multi-agent orchestration (Swarm)
- MCP (Model Context Protocol) server integration
- Dynamic Island (floating pill UI)

### Tech Stack

| Layer | Technology |
|-------|-----------|
| Desktop | Electron 42 |
| UI | React 19, Framer Motion, Lucide icons |
| Code Editor | Monaco Editor |
| Terminal | xterm.js |
| Database | better-sqlite3 (WAL mode) |
| Build | electron-vite, Vite 7 |
| AI | Anthropic Messages API, OpenAI-compatible API |
| Voice | faster-whisper (STT), Kokoro/Piper (TTS) |
| Messaging | Grammy (Telegram), Baileys (WhatsApp) |
| Browser | Playwright-core |
| State | React hooks + IPC push subscriptions (no Zustand in renderer) |

---

## 2. Electron Main Process Architecture

### Entry Point: `src/main/index.ts` (236 lines)

The Electron main process entry point. Responsibilities:
- Initializes file logging to `~/.config/codexa/logs/codexa.log`
- Installs global crash handlers (`uncaughtException`, `unhandledRejection`)
- Enforces single-instance lock
- Configures media permission (microphone only for app windows)
- Creates windows via `createBackend()`
- Manages POSIX signal teardown (SIGINT, SIGTERM, SIGHUP)
- `before-quit` handler disposes container with 5s timeout

### Contracts: `src/main/contracts.ts` (1222 lines)

The integration spine — defines **30+ service interfaces** and a container key registry (`KEYS` constant with 40+ keys). Domain folders depend on these interfaces, never on each other's concrete classes.

### DI Container: `src/main/di/Container.ts` (63 lines)

Tiny string-keyed service container with LIFO disposal. Services registered as pre-constructed singletons. `resolve()` throws on missing keys. `dispose()` runs cleanup in reverse registration order.

### Backend Composition Root: `src/main/backend/createBackend.ts` (718 lines)

THE SINGLE COMPOSITION ROOT. Constructs every service, registers in Container, wires lifecycle/IPC/event-fanout, creates windows. Phase sequence:
1. Core + Security (ConfigService, EventBus, PathValidator, SecurityGateway)
2. Database (optional SQLite)
3. Agent Brain (ProviderService, ToolRegistry, all builtin tools, Orchestrator, SubAgents)
4. Workspace / Island / Voice / Services
5. Lifecycle hooks (session restore, Telegram/WhatsApp start, search start, wake word)
6. Windows + IPC registration

### IPC Registry: `src/main/backend/ipc.ts` (480 lines)

Registers every renderer→main `invoke` channel as a thin controller. Security: rate limiting, sender verification, payload validation. Covers ~80 channels across: app, settings, window, chat, sessions, usage, episodes, artifacts, marketplace, models, files, terminal, voice, MCP, browser, WhatsApp, knowledge graph, orchestration.

### Window Management

- **Main Window** (`mainWindow.ts`): 1280×832, frameless, context-isolated preload, `#09090b` background
- **Island Window** (`islandWindow.ts`): 420×220, transparent, always-on-top, centered, skip taskbar
- **Lockdown** (`lockdown.ts`): CSP headers, navigation blocking, certificate enforcement, DevTools closure in prod, file protocol interception

---

## 3. Agent System & Tool Registry

### ToolRegistry (`src/main/agent/tools/ToolRegistry.ts`, 174 lines)

Central in-memory `Map<string, Tool>`. Projects tools into OpenAI/Anthropic function-call format per workspace. Executes with 30s default timeout. All errors normalized to `ToolResult { isError: true }`.

### Builtin Tools (16 tools across 8 categories)

| File | Tools | Description |
|------|-------|-------------|
| `FileTools.ts` (306 lines) | `read_file`, `write_file`, `edit_file`, `list_dir` | Workspace-jailed filesystem with batch reads, path validation |
| `ShellTools.ts` (211 lines) | `run_command` | Detached process with credential deny-scan, env scrubbing |
| `SearchTools.ts` (143 lines) | `search_files` | Recursive content/name search, symlink-safe |
| `BrowserTools.ts` (230 lines) | 13 tools | Embedded browser: navigate, screenshot, click, type, snapshot |
| `DesktopTools.ts` (338 lines) | 13 tools | UI-TARS computer use: screenshot, click, drag, type, key |
| `VoiceTools.ts` (60 lines) | `say` | Agent voice output channel |
| `WebSearchTools.ts` (354 lines) | `parallel_web_search`, `web_extract` | Self-hosted SearXNG, unlimited search |
| `TodoTools.ts` (83 lines) | `write_todos` | Live plan/checklist for current task |
| `MessagingTools.ts` (425 lines) | 5 tools | WhatsApp/Telegram media+text messaging |
| `SubAgentTools.ts` (116 lines) | `spawn_subagents` | Parallel sub-agent delegation with DAG dependencies |
| `OrchestrationTools.ts` (77 lines) | `run_swarm` | Multi-agent Swarm orchestrator |
| `AgentCommTools.ts` (99 lines) | `message_agent` | Inter-workspace agent relay |
| `ArtifactTools.ts` (109 lines) | `write_artifact`, `read_artifact`, `list_artifacts` | Shared artifact store |
| `IdentityTools.ts` (173 lines) | `remember_contact`, `remember_owner`, `remember`, `forget` | Identity + memory persistence |
| `KnowledgeTools.ts` (165 lines) | `search_knowledge`, `knowledge_neighbors` | Knowledge graph query |

### MCP Integration: `McpService.ts` (564 lines)

Manages live MCP server connections (stdio/HTTP). Features:
- 20 max servers, 100 tools per server
- Schema sanitization (depth limits, key filtering)
- Namespaced tools (`mcp__<id>__<tool>`)
- Per-server + global rate limiting
- SSRF prevention for HTTP servers
- Command validation via `McpCommandValidator`

### Sub-Agent Model Selection (`subAgentModelSelect.ts`, 151 lines)

Deterministic model tier picker based on task type (read/edit/build) and provider registry. Explicit `provider.subAgentModel` override wins; otherwise derived from model capabilities.

---

## 4. AI Provider Layer

### ProviderService (`ProviderService.ts`)

Orchestrates all provider communication. Features:
- Provider-identity-based cache invalidation
- Fair counting semaphore for global concurrency
- Streaming-only (SSE)
- Layered capability resolution: provider → registry → heuristic → default
- Image stripping for non-vision models
- Prompt caching (KV-cache) for Anthropic

### Wire Adapters

| File | Purpose |
|------|---------|
| `anthropic.ts` | Anthropic Messages API adapter with KV-cache breakpoint placement |
| `openai.ts` | OpenAI-compatible adapter with tool_call accumulation |

### Model Resolution

| File | Purpose |
|------|---------|
| `resolve.ts` | Layered capability resolution (context window, vision, reasoning) |
| `modelRegistry.ts` | Pattern-based capability derivation from `/models` metadata |
| `registry.data.ts` | Curated model-capability table (Llama, Qwen, DeepSeek, etc.) |
| `contextWindow.ts` | Name-heuristic context window detection |
| `resolveDefaultModel.ts` | Auto-resolve default model from live `/models` registry |

### Token Management

| File | Purpose |
|------|---------|
| `TokenService.ts` | Content-aware estimator (prose: 4 chars/token, code: 3.1) |
| `tokens.ts` | Message/tool token budgeting |
| `conversation.ts` | Normalization, context fitting, image pruning |

### Other

| File | Purpose |
|------|---------|
| `stream.ts` | SSE parser with 8MB buffer guard |
| `wire.ts` | URL construction, retry/backoff, error classification |
| `semaphore.ts` | Fair counting semaphore with FIFO waiters |
| `profile.ts` | ModelProfile with provenance tagging |
| `reasoning.ts` | Effort levels, thinking budget calculations |

---

## 5. Voice Engine

### VoiceEngine (`VoiceEngine.ts`)

Full voice pipeline orchestrator with 30+ state properties:
- Push-to-talk and continuous listening modes
- Island mode integration
- Aggregation (combines rapid utterances)
- Echo guards and reflex commands
- Barge-in support
- Follow-up window after agent speaks

### Speech-to-Text (`stt/SpeechToText.ts`)

Persistent faster-whisper worker with:
- Voice Activity Detection (VAD)
- CLI fallback
- Rate limiting
- Epoch-based staleness detection

### Wake Word (`WakeWordEngine.ts`)

Offline openWakeWord ("Hey Jarvis"):
- Energy VAD recording
- Parent-death watchdog
- Lazy initialization

### Voice Runtime (`runtime/VoiceRuntime.ts`)

Generate-ahead scheduler:
- Lookahead=2 sentences
- LRU cache (128 entries / 32MB)
- Emotion-driven speaking rate
- Sentence splitter for natural breaks

### TTS Plugins

| Plugin | Engine | Features |
|--------|--------|----------|
| `KokoroPlugin.ts` | Kokoro | Multilingual, high quality |
| `PiperPlugin.ts` | Piper | Neural, expressiveness slider |
| `KittenPlugin.ts` | Kitten | Fallback engine |
| `PythonWorkerPlugin.ts` | Base class | Worker thread management, env scrubbing |

### Plugin Registry (`PluginRegistry.ts`)

Lazy factory pattern. Discovers installed engines, manages lifecycle, provides catalog for settings UI.

---

## 6. UI Components

### Core Layout

| Component | File | Purpose |
|-----------|------|---------|
| `Titlebar` | `Titlebar.tsx` | Custom frameless window titlebar with brand, palette trigger, window controls |
| `Sidebar` | `Sidebar.tsx` | Navigation rail: workspace switcher, session history, utility links |
| `Composer` | `Composer.tsx` | Message input: text, attachments, model picker, reasoning effort, mic |

### Chat Display

| Component | File | Purpose |
|-----------|------|---------|
| `MessageList` | `MessageList.tsx` | Conversation timeline: tasks, tool calls, thinking, subagents, todos |
| `ToolRow` | (inline) | Expandable tool call display with diff stats |
| `SubAgentRow` | (inline) | Sub-agent status with steer input |
| `InlineApproval` | (inline) | Tool approval prompt |

### System Components

| Component | File | Purpose |
|-----------|------|---------|
| `TerminalPane` | `TerminalPane.tsx` | Embedded PTY terminal via xterm.js |
| `CommandPalette` | `CommandPalette.tsx` | Spotlight-style fuzzy command search |
| `ActivityPanel` | `ActivityPanel.tsx` | Live "what's happening" strip |
| `ArtifactsBar` | `ArtifactsBar.tsx` | Shared artifact display |
| `ContextGauge` | `ContextGauge.tsx` | Circular SVG context window gauge |
| `ContextMeter` | `ContextMeter.tsx` | Linear context bar |
| `WorkspaceUsage` | `WorkspaceUsage.tsx` | Per-workspace usage panel |

### Primitives

| Component | File | Purpose |
|-----------|------|---------|
| `Toggle` | `Toggle.tsx` | Accessible switch (role="switch") |
| `Button` | `Button.tsx` | Variant/size button with forwardRef |
| `Modal` | `Modal.tsx` | Radix Dialog with Framer Motion |
| `Toast` | `Toast.tsx` | Pub-sub notification system |
| `Tooltip` | `Tooltip.tsx` | Radix Tooltip wrapper |
| `ErrorBoundary` | `ErrorBoundary.tsx` | Top-level React error boundary |
| `ImageViewer` | `ImageViewer.tsx` | Full-screen image lightbox |

### Design Token System

All components use CSS custom properties (`--cdx-*`):
- Colors: slate palette (neutral, no blue tint), accent violet
- Glass layers: 4 levels of backdrop-filter blur
- Typography: Geist/Inter (sans), Geist Mono/JetBrains Mono (mono)
- Spacing: 4px base grid
- Shadows: multi-layer with inset highlights
- Animations: named keyframes (fade, scale, slide, spin, pulse, glow)

---

## 7. Views & Routing

### Routing System (`lib/routes.ts`)

Hash-based routing (`window.location.hash`). No React Router. 9 views:

| ViewId | Workspace | Component |
|--------|-----------|-----------|
| `dashboard` | assistant | `Dashboard.tsx` |
| `code` | code | `CodeWorkspace.tsx` |
| `browser` | — | `BrowserView.tsx` |
| `telegram` | telegram | `TelegramView.tsx` |
| `whatsapp` | whatsapp | `WhatsAppView.tsx` |
| `knowledge` | — | `KnowledgeView.tsx` |
| `orchestrator` | — | `OrchestratorView.tsx` |
| `marketplace` | — | `MarketplaceView.tsx` |
| `settings` | — | `Settings.tsx` |

### Dashboard (`Dashboard.tsx`)

Primary chat interface for assistant workspace. Features:
- Streaming conversation with MessageList
- Composer with suggestions, model picker, mic
- Session history sidebar
- App launcher
- Episodic memory panel
- Embedded browser pane

### CodeWorkspace (`CodeWorkspace.tsx`)

Full IDE-like workspace:
- File tree with colored icons
- Monaco editor with ligatures, minimap
- Diff viewer for agent edits
- Terminal pane (kept mounted)
- Agent chat panel
- Resizable panels (persisted in localStorage)

### Settings (`Settings.tsx`)

8-tab settings page: Provider, Voice, Appearance, Telegram, WhatsApp, Search, Memory, About. Features VoiceStudio (TTS engine discovery, voice preview) and NIMCapabilityPanel (NVIDIA NIM model browser).

### Dynamic Island (`IslandView.tsx`)

Separate BrowserWindow (420×220, transparent, always-on-top):
- Glass morphism pill with status-colored border
- Mic toggle, barge-in, restore button
- Live transcript/activity panel
- Wave bar animation, breathing idle animation
- Earcons via WebAudio oscillators

### Other Views

- **BrowserView**: Embedded browser with clip/inspect mode, agent control indicator
- **AgentBrowserPane**: Shared right-docked browser host
- **WhatsAppView**: QR pairing, contacts, conversations, quarantine system
- **TelegramView**: Bot status, conversations, connection health
- **KnowledgeView**: Force-directed SVG graph + tree view, community detection
- **MarketplaceView**: MCP server install + ClawHub skills browser
- **OrchestratorView**: Swarm multi-agent view with phases, slices, findings, dependency graph

---

## 8. Hooks & State Management

### Architecture

No Zustand/Redux in renderer. All state via React hooks + IPC push subscriptions:
1. **Seed** from backend on mount (IPC invoke)
2. **Stay live** via push subscriptions (`codexa.on*`)
3. **Debounce** high-frequency events
4. **Guard** with `hasBridge` check
5. **Clean up** subscriptions in useEffect return

### Key Hooks

| Hook | Purpose |
|------|---------|
| `useAgentStream` | Primary data hook: reduces `agent:event` into timeline tasks |
| `useAgentControl` | Tracks agent-driven surface control (browser) |
| `useOrchestration` | Swarm state with seed + live stream |
| `useEpisodes` | Episodic memory with debounced refresh |
| `useKnowledge` | Knowledge graph with live `knowledge:changed` |
| `useApprovals` | Tool approval queue (React Context, app root) |
| `useUsageStats` | Persistent cross-workspace usage stats |
| `useContextWindow` | Active model's context window fill |
| `useActivitySnapshot` | Per-workspace activity |
| `useBackgroundActivity` | Toast notifications for background events |
| `useChannelHealth` | Per-channel health (voice/telegram/whatsapp) |
| `useContinuousListen` | Continuous mic capture with energy VAD |
| `useMicCapture` | Push-to-talk mic capture |
| `useProviderControls` | Model + reasoning effort controls |
| `useSettings` | Settings load/save with live updates |
| `useStickToBottom` | Auto-scroll with user-scroll detection |
| `useFullAccess` | Ask/Full-access toggle (localStorage-persisted) |
| `useArtifacts` | Live artifact view with fallback heuristic |
| `useVoicePlayback` | Audio playback with crossfade and barge-in |

### IPC Bridge Pattern

```
Main Process → ipcRenderer.on() → Preload (contextBridge) → window.codexa → Renderer hooks
```

---

## 9. Database & Repositories

### DatabaseService (`src/main/core/DatabaseService.ts`)

Singleton SQLite connection at `~/.config/codexa/codexa.db`:
- WAL mode, foreign keys ON, 5s busy timeout
- 17 schema migrations (all additive, transactional)
- `addColumnIfMissing()` for idempotent DDL

### Schema (17 tables)

| Table | Purpose |
|-------|---------|
| `sessions` | Chat sessions |
| `messages` | Ordered message log with tool trail metadata |
| `conversation_sessions` | Conversation key → session ID mapping |
| `episodes` | Episodic memory (completed tasks) |
| `usage` | Cumulative per-session token/cost totals |
| `usage_events` | Append-only usage ledger |
| `whatsapp_contacts` | WhatsApp contact registry |
| `whatsapp_messages` | WhatsApp message history |
| `whatsapp_outbox` | Queued outbound replies |
| `whatsapp_dead_letters` | Failed inbound turns |
| `artifacts` | Named, versioned work products |
| `artifact_versions` | Superseded artifact history |
| `subagent_results` | Sub-agent completion records |
| `marketplace` | Installed MCP servers + skills |
| `kg_nodes` | Knowledge graph nodes (9+ types) |
| `kg_edges` | Knowledge graph edges (20+ relations) |
| `kg_node_sources` | Provenance tracking |
| `kg_extract_state` | Incremental extraction cursors |
| `kg_nodes_fts` | FTS5 full-text search |
| `memory_embeddings` | Vector store for semantic retrieval |
| `orch_runs/slices/edges/findings` | Orchestration state |

### Repositories (10)

| Repository | Tables | Key Pattern |
|------------|--------|-------------|
| `SessionRepository` | sessions, conversation_sessions | Activity-based ordering |
| `MessageRepository` | messages | Content/meta byte-clamping |
| `EpisodeRepository` | episodes | Ring-buffer (2K/workspace) |
| `UsageRepository` | usage, usage_events | 2-year retention |
| `WhatsAppRepository` | whatsapp_* | 4 transactions, ring-buffers |
| `ArtifactRepository` | artifacts, artifact_versions | Versioned put with archive |
| `KnowledgeRepository` | kg_* | Entity resolution, FTS, degree-first ranking |
| `MarketplaceRepository` | marketplace | ON CONFLICT upsert |
| `OrchestrationRepository` | orch_* | DELETE old + INSERT new |
| `RetrievalRepository` | memory_embeddings | Vector cosine scan |
| `SubAgentResultsRepository` | subagent_results | Append-only |

### Knowledge Graph System

- **Entity Resolution**: findByProp → findByNormName → insert/reinforce
- **Extraction**: Heuristic, no-LLM. Captures tool calls immediately, backfills on boot
- **Graph Query**: Degree-first ranking, recursive CTE neighborhood (3 hops, 120 node limit)
- **FTS**: Tokenized prefix match with LIKE fallback
- **Privacy**: Owner-private nodes excluded from contact surfaces

### Memory Subsystem

- **MemoryService**: In-process short-term memory with structured digest (no LLM)
- **EpisodeService**: Episodic + procedural memory with deterministic summaries
- **RetrievalService**: Semantic retrieval via embedding + cosine similarity

### Embedding & Retrieval

- **EmbeddingService**: OpenAI-compatible `/embeddings` endpoint
- **RetrievalService**: Linear cosine scan over bounded candidates (800 max)
- **Vector storage**: Raw Float32 BLOBs in SQLite

---

## 10. Services Layer

### Messaging Bridges

| Service | File | Lines | Features |
|---------|------|-------|----------|
| `TelegramBridge` | `TelegramBridge.ts` | 660 | Grammy bot, long-polling, watchdog timers, chunked sends |
| `WhatsAppBridge` | `WhatsAppBridge.ts` | 1275 | Baileys multi-device, QR pairing, per-JID FIFO lanes, quarantine system |

### Core Services

| Service | File | Lines | Purpose |
|---------|------|-------|---------|
| `ChatService` | `ChatService.ts` | 424 | Entry point for agent turns, session management, memory scoping |
| `SessionService` | `SessionService.ts` | 650 | Session lifecycle, transcripts, dual-write persistence |
| `ApprovalService` | `ApprovalService.ts` | 124 | Tool execution gatekeeper (destructive tools require approval) |
| `IdentityService` | `IdentityService.ts` | 384 | Owner profile, contacts, memories, conversation summaries |
| `WorkspaceService` | `WorkspaceService.ts` | 151 | Active workspace tracking, rate-limited switches |
| `FileService` | `FileService.ts` | 213 | Filesystem access with PathValidator firewall |
| `TerminalService` | `TerminalService.ts` | 305 | PTY management (node-pty → script → piped shell) |
| `SearchEngineService` | `SearchEngineService.ts` | 258 | SearXNG lifecycle (auto-start Podman/Docker container) |
| `AppIndexer` | `AppIndexer.ts` | 81 | Linux .desktop file parsing |
| `DesktopController` | `DesktopController.ts` | 446 | X11 automation via xdotool/ImageMagick |
| `IslandController` | `IslandController.ts` | — | Dynamic Island state management |

### Utility Modules

| File | Purpose |
|------|---------|
| `contactMessages.ts` | Generic messages for external contacts |
| `phoneCountry.ts` | JID → phone/country metadata (100+ calling codes) |
| `signalLogFilter.ts` | Suppress libsignal crypto noise |

---

## 11. Security Layer

### SecurityGateway (`SecurityGateway.ts`, 224 lines)

Central facade composing all security primitives. Frozen after construction via `seal()`. Includes audit trail ring buffer (1000 entries).

### Path Validation (`PathValidator.ts`, 286 lines)

- Resolves symlinks, enforces granted roots (max 32)
- Blocks `/etc`, `/sys`, `/proc`, `/boot`, `/dev`, etc.
- Blocks `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, etc.
- Rejects device files, FIFOs, sockets
- Rejects sensitive filenames (`.env*`, `id_rsa*`, `*.pem`, `*.key`)

### SSRF Prevention (`SafeFetch.ts`, 539 lines)

- DNS resolution + IP firewall (public unicast only)
- Connection pinning via undici Agent (prevents DNS rebinding)
- Blocks internal service ports (Redis, MongoDB, PostgreSQL, etc.)
- Manual redirect following with per-hop re-validation
- Hard body-size cap (4MB text / 16MB binary)

### Input Sanitization (`InputSanitizer.ts`, 139 lines)

- Prototype-pollution defense (strips `__proto__`, `constructor`, `prototype`)
- Depth limits (64), node count caps (50K), string length limits (1MB)
- Control character stripping

### Environment Scrubbing (`EnvScrubber.ts`, 240 lines)

- 5 detection layers: segment matching, exact keys, prefixes, value heuristics, text redaction
- Strips API keys, tokens, cloud credentials from child process environments
- 58 exact secret keys, 19 segments, 3 prefix patterns

### MCP Command Validation (`McpCommandValidator.ts`, 227 lines)

- Allow-list: `npx`, `node`, `uvx`, `python`, `python3`
- Blocks shell metacharacters, eval flags, debugger flags, path traversal
- Env key validation (18 dangerous keys blocked)

### IPC Security

- **IpcSenderGuard**: Verifies sender is main frame from app entry point
- **IpcGuard**: Per-channel rate limiting, payload size limits, sender lockout
- **RateLimiter**: Sliding-window with GC, 10K key cap

---

## 12. Shared Modules

| File | Lines | Purpose |
|------|-------|---------|
| `ipc.ts` | 838 | IPC channel constants, DTO types, `CodexaApi` interface (~100 channels) |
| `types.ts` | 526 | Core domain types: WorkspaceId, ChatMessage, AgentEvent (14 variants), KG types |
| `settings.ts` | 419 | Zod settings schema with 30+ voice fields, operational limits |
| `events.ts` | 133 | BusEvents map (35+ event types for internal pub/sub) |
| `orchestration.ts` | 184 | Swarm contract: phases, slices, findings, edges, locks |
| `logger.ts` | 64 | Structured logger with file sink support |
| `catalog.ts` | 106 | Curated MCP server catalog (8 starter servers) |

---

## 13. Configuration

| File | Purpose |
|------|---------|
| `package.json` | Identity, scripts, 30+ dependencies |
| `tsconfig.json` | Strict mode, ES2022, bundler resolution, `@shared/*` alias |
| `electron.vite.config.ts` | 3-target build: main (externalized), preload, renderer (2 HTML entries) |
| `electron-builder.yml` | Linux AppImage + deb, npmRebuild for native modules |
| `eslint.config.js` | ESLint 9 flat config: TypeScript, React, React Hooks |
| `vitest.config.ts` | Node environment, `src/__tests__/**/*.test.ts` |
| `.gitignore` | 51 lines: node_modules, .venv, out, release, data.db, etc. |
| `AGENT.md` | Agent system overview |
| `ARCHITECTURE.md` | 100-agent Hive architecture (design document) |

---

## 14. File Tree

```
src/
├── main/                          # Electron main process
│   ├── index.ts                   # Entry point (236 lines)
│   ├── contracts.ts               # 30+ interfaces, KEYS registry (1222 lines)
│   ├── backend/
│   │   ├── createBackend.ts       # Composition root (718 lines)
│   │   ├── ipc.ts                 # IPC handlers (480 lines)
│   │   └── artifactStore.ts       # Bus-notifying artifact wrapper (54 lines)
│   ├── di/
│   │   └── Container.ts           # DI container (63 lines)
│   ├── windows/
│   │   ├── mainWindow.ts          # Main BrowserWindow (49 lines)
│   │   ├── islandWindow.ts        # Island BrowserWindow (56 lines)
│   │   └── lockdown.ts            # Security lockdown (237 lines)
│   ├── security/
│   │   ├── SecurityGateway.ts     # Facade (224 lines)
│   │   ├── PathValidator.ts       # Filesystem firewall (286 lines)
│   │   ├── SafeFetch.ts           # SSRF prevention (539 lines)
│   │   ├── InputSanitizer.ts      # Prototype-pollution defense (139 lines)
│   │   ├── EnvScrubber.ts         # Secret env scrubbing (240 lines)
│   │   ├── McpCommandValidator.ts # MCP command allow-list (227 lines)
│   │   ├── IpcSenderGuard.ts      # Sender verification (191 lines)
│   │   ├── IpcGuard.ts            # IPC authorization (231 lines)
│   │   ├── RateLimiter.ts         # Sliding-window limiter (110 lines)
│   │   └── index.ts               # Barrel export (21 lines)
│   ├── provider/
│   │   ├── ProviderService.ts     # Provider orchestrator
│   │   ├── anthropic.ts           # Anthropic adapter
│   │   ├── openai.ts              # OpenAI adapter
│   │   ├── stream.ts              # SSE parser
│   │   ├── wire.ts                # Transport helpers
│   │   ├── resolve.ts             # Capability resolution
│   │   ├── conversation.ts        # Context fitting
│   │   ├── tokens.ts              # Token budgeting
│   │   ├── TokenService.ts        # Token estimation
│   │   ├── contextWindow.ts       # Window detection
│   │   ├── profile.ts             # ModelProfile + provenance
│   │   ├── types.ts               # Wire shapes
│   │   ├── registry.data.ts       # Curated model data
│   │   ├── modelRegistry.ts       # Pattern detection
│   │   ├── resolveDefaultModel.ts # Default selection
│   │   ├── reasoning.ts           # Effort helpers
│   │   └── semaphore.ts           # Concurrency control
│   ├── agent/
│   │   ├── tools/
│   │   │   ├── ToolRegistry.ts    # Central registry (174 lines)
│   │   │   ├── index.ts           # Barrel + createBuiltinTools
│   │   │   └── builtin/           # 16 tool files
│   │   ├── mcp/
│   │   │   └── McpService.ts      # MCP client manager (564 lines)
│   │   └── subAgentModelSelect.ts # Model tier picker (151 lines)
│   ├── voice/
│   │   ├── VoiceEngine.ts         # Voice orchestrator
│   │   ├── stt/SpeechToText.ts    # STT worker
│   │   ├── WakeWordEngine.ts      # Wake word detection
│   │   ├── runtime/               # Voice runtime (5 files)
│   │   └── plugins/               # TTS plugins (7 files)
│   ├── memory/
│   │   ├── MemoryService.ts       # Short-term memory
│   │   ├── EpisodeService.ts      # Episodic memory
│   │   └── RetrievalService.ts    # Semantic retrieval
│   ├── embedding/
│   │   └── EmbeddingService.ts    # Text embeddings
│   ├── knowledge/
│   │   ├── KnowledgeExtractor.ts  # Heuristic extraction
│   │   └── UserSignals.ts         # Preference detection
│   ├── db/repositories/           # 10 repository files
│   ├── chat/
│   │   ├── ChatService.ts         # Agent turn entry (424 lines)
│   │   ├── SessionService.ts      # Session lifecycle (650 lines)
│   │   └── ApprovalService.ts     # Tool approval gate (124 lines)
│   ├── identity/
│   │   └── IdentityService.ts     # Owner/contact/memory (384 lines)
│   ├── services/
│   │   ├── TelegramBridge.ts      # Telegram bot (660 lines)
│   │   ├── WhatsAppBridge.ts      # WhatsApp bridge (1275 lines)
│   │   ├── FileService.ts         # Filesystem access (213 lines)
│   │   ├── TerminalService.ts     # PTY management (305 lines)
│   │   └── utility files
│   ├── search/
│   │   └── SearchEngineService.ts # SearXNG lifecycle (258 lines)
│   ├── system/
│   │   ├── AppIndexer.ts          # Desktop app indexing (81 lines)
│   │   └── DesktopController.ts   # X11 automation (446 lines)
│   ├── workspace/
│   │   └── WorkspaceService.ts    # Workspace tracking (151 lines)
│   └── island/
│       └── IslandController.ts    # Island state management
├── preload/
│   └── index.ts                   # IPC bridge (153 lines, 90+ methods)
├── renderer/
│   ├── main/
│   │   ├── main.tsx               # React bootstrap
│   │   ├── App.css                # Root layout grid
│   │   ├── components/            # 20 component files
│   │   ├── views/                 # 12 view files
│   │   ├── hooks/                 # 22 hook files
│   │   └── lib/                   # 10 utility files
│   ├── island/
│   │   ├── island.tsx             # Island entry
│   │   ├── IslandView.tsx         # Island UI
│   │   ├── island.css             # Island styles
│   │   └── earcons.ts             # Sound cues
│   ├── island.html                # Island HTML entry
│   └── theme.css                  # Design token system
├── shared/
│   ├── ipc.ts                     # IPC contract (838 lines)
│   ├── types.ts                   # Domain types (526 lines)
│   ├── settings.ts                # Settings schema (419 lines)
│   ├── events.ts                  # Bus events (133 lines)
│   ├── orchestration.ts           # Swarm contract (184 lines)
│   ├── logger.ts                  # Logger (64 lines)
│   └── catalog.ts                 # MCP catalog (106 lines)
├── __tests__/                     # 41 test files
└── evals/                         # 9 evaluation files
```

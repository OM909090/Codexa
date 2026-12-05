# Codexa Backend Architecture

> Evidence-based architectural blueprint derived directly from source inspection of `src/main/`, `src/preload/`, and `src/shared/`.
> Note: The unrelated `ARCHITECTURE.md` file in the repository root describes a separate "Hive" 100-agent architecture; this document reflects the actual Codexa desktop backend.

## 1. Runtime Topology & Process Model

Codexa is an **Electron + React + TypeScript + SQLite** local-first AI desktop platform running on Node.js 22 / Electron 42 (`electron-vite` build pipeline).

```
┌────────────────────────────────────────────────────────────────────────────┐
│ Electron Main Process (src/main/index.ts → createBackend.ts)               │
│                                                                            │
│  ┌─────────────────────┐   ┌─────────────────────┐   ┌──────────────────┐ │
│  │ IPC Control Plane   │   │ Voice Call Gateway  │   │ Messaging Bridges│ │
│  │ ipc.ts (220 handle) │   │ CallGatewayServer   │   │ TelegramBridge   │ │
│  │ RendererFanout (45) │   │ HTTP + WS (:8787)   │   │ WhatsAppBridge   │ │
│  └──────────┬──────────┘   └──────────┬──────────┘   └────────┬─────────┘ │
│             └─────────────────────────┼───────────────────────┘           │
│                                       ▼                                   │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │ ServiceContainer (DI) + EventBus + SecurityGateway + ConfigService  │  │
│  │  ├─ ChatService / SessionService / TeamService                      │  │
│  │  ├─ Agent Runtime: Orchestrator + ToolRegistry + SubagentManager    │  │
│  │  ├─ Provider Layer: ProviderService → ProviderGateway (cooldown,    │  │
│  │  │   hostBreaker, semaphore, wire preflight, streaming)             │  │
│  │  ├─ Knowledge & Memory: MemoryService, KnowledgeService,            │  │
│  │  │   MemoryBookService, QdrantBackend, LightRagBackend              │  │
│  │  ├─ Voice Pipeline: VoiceRuntime, SpeechToText, ChatterboxCloud,    │  │
│  │  │   Kokoro/Piper/Edge plugins, CallOrchestrator                    │  │
│  │  └─ Git & Workspace: GitService (worktrees), WorkspaceGitService    │  │
│  └────────────────────────────────────┬────────────────────────────────┘  │
│                                       ▼                                   │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │ Persistence: DatabaseService (better-sqlite3, WAL, FK=ON, v43)      │  │
│  │ 54 tables · 86 indexes · 21 repositories                            │  │
│  └─────────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────────┘
         ▲ IPC (contextBridge: window.codexa)          ▲ HTTP/WS (LAN)
┌────────┴──────────────────────────────┐    ┌─────────┴───────────────────┐
│ Sandboxed Electron Renderers          │    │ Companion Mobile Client     │
│ - Main Workspace Window               │    │ - Android Call App          │
│ - Dynamic Island Window               │    │   (Bearer + x-codexa-device)│
└───────────────────────────────────────┘    └─────────────────────────────┘
```

## 2. Module & Layer Boundaries

| Layer | Directory / Key Files | Responsibility |
| --- | --- | --- |
| **Bootstrap & DI** | `src/main/index.ts`, `src/main/backend/createBackend.ts`, `src/main/core/ServiceContainer.ts`, `src/main/contracts.ts` | Constructs singleton services in dependency order, seals `SecurityGateway`, registers LIFO disposables, attaches IPC handlers. |
| **IPC & Preload Bridge** | `src/shared/ipc.ts`, `src/main/backend/ipc.ts`, `src/main/core/RendererFanout.ts`, `src/preload/index.ts` | 265 typed channels (220 request/response `ipcMain.handle`, 45 `RendererFanout` event forwards). Every handler enforces sender/window policy (`IpcWindowPolicy.ts`). |
| **Security & Validation** | `src/main/security/` (`PathValidator.ts`, `SecurityGateway.ts`, `SafeFetch.ts`, `RateLimiter.ts`, `IpcWindowPolicy.ts`, `EnvScrubber.ts`, `CommandPolicy.ts`) | Filesystem root jailing, DNS-pinned outbound SSRF firewall, configured-endpoint validation, sliding-window rate limits, secret redaction. |
| **Agent Runtime** | `src/main/agent/Orchestrator.ts`, `src/main/agent/tools/`, `src/main/agent/SubagentManager.ts`, `src/main/agent/ContextManager.ts` | Multi-step tool-calling loop, context window accounting & compaction, tool group lazy-loading (`load_tools`), approval gating, artifact streaming. |
| **Provider Layer** | `src/main/provider/` (`ProviderService.ts`, `gateway.ts`, `ProviderCooldown.ts`, `hostBreaker.ts`, `semaphore.ts`, `wire.ts`) | Unified OpenAI-compatible + Anthropic Messages transport, per-model cooldown, host circuit breaker, global concurrency semaphore, image/schema preflight. |
| **Persistence** | `src/main/core/DatabaseService.ts`, `src/main/db/repositories/` (20 repos), `src/main/calls/CallRepository.ts` | Local SQLite store (`~/.config/codexa/data.db` on POSIX, `%APPDATA%\Codexa\data.db` on Windows) with schema migrations v1–v43. |
| **Calls & Voice** | `src/main/calls/` (`CallOrchestrator.ts`, `CallGatewayServer.ts`, `CallVoiceSession.ts`, `CallAudioBridge.ts`, `SettingsVoicePorts.ts`), `src/main/voice/` | Decoupled phone call control plane (`:8787`), state machine, device pairing, PCM audio frame bridge, local/cloud STT & TTS pipelines. |
| **Messaging Channels** | `src/main/services/TelegramBridge.ts`, `src/main/services/WhatsAppBridge.ts`, `src/main/services/TeamService.ts` | External channel bridges (Grammy Telegram bot, Go WhatsApp bridge) with allowlists, master/worker isolation, and multi-agent team orchestration. |
| **Git & Worktrees** | `src/main/services/GitService.ts`, `src/main/services/WorkspaceGitService.ts`, `src/main/services/GitWatcher.ts` | Isolated agent worktree lifecycle, read-only merge feasibility checks (Git ≥ 2.38 `--write-tree` + Git < 2.38 3-way `merge-tree` fallback), Source Control UI backend. |
| **Shared Primitives** | `src/shared/` (`types.ts`, `ipc.ts`, `settings.ts`, `callModel.ts`, `logger.ts`, `swallow.ts`, `utils.ts`) | Zero-dependency shared contracts, validators, and pure utilities (`errorMessage`, `isPlainObject`, `escapeRegExp`, `sleep`, `slugify`, `clamp01`). |

## 3. Architectural Strengths & Structural Monoliths

### Verified Strengths
- **Zero runtime circular dependencies** across `src/main/`.
- **Strict IPC parity lock**: `src/__tests__/ipc-contract-completeness.test.ts` proves 100% bijection across `IPC`, `ipc.ts`, `preload/index.ts`, and `RendererFanout.ts`.
- **Fail-closed security posture**: `SecurityGateway.seal()` freezes validators at startup; `SafeFetch` pins resolved IPs via `undici.Agent`; `ConfigService` encrypts secret leaves at rest via Electron `safeStorage`.
- **LIFO disposable lifecycle**: `ServiceContainer.dispose()` tears down services in reverse registration order, keeping `EventBus` alive until downstream disposers complete.

### Monolith Hotspots (Future Decomposition Targets)
1. `src/main/services/WhatsAppBridge.ts` (~5,730 LOC)
2. `src/main/services/TeamService.ts` (~5,420 LOC)
3. `src/main/agent/Orchestrator.ts` (~4,990 LOC)
4. `src/main/contracts.ts` (~3,130 LOC)
5. `src/main/backend/createBackend.ts` (~2,669 LOC)
6. `src/main/backend/ipc.ts` (~2,632 LOC)
7. `src/main/services/TelegramBridge.ts` (~2,412 LOC)
8. `src/main/services/WorkspaceGitService.ts` (~1,838 LOC)
9. `src/main/core/DatabaseService.ts` (~1,765 LOC)
10. `src/main/provider/ProviderService.ts` (~1,765 LOC)

# Task 3.1 — Feature Inventory Index (read-only, audit evidence)

Scope: workspace `/home/om/Desktop/antigravity` (Electron main/preload/renderer,
agent orchestration, model/provider infra, tool execution, MCP, swarm, memory,
knowledge graph, embeddings, workspace, sessions, browser/computer-use, voice,
video, WhatsApp/Telegram, filesystem/terminal, persistence, artifacts, IPC,
security, UI, `codexa-android` connections, context/system instructions).

Method: static enumeration only. No production code written, no code modified,
no secrets collected (all evidence redacted). Shells live in `system-maps/`.
Missing shell fields are themselves findings (marked `MISSING → F-xx`).

Feature count: **28** (checklist expanded: browser/computer-use → 2,
WhatsApp/Telegram → 2, filesystem/terminal → 2, main/preload/renderer → 3).

Preservation note: repo-root `VERIFICATION_MATRIX.md` / `SCORECARD.md` /
`BLOCKERS.md` are intentionally NOT created here (preservation 3.8 pins their
absence until task 3.8; exploration probe 7 therefore still FAILs as expected).
No `ToolCard.tsx`, no `SnapshotMapping.ts`, no batched-edit primitive added
(probe 5/6 still FAIL as expected). Healthy legs untouched (`read_file paths`
batch read, `callModel.ts` state machine, redaction, jail).

## Coverage checklist → shell map

| # | Feature | Owner / code paths | Shell |
|---|---------|--------------------|-------|
| 1 | electron-main | `src/main/index.ts`, `windows/`, `backend/`, `core/LifecycleManager.ts`, `core/ProcessLifecycleCoordinator.ts`, `di/Container.ts` | 01-electron-platform.md SM-01 |
| 2 | electron-preload | `src/preload/index.ts` | 01 SM-02 |
| 3 | electron-renderer-shell | `src/renderer/main/main.tsx`, `App.tsx`, `components/BootOverlay.tsx`, `Titlebar.tsx`, `lib/api.ts` | 01 SM-03 |
| 4 | agent-orchestration | `src/main/agent/Orchestrator.ts`, `AgentControlCoordinator.ts`, `loopDetector.ts`, `agentWorkspace.ts`, `types.ts` | 02-agent-runtime.md SM-04 |
| 5 | tool-execution | `src/main/agent/tools/ToolRegistry.ts`, `tools/builtin/` (32 tools), `toolGroups.ts`, `argShapes.ts`, `chat/ApprovalService.ts` | 02 SM-05 |
| 6 | context-system-instructions | `src/main/agent/context/` (ContextAssembler, systemPrompt, contextLedger, compactionSummarizer, handoff, volatileBudget), `shared/contextFill.ts` | 02 SM-06 |
| 7 | model-provider-infra | `src/main/provider/` (ProviderService, gateway, anthropic/openai, modelRegistry, stream, cooldown, hostBreaker, semaphore, cost) | 03-providers-integrations.md SM-07 |
| 8 | mcp-integration | `src/main/agent/mcp/McpService.ts`, `marketplace/McpDiscoveryService.ts`, `mcpRegistryClient.ts`, `mcpRisk.ts`, `tools/builtin/McpDiscoveryTools.ts`, `db/repositories/McpRegistryRepository.ts` | 03 SM-08 |
| 9 | swarm | `src/main/swarm/` (SwarmService, AgentRunner, dag, git, toolPolicy), `tools/builtin/SwarmTools.ts`, `renderer/views/swarm/` | 03 SM-09 |
| 10 | memory | `src/main/memory/` (MemoryService, WorkingMemoryService, EpisodeService, LongTermProfileService, RecipeService) | 04-state-data.md SM-10 |
| 11 | knowledge-graph | `src/main/knowledge/` (KnowledgeService, Gateway, Extractor, fuse, rank, evidence) + `fabric/` (KnowledgeFabric, Bridge, Ingestor, LightRag/Qdrant) | 04 SM-11 |
| 12 | embeddings | `src/main/memory/embedding/` (embedWithin, localEmbedder, vectorMath), `memory/EmbeddingService.ts`, `db/repositories/EmbeddingRepository.ts` | 04 SM-12 |
| 13 | workspace | `src/main/workspace/WorkspaceService.ts`, `agent/tools/workspaceRoots.ts`, `backend/workspaceScope.ts`, `shared/types.ts` workspace predicates | 04 SM-13 |
| 14 | sessions | `src/main/chat/SessionService.ts`, `SessionJournal.ts`, `Conversation` (`provider/conversation.ts`), `db/repositories/SessionRepository.ts` | 04 SM-14 |
| 15 | persistence | `src/main/core/DatabaseService.ts`, `ConfigService.ts`, `core/paths.ts`, `db/repositories/` (17 repos), `core/migrations/` | 04 SM-15 |
| 16 | artifacts | `src/main/backend/artifactStore.ts`, `agent/artifactStream.ts`, `db/repositories/ArtifactRepository.ts`, `tools/builtin/ArtifactTools.ts`, `renderer/.../ArtifactsBar.tsx`, `views/ArtifactPane.tsx` | 04 SM-16 |
| 17 | browser | `src/main/browser/BrowserOsEngine.ts`, `browserOsPorts.ts`, `tools/builtin/BrowserEngineTools.ts`, `renderer/views/BrowserView.tsx`, `AgentBrowserPane.tsx` | 05-io-channels.md SM-17 |
| 18 | computer-use | `src/main/system/ComputerUseEngine.ts`, `tools/builtin/ComputerUseTools.ts` | 05 SM-18 |
| 19 | voice | `src/main/voice/` (LiveVoiceEngine, DictationService, WakeWordEngine, runtime/, stt/, plugins/ ×9, ttsFallback), `calls/CallVoiceSession.ts`, `CallAudioBridge.ts`, `renderer/main/audio/` | 05 SM-19 |
| 20 | video | `src/main/remotion/` (RemotionEngine, RemotionRuntime), `tools/builtin/RemotionTools.ts`, `RenderDocumentTools.ts`, `renderer/views/RenderDock.tsx` | 05 SM-20 |
| 21 | whatsapp | `src/main/services/WhatsAppBridge.ts`, `services/whatsapp/`, `services/messaging/`, `db/repositories/WhatsAppRepository.ts`, `renderer/views/WhatsAppView.tsx` | 05 SM-21 |
| 22 | telegram | `src/main/services/TelegramBridge.ts`, `renderer/views/TelegramView.tsx` | 05 SM-22 |
| 23 | filesystem | `src/main/services/FileService.ts`, `tools/builtin/FileTools.ts` (read/list/write/edit), `security/PathValidator.ts` | 05 SM-23 |
| 24 | terminal | `src/main/services/TerminalService.ts`, `tools/builtin/ShellTools.ts`, `security/commandSandbox.ts`, `renderer/.../TerminalPane.tsx` | 05 SM-24 |
| 25 | ipc-event-bus | `src/main/backend/ipc.ts`, `createBackend.ts`, `core/EventBus.ts`, `core/RendererFanout.ts`, `core/channelHealth.ts`, `shared/ipc.ts`, `shared/events.ts` (BusEvents) | 06-crosscutting-android.md SM-25 |
| 26 | security | `src/main/security/` (14 modules: EnvScrubber, InputSanitizer, IpcGuard, IpcSenderGuard, IpcWindowPolicy, McpCommandValidator, PathValidator, PermissionPolicy, RateLimiter, RendererEntryTrust, SafeFetch, SecurityGateway, commandSandbox), `shared/untrusted.ts`, `shared/logger.ts` | 06 SM-26 |
| 27 | ui-surfaces | `src/renderer/main/components/` (~30), `views/` (Dashboard, ControlRoomView, Settings, KnowledgeView, MarketplaceView, CodeWorkspace, Whiteboard, FileViewerPane), `hooks/` (~40), `chat/ChatService.ts`, `live/` | 06 SM-27 |
| 28 | codexa-android-connections | `src/main/calls/` (CallGatewayServer, GatewayDelivery, CallOrchestrator, CallRepository, CallAgentTurn, SettingsVoicePorts) + `codexa-android/app/src/main` (34 Kotlin files: CallUiState.kt, CallModel.kt, GatewayClient, CallRepository, audio, screens) | 06 SM-28 |

## Key findings (inventory-level; detailed per-shell)

- F-01 CallUiState gap: desktop `src/shared/callModel.ts` has `CallStatus`
  (requested/ringing/active/…) but NO `CallUiState` Idle/Requesting/Live/Unknown
  type; only Android has `CallUiState.kt`. Gateway device projection omits
  `agentSpeaking`/`reconnecting`, no `Unknown` handling. (probes 1/5)
- F-02 False-completion gate missing: no `effectObserved`/`observeBeforeAssert`/
  `readBack` token in `Orchestrator.ts`; no `intentPreservedAcrossRetry` gate.
  (probe 2)
- F-03 Liveness fields missing: `ChannelHealth` = `{channel,status,detail,at}`;
  no heartbeat/media-flow/supervision fields in `shared/types.ts` or
  `core/channelHealth.ts`. (probe 3)
- F-04 Ownership/isolation gates missing: no single-source-of-truth ownership
  table; no `crossWorkspaceIsolation`/`relationshipsPreserved` tokens in
  Memory/Workspace/Orchestrator. (probe 4)
- F-05 Android snapshot mapping unmapped: no `SNAPSHOT_MAPPING.md` /
  `SnapshotMapping.ts` artifact; direction/status/context rules unverified.
  (probe 5)
- F-06 Batch-tooling gap: `read_file paths` batch read exists (healthy leg);
  NO batched-edit primitive, NO `ToolCard`/`ToolCallCard` component. (probe 6)
- F-07 Matrix/scorecard/blockers pending by design (created in 3.8, verified in
  3.10). Not a regression — preservation 3.8 pins absence now. (probe 7)
- F-08 Stray file: `src/main/calls/drive-incoming.tmp.ts` — temp file committed
  inside calls/ subsystem; owner/content unreviewed → hygiene finding for 3.8
  (report-only; NOT deleted in this task per repair policy).

Evidence basis: 235 test files under `src/__tests__/`, 34 Kotlin files under
`codexa-android/app/src/main`, 32 builtin tool modules, 17 DB repositories,
14 security modules, BusEvents map (`src/shared/events.ts`), IPC contract
(`src/shared/ipc.ts`, 1586 lines), call domain (`src/shared/callModel.ts`).

# Task 3.2 — IPC graph (main ↔ preload ↔ renderer + gateway ↔ Android, read-only)

Contract: `src/shared/ipc.ts` (~120 channels, IPC const + DTOs + CodexaApi).
Bridge: `src/preload/index.ts` (exactly one global `window.codexa`).
Handlers: `src/main/backend/ipc.ts` (thin controllers: validate → own service → DTO).
Push: `core/RendererFanout.ts` FORWARDS bus→IPC 1:1 (+ fail-closed routes).
Renderer: `renderer/main/lib/api.ts` (`codexa: CodexaApi = window.codexa`, `hasBridge`).
Guards: `IpcGuard` + `IpcSenderGuard` + `IpcWindowPolicy` + `RendererEntryTrust`.
No code changed.

## A. main ↔ preload ↔ renderer channels (invoke → handler → owner)

| # | Channel(s) | Renderer API | Main owner | Schema/version/timeout/recovery |
|---|-----------|--------------|------------|----------------------------------|
| I-01 | `app:ping`, `renderer:ready`, `log:client` | ping, rendererReady, logClient | core | Versioning implicit (D-09). renderer:ready replays queued errors |
| I-02 | `app:error` push | onAppError | ErrorReporter → fanout | Fail-loud toast; retained ring (200) + counters |
| I-03 | `settings:get/save/changed` | getSettings, saveSettings, onSettingsChanged | ConfigService | Redacted DTOs; secret `***` round-trip safe |
| I-04 | `window:control`, `island:set-mode/state` | windowControl, setIslandMode, onIslandState | windows/, IslandController | Island mode persistent/pinned |
| I-05 | `chat:send/send-to-workspace/cancel/cancel-workspace/revert-to` + `agent:event/control` pushes | sendTask*, cancelTask*, revertConversationTo, onAgentEvent, onAgentControl | Orchestrator + ChatService | Approval separated; cancel seal; revert truncates + rebuilds |
| I-06 | `workspace:switch/active-changed` + `permissions:get/set` | switchWorkspace, onWorkspaceActiveChanged, get/setFullAccess | WorkspaceService | whatsapp never Full-Access (pinned) |
| I-07 | `session:list/list-state/messages/children/new/restore/restore-workspace/delete/created/history/deleted` | listSessions…deleteSession, onSession* | SessionService | FK-safe delete; divergence detection; childCreated anti-wipe |
| I-08 | `usage:total/session/lastTurn/stats`, `context:state`, `compaction:report`, `episodes:list` | getUsage*, getContextState, getCompactionReport, listEpisodes | UsageRepository, ledger, EpisodeService | Meter seeded from ledger peak |
| I-09 | `artifacts:list`, `artifact:export`, `file:open/get-open` | listArtifacts, exportArtifact, onFileOpen | artifactStore, FileViewer | Scoped refresh off artifact:changed |
| I-10 | `marketplace:*` (13) + `marketplace:changed` | getMarketplaceCatalog…deleteSkill, onMarketplaceChanged | MarketplaceService, McpDiscoveryService | Install gate: persist-disabled→connect→health→enable else rollback |
| I-11 | `models:list/active`, `apps:list` | listModels, getActiveModel, listApps | ProviderService | No stale cache (no-store + headers) |
| I-12 | `generation:list/revert` | listRevertableGenerations, revertGeneration | GenerationSnapshotService | Snapshot/revert of file-touching runs |
| I-13 | `project:open/open-path/recents`, `file:read/write/tree`, `workspace:files-list/open-file`, `whiteboard:*` (6) | openProject*, readFile, writeFile, getFileTree, listWorkspaceFiles…, whiteboard* | FileService, FileTools, WhiteboardWatcher/Buffer | Jail-enforced; whiteboard debounced + buffered pre-mount |
| I-14 | `terminal:create/input/resize/kill/data` | createTerminal…onTerminalData | TerminalService | `terminal:data` ROUTED per-terminal (fail-closed DROP, never broadcast) |
| I-15 | voice control/state/audio/transcript/notice + dictate + benchmark + `voice:play/flush` | voiceControl…onVoice*, dictate, benchmarkVoice | LiveVoiceEngine, STT/TTS plugins | `voice:play` ROUTED (confidential clip); flush hard-clears |
| I-16 | `call:pairing-code/gateway-info/list/devices/end/state` | createCallPairingCode, callGatewayInfo, callList, callDevices, callEnd, onCallState | CallGatewayServer, CallOrchestrator, CallRepository | Desktop-only mint; idempotent mutating endpoints; push live transitions |
| I-17 | `mcp:list/tools-changed` | listMcpServers, onMcpToolsChanged | McpService | probe≠connect split; risk gates |
| I-18 | `browser:frame` | onBrowserFrame | BrowserOsEngine | View-only mirror |
| I-19 | `tool:approval-request/respond/resolved` + `ask:request/respond/resolved` | onToolApproval*, respondToolApproval, onAsk*, respondAsk | ApprovalService, AskService | Exactly-once resolve; anti-orphan auto-dismiss |
| I-20 | whatsapp (9) + `whatsapp:state/contacts/message` | whatsappConnect…setAutoReply, onWhatsApp* | WhatsAppBridge | Gates + outbox + thinking indicators |
| I-21 | knowledge (6) + `knowledge:changed` | getKnowledgeGraph…retryKnowledgeIngest, onKnowledgeChanged | KnowledgeService/Gateway | Evidence-decorated recall; health strip |
| I-22 | swarm (7) + `swarm:event` | getSwarmState…clearSwarm, onSwarmEvent | SwarmService | Run graphs + traces + docs |
| I-23 | stability spine: `tool:failed`, `channel:health`, `activity:changed`, `artifact:changed`, `agent:comm`, `agent:comm-list`, `activity:snapshot`, `channel:get-health`, `diagnostics:snapshot`, `controlroom:issues`, `issue:reported`, `dep:check-result`, `update:available` | onToolFailed, onChannelHealth, getChannelHealth, getDiagnostics…, onActivityChanged…, onAgentComm… | channelHealth registry, diagnostics registries, agent-comm, controlRoom | Additive (existing pairs unchanged); pull-seed + live-push shape; no parallel path |

Timeout/recovery note: read 30s / list 15s pinned (FileTools); gateway pairing 60s TTL;
approval pending timeout auto-resolves; stream idle/resilience handling provider-side.
Per-channel timeout table for ALL ~120 channels MISSING → F-09 (3.5 budgets).
Schema versioning implicit (shared import, no version field) → D-09.

## B. gateway ↔ Android channels (HTTP + WS `/v1/stream`)

Transport: HTTP JSON (≤256KiB bodies) + WebSocket frames; FCM wake-up hints only
(never proof-of-live; every mobile endpoint returns DB-authoritative state;
mutating endpoints idempotent).

| # | Channel | Direction | Auth | Schema/version/timeout/recovery |
|---|---------|-----------|------|----------------------------------|
| G-01 | pairing redeem (code→credential) | phone→gateway | 60s single-use code; token-hash persisted atomic + repo row | Revoked-while-down stays revoked (DB authority) |
| G-02 | `/v1/stream` WS + heartbeat | both | device credential; ping 15s / pong-timeout 10s; unanswered-ping terminates + close-teardown once | Replay buffer 512 + cursor per device (snapshot-and-resume) |
| G-03 | call state broadcast | gateway→phone | device credential | Mirrors orchestrator transitions same-tick; ended-calls release socket+session+claim |
| G-04 | mic audio frames | phone→gateway | audio claim (`deviceMaySpeak`: active\|connecting only) | No session → dropped LOUDLY (never buffered into wrong turn) |
| G-05 | agent audio pump (paced PLAY_FRAME_MS) | gateway→phone | claim socket | Burst-free (barge-in-able); `call.playback_stop` on interrupt |
| G-06 | `call.phase` floor signals | gateway→phone | claim socket | speaking enter resets per-turn accounting; closed ends voice |
| G-07 | session/workspace/agent lists + context push | gateway→phone | device credential | Mapping UNVERIFIED → F-05 (3.6 table + proofs) |
| G-08 | transcript persist | gateway→orchestrator | internal | Failure swallowed-loud (never takes call down) |

Projection gap (F-01/F-05): device frames carry CallStatus-family fields but omit
`agentSpeaking`/`reconnecting`; no `Unknown` handling; direction rule unverified.
Full schema/version/timeout/recovery per channel + snapshot mapping table = 3.6.

## C. UI-trace table (every UI state → IPC/domain path or UI-ONLY flag)

| UI surface | Rendered state | Traced path (backend→IPC→hook) | Verdict |
|---|---|---|---|
| Settings CallsPanel | gateway running/urls, pair code, devices, calls, live banner | `callGatewayInfo/callList/callDevices` + `onCallState` push; no local mirrors (comment-pinned) | WIRED (transport) — truthfulness of Requesting/Unknown → 3.3 (F-01) |
| ActivityPanel | live sessions + channel dots | `activity:snapshot` + `channel:get-health` seeds, `activity:changed` + `channel:health` pushes via `useActivitySnapshot`/`useChannelHealth`/`deriveActivity` | WIRED — liveness proof → 3.3 (F-03) |
| Sidebar | per-channel status dots | `useChannelHealth` | WIRED — same liveness caveat |
| WhatsAppView / TelegramView | state, contacts, messages, relay | whatsapp/telegram invokes + `onWhatsApp*`/`channel:health` | WIRED — liveness proof → 3.3 (F-03) |
| Chat/Composer/MessageList | turns, tool rows, approvals, asks | `chat:send*` + `agent:event` + approval/ask channels | WIRED — false-completion gates → 3.4 (F-02) |
| ContextGauge/Meter | window fill, compaction | `context:state`, ledger, `compaction:report` | WIRED — ledger-growth accounting → 3.5 (F-09) |
| KnowledgeView/HealthStrip | graph, health | knowledge invokes + `onKnowledgeChanged` | WIRED |
| SwarmPanel/Graph/Inspector | runs/agents/traces | swarm invokes + `onSwarmEvent` | WIRED |
| BrowserView/AgentBrowserPane | frames | `onBrowserFrame` | WIRED (view-only) |
| ArtifactsBar/ArtifactPane/RenderDock/FileViewerPane | artifacts, open files | `artifacts:list` + `artifact:changed` + `file:open` | WIRED |
| TerminalPane | PTY I/O | terminal invokes + routed `terminal:data` | WIRED (routed confidential) |
| Tool-call cards (read/edit/write) | per-tool card | NO component, NO channel | UI-ONLY (absent) → F-06 → 3.7 |
| CallUiState Requesting/Unknown (desktop) | waiting / re-fetch states | NO desktop type, NO gateway fields | UI-ONLY (absent) → F-01 → 3.3/3.6 |
| CONNECTED-as-HEALTHY badges | healthy channel | `channel:health` without liveness proof | UI-ONLY (optimistic) → F-03 → 3.3 |

Rule applied: any rendered state without a traced IPC/domain path is flagged
UI-ONLY + blocker. No optimistic state invented by this scaffold.

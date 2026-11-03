# System-map shells — Cross-cutting + Android (SM-25 … SM-28)

## SM-25 ipc-event-bus

- purpose: Main↔preload↔renderer IPC + internal pub/sub spine + fanout.
- owner: `src/main/backend/ipc.ts`, `createBackend.ts`,
  `core/EventBus.ts`, `core/RendererFanout.ts`, `core/channelHealth.ts`,
  `core/correlation.ts`, `shared/ipc.ts` (1586 lines), `shared/events.ts`
  (BusEvents — 40+ events), `shared/types.ts` (ChannelHealth).
- inputs: renderer invokes, service emits.
- outputs: results, pushed snapshots, health/error broadcasts.
- deps: BrowserWindow webContents, EventBus.
- state: owned — health registry snapshot (order voice→telegram→whatsapp,
  preserved); correlation ids.
- events: this IS the event spine (`agent:*`, `voice:*`, `call:*`,
  `session:*`, `whatsapp:*`, `telegram:*`, `knowledge:changed`,
  `marketplace:changed`, `swarm:event`, `tool:*`, `ask:*`,
  `channel:health`, `activity:changed`, `agent:comm`, `artifact:changed`,
  `file:open`, `whiteboard:*`, `terminal:data`, `dep:check-result`,
  `update:available`, `settings:changed`, `island:state`, `browser:frame`,
  `mcp:tools-changed`, `episode:recorded`, `issue:reported`, `app:error`).
- IPC: all channels versioned implicitly via `shared/ipc.ts`; guards
  `IpcGuard/IpcSenderGuard/IpcWindowPolicy`.
- DB: none. filesystem: none. external: none.
- failure: unhandled invoke, fanout leak, throwing subscriber, stale approval.
- recovery: EventBus isolates throwers (pinned); approval auto-resolve on
  cancel/supersede; exactly-one health event per transition (pinned).
- tests: `ipc-*.test.ts` (contract-completeness, hardening,
  window-security, workspace-scope), `channel-health.test.ts`,
  `correlation.test.ts`, `renderer-fanout-confidentiality.test.ts`,
  `error-contract.test.ts`, `error-reporting-sink.test.ts`.
- UI: every surface consumes this spine (see SM-27).
- security: guards + window policy + fanout confidentiality — healthy legs.
- perf: MISSING → F-09 (listener-leak accounting deferred to 3.5).
- findings: F-03 — `ChannelHealth` lacks heartbeat/media-flow/supervision
  fields (probe 3); registry order + single-emit preserved.
- evidence: `src/shared/events.ts` (234 lines); preservation 3.2
  (single-emit oracle) + 3.3 (snapshot-order oracle).

## SM-26 security

- purpose: Trust boundaries — jail, sandbox, redaction, guards, policies.
- owner: `src/main/security/` (EnvScrubber, InputSanitizer, IpcGuard,
  IpcSenderGuard, IpcWindowPolicy, McpCommandValidator, PathValidator,
  PermissionPolicy, RateLimiter, RendererEntryTrust, SafeFetch, SecurityGateway,
  commandSandbox, index) + `shared/untrusted.ts`, `shared/logger.ts`,
  `shared/settings.ts` (SECRET_PATHS), `backend/attachmentFirewall.ts`,
  `chat/AttachmentGateway.ts`, `chat/AttachmentStore.ts`.
- inputs: every trust crossing (paths, commands, uploads, logs, fetches).
- outputs: allow/deny verdicts, redacted text, fenced untrusted blocks.
- deps: none (leaf guards; depended on by all).
- state: owned — permission policy, rate limits, granted roots.
- events: `app:error` on deny (fail loud).
- IPC: guards wrap every handler.
- DB: none. filesystem: roots registry. external: SafeFetch (SSRF guards —
  `ssrf-ipv6-decoding.test.ts`).
- failure: escape attempt, secret in log, injection payload, malicious URL.
- recovery: fail-closed everywhere (unknown → deny/isolate).
- tests: `path-validator.test.ts`, `secret-redaction.test.ts`,
  `config-secret-encryption.test.ts`, `settings-secret-presence.test.ts`,
  `mcp-command-validator.test.ts`, `mcp-env-hardening.test.ts`,
  `attachment-*.test.ts` (firewall, input-contract, store),
  `shell-jail.test.ts`, `ipc-window-security.test.ts`,
  `ssrf-ipv6-decoding.test.ts`, `signal-log-filter.test.ts`,
  `log-event.test.ts`, `audit-p0-regressions.test.ts`,
  `audit-regressions.test.ts`, `audit-remediation.test.ts`,
  `system-hardening.test.ts`, `config-recovery.test.ts`.
- UI: UpdateBanner (SafeFetch feed), attachment plan UI.
- security: this IS the boundary; redaction/jail/isolation all pinned
  (preservation 3.5).
- perf: rate limits exist; budgets undocumented → F-09 (shared).
- findings: none structural; trust-boundary review continues in 3.3
  (ingestion paths) with `frameUntrusted` coverage per source.
- evidence: `src/main/security/` (14 modules); preservation 3.5 oracles.

## SM-27 ui-surfaces

- purpose: All owner-facing views/components/hooks beyond the shell (SM-03).
- owner: `src/renderer/main/components/` (~30: ActivityPanel, AgentActivity,
  ArtifactsBar, AskModal, CommandPalette, CompactionCheckpoint/Report,
  Composer, ContextGauge/Meter, ImageMarkerModal/Viewer, KnowledgeHealthStrip,
  Loader, MessageList, Modal, PaneClip, SafeMarkdown, Sidebar, Spokes,
  SubAgentSession, TerminalPane, Titlebar, Toast, Toggle, Tooltip,
  UpdateBanner, WebSearchActivity, WorkspaceUsage, Button, ErrorBoundary) +
  `views/` (AgentBrowserPane, ArtifactPane, BrowserView, CodeWorkspace,
  ControlRoomView, Dashboard, FileViewerPane, KnowledgeView, MarketplaceView,
  RenderDock, Settings, Swarm/*, TelegramView, VoiceBenchmarkPanel,
  WhatsAppView, WhiteboardCanvas/Pane) + `hooks/` (~40) + `lib/` +
  `island/` + `chat/ChatService.ts` + `live/` (LiveConversation,
  NarrativeController, TaskStore, ResourceBroker, TaskSupervisor, …) +
  `documents/Whiteboard*` + `system/requirements/`.
- inputs: IPC snapshots, user gestures.
- outputs: rendered states, commands, approvals, answers.
- deps: SM-25 spine; per-domain handlers.
- state: observed (must mirror authoritative snapshots; never invent).
- events: subscribes fanout; emits invokes.
- IPC: consumer-only.
- DB/filesystem/external: none directly.
- failure: stale/optimistic/silent/misleading UX; stuck modals.
- recovery: approval/ask auto-resolve events, toasts, truthful
  error/empty/loading states (3.3/3.5 verification).
- tests: `ui-controls-audit.test.ts`, `ui-preservation.test.ts`,
  `live-*.test.ts`, `control-room.test.ts`, `dashboard-fleet.test.ts`,
  `whiteboard-control.test.ts`, `composer-attachment-plan.test.ts`,
  `clip-detect.test.ts`, `vision-frame-retention.test.ts`,
  `image-marker.test.ts`, `report-back-proof.test.ts`,
  `requirements-service.test.ts`, `settings-*.test.ts`.
- UI: this IS the UI layer.
- security: SafeMarkdown/safe-href/attachment-plan; ask/approval modals.
- perf: MISSING → F-09 (list virtualization/render budgets).
- findings: F-01 (call-state truthfulness), F-06 (tool-call cards) —
  UI EXISTS vs WIRED tracing is 3.3 work; forbidden renders
  (Requesting-as-live, Unknown-as-Idle) explicitly invalid.
- evidence: `src/renderer/main/` tree; `call-*.test.ts` suite (12 files).

## SM-28 codexa-android-connections

- purpose: Desktop gateway ↔ companion sync — calls, sessions, workspaces,
  agent delegation, context/system-instruction push.
- owner (desktop): `src/main/calls/` (CallGatewayServer, GatewayDelivery,
  CallOrchestrator, CallRepository, CallAgentTurn, CallVoiceSession,
  CallAudioBridge, SettingsVoicePorts, defaults) + `shared/callModel.ts`
  (CallStatus state machine + `reconcileAfterRestart`) + `chat/` session
  sync + `transfer/FileTransferService.ts` (+`send-file.test.ts`,
  `file-transfer.test.ts`).
- owner (android): `codexa-android/app/src/main` — 34 Kotlin files:
  model (`CallModel.kt`, `CallUiState.kt`), network (GatewayClient,
  CredentialStore), audio (MicCapture, CallAudioSession, CallAudioProtocol,
  SpeakerPlayback, CallAudioFocus, TransientRetryPolicy), data
  (CallRepository, Room entities/DAOs/Database, InMemoryCallStore,
  PersistenceTypes, RoomAnnotations), domain (`domain/call/CallUiState.kt`),
  di (AppModule), app (MainActivity, CodexaApplication), ui (HomeScreen,
  PairingScreen, SessionListScreen, ActiveCallScreen, IncomingCallScreen,
  CallTranscript, WorkspaceScreens, navigation, components, theme, previews),
  res (network_security_config, themes), manifest.
- inputs: call requests, session/workspace/agent snapshots, context pushes.
- outputs: device ringing, live audio, synced lists, relay replies.
- deps: gateway HTTP/WS transport, FCM (delivery), Room (local).
- state: owned — desktop `CallStatus` machine; Android `CallUiState`;
  mapping between them UNVERIFIED (F-05).
- events: `call:state`, `call:completed` (desktop); Android repo flows.
- IPC: gateway channels (schema/versioning/timeout/recovery per channel
  → MISSING → F-05 detail, 3.6 work).
- DB: CallRepository (desktop) + Room (Android).
- filesystem: Android local stores; desktop workspace sync.
- external: FCM, network transport (reconnect/auth per channel → 3.6).
- failure: missed/rejected/failed calls, reconnect storms, Unknown bursts,
  mid-call context update, sync conflicts, crash mid-call.
- recovery: `reconcileAfterRestart` (never ACTIVE — pinned), missed-call
  surfacing, re-fetch on Unknown (rule to enforce), resume/reconnect (3.6).
- tests (desktop): `call-*.test.ts` (agent-tool, agent-turn, audio,
  audit×2, availability, contract-parity, decision-delivery, gateway,
  orchestrator, persistence, policy-settings, state-machine, voice-session,
  voice-settings), `live-conversation.test.ts`.
- UI: ActiveCallScreen/IncomingCallScreen (Android); desktop call surfaces.
- security: CredentialStore, pairing, network-security-config; direction
  required (missing = BROKEN rule for 3.6).
- perf: MISSING → F-09 (call setup latency/media budgets).
- findings: F-01 (desktop CallUiState type absent; gateway omits
  agentSpeaking/reconnecting; no Unknown rule) + F-05 (no mapping-table
  artifact; direction/status/context rules unverified; transition proofs
  pending 3.6). Healthy legs preserved: CallStatus machine
  (requested→…→terminal, illegal moves throw), restart reconciliation,
  Kotlin direction vocabulary (`AGENT_TO_USER`/`USER_TO_AGENT`,
  `isIncoming`, `fromWire`), CALL_STATUSES/CALL_END_REASONS parity.
- evidence: `src/shared/callModel.ts`; `CallUiState.kt`;
  `CallModel.kt`; `CallGatewayServer.ts`; preservation 3.4 oracles;
  `call-contract-parity.test.ts`.

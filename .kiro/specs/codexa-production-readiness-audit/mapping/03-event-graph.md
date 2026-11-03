# Task 3.2 — Event graph (publisher → bus → subscriber, read-only)

Bus: `main/core/EventBus.ts` (Node EventEmitter, maxListeners 200).
Contract: `shared/events.ts` (BusEvents, 40+ events). Fanout: `core/RendererFanout.ts`.
Semantics: synchronous snapshot delivery; per-listener try/catch isolation
(a thrower is logged, never aborts remaining delivery — preservation 3.8 oracle).
`app:error` recursion guarded (bus logs, never re-emits). No code changed.

## Publisher → bus → subscriber table

| # | Event | Publisher(s) | Subscriber(s) | Ordering / dedup / leak note |
|---|-------|--------------|---------------|------------------------------|
| E-01 | `agent:event` | Orchestrator, SessionService, LiveConversation, backend call-completion | SessionService.record, ChatService (done-dedup), CallAgentTurn (per-turn, off after), LiveVoiceEngine.onAgentEvent, RendererFanout→IPC | Sync; done terminal dedup via taskMeta; CallAgentTurn unsub per turn (pinned anti-leak) |
| E-02 | `agent:control` | AgentControlCoordinator, FileViewer | RendererFanout→IPC | Sync; no dedup (surface toggles) |
| E-03 | `island:state` | IslandController.setState | createBackend audio-route tracker, RendererFanout→IPC | Sync; latest-wins at controller |
| E-04 | `voice:state` | voice engine | createBackend audio-route tracker, RendererFanout→IPC | Sync |
| E-05 | `voice:audio` | voice engine (TTS clip + gapMs) | RendererFanout→IPC (routed point-to-point, fail-closed DROP) | Routed, never broadcast fallback (confidential) |
| E-06 | `voice:transcript` | STT path | RendererFanout→IPC | Sync |
| E-07 | `call:state` | CallOrchestrator → gateway onCallStateChange → broadcast | gateway replay buffer (512), Settings CallsPanel (`onCallState` → patch row / refresh on race), RendererFanout→IPC | Sync; replay for resume; race → refresh (pinned) |
| E-08 | `call:completed` | CallOrchestrator | createBackend (deliver to originating task; empty decisions = no answer) | Sync; exactly-once per terminal call |
| E-09 | `voice:flush` | barge-in path | RendererFanout→IPC | Sync; hard-clear |
| E-10 | `voice:notice` | voice engine (fallback notices) | RendererFanout→IPC (toast/chip) | Sync; separated from transcript by design |
| E-11 | `live:narration` | LiveConversation | RendererFanout→IPC + transcript append | Sync |
| E-12 | `settings:changed` | ConfigService.save | call-policy applier, telegram/whatsapp reconfigure, update re-check, LiveVoiceEngine, RendererFanout→IPC | Sync; N subscribers, isolated |
| E-13 | `app:error` | reportError (any subsystem) | RendererFanout→IPC (toast), ErrorLogRegistry (retain 200), MetricsRegistry (count) | Sync; fail-loud spine; bus never re-emits from logger |
| E-14 | `issue:reported` | ControlRoomTools (report_issue) | IssueRegistry (bounded ring), RendererFanout→IPC | Sync; agent self-report ≠ runtime failure |
| E-15 | `workspace:active-changed` | WorkspaceService | LiveVoiceEngine (activeWorkspace), RendererFanout→IPC | Sync |
| E-16 | `mcp:tools-changed` | McpService (connect/disconnect/fail) | RendererFanout→IPC (+ internal emitChanged) | Sync; connect-failure also reportError (no silent gap) |
| E-17 | `browser:frame` | BrowserOsEngine | RendererFanout→IPC (AgentBrowserPane) | Sync; view-only mirror |
| E-18 | `tool:approval-request` | ApprovalService | RendererFanout→IPC (modal) | Sync; parked Promise keyed task:tool |
| E-19 | `tool:approval-resolved` | ApprovalService (cancel/supersede/timeout) | RendererFanout→IPC (auto-dismiss stale modal) | Exactly-once; anti-orphan |
| E-20 | `ask:request` | AskService | RendererFanout→IPC (form) | Sync; parked Promise keyed id |
| E-21 | `ask:resolved` | AskService (timeout/cancel auto-pick) | RendererFanout→IPC (dismiss stale form) | Exactly-once; anti-orphan |
| E-22 | `terminal:data` | TerminalService (PTY chunk) | RendererFanout→IPC (ROUTED per-terminal, fail-closed DROP) | Routed by payload terminal id; never broadcast |
| E-23 | `dep:check-result` | createBackend post-init | RendererFanout→IPC | Once per boot |
| E-24 | `update:available` | UpdateService | RendererFanout→IPC (banner) | Detection only |
| E-25 | `session:created` | SessionService | ChatService.onSessionCreated (adopt+rebind), RendererFanout→IPC | Sync; destructive adopt path |
| E-26 | `session:childCreated` | SessionService (subagent) | (no destructive adopt — by design) | Anti-wipe split from created |
| E-27 | `session:history` | SessionService (restore/truncate) | ChatService.adoptRestored, RendererFanout→IPC | Sync; boot-hydrate + revert share it |
| E-28 | `session:deleted` | SessionService | ChatService.onSessionDeleted (cache-drop, FK-safe), RendererFanout→IPC | Sync; fixes bridge FK break |
| E-29 | `whatsapp:state` | WhatsAppBridge.setStatus | RendererFanout→IPC (WhatsAppView) | Sync; health mapping pinned |
| E-30 | `whatsapp:contacts` | WhatsAppBridge | RendererFanout→IPC | Sync |
| E-31 | `whatsapp:message` | WhatsAppBridge (inbound) | RendererFanout→IPC | Sync; inbound framed untrusted |
| E-32 | `whatsapp:relay-sent` | gateway relay | agent-comm pin (reply round-trip) | Sync |
| E-33 | `telegram:relay-sent` | TelegramBridge | agent-comm pin (symmetric) | Sync |
| E-34 | `telegram:inbound` | TelegramBridge | relay reply path | Sync; framed untrusted |
| E-35 | `knowledge:changed` | KnowledgeService/extraction | fabricIngestor.runPass (debounced), RendererFanout→IPC | Sync; ingest pass gated |
| E-36 | `episode:recorded` | Orchestrator.finish | knowledge domain (KG enrichment, internal-only, NOT fanned out) | Internal only — no IPC |
| E-37 | `marketplace:changed` | MarketplaceService | RendererFanout→IPC | Sync |
| E-38 | `swarm:event` | SwarmService | SwarmPanel reducer, RendererFanout→IPC | Sync; whole view reduces stream |
| E-39 | `tool:failed` | tool result isError path | RendererFanout→IPC (toast/indicator) IN ADDITION to inline row | Dual-surface: inline row + global signal (never mistaken for success) |
| E-40 | `channel:health` | emitChannelHealth (voice/telegram/whatsapp) | ChannelHealthRegistry (cache), RendererFanout→IPC | Exactly-one per real transition (pinned); snapshot order stable |
| E-41 | `activity:changed` | SessionService (sig-gated) | RendererFanout→IPC (ActivityPanel via deriveActivity) | Dedup: same sig suppressed |
| E-42 | `agent:comm` | AgentCommService | cache + RendererFanout→IPC (owner traffic view) | Cached for late-mount seed |
| E-43 | `artifact:changed` | withArtifactChanged adapter (every write) | artifact surfaces (scoped refresh), RendererFanout→IPC | Single adapter catches every writer (no parallel path) |
| E-44 | `file:open` | FileViewer (DocumentService) | RendererFanout→IPC (reveal files surface) | Sync |
| E-45 | `whiteboard:changed` | WhiteboardWatcher (debounced) | RendererFanout→IPC (canvas reload) | Debounced; live-build effect |
| E-46 | `whiteboard:draw` | WhiteboardTools (buffered per workspace) | RendererFanout→IPC (canvas pulls specs) | Buffered pre-mount (mount-race safe) |

## Ordering guarantees

- Delivery is synchronous in emit order per event (EventEmitter snapshot iteration).
- Cross-event ordering follows call order at publish sites (e.g., `artifact:changed`
  fires AFTER atomic put so re-read sees new head — pinned).
- No async queue, no priority inversion: a slow subscriber blocks the emitter tick
  (backpressure by construction, not by policy).

## Dedup accounting

| Mechanism | Events | Verdict |
|---|---|---|
| latest-wins registry | channel:health | PINNED (preservation 3.2/3.3) |
| sig-gating | activity:changed | PINNED (no-spam) |
| taskMeta done-dedup | agent:event done | PINNED (no second done) |
| keyed exactly-once | approval-resolved, ask:resolved | PINNED (anti-orphan) |
| terminal exactly-once | call:completed | PINNED |
| debounce | whiteboard:changed, fabric ingest | PINNED |

## Listener-leak accounting

- `EventBus` maxListeners 200: genuine leak trips `MaxListenersExceededWarning`
  instead of silent growth. PASS (warns, doesn't prevent).
- `RendererFanout.start()` guards double-start; `stop()` tears down all subs. PASS.
- `ChannelHealthRegistry.dispose()` unsubscribes + clears. PASS.
- `CallAgentTurn` per-turn `bus.on('agent:event')` + `off` after turn. PINNED anti-leak.
- `LiveVoiceEngine.unsubs[]` pushed at wiring; disposal path exists.
- GAP → F-09: no global listener/handle/memory census, no 8h–7d soak evidence.
  Full leak accounting (counts per event over time, unmount churn, PTY/audio-handle
  census) is 3.5 work. No leak asserted here beyond the pinned sites above.

# Task 3.2 — Filled system-map supplement (SM-01..SM-28, read-only)

This file FILLS the Task 3.1 shells without mutating them. Every field from
design Fix §1 is either filled with code evidence or marked `MISSING → F-xx`.
Shells live in `../inventory/system-maps/`. Findings F-01..F-10 carry over;
new sub-findings are marked F-11..F-14 (candidates for 3.8 blockers, report-only).

Evidence convention: `path:line-token` + test name. No secrets. No code change.

---

## SM-01 electron-main — FILLED

- purpose: Main-process host — window lifecycle, backend wiring, DI, migrations. CONFIRMED.
- owner: `src/main/index.ts`, `src/main/windows/mainWindow.ts`,
  `src/main/backend/createBackend.ts` (~1850 lines, composition root),
  `src/main/di/Container.ts`, `src/main/core/LifecycleManager.ts`,
  `src/main/core/ProcessLifecycleCoordinator.ts`. CONFIRMED by import graph.
- inputs: app launch args, `settings.json` (ConfigService), deep links. CONFIRMED.
- outputs: BrowserWindows (main + island), backend API surface, migration receipts. CONFIRMED.
- deps: electron app/BrowserWindow → DatabaseService → all domain services. CONFIRMED.
- state: OWNED — window set, lifecycle phase, backend readiness. Observer: none.
  Guard: `LifecycleManager` ordered startup/shutdown; hook failure → `reportError`
  (`lifecycle.hook_failed`, source `startup`).
- events: publishes `dep:check-result`; subscribes `settings:changed` (×4: call policy,
  telegram reconfigure, whatsapp reconfigure, update re-check).
- IPC: served by `src/main/backend/ipc.ts`; contract `src/shared/ipc.ts` (~120 channels).
- DB: opens DatabaseService; migrations `src/main/core/migrations/`. CONFIRMED.
- filesystem: user-data dir via `core/paths.ts` (`dataDir`, `dataSubdir`). CONFIRMED.
- external: auto-update feed (UpdateService) via SafeFetch. CONFIRMED.
- failure: window crash, backend init failure, migration failure. CONFIRMED.
- recovery: relaunch, `retireStudioWorkspace.ts` migration, error contract
  (`shared/types.ts` AppError + `app:error` bus event). CONFIRMED.
- tests: `process-lifecycle.test.ts`, `lifecycle-wiring.test.ts`,
  `lifecycle-hooks.test.ts`, `container-lifecycle.test.ts`,
  `studio-retirement-migration.test.ts`. EXIST, scope pinned by preservation 3.1.
- UI: N/A (main) — owns windows/island/lockdown (`windows/`). CONFIRMED.
- security: `windows/lockdown.ts`, `IpcWindowPolicy.ts`, `RendererEntryTrust.ts`. CONFIRMED.
- perf: MISSING → F-09 (no documented budgets for main-process startup/memory;
  soak evidence deferred to 3.5). UNCHANGED from 3.1.
- evidence: `electron.vite.config.ts`; `electron-builder.yml`; `src/main/index.ts`.

## SM-02 electron-preload — FILLED

- purpose: Context-isolated bridge exposing minimal API. CONFIRMED —
  `src/preload/index.ts` exposes exactly ONE global `window.codexa` (CodexaApi).
- owner: `src/preload/index.ts` (201 LOC per arch doc). CONFIRMED.
- inputs: whitelisted renderer calls. CONFIRMED.
- outputs: safe `window.api`/`window.codexa` surface. CONFIRMED.
- deps: electron contextBridge, IPC channels (`shared/ipc.ts`). CONFIRMED.
- state: observed only, none owned. CONFIRMED (pure forwarders).
- events: forwards RendererFanout pushes (subscribe `on*` returns unsub). CONFIRMED —
  sampled `onCallState`, `onChannelHealth`, `onToolFailed`, `onAgentComm`.
- IPC: IS the bridge; invoke→`ipcRenderer.invoke`, on→`ipcRenderer.on` + removeListener.
  Guarded by `security/IpcGuard.ts`, `IpcSenderGuard.ts`, `IpcWindowPolicy.ts`. CONFIRMED.
- DB/filesystem/external: none directly (via main handlers). CONFIRMED.
- failure: bridge/channel mismatch, unserializable payload. CONFIRMED (fail-closed).
- recovery: fail-closed validation; error contract to renderer. CONFIRMED.
- tests: `ipc-contract-completeness.test.ts`, `ipc-hardening.test.ts`,
  `ipc-window-security.test.ts`. EXIST.
- UI: N/A. CONFIRMED.
- security: contextIsolation; entry trust (`RendererEntryTrust.ts`). CONFIRMED.
- perf: MISSING → F-09 (no payload-size/timeout budget documented). UNCHANGED.
- evidence: `src/preload/index.ts` (full read 3.2); `src/shared/ipc.ts`.

## SM-03 electron-renderer-shell — FILLED

- purpose: Owner-facing shell — boot gate, titlebar, routing, global UX. CONFIRMED.
- owner: `src/renderer/main/main.tsx`, `App.tsx`, `lib/routes.ts`, `lib/api.ts`
  (single entry `codexa: CodexaApi = window.codexa`, `hasBridge` guard),
  `components/BootOverlay.tsx`, `Titlebar.tsx`, `ErrorBoundary.tsx`, `clientLog.ts`.
- inputs: IPC pushes, user navigation. CONFIRMED.
- outputs: mounted views, toasts/modals, client logs. CONFIRMED.
- deps: preload `window.api` ONLY (no direct main imports). CONFIRMED by `lib/api.ts`.
- state: observed — boot readiness (`hooks/useBootGate.ts`), errors. CONFIRMED.
- events: subscribes fanout (`channel:health`, `app:error`, `update:available`,
  `activity:changed`, …) via `useChannelHealth`, `useActivitySnapshot`, `useDiagnostics`.
- IPC: consumer of `shared/ipc.ts` API. CONFIRMED.
- DB/filesystem/external: none directly. CONFIRMED.
- failure: boot failure, API timeout, render crash. CONFIRMED.
- recovery: BootOverlay truthful status, ErrorBoundary, UpdateBanner, Toast. CONFIRMED.
- tests: `ui-controls-audit.test.ts`, `ui-preservation.test.ts`, `console-guard.test.ts`,
  `error-contract.test.ts`. EXIST.
- UI: this IS the shell; views in SM-27. CONFIRMED.
- security: SafeMarkdown, safe-href (`safe-href.test.ts`), attachment firewall. CONFIRMED.
- perf: MISSING → F-09. UNCHANGED.
- evidence: `src/renderer/main/` tree; `theme.css`.

## SM-04 agent-orchestration — FILLED

- All 3.1 fields CONFIRMED. Add: `Orchestrator.ts` (~1900 lines) owns turn/loop
  counters, stop flags, tool-group activation per scope, ledger, retained frames.
- F-02 CONFIRMED in 3.2: no `effectObserved|observeBeforeAssert|readBack` token,
  no `intentPreservedAcrossRetry` gate (grep-equivalent via exploration probe 2).
  → 3.4 work. Report-only here.
- Approval separated from execution structurally (ApprovalService parks Promise,
  `tool:approval-request` → renderer answer → `respond()` resolves). Trace requirement 3.4.

## SM-05 tool-execution — FILLED

- All 3.1 fields CONFIRMED. 32 builtin tool modules enumerated in 3.1 hold
  (sampled `FileTools.ts`: read/list/write/edit with destructive flags, routing,
  timeouts 30s/15s, batch `paths` cap 20/waves of 6/5MiB — preservation 3.2 oracle).
- F-06 CONFIRMED in 3.2: `edit_file` single-file only; `ToolCard|ToolCallCard`
  grep over `src/renderer/**/*` = NO matches. → 3.7 work. Report-only here.
- UI: Composer, MessageList tool rows, AskModal CONFIRMED; cards MISSING → F-06.

## SM-06 context-system-instructions — FILLED

- All 3.1 fields CONFIRMED. `frameUntrusted` fence at every ingestion point =
  healthy leg (preservation pins). Trust-boundary review continues 3.3.
- F-04 (shared) carries: cross-workspace intent/ownership gates missing as
  first-class tokens; predicates exist and hold (preservation 3.5).

## SM-07 model-provider-infra — FILLED

- All 3.1 fields CONFIRMED. Single chokepoint `provider/gateway.ts` (per-model
  cooldown, semaphore, image preflight, wire-body validate, only `fetch` calls).
- F-03 carries: `ChannelHealth` = `{channel,status,detail,at}` only
  (`src/shared/types.ts:1073`); no heartbeat/media-flow/supervision. → 3.3 probes.
- Redaction healthy: `SECRET_PATHS` pins `provider.apiKey`; `logEvent` redacts.

## SM-08 mcp-integration — FILLED

- All 3.1 fields CONFIRMED. `probe()` throwaway-client split from `connect()`
  (inspect ≠ activate) = healthy leg. Risk bands + hard blocks + typosquat corpus
  (`mcpRisk.ts`) CONFIRMED via arch doc + tests.
- Ingestion `frameUntrusted('mcp-tool')` healthy; review continues 3.3.

## SM-09 swarm — FILLED

- All 3.1 fields CONFIRMED. F-10 carries (tool-policy vs approvals cross-check → 3.4).

## SM-10 memory — FILLED

- All 3.1 fields CONFIRMED. Scope isolation (`parseSessionWorkspace`) holds
  (preservation 3.5). F-04 carries (no first-class ownership table).

## SM-11 knowledge-graph — FILLED

- All 3.1 fields CONFIRMED. Privacy isolation holds
  (`knowledge-privacy-isolation.test.ts`); retrieved knowledge framed
  (`frameUntrusted('knowledge')`). F-04 carries.

## SM-12 embeddings — FILLED

- All 3.1 fields CONFIRMED. Local-first; fallback to sparse. F-10 carries
  (PII special-casing undocumented → 3.4).

## SM-13 workspace — FILLED

- All 3.1 fields CONFIRMED. Predicates fail closed (unknown → isolated/deny),
  whatsapp hard-isolated + per-user subdirs, `sanitizeSegment` (traversal strip,
  cap 80) — healthy legs (preservation 3.5 oracles).
- F-04 carries (no `crossWorkspaceIsolation` gate token; predicates hold).

## SM-14 sessions — FILLED

- All 3.1 fields CONFIRMED. FK-safe delete, divergence detection, restore paths,
  subagent `childCreated` non-destructive — healthy legs. Isolation/divergence → 3.4.

## SM-15 persistence — FILLED

- All 3.1 fields CONFIRMED. 17 repositories enumerated hold. SECRET_PATHS +
  redacted DTOs (`***` round-trip safe) + config recovery + secret encryption =
  healthy legs (preservation 3.3/3.5). Leak accounting → 3.5.

## SM-16 artifacts — FILLED

- All 3.1 fields CONFIRMED. Scoped refresh off `artifact:changed` (not heuristics).
  F-10 carries (viewer sandbox cross-check → 3.3/3.4).

## SM-17 browser — FILLED

- All 3.1 fields CONFIRMED. External web UNTRUSTED (`frameUntrusted('web-page')`).
  F-10 carries (profile dirs → 3.4).

## SM-18 computer-use — FILLED

- All 3.1 fields CONFIRMED. Policy gating; destructive excluded.
- F-11 (new, candidate): exact UI wiring of computer-use request surfaces
  undocumented ( ? → 3.4 trace). Status UNTESTED in matrix (only feature so rowed).

## SM-19 voice — FILLED

- All 3.1 fields CONFIRMED. ttsFallback chain, echoGuard, captureError UX,
  transcriptGuards, flush on barge-in. Benchmarks exist. F-03 carries
  (long-run media-flow proof → 3.3/3.5).

## SM-20 video — FILLED

- All 3.1 fields CONFIRMED (Remotion engine + runtime, not ffmpeg — see D-02).
  F-10 carries (viewer sandbox cross-check).

## SM-21 whatsapp — FILLED

- All 3.1 fields CONFIRMED. `whatsapp:state/contacts/message/relay-sent` +
  `channel:health` mapping connected→connected/connecting→retrying/qr→degraded/
  disconnected+logged_out→disconnected (preservation 3.4 oracle). F-03 carries.

## SM-22 telegram — FILLED

- All 3.1 fields CONFIRMED. Degradation reporting + context scoping + bridge fix
  tests exist. F-03 carries. F-12 (new, candidate): relay state unpersisted
  (no dedicated repo; MISSING → 3.4 check).

## SM-23 filesystem — FILLED

- All 3.1 fields CONFIRMED. Jail holds (preservation 3.5 oracle); batch read
  healthy (preservation 3.2); batched edit missing (F-06 → 3.7).

## SM-24 terminal — FILLED

- All 3.1 fields CONFIRMED. Sandbox + jail; idempotent recovery (preservation 3.8).
  F-10 carries (destructive-command taxonomy → 3.4).

## SM-25 ipc-event-bus — FILLED

- All 3.1 fields CONFIRMED + deepened in `03-event-graph.md` / `04-ipc-graph.md`:
  `ChannelHealth` lacks liveness fields (F-03); registry order + single-emit pinned
  (preservation 3.2/3.3). Listener-leak accounting → 3.5 (F-09).

## SM-26 security — FILLED

- All 3.1 fields CONFIRMED. 14 modules + `shared/untrusted.ts` + `shared/logger.ts`
  + SECRET_PATHS + attachment firewall/gateway/store. Redaction/jail/isolation pinned
  (preservation 3.5). `frameUntrusted` coverage per source → 3.3.

## SM-27 ui-surfaces — FILLED

- All 3.1 fields CONFIRMED + deepened in `04-ipc-graph.md` UI-trace table:
  CallsPanel reads authoritative backend (`callList/callDevices/callGatewayInfo` +
  `onCallState` pushes, no local mirrors — healthy leg). F-01/F-06 carry
  (call-state truthfulness + tool-call cards → 3.3/3.7). Forbidden renders invalid.

## SM-28 codexa-android-connections — FILLED

- All 3.1 fields CONFIRMED + deepened: desktop `CallStatus` machine healthy
  (illegal moves throw, restart never ACTIVE); Kotlin parity healthy
  (`call-contract-parity.test.ts`); Kotlin direction vocabulary healthy
  (`AGENT_TO_USER/USER_TO_AGENT`, `isIncoming`, `fromWire`).
- F-01 CONFIRMED: desktop `CallUiState` type absent (only Android
  `domain/call/CallUiState.kt`); gateway device projection omits
  agentSpeaking/reconnecting; no Unknown rule. F-05 CONFIRMED: no mapping-table
  artifact; direction/status/context rules unverified; transition proofs pending 3.6.
- Gateway liveness healthy leg: heartbeat 15s/pong 10s sweep terminating dead
  sockets (fixes "connected forever" class for gateway WS); pairing 60s single-use;
  token-hash persisted atomic; replay 512; paced audio; per-call voice sessions.

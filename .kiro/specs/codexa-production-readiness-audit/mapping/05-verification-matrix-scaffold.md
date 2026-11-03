# Task 3.2 — Feature verification matrix SCAFFOLD (read-only audit evidence)

Schema: `Feature | Claim | Evidence | Status | Score impact | Blocker`.
Statuses allowed ONLY: VERIFIED / PARTIALLY / BROKEN / UI-ONLY / BACKEND-ONLY /
DEAD / DUPLICATED / INCONSISTENT / UNSAFE / UNTESTED. No other values.
Gates per row: TEST EXISTS vs CORRECT · UI EXISTS vs WIRED · CODE EXISTS vs WORKS.
Score impact = scaffold-phase placeholder (`→3.8`), NOT the 0–5 scorecard
(3.8 owns scoring). Blocker = candidate id (`CB-xx`), NOT P0–P4 (3.8 owns ranking).

Row count: **30** = 28 features (SM-01..SM-28) + 1 DEAD + 1 INCONSISTENT.
Scaffold rule: no VERIFIED claimed before end-to-end + failure + preservation
proofs (3.3–3.5). No UNSAFE without 3.3 ingestion proof. No DUPLICATED:
mirrors are parity-tested contracts (CallStatus, FileTools docs), not dupes.

| # | Feature | Claim | Evidence | Status | Score impact | Blocker |
|---|---------|-------|----------|--------|--------------|---------|
| 1 | electron-main (SM-01) | Main-process host works (windows, backend, migrations) | `src/main/index.ts`, `backend/createBackend.ts`, `windows/`; tests: process-lifecycle, lifecycle-wiring/hooks, container-lifecycle, studio-retirement-migration; MISSING: startup/memory budgets (F-09) | PARTIALLY | →3.8 (budgets) | CB-01 |
| 2 | electron-preload (SM-02) | Minimal isolated bridge | `src/preload/index.ts` (one global `window.codexa`); guards IpcGuard/SenderGuard/WindowPolicy; tests ipc-contract-completeness/hardening/window-security; MISSING: payload/timeout budgets (F-09) | PARTIALLY | →3.8 | CB-01 |
| 3 | electron-renderer-shell (SM-03) | Boot/routing/global UX truthful | `main.tsx`, `App.tsx`, `lib/api.ts`, BootOverlay, ErrorBoundary; tests ui-controls-audit, ui-preservation, console-guard, error-contract; MISSING: render budgets/leak census (F-09) | PARTIALLY | →3.8 | CB-01 |
| 4 | agent-orchestration (SM-04) | Agent loop correct incl. retries | `Orchestrator.ts`; tests orchestrator-*, turn-*, loop-detector, step-stream; MISSING: observe-before-assert + intent-across-retry gates (F-02) | PARTIALLY | →3.8 (F-02) | CB-02 |
| 5 | tool-execution (SM-05) | 32 tools run behind approval + jail with visible cards | ToolRegistry + builtin/ (32) + ApprovalService; tests tool-* (11 files); batch `paths` read healthy; MISSING: batched-edit primitive + ToolCard component (F-06) | PARTIALLY | →3.8 (F-06) | CB-03 |
| 6 | context-system-instructions (SM-06) | Assembled context bounded, fenced, handed off | `agent/context/` + `shared/untrusted.ts`; tests context-*/system-prompt-*/compaction-* (~20 files); `frameUntrusted` healthy; MISSING: ledger-growth accounting (F-09), ownership tokens (F-04) | PARTIALLY | →3.8 | CB-01 |
| 7 | model-provider-infra (SM-07) | Multi-provider access resilient + metered | `provider/` (24 modules), single-chokepoint gateway; tests provider-* (15 files) + usage-cost; redaction pinned; MISSING: liveness proof before HEALTHY (F-03) | PARTIALLY | →3.8 (F-03) | CB-04 |
| 8 | mcp-integration (SM-08) | MCP discovery/install/health gated | McpService + McpDiscoveryService + mcpRisk + validators; tests mcp-* (13 files); probe≠connect healthy; MISSING: probe/supervision budgets (F-09) | PARTIALLY | →3.8 | CB-01 |
| 9 | swarm (SM-09) | Multi-agent runs recover + stay scoped | `swarm/` + SwarmTools + views; tests swarm*, subagent-*; failed-run recovery exists; MISSING: fanout budgets (F-09), tool-policy↔approvals cross-check (F-10) | PARTIALLY | →3.8 | CB-01 |
| 10 | memory (SM-10) | Scoped recall, no crossover | MemoryService + 4 repos; tests memory-book, session/spine-isolation, owner-boundary; isolation oracle pinned; MISSING: ownership table (F-04), retention budgets (F-09) | PARTIALLY | →3.8 | CB-05 |
| 11 | knowledge-graph (SM-11) | Ranked answers with evidence, private | knowledge/ + fabric/ (15 modules); tests knowledge-* (13 files); privacy isolation pinned; MISSING: ownership tokens (F-04), rank budgets (F-09) | PARTIALLY | →3.8 | CB-05 |
| 12 | embeddings (SM-12) | Local vectors + similarity | embedding/ (3) + EmbeddingService + repo; test local-embedder-scheduler; sparse fallback; MISSING: latency budgets (F-09), PII note (F-10) | PARTIALLY | →3.8 | CB-01 |
| 13 | workspace (SM-13) | Roots/scoping/identity-mapping correct | WorkspaceService + workspaceRoots + predicates; tests workspace-*, owner-boundary; jail oracles pinned; MISSING: gate tokens (F-04), size budgets (F-09) | PARTIALLY | →3.8 | CB-05 |
| 14 | sessions (SM-14) | Binding/history/restore/divergence correct | SessionService + Journal + repos; tests session-*, conversation-session, prompt-history, subagent-sessions; round-trip oracle pinned | PARTIALLY | →3.8 (soak) | CB-01 |
| 15 | persistence (SM-15) | Durable + migrated + redacted | DatabaseService + ConfigService + 17 repos + migrations; tests database-ownership, settings-*, config-*; oracles pinned; MISSING: size/vacuum/backup budgets (F-09) | PARTIALLY | →3.8 | CB-01 |
| 16 | artifacts (SM-16) | Stored/streamed/versioned, fresh views | artifactStore + stream + repo + tools + views; tests artifact-history, render-dock; scoped-refresh pinned; MISSING: retention budgets (F-09), viewer sandbox check (F-10) | PARTIALLY | →3.8 | CB-01 |
| 17 | browser (SM-17) | In-app browser + automation truthful | BrowserOsEngine + ports + tools + views; tests browser-mcp-routing, swarm-browser-tools; web framed untrusted; MISSING: frame budgets (F-09), profile-dir note (F-10) | PARTIALLY | →3.8 | CB-01 |
| 18 | computer-use (SM-18) | OS actions behind policy | ComputerUseEngine + tools; test computer-use-integration; MISSING: UI-wiring trace (F-11) + budgets (F-09) | UNTESTED | →3.8/3.4 | CB-06 |
| 19 | voice (SM-19) | Voice in/out with fallbacks | voice/ (~25 modules) + calls audio + renderer audio; tests voice-*/live-*/stt-*/tts-fallback/island-tts/call-audio/call-voice-*; MISSING: media-flow/supervision proof (F-03) | PARTIALLY | →3.8 (F-03) | CB-04 |
| 20 | video (SM-20) | Render + docs + viewers | remotion/ + tools + RenderDock + documents/ (8); tests render-dock, document-*, image-marker, whiteboard-control; MISSING: render budgets (F-09), sandbox check (F-10) | PARTIALLY | →3.8 | CB-01 |
| 21 | whatsapp (SM-21) | Bridge relays truthfully | WhatsAppBridge + whatsapp/ + messaging/ + repo + view; tests whatsapp-*/wa-*/messaging-*; mapping + jail oracles pinned; MISSING: liveness proof (F-03), relay budgets (F-09) | PARTIALLY | →3.8 (F-03) | CB-04 |
| 22 | telegram (SM-22) | Relay symmetry holds | TelegramBridge + view; tests telegram-* + fix-telegram-bridge; degradation reporting pinned; MISSING: liveness proof (F-03), relay-state persistence check (F-12) | PARTIALLY | →3.8 (F-03) | CB-04 |
| 23 | filesystem (SM-23) | Jail-first read/list/write/edit | FileTools + FileService + PathValidator + roots; tests path-validator, workspace-roots, agent-workspace-dirs; jail + batch-read oracles pinned; MISSING: batched edit (F-06) | PARTIALLY | →3.8 (F-06) | CB-03 |
| 24 | terminal (SM-24) | Scoped exec + panes | TerminalService + ShellTools + commandSandbox + TerminalPane; test shell-jail; idempotent recovery pinned; MISSING: timeout budgets (F-09), taxonomy check (F-10) | PARTIALLY | →3.8 | CB-01 |
| 25 | ipc-event-bus (SM-25) | Spine delivers + isolates + fans out | EventBus + Fanout + channelHealth + correlation + shared/ipc + shared/events; tests ipc-*, channel-health, correlation, fanout-confidentiality, error-contract; MISSING: liveness fields (F-03), leak census (F-09) | PARTIALLY | →3.8 | CB-04 |
| 26 | security (SM-26) | Boundaries hold, secrets redacted | 14 modules + untrusted + logger + SECRET_PATHS + firewall/gateway/store; tests path-validator, secret-redaction, mcp-*, attachment-*, shell-jail, ssrf-*, audit-*; oracles pinned | PARTIALLY | →3.8 (ingestion review 3.3) | CB-07 |
| 27 | ui-surfaces (SM-27) | Views observe snapshots, recover truthfully | ~30 components + 18 views + ~40 hooks + live/ + island/; tests ui-*, live-*, control-room, dashboard-fleet + domain suites; CallsPanel wired healthy; MISSING: call truthfulness (F-01), cards (F-06), error/empty/loading pass (3.3/3.5) | PARTIALLY | →3.8 | CB-02 |
| 28 | codexa-android-connections (SM-28) | Gateway↔companion sync mapped + proven | calls/ + shared/callModel + 34 Kotlin files; tests call-* (15 files); CallStatus machine + parity + direction + reconcile pinned; MISSING: CallUiState desktop type + projection fields + Unknown rule (F-01), mapping table + transition proofs (F-05) | BROKEN | →3.8/3.6 (unmapped exchange) | CB-05 |
| 29 | stray `drive-incoming.tmp.ts` | (no claim — stray file) | `src/main/calls/drive-incoming.tmp.ts` committed temp file, owner/content unreviewed | DEAD | →3.8 (remove or adopt, owner decision) | CB-08 |
| 30 | doc/architecture drift bundle | Docs describe the shipped system | Root `ARCHITECTURE.md` = Hive doc (unowned); `docs/CODEXA_ARCHITECTURE.md` stale counts/engine absences; IPC versioning implicit; see `06-drift-list.md` D-01..D-12 | INCONSISTENT | →3.8 (doc corrections, safe) | CB-09 |

## Status tally

- VERIFIED: 0 (none claimed in scaffold phase — correct per gates).
- PARTIALLY: 26 (rows 1–17, 19–27 — code+tests exist, named gaps pending 3.3–3.7).
- BROKEN: 1 (row 28 android-connections — exchange occurs, mapping unverified).
- UNTESTED: 1 (row 18 computer-use — UI wiring untraced).
- DEAD: 1 (row 29 stray file).
- INCONSISTENT: 1 (row 30 drift bundle).
- UI-ONLY: 0 rows (UI-ONLY marks live INSIDE rows via `04-ipc-graph.md` §C:
  tool-call cards, desktop Requesting/Unknown, CONNECTED-as-HEALTHY — each tied
  to its feature row + CB instead of standalone rows).
- BACKEND-ONLY / DUPLICATED / UNSAFE: 0 (no feature is backend-without-UI;
  mirrors are parity contracts; UNSAFE needs 3.3 ingestion proof).

## Gate outcomes applied

- TEST EXISTS vs CORRECT: every row with tests names the effect-observation gap
  explicitly (F-02/F-03/F-04) or pins the oracle (preservation 3.2–3.5). No
  gaming test asserted as correct.
- UI EXISTS vs WIRED: `04-ipc-graph.md` §C traces every surface; three UI-ONLY
  absences flagged (cards, Requesting/Unknown, CONNECTED badges) with blockers.
- CODE EXISTS vs WORKS: all coded features cap at PARTIALLY/BROKEN/UNTESTED —
  none promoted without transition + failure + preservation proof (3.3–3.5).

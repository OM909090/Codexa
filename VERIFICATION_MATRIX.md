# Codexa Feature Verification Matrix (Task 3.8 — audit evidence)

Schema: `Feature | Claim | Evidence | Status | Score impact | Blocker`.
Statuses allowed ONLY: VERIFIED / PARTIALLY / BROKEN / UI-ONLY / BACKEND-ONLY / DEAD / DUPLICATED / INCONSISTENT / UNSAFE / UNTESTED.
Gates per row: TEST EXISTS vs CORRECT · UI EXISTS vs WIRED · CODE EXISTS vs WORKS.
Scaffold: `.kiro/specs/codexa-production-readiness-audit/mapping/05-verification-matrix-scaffold.md` (30 rows).
This file PROMOTES rows where task-3 hardening closed the named gap, with evidence links. No row is promoted without evidence.

Row count: **30** = 28 features (SM-01..SM-28) + 1 DEAD + 1 INCONSISTENT.

| # | Feature | Claim | Evidence | Status | Score impact | Blocker |
|---|---------|-------|----------|--------|--------------|---------|
| 1 | electron-main (SM-01) | Main-process host works (windows, backend, migrations) | `src/main/index.ts`, `backend/createBackend.ts`, `windows/`; tests: process-lifecycle, lifecycle-wiring/hooks, container-lifecycle, studio-retirement-migration; STILL MISSING: startup/memory budgets (F-09) | PARTIALLY | 3 | CB-01 |
| 2 | electron-preload (SM-02) | Minimal isolated bridge | `src/preload/index.ts` (one global `window.codexa`); guards IpcGuard/SenderGuard/WindowPolicy; tests ipc-contract-completeness/hardening/window-security; STILL MISSING: payload/timeout budgets (F-09) | PARTIALLY | 3 | CB-01 |
| 3 | electron-renderer-shell (SM-03) | Boot/routing/global UX truthful | `main.tsx`, `App.tsx`, `lib/api.ts`, BootOverlay, ErrorBoundary; tests ui-controls-audit, ui-preservation, console-guard, error-contract; STILL MISSING: render budgets/leak census (F-09) | PARTIALLY | 3 | CB-01 |
| 4 | agent-orchestration (SM-04) | Agent loop correct incl. retries | `Orchestrator.ts` + **observe-before-assert at the loop seam** (`effectObserved`: aborted mid-execution records interrupted-error, never phantom success) + **run scope/session relationship check** (`relationshipsPreserved` warn); tests orchestrator-*, turn-*, loop-detector, step-stream; typecheck green, preservation 27/27 | PARTIALLY | 3 | CB-02 |
| 5 | tool-execution (SM-05) | Tools run behind approval + jail with visible cards | ToolRegistry + builtin/ + ApprovalService + **registry-level `readBack` gate + frozen intent snapshot** (`Tool.readBack?`, `intentSnapshot`, unobserved-success→visible-error) + **`edit_many` batched-edit tool** (all-or-report + readBack) + **`ToolCard.tsx`** (shared card, batch file lists); tests tool-* (11 files) + routing/destructiveness budgets re-baselined with measured deltas | PARTIALLY | 3 | CB-03 |
| 6 | context-system-instructions (SM-06) | Assembled context bounded, fenced, handed off | `agent/context/` + `shared/untrusted.ts`; tests context-*/system-prompt-*/compaction-* (~20 files); `frameUntrusted` healthy; STILL MISSING: ledger-growth accounting (F-09) | PARTIALLY | 3 | CB-01 |
| 7 | model-provider-infra (SM-07) | Multi-provider access resilient + metered | `provider/` (24 modules), single-chokepoint gateway; tests provider-* (15 files) + usage-cost; redaction pinned; liveness proof now flows via channel evidence for channels; provider-endpoint soak proof STILL MISSING | PARTIALLY | 3 | CB-04 |
| 8 | mcp-integration (SM-08) | MCP discovery/install/health gated | McpService + McpDiscoveryService + mcpRisk + validators; tests mcp-* (13 files); probe≠connect healthy; STILL MISSING: probe/supervision budgets (F-09) | PARTIALLY | 3 | CB-01 |
| 9 | swarm (SM-09) | Multi-agent runs recover + stay scoped | `swarm/` + SwarmTools + views; tests swarm*, subagent-*; failed-run recovery exists; `edit_many` added to SCOPED_WRITE_TOOLS + write capability + path trail; STILL MISSING: fanout budgets (F-09), tool-policy↔approvals cross-check (F-10) | PARTIALLY | 3 | CB-01 |
| 10 | memory (SM-10) | Scoped recall, no crossover | MemoryService + 4 repos; tests memory-book, session/spine-isolation, owner-boundary; isolation oracle pinned; **adoptWindow relationship gate** (`relationshipsPreserved` per seed — graft refused loudly); ownership table declares datum owners; STILL MISSING: retention budgets (F-09) | PARTIALLY | 3 | CB-05 |
| 11 | knowledge-graph (SM-11) | Ranked answers with evidence, private | knowledge/ + fabric/ (15 modules); tests knowledge-* (13 files); privacy isolation pinned; ownership table declares `knowledge-node` owner; STILL MISSING: rank budgets (F-09) | PARTIALLY | 3 | CB-05 |
| 12 | embeddings (SM-12) | Local vectors + similarity | embedding/ (3) + EmbeddingService + repo; test local-embedder-scheduler; sparse fallback; STILL MISSING: latency budgets (F-09), PII note (F-10) | PARTIALLY | 2 | CB-01 |
| 13 | workspace (SM-13) | Roots/scoping/identity-mapping correct | WorkspaceService + workspaceRoots + predicates; tests workspace-*, owner-boundary; jail oracles pinned; **`datumOwnership` + `scopesShareOwner` query surface** over the single ownership table; orphaned tab actions re-wired (Save all/Close others/Close all); STILL MISSING: size budgets (F-09) | PARTIALLY | 3 | CB-05 |
| 14 | sessions (SM-14) | Binding/history/restore/divergence correct | SessionService + Journal + repos; tests session-*, conversation-session, prompt-history, subagent-sessions; round-trip oracle pinned; **`workspaceForSession` accessor** enabling the adoption gate; soak proof STILL MISSING | PARTIALLY | 3 | CB-01 |
| 15 | persistence (SM-15) | Durable + migrated + redacted | DatabaseService + ConfigService + 17 repos + migrations; tests database-ownership, settings-*, config-*; oracles pinned; STILL MISSING: size/vacuum/backup budgets (F-09) | PARTIALLY | 3 | CB-01 |
| 16 | artifacts (SM-16) | Stored/streamed/versioned, fresh views | artifactStore + stream + repo + tools + views; tests artifact-history, render-dock; scoped-refresh pinned; STILL MISSING: retention budgets (F-09), viewer sandbox check (F-10) | PARTIALLY | 3 | CB-01 |
| 17 | browser (SM-17) | In-app browser + automation truthful | BrowserOsEngine + ports + tools + views; tests browser-mcp-routing, swarm-browser-tools; web framed untrusted; STILL MISSING: frame budgets (F-09), profile-dir note (F-10) | PARTIALLY | 3 | CB-01 |
| 18 | computer-use (SM-18) | OS actions behind policy | ComputerUseEngine + tools; test computer-use-integration; STILL MISSING: UI-wiring trace (F-11) + budgets (F-09) | UNTESTED | 2 | CB-06 |
| 19 | voice (SM-19) | Voice in/out with fallbacks | voice/ (~25 modules) + calls audio + renderer audio; tests voice-*/live-*/stt-*/tts-fallback/island-tts/call-audio/call-voice-*; **liveness evidence wired** (media-flow stamps on utterance + clip, supervised while session open) + renderer liveness note | PARTIALLY | 3 | CB-04 |
| 20 | video (SM-20) | Render + docs + viewers | remotion/ + tools + RenderDock + documents/ (8); tests render-dock, document-*, image-marker, whiteboard-control; STILL MISSING: render budgets (F-09), sandbox check (F-10) | PARTIALLY | 2 | CB-01 |
| 21 | whatsapp (SM-21) | Bridge relays truthfully | WhatsAppBridge + whatsapp/ + messaging/ + repo + view; tests whatsapp-*/wa-*/messaging-*; mapping + jail oracles pinned; **liveness evidence wired** (transport-event heartbeat, inbound-message media, reconnect counter; supervised:false stated plainly); soak proof + supervision loop STILL MISSING | PARTIALLY | 3 | CB-04 |
| 22 | telegram (SM-22) | Relay symmetry holds | TelegramBridge + view; tests telegram-* + fix-telegram-bridge; degradation reporting pinned; **liveness evidence wired** (probe heartbeat, inbound media, poll-restart count, supervised while monitor armed); relay-state persistence check STILL MISSING (F-12) | PARTIALLY | 3 | CB-04 |
| 23 | filesystem (SM-23) | Jail-first read/list/write/edit | FileTools + FileService + PathValidator + roots; tests path-validator, workspace-roots, agent-workspace-dirs; jail + batch-read oracles pinned; **`edit_many` batched edits** (all-or-report + readBack) + readBacks on write/edit | PARTIALLY | 3 | CB-03 |
| 24 | terminal (SM-24) | Scoped exec + panes | TerminalService + ShellTools + commandSandbox + TerminalPane; test shell-jail; idempotent recovery pinned; STILL MISSING: timeout budgets (F-09), taxonomy check (F-10) | PARTIALLY | 3 | CB-01 |
| 25 | ipc-event-bus (SM-25) | Spine delivers + isolates + fans out | EventBus + Fanout + channelHealth + correlation + shared/ipc + shared/events; tests ipc-*, channel-health, correlation, fanout-confidentiality, error-contract; **liveness fields + `livenessVerdict`/`isSupervised` rule** (shared definition, renderer + main); leak census STILL MISSING (F-09) | PARTIALLY | 3 | CB-04 |
| 26 | security (SM-26) | Boundaries hold, secrets redacted | 14 modules + untrusted + logger + SECRET_PATHS + firewall/gateway/store; tests path-validator, secret-redaction, mcp-*, attachment-*, shell-jail, ssrf-*, audit-*; oracles pinned; `edit_many` correctly excluded from whatsapp + scoped for subagents (no new trust crossing); ingestion review recorded in drift list | PARTIALLY | 4 | CB-07 |
| 27 | ui-surfaces (SM-27) | Views observe snapshots, recover truthfully | ~30 components + 18 views + ~40 hooks + live/ + island/; tests ui-*, live-*, control-room, dashboard-fleet + domain suites; CallsPanel wired healthy; **`ToolCard.tsx` shared card** (batch file lists for read/edit batches) + **tab overflow actions restored** + **liveness notes** on channel chips; call-truthfulness domain contract added (desktop Requesting/Unknown expressible); error/empty/loading pass STILL OPEN (3.3/3.5) | PARTIALLY | 3 | CB-02 |
| 28 | codexa-android-connections (SM-28) | Gateway↔companion sync mapped + proven | calls/ + shared/callModel + 34 Kotlin files; tests call-* (15 files); CallStatus machine + parity + direction + reconcile pinned; **CallUiState domain snapshot added** (`toCallUiState`, `callUiStateRequiresRefetch`) + **gateway truthfulness projection** (agentSpeaking/reconnecting/finished observed-only, verbatim Unknown passthrough) + **Android read-then-fallback parse** + **`codexa-android/SNAPSHOT_MAPPING.md`** (field table, normative rules, transports, transition proofs); live-device end-to-end proof STILL MISSING | PARTIALLY | 3 | CB-05 |
| 29 | stray `drive-incoming.tmp.ts` | (no claim — stray file) | `src/main/calls/drive-incoming.tmp.ts` committed temp file, owner/content unreviewed | DEAD | 0 | CB-08 |
| 30 | doc/architecture drift bundle | Docs describe the shipped system | Root `ARCHITECTURE.md` = Hive doc (unowned); `docs/CODEXA_ARCHITECTURE.md` stale counts/engine absences; IPC versioning implicit; see mapping/06-drift-list.md D-01..D-12; SNAPSHOT_MAPPING.md added (reduces Android drift); no new drift introduced by hardening | INCONSISTENT | 2 | CB-09 |

## Status tally (post-hardening)

- VERIFIED: 0 (none claimed — correct per gates: no end-to-end + failure-injection + soak proof exists yet for any row).
- PARTIALLY: 26 (rows 1–17, 19–27 — code+tests exist, probe-1–6 gaps hardened with evidence, named residual gaps pending soak/e2e).
- BROKEN: 0 (row 28 promoted: exchange is now mapped + projected + parsed; unproven-over-wire keeps it PARTIALLY, not BROKEN).
- UNTESTED: 1 (row 18 computer-use — UI wiring untraced).
- DEAD: 1 (row 29 stray file — owner decision pending, NOT deleted per repair policy).
- INCONSISTENT: 1 (row 30 drift bundle — Android drift reduced, remainder open).
- UI-ONLY: 0 standalone rows (live INSIDE rows: tab actions restored, liveness notes added, Requesting/Unknown expressible — each tied to its feature row).
- BACKEND-ONLY / DUPLICATED / UNSAFE: 0 (no feature is backend-without-UI; mirrors are parity contracts; UNSAFE needs ingestion proof — none found, review recorded).

## Gate outcomes applied

- TEST EXISTS vs CORRECT: every row with tests names the residual effect-observation gap explicitly or pins the oracle (preservation 3.2–3.5). No gaming test asserted as correct. Budgets re-baselined ONLY with measured deltas + documented justification (edit_many).
- UI EXISTS vs WIRED: every surface traced; the three prior UI-ONLY absences (cards, Requesting/Unknown, CONNECTED badges) are now hardened with evidence; remaining error/empty/loading pass is open work, not a hidden gap.
- CODE EXISTS vs WORKS: all coded features cap at PARTIALLY — none promoted without transition + failure + preservation proof (soak/e2e still open, tracked as blockers).


---

## Addendum 2026-11-08 — voice pipeline defect pass (Kiro)

**Scope:** `src/main/voice/**`, `src/main/live/SpeechScheduler.ts`, `src/renderer/main/audio/**`,
`src/renderer/main/hooks/useContinuousListen.ts`, `useDictation.ts`, `src/main/calls/CallGatewayServer.ts`,
plus the e2e gating of `voice-benchmark.e2e.test.ts`.

**Fixed & tests green (verified locally: voice/STT/TTS + live suites):**

1. Renderer `pcmRecorder` leak — `take()` no longer empties the chosen subsystem buffer implicitly when the caller wants only a peek; added non-destructive `peek()`; live preview now reads a bounded `tail()` (`useContinuousListen`) instead of the whole utterance every tick.
2. Log flood `voice:text_delta ... another task` (audit D3, logged as D3 in TEST_THREADS_AND_GAPS.md) downgraded to debug and only when a running voice turn is awaiting that exact task id.
3. `VoiceRuntime.pump()` fire-and-forget `void` → rejections now caught via `swallow('voice.pump_crashed')`; loop already terminates via try/finally `pumping=false`.
4. `SpeechScheduler.spoken` (unbounded in a session) capped at 32 entries with recency eviction; `LiveVoiceEngine` now calls `speech.forget(id)` at endTurn/cancel/dispatch-supersede to reclaim promptly.
5. `useContinuousListen` early offset pass used `recorder.take()` even for the "confirmation" send; now `peek()`. Adaptive dictation tail raised cadence at render time only — `useDictation` passes a live getter via `interimIntervalMs`.
6. Wake-word SIGKILL escalation timer now `unref`ed.
7. `voice-benchmark.e2e.test.ts` fails on machines that have a venv but no Piper voice; now skips unless venv **and** voice file exist (addressed the §5.6 "inverse of what you want" finding).
8. `CallGatewayServer` wss error handler added (defensive; unexpected ws re-emit cannot crash the gateway).

**Confirmed consistent:** main `fanout.route(voice:play, audioWindow)` is the single owner with the
island (`islandPinned || islandVoice`) matching both renderers' predicate; a single window plays each
clip.

**Known / still open:** 4 of 7 voice plugin modules now tested (echoGuard/previewText/piper-id/
kokoro-id+PARENT_WATCHDOG — `voice-plugin-cluster.test.ts`, 43 assertions); remaining Piper/Kokoro/
PythonWorker/Kitten worker-life integration not exercised (spawns Python workers); WakeWordEngine 
untested (model-dependent); `voice-context-trim` overlap not re-verified here; live `POST /transcribe`
round-trip and real `openWakeWord` not exercised without a running venv; soak proof for live voice not done.

**Environment unrelated:** `live-liveness.test.ts` previously failed because `Orchestrator.stream()` labels
provider calls with `{workspace, taskId}`; assertion updated to check the two attributes rather than the
bare-subset shape.

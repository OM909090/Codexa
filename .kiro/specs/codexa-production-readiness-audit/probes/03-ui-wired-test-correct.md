# Task 3.3 probe D — UI EXISTS vs WIRED + TEST EXISTS vs CORRECT

Bug_Condition clauses: `uiRenders AND NOT uiTracedToBackendIpcDomainSnapshot`;
`testsExist AND NOT (assertionsObserveRealEffects AND failurePathsInjected AND
gamingTestRejected)`. Expected: `uiObservesAuthoritativeSnapshot` (partial — full
proof needs 3.4 runtime traces) AND `truthfulUxWithRecovery` (bugfix 2.10 sampled).
No code changed. Extends (does not replace) the 3.2 UI-trace table (`04-ipc-graph.md` §C).

## D1. UI EXISTS vs WIRED — surface sweep (17 views, 37 hooks sampled)

Traced IPC/domain path per surface (invoke seed + push subscription + hook):

| Surface | Rendered state | Traced path | Verdict |
|---------|---------------|-------------|---------|
| Settings → CallsPanel | gateway urls, pair code, devices, calls, live banner, history | `callGatewayInfo/callList/callDevices` + `onCallState` (patch row / refresh on race) | WIRED (transport). Truthfulness caveats → P3-02 (no Requesting/Unknown consumer; banner omits direction) |
| ActivityPanel | live rows + channel chips + diagnostics | `activity:snapshot` + `channel:get-health` seeds; `activity:changed` + `channel:health` pushes via `useActivitySnapshot`/`useChannelHealth`/`deriveActivity` (real-id invariant, no fabricated rows) | WIRED. Liveness-blind → P3-04 |
| Sidebar | per-channel dots | `useChannelHealth` | WIRED. Same caveat |
| WhatsAppView | STATUS_META pairing states, health chip (Reconnecting/Degraded/Offline + detail), agent strip, contacts, quarantine banner, ctx meter | `useWhatsApp` + `channelHealth.whatsapp` (independent transport signal, comment-pinned) + `useAgentStream` + guarded `whatsappContextUsage` | WIRED — exemplary degraded UX (any non-connected health shown even while pairing reads Connected; unlink waits for bridge; history-load failure toasted distinctly) |
| TelegramView | ConnectionChip (Disabled/No-token vs live health + detail), agent status, sessions, allowlist | `useChannelHealth` + redacted-settings presence test (`isSecretSet`, fixes the always-false `hasToken` bug) + `restoreWorkspaceSession` | WIRED — exemplary: states WHY when it can't run instead of misleading "disconnected" |
| Settings provider tab | model list, NIM status (loading/ok/error/idle), base-URL/model drafts | `listModels()` + connection-signature refetch + focus refetch + bounded retry | WIRED — honest empty/error states (`No models returned`, `Could not reach the provider`) |
| Chat/Composer/MessageList | turns, tool rows, approvals, asks | `chat:send*` + `agent:event` + approval/ask channels | WIRED (false-completion gates → 3.4) |
| ContextGauge/Meter | window fill, compaction | `context:state`, ledger, `compaction:report` | WIRED (ledger-growth → 3.5) |
| KnowledgeView/HealthStrip | graph, health | knowledge invokes + `onKnowledgeChanged` | WIRED |
| SwarmPanel/Graph/Inspector | runs/agents/traces | swarm invokes + `onSwarmEvent` | WIRED |
| BrowserView/AgentBrowserPane | frames | `onBrowserFrame` (view-only mirror) | WIRED |
| ArtifactsBar/ArtifactPane/RenderDock/FileViewerPane | artifacts, open files | `artifacts:list` + `artifact:changed` + `file:open` | WIRED |
| TerminalPane | PTY I/O | terminal invokes + routed `terminal:data` | WIRED (routed confidential) |
| Dashboard fleet | session roster | `activitySnapshot` + `listState` (real-id invariant) | WIRED (placeholder-`ws:` synthesis noted in AUDIT_REPORT S9b → 3.8 hygiene, not new) |
| IslandView | mic/voice states, earcons | `onVoiceState`/`onIslandState` | WIRED (voice-health caveat P3-03 applies upstream) |
| VoiceBenchmarkPanel | benchmark runs | `benchmarkVoice` | WIRED |
| Tool-call cards (read/edit/write) | per-tool card | NO component, NO channel | UI-ONLY (absent) — already rowed F-06, unchanged |

**No NEW UI-ONLY surface found.** Every rendered state traces to a backend/IPC/domain
path except the already-rowed absences (desktop Requesting/Unknown → F-01/P3-02;
tool-call cards → F-06). No optimistic invention observed in any wired surface:
loading states resolve to error/empty (Settings failed-load branch, Telegram
inactive-reason chip, WA pairing states, provider error strings), and empty states
read as empty (no fabricated rows — `deriveActivity` idle-suppression,
`isRealSessionId`).

## D2. Truthful error/empty/loading UX sample (bugfix 2.10)

- Loading→error: Settings failed-load branch ("Could not load settings." + Retry,
  distinct from infinite "Loading…"); provider `modelsError`; WA `loadHistory`
  failure toast ("Couldn't load …" ≠ "No messages yet").
- Degraded: Telegram chip + detail; WA health chip + detail; voice STT-degraded
  detail; quarantine banner (holds replies, explains why, offers resume).
- Empty: "No phones paired yet", "No calls yet", "No Telegram conversations",
  "No messages yet in this session" — all read as empty, none as loaded.
- Awaiting-confirmation: unlink waits for bridge (`unlinking` state); pair-code
  mint surfaces bridge errors; hang-up refreshes after `callEnd`.
- Destructive-confirmation: unlink uses `window.confirm` with consequence text.
No stale/optimistic/silent/misleading UX found in the sampled surfaces. Full
empty/loading/error pass remains 3.5 scope (soak + transition injection).

## D3. TEST EXISTS vs CORRECT — gate sample

| Suite | Assertions observe real effects? | Failure paths injected? | Gaming rejected? | Verdict |
|-------|----------------------------------|-------------------------|------------------|---------|
| 15 call tests (`call-state-machine/gateway/orchestrator/audio/contract-parity/persistence/…`) | yes (transition legality, idempotent mutations, 404-not-403, detail-never-crosses-wire, parity set-equality, restart pessimism) | yes (illegal moves throw with legal list; unknown statuses; revoked-while-down; retry-after-decline; unauthenticated callers) | yes (parity parses real Kotlin source; unknown-status survival asserted both sides) | CORRECT (sampled) |
| `channel-health.test.ts` | yes (exactly-one emit, stamped `at`, registry snapshot order + disposal) | yes (degraded/disconnected/retrying transitions) | yes (no bare-truthy asserts on health) | CORRECT |
| `secret-redaction.test.ts` + `log-event` + `EnvScrubber` paths | yes (blank-to-`***`, real-in-memory, counts preserved, trunc 200) | yes (synthetic secrets in temp dirs) | yes | CORRECT |
| Preservation suite (27) | yes (byte-identical round-trips, effect oracles, seeded orderings) | yes (escapes, traversal, null bytes, sensitive names) | yes (deterministic seeds, oracle comparisons) | CORRECT |
| Gaming-pattern sweep (`toBeTruthy()$`, `expect(true)`, `.skip`, `TODO test`) | 18 files matched the (broad) pattern | — | NOT TRIAGED — matches include legitimate uses (`toBeTruthy` on real predicates, `it.skipIf` on live-key tests, TODO scanners). Listing is a 3.8 triage input, NOT a gaming verdict | CANDIDATE LIST ONLY |

**No gaming test verdict claimed.** No test weakened, no assertion touched. The
sweep output is recorded for 3.8: triage the 18 files, reject-or-justify each bare
assertion, and row any genuine gaming test as a matrix correction with evidence.

# Task 3.2 — State graph (per owned datum, read-only)

Notation: `STATE --guard--> STATE (owner)`. Guards that throw/reject named.
`INVALID` = forbidden render/transition per bugfix.md 2.5 + design Fix §5.

## S-01 CallStatus (desktop, OWNED by `shared/callModel.ts` + CallOrchestrator/CallRepository)

States (12): requested, queued, ringing, connecting, active, on_hold, ending,
ended, rejected, missed, cancelled, failed. Terminal: ended/rejected/missed/cancelled/failed.

```
requested --canTransition--> queued | ringing | rejected | cancelled | failed
queued    --canTransition--> ringing | rejected | cancelled | failed
ringing   --canTransition--> connecting | rejected | missed | cancelled | failed
connecting--canTransition--> active | failed | cancelled
active    --canTransition--> on_hold | ending | failed | cancelled
on_hold   --canTransition--> active | ending | failed | cancelled
ending    --canTransition--> ended | failed
ended|rejected|missed|cancelled|failed --(none)--> (terminal, nextStatuses = [])
```

- Guards: `assertTransition` THROWS (`IllegalTransitionError`, terminal message,
  unknown-status message) — never coerces. `isCallStatus` rejects unknowns
  (`teleporting`, `CALLING`, `active `, `''`, null, 42 → false).
- Derived (independent axes, never conflated): `isTerminalStatus` (over?),
  `hasLiveMedia` (audio flowing? active/on_hold only), `isRinging` (ringing only).
- Restart: `reconcileAfterRestart` — requested/queued→cancelled, ringing→missed,
  connecting/active/on_hold→failed, ending→ended, terminal→null. NEVER ACTIVE (pinned).
- Direction: `CallDirection` fixed (`agent_to_user|user_to_agent`), never changes.
- Owner: `CallOrchestrator` (transitions) + `CallRepository` (rows) + `CallEvent` trail.
- Evidence: `src/shared/callModel.ts`; `call-state-machine.test.ts`;
  preservation 3.4 oracles. HEALTHY LEG — preserve exactly.

## S-02 CallUiState (Android ONLY, OWNED by `domain/call/CallUiState.kt`; desktop ABSENT → F-01)

```
Idle --(request sent)--> Requesting --(gateway answers, understood status)--> Live(...) --(terminal)--> Live(finished=true)
Idle --(unrecognized status)--> Unknown(callId, rawStatus) --(re-fetch)--> Live | Idle
Live --(media dropped, recoverable)--> Live(reconnecting=true) --(recovered|failed)--> Live | Live(finished=true)
```

- Fields: Live(callId, correlationId, workspaceId, agentId, agentLabel, purpose,
  status, direction=AGENT_TO_USER, agentSpeaking=false, reconnecting=false, finished=false).
- Rules (from KDoc + brief): UI observes this snapshot ONLY; never flips flags on
  button tap. Requesting shows waiting with direction ONLY — no ring, no audio,
  no progress. Unknown forces re-fetch — never renders as Idle.
- FORBIDDEN (INVALID, blockers in matrix):
  - `Requesting --rendered-as--> calling|ringing|live` INVALID (optimistic invention).
  - `Unknown --rendered-as--> Idle` INVALID (live conversation vanishes).
  - `Live --without direction-->` INVALID (missing direction = BROKEN per design Fix §5).
- Desktop gap (F-01): NO `CallUiState` type in `src/shared/callModel.ts`;
  gateway projection omits `agentSpeaking`/`reconnecting`; no Unknown rule.
  Desktop CallsPanel observes `CallStatus` rows (healthy leg) but cannot express
  Requesting/Unknown truthfulness. → 3.3 probe + 3.6 mapping. Report-only here.

## S-03 ChannelHealth (OWNED by `core/channelHealth.ts` registry; observed by renderer)

```
(absent) --emitChannelHealth--> connected | degraded | disconnected | retrying --(transition)--> (any, latest-wins)
```

- Shape: `{channel: voice|telegram|whatsapp, status, detail?, at}` (`types.ts:1073`).
- Guards: exactly-one emit per real transition (preservation 3.2 oracle);
  snapshot order stable voice→telegram→whatsapp (preservation 3.3 oracle).
- WhatsApp mapping pinned: connected→connected, connecting→retrying, qr→degraded,
  disconnected/logged_out→disconnected (preservation 3.4 oracle).
- MISSING → F-03: NO heartbeat/media-flow/supervision/liveness fields.
  `connected` today = last reported transition, not proven health. → 3.3 liveness probes.
- Gateway WS liveness (adjacent healthy leg): ping 15s / pong-timeout 10s sweep,
  unanswered-ping terminates (fixes connected-forever for gateway sockets only).

## S-04 Session/conversation binding (OWNED by SessionService/SessionRepository)

```
(none) --create--> session --adopt--> active-per-workspace --restore--> reseeded memory
   └--childCreated (subagent, non-destructive)--> nested session (never wipes live window)
   └--delete--> session:deleted --> cache-drop (FK-safe) --> fresh resolve
   └--divergence--> checkDivergence diagnostic (expected vs persisted counts)
```

- Guards: `sessionIdForScopeKey` stamps task→session; bare/channel keys unstamped;
  `parseSessionWorkspace` fails closed (garbage→undefined, never assistant).
- Evidence: `session-*.test.ts`, `conversation-session.test.ts`,
  `session-divergence.test.ts`, `subagent-sessions.test.ts`. HEALTHY LEG.

## S-05 Workspace isolation (OWNED by predicates in `shared/types.ts` + WorkspaceService)

```
workspace ∈ {assistant, code, telegram, whatsapp} (+ retired studio → migration)
autonomy: assistant/code→prompt, telegram/whatsapp→owner, unknown→deny (fail-closed)
isolation: whatsapp→true (hard), unknown/''→true (fail-closed), owner surfaces→false
```

- Guards: every call site shaped `isHardIsolated ? denyPrivilege : allowPrivilege`;
  `perUserSubdir` whatsapp-only; `sanitizeSegment` strips traversal + leading dots, cap 80.
- Evidence: preservation 3.5 oracles. HEALTHY LEG. First-class gate tokens missing (F-04).

## S-06 Context ledger (OWNED by ContextLedger + ContextStateRepository)

```
estimate --calibrate(provider usage)--> reading --peak--> high-water --compact--> baseline
```

- Guards: token budgets + adaptive window; compaction checkpoints + handoff guarantees;
  loss-visibility UI. Long-run ledger-growth accounting MISSING → F-09 (3.5).

## S-07 Memory/episode/profile/recipe scopes (OWNED per-scope stores)

```
turn --remember(scope)--> scoped store --recall(scope)--> digest (framed untrusted)
```

- Guards: scope isolation per `parseSessionWorkspace` (preservation 3.3 oracle:
  remember→recall identical per scope, no crossover). Ownership table MISSING → F-04.

## S-08 Knowledge graph + fabric (OWNED graph nodes/edges, slots, evidence rows)

```
ingest(untrusted) --extract--> nodes/edges --fuse/rank--> answer + evidence citations
contradiction --> supersede trail (props._superseded, conflict_count forward)
```

- Guards: privacy isolation (owner-only refused outright, fail-closed);
  LightRag fallback on Qdrant down. Ownership/isolation gates carry F-04.

## S-09 Tool approval lifecycle (OWNED by ApprovalService pending map)

```
request --emit approval-request--> pending --respond--> resolved
   └--cancel/supersede/timeout--> auto-resolve(false) + emit approval-resolved (exactly-once)
```

- Guards: keyed `${taskId}:${toolId}`; stale modal auto-dismiss via `ask:resolved`/
  `approval-resolved`. Evidence: `approval-service.test.ts`. HEALTHY LEG.

## S-10 Gateway device/call pairing (OWNED by CallGatewayServer + CallRepository)

```
pairing(code, 60s TTL, single-use) --redeem--> device(hash persisted atomic, repo row)
socket --ping(15s)/pong(10s)--> alive | terminated(+close teardown once)
audio claim --deviceMaySpeak(active|connecting)--> frames | dropped-loudly
call over --> endVoice + claim release + audio.close
```

- Guards: token never stored/logged (hash only); revoked stays revoked (DB authority);
  atomic write-temp-rename; per-call voice sessions (no shared transcript buffers).
- Evidence: `call-gateway.test.ts`, `call-orchestrator.test.ts`. HEALTHY LEG (transport).

## S-11 Activity snapshot (OWNED by SessionService activity sig)

```
turn progress --sig-change--> activity:changed (dedup: same sig suppressed)
```

- Guards: sig-gating (preservation pins no-spam). HEALTHY LEG.

## Forbidden-transition summary (INVALID — any occurrence is a P0/P1 blocker)

| # | Forbidden | Marks |
|---|-----------|-------|
| X-01 | Requesting rendered as calling/ringing/live (audio/progress invented) | INVALID — UI-ONLY + P0 |
| X-02 | Unknown rendered as Idle (live state vanishes) | INVALID — UI-ONLY + P0 |
| X-03 | requested→active or ringing→active skip (audio before ring) | INVALID — throws `IllegalTransitionError` (guard holds) |
| X-04 | terminal→any (resurrection) | INVALID — throws (guard holds) |
| X-05 | restore as ACTIVE after restart | INVALID — `reconcileAfterRestart` never ACTIVE (guard holds) |
| X-06 | CONNECTED reported without heartbeat/reconnect/media-flow/supervision | INVALID — sticky CONNECTED + P1 (guard missing → F-03) |
| X-07 | direction missing on call snapshot | INVALID — BROKEN + P1 (rule for 3.6) |
| X-08 | write/edit success asserted without read-back observation | INVALID — false completion + P0 (guard missing → F-02) |

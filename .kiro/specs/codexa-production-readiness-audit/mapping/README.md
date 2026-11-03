# Task 3.2 — Static mapping, graphs, verification matrix scaffold (read-only audit evidence)

Scope: workspace `/home/om/Desktop/antigravity` + `codexa-android/`.
Method: static reads only. No production code written, no code modified, no secrets
collected (all evidence redacted). Safe hardening only: new `.md` under this
`mapping/` dir; repo-root `VERIFICATION_MATRIX.md` / `SCORECARD.md` / `BLOCKERS.md`
intentionally NOT created (preservation 3.8 pins their absence until 3.8).
No `ToolCard.tsx`, no `SnapshotMapping.ts`, no batched-edit primitive added
(exploration probes 5/6 still FAIL as expected — that is correct for this phase).

Prior: Task 3.1 inventory complete — 28 features in `../inventory/`
(`00-INVENTORY-INDEX.md` + 6 system-map shells, findings F-01..F-10).
Locked tests untouched:
`src/__tests__/production-readiness-exploration.test.ts` (7/7 FAIL expected),
`src/__tests__/production-readiness-preservation.test.ts` (27/27 PASS expected).

## Artifacts in this dir

| File | Content | Design anchor |
|------|---------|---------------|
| `00-filled-system-maps.md` | Filled supplement to SM-01..SM-28 shells (every field filled or marked MISSING → F-xx; no shell mutated) | Fix §1 |
| `01-dependency-graph.md` | Module → module edges, blast radius, cycles, unowned edges | Fix §3.1 |
| `02-state-graph.md` | Per owned datum states/transitions/guards/owners; CallUiState + forbidden renders marked invalid | Fix §3.2 |
| `03-event-graph.md` | Publisher → bus → subscriber, ordering/dedup/leak accounting | Fix §3.3 |
| `04-ipc-graph.md` | main↔preload↔renderer + gateway↔Android channels; UI-trace table (traced or UI-ONLY) | Fix §3.4 |
| `05-verification-matrix-scaffold.md` | 30 rows: Feature \| Claim \| Evidence \| Status \| Score impact \| Blocker (allowed statuses only) | Fix §2 |
| `06-drift-list.md` | Doc/code/system-map drift list (D-01..D-12) | Fix §2/§7 |

## Graph summaries

- Dependency: 1 composition root (`backend/createBackend.ts`) → ~30 domains;
  4 spine leaves (`shared/types`, `shared/ipc`, `shared/events`, `security/*`)
  with widest blast radius (`EventBus`, `DatabaseService`, provider gateway,
  IPC contract). No import cycles confirmed in sampled core; 2 intentional
  event-level cycles (SessionService↔ChatService, Orchestrator↔CallAgentTurn)
  via bus only. 3 unowned edges (stray tmp file, root Hive doc, computer-use UI wiring).
- State: 11 owned data documented. `CallStatus` (12 states, `assertTransition`
  throws, `reconcileAfterRestart` never ACTIVE) is healthy leg. `CallUiState`
  (Idle/Requesting/Live/Unknown + direction/agentSpeaking/reconnecting/finished)
  exists ONLY on Android — desktop absent (F-01). Forbidden
  Requesting→rendered-as-live and Unknown→rendered-as-Idle explicitly INVALID.
  `ChannelHealth` lacks heartbeat/media-flow/supervision (F-03). Ownership table
  absent (F-04).
- Event: 40+ `BusEvents`; 18 publisher sites, 12 subscriber sites mapped.
  Ordering synchronous + snapshot + thrower-isolated. Dedup: health latest-wins,
  activity sig-gated, approval exactly-once. Leak: maxListeners 200 warns;
  per-turn `CallAgentTurn.off()` pinned; full soak accounting deferred to 3.5 (F-09).
- IPC: ~120 `IPC.*` channels, preload `window.codexa` 1:1 (invoke + on/unsub),
  ~40 renderer hooks. Guards `IpcGuard/IpcSenderGuard/IpcWindowPolicy` +
  fail-closed routed delivery. Versioning implicit (finding D-09). Gateway
  HTTP+WS `/v1/stream`: pairing 60s single-use, token-hash persisted atomic,
  heartbeat 15s/pong 10s, replay 512, paced audio. Gateway omits
  agentSpeaking/reconnecting/Unknown (F-01/F-05).

## Matrix row count

30 rows: 28 features (SM-01..SM-28) + 1 DEAD (stray tmp file) + 1 INCONSISTENT
(doc drift bundle). Statuses: 0 VERIFIED, 26 PARTIALLY, 1 BROKEN (android-connections),
1 UNTESTED (computer-use), 1 DEAD, 1 INCONSISTENT. No VERIFIED claimed in scaffold
phase (end-to-end + failure + preservation proof gates 3.3–3.5 first). No UNSAFE
claimed without 3.3 ingestion proof; no DUPLICATED (mirrors are parity-tested
contracts); ZOMBIE candidates noted for 3.8 (studio remnants), not yet rowed.

## Drift highlights

- D-01 root `ARCHITECTURE.md` = Hive 100-agent doc, not Codexa (unowned, INCONSISTENT).
- D-02 `docs/CODEXA_ARCHITECTURE.md` stale counts (131 vs 235 tests, 15 vs 17 repos,
  ffmpeg vs Remotion, missing gateway/stability spine).
- D-03/D-04 CallUiState + gateway projection gaps (F-01/F-05) vs Android contract.
- D-09 IPC versioning implicit vs design requirement.
- Full list: `06-drift-list.md` (D-01..D-12).

## Gates applied per row

TEST EXISTS vs CORRECT (assertions observe real effects? failure paths injected?
gaming rejected?), UI EXISTS vs WIRED (traced to backend/IPC/domain snapshot?
optimism → UI-ONLY + blocker), CODE EXISTS vs WORKS (transition + failure +
preservation proof? else cap at UNTESTED/PARTIALLY).

Requirements: bugfix.md 2.1, 2.2, 2.3, 2.11, 3.6.

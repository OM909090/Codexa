# Task 3.6 — Deep Codexa-Android connection map (read-only audit evidence)

Task: `tasks.md` §3.6. Bug_Condition: `isBugCondition` where
`androidExchangeOccurs AND NOT androidSnapshotMappingVerified` (bugfix.md 1.12).
Expected: `androidMappedAndProven` (bugfix.md 2.12).
Preservation: healthy gateway↔companion exchanges behave identically; no protocol
change without approval (bugfix.md 3.7).

Policy: **read-only**. Zero product files modified; zero test files modified; zero
gates altered. No optimism introduced; no secrets collected (evidence = paths +
field names + test names; synthetic-only where values appear — every callId,
deviceId, token, code below is invented for illustration, never copied from a
store, log, or fixture). Locked tests untouched. All findings report-only with
scorecard/blocker pointers — no repair applied, none recommended in this task
(repairs belong to 3.9 under policy; ranking belongs to 3.8).

Files in this directory:

| File | Contents |
|------|----------|
| `README.md` (this file) | index + provenance + locked-test re-confirmation + preservation statement |
| `00-transport-topology.md` | topology + per-channel table (direction, auth, reconnect) + desktop IPC leg + audio-wire mirror + absent transports (FCM/WebRTC) |
| `01-snapshot-mapping.md` | authoritative desktop-field → Android-field table (call/session/workspace/agent/context) + unmapped findings U-01.. + rule checks R-01.. (direction / Requesting / Unknown / context scoping) |
| `02-transition-proofs.md` | end-to-end transition proofs T1..T10 with pre/post snapshots + recovery behavior (static trace-throughs, method stated honestly) |
| `03-blockers.md` | new blocker candidates P6-01..P6-09 (report-only, for 3.8 ranking) + carry-forwards |
| `04-android-summary.md` | transport map summary + mapping coverage + proof results + new blockers + inputs to 3.8/3.9/3.10 |

Related prior evidence: `../mapping/` (30-row matrix incl. row 28 BROKEN, D-01..D-12,
`04-ipc-graph.md` §B gateway channels G-01..G-08), `../probes/` (P3-01 provenance,
P3-02 truthfulness-unwired, `00-call-truthfulness.md` A1/A2/A3), `../runtime/`
(FC-01..FC-08, P4-01..P4-06), `../soak/` (FI-01..FI-32, P5-01..P5-06).

## P1. Provenance — HEAD vs TREE (verified 2026-10-11)

`git status --short` (≈130 paths): the entire calls stack under audit is
**UNTRACKED working-tree evidence, NOT in HEAD**:

- `src/shared/callModel.ts` (desktop `CallUiState`, `toCallUiState`,
  `callUiStateRequiresRefetch`) — untracked (`??`).
- `src/main/calls/` (all 10 files incl. `CallGatewayServer.ts`,
  `CallOrchestrator.ts`, `CallRepository.ts`, `GatewayDelivery.ts`,
  `drive-incoming.tmp.ts`) — untracked (`??`).
- `codexa-android/` (entire tree incl. `SNAPSHOT_MAPPING.md`, 34 Kotlin files) —
  untracked (`??`).
- `scripts/live-gateway.ts`, `scripts/verify-call-e2e.ts`,
  `scripts/voice-gateway-dev.ts` — untracked (`??`).
- `src/__tests__/call-*.test.ts` (15 files), `call-contract-parity.test.ts`,
  locked exploration/preservation suites — untracked (`??`).
- Tracked-and-modified files read but NOT relied on as call evidence:
  `src/main/core/channelHealth.ts` (M), `src/shared/types.ts` (M),
  `src/shared/ipc.ts` (M), `src/preload/index.ts` (M).

Treatment: every finding that depends on untracked files is marked **TREE**;
every finding verifiable from HEAD-tracked files or pure absence is marked
**HEAD**. Whether the tree is adopted, amended, or reverted is a 3.8 + 3.9 owner
decision. In particular the whole Bug_Condition clause for this task
(`androidExchangeOccurs AND NOT androidSnapshotMappingVerified`) is evaluated
against the working tree: on HEAD alone there is NO gateway and NO companion,
so the clause's subject does not exist in the committed baseline.

Drift-within-tree note (extends D-03/D-04/D-10): `docs/ANDROID_COMPANION_IMPL.md`
is **TRACKED** (in HEAD) but describes a strictly older state than the untracked
tree — §0 "Grounding" says no calls table / no orchestrator / no gateway / no
Android app ("Not started", "None", "GAP"), while the tree contains all of them.
The doc also promises a WebRTC + FCM topology (§1, P1–P4 roadmap) the tree does
NOT implement (v1 media is the audio bridge over the gateway socket; FCM is a
future P1 per `defaults.ts`). So D-10 is now concrete: the tracked doc
UNDERCLAIMS what the tree built (gateway, orchestrator, app exist) and
OVERCLAIMS the transport (WebRTC/FCM vs bridge/socket). Filed as P6-09.

## P2. Locked-test re-confirmation (no modifications, read-only runs)

`npx vitest run` on the two locked suites, 2026-10-11:

- Exploration (`production-readiness-exploration.test.ts`), run alone:
  **6 passed / 1 failed**. Probes 1–6 PASS on tree tokens (CallUiState,
  readBack/intent gates, heartbeat/liveness types, ownership tokens,
  SNAPSHOT_MAPPING.md, edit_many + ToolCard presence). Probe 7 FAILS as designed
  (no VERIFICATION_MATRIX/SCORECARD/BLOCKERS artifacts — by design until 3.8).
  Shift vs task-1 record (7/7 FAILED) and vs 3.5 record (4/7 PASS) is fully
  explained by tree additions (P3-01 class); token presence ≠ proven (same
  hazard as P3-01/P4-06 — see rule checks R-01..R-04 in `01-snapshot-mapping.md`
  for what the tokens do NOT prove).
- Preservation (`production-readiness-preservation.test.ts`), run alone:
  **27/27 PASS** (holds — byte-oracles, gates, isolation/redaction, doc-agreement
  pins all green; the P5-06 `edit_many` expansion note is resolved in the tree:
  the pin now covers the expanded surface).
- Combined-run anomaly (record-only, NOT a regression): running BOTH suites in
  one `vitest run` invocation produced `5 failed | 29 passed (34)` with an
  esbuild transform error `Multiple exports with the same name
  "HEARTBEAT_FRESH_MS"` in the TREE-modified `src/main/core/channelHealth.ts`
  (duplicate import line 1–2 + `export const` line 33 alongside the re-export
  block). Isolated runs are green as above. The duplicate-export is pre-existing
  tree state, untouched by this task; 3.10 must re-baseline against the ADOPTED
  tree and treat combined-vs-isolated runner differences as runner behavior, not
  product behavior. No fix applied (3.9 owns repair policy).

## P3. Preservation statement (3.7, 3.8)

- Zero product files modified; zero test files modified; zero gates altered.
- Zero protocol change: no endpoint, schema, status vocabulary, auth rule, or
  reconnect behavior altered, suggested, or "fixed" in passing.
- Zero optimism introduced: no render path altered, no snapshot invented, no
  assertion weakened, no secret collected.
- Already-healthy exchanges read but untouched: idempotent pairing/answer/decline,
  correlation-key dedupe, 404-instead-of-403 anti-probe rule, replay-from-ack,
  heartbeat sweep, claim-gated audio, reconcile-never-ACTIVE.
- All new findings are report-only with scorecard/blocker pointers (see
  `03-blockers.md`); no repair applied, none recommended in this task.

## P4. Red lines observed (none crossed)

No secret in output (all ids/tokens/codes synthetic); no live chaos executed
(proofs are static trace-throughs, method stated in `02-transition-proofs.md`);
no user data touched; no Unknown→Idle render found; no Requesting→live render
found (one asymmetry filed as P6-03); no `connected` past death-bound on the
gateway socket path (heartbeat sweep holds per FI-28/FI-29 carry).

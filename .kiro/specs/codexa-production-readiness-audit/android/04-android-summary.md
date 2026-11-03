# Task 3.6 summary — transport map, mapping coverage, proof results, blockers (for the orchestrator)

## Artifact locations (all under `.kiro/specs/codexa-production-readiness-audit/android/`)

- `README.md` — index + HEAD-vs-TREE provenance + locked-test re-confirmation + preservation + red lines.
- `00-transport-topology.md` — topology (bridge/socket v1, no WebRTC/FCM) + 16-channel table G-01..G-08/G-07a..i (direction/auth/reconnect) + desktop IPC leg + audio-wire mirror + phone-side stream handling + never-on-wire list.
- `01-snapshot-mapping.md` — authoritative field table M-01..M-17 + S-01..S-06 + rule checks R-01..R-04 + coverage roll-up.
- `02-transition-proofs.md` — static trace-through proofs T1..T10 (pre/post snapshots + recovery; method stated honestly — no live execution).
- `03-blockers.md` — P6-01..P6-09 candidates (report-only) + carry-forwards (P3-01 extended, P3-02 confirmed, D-04 superseded-in-tree, rows 29/30).
- `04-android-summary.md` — this file.

Zero product files modified; zero test files modified; zero gates altered. No
protocol change. No secrets (all ids/tokens/codes synthetic).

## Transport map summary

Desktop gateway (`CallGatewayServer`, HTTP JSON ≤256KiB + WS `/v1/stream`) ↔
Android (`GatewayClient` OkHttp + `CallRepository` + Compose nav). 16 channels:
pairing (60s single-use, hash-persisted), WS + 15s/10s heartbeat sweep
(corrected — old rule killed healthy sockets), seq-numbered state broadcast
(replay-512, ack-cursor), claim-gated mic frames (loud drops, backpressure
fails the call, never silent), paced agent-audio pump (barge-in-able,
playback_stop), floor phases, workspace/session/agent lists, DB-authoritative
call reads (404-not-403 anti-probe), idempotent place/answer/decline/end
(correlation-key dedupe incl. finished calls; retried answer cannot revive),
decision-as-instruction register, instant-revoke, FCM-token store (stored, never
used — no sender). Desktop IPC leg (`call:*` channels) desktop-mint-only.
Audio wire (0x01/0x02, 640B mic, 64KiB cap) matches numerically, test-unpinned
(P6-06). Agent runtime never owns a phone socket (port-separation holds).

## Mapping table coverage

- `publicCall` 15 keys: **11 HOLDS** (callId, correlationId, workspaceId,
  agentId, status→Live/Unknown, direction-at-source, finished≡terminal,
  rawStatus→Unknown, endReason→history, timestamps, purpose) / **2 PARTIAL**
  (silent-`orEmpty` fallbacks; ring frame advances no state) / **1 equivalent**
  (finished derived locally) / **2 accepted-by-design** (taskId, priority) /
  **1 live-unmapped** (`seq` — phone never parses/sends ack/resume, U-02).
- Session/workspace/agent: handoff + workspace list + hardcoded-legal agent +
  404-everywhere conflicts HOLD; `role`/`sessionId-cache` unmapped-documented.
- **Context/version: 1 MAJOR UNMAPPED (U-04)** — no version field exists on
  either end; mid-call context push has no wire form; mapping doc asserts the
  rule the code has no register for.
- Rules: R-01 direction-required HOLDS at source (malformed-fallback ring-ward
  caveat P6-01); R-02 Requesting HOLDS with field-asymmetry (P6-03); R-03
  Unknown-derivation HOLDS, Unknown-recovery UNWIRED both ends (carry);
  R-04 coarse workspace isolation HOLDS, versioned scoping ABSENT (P6-02).

## Transition proof results (T1..T10, static trace-throughs)

- PROVEN: T1 happy-path (modulo P6-04 incoming-active nav asymmetry), T2
  decline+idempotency (anti-resurrection exemplary), T3b/T3c media-loss + socket-
  drop teardown, T4 finish paths incl. restart-reconcile (by design; live drill
  = soak L-08), T5 session handoff, T7 workspace-conflict 404s, T8 outgoing
  delegation, T10 server-side transcript/decision registers.
- PROVEN-AT-SOURCE / PARTIAL-ON-RENDER: T3a `connecting`/`reconnecting`
  (incoming has no route; watch covers ACTIVE only — P6-04).
- DERIVATION-PROVEN / RECOVERY-UNWIRED: T6 Unknown→re-fetch (P6-05 carry).
- UNPROVEN (DOC-ASSERTED, CODE-ABSENT): T9 mid-call context update (P6-02/U-04).
- LATENT (parse-exists, emit-absent, kind-dropped): T10 stream-transcript leg.

## New blockers (P6-01..P6-09, report-only — 3.8 ranks)

- Major: P6-02 (no context-version field + kind-drop), P6-08 (FCM stored-never-
  used; background delivery unproven — needs release-gate caveat).
- Moderate: P6-01 (malformed-direction defaults ring-ward), P6-03 (observed-
  state inference fallbacks + Requesting asymmetry), P6-04 (incoming-active/
  CONNECTING nav + watch gaps), P6-09 (tracked Android doc doubly drifted —
  extends CB-09/D-10).
- Minor/hygiene: P6-05 (resume-unenforced + seq:0 + display-provenance bundle),
  P6-06 (audio parity unpinned), P6-07 (dead-socket fan-out + banner bound).

## Bug_Condition verdict for this task

`androidExchangeOccurs AND NOT androidSnapshotMappingVerified` → **STILL HOLDS
(partially)**: the exchange is now MAPPED field-for-field (this directory +
TREE `SNAPSHOT_MAPPING.md`), but NOT VERIFIED end-to-end — R-03 recovery
unwired, R-04 versioned scoping absent (U-04), T9 unproven, T6 recovery unbuilt,
live execution (soak L-08 slices) not run. `androidMappedAndProven` is NOT yet
satisfied; row 28 stays BROKEN (correct per gates — no promotion without
transition + failure + preservation proof). The mapping half of the conjunct is
done; the proven half is explicitly itemized above so 3.8 can score it and 3.10
knows exactly what live evidence to demand.

## Inputs to later tasks

- 3.8: row 28 stays BROKEN with P6-01..P6-09 candidates + P3-02 carry; row 30
  extended (P6-09); D-04 superseded-in-tree note; D-10 now verified-drifted.
- 3.9: safe-allowable candidates (doc corrections P6-09, parity-test hardening
  P6-06, display-provenance P6-05 tail) vs approval-required (any protocol/
  fallback-direction/semantics change: P6-01/P6-02/P6-03/P6-04/P6-08) — decision
  belongs to 3.9 under policy, listed here without recommendation.
- 3.10: re-baseline against ADOPTED tree (exploration 6/1, preservation 27/27
  isolated; combined-run transform fault on record); token-presence ≠ proven —
  demand live Unknown-frame, replay-overflow, revoked-while-down, restart-drill
  evidence (soak L-08) + a wired Unknown→refresh observer before closing R-03.

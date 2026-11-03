# codexa-production-readiness-audit Bugfix Design

## Overview

The defect is the **CODE EXISTS vs FEATURE WORKS gap** across the Codexa workspace (`/home/om/Desktop/antigravity` — Electron main/preload/renderer, agent orchestration, model/provider infra, tool execution, MCP, swarm, memory, knowledge graph, embeddings, workspace, sessions, browser/computer-use, voice, video, WhatsApp/Telegram, filesystem/terminal, persistence, artifacts, IPC, security, UI) plus the `codexa-android` companion and context/system instructions.

Important features may appear present (code, tests, UI, CONNECTED status, handles) without end-to-end verification of correctness across state transitions, failures, data/intent preservation, relational integrity, truthful state reporting, and production-quality UX. The most safety-critical instance is the `CallUiState` truthfulness contract (Idle/Requesting/Live/Unknown with direction, agentSpeaking, reconnecting, finished — UI observes domain state, never invents it).

The fix approach is **audit-first, verify-first, repair-second, no implementation code in this design**:

1. Build a repo-scale **system map** (purpose/owner/inputs/outputs/deps/state/events/IPC/DB/filesystem/external/failure/recovery/tests/UI/security/perf per feature).
2. Classify every feature with a **feature verification matrix** (VERIFIED/PARTIALLY/BROKEN/UI-ONLY/BACKEND-ONLY/DEAD/DUPLICATED/INCONSISTENT/UNSAFE/UNTESTED) with evidence.
3. Trace the **agent runtime end-to-end** (user input → session → context → memory → model → stream → tool → approval → execution → result → next step) with observe-before-assert gates to kill false completion.
4. Build **dependency / state / event / IPC graphs** plus relational and state-machine audits.
5. Build a deep **Android connection map** (desktop gateway ↔ `codexa-android`: call/session/workspace/agent/context snapshot mapping, direction/status/context rules, recovery).
6. Design **batch read/edit tooling + UI tool-call cards** to replace single-file sequential workflows.
7. Execute in a defined **audit sequence**, apply only **safe autonomous repairs** per repair policy, score with a **0–5 scorecard**, track **P0–P4 blockers**, and close with **verification + final re-audit** (deliverable report A–L with impact analysis).

This design produces audit evidence and safe hardening only. It does NOT write production implementation code.

## Glossary

- **Bug_Condition (C)**: The condition that triggers the bug — a feature is claimed or implied to work (code present, test passes, UI renders, CONNECTED/handle returned, success asserted) without end-to-end observation proving it works across states, failures, and preservation constraints.
- **Property (P)**: The desired behavior for buggy inputs — the feature is classified via the verification matrix with evidence, truthful state reporting, observed effects, liveness proof, isolation, and graceful failure/recovery.
- **Preservation**: Existing verified behavior that must remain unchanged — passing typecheck/lint/test/build, observed tool/provider/MCP effects, correct persistence round-trips, truthful UI observation, isolation/redaction, and doc/code agreement.
- **F**: The original (unfixed, unverified) workspace — code + tests + UI as they exist before this audit.
- **F'**: The fixed (audited + safely hardened) workspace — same features plus verification evidence, truthful reporting, safe repairs, scorecard/blockers, and re-audit confirmation. No destructive changes.
- **CODE EXISTS vs FEATURE WORKS**: The core gap. Code presence is not proof of correct end-to-end behavior.
- **TEST EXISTS vs CORRECT**: Tests pass is not proof unless assertions observe real effects and failure paths are injected; gaming tests are rejected.
- **UI EXISTS vs WIRED**: UI renders is not proof unless traced to backend/IPC/domain snapshot without optimistic invention.
- **CONNECTED vs HEALTHY**: A connected status or handle is not proof unless liveness, heartbeat, reconnect, media-flow, and long-lived supervision are demonstrated.
- **False Completion**: Asserting success or advancing the agent loop without observing the tool/stream/persistence effect. Hallucinated success.
- **CallUiState**: The authoritative call domain snapshot — `Idle` / `Requesting` / `Live` / `Unknown` with `direction` (incoming/outgoing), `agentSpeaking`, `reconnecting`, `finished`. UI observes this snapshot, never invents calling/ringing/live/audio/progress.
- **Verification Matrix**: Per-feature classification — VERIFIED / PARTIALLY / BROKEN / UI-ONLY / BACKEND-ONLY / DEAD / DUPLICATED / INCONSISTENT / UNSAFE / UNTESTED — with evidence.
- **System Map**: Per-feature record — purpose/owner/inputs/outputs/deps/state/events/IPC/DB/filesystem/external/failure/recovery/tests/UI/security/perf.
- **Scorecard**: 0–5 per-feature production-readiness score.
- **Blockers P0–P4**: Prioritized gaps preventing production readiness (P0 = ship-stopper through P4 = nice-to-have).
- **Tool-call Card**: Visible UI card for a tool invocation, including reading/editing/writing operations, with inputs, outputs, and status.
- **Batch Read/Edit**: Multi-file single-call reads and batched edits replacing single-file sequential calls.
- **Source-of-Truth**: The single authoritative owner of a piece of state (domain snapshot, DB, session store). All observers read from it; none duplicate or drift it.
- **Re-audit**: Final pass after repairs confirming fixes hold and preservation holds, with typecheck/lint/test/build evidence.

## Bug Details

### Bug Condition

The bug manifests when any feature, connection, status, test, UI, or audit output implies correctness without end-to-end observation. The claim source (code presence, test pass, UI render, CONNECTED status, returned handle, asserted success, rendered call state, ingested external data, log line) is either unwired to its backend/domain/effect, optimistically invented, unproven under failure/concurrency/long-run, drifted from docs/maps, leaked across trust boundaries, or unverified for truthfulness.

**Formal Specification:**
```
FUNCTION isBugCondition(feature)
  INPUT: feature of type FeatureClaim
    FIELDS:
      codeExists: boolean
      endToEndVerified: boolean
      testsExist: boolean
      assertionsObserveRealEffects: boolean
      failurePathsInjected: boolean
      gamingTestRejected: boolean
      uiRenders: boolean
      uiTracedToBackendIpcDomainSnapshot: boolean
      optimisticStateInvented: boolean
      successAsserted: boolean
      effectObserved: boolean
      intentPreservedAcrossRetry: boolean
      callStateRendered: enum {Idle, Requesting, Live, Unknown, Calling, Ringing, Connected}
      callSnapshotAuthoritative: boolean
      directionDistinguished: boolean
      unknownForcedRefetch: boolean
      connectedReported: boolean
      livenessProven: boolean  // heartbeat + reconnect + media-flow + supervision
      stateEvolves: boolean
      singleSourceOfTruthHolds: boolean
      relationshipsPreserved: boolean
      crossWorkspaceIsolationHolds: boolean
      operatesAcrossTransitionsFailuresConcurrencyLongRun: boolean
      dataPreservedAndStateTruthfulAndRecoveresAndNoLeaks: boolean
      externalDataIngested: boolean
      externalDataTreatedAsUntrusted: boolean
      errorOrDegradedOrEmptyState: boolean
      truthfulStatusWithRecoveryShown: boolean
      mapsDocsGraphsMatchCode: boolean
      scoredWithBlockers: boolean
      androidExchangeOccurs: boolean
      androidSnapshotMappingVerified: boolean
      multiFileWorkNeeded: boolean
      batchReadEditAndToolCardAvailable: boolean
      auditOutputProduced: boolean
      secretsRedactedAndVerifiedAndReaudited: boolean
  OUTPUT: boolean

  RETURN (feature.codeExists AND NOT feature.endToEndVerified)
         OR (feature.testsExist AND NOT (feature.assertionsObserveRealEffects AND feature.failurePathsInjected AND feature.gamingTestRejected))
         OR (feature.uiRenders AND NOT feature.uiTracedToBackendIpcDomainSnapshot)
         OR feature.optimisticStateInvented
         OR (feature.successAsserted AND NOT feature.effectObserved)
         OR (feature.stateEvolves AND NOT feature.intentPreservedAcrossRetry)
         OR (feature.callStateRendered IN ['Calling', 'Ringing', 'Connected']
             OR NOT feature.callSnapshotAuthoritative
             OR NOT feature.directionDistinguished
             OR NOT feature.unknownForcedRefetch)
         OR (feature.connectedReported AND NOT feature.livenessProven)
         OR (feature.stateEvolves AND NOT (feature.singleSourceOfTruthHolds AND feature.relationshipsPreserved AND feature.crossWorkspaceIsolationHolds))
         OR (feature.operatesAcrossTransitionsFailuresConcurrencyLongRun AND NOT feature.dataPreservedAndStateTruthfulAndRecoveresAndNoLeaks)
         OR (feature.externalDataIngested AND NOT feature.externalDataTreatedAsUntrusted)
         OR (feature.errorOrDegradedOrEmptyState AND NOT feature.truthfulStatusWithRecoveryShown)
         OR (NOT feature.mapsDocsGraphsMatchCode OR NOT feature.scoredWithBlockers)
         OR (feature.androidExchangeOccurs AND NOT feature.androidSnapshotMappingVerified)
         OR (feature.multiFileWorkNeeded AND NOT feature.batchReadEditAndToolCardAvailable)
         OR (feature.auditOutputProduced AND NOT feature.secretsRedactedAndVerifiedAndReaudited)
END FUNCTION
```

### Examples

- **Call truthfulness gap (Requesting rendered as live):** Companion session is `Requesting` outgoing with `agentSpeaking=false`, `reconnecting=false`. Expected: UI shows "Requesting…" waiting state with direction "outgoing", no audio, no fake progress. Actual (buggy): UI renders "Calling… ringing" with animated progress and audible ringback that does not exist. `isBugCondition` returns true via the call-state clause.
- **CONNECTED vs HEALTHY gap (WhatsApp/MCP):** Provider reports `CONNECTED` and returns a session handle. Expected: liveness proven via heartbeat + reconnect + media-flow + long-lived supervision, degraded reported truthfully. Actual (buggy): no heartbeat, no reconnect test, dropped socket reported as connected for hours. `isBugCondition` returns true via the liveness clause.
- **False completion gap (tool effect unobserved):** Agent writes a workspace file then asserts "file updated" and advances. Expected: read-back observation of bytes + persistence round-trip before asserting. Actual (buggy): write threw silently (permission/race), agent advanced, downstream step read stale content. `isBugCondition` returns true via the success-without-effect clause.
- **Android direction/context gap:** Desktop gateway sends a context/system-instruction snapshot; Android renders it. Expected: authoritative snapshot mapping with direction (incoming vs outgoing), status rules (Unknown forces re-fetch, never renders Idle), and context scoping per workspace. Actual (buggy): direction omitted so incoming vs outgoing confused, Unknown dropped as Idle so live conversation vanishes, context leaks across workspaces. `isBugCondition` returns true via the Android clause.
- **Batch tooling gap:** Developer reviews a 12-file UI change. Expected: multi-file single-call reads + batched edits + one tool-call card per read/edit/write with all three batched where applicable. Actual (buggy): 12 sequential single-file calls, no visible cards, review misses 3 files. `isBugCondition` returns true via the batch-tooling clause.
- **Edge case — healthy path (NOT buggy):** Feature has code, matrix status VERIFIED with evidence (effect observed, failure injected, UI traced to domain snapshot, liveness proven, isolation holds, typecheck/lint/test/build green). `isBugCondition` returns false; preservation applies.

## Expected Behavior

### Preservation Requirements

**Unchanged Behaviors:**
- Verified typecheck/lint/test/build passes stay green with identical scope and no new failures (Requirements 3.1).
- Already-correct provider calls, tool executions, and MCP flows keep identical observable effects — same outputs, same side effects, same ordering (Requirements 3.2).
- Already-correct persistence, session, workspace-file, and artifact round-trips stay byte-identical with backward compatibility (Requirements 3.3).
- Already-truthful UI observation (e.g., correct `CallUiState` mapping) stays truthful with zero optimism introduced (Requirements 3.4).
- Already-holding cross-workspace isolation, auth boundaries, and secret redaction stay enforced with zero leaks (Requirements 3.5).
- Already-matching docs/architecture stay matching; no new drift introduced (Requirements 3.6).
- All non-buggy inputs (healthy connections, valid states, verified paths) behave identically to pre-fix F (Requirements 3.7).
- Where repair risk exceeds policy, report-only with scorecard + blockers; no destructive change applied (Requirements 3.8).

**Scope:**
All inputs that do NOT satisfy the bug condition (¬C(X)) are completely unaffected by this audit/hardening. This includes:
- Healthy provider/tool/MCP executions with observed effects.
- Truthful UI states already observing authoritative domain snapshots.
- Correct persistence round-trips, session restores, and artifact reproductions.
- Isolated workspaces, redacted logs, and matching docs.
- Non-number-keyboard-style orthogonal inputs in this repo context: valid states, healthy heartbeats, passing verifications, and report-only findings above the repair risk threshold.

**Note:** The actual expected correct behavior for buggy inputs is defined normatively in the Correctness Properties section (Property 1). This section defines only what must NOT change.

## Hypothesized Root Cause

Based on the bug description and workspace shape (Electron + Android companion + agent runtime + many integrations), the most likely causes are:

1. **Verification-gap culture (CODE EXISTS ⇒ WORKS assumption):** Features were merged on code presence / test existence / UI render without a per-feature end-to-end proof gate. No VERIFIED/PARTIALLY/BROKEN/UI-ONLY/BACKEND-ONLY/DEAD/DUPLICATED/INCONSISTENT/UNSAFE/UNTESTED matrix exists, so gaps are invisible.
   - Dead/zombie/duplicated features retained with no owner or evidence.
   - Doc/code/system-map drift with no drift list or scorecard.

2. **Unobserved-effect agent loop (false completion):** The runtime asserts step success (tool/stream/persistence) without a read-back/observation gate and without intent preservation across retries. Retries lose intent; streams advance on partial output; approvals and executions are conflated.
   - Tool returns handle ≠ effect observed.
   - Stream chunk ≠ persisted result.

3. **Optimistic UI invention:** UI layers invent calling/ringing/live/audio/progress or drop Unknown as Idle instead of observing the authoritative domain snapshot. Direction omitted; re-fetch-on-Unknown missing.
   - `Requesting` rendered as calling/ringing/live.
   - Incoming vs outgoing confused; live conversations vanish on Unknown.

4. **Liveness confusion (CONNECTED ⇒ HEALTHY):** Providers/models/tools/MCP/WhatsApp/Telegram/voice/video treat connect-time success as steady-state health. Heartbeat, reconnect, media-flow, and 8h–7d supervision proofs are absent, so degraded links report healthy.
   - No heartbeat/reconnect matrix per integration.
   - Media-flow (audio/video frames flowing, not just socket open) never asserted.

5. **Source-of-truth drift + isolation gaps:** Context, memory, knowledge graph, embeddings, session, and workspace state evolve without a single owner per datum. Relationships break, intent is lost, cross-workspace leakage occurs.
   - Multiple writers to the same state; no ownership table.
   - Embedding/graph updates not transactionally tied to source edits.

6. **IPC/event/persistence fragility under failure and time:** IPC, event bus, DB, filesystem, and artifacts lack systematic transition/failure/concurrency/race/long-run (8h–7d) verification. Result: data loss, misreported state, listener/handle/memory leaks, no recovery.
   - Missing listener cleanup and handle accounting.
   - No chaos/failure-injection or soak evidence.

7. **Trust-boundary violation on ingestion:** External data (web, MCP output, tool results, docs, transcripts) flows into prompts/agents/tools as trusted instructions rather than untrusted data with delimiting, sandboxing, and non-execution.
   - No ingestion allowlist / instruction-strip policy.
   - Tool results executed as commands.

8. **Error/empty/loading UX without truthfulness:** Frontend state management shows stale, optimistic, silent, or misleading states without truthful status, correct transitions, or recovery actions.
   - Loading never resolves to error; empty renders as loaded; perf degradation silent.

9. **Android connection under-mapping:** Desktop gateway ↔ `codexa-android` call/session/workspace/agent/context exchange lacks a deep connection map: transport, snapshot schema mapping, direction/status/context rules, and end-to-end transition proofs are unmapped.
   - Snapshot field mapping (especially `CallUiState` + direction + context scoping) unverified.
   - Recovery (reconnect, re-fetch, resume) behavior untested.

10. **Single-file tooling bottleneck + invisible tool calls:** Read/edit flows require sequential single-file calls with no batch read, no batch edit, and no visible tool-call cards, so multi-file reviews are lossy and unauditable.
    - No multi-file single-call read primitive in the audit workflow.
    - UI changes lack the read/edit/write triple-batch card trail.

## Correctness Properties

**Formal Specification:**
```
FUNCTION expectedBehavior(artifact)
  INPUT: artifact of type AuditResult  // F' output for one feature
  OUTPUT: boolean

  RETURN artifact.matrixClassifiedWithEvidence
         AND artifact.effectsObservedBeforeAssert
         AND artifact.uiObservesAuthoritativeSnapshot
         AND artifact.livenessProvenBeforeHealthy
         AND artifact.truthHeldWithIsolation
         AND artifact.failuresRecoverWithoutLeaks
         AND artifact.externalTreatedAsUntrusted
         AND artifact.truthfulUxWithRecovery
         AND artifact.mapsGraphsScoresBlockersPresent
         AND artifact.androidMappedAndProven
         AND artifact.batchToolingWithCards
         AND artifact.redactedVerifiedReaudited
END FUNCTION
```

Property 1: Bug Condition - Production-Readiness Verification Gap Closure

_For any_ feature, connection, status, test, UI state, state evolution, ingestion, error presentation, map/doc, Android exchange, multi-file workflow, or audit output where the bug condition holds (isBugCondition returns true), the audited + safely hardened result (F') SHALL classify it with the verification matrix and evidence, observe effects before asserting success, render only the authoritative domain snapshot with direction and Unknown-forces-refetch, prove liveness before reporting healthy, hold single source-of-truth with preserved relationships/intent/isolation, preserve data with truthful state and recovery without leaks, treat external data as untrusted, show truthful UX with recovery, produce system map + graphs + drift list + dead/duplicated findings + 0–5 scorecard + P0–P4 blockers + A–L report, provide the deep Android connection map with verified transitions, provide batch read/edit with tool-call cards, and redact secrets with typecheck/lint/test/build verification plus final re-audit.

**Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10, 2.11, 2.12, 2.13, 2.14**

Property 2: Preservation - No Regression on Verified Behavior

_For any_ input where the bug condition does NOT hold (isBugCondition returns false), the audited + hardened result (F') SHALL produce the same observable result as the original workspace (F), preserving passing typecheck/lint/test/build, identical tool/provider/MCP effects, byte-identical persistence round-trips, truthful UI observation without new optimism, enforced isolation and redaction, matching docs, identical behavior on healthy/valid states, and report-only (no destructive change) where repair risk exceeds policy.

**Validates: Requirements 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8**

## Fix Implementation

No production implementation code is written per the user instruction. The "fix" is the audit + safe-hardening workflow below. Autonomous repairs are limited to safe, reversible, verified changes per the repair policy; everything else is report-only with scorecard + blockers.

**Scope anchor**: `File`: workspace `/home/om/Desktop/antigravity` (Electron main/preload/renderer, agent/tool/MCP/memory/session/persistence/IPC/UI subsystems) + `codexa-android/` companion. `Function`: `verifyFeatureWorks` (audit gate) applied per feature; existing product functions are observed, not rewritten, except safe repairs.

### Changes Required

#### 1. System Map Structure (per-feature record)

Assuming the verification-gap hypothesis is correct, produce one record per feature with exactly these fields; missing fields are themselves findings:

1. **Identity**: purpose (one line), owner/subsystem, status placeholder for matrix.
2. **Interface**: inputs, outputs, external deps/services.
3. **Internals**: state owned vs observed, events subscribed/emitted, IPC channels (main↔preload↔renderer, gateway↔Android), DB tables/keys, filesystem paths, artifact outputs.
4. **Failure & recovery**: failure modes, timeout/retry/reconnect policy, degradation behavior.
5. **Assurance**: tests (with effect-observation note), UI surfaces, security notes (trust boundary, redaction), perf notes (budgets, long-run behavior).
6. **Evidence links**: code paths, test names, IPC traces, snapshots, logs (redacted).

Coverage checklist (from requirements): Electron main/preload/renderer, agent orchestration, model/provider infra, tool execution, MCP, swarm, memory, knowledge graph, embeddings, workspace, sessions, browser/computer-use, voice, video, WhatsApp/Telegram, filesystem/terminal, persistence, artifacts, IPC, security, UI, `codexa-android` connections, context/system instructions.

#### 2. Feature Verification Matrix

1. **Schema**: one row per feature — `Feature | Claim | Evidence | Status | Score impact | Blocker`.
2. **Statuses**: VERIFIED / PARTIALLY / BROKEN / UI-ONLY / BACKEND-ONLY / DEAD / DUPLICATED / INCONSISTENT / UNSAFE / UNTESTED. No other values permitted.
3. **Gates**:
   - TEST EXISTS vs CORRECT: assertions must observe real effects; failure paths injected; gaming tests (assert-on-mock-only, sleep-based, always-true) rejected.
   - UI EXISTS vs WIRED: every rendered state traced to backend/IPC/domain snapshot; any optimistic invention forces UI-ONLY + blocker.
   - CODE EXISTS vs WORKS: code without end-to-end transition + failure + preservation proof caps at UNTESTED/PARTIALLY.
4. **Dedup/dead pass**: mark DEAD (no callers/routes/UI), ZOMBIE (referenced but never exercised), DUPLICATED (two owners of same capability), INCONSISTENT (two sources of truth disagree).

#### 3. Dependency / State / Event / IPC Graphs

1. **Dependency graph**: module → module edges with direction and failure blast radius; flag cycles and unowned edges.
2. **State graph**: per owned datum — states, transitions, guards, owners; special-case `CallUiState` (Idle/Requesting/Live/Unknown + direction/agentSpeaking/reconnecting/finished) with the forbidden transitions (Requesting→rendered-as-live, Unknown→rendered-as-Idle) explicitly marked invalid.
3. **Event graph**: publisher → bus → subscriber with ordering, dedup, and leak (unremoved listener) accounting.
4. **IPC graph**: main ↔ preload ↔ renderer and gateway ↔ Android channels with schema, versioning, timeout, and recovery per channel; every UI state must have a traced IPC/domain path or be flagged UI-ONLY.

#### 4. Agent Runtime Trace + False-Completion Guards

1. **Trace**: instrument the logical chain user input → session → context → memory → model → stream → tool → approval → execution → result → next step as an ordered trace with an observation checkpoint after each effecting step (tool, stream persist, DB write, file write, message send).
2. **Guards** (observe-before-assert):
   - Success asserted only after read-back/observation of the effect (bytes on disk, row in DB, ack/receipt, rendered snapshot update).
   - Intent object preserved across retries (retry replays original intent, not mutated partial state).
   - Stream advance gated on persisted checkpoint, not on chunk arrival.
   - Approval separated from execution in the trace (who approved, what was executed, what was observed).
3. **Counterexample capture**: any advance-without-observation is logged as a false-completion finding with step, expected observation, and actual (missing) evidence.

#### 5. Android Connection Map (deep investigation)

1. **Transports & topology**: desktop gateway ↔ `codexa-android` channels (call signaling, session sync, workspace sync, agent delegation, context/system-instruction push) with direction, auth, and reconnect per channel.
2. **Authoritative snapshot mapping table**: every desktop domain field → Android field, including `CallUiState` (status enum, direction incoming/outgoing, agentSpeaking, reconnecting, finished), session id, workspace id, agent id, context version. Unmapped fields are findings.
3. **Direction/status/context rules**:
   - Direction required on every call snapshot; missing direction = BROKEN.
   - `Requesting` never renders as calling/ringing/live; shows waiting with direction only.
   - `Unknown` forces re-fetch; never renders as `Idle`; live conversations must not vanish.
   - Context/system instructions scoped per workspace/session version; cross-workspace application rejected.
4. **Transition proofs**: end-to-end sequences (request → accept/reject → live → reconnect → finish; session handoff; workspace sync conflict; context update mid-call) with pre/post snapshots and recovery behavior.

#### 6. Batch Tooling Design (read/edit + tool-call cards)

1. **Batch reading**: multi-file single-call reads for review/audit (file set + ranges + redaction), returning per-file content with a single trace id.
2. **Batch editing**: batched edits with per-file diffs, atomicity note (all-or-report), and rollback pointer; destructive operations excluded by policy.
3. **Tool-call cards**: every read/edit/write emits a visible card (tool, inputs, file set, status, output summary, evidence link). UI changes show all three (read + edit + write) batched where applicable so review is lossless.
4. **Adoption rule**: any multi-file task using sequential single-file calls instead of batch is flagged as a tooling-gap finding until batch is available in that workflow.

#### 7. Audit Sequencing

Execute in this order; each phase gates the next:

1. **Inventory**: enumerate features/surfaces/integrations; scaffold system-map shells.
2. **Static mapping**: fill system maps; build dependency/event/IPC graphs; record drift vs docs.
3. **Truthfulness probes**: UI↔snapshot tracing (starting with `CallUiState`), CONNECTED-vs-HEALTHY probes, ingestion trust-boundary review.
4. **Runtime tracing**: agent-loop observation gates; false-completion sweep; state/intent/isolation checks.
5. **Failure & time**: transition/failure/concurrency/race injection; 8h–7d soak plan and leak accounting.
6. **Android deep map**: snapshot mapping + transition proofs + recovery.
7. **Tooling & UX**: batch-tooling verification; error/empty/loading UX truthfulness pass.
8. **Scoring & blockers**: 0–5 scorecard + P0–P4 blockers + dead/duplicated/unsafe list.
9. **Safe repair**: apply only policy-allowed fixes with verification; everything else report-only.
10. **Verification + re-audit**: fix checking, preservation checking, final A–L report with impact analysis.

#### 8. Repair Policy (autonomous repair constraints)

1. **Allowed**: read-only audit evidence; safe refactors (renames with trace updates, redaction, doc/map corrections, test hardening that only strengthens assertions, UI copy making states truthful without behavior change); all followed by typecheck/lint/test/build.
2. **Forbidden**: destructive shortcuts (deleting features to green the matrix, weakening assertions, mocking to pass, inventing states to hide Unknown, bulk refactors across trust boundaries, schema/data migrations, secret handling changes, Android protocol changes) without explicit user approval.
3. **Risk rule**: if risk exceeds policy or verification cannot run green, report the finding with scorecard + blocker instead of changing code (upholds Requirements 3.8).
4. **No secret leaks**: all logs/traces/evidence redacted; verification of redaction is part of every repair.

#### 9. Scorecard, Blockers, Deliverable

1. **Scorecard 0–5** per feature (0 = broken/unsafe, 5 = verified + supervised + preserved); aggregate by subsystem with weighting noted.
2. **Blockers P0–P4**: P0 ship-stopper (data loss, unsafe, false completion in critical path, call-state invention), P1 major, P2 moderate, P3 minor, P4 hygiene. Each blocker links to matrix row + evidence + impact.
3. **Final deliverable report A–L** with impact analysis as required by the requirements (system map, matrix, graphs, traces, Android map, tooling assessment, scorecard, blockers, repairs applied, verification results, re-audit confirmation, residual risks).

#### 10. Verification and Re-audit Plan

1. **Fix checking**: for every row where `isBugCondition` held, confirm the F' artifact (matrix classification + evidence + guard/proof/repair) satisfies Property 1.
2. **Preservation checking**: for every row where `isBugCondition` did not hold, confirm F' ≡ F observably (Property 2) via typecheck/lint/test/build + effect/round-trip/isolation equivalence.
3. **Re-audit**: full second pass after repairs — re-run truthfulness probes, liveness spot-checks, and preservation suite; close only when fixes hold and preservation holds; residual gaps stay as scored blockers, never silently dropped.

## Testing Strategy

### Validation Approach

The testing strategy follows a two-phase approach: first, surface counterexamples that demonstrate the bug on unfixed code (F), then verify the hardened result (F') satisfies fix + preservation. Because this spec is audit/hardening (no implementation code), "tests" are verification probes, matrix evidence checks, trace observations, and the standard typecheck/lint/test/build gates — not new product code.

### Exploratory Bug Condition Checking

**Goal**: Surface counterexamples that demonstrate the bug BEFORE any repair. Confirm or refute the root-cause hypotheses in the Hypothesized Root Cause section. If refuted, re-hypothesize before repairing.

**Test Plan**: Run read-only probes against UNFIXED code (F): trace UI states to domain snapshots, assert effects after tools/streams/persistence, inject failures, check heartbeats/reconnects, review ingestion paths, diff docs/maps vs code, walk Android snapshot mapping, and attempt multi-file batch workflows. Record each failure as a matrix row with evidence. Run these probes on F to observe failures and confirm the hypothesized causes.

**Test Cases**:
1. **Call truthfulness probe**: drive Idle→Requesting→Live→Unknown→Idle; assert UI mirrors only the authoritative snapshot with direction; Unknown forces re-fetch (will fail on unfixed code if optimism exists).
2. **False-completion probe**: execute a tool/stream/persist step with a forced silent failure (denied write, dropped ack); assert the runtime does NOT advance (will fail on unfixed code if advance-without-observation exists).
3. **CONNECTED-vs-HEALTHY probe**: drop/reconnect each provider/MCP/WhatsApp/Telegram/voice/video link; assert degraded is reported truthfully with heartbeat/media-flow evidence (will fail on unfixed code if CONNECTED is sticky).
4. **Isolation + intent probe**: evolve context/memory/graph/embeddings across two workspaces with conflicting intents; assert single source-of-truth, preserved relationships/intent, no leakage (will fail on unfixed code if drift/leak exists).
5. **Android mapping probe**: push call/session/workspace/context snapshots both directions including Unknown and mid-call context update; assert mapping table + direction/status/context rules hold (will fail on unfixed code if unmapped).
6. **Batch-tooling probe**: perform a multi-file read/edit/review; assert single-call batch reads, batched edits, and read/edit/write tool-call cards exist (will fail on unfixed code if single-file-only).
7. **Edge case — doc/drift + secrets probe**: diff maps/docs/graphs vs code; scan audit output for secrets; assert drift list + redaction + typecheck/lint/test/build gates (may fail on unfixed code).

**Expected Counterexamples**:
- Button/call states rendered without domain-snapshot trace (e.g., Requesting shown as ringing/live with fake progress).
- Tool/stream steps advancing without read-back observation; intent mutated across retry.
- CONNECTED persisting through dead sockets; no heartbeat/reconnect/media-flow evidence.
- Unknown rendered as Idle (vanishing live state); direction missing; context leaking across workspaces.
- External data paths executing as instructions; error/empty states showing stale/optimistic UX.
- Possible causes: verification-gap culture, unobserved-effect loop, optimistic UI, liveness confusion, truth drift, IPC fragility, trust-boundary violation, Android under-mapping, single-file tooling bottleneck.

### Fix Checking

**Goal**: Verify that for all inputs where the bug condition holds, the hardened result produces the expected behavior (Property 1).

**Pseudocode:**
```
FOR ALL feature WHERE isBugCondition(feature) DO
  artifact := auditAndHarden_fixed(feature)
  ASSERT expectedBehavior(artifact)
  // expectedBehavior =
  //   matrixClassifiedWithEvidence AND effectsObservedBeforeAssert
  //   AND uiObservesAuthoritativeSnapshot AND livenessProvenBeforeHealthy
  //   AND truthHeldWithIsolation AND failuresRecoverWithoutLeaks
  //   AND externalUntrusted AND truthfulUxWithRecovery
  //   AND mapsGraphsScoresBlockersPresent AND androidMappedAndProven
  //   AND batchToolingWithCards AND redactedVerifiedReaudited
END FOR
```

### Preservation Checking

**Goal**: Verify that for all inputs where the bug condition does NOT hold, the hardened result produces the same observable result as the original.

**Pseudocode:**
```
FOR ALL feature WHERE NOT isBugCondition(feature) DO
  ASSERT observe_original(feature) = observe_fixed(feature)
END FOR
// observe_* covers: typecheck/lint/test/build outcome, tool/provider/MCP effects,
// persistence round-trip bytes, UI snapshot rendering, isolation/redaction verdict,
// doc/code agreement verdict
```

**Testing Approach**: Property-based testing is recommended for preservation checking because:
- It generates many test cases automatically across the input domain (states, snapshots, orderings, failure timings).
- It catches edge cases that manual unit tests might miss (Unknown interleavings, reconnect races, cross-workspace orderings, long-run leak accumulation).
- It provides strong guarantees that behavior is unchanged for all non-buggy inputs, not just hand-picked cases.

**Test Plan**: Observe behavior on UNFIXED code first for healthy/verified paths (passing gates, correct effects, truthful renders, clean round-trips, enforced isolation), capture each as an oracle, then assert F' matches the oracle across generated variations.

**Test Cases**:
1. **Gate preservation**: Observe green typecheck/lint/test/build on healthy subsystems in F; assert identical green in F' (validates 3.1).
2. **Effect preservation**: Observe correct tool/provider/MCP effects in F; assert byte/effect-identical results in F' (validates 3.2).
3. **Round-trip preservation**: Observe correct persistence/session/artifact round-trips in F; assert identical round-trips with backward compatibility in F' (validates 3.3).
4. **Truthfulness preservation**: Observe already-truthful UI (e.g., correct `CallUiState` mapping) in F; assert zero new optimism in F' (validates 3.4).
5. **Isolation preservation**: Observe holding isolation/redaction in F; assert identical enforcement in F' with zero leaks (validates 3.5, 3.7).
6. **Report-only preservation**: Observe above-policy-risk findings left untouched with scorecard + blockers in F'; assert no destructive change was applied (validates 3.8).

### Unit Tests

- Call-snapshot rendering: each `CallUiState` status × direction × agentSpeaking × reconnecting × finished asserts the exact allowed UI text/state; forbidden renders (Requesting-as-live, Unknown-as-Idle) rejected.
- Observation gates: tool/stream/persist steps assert effect-observed before success; forced silent failures assert no-advance.
- Liveness gates: CONNECTED without heartbeat/reconnect/media-flow asserts degraded, never healthy.
- Isolation gates: per-workspace intent evolution asserts single source-of-truth, relationship preservation, no cross-workspace leakage.
- Ingestion gates: external-data inputs assert treated-as-data (no instruction execution).
- Batch-tooling gates: multi-file tasks assert batch-read + batched-edit + tool-call cards present.
- Edge cases: out-of-range keys, no-button/no-snapshot states, empty/loading/error presentations, Unknown bursts, reconnect storms.

### Property-Based Tests

- Generate random feature claims and assert `isBugCondition` ⇔ matrix status requires evidence (VERIFIED only when all gates hold).
- Generate random agent traces (orderings, retries, partial streams, dropped acks) and assert false completion never passes the observation gates while intent is preserved.
- Generate random call-snapshot sequences (including Unknown interleavings and direction flips) and assert UI observation equivalence with the authoritative snapshot plus re-fetch-on-Unknown.
- Generate random connection health timelines (flaps, silent drops, slow media) and assert CONNECTED⇏HEALTHY; degraded reported truthfully.
- Generate random workspace/session orderings and assert isolation + round-trip preservation across many scenarios.

### Integration Tests

- Full agent-loop flow with failure injection: input → session → context → memory → model → stream → tool → approval → execution → result → next step preserves intent and reports truthfully end-to-end.
- Context switching flow: switch workspaces/sessions/modes mid-operation (including mid-call context updates) with correct snapshot mapping and no leakage.
- Android end-to-end: gateway ↔ companion call/session/workspace/agent/context exchanges across request/accept/live/reconnect/finish with recovery and visual truthfulness.
- Long-run flow: transitions + concurrency + races + 8h–7d soak with no data loss, truthful state, and no listener/handle/memory leaks.
- Audit-close flow: matrix + graphs + scorecard + blockers + safe repairs → typecheck/lint/test/build → re-audit → final A–L report with impact analysis.

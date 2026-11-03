# Implementation Plan

- [ ] 1. Write bug condition exploration test
  - **Property 1: Bug Condition** - Production-Readiness Verification Gap Closure
  - **CRITICAL**: This test MUST FAIL on unfixed code (F) - failure confirms the CODE EXISTS vs FEATURE WORKS gap exists
  - **DO NOT attempt to fix the test or the code when it fails**
  - **NOTE**: This test encodes the expected behavior - it will validate the fix when it passes after audit + safe hardening (F')
  - **GOAL**: Surface counterexamples that demonstrate the bug exists across the workspace `/home/om/Desktop/antigravity` (Electron main/preload/renderer, agent orchestration, model/provider infra, tool execution, MCP, swarm, memory, knowledge graph, embeddings, workspace, sessions, browser/computer-use, voice, video, WhatsApp/Telegram, filesystem/terminal, persistence, artifacts, IPC, security, UI, `codexa-android` companion, context/system instructions)
  - **Scoped PBT Approach**: Scope properties to concrete failing cases from design Testing Strategy Exploratory probes 1-7 to ensure reproducibility:
    - Call truthfulness probe: drive Idle→Requesting→Live→Unknown→Idle; assert UI mirrors only authoritative snapshot with direction, agentSpeaking, reconnecting, finished; Unknown forces re-fetch (from Bug Condition call-state clause in design)
    - False-completion probe: execute tool/stream/persist step with forced silent failure (denied write, dropped ack); assert runtime does NOT advance without read-back observation (from Bug Condition success-without-effect clause)
    - CONNECTED-vs-HEALTHY probe: drop/reconnect each provider/MCP/WhatsApp/Telegram/voice/video link; assert degraded reported truthfully with heartbeat + reconnect + media-flow + supervision evidence (from liveness clause)
    - Isolation + intent probe: evolve context/memory/graph/embeddings across two workspaces with conflicting intents; assert single source-of-truth, preserved relationships/intent, no leakage (from truth/isolation clause)
    - Android mapping probe: push call/session/workspace/agent/context snapshots both directions including Unknown and mid-call context update; assert mapping table + direction/status/context rules hold (from Android clause)
    - Batch-tooling probe: perform multi-file read/edit/review; assert single-call batch reads, batched edits, read/edit/write tool-call cards exist (from batch-tooling clause)
    - Doc/drift + secrets probe: diff maps/docs/graphs vs code; scan audit output for secrets; assert drift list + redaction + typecheck/lint/test/build gates (from maps/scores/audit-output clause)
  - Test implementation details from Bug Condition `isBugCondition(feature)` pseudocode in design (codeExists AND NOT endToEndVerified OR testsExist AND NOT assertionsObserveRealEffects/failurePathsInjected/gamingTestRejected OR uiRenders AND NOT tracedToBackendIpcDomainSnapshot OR optimisticStateInvented OR successAsserted AND NOT effectObserved OR callStateRendered IN [Calling,Ringing,Connected] OR NOT snapshotAuthoritative/directionDistinguished/unknownForcedRefetch OR connectedReported AND NOT livenessProven OR stateEvolves AND NOT singleSourceOfTruth/relationshipsPreserved/isolation OR operatesAcrossTransitions AND NOT dataPreserved/truthful/recovers/noLeaks OR externalIngested AND NOT treatedAsUntrusted OR errorState AND NOT truthfulStatusWithRecovery OR NOT mapsMatchCode/scoredWithBlockers OR androidExchange AND NOT snapshotMappingVerified OR multiFileNeeded AND NOT batchAndCardAvailable OR auditOutput AND NOT redactedVerifiedReaudited)
  - The test assertions SHALL match Expected Behavior `expectedBehavior(artifact)` properties from design (matrixClassifiedWithEvidence AND effectsObservedBeforeAssert AND uiObservesAuthoritativeSnapshot AND livenessProvenBeforeHealthy AND truthHeldWithIsolation AND failuresRecoverWithoutLeaks AND externalTreatedAsUntrusted AND truthfulUxWithRecovery AND mapsGraphsScoresBlockersPresent AND androidMappedAndProven AND batchToolingWithCards AND redactedVerifiedReaudited)
  - Run test on UNFIXED code (F, read-only probes, no repairs)
  - **EXPECTED OUTCOME**: Test FAILS (this is correct - it proves the verification gap, optimistic UI, false completion, sticky CONNECTED, drift/leak, unmapped Android, single-file bottleneck exist)
  - Document counterexamples found to understand root cause (e.g., "Requesting outgoing rendered as ringing/live with fake progress", "tool write threw silently but agent advanced", "CONNECTED persisted through dead socket", "Unknown rendered as Idle so live conversation vanished", "12-file review required 12 sequential calls with no cards")
  - Mark task complete when test is written, run, and failure is documented
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 1.11, 1.12, 1.13, 1.14_

- [ ] 2. Write preservation property tests (BEFORE implementing fix)
  - **Property 2: Preservation** - No Regression on Verified Behavior
  - **IMPORTANT**: Follow observation-first methodology
  - Observe behavior on UNFIXED code (F) for non-buggy inputs (¬C(X): healthy connections, valid states, verified paths where `isBugCondition` returns false)
  - Observe: green typecheck/lint/test/build on healthy subsystems in F; record gate names, scope, output hashes
  - Observe: correct tool/provider/MCP executions in F with identical observable effects (same outputs, side effects, ordering); record as oracles
  - Observe: correct persistence/session/workspace-file/artifact round-trips in F (byte-identical, backward compatible); record bytes/checksums
  - Observe: already-truthful UI observation in F (e.g., correct `CallUiState` mapping observing Idle/Requesting/Live/Unknown with direction, agentSpeaking, reconnecting, finished, no optimism); record rendered state per snapshot
  - Observe: holding cross-workspace isolation, auth boundaries, secret redaction in F with zero leaks; record verdicts
  - Observe: already-matching docs/architecture in F; record agreement verdicts; observe above-policy-risk findings left as report-only
  - Write property-based tests capturing observed behavior patterns from Preservation Requirements in design (Property 2: for any input where bug condition does NOT hold, F' SHALL produce same observable result as F)
  - Property-based testing is recommended for stronger guarantees: generate random healthy traces, call-snapshot sequences without Unknown-invention, connection health timelines without flaps, workspace orderings; assert F' ≡ F observably
  - Run tests on UNFIXED code (F)
  - **EXPECTED OUTCOME**: Tests PASS (this confirms baseline behavior to preserve: Requirements 3.1-3.8)
  - Mark task complete when tests are written, run, and passing on unfixed code
  - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8_

- [ ] 3. Execute production-readiness master audit, hardening and autonomous repair
  - **NOTE**: Do NOT write production implementation code. The fix is audit evidence + safe hardening only per design Fix Implementation. Autonomous repairs limited to Repair Policy allowed list; everything else report-only.

  - [ ] 3.1 Inventory features and scaffold system-map shells
    - Enumerate all features/surfaces/integrations per design §1 coverage checklist: Electron main/preload/renderer, agent orchestration, model/provider infra, tool execution, MCP, swarm, memory, knowledge graph, embeddings, workspace, sessions, browser/computer-use, voice, video, WhatsApp/Telegram, filesystem/terminal, persistence, artifacts, IPC, security, UI, `codexa-android` connections, context/system instructions
    - Scaffold one system-map shell per feature with fields purpose/owner/inputs/outputs/deps/state/events/IPC/DB/filesystem/external/failure/recovery/tests/UI/security/perf + evidence links (code paths, test names, IPC traces, snapshots, redacted logs); missing fields are themselves findings
    - _Bug_Condition: isBugCondition(feature) where codeExists AND NOT endToEndVerified OR NOT mapsDocsGraphsMatchCode from design_
    - _Expected_Behavior: expectedBehavior mapsGraphsScoresBlockersPresent from design; matrixClassifiedWithEvidence_
    - _Preservation: Preservation Requirements from design - already-matching docs stay matching, healthy paths untouched_
    - _Requirements: 2.1, 2.11, 3.6, 3.7_

  - [ ] 3.2 Static mapping, dependency/state/event/IPC graphs, verification matrix scaffold
    - Fill system maps; build dependency graph (module→module, blast radius, cycles, unowned edges), state graph (per owned datum states/transitions/guards/owners; CallUiState Idle/Requesting/Live/Unknown + direction/agentSpeaking/reconnecting/finished with forbidden Requesting→rendered-as-live and Unknown→rendered-as-Idle marked invalid), event graph (publisher→bus→subscriber, ordering/dedup/listener-leak accounting), IPC graph (main↔preload↔renderer and gateway↔Android channels with schema/versioning/timeout/recovery; every UI state must have traced IPC/domain path or flag UI-ONLY)
    - Scaffold feature verification matrix rows Feature | Claim | Evidence | Status | Score impact | Blocker with statuses VERIFIED/PARTIALLY/BROKEN/UI-ONLY/BACKEND-ONLY/DEAD/DUPLICATED/INCONSISTENT/UNSAFE/UNTESTED only; apply TEST EXISTS vs CORRECT, UI EXISTS vs WIRED, CODE EXISTS vs WORKS gates; mark DEAD/ZOMBIE/DUPLICATED/INCONSISTENT
    - Record doc/code/system-map drift list
    - _Bug_Condition: isBugCondition where NOT mapsDocsGraphsMatchCode OR uiRenders AND NOT uiTracedToBackendIpcDomainSnapshot OR testsExist AND NOT assertionsObserveRealEffects_
    - _Expected_Behavior: expectedBehavior matrixClassifiedWithEvidence AND uiObservesAuthoritativeSnapshot from design_
    - _Preservation: already-correct mappings and matching docs preserved; no new drift_
    - _Requirements: 2.1, 2.2, 2.3, 2.11, 3.6_

  - [ ] 3.3 CallUiState truthfulness, UI-wired, CONNECTED-vs-HEALTHY, ingestion trust-boundary probes
    - Trace every call/async UI state to authoritative domain snapshot: assert Requesting never renders as calling/ringing/live, direction incoming vs outgoing always distinguished, Unknown forces re-fetch never renders as Idle, no invented audio/progress; reject optimistic invention as UI-ONLY + blocker
    - Probe each provider/model/tool/MCP/WhatsApp/Telegram/voice/video CONNECTED/handle for liveness proof (heartbeat + reconnect + media-flow + long-lived supervision); assert degraded reported truthfully, sticky CONNECTED flagged BROKEN
    - Review external-data ingestion (web, MCP output, tool results, docs, transcripts) into prompts/agents/tools: assert treated as untrusted data, not executed as instructions; flag violations UNSAFE
    - Verify UI EXISTS vs WIRED for all UI surfaces; validate TEST EXISTS vs CORRECT (assertions observe real effects, failure paths injected, gaming tests rejected)
    - _Bug_Condition: isBugCondition call-state clause (callStateRendered IN [Calling,Ringing,Connected] OR NOT snapshotAuthoritative/directionDistinguished/unknownForcedRefetch) OR liveness clause (connectedReported AND NOT livenessProven) OR externalIngested AND NOT treatedAsUntrusted OR optimisticStateInvented_
    - _Expected_Behavior: expectedBehavior uiObservesAuthoritativeSnapshot AND livenessProvenBeforeHealthy AND externalTreatedAsUntrusted AND truthfulUxWithRecovery_
    - _Preservation: already-truthful CallUiState mappings stay truthful with zero optimism introduced_
    - _Requirements: 2.2, 2.3, 2.5, 2.6, 2.9, 2.10, 3.4_

  - [ ] 3.4 Agent runtime end-to-end trace, false-completion guards, state/intent/isolation checks
    - Instrument logical chain user input → session → context → memory → model → stream → tool → approval → execution → result → next step with observation checkpoint after each effecting step (tool, stream persist, DB write, file write, message send)
    - Enforce observe-before-assert guards: success only after read-back/observation (bytes on disk, row in DB, ack/receipt, snapshot update); intent object preserved across retries; stream advance gated on persisted checkpoint; approval separated from execution in trace
    - Check context/memory/graph/embeddings/session/workspace evolution: single source-of-truth per datum, relationships preserved, intent preserved, cross-workspace isolation enforced; log any advance-without-observation as false-completion finding with step/expected/actual
    - _Bug_Condition: isBugCondition where successAsserted AND NOT effectObserved OR stateEvolves AND NOT intentPreservedAcrossRetry/singleSourceOfTruth/relationshipsPreserved/isolation_
    - _Expected_Behavior: expectedBehavior effectsObservedBeforeAssert AND truthHeldWithIsolation_
    - _Preservation: already-correct tool/provider/MCP effects keep identical observable behavior_
    - _Requirements: 2.4, 2.7, 3.2, 3.7_

  - [ ] 3.5 Failure, concurrency, race, long-run soak, persistence and truthful error UX
    - Inject transitions/failures/concurrency/races across IPC, event bus, DB/persistence, filesystem/workspace, artifacts; plan and record 8h–7d soak with leak accounting (listeners/handles/memory), data-preservation, truthful-state, recovery/degradation evidence
    - Verify error/perf-degraded/empty/loading states provide production-quality UX with truthful status, correct transitions, recovery actions (no stale/optimistic/silent/misleading UX)
    - _Bug_Condition: isBugCondition where operatesAcrossTransitionsFailuresConcurrencyLongRun AND NOT dataPreservedAndStateTruthfulAndRecoveresAndNoLeaks OR errorOrDegradedOrEmptyState AND NOT truthfulStatusWithRecoveryShown_
    - _Expected_Behavior: expectedBehavior failuresRecoverWithoutLeaks AND truthfulUxWithRecovery_
    - _Preservation: already-correct persistence/session/artifact round-trips stay byte-identical with backward compatibility_
    - _Requirements: 2.8, 2.10, 3.3_

  - [ ] 3.6 Deep Codexa-Android connection map with snapshot mapping and transition proofs
    - Map transports/topology desktop gateway ↔ `codexa-android` (call signaling, session sync, workspace sync, agent delegation, context/system-instruction push) with direction, auth, reconnect per channel
    - Build authoritative snapshot mapping table every desktop domain field → Android field including CallUiState (status, direction incoming/outgoing, agentSpeaking, reconnecting, finished), session id, workspace id, agent id, context version; unmapped fields are findings; enforce rules: direction required (missing = BROKEN), Requesting never as calling/ringing/live, Unknown forces re-fetch never as Idle, context scoped per workspace/session version with cross-workspace rejection
    - Produce end-to-end transition proofs (request→accept/reject→live→reconnect→finish; session handoff; workspace sync conflict; context update mid-call) with pre/post snapshots and recovery behavior
    - _Bug_Condition: isBugCondition where androidExchangeOccurs AND NOT androidSnapshotMappingVerified_
    - _Expected_Behavior: expectedBehavior androidMappedAndProven_
    - _Preservation: healthy gateway↔companion exchanges behave identically; no protocol change without approval_
    - _Requirements: 2.12, 3.7_

  - [ ] 3.7 Batch read/edit tooling with tool-call cards assessment
    - Verify batch reading (multi-file single-call reads with file set + ranges + redaction, per-file content, single trace id), batch editing (batched edits with per-file diffs, atomicity note, rollback pointer; destructive excluded), tool-call cards (every read/edit/write emits visible card with tool/inputs/file set/status/output summary/evidence link; UI changes show all three batched where applicable)
    - Flag any multi-file task using sequential single-file calls instead of batch as tooling-gap finding until batch available in that workflow
    - _Bug_Condition: isBugCondition where multiFileWorkNeeded AND NOT batchReadEditAndToolCardAvailable_
    - _Expected_Behavior: expectedBehavior batchToolingWithCards_
    - _Preservation: existing single-file correct behaviors unchanged where batch not applicable_
    - _Requirements: 2.13, 3.7_

  - [ ] 3.8 Scorecard, blockers, dead/duplicated/unsafe list, A-L deliverable report with impact analysis
    - Score 0–5 per feature (0 = broken/unsafe, 5 = verified + supervised + preserved) with subsystem aggregates and weighting noted; file P0–P4 blockers (P0 ship-stopper data loss/unsafe/false-completion/call-invention through P4 hygiene) each linked to matrix row + evidence + impact
    - Finalize dead/zombie/duplicated/inconsistent/unsafe/untested lists; draft final deliverable report A–L with impact analysis per design §9 (system map, matrix, graphs, traces, Android map, tooling assessment, scorecard, blockers, repairs applied, verification results, re-audit confirmation, residual risks)
    - _Bug_Condition: isBugCondition where NOT scoredWithBlockers OR NOT mapsDocsGraphsMatchCode_
    - _Expected_Behavior: expectedBehavior mapsGraphsScoresBlockersPresent AND redactedVerifiedReaudited (redaction part)_
    - _Preservation: where repair risk exceeds policy, report-only with scorecard + blockers, no destructive change_
    - _Requirements: 2.11, 2.14, 3.8_

  - [ ] 3.9 Apply safe autonomous repairs per repair policy with verification gates
    - Apply ONLY allowed repairs: read-only evidence, safe refactors (renames with trace updates, redaction, doc/map corrections, test hardening strengthening assertions only, truthful UI copy without behavior change); forbid destructive shortcuts (deleting features to green matrix, weakening assertions, mocking to pass, inventing states to hide Unknown, bulk cross-trust refactors, migrations, secret-handling or protocol changes) without explicit user approval
    - Redact all logs/traces/evidence (no secret leaks); run typecheck/lint/test/build after each repair; if risk exceeds policy or gates cannot run green, convert to report-only with scorecard + blocker
    - _Bug_Condition: isBugCondition auditOutputProduced AND NOT secretsRedactedAndVerifiedAndReaudited_
    - _Expected_Behavior: expectedBehavior redactedVerifiedReaudited_
    - _Preservation: passing gates stay green; identical effects/round-trips/isolation; report-only where risk exceeds policy_
    - _Requirements: 2.14, 3.1, 3.2, 3.3, 3.5, 3.8_

  - [ ] 3.10 Verify bug condition exploration test now passes
    - **Property 1: Expected Behavior** - Production-Readiness Verification Gap Closure
    - **IMPORTANT**: Re-run the SAME test from task 1 - do NOT write a new test
    - The test from task 1 encodes the expected behavior (`expectedBehavior` with 12 conjuncts)
    - Re-run all 7 probes from task 1 against hardened result F' (matrix classified with evidence, effects observed, authoritative snapshot rendering, liveness proven, truth + isolation held, failures recover without leaks, external untrusted, truthful UX, maps/graphs/scores/blockers present, Android mapped and proven, batch tooling with cards, redacted + verified + re-audited)
    - Run fix-checking pseudocode from design: FOR ALL feature WHERE isBugCondition(feature) ASSERT expectedBehavior(auditAndHarden_fixed(feature))
    - **EXPECTED OUTCOME**: Test PASSES (confirms verification gap closed, CallUiState truthful, false completion eliminated, CONNECTED proven healthy, Android mapped, batch tooling present)
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10, 2.11, 2.12, 2.13, 2.14_

  - [ ] 3.11 Verify preservation tests still pass
    - **Property 2: Preservation** - No Regression on Verified Behavior
    - **IMPORTANT**: Re-run the SAME tests from task 2 - do NOT write new tests
    - Run preservation property tests from step 2 against F'
    - Run preservation-checking pseudocode from design: FOR ALL feature WHERE NOT isBugCondition(feature) ASSERT observe_original(feature) = observe_fixed(feature) (gates, effects, round-trip bytes, snapshot rendering, isolation/redaction, doc agreement)
    - **EXPECTED OUTCOME**: Tests PASS (confirms no regressions: gates green, effects identical, round-trips byte-identical, UI still truthful, isolation/redaction enforced, docs still match, healthy behavior identical, report-only respected)
    - Confirm all tests still pass after fix (no regressions)
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8_

- [ ] 4. Checkpoint - Ensure all tests pass
  - Ensure all tests pass (exploration test now passing, preservation tests still passing, typecheck/lint/test/build green, re-audit confirming fixes hold and preservation holds with residual gaps kept as scored blockers, never silently dropped)
  - Final re-audit: second pass re-running truthfulness probes, liveness spot-checks, preservation suite; close only when fixes hold and preservation holds
  - Final A-L report with impact analysis delivered; ask the user if questions arise

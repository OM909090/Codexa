# Bugfix Requirements Document

## Introduction

CODEXA Production Readiness Master Audit, Hardening & Autonomous Repair mission for workspace `/home/om/Desktop/antigravity` covering Electron main/preload/renderer, agent orchestration, model/provider infra, tool execution, MCP, swarm, memory, knowledge graph, embeddings, workspace, sessions, browser/computer-use, voice, video, WhatsApp/Telegram, filesystem/terminal, persistence, artifacts, IPC, security, UI, plus `codexa-android` companion connections and context/system instructions. The defect is the CODE EXISTS vs FEATURE WORKS gap: important features may appear present (code, tests, UI) without being verified end-to-end for correctness across state transitions, failures, data/intent preservation, relational integrity, truthful state reporting, and production-quality UX. This document defines the defective behavior, the correct behavior, and the behavior that must be preserved, including the `CallUiState` truthfulness contract (Idle/Requesting/Live/Unknown with direction, agentSpeaking, reconnecting, finished — UI observes domain state, never invents it).

## Bug Analysis

### Current Behavior (Defect)

1.1 WHEN a feature has code present THEN the system presents or implies it works without end-to-end verification distinguishing CODE EXISTS vs FEATURE WORKS.
1.2 WHEN tests exist for a feature THEN the system treats TEST EXISTS as CORRECT even when tests game assertions, skip failure paths, or do not observe real outputs.
1.3 WHEN UI exists for a feature THEN the system renders it as WIRED even when backend, IPC, state mapping, or domain snapshot is missing, mocked, or optimistically invented.
1.4 WHEN the agent runtime processes user input to session to context to memory to model to stream to tool to approval to execution to result to next step THEN the system asserts success or advances without observing tool/stream/persistence effects (false completion / hallucinated success).
1.5 WHEN a call or async operation is requested (e.g., companion `Requesting`) THEN the system renders it as live/ringing/connected with audio or progress that does not exist, omits direction so incoming vs outgoing is confused, or drops Unknown statuses as Idle so live conversations vanish.
1.6 WHEN providers/models/tools/MCP/WhatsApp/Telegram/voice/video report CONNECTED or return a handle THEN the system treats CONNECTED as HEALTHY without liveness, reconnect, heartbeat, media-flow, or long-lived supervision proof.
1.7 WHEN context, memory, knowledge graph, embeddings, session, or workspace state evolves THEN the system drifts source-of-truth, breaks relationships, loses intent, or leaks across workspaces without isolation enforcement.
1.8 WHEN IPC, event bus, DB/persistence, filesystem/workspace, or artifacts operate across state transitions, failures, concurrency, races, or 8h–7d long runs THEN the system loses data, misreports state, leaks memory/handles/listeners, or fails without recovery.
1.9 WHEN external data (web content, MCP output, tool results, docs, media transcripts) is ingested into prompts, agents, or tools THEN the system treats it as trusted instructions rather than untrusted data.
1.10 WHEN errors, perf degradation, or empty/loading states occur in frontend state management and UI-backend transitions THEN the system shows stale, optimistic, silent, or misleading UX without truthful status and recovery actions.
1.11 WHEN architecture, docs, system maps, dependency graphs, or state machines diverge from code, or dead/zombie/duplicated/inconsistent/unsafe/untested features exist THEN the system retains drift with no VERIFIED/PARTIALLY/BROKEN/UI-ONLY/BACKEND-ONLY/DEAD/DUPLICATED/INCONSISTENT/UNSAFE/UNTESTED matrix, no 0–5 scorecard, and no P0–P4 blockers.
1.12 WHEN Codexa desktop gateway and `codexa-android` companion exchange call, session, workspace, agent, or context/system-instruction state THEN the connection, snapshot mapping, direction/status/context rules, and recovery behavior are unmapped and unverified end-to-end.
1.13 WHEN a developer must read or edit many workspace files or review UI changes THEN the system requires single-file sequential calls with no batch read, no batch edit, and no visible tool-call card for reading/editing/writing.
1.14 WHEN observability, logging, or audit output is produced THEN the system risks leaking secrets or produces untruthful state without typecheck/lint/test/build verification and without final re-audit.

### Expected Behavior (Correct)

2.1 WHEN a feature has code present THEN the system SHALL classify it via a feature-level end-to-end verification matrix with statuses VERIFIED/PARTIALLY/BROKEN/UI-ONLY/BACKEND-ONLY/DEAD/DUPLICATED/INCONSISTENT/UNSAFE/UNTESTED and evidence distinguishing CODE EXISTS vs FEATURE WORKS.
2.2 WHEN tests exist for a feature THEN the system SHALL validate TEST EXISTS vs CORRECT by checking assertions observe real effects, failure paths are injected, and gaming tests are rejected.
2.3 WHEN UI exists for a feature THEN the system SHALL verify UI EXISTS vs WIRED by tracing UI to backend/IPC/domain snapshot and rejecting optimistic state invention.
2.4 WHEN the agent runtime processes user input to session to context to memory to model to stream to tool to approval to execution to result to next step THEN the system SHALL assert success only after observation of the effect and preserve intent across retries.
2.5 WHEN a call or async operation is requested THEN the system SHALL render only the authoritative domain snapshot (`Idle`/`Requesting`/`Live`/`Unknown` with direction, agentSpeaking, reconnecting, finished), SHALL NOT render `Requesting` as calling/ringing/live, SHALL distinguish incoming vs outgoing via direction, and SHALL force re-fetch on `Unknown` rather than rendering `Idle`.
2.6 WHEN providers/models/tools/MCP/WhatsApp/Telegram/voice/video report CONNECTED THEN the system SHALL prove HEALTHY via liveness, heartbeat, reconnect, media-flow, and long-lived supervision checks and report degraded truthfully.
2.7 WHEN context, memory, knowledge graph, embeddings, session, or workspace state evolves THEN the system SHALL maintain a single source-of-truth, preserve relationships, preserve intent, and enforce cross-workspace isolation.
2.8 WHEN IPC, event bus, DB/persistence, filesystem/workspace, or artifacts operate across state transitions, failures, concurrency, races, or 8h–7d long runs THEN the system SHALL preserve data, report truthful state, recover or degrade gracefully, and exhibit no leaks.
2.9 WHEN external data is ingested into prompts, agents, or tools THEN the system SHALL treat it as untrusted data and SHALL NOT execute it as instructions.
2.10 WHEN errors, perf degradation, or empty/loading states occur THEN the system SHALL provide production-quality UX with truthful status, correct transitions, and recovery actions.
2.11 WHEN architecture, docs, system maps, dependency graphs, or state machines are audited THEN the system SHALL produce a repo-scale system map (purpose/owner/inputs/outputs/deps/state/events/IPC/DB/filesystem/external/failure/recovery/tests/UI/security/perf), relational and state-machine audits, doc/code drift list, dead/zombie/duplicated findings, 0–5 scorecard, P0–P4 blockers, and final deliverable report A–L with impact analysis.
2.12 WHEN Codexa desktop gateway and `codexa-android` companion exchange call, session, workspace, agent, or context/system-instruction state THEN the system SHALL provide a deeply investigated connection map with authoritative snapshot mapping, direction/status/context rules, and verified end-to-end transitions.
2.13 WHEN a developer must read or edit many workspace files or review UI changes THEN the system SHALL provide batch reading, batch editing, multi-file single-call reads, and visible tool-call cards for reading/editing/writing with UI changes showing all three batched where applicable.
2.14 WHEN observability, logging, audit, or autonomous repair output is produced THEN the system SHALL avoid secret leaks, follow autonomous repair policy with no destructive shortcuts and safe refactoring, verify via typecheck/lint/test/build, and perform a final re-audit confirming fixes and preservation.

### Unchanged Behavior (Regression Prevention)

3.1 WHEN quantity-independent existing verified features pass typecheck/lint/test/build THEN the system SHALL CONTINUE TO pass typecheck/lint/test/build without regressions.
3.2 WHEN provider calls, tool executions, or MCP flows already succeed with observed effects THEN the system SHALL CONTINUE TO succeed with identical observable behavior.
3.3 WHEN persistence, sessions, workspace files, or artifacts already round-trip correctly THEN the system SHALL CONTINUE TO round-trip correctly with backward compatibility.
3.4 WHEN UI already observes authoritative domain state without optimism (e.g., correct `CallUiState` mapping) THEN the system SHALL CONTINUE TO observe domain state without inventing states.
3.5 WHEN cross-workspace isolation, auth boundaries, or redaction of secrets already hold THEN the system SHALL CONTINUE TO enforce isolation and redaction.
3.6 WHEN existing docs and architecture already match code THEN the system SHALL CONTINUE TO match without introducing drift.
3.7 WHEN no bug condition is triggered (non-buggy inputs, healthy connections, valid states) THEN the system SHALL CONTINUE TO behave identically to the pre-fix implementation.
3.8 WHEN autonomous repair is not applicable or risk exceeds policy THEN the system SHALL CONTINUE TO report the finding with scorecard and blockers rather than applying destructive changes.

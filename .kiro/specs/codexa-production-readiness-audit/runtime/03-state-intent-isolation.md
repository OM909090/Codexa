# Task 3.4 state/intent/isolation checks S-01..S-06 (read-only, report-only)

Bug_Condition clause: `stateEvolves AND NOT intentPreservedAcrossRetry/singleSourceOfTruth/
relationshipsPreserved/isolation`. Expected: `truthHeldWithIsolation` (bugfix.md 2.7).
Preservation 3.5/3.7: holding isolation/auth/redaction stays enforced; healthy behavior identical.
No code changed. No secrets collected.

## S-01 Single source-of-truth per datum (ownership audit)

| Datum | Owner (HEAD) | Single writer? | Verdict |
|-------|--------------|----------------|---------|
| Chat sessions + transcripts | `SessionService` (records) + `SessionPersistence` adapter (SQLite) + `SessionJournal` (JSONL) | YES — one service, delegated adapters; dual-write is ordered (journal→store) with divergence detector, not two writers | HOLDS (HEAD) |
| Agent turn memory (verbatim + digest) | `MemoryService` (in-process) + `SessionService` transcript (durable) + `persistTurn` bridge with row-id ride-back | YES by convention — orchestrator writes compact turns through `persistTurn` FIRST then `remember`; watermark anchors compaction | HOLDS (HEAD) with convention (not a table) |
| Working plan / notes | `WorkingMemoryService` per-scope + durable store lanes | YES — overwrite semantics, per-scope keys | HOLDS (HEAD) |
| Context ledger / meter | `ContextLedger` (+ `ContextStatePersistence`) | YES — single ledger object per process | HOLDS (HEAD) |
| Episodes / experience | `EpisodeService` + store | YES — one record path per finished task | HOLDS (HEAD) |
| Knowledge graph nodes/edges | `KnowledgeService` + stores; contradiction → supersede trail (`props._superseded`, `conflict_count` forward) | YES — supersede preserves history instead of forking truth | HOLDS (HEAD) |
| Embeddings vectors | `EmbeddingService` + cache (`cacheVectors` for missing episode keys) | MIXED — vector cache keyed `ep:<id>` re-derived from goal+summary text; if the text changes without re-cache, vector drifts from source. No transactional tie observed between source edit and vector refresh. Local `localEmbedder` + sparse fallback (HEAD) | GAP → P4-03 scope (ownership table missing = F-04 carries; no first-class `singleSourceOfTruth` token in HEAD — probe 4 still fails) |
| Call state | `CallOrchestrator` (transitions) + `CallRepository` (rows) + `CallEvent` trail | YES (HEAD, state graph S-01) | HOLDS |
| Tool approval pending | `ApprovalService` pending map keyed `${taskId}:${toolId}` | YES (HEAD) | HOLDS |
| Workspace roots / predicates | `WorkspaceService` + `shared/types.ts` predicates | YES (HEAD) | HOLDS |

Ownership-table verdict: ownership is REAL (one service per datum, HEAD) but CONVENTIONAL — there is
no first-class ownership table artifact (`singleSourceOfTruth` token absent in HEAD, which is exactly
why exploration probe 4 still fails). Recorded as structural gap, not a drift incident: no dual-writer
write conflict was observed. F-04 carries.

## S-02 Relationships preserved (graph/fabric/episode/trail integrity)

- Knowledge graph: contradiction supersedes with forward trail (`conflict_count`, `_superseded`
  bounded trail — `evidence.ts`, HEAD); provenance rendering caps at 3 refs and degrades to a string
  when unavailable (external surfaces get NO sources — `KnowledgeService.node()` deliberately returns
  none so owner quotes never cross a surface boundary — HEAD). Relationship direction strongest-first
  in `knowledge_node` output (HEAD).
- Gateway recall legs: knowledge leg double-filters (`owner || !ownerPrivate`, `sensitive !== true`)
  AFTER the service gate (HEAD) — defense in depth, not single-point.
- Episodes carry `sessionId + workspace + scope + goal` (HEAD); transcript tool trails persist in
  `messages.meta` (HEAD) so the tool_use/tool_result sequence survives restarts with relationships
  (call→result pairing) intact; `repairToolPairs` heals pairing on read (HEAD).
- Swarm document: goal-first entry + per-agent sections + cursors (HEAD) — findings stay attributed.
- Agent-comm records: full relay trail (`fromWorkspace/toWorkspace`, intent, provenance, files,
  status lifecycle sent→…​) + `agent:comm` emissions (HEAD).
- Verdict: RELATIONSHIPS PRESERVED (HEAD) on all sampled paths. No severed-edge incident observed.
  `relationshipsPreserved` as a first-class gate token is absent (probe 4b still fails) — same
  structural-gap class as S-01.

## S-03 Intent preserved across retries (evolution under failure)

- Registry input freeze: TREE-only (FC-07) — no observed corruption in HEAD, no structural guarantee.
- Orchestrator auto-resume: rebuild-from-memory + per-call-truth seal + supersede guard (HEAD) —
  intent (goal + progress + pending-call truth) survives recoverable stops. LoopDetector + TokenBudget
  per-TASK so a resume cannot mint fresh allowances (HEAD). Provider-retries-exhausted + token-budget
  short-circuits prevent futile resume ladders (HEAD).
- Swarm retry: same-`input` replay for TRANSIENT failures only, bounded, with delay ladder (HEAD);
  logical errors go to the model (no blind replay). Goal inherited verbatim from the shared document
  (HEAD).
- Relay intent: verbatim string + cap + provenance wrap (HEAD).
- Compaction intent: anchored digest sections (Session intent first) + `fitTextToTokens` head-and-tail
  survival (intent opens, next-steps close — HEAD) + LLM carryover refinement with heuristic fallback
  (HEAD). Digest budget window-scaled (HEAD).
- Verdict: INTENT PRESERVED (HEAD) at every layer above the dispatch choke point; the choke-point
  freeze is TREE-only. `intentPreservedAcrossRetry` as a first-class token is absent in HEAD (probe 2b
  still fails — the probe's regex needs the literal token; the BEHAVIOR exists at resume/relay/swarm
  layers but not as a named gate). Recorded honestly: behavior-holds + token-absent.

## S-04 Cross-workspace isolation enforced (adversarial evolution: two workspaces, conflicting intents)

Checks (all HEAD unless noted):

1. `isHardIsolatedWorkspace`: fail-closed (unknown/'' → true — HEAD). Every call site shaped
   `isHardIsolated ? denyPrivilege : allowPrivilege` (HEAD). WhatsApp hard-isolated + per-user
   subdirs + `sanitizeSegment` (traversal strip, 80-cap) (HEAD, preservation 3.5 oracles).
2. `autonomyFor`: unknown/injected `__workspace` → `deny` (HEAD). WhatsApp destructive → REFUSED
   without prompt (HEAD); Telegram owner-channel auto-approve WITH audit log (HEAD); prompt surfaces
   park + timeout-deny + abort-deny + supersede-deny (HEAD).
3. Tool authorization at execution (`ToolRegistry.execute`, HEAD): `__workspace` VALIDATED against
   `WORKSPACE_IDS`, refused for restricted tools — visibility (`listFor`) is not the boundary.
4. `__`-key stripping before scope injection (orchestrator + swarm runner, HEAD): a model cannot forge
   `__scope`/`__taskId`/`__workspace` (scope/identity spoofing closed on both dispatch paths).
5. Memory scope isolation: `remember`/`recall` keyed by scope (`parseSessionWorkspace`-derived);
   preservation oracle pins no-crossover (HEAD). Episode recall: isolated workspaces require EXACT scope
   match; owner surfaces share across the workspace (HEAD) — documented, tested behavior.
6. Knowledge: scope gate in SQL + owner/private double-filter + external-surface source suppression
   (HEAD). Recipe/profile owner-only with refusal (not filtering) for external surfaces (HEAD).
7. Agent relay: per-session target lock (no cross-session leak/serialize), self-relay refused,
   loop-break (busy target queue with bound), `toSession` validated against target workspace
   multiplexing (HEAD). RELAY_CONVERSATION lane isolates relays from user/inbound traffic (HEAD).
8. Embeddings: `localEmbedder` + scheduler (HEAD); PII special-casing undocumented → F-10 carries
   (3.1/3.2 record; embeddings dir has no pii/redact/sensitive/scope/owner token — verified by grep).
9. Ingestion reachability (couples P3-05): contact/web/MCP/tool bytes reach model context without an
   explicit DATA fence on I-3..I-6/I-8 paths (3.3 probe C, HEAD). Containment rests on the gates above
   (approval + jail + isolation + risk bands). No cross-workspace LEAK observed (predicates + scope
   keys + relay locks all hold); the gap is linguistic-fence depth, not boundary breach. → R-03 note.

- Verdict: ISOLATION ENFORCED (HEAD) on every checked boundary. `crossWorkspaceIsolation` as a
  first-class gate token is absent (probe 4b still fails) — same structural-gap class as S-01. No
  leakage incident observed. F-04 carries (no first-class ownership/isolation table).

## S-05 Session/workspace evolution (transitions, divergence, restore)

- `expectedPersisted` + `checkDivergence` + journal self-heal (HEAD) — a store that falls behind is
  detected AND repaired, not just warned. Divergence diagnostic at most once per session (HEAD).
- Boot restore: `restoreActiveSessions` re-registers most-recent persisted session per workspace WITHOUT
  emitting `session:created` (no phantom sessions), then republishes fleet + auto-hydrates the viewed
  workspace timeline (HEAD). Restart never ACTIVE (`reconcileAfterRestart`, HEAD).
- Delete/clear/revert: journal cleared alongside the store (no stale recovery log); revert truncates
  authoritatively + clears journal + rebuilds timelines (HEAD).
- Workspace evolution: studio retirement migration preserves session ids (`ws:studio-` prefix kept,
  `parseSessionWorkspace` resolves legacy → assistant — HEAD).
- Verdict: EVOLUTION SAFE (HEAD). No data-loss-on-transition path found in the sampled flows. Full
  8h–7d soak + race injection remains 3.5 scope.

## S-06 Truth-held-with-isolation synthesis (bugfix.md 2.7 verdict for this task)

- Single source-of-truth: HOLDS by convention (one owner per datum, HEAD); first-class table ABSENT
  (structural gap, F-04 carries).
- Relationships preserved: HOLDS (supersede trails, paired trails, attributed records — HEAD).
- Intent preserved: HOLDS above dispatch (resume/seal/document/relay/compaction — HEAD); dispatch
  freeze TREE-only (FC-07).
- Isolation enforced: HOLDS on all checked boundaries (predicates, autonomy, authorization, scope keys,
  relay locks, recall gating — HEAD); first-class token ABSENT (structural gap, F-04 carries).
- Overall: TRUTH HELD WITH ISOLATION on observed behavior (HEAD); the missing piece is first-class
  NAMED gates (`singleSourceOfTruth` / `crossWorkspaceIsolation` / `relationshipsPreserved` /
  `intentPreservedAcrossRetry` tokens), which is why exploration probes 2b/4 still fail. That failure
  is CORRECT per the task-1 contract (the probes encode the expected named-gate vocabulary; behavior
  without the token still fails the token check). Filed as P4-06 (vocabulary-vs-behavior record,
  report-only) so 3.10 does not misread a future token-presence pass as proven truthfulness.

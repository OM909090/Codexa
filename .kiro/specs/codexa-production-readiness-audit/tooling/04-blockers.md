# 04 — New blocker candidates (report-only, for 3.8 ranking)

Policy: report-only. No repair applied. Each links to matrix-row area + evidence +
impact. Severity: P0 ship-stopper → P4 hygiene. Prefix P6 (this task's series;
P5-06 CLOSED — see below).

## P5-06 CLOSED (prior task, resolved by tree)

- Preservation FileTools pin now expects `+ edit_many` IN THE CHECKED-IN TEST
  (`production-readiness-preservation.test.ts:141` — `Exactly the 5 observed tools`).
  27/27 PASSED this task. Expansion adopted, not drift. No 3.8 triage needed beyond
  noting the pin moved deliberately. CLOSED.

## New candidates

### P6-01 (moderate): renderer reconcile has no single-call batch IPC (A-02)

- Evidence: `CodeWorkspace.tsx:reconcileWithDisk` (TREE waves of `codexa.readFile(path)`);
  `preload/index.ts: readFile:(path)=>invoke(IPC.fileRead,path)`; no `fileReadBatch`.
- Impact: every reconcile = N IPC round-trips (20 tabs ⇒ 20 reads, wave-batched but
  not single-call). Coalesce + debounce mitigate frequency, not cost-per-pass.
- Matrix: filesystem/tool-execution PARTIALLY. Fix direction (3.9-only-if-policy):
  `fileReadBatch` IPC or reuse `read_file{paths}` shape main-side. Report-only here.

### P6-02 (moderate): `edit_many` present-unproven — no committed execution test (E-10)

- Evidence: presence pinned (metadata/schema/readBack/routing-budget); `grep edit_many
  src/__tests__` hits ONLY metadata + routing ceilings, never `.run(`; no `batchRead`
  unit tests either.
- Impact: validate-all-first, partial-I/O, and readBack-false paths are UNEXERCISED.
  A regression in phase-1/phase-2/readBack would pass every gate. Same hazard class as
  P4-01 (`readBack` unproven) and P3-01 (baseline-shifted).
- Matrix: tool-execution PARTIALLY. Fix direction: seeded execution tests
  (success + validation-failure + partial-I/O + readBack-false) + `planBatchRead`
  unit tests. Report-only here (writing tests = 3.9 test-hardening, needs policy call).

### P6-03 (moderate): tool-call card proves occurrence, not position or structure (C-06a/C-07a/C-10a)

- Evidence: `TimelineItem{tool}` has no `taskId`/timestamp/`toolId`-surfaced/cost/
  transcript-anchor; `shared/types.ts:542 diff` event unconsumed-by-any-producer;
  `edit_many` per-file outcomes in result text only.
- Impact: review can see WHAT was said but not WHERE in the run, WHAT structurally
  changed (no `+N/−M` rows for batched edits), or HOW to cite it (no evidence link).
  Lossy audit for the exact multi-file reviews batch tooling exists to serve.
- Matrix: tool-execution PARTIALLY. Fix direction: surface `toolId`+`taskId`+time on
  card; emit `diff` per touched file (incl. `edit_many` per-edit); add evidence anchor.
  Report-only here (renderer + orchestrator change — above safe-refactor line).

### P6-04 (minor): `edit_many` timeout implicit 30 s, unmeasured for 20-edit batches (E-08)

- Evidence: no `timeoutMs` on `editMany`; `DEFAULT_TIMEOUT_MS=30_000` fallback;
  `parallelSafe` correctly unset (serial).
- Impact: a 20-file validate+snapshot+write batch on a slow disk may hit 30 s and
  surface as `timed out` mid-batch (phase-2 stop, partial application — honest but
  disruptive). Unmeasured; no incident observed.
- Fix direction: measure worst-case or set explicit `timeoutMs` (e.g. 60-120 s) with
  policy approval. Report-only here.

### P6-05 (hygiene, process): probe-6 passes on presence, not proof (E-10/C-07a)

- Evidence: exploration probe 6 asserts `paths` regex + `batch.*edit|…` regex +
  `ToolCard.tsx` existence — all satisfied by tokens. No assertion executes batch
  read/edit or renders a card.
- Impact: 3.10 MUST NOT treat probe-6 PASS as batch-tooling PROVEN. Same rule 3.5
  recorded for probes 1/4/5 (presence ≠ wiring). Re-baseline 3.10 against the adopted
  tree with execution + failure-injection + preservation proof per probe.
- No code change; a verification-method note for 3.10.

### P6-06 (hygiene): batch guidance unnamed + minimal-catalog gap (A-01/A-04)

- Evidence: `systemPrompt.ts` batching rule (`Batch independent calls into ONE step`)
  never names `paths`/`edit_many`; `MINIMAL_TOOL_NAMES` lacks `edit_many`;
  `edit_many` description says `prefer over N sequential` (tool-level, not prompt-level).
- Impact: models (esp. small-window) may default to N singles despite batch existing.
  Orchestrator concurrency makes singles fast-but-chatty; not incorrect, just unbatched.
- Fix direction: name the primitives in the batching rule; add `edit_many` to minimal
  set (token cost noted in routing test). Report-only here (prompt change = behavior
  change, needs approval).

## Carry-forwards (explicit, not re-rowed)

- F-06 (3.2 batch-tooling gap): CLOSED-in-TREE as capability (reads HEAD, edits+cards
  tree-added); residual legs above are P6-01..P6-06.
- P4-01 (`readBack` unproven): EXTENDS to `edit_many.readBack` (E-07).
- P5-02 (user-file non-atomic): `edit_many` phase-2 partial-I/O is the batched instance
  of the same class (per-file `writeFile`, no temp+rename) — noted, not re-rowed.
- P5-06: CLOSED (see top).

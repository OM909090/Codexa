# Task 3.5 — Failure / concurrency / race / soak / persistence / truthful error UX (read-only audit evidence)

Scope: bugfix.md 2.8 (transitions/failures/concurrency/races/long-run preserve data, truthful state,
recover without leaks) + 2.10 (error/perf-degraded/empty/loading UX truthful with recovery) +
preservation 3.3 (already-correct persistence/session/artifact round-trips stay byte-identical).

Method: STATIC ANALYSIS + TEST-EVIDENCE REVIEW ONLY. No live chaos against user data, no fault
injection against the real `~/.config/codexa` store, no destructive writes, no secret collection.
Every injection below is a code-path + test walk (what WOULD happen), not an executed fault.
Evidence = `path:token` + test name. No product file modified; no test modified; no gate altered.

Bug_Condition (this task): `operatesAcrossTransitionsFailuresConcurrencyLongRun AND NOT
dataPreservedAndStateTruthfulAndRecoveresAndNoLeaks` OR `errorOrDegradedOrEmptyState AND NOT
truthfulStatusWithRecoveryShown`.
Expected: `failuresRecoverWithoutLeaks AND truthfulUxWithRecovery`.
Preservation: already-correct round-trips stay byte-identical with backward compatibility.

## Artifacts (all under `.kiro/specs/codexa-production-readiness-audit/soak/`)

- `README.md` — this file (index + method + baselines + preservation).
- `00-failure-injection-matrix.md` — FI-01..FI-32 injection table across IPC / bus / DB /
  filesystem / artifacts / provider / MCP / swarm / voice / WA-TG / calls / terminal / scheduler /
  lifecycle (injected fault → expected → static actual → test proof → verdict).
- `01-concurrency-race.md` — C-01..C-12 concurrency model + races found-and-fixed (with tests) +
  residual race gaps.
- `02-persistence-truth.md` — D-01..D-10 durability/atomicity truth table + preservation 3.3 verdict.
- `03-leak-accounting-soak-plan.md` — L-01..L-09 listener/handle/memory census (what IS bounded +
  what is NOT) + the 8h–7d soak runbook with leak-accounting template, pass criteria, red lines.
- `04-error-ux.md` — X-01..X-18 error/perf-degraded/empty/loading UX verdicts per surface with
  transitions + recovery actions.
- `05-blockers.md` — P5-01..P5-06 new blocker candidates (report-only, for 3.8 ranking).
- `06-soak-summary.md` — orchestrator summary (locations, injection summary, soak plan, UX verdicts,
  blockers, carry-forwards, 3.10 caution).

## Prior-task baseline (inputs, not re-rowed)

- 3.1: 28 features (SM-01..SM-28). 3.2: 30-row matrix (26 PARTIALLY, 1 BROKEN row 28, 1 UNTESTED
  row 18, 1 DEAD row 29, 1 INCONSISTENT row 30), drift D-01..D-12, F-01..F-14.
- 3.3: P3-01 (baseline-shift process) .. P3-05 (unfenced ingestion class). P3-02 (CallUiState
  present-unwired), P3-03 (voice connected without liveness), P3-04 (SUSPECT unenforced).
- 3.4: FC-01..FC-08 (guard-absence, no incident observed), P4-01..P4-06. HOLDS: WA delivered/queued,
  media verify-after-send, transcript dual-write+heal, approval separation, per-call-truth seal.
  Isolation ENFORCED (behavior), vocabulary ABSENT (P4-06).

## Locked-test baseline re-confirmation (this task, read-only runs, no modifications)

- Command: `npx vitest run production-readiness-exploration preservation` (2 runs, same outcome).
- Exploration: **4 passed / 3 failed** (probes 1, 4, 5, 6 PASS; probes 2, 3, 7 FAIL).
  - Shift vs task-1 record (5/2 per context): probe 4 now PASSES (isolation behavior present in the
    working tree), probe 6 now PASSES (`edit_many` batched-edit in the working tree satisfies the
    batch token). Probes 1+5 still pass on token presence. Probes 2 (Orchestrator has no
    `effectObserved` token), 3b (`channelHealth.ts` has no `heartbeat` literal — the `liveness`
    payload exists but the probe regex needs the word), 7 (no matrix/scorecard/blockers — by design
    until 3.8) still FAIL as expected. Token presence ≠ proven: see 3.10 caution in `06`.
- Preservation: **26 passed / 1 failed**. The single failure is the FileTools metadata pin
  (`expected [edit_file,list_dir,read_file,write_file]`, got `+ edit_many`): a CONTRACT EXPANSION
  (batched edit landed in the working tree — progress for 3.7), NOT a data-loss regression. All
  byte-identical round-trip tests PASS (Config save→reload, Memory remember→recall, file
  write→read unicode, channel-health exactly-one, registry order, jail, redaction, parity).
  Filed as P5-06 (process: oracle needs 3.8 triage), NOT a product regression.
- Working tree is heavily modified-vs-HEAD (`git status`: ~60 `M` + untracked spec/android dirs).
  Attribution in each file is HEAD-vs-TREE where it matters (especially `02`, `03-L`, `06`).
  Which tree the owner adopts is a 3.8/3.9 decision — this task recommends nothing beyond recording.

## Preservation statement (3.3 + 3.1/3.2/3.4/3.5/3.7/3.8)

- Zero product files modified; zero test files modified; zero gates altered by this task.
- Zero optimism introduced: no render path altered, no snapshot invented, no assertion weakened.
- Already-truthful legs read but untouched: CallStatus machine, Kotlin parity, WA→health mapping,
  direction vocabulary, fence call sites, journal+divergence+seal, approval separation, jail,
  redaction, atomic Config/Scheduler/Identity stores.
- Secrets: none collected. Evidence is paths + field names + test names; values synthetic-only.

## Red lines honoured

- No `rm -rf`, no DB delete, no migration, no secret handling change, no protocol change, no bulk
  refactor, no weakening of assertions, no mocking to pass, no invented states.
- Soak is PLANNED and ACCOUNTED here, not executed against user data. The runbook in `03` uses
  temp dirs / `:memory:` DBs / fake bridges / synthetic secrets only.

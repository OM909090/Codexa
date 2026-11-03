# Task 3.7 — Batch read/edit tooling with tool-call cards assessment (read-only audit evidence)

Scope: bugfix.md 2.13 (multi-file work needs single-call batch reads + batched edits +
visible read/edit/write tool-call cards) + preservation 3.7 (single-file correct
behaviors unchanged where batch not applicable).

Method: STATIC ANALYSIS + TEST-EVIDENCE REVIEW ONLY. No product file modified, no test
modified, no gate altered. Evidence = `path:token` + test name. No secrets collected.
No live multi-file runs executed; no user data touched.

Bug_Condition (this task): `multiFileWorkNeeded AND NOT batchReadEditAndToolCardAvailable`.
Expected: `batchToolingWithCards`.
Preservation: existing single-file correct behaviors unchanged where batch not applicable.

## Artifacts (all under `.kiro/specs/codexa-production-readiness-audit/tooling/`)

- `README.md` — this file (index + method + baselines + preservation).
- `00-batch-read.md` — B-01..B-10 batch-read verdict (file set + ranges + redaction +
  per-file content + single trace id; HEAD-vs-TREE attribution).
- `01-batch-edit.md` — E-01..E-10 batched-edit verdict (edits array + per-file diffs +
  atomicity note + rollback pointer; destructive excluded).
- `02-tool-call-cards.md` — C-01..C-12 card verdict (every read/edit/write emits a visible
  card with tool/inputs/file-set/status/output-summary/evidence-link; UI triple-batch).
- `03-adoption-gaps.md` — A-01..A-08 sequential-instead-of-batch findings (adoption rule).
- `04-blockers.md` — P6-01..P6-06 new blocker candidates (report-only, for 3.8 ranking).
- `05-tooling-summary.md` — orchestrator summary (locations, three verdicts, attribution,
  adoption, blockers, carry-forwards, 3.10 caution).

## Prior-task baseline (inputs, not re-rowed)

- 3.1: 28 features (SM-01..SM-28). 3.2: 30-row matrix (tool-execution PARTIALLY,
  filesystem PARTIALLY, F-06 batch-tooling gap). 3.3: P3-01..P3-05. 3.4: FC-01 + P4-01
  (`readBack` present-in-tree, unproven). 3.5: P5-01..P5-06; `edit_many` + `ToolCard`
  PRESENT-in-tree, probe-6 token satisfied, adoption proof deferred to 3.7. 3.6: transport
  HOLDS, row 28 BROKEN.
- Locked tests: `src/__tests__/production-readiness-exploration.test.ts` (probe 6:
  batch-read `paths` token + batched-edit `batch.*edit|editMany|applyEdits|edits:array`
  token + `ToolCard.tsx|ToolCallCard.tsx` existence),
  `src/__tests__/production-readiness-preservation.test.ts` (FileTools metadata pin,
  batch oracle `=== p ===` + inline `[error:]`, cap 20 / waves-of-6 / 5 MiB).

## Locked-test baseline re-confirmation (this task, read-only runs, no modifications)

- Command: `npx vitest run production-readiness-exploration preservation` (1 run).
- Result: **33 passed / 1 failed (34 total)**.
  - Preservation: **27/27 PASSED**. FileTools pin now expects
    `[edit_file,edit_many,list_dir,read_file,write_file]` — the tree pin was already
    updated to include `edit_many` (expansion recorded as P5-06 in 3.5; now confirmed
    adopted in the checked-in test, so P5-06 is CLOSED by the tree test itself).
    All byte-oracles PASS (single read ≡ fs, batch `=== p ===` + inline error,
    write→read-back→edit identical effects).
  - Exploration: **6/7 PASS, 1 FAIL**. Probe 6 PASSES (batch-read `paths` + `edit_many`
    token + `ToolCard.tsx` existence all present in tree). The single FAIL is probe 7
    (no `VERIFICATION_MATRIX.md`/`SCORECARD.md` — by design until 3.8). Probes 2, 3b
    notes from 3.5 still apply as token-vs-behavior cautions (see `05`).
- Gate: `npx tsc --noEmit` → exit 0 (clean).
- Working tree heavily modified-vs-HEAD (~60 `M` + untracked spec/android dirs).
  Attribution in each file is HEAD-vs-TREE where it matters. Which tree the owner
  adopts is a 3.8/3.9 decision — this task recommends nothing beyond recording.

## Preservation statement (3.7 + 3.1/3.2/3.3/3.4/3.5/3.8)

- Zero product files modified; zero test files modified; zero gates altered by this task.
- Zero optimism introduced: no render path altered, no snapshot invented, no assertion weakened.
- Single-file legs read but untouched: `read_file(path)` ≡ `fs.readFile`, `offset`/`limit`
  `[lines a–b of N]` note, `write_file` byte count + NUL/10 MiB guards + missing-content
  refusal, `edit_file` exact-once rule, jail + PathValidator firewall, `readBack` on all
  three mutating tools.
- Secrets: none collected. Evidence is paths + field names + test names; values synthetic-only.

## Red lines honoured

- No `rm -rf`, no DB delete, no migration, no secret-handling change, no protocol change,
  no bulk refactor, no weakening of assertions, no mocking to pass, no invented states.
- No destructive writes. No live batch runs against user data.

# Task 3.4 — Agent runtime end-to-end trace, false-completion guards, state/intent/isolation checks (read-only audit evidence)

Task: tasks.md §3.4. Bug_Condition: `isBugCondition` where `successAsserted AND NOT effectObserved`
OR `stateEvolves AND NOT intentPreservedAcrossRetry/singleSourceOfTruth/relationshipsPreserved/isolation`.
Expected: `effectsObservedBeforeAssert AND truthHeldWithIsolation` (bugfix.md 2.4, 2.7).
Preservation: already-correct tool/provider/MCP effects keep identical observable behavior (bugfix.md 3.2, 3.7).

Policy: **read-only**. Zero product files modified; zero test files modified; zero gates altered.
No optimism introduced; no secrets collected (evidence = paths + field names + test names; synthetic-only
where values appear). Locked tests untouched. All findings report-only with scorecard/blocker pointers —
no repair applied, none recommended in this task (repairs belong to 3.9 under policy).

Working-tree caution (extends probes `04-provenance.md`): the tree under audit contains uncommitted
modifications (64 files, ~3380 insertions per `git diff HEAD --stat`, verified 2026-10-11). Guard code
attributed per-file below as HEAD (committed baseline) vs TREE (uncommitted working-tree addition),
verified by `git show HEAD:<path> | grep -c` counts. Findings that depend on TREE-only code are marked
accordingly; whether the tree is adopted, amended, or reverted is a 3.8 + 3.9 owner decision.

Files in this directory:

| File | Contents |
|------|----------|
| `README.md` (this file) | index + provenance + preservation statement |
| `00-runtime-trace.md` | ordered chain user input → session → context → memory → model → stream → tool → approval → execution → result → next step, with the observation checkpoint after each effecting step |
| `01-observe-before-assert.md` | guard inventory per effecting step (tool / stream persist / DB write / file write / message send): guard present (HEAD/TREE) vs absent, with evidence |
| `02-false-completion-findings.md` | advance-without-observation findings FC-01..FC-08, each with step / expected observation / actual (missing) evidence — X-08 verdicts |
| `03-state-intent-isolation.md` | context / memory / graph / embeddings / session / workspace evolution checks: single source-of-truth, relationships, intent-across-retry, cross-workspace isolation |
| `04-approval-execution-separation.md` | approval-separated-from-execution trace evidence per path (typed, live autopilot, swarm, channels) |
| `05-blockers.md` | new blocker candidates P4-01..P4-06 (report-only, for 3.8 ranking) |
| `06-trace-summary.md` | trace summary + false-completion verdicts + isolation verdicts + artifact list for the orchestrator |

Related prior evidence: `../mapping/` (30-row matrix, D-01..D-12, state graph with forbidden X-01..X-08),
`../probes/` (7 artifacts, P3-01..P3-05: no X-01/X-02/X-07 violations, voice liveness X-06 risk, ingestion
unfenced-at-source report-only class, all views traced).

Locked-test baseline re-confirmed in this task (`npx vitest run` both suites, no modifications):
exploration **5 failed / 2 passed** (probes 1+5 pass on untracked tree additions per P3-01; probes
2, 3, 4, 6, 7 still FAIL as expected — probe 2's `readBack` token now matches TREE-only code but the
`intentPreservedAcrossRetry`/`intent.*preserv` gate still has no first-class match, so probe 2 still
fails; probe 4's `singleSourceOfTruth`/`crossWorkspaceIsolation` gates still have no first-class match,
so probe 4 still fails), preservation **27/27 PASS** (holds).

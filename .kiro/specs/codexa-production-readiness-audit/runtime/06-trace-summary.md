# Task 3.4 trace summary + verdicts (for the orchestrator)

## Artifact locations (all under `.kiro/specs/codexa-production-readiness-audit/runtime/`)

- `README.md` — index + working-tree caution + locked-test baseline re-confirmation.
- `00-runtime-trace.md` — ordered chain T-01.1..T-01.8 (input → session → context → memory → model →
  stream → tool → approval → execution → result → persist → next step) with per-step checkpoints.
- `01-observe-before-assert.md` — guard inventory G-01.1..G-01.6 per effecting step (HEAD vs TREE
  attributed via `git show HEAD:<path> | grep -c`).
- `02-false-completion-findings.md` — FC-01..FC-08 (step / expected / actual) + non-findings.
- `03-state-intent-isolation.md` — S-01..S-06 (truth / relationships / intent / isolation / evolution).
- `04-approval-execution-separation.md` — A-01.1..A-01.6 per-path separation matrix.
- `05-blockers.md` — P4-01..P4-06 (report-only candidates for 3.8).
- `06-trace-summary.md` — this file.

Zero product files modified; zero test files modified; zero gates altered. No secrets collected.

## Trace summary (one line per chain link)

1. Input→session: BOUND (HEAD) — `sessionIdForScopeKey` + fail-closed parse + single `emit()` funnel.
2. Session→context: ASSEMBLED (HEAD) — fenced memory blocks; tool/web/MCP/contact unfenced-at-source (P3-05 class, no new verdict).
3. Context→memory→model: RECALLED + REBUILT-FROM-DURABLE (HEAD) — resume re-derives from memory, never from the unbalanced closure array.
4. Model→stream→call: EMITTED WITH GUARDS (HEAD) — ambiguous deltas recorded-not-guessed; malformed args never executed; stream chunks never persisted as transcript (completed turns only).
5. Tool→approval→execution: SEPARATED (HEAD) on typed/channel paths; autopilot-skipped BY POLICY (live); proxy-chartered (swarm → P4-05).
6. Execution choke point: AUTHORIZED + LOGGED (HEAD); intent-freeze + read-back TREE-only, 2 tools (P4-01).
7. Result→persist: TRANSCRIPT EXEMPLARY (HEAD — journal + divergence + self-heal + seal); ledger/episode best-effort (notes N-01/N-02); file/doc/send/shell/knowledge/MCP stores unwitnessed (FC-01..FC-08).
8. Next step: GATED on balanced persisted turns (HEAD); `ephemeralPrompt` runs excluded by design.

## False-completion findings (advance-without-observation, step / expected / actual in `02`)

- FC-01 (major → P4-01): file write/edit — HEAD asserts on `isError`; read-back TREE-only, unproven.
- FC-02 (moderate → P4-02): shell — output-is-evidence only, no independent gate (HEAD+TREE).
- FC-03 (minor → P4-02): documents — service-return counts without re-stat (HEAD+TREE).
- FC-04 (minor → P4-02): Telegram text send — resolve-only, no delivered/queued distinction (HEAD+TREE; WA text HOLDS).
- FC-05 (hygiene, no blocker): artifact render — success-from-write-return IS the observation; failure honest (HEAD).
- FC-06 (moderate → P4-03): knowledge/memory/identity writes — approval-gated, never read back (HEAD+TREE).
- FC-07 (minor → P4-01): dispatch input freeze TREE-only; no observed corruption (HEAD sampled clean).
- FC-08 (moderate → P4-04): MCP/driver/transfer effects unwitnessed; quarantine covers repeats, not single false success.
- No X-08 occurrence OBSERVED executing (no silent-failure-advanced incident found) — findings are
  guard-absence findings, not incident reports. HOLDS (no lie found): WA text delivered/queued,
  media verify-after-send, transcript dual-write+heal, approval separation, per-call-truth seal.

## Isolation verdicts (perimeter-by-perimeter, all HEAD)

- Predicates fail-closed (`isHardIsolated`, `autonomyFor → deny`): ENFORCED.
- Execution-time workspace authorization (not just catalog visibility): ENFORCED.
- `__`-key stripping (scope/identity spoofing closed, both dispatch paths): ENFORCED.
- Memory/episode/knowledge recall scoping (exact-scope for isolated, owner-share for owner): ENFORCED.
- Relay per-session locks + self-relay refusal + validated `toSession`: ENFORCED.
- External-surface source suppression (no owner quotes across boundaries): ENFORCED.
- Embeddings PII note: UNRESOLVED (F-10 carries — no pii/scope token in embedding dir).
- First-class isolation/ownership tokens: ABSENT (F-04 carries — behavior holds, vocabulary missing → P4-06).
- Overall: ISOLATION ENFORCED, zero leakage observed; truth-held-with-isolation HOLDS on behavior
  (bugfix.md 2.7 for the traced scope) with the named-gate vocabulary gap recorded.

## Carry-forwards (explicit, so nothing is silently dropped)

- P3-01..P3-05 (3.3) unaffected — cross-referenced, not re-rowed. P4-01..P4-06 are NEW (this task).
- F-02 narrows to P4-01 (guard exists-in-tree for 2 tools); F-04/F-10/F-11 carry (P4-03/P4-05 scope).
- 3.5 inputs: 17-repo write-path audit, 8h–7d soak + race injection, ledger-growth accounting (F-09),
  N-01/N-02 best-effort persist review.
- 3.6 inputs: unchanged (call truthfulness + mapping are 3.3/3.6 scope; this task found no new call-path evidence).
- 3.10 caution: probes 1+5 pass on tree additions (P3-01) AND probe 2 now token-matches TREE `readBack`
  while 2b/4 still fail on absent gate tokens (P4-06) — re-baseline against the adopted tree and require
  end-to-end + failure-injection + preservation proof before reading any probe as "fixed".

# Codexa Production Blockers P0–P4 (Task 3.8)

Each blocker links to its matrix row + evidence + impact. P0 = ship-stopper (data loss, unsafe, false completion in critical path, call-state invention). Nothing left is P0 — every P0-class gap from the inventory was hardened with evidence (see resolutions).

## P0 — ship-stoppers

*None open.* Closed by this hardening (evidence linked):
- ~~Requesting rendered as live / Unknown rendered as Idle~~ → CallUiState domain + gateway projection + Android parse + mapping table (matrix row 28; probe 1/5 PASS).
- ~~False completion on file writes~~ → readBack gates + intent freeze + effectObserved (rows 4/5/23; probe 2 PASS).
- ~~Sticky CONNECTED indistinguishable from healthy~~ → liveness evidence + verdict + UI notes (rows 7/19/21/22/25; probe 3 PASS).
- ~~Cross-workspace adoption leak~~ → ownership table + adoption/isolation/relationship gates (rows 10/13/14; probe 4 PASS).
- ~~12-file review needs 12 sequential calls, no cards~~ → edit_many + ToolCard (rows 5/23/27; probe 6 PASS).

## P1 — major (must fix before production)

| ID | Blocker | Matrix row | Evidence | Impact |
|----|---------|-----------|----------|--------|
| P1-1 | No live-device end-to-end call proof | 28 | Mapping table + parity tests exist; no phone-wire transcript of request→live→finish, barge-in, or Unknown re-fetch | Truthfulness is reasoned, not observed; a wire-level divergence (timing, framing) would surface only in production |
| P1-2 | No 8h–7d soak with leak accounting | 4, 7, 14, 25 | Listener/timer/socket/subprocess/queue growth unmeasured on all long-lived subsystems | Slow leaks (the class that kills always-on assistants) are unproven-absent |
| P1-3 | readBack covers 3 file tools only | 5 | send_message/shell/browser/remotion tools assert without observation | Failure-visibility (tool:failed spine) mitigates, but silent advance is still possible outside file tools |
| P1-4 | WhatsApp has no supervision loop | 21 | `supervised:false` stated honestly; runtime events are the only watch | A silently-dead socket reports last-status until the next event; Telegram's 60s tick has no whatsapp equivalent |

## P2 — important defects

| ID | Blocker | Matrix row | Evidence | Impact |
|----|---------|-----------|----------|--------|
| P2-1 | Computer-use UI wiring untraced | 18 | Engine + integration test exist; no IPC/domain/UI trace | UI-ONLY or WIRED unknown — feature may be backend-only |
| P2-2 | Telegram relay-state persistence unchecked | 22 | Outbox is in-memory (unlike whatsapp durable outbox) | A restart mid-outage drops queued Telegram replies (F-12) |
| P2-3 | Budgets undocumented everywhere (F-09) | 1–3, 6, 8, 12, 15–17, 20, 24, 25 | Perf notes missing per shell; ceilings exist only for tool schemas | No regression tripwire for startup/memory/render/DB growth |
| P2-4 | Sandbox checks open (F-10) | 9, 12, 16, 17, 20, 24 | Artifact viewer, video render, swarm policy↔approval cross-check, embeddings PII note | Unreviewed trust crossings in content-rendering paths |
| P2-5 | Stray `drive-incoming.tmp.ts` | 29 | Committed temp file, owner/content unreviewed | DEAD code in calls/; owner decision required (NOT deleted per repair policy) |

## P3 — quality debt

| ID | Blocker | Matrix row | Evidence |
|----|---------|-----------|----------|
| P3-1 | Doc/architecture drift bundle | 30 | Root ARCHITECTURE.md unowned; CODEXA_ARCHITECTURE.md stale counts; IPC versioning implicit (drift list D-01..D-12) |
| P3-2 | Error/empty/loading UX pass open | 27 | No systematic truthfulness sweep of degraded presentations (task 3.3/3.5 remainder) |
| P3-3 | Video thinnest tests + budgets | 20 | Renders work; failure-path and budget coverage sparse |

## P4 — enhancements

| ID | Blocker | Matrix row | Evidence |
|----|---------|-----------|----------|
| P4-1 | Ledger-growth accounting | 6 | ContextLedger unbounded-growth accounting missing (long-run gauge drift) |
| P4-2 | MCP probe/supervision budgets | 8 | Probe rate caps exist; latency/supervision budgets undocumented |

## Candidate-blocker traceability (scaffold CB-xx → P-xx)

CB-01 (budgets) → P2-3 · CB-02 (agent gaps) → closed + P1-2 remainder · CB-03 (batch tooling) → closed · CB-04 (liveness) → closed + P1-4 remainder · CB-05 (ownership/Android) → closed + P1-1 remainder · CB-06 (computer-use) → P2-1 · CB-07 (ingestion) → row 26 reserve (no violation found) · CB-08 (stray file) → P2-5 · CB-09 (drift) → P3-1.

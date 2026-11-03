# Codexa Production Readiness Scorecard (Task 3.8)

Scale per feature: 0 = broken/unsafe · 1 = severely broken · 2 = unreliable · 3 = functional but immature · 4 = production capable · 5 = production hardened.
Rule: no 4 without end-to-end + failure-injection proof; no 5 without soak + re-audit proof. Post-hardening, nothing clears 3 — the proof burden for 4/5 (live-device e2e, 8h–7d soak, full ingestion audit) is open work tracked in BLOCKERS.md.

## Per-feature scores

| # | Feature | Score | Why (one line) |
|---|---------|-------|----------------|
| 1 | electron-main | 3 | Host/lifecycle/migrations proven by tests; startup/memory budgets undocumented. |
| 2 | electron-preload | 3 | Minimal isolated bridge + guards pinned; payload/timeout budgets undocumented. |
| 3 | electron-renderer-shell | 3 | Boot/routing/error truthful per tests; render budgets + leak census open. |
| 4 | agent-orchestration | 3 | ReAct loop + abort semantics + effectObserved + scope checks; intent/timeout races need soak. |
| 5 | tool-execution | 3 | Registry gates (approval/jail/readBack/intent-freeze) + batch tooling + cards; non-file tools lack readBack. |
| 6 | context-system-instructions | 3 | Budgeting/compaction/fencing heavily tested; ledger-growth accounting open. |
| 7 | model-provider-infra | 3 | Chokepoint gateway + retry/cooldown/breaker; endpoint soak proof open. |
| 8 | mcp-integration | 3 | Probe≠connect + validators + rate caps; probe/supervision budgets open. |
| 9 | swarm | 3 | Recovery + scoping + write confinement incl. edit_many; fanout budgets + policy cross-check open. |
| 10 | memory | 3 | Scoped isolation + adoption/relationship gates + ownership table; retention budgets open. |
| 11 | knowledge-graph | 3 | Privacy + ranking + evidence; rank budgets open. |
| 12 | embeddings | 2 | Works with fallback; latency budgets + PII note open. |
| 13 | workspace | 3 | Predicates + jail + ownership queries; size budgets open. |
| 14 | sessions | 3 | Binding/restore/divergence + adoption gate; soak proof open. |
| 15 | persistence | 3 | Migrations + integrity/quarantine + redaction; size/vacuum/backup budgets open. |
| 16 | artifacts | 3 | Store/stream/version + scoped refresh; retention + viewer-sandbox open. |
| 17 | browser | 3 | Engine + framing-untrusted; frame budgets + profile-dir note open. |
| 18 | computer-use | 2 | Engine + integration test only; UI wiring untraced. |
| 19 | voice | 3 | Pipeline + fallbacks + liveness evidence; media-flow soak open. |
| 20 | video | 2 | Renders + viewers; budgets + sandbox open, thinnest tests. |
| 21 | whatsapp | 3 | Relay + jail + dedup + liveness evidence (honestly unsupervised); supervision loop + soak open. |
| 22 | telegram | 3 | Relay symmetry + monitor + liveness evidence (supervised); relay-state persistence unchecked. |
| 23 | filesystem | 3 | Jail + batch read + batched edits + readBacks; destructive-op soak open. |
| 24 | terminal | 3 | Scoped exec + sandbox + idempotent recovery; timeout budgets + taxonomy open. |
| 25 | ipc-event-bus | 3 | Spine + guards + fanout confidentiality + liveness rule; leak census open. |
| 26 | security | 4 | 14 modules + fail-closed + redaction + isolation, all pinned by oracles; full ingestion audit is the only reserve (review recorded, no violation found). |
| 27 | ui-surfaces | 3 | Shared cards + truthful states + restored actions + liveness notes; error/empty/loading pass open. |
| 28 | codexa-android-connections | 3 | Domain contract + projection + parse + mapping table + parity tests; live-device e2e open. |
| 29 | stray file | 0 | Unowned temp file in calls/; owner decision pending (report-only). |
| 30 | drift bundle | 2 | Android drift reduced (mapping table); root/architecture docs still inconsistent. |

## Subsystem aggregates (mean, equal-weighted within subsystem, weighting noted)

| Subsystem | Rows | Mean | Note |
|---|---|---|---|
| Electron platform (1–3) | 3 | 3.0 | Uniformly immature on budgets only. |
| Agent runtime (4–6) | 3 | 3.0 | Hardened seams; soak-gated. |
| Providers + integrations (7–9) | 3 | 3.0 | Resilient paths; proof-gated. |
| State + data (10–16) | 7 | 2.9 | Embeddings (2) drag the mean; rest 3. |
| IO channels (17–24) | 8 | 2.8 | Video (2) + computer-use (2) drag; rest 3. |
| Cross-cutting (25–27) | 3 | 3.3 | Security (4) lifts; IPC + UI at 3. |
| Android (28) | 1 | 3.0 | Mapped, unproven-over-wire. |
| Hygiene (29–30) | 2 | 1.0 | Report-only items, excluded from product mean. |

**Product mean (rows 1–28): 2.9 ≈ 3 — functional but immature.**
Security alone reaches 4 (boundaries proven by oracles + zero violations found). Nothing reaches 5 (no soak + re-audit proof yet). The stray file (0) and drift bundle (2) are hygiene, not product capability.

## What would move the mean

- Live-device call e2e + 8h–7d soak with leak accounting: rows 4, 7, 14, 19, 21, 25 → 4. (+0.2 mean)
- readBack coverage for send/shell/browser tools + ingestion audit: rows 5, 26 → 4/5. (+0.1)
- Budgets + retention + sandbox notes (F-09/F-10): rows 1–3, 6, 8, 12, 15–17, 20, 24 → 4. (+0.2)
- Computer-use UI trace + video budgets: rows 18, 20 → 3. (+0.1)

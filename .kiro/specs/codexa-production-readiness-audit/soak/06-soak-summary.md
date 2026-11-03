# Task 3.5 soak summary + verdicts (for the orchestrator)

## Artifact locations (all under `.kiro/specs/codexa-production-readiness-audit/soak/`)

- `README.md` — index + static-only method + locked-test re-confirmation + preservation + red lines.
- `00-failure-injection-matrix.md` — FI-01..FI-32 (fault → expected → static actual → test proof →
  verdict) across IPC/bus/DB/filesystem/artifacts/provider/MCP/swarm/voice/WA-TG/calls/terminal/
  scheduler/lifecycle. Summary: 27 HOLDS, 3 GAP-carries, 1 NEW GAP, 1 NOTE class.
- `01-concurrency-race.md` — C-01 model + C-02..C-07 six races found-and-fixed (tests pinned) +
  C-08..C-10 residual gaps + C-11 exactly-once inventory + C-12 soak interleavings.
- `02-persistence-truth.md` — D-01..D-10 durability/atomicity truth table + round-trip battery +
  crash/quota hooks + backward-compat anchors + 2.8/3.3 synthesis.
- `03-leak-accounting-soak-plan.md` — L-01..L-07 censuses (listener/handle/memory/swallow/voice/
  renderer/shutdown) + L-08 8h–7d runbook (phases, load loop, sampling, fault slices, pass criteria,
  red lines) + L-09 per-sample template.
- `04-error-ux.md` — X-01..X-18 per-surface truthful-UX verdicts (16 TRUTHFUL incl. 8 exemplary,
  2 NOTEs carried) + 2.10 synthesis.
- `05-blockers.md` — P5-01..P5-06 (report-only candidates for 3.8).
- `06-soak-summary.md` — this file.

Zero product files modified; zero test files modified; zero gates altered. No secrets collected.
No live chaos executed; no user data touched (fault slices are temp-dir/`:memory:`-only by runbook).

## Failure-injection summary (one line per surface)

1. IPC/bridge: HOLDS — payload caps (24 MiB), default rate 300/10s, trusted-sender + ROLE order,
   fail-closed workspace, control-strip, correlation + message-only errors (FI-01..FI-06).
2. Bus/fanout: HOLDS — throw-isolation, pre-sink replay (bounded 50), identity-gated audience,
   fail-closed routes, start-guard + full teardown (FI-07..FI-11; census half → P5-01).
3. DB/persistence: HOLDS exemplary — `quick_check` every open + quarantine-with-sidecars + env
   distinction; single-transaction migrate + self-heal; journal-first + retry-once + divergence +
   self-heal; atomic+backup+salvage+secret-preserve stores (FI-12..FI-15; D-01..D-05).
4. Filesystem/artifacts: MIXED — jail/firewall/caps HOLDS; user-file atomicity GAP (P5-02);
   `readBack` present-in-tree but UNPROVEN (P4-01 carries); artifact persist honesty HOLDS
   (FI-16..FI-19).
5. Provider: HOLDS — transient-only escalating retry + jitter, server-directed cap, cooldown
   terminal, header/total bounds, semaphore + preflight + metering, abort/resume discipline
   (FI-20..FI-22).
6. MCP/swarm/computer-use: HOLDS-by-management-plane — probe≠connect, 3-strike quarantine +
   boot-skip + one-directional re-enable, transient-only swarm retry, session-footgun withheld
   (FI-23..FI-25; single-false-success + freeze → P4-04/P4-01 carry).
7. Voice/WA-TG/calls: MIXED — WA/TG degradation truthful, call anti-resurrection exemplary,
   gateway heartbeat corrected-and-holding; voice `connected` without liveness GAP (P3-03 carries),
   TG-send receipt minor (P4-02), silent-DB data paths noted without health lie (FI-26..FI-29).
8. Terminal/scheduler/lifecycle: HOLDS exemplary — group-kill + owner-reap + caps + idle notice;
   atomic+quarantine scheduler; phased boot with detached-rejection routing + global deadline exit
   (FI-30..FI-32).

## Soak plan (planned + accounted, NOT executed — see `03` L-08)

- Minimum credible: 8 h smoke → 24 h day → 7 d long, hourly scripted load (50 turns, 20 parallel
  batches + 1 `edit_many`, 10 approval cycles, 5 relay drains, 3 WS flaps, conflicts/drops,
  compaction + resume, restart, 50 mount churns, terminal create/kill), 15-min samples (L-09
  template: listeners, swallow delta, DB/WAL bytes, table deltas, journal-vs-store, PTY/sockets,
  pending/queue/seq, error ring, heaps), fault slices per phase (kill -9, read-only, corrupt
  drop-ins, revoked-while-down, code replay, Unknown frame, replay overflow).
- Pass: zero loss / zero resurrection / zero phantoms; listeners ±2 of baseline; swallow/hour flat;
  DB sub-linear; no unproven `effect_unobserved`; injected drops repaired-or-quarantined loudly;
  heap <10%/day; shutdown clean; every induced failure truthful (toast + ring + recovery).
- Red lines (any one FAILS): loss unrepaired; resurrection; silent advance; listener +5/day/event;
  swallow context >100/hour; WAL >50 MB uncheckpointed; PTY/socket residue; corrupt OVERWRITTEN;
  secret in output; Unknown→Idle; Requesting→live; `connected` past HEARTBEAT+PONG death bound.

## Error-UX verdicts (bugfix.md 2.10 for this task)

- 16/18 TRUTHFUL (8 exemplary: X-01 settings load, X-03 picker, X-04 Telegram, X-05 WhatsApp, X-06
  knowledge strip, X-14 CodeWorkspace, plus spine toast/ring/drawer + X-02 save errors). Zero stale /
  zero optimistic / zero silent / zero misleading UX found in the sampled pass.
- 2 NOTEs carried (not new): X-17 banner direction omission (P3-02) + X-18 staleness rule
  unenforced (P3-04). Detection (not honesty) is the residual gap: voice wedge + stale-connected +
  single-false-success + TG receipt depth → P5-05 note.
- Perf-degraded UX TRUTHFUL everywhere a degraded state is KNOWN (chips + detail + retry actions).

## New blockers (P5-01..P5-06, report-only — 3.8 ranks)

- P5-01 (moderate, process): no global census + no soak evidence (warns-not-prevents; runbook+template
  provided). Extends F-09/CB-01.
- P5-02 (major): user-file non-atomic writes + size-only readBack + no concurrent-writer test.
  Durability asymmetry vs settings. Fix direction temp+rename + hash (3.9-only-if-policy).
- P5-03 (moderate): no per-channel IPC latency table + implicit versioning. Extends F-09.
- P5-04 (moderate): no retention/vacuum/backup budgets + ledger-growth unaccounted. Extends F-09.
- P5-05 (moderate): soak cannot DETECT the known wedge/stale/false-success classes (green soak would
  be uninformative there). Extends P3-03/P3-04/P4-04.
- P5-06 (hygiene, process): preservation pin drift (`+ edit_many` = expansion, not regression; 3.8
  triage must update the pin WITH new assertions, never by deleting expectations).

## Carry-forwards (explicit, nothing silently dropped)

- P3-01..P3-05 and P4-01..P4-06 unaffected — cross-referenced, not re-rowed. F-12 (TG relay repo)
  and P4-03 (knowledge-row read-back) carry via `02` D-05 + `01` C-12 soak items (no new rows).
- 3.6 inputs: unchanged scope (gateway projection + Unknown rule + banner direction X-17 + mapping
  table + transition proofs); this task adds no new call-path evidence (FI-28/FI-29 HOLDS as
  transport; truthfulness gaps stay P3-02/D-04).
- 3.7 inputs: `edit_many` + `ToolCard` now PRESENT in the working tree (probe-6 token satisfied —
  recorded, not verified); batched-edit adoption proof + card coverage still belong to 3.7.

## 3.10 caution (locked-test drift record — read before verifying)

- Exploration now 4/7 PASS (probes 1, 4, 5, 6) vs task-1 record 5/2: probe 4 passes on isolation
  BEHAVIOR, probe 6 passes on `edit_many` PRESENCE. Probes 2 (no `effectObserved` token in
  `Orchestrator.ts` — the gate lives in `ToolRegistry.ts` as `readBack` + `effect_unobserved`),
  3b (no `heartbeat` LITERAL in `channelHealth.ts` — the `ChannelLiveness` TYPE with
  `lastHeartbeatAt`/`lastMediaAt`/`reconnects`/`supervised` exists in `shared/types.ts`), 7 (no
  matrix/scorecard — by design until 3.8) still FAIL correctly.
- Preservation now 26/27 (was 27/27): the 1 failure is the FileTools pin missing `edit_many` —
  EXPANSION, not regression (P5-06). All byte-oracles PASS.
- Rule for 3.10: re-baseline against the ADOPTED tree; require end-to-end + failure-injection +
  preservation proof per probe (token presence ≠ proven — same hazard class as P3-01/P4-06).
  In particular: probe-6 passing on `ToolCard` EXISTENCE does not prove batch coverage; probe-1/5
  passing on `CallUiState` presence does not prove Unknown→re-fetch WIRING (A2 still unwired both
  ends per 3.3); the TREE `readBack` does not prove X-08 closed without `effect_unobserved` log
  evidence + committed tests.

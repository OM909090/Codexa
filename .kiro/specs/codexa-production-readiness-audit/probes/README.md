# Task 3.3 — Truthfulness, liveness, trust-boundary probes (read-only audit evidence)

Scope: bugfix.md 2.2, 2.3, 2.5, 2.6, 2.9, 2.10, 3.4. Design Fix §4 + state-graph
forbidden X-01/X-02/X-06/X-07 + IPC UI-trace §C.

Method: static reads + locked-test runs only. No production code written, no code
modified, no secrets collected (paths + tokens + test names only; all evidence
redacted). Safe hardening in this task: new `.md` under this `probes/` dir only.

Prior: Task 1 exploration 7/7 FAILED (documented), Task 2 preservation 27/27
PASSED, Task 3.1 inventory 28 features, Task 3.2 static mapping with artifacts in
`../mapping/` (README, 00-filled-system-maps, 01-dependency-graph, 02-state-graph
with S-02 CallUiState Android-only + forbidden INVALID, 03-event-graph, 04-ipc-graph
with UI-trace table, 05-verification-matrix-scaffold 30 rows,
06-drift-list D-01..D-12).

Locked-test status observed during this task (NOT modified):
- `src/__tests__/production-readiness-exploration.test.ts`: **5 failed / 2 passed**
  (was 7/7 FAILED at Task 1). Probes 1 (call truthfulness) and 5 (Android mapping)
  now PASS against the working tree; probes 2, 3, 4, 6, 7 still FAIL as expected.
  The shift is recorded as a finding (P3-01), not a repair — see `04-provenance.md`.
- `src/__tests__/production-readiness-preservation.test.ts`: **27/27 PASS** (holds).

Provenance note (applies to every file in this dir): the desktop `CallUiState`
type (`src/shared/callModel.ts`: `CallUiState`, `toCallUiState`,
`callUiStateRequiresRefetch`), the gateway truthfulness projection
(`CallGatewayServer.publicCall()` → `agentSpeaking`/`reconnecting`/`finished`/
`rawStatus`), the `ChannelLiveness` interface (`src/shared/types.ts`), the
telegram/WhatsApp `liveness` emit payloads, and `codexa-android/SNAPSHOT_MAPPING.md`
are all **untracked working-tree files** (not in HEAD). This task audits them as
observed evidence; it does not commit, adopt, or bless them. Whether they are
adopted, amended, or reverted is a 3.8/3.9 owner decision.

## Artifacts in this dir

| File | Content | Design anchor |
|------|---------|---------------|
| `00-call-truthfulness.md` | CallUiState trace: Requesting/Unknown/direction/audio-progress per surface, X-01/X-02/X-07 verdicts | Fix §4, bugfix 2.5, preserv 3.4 |
| `01-liveness.md` | CONNECTED-vs-HEALTHY per integration: heartbeat/reconnect/media-flow/supervision evidence | Fix §4, bugfix 2.6 |
| `02-ingestion-trust-boundary.md` | External-data ingestion review: fenced vs unfenced paths, UNSAFE flags | Fix §4, bugfix 2.9 |
| `03-ui-wired-test-correct.md` | UI EXISTS vs WIRED per surface; TEST EXISTS vs CORRECT gate sample | Fix §4, bugfix 2.2/2.3/2.10 |
| `04-provenance.md` | Provenance + baseline-shift record (untracked files, 5F/2P shift), preservation statement | Preserv 3.4/3.8 |
| `05-blockers.md` | New blocker candidates from this task (P3-xx), linked to matrix rows + evidence | Fix §9 input |

## Probe verdicts (one line each)

- Call truthfulness: Android render path HOLDS X-01/X-02/X-07 (Requesting distinct,
  Unknown→`refresh()`, direction-gated nav); desktop `CallUiState` type exists but
  has ZERO product consumers — truthfulness contract present, unwired (P3-02).
- Liveness: telegram + WhatsApp attach `ChannelLiveness` (heartbeat + media +
  reconnects + supervised flag); gateway WS has ping/pong sweep; MCP has quarantine
  breaker; provider has cooldown/semaphore/host-breaker. Voice emits health WITHOUT
  liveness payload; no consumer renders liveness freshness (SUSPECT-vs-HEALTHY rule
  unenforced in UI) — P3-03, P3-04.
- Ingestion: prompt assembly fenced (`frameUntrusted` for identity/plan/notes/skill/
  knowledge/memory/task-report); tool-result, web-content, MCP-output, and contact-
  message paths enter the prompt WITHOUT source-site fencing — P3-05 (report-only,
  needs 3.4 trace to confirm reachability before UNSAFE).
- UI-wired: 17 views + 37 hooks sampled; every surface traces to an IPC/domain path
  except desktop Requesting/Unknown states (no consumer) — no NEW UI-ONLY beyond
  F-01/F-06 already rowed.
- TEST-correct: 15 call tests + channel-health + redaction suites inject failure
  paths and assert real effects; gaming-pattern sweep surfaced candidates for 3.8
  triage, no gaming verdict claimed here.

New blockers: P3-01 (baseline shift record) .. P3-05 — see `05-blockers.md`.
No destructive changes. No secrets. Gates: exploration 5F/2P (shift recorded),
preservation 27/27 green.

Requirements: bugfix.md 2.2, 2.3, 2.5, 2.6, 2.9, 2.10, 3.4.

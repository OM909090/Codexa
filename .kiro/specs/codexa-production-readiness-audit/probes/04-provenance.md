# Task 3.3 provenance + baseline-shift record (read-only)

This file records WHAT was audited vs WHAT is committed, and a locked-test
baseline shift observed during this task. It changes no code, no tests, no gates.

## P1. Untracked working-tree files audited as evidence (not in HEAD)

The following files exist on disk but `git ls-files` does not list them
(verified 2026-10-11; `git status --short` shows `??`):

- `src/shared/callModel.ts` (desktop `CallUiState`, `toCallUiState`,
  `callUiStateRequiresRefetch`) — read at offsets 1/81/325/390-421.
- `src/main/calls/CallGatewayServer.ts` (truthfulness projection
  `publicCall()` + Unknown `rawStatus` echo, lines ~981-1028) — read at
  offsets 1/723/995/1085.
- `codexa-android/app/src/main/kotlin/ai/codexa/companion/data/repository/CallRepository.kt`
  (Unknown derivation, direction parse, `refresh()`) — read at offsets 1/230/350.
- `codexa-android/SNAPSHOT_MAPPING.md` (authoritative mapping table, §1-§6).
- Plus ~49 other untracked paths (call tests, Android tree, spec dir itself,
  scripts, docs) — full list via `git status --short | grep '^??'`.

Treatment in this task: all of the above are treated as **observed working-tree
evidence**, never as committed baseline. Findings that depend on them are marked
accordingly (P3-02 notes the contract is "present, unwired"). Whether they are
adopted, amended, or reverted is a 3.8 (scoring/report) + 3.9 (repair policy)
owner decision — this task makes no recommendation beyond recording the fact.

Tracked files relied on (in HEAD, stable): `src/main/core/channelHealth.ts`,
`src/shared/untrusted.ts`, `src/shared/types.ts` (ChannelHealth + ChannelLiveness),
`src/main/services/TelegramBridge.ts` / `WhatsAppBridge.ts` (liveness emits),
`src/main/voice/LiveVoiceEngine.ts` (health without liveness),
`src/renderer/main/views/*` + `hooks/*`, `src/main/agent/context/systemPrompt.ts`,
`src/main/live/narrator.ts`, Android `CallUiState.kt` + screens + navigation.

## P2. Locked-test baseline shift (recorded, not repaired)

- Task 1 record (tasks.meta.json): exploration 7/7 FAILED; preservation 27/27 PASSED.
- Observed in this task (two runs, `npx vitest run`, no modifications):
  - `production-readiness-exploration.test.ts`: **5 failed / 2 passed**.
    Probes 1 (call truthfulness) and 5 (Android mapping) PASS against the working
    tree because the untracked files above satisfy their token/artifact assertions
    (`CallUiState` + `Requesting` + `agentSpeaking` in `callModel.ts`;
    `agentSpeaking` + `Unknown` in gateway; `SNAPSHOT_MAPPING.md` exists).
    Probes 2, 3, 4, 6, 7 still FAIL as expected (verbatim counterexamples in run log).
  - `production-readiness-preservation.test.ts`: **27/27 PASS** (holds, both runs).
- Interpretation: the shift is fully explained by untracked working-tree additions,
  NOT by any change to the locked tests (untouched) or to tracked product code
  (no product file was modified by this task). Filed as P3-01 (record-only): 3.10
  must re-baseline against whatever tree the owner adopts, and must NOT read the
  two passing probes as "fixed" until end-to-end + failure + preservation proofs
  (3.4/3.5) confirm them.
- The exploration test's probe-1/probe-5 assertions are token-presence checks
  (type exists, field projected, artifact exists). They do NOT prove UI observation,
  re-fetch wiring, or transition correctness — which is exactly what this task's
  probes A1/A2 found unwired. Token presence ≠ truthfulness proven.

## P3. Preservation statement (3.4, 3.8)

- Zero product files modified; zero test files modified; zero gates altered.
- Zero optimism introduced: no render path altered, no snapshot invented, no
  assertion weakened, no secret collected (evidence = paths + field names + test
  names; synthetic-only where values appear).
- Already-truthful mappings (CallStatus machine, Kotlin parity, WA→health mapping,
  direction vocabulary, fence call sites, compensating boundaries) read but untouched.
- All new findings are report-only with scorecard/blocker pointers (see
  `05-blockers.md`); no repair applied, none recommended in this task.

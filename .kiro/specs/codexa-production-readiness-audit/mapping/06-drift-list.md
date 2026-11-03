# Task 3.2 — Doc / code / system-map drift list (read-only)

Recorded, not repaired (doc/map corrections are safe repairs for 3.9 with
verification; applied only with green gates). Preservation 3.6: already-matching
docs (CallStatus parity, FileTools batch docs) stay matching — untouched here.

| # | Doc / map | Code | Drift | Severity (candidate) |
|---|-----------|------|-------|----------------------|
| D-01 | Root `ARCHITECTURE.md` | Codexa Electron app | Doc describes a "Hive 100-agent" system — NOT this repo. Unowned edge (U-02). Matrix row 30 INCONSISTENT | CB-09 (doc-only fix or remove, owner decision) |
| D-02 | `docs/CODEXA_ARCHITECTURE.md` (2026-09-05) | Current tree | Stale counts: 131 vs 235 test files; 1508 tests vs current; 15 vs 17 repos; voice 24 vs ~25 modules; says ffmpeg timeline compiler (now Remotion engine+runtime); missing CallGatewayServer/ChannelHealthRegistry/stability spine (`tool:failed`, `channel:health`, `activity:changed`, `agent:comm`); empty-dir note may be stale | CB-09 (doc refresh, safe) |
| D-03 | (no desktop CallUiState doc) | `CallUiState.kt` (Android) | Authoritative UI-state contract exists ONLY on Android; desktop `callModel.ts` has no counterpart. System-map shells SM-27/SM-28 record gap (F-01). Matrix row 28 BROKEN | CB-05 (3.3/3.6) |
| D-04 | Gateway comments ("returns authoritative state") | `CallGatewayServer.ts` device projection | Projection omits `agentSpeaking`/`reconnecting`, no `Unknown` rule — comment claims more than projection delivers (F-01/F-05) | CB-05 (3.6) |
| D-05 | `ChannelHealth` doc ("live health… whether alive") | `shared/types.ts:1073` + `channelHealth.ts` | Type carries last-transition only; no heartbeat/media-flow/supervision — doc wording overclaims vs fields (F-03) | CB-04 (3.3) |
| D-06 | System-map shells (3.1) perf fields | All domains | Uniformly MISSING → F-09 (no budgets). Not a contradiction — recorded absence, deferred to 3.5 soak/budgets | CB-01 (3.5) |
| D-07 | Swarm/tool-policy comments | ApprovalService | Cross-check (swarm grants vs approval path) unrecorded → F-10. Absence, not contradiction | CB-07 (3.4) |
| D-08 | Viewer/sandbox expectations (artifacts, video docs) | `documents/*`, ArtifactPane | Sandbox cross-check unrecorded → F-10. Absence, not contradiction | CB-07 (3.3/3.4) |
| D-09 | Design Fix §3.4 ("schema, versioning, timeout, recovery per channel") | `shared/ipc.ts` + gateway | Versioning implicit (shared import, no version field); per-channel timeout table missing; gateway has TTL/heartbeat/replay but desktop IPC lacks per-channel table | CB-01 (3.5 budgets + 3.8 note) |
| D-10 | `docs/ANDROID_COMPANION_IMPL.md` (per index) vs gateway | `CallGatewayServer.ts` + Android tree | Currency unverified in 3.2 (file listed in docs/ but not diffed line-by-line). Explicit 3.6 input — do NOT assert match here | CB-05 (3.6 diff) |
| D-11 | `docs/CALLING_FILE_DICTIONARY.md` (per index) vs FileTools | `FileTools.ts` | Same: currency unverified, 3.4/3.7 input | CB-03 (3.7 diff) |
| D-12 | `drive-incoming.tmp.ts` (no doc, no owner) | `src/main/calls/` | Committed temp file, unreviewed content. Matrix row 29 DEAD. NOT deleted (repair policy) | CB-08 (owner decision, 3.8) |

## Already-matching (preserved, NOT drift — do not "fix")

- `CallModel.kt` header names `src/shared/callModel.ts`; CALL_STATUSES /
  CALL_END_REASONS mirror exactly; `fromWire` null-safe (preservation 3.6 oracle).
- FileTools descriptions name batching where batching ships (`read_file paths`).
- `SECRET_PATHS` pins `provider.apiKey`, `telegram.botToken`, `voice.cloud.token`.
- WhatsApp→health mapping; EventBus throw-isolation; reconcile-never-ACTIVE;
  registry order; single-emit; jail predicates. All pinned by preservation suite.

## Secret scan (scaffold phase)

- No secrets collected. Evidence redacted by construction (paths + tokens + test
  names only; synthetic secrets in preservation tests stay in temp dirs).
- Full audit-output secret scan + redaction verification belongs to 3.9
  (redactedVerifiedReaudited) — recorded here as pending, not claimed.

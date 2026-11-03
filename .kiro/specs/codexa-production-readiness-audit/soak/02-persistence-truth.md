# Task 3.5 — Persistence / durability truth table D-01..D-10 (read-only)

Requirement: bugfix.md 2.8 (data preserved across transitions/failures/long-run) + preservation
3.3 (already-correct round-trips stay byte-identical + backward compatible). Method: static +
test-evidence review. No live store touched; no migration executed; no user data written.
Verdicts: HOLDS (durable + truthful + tested) | BEST-EFFORT (accepted, recorded) | GAP (→ P5-xx).

## D-01 SQLite spine (`DatabaseService.ts`, HEAD)

- Durability: `journal_mode=WAL` (concurrent reads + durable-enough writes) + `foreign_keys=ON` +
  `busy_timeout=5000` (wait, not fail, on lock) + restrictive perms (dir 0700, db 0600, wal/shm 0600
  with `warnPerms` loud on failure, ENOENT-exempt).
- Corruption gate: `quick_check(1)` on EVERY open (bounded, ms). Fail → `quarantineCorruptFile()`
  renames main + `-wal`/`-shm` to `.corrupt-<stamp>` (rename-never-delete, ENOENT-tolerant) → fresh
  open or actionable throw. Environment failures DISTINGUISHED (lock / wrong-ABI → `npm run rebuild`,
  never "delete your DB").
- Migration safety: ALL DDL in ONE `db.transaction` (mid-migration crash rolls back, never
  half-schema). `hasCoreTables()` self-heal re-runs additive DDL when a table is missing even at
  current `user_version` (restored-backup / manual DROP no longer bricks the install). v0→v1 legacy
  drop runs exactly once; v2+ purely additive (`IF NOT EXISTS`) — upgrade NEVER wipes history.
- Tests: `database-ownership.test.ts`, `call-persistence.test.ts` (shipped-DDL round-trip),
  `studio-retirement-migration.test.ts` (id relabel, nothing deleted).
- Verdict: HOLDS — exemplary. Backward compatibility: SCHEMA_VERSION 34 additive; VACUUM_UPTO 17
  one-shot (no repeat rewrite on unrelated bumps).

## D-02 Session transcript (`SessionService.ts` + `SessionJournal`, HEAD)

- Dual-write order: journal append FIRST (crash-safe JSONL, durable regardless of SQLite) → store
  write → ONE retry (transient busy/lock) → `expectedPersisted` incremented ONLY on non-throw →
  `checkDivergence` O(1) tolerance-1 → `repairFromJournal` (re-drive missing suffix, duplicate-free
  for contiguous-tail loss) BEFORE any warning → `session.divergence` diagnostic at most once per
  session (no flood).
- Restore/delete/revert: `restoreActiveSessions` re-registers WITHOUT phantom `session:created`;
  auto-hydrates viewed timeline; delete is ATOMIC (`deleteSessionTxn`: messages + session + context
  rows in one transaction — comment records the old unsynchronised order that left ghost sessions);
  revert truncates authoritatively + clears journal + rebuilds timelines; FK-safe delete
  (`session:deleted` → cache-drop → fresh resolve).
- Tests: `session-divergence.test.ts` (dropping store → exactly one `session.divergence` naming
  writer+session+counts), `session-restore.test.ts` (Property 6 timeline hydration),
  `conversation-session.test.ts`, `prompt-history.test.ts`, `subagent-sessions.test.ts`.
- Verdict: HOLDS — exemplary. Preservation 3.3 transcript oracle green.

## D-03 Settings (`ConfigService.ts`, HEAD)

- Atomic: temp (`<file>.<pid>.tmp`, mode 0600 at creation — no broad-perm window) + `renameSync` +
  re-chmod 0600; failed write unlinks temp (no partial-secret accumulation) then throws.
- Corrupt: `backupCorrupt` (`.corrupt-<ts>`, 0600, best-effort with loud failure) + `recover()`
  per-section salvage (one bad section cannot wipe the rest) + secret-net (valid stored secret
  survives even if its section reset) + proto-pollution guard (`__proto__/constructor/prototype`
  skipped) + unreadable-non-ENOENT loud (not mistaken for fresh install).
- Secret safety: `enc:v1:` envelope (safeStorage) with `lockedSecrets` map (unreadable ciphertext
  restored verbatim, never `''`-overwritten); `dropEmptySecret` strips `''` AND `***` from patches
  (renderer redacted copy cannot destroy stored key); `blankSecret` sentinel preserves set-vs-unset
  distinction (fixed the always-false `hasToken` bug); boot migration envelopes plaintext + clears
  retired engine default (exact-string only).
- Tests: `config-recovery.test.ts`, `config-secret-encryption.test.ts`,
  `settings-secret-presence.test.ts`, `settings-preservation.test.ts`, preservation Config
  save→get→reload byte-identical oracle (seeded patches) — PASSES this task.
- Verdict: HOLDS — exemplary. Backward compatible: legacy plaintext auto-enveloped; retired default
  cleared without touching user lists.

## D-04 Scheduler / identity / ledger stores (HEAD)

- Scheduler (`SchedulerService.ts`): atomic temp+rename (comment records the truncation-loss it
  fixed); quarantine-corrupt (not-valid-JSON / non-array → `.corrupt-<ts>`, loud); unreadable → report
  + empty WITHOUT quarantine (rename would fail too; persist may still overwrite); `everyMs`
  validated (comment records the negative-interval infinite hang it fixed); wakes DURABLE + re-armed
  on boot; timer armed ONLY while wakes exist (no idle timer; sidesteps 24.8-day overflow).
  Tests `scheduler.test.ts` + `scheduler-data-safety.test.ts`. Verdict: HOLDS — exemplary.
- Identity (`IdentityService.ts`): `writeJson` temp+rename 0600 (mode at creation) + corrupt→backup
  + loud report (caller has no return to check). Verdict: HOLDS.
- Context ledger (`ContextLedger` + `ContextStateRepository`): best-effort try/catch-warn persist;
  hydrate falls back to last-good or re-derives; gauge never fatal. Episodes / working plan-notes:
  `report()` but-never-cascade. Verdict: BEST-EFFORT (accepted — meter-only / recall-degrading, never
  data-loss; recorded N-01/N-02 in 3.4, no new blocker; soak watches ledger-growth accounting F-09).

## D-05 Call / artifact / knowledge / message stores (HEAD)

- Calls: `call_devices` / `calls` (status denormalized in same step as event) / `call_events`
  (append-only, seq monotonic) / `call_transcripts` (`kind` separates said vs decided — summary never
  readable as approval). `transition()` single writer (event + column + bus, same object). Restart
  reconcile pessimistic (never ACTIVE). Tests `call-persistence.test.ts` (round-trip incl. nested
  purpose) + `call-audit-2.test.ts`. Verdict: HOLDS.
- Artifacts: `artifact:changed` AFTER atomic put (re-read sees new head); single adapter (no parallel
  path); scoped refresh. Tests `artifact-history.test.ts`, `render-dock.test.ts`. Verdict: HOLDS.
- Knowledge/episodes/messages: supersede trails (`_superseded`, `conflict_count` forward); tool trails
  in `messages.meta` + `repairToolPairs` on read; `MessageRepository` image rehydration. Tests
  `message-repository.test.ts`, `knowledge-evidence-migration.test.ts`, `document-service.test.ts`
  (whiteboard `.tldr` + DOCX create→read round-trip). Verdict: HOLDS for transcript-backed stores;
  knowledge/memory/identity ROW-level read-back absent → P4-03 carries (FC-06 class, no new row).
- Telegram relay state: NO dedicated repo (F-12 carries — U-04 unowned edge). WhatsApp has
  `WhatsAppRepository`; TG relay relies on transport + memory. Verdict: GAP-carry (F-12, 3.4 scope).

## D-06 User-file writes (FileTools / DocumentService — the asymmetry)

- `write_file` / `edit_file` / `edit_many`: `fs.writeFile` DIRECT (no temp+rename). Crash mid-write
  can leave a truncated user file — unlike settings/scheduler/identity which are all atomic. Working
  tree adds `readBack` (size / presence / per-edit presence) + `captureBeforeWrite` (generation
  snapshot for revert, best-effort + swallowed) + `edit_many` all-or-report (validate-all-first;
  per-file outcomes as rollback pointer; conflict-abort without `force`). These NARROW the gap
  (silent success → visible error; revert pointer exists) but do NOT make the write atomic, and
  `write_file.readBack` checks SIZE not bytes (foreign-bytes-same-size passes).
- Tests: `generation-revert.test.ts` + `generation-revert-safety.test.ts` (conflict-abort,
  no half-revert); `report-back-proof.test.ts` (working-tree readBack); preservation write→read-back
  →edit oracle PASSES.
- Verdict: GAP → P5-02 (durability asymmetry: the user's code files are less protected than the app's
  own settings; fix direction is temp+rename + hash check, owned by 3.9 only if policy allows —
  report-only here).

## D-07 Round-trip preservation battery (this task, read-only re-run)

- Preservation suite 27 tests: 26 PASS. Byte-identical holds confirmed for: Config save→get→reload
  (seeded healthy patches); Memory remember→recall per-scope no-crossover (seeded orderings); file
  write→read unicode+newlines; `ChannelHealthRegistry` snapshot order; single/batch read vs fs oracle;
  write→read-back→edit observable effects; Kotlin parity mirrors; jail predicates; redaction
  (logEvent + EnvScrubber + Config). The 1 failure is the FileTools metadata pin (`+ edit_many`) —
  a CONTRACT EXPANSION (batched edit landed), not a byte-regression. See P5-06.
- Verdict: PRESERVATION 3.3 HOLDS on every byte-oracle. No backward-compatibility break observed
  (additive schema, envelope-preserving secrets, legacy `ws:studio-` prefix resolution intact).

## D-08 Soak-persistence hooks (what the 8h–7d run must assert)

- DB growth: file size + freelist + WAL size sampled hourly (F-09 size/vacuum/backup budgets pending);
  `context_state` watermark monotonic (no re-compact loop); `usage_events` append-only (no update);
  `call_events` seq monotonic per call; journal-vs-store counts equal (tolerance-1) at every sample.
- Crash injection (temp-dir clones ONLY): kill -9 mid-turn / mid-write / mid-migration → restart →
  assert: journal re-drives tail; reconcile never ACTIVE; quarantine (not overwrite) on corrupt;
  locked secrets preserved (never `''`); no ghost sessions; no half-revert.
- Quota injection: read-only dir / full disk on temp clone → writes fail LOUD (`isError` + toast +
  `app:error`), never silent advance; pre-existing bytes intact.

## D-09 Backward-compatibility anchors (do not break)

- `user_version` additive-only (v2+); `IF NOT EXISTS` everywhere; VACUUM one-shot at 17.
- `enc:v1:` envelope read by old plaintext path (prefix check); `REDACTED` marker never persisted.
- `CallStatus`/`CALL_END_REASONS` mirror set-equality (parity test); `sessions` FK cascade;
  `conversation_sessions` mapping survives restart (no new-session-per-contact).
- Any 3.9 repair touching these must re-run the preservation battery + `database-ownership` +
  `config-recovery` + `settings-secret-presence` + `session-divergence` before claiming green.

## D-10 Verdict synthesis (bugfix.md 2.8 + 3.3 for persistence)

- Data-preserved: HOLDS for all system stores (DB/settings/scheduler/identity/transcript/calls/
  artifacts) with tests + quarantine/repair proofs. GAP for user-file atomicity (P5-02) and TG relay
  durability (F-12 carry) and knowledge-row read-back (P4-03 carry).
- State-truthful: HOLDS where a detector exists (divergence, transition guards, health mapping);
  GAP where detection is missing (voice wedge P3-03, UI staleness P3-04, embeddings drift P4-03).
- Recovers: HOLDS (journal self-heal, quarantine, retry-once, resume-from-memory, replay+cursor,
  atomic session delete, generation revert). Best-effort ledgers recorded, not findings.
- No-leaks: bounded everywhere EXCEPT the un-censused long-run accumulation → P5-01 (see `03`).

# Task 3.5 — Truthful error / degraded / empty / loading UX audit X-01..X-18 (read-only)

Requirement: bugfix.md 2.10 (truthful status + correct transitions + recovery actions; no
stale/optimistic/silent/misleading UX). Method: static render-path review of all 17 views + spine
components. No UX executed live; verdicts from code tokens (strings, branches, recovery handlers).
Verdicts: TRUTHFUL (status + transition + recovery all present) | NOTE (minor incompleteness,
report-only) | GAP (→ P5-xx). No surface changed by this task.

Global spine (all TRUTHFUL, HEAD): `reportError` → `app:error` → toast (type success/error/warning/
info, auto-dismiss 4 s, manual dismiss cancels timer, max 4 visible, `role=region aria-live=polite`)
+ `ErrorLogRegistry` ring 200 + `MetricsRegistry` counters + `ActivityPanel` Issues drawer (counts by
code, tool failures, channel drops, discarded top-5, last 20 errors with `suggestedAction`) +
`useDiagnostics` pull-on-`app:error` (coalesced 400 ms; `failed` flag renders "could not check",
never all-clear). `ErrorBoundary` (crash → message + Try-again + Reload-app, render throw persisted
via `logClientError`). `BootOverlay` curtain (anti-flash min 650 ms, anti-wedge max 10 s, restore
grace 550 ms — never traps on a wedged backend).

| ID | Surface / state | Status shown | Transition | Recovery action | Verdict |
|----|-----------------|--------------|------------|-----------------|---------|
| X-01 | Settings load: loading → failed | `Loading settings…` spinner, then SEPARATE failed branch (`Could not load settings.` + raw error, `role=alert`) — failed never renders as loading (comment records the forever-spinner it fixed) | loading→loaded / loading→failed(distinct) | Retry button (bumps `attempt`, re-runs effect; `alive` guard, unsub on retry) | TRUTHFUL — exemplary |
| X-02 | Settings save failure | No silent save: real reason toasted (`Couldn't save settings: <validation|keyring reason>`, not generic `Failed to save`) | edited→saving→savedAt / →error-toast | Re-edit + save; locked-secret path preserved (D-03) | TRUTHFUL |
| X-03 | Provider model picker: loading / empty / error / stale | NIM strip `loading Connecting…` / `ok Connected · N models` / `error <reason>` / `idle Add your API key`; empty list sets `No models returned — check Base URL and API key`; UNRELATED changes keep last non-empty list (transient empty never blanks picker); provider switch clears list immediately (stale models never linger → 404) | mount/focus/connection-change refetch + bounded self-heal 2/4/8/15 s (ref-counted, unmount-cancelled) | Manual Refresh (disabled while loading, spins); focus re-probe | TRUTHFUL — exemplary |
| X-04 | Telegram: disabled / no-token / live / degraded | `ConnectionChip`: disabled/no-token says WHY (never misleading `disconnected`); live health + detail (`polling conflict`); `retrying` spins; agent `running/error` chip beside it | de-duped `setHealth` (only real changes); failure→`degraded` with flip-back on recovery | Save/enable toggle (errors toasted `Save failed`); session restore per-row (failures toasted `Failed to open session`) | TRUTHFUL — exemplary |
| X-05 | WhatsApp: pairing / health / history / agent signal | `STATUS_META` per state (Disconnected/Connecting…/Scan-to-link); health chip independent of pairing (non-connected shown even while pairing reads Connected); history-load failure toasted DISTINCTLY (`Couldn't load …` ≠ `No messages yet`); agent error/stopped/working signal persistent on tab (not transient toast); unlink waits for bridge (`unlinking` state) + `window.confirm` with consequence text | pairing states honest; quarantine banner holds replies + explains + offers resume | Pair-code mint (bridge errors surfaced); unlink confirm; history retry; resume | TRUTHFUL — exemplary |
| X-06 | Knowledge: failing embedder / Qdrant / LightRAG | `KnowledgeHealthStrip` one-line pills: what each component is doing + when it retries + exact error on hover/expand (`role=status aria-live=polite`); previously invisible degradation now visible (comment-pinned) | 5 s poll while visible (+ immediate on `knowledge:changed`); visibility-gated (hidden tab costs nothing) | `Retry now` (clears every backoff, runs ingest, toast ok/fail; `retrying` disables + spins; never rejects) | TRUTHFUL — exemplary |
| X-07 | Chat send: bridge down / send fails / task running | `Backend bridge unavailable` (not silent); `Failed to send task` on reject; busy blocks re-prompt + Stop button surfaces | running/error/empty distinct (`isEmpty` → empty dock, not fake rows) | Stop running tasks (`Failed to stop` on reject); session restore per-row | TRUTHFUL |
| X-08 | Agent relay / subagent steer fails | `That subagent is no longer running — your message was not delivered.`; `Couldn't reach the subagent: <reason>`; clipboard fallback (`Copy failed` / `isn't available in this environment` warning, never silent) | sent→queued→responded/timeout/failed (records, not toasts-only) | Do-not-resend queued note; manual retry; copy fallback | TRUTHFUL |
| X-09 | Artifact export: empty / fails | `Nothing to export (the artifact is empty).` pre-check; `Export failed: <reason>` (service AND transport both caught) | ok→`Exported <path>` success toast + viewer reveal | Re-export; viewer shows failure, not phantom file | TRUTHFUL |
| X-10 | Terminal: start fails / idle-killed | In-PTY red `Failed to start terminal.` (visible where the user looks, not only a toast); idle close announces `terminal closed: idle timeout` over the bus | created→data→closed explicit | Recreate terminal; `Close one first` guidance at cap | TRUTHFUL |
| X-11 | Whiteboard / clip: oversize / corrupt / capture fails | `whiteboard image too large` / `document too large` BEFORE decode (40 MiB); `expected a PNG data URL` on shape fail; `Could not capture/crop the view.` / `Clip failed` | save→reveal-or-error (never corrupt-write: clamp bug fixed — `body()` verbatim + reachable guard) | Retry capture; drag-region guidance toast | TRUTHFUL |
| X-12 | Voice / dictation / benchmark fails | VoiceBenchmarkPanel per-run `failed` verdict + error text; dictation/interim guards (no-audio → no-op, never fake transcript); STT-degraded detail on engine path | idle→running→ok/failed per run | Re-run benchmark; engine fallback chain (TTS) | TRUTHFUL |
| X-13 | Episodes / agent-comm / dashboard fleet: empty | `No tasks recorded yet.` / `No agent-to-agent messages yet. When…` (teaches, not blank); outcome icons (Completed/step-limit/Cancelled/Error); relay status (Replied/Timed-out/Failed/Declined) with detail on hover; fleet uses real-id invariant (no fabricated rows; `ws:` placeholder synthesis noted S9b → 3.8 hygiene) | empty→populated on `done`/`error` (debounced refetch) | Manual refresh where offered; relay retry | TRUTHFUL (S9b NOTE carries, not new) |
| X-14 | CodeWorkspace: no project / empty folder / loading / dirty-close | `No project open` + Open-folder + Recents (never blank); `This folder is empty` distinct; `Loading editor…`/`Loading diff…` spinners; `Select a file to edit`; agent empty `Ask the agent…`; mount-race guard (second mount bails; exactly-one restore wins); dirty-close `confirmDiscardEdits()` BEFORE open/reopen; closed-file text cleared (cannot type into ghost) | loading→content / →empty (distinct); buffered tabs survive switches (disk-change re-check behind) | Open folder; recents; confirm-then-discard; new-code-chat resets meter honestly | TRUTHFUL — exemplary |
| X-15 | Diagnostics fetch fails while errors exist | `failed:true` → renders "could not check", data (if any) labelled OLD snapshot — never all-clear | seed→live (`app:error` re-pull, burst-coalesced) | `refresh()` manual | TRUTHFUL (contract in hook KDoc) |
| X-16 | Toast burst (retry storm: 50 failures in 10 s) | Max 4 visible (newest bottom); older kept + still auto-dismiss (never a wall); each has icon + message + dismiss + progress | push→auto-dismiss (4 s) / manual-dismiss (timer cancelled, no re-emit) | Dismiss; Issues drawer for the full ring | TRUTHFUL (backpressure by design) |
| X-17 | Desktop live-call banner (CallUiState surface) | History rows show direction (`Agent → you` / `You → agent`); live banner shows purpose + status + workspace but NOT direction; no Requesting/Unknown vocabulary on desktop (P3-02) | transport-wired (`callList` + `onCallState` patch/refresh-on-race) | Hang-up refreshes after `callEnd`; pair-code mint surfaces bridge errors | NOTE → P3-02 carries (direction omission on ONE surface; no confusion observed — single live call — but contract `always distinguished` unmet) |
| X-18 | Channel badges (CONNECTED-as-HEALTHY surface) | Sidebar dots + ActivityPanel chips + WA/TG chips render status+detail honestly (degraded shown degraded); BUT no surface reads `liveness.*` to downgrade stale `connected` → SUSPECT (P3-04 normative rule unenforced) | latest-`at`-wins (no regress on out-of-order push) | None for staleness (detection missing, not honesty) | NOTE → P3-04 carries (reporting honest; detection gap is the soak risk — 7-day wedge stays green) |

## UX synthesis (bugfix.md 2.10 verdict for this task)

- Exhaustive sampled pass: 16/18 TRUTHFUL (8 exemplary), 2 NOTEs carried (P3-02 banner direction,
  P3-04 staleness rule) — both pre-existing, both already rowed, neither new.
- No stale UX found (loading resolves; empty reads empty; failed reads failed with reason).
- No optimistic UX found (no fake progress/audio/rows; ContextGauge renders `—` on unknown window,
  never a fabricated %; `deriveActivity` suppresses idle/fabricated rows).
- No silent UX found (every sampled failure toasts AND/OR rings AND/OR persists to trace; `swallow`
  sites counted into diagnostics; `SILENT-OK` sites comment-justified with the recursion reason).
- No misleading UX found (disabled states say WHY; queued ≠ delivered; `***` never persisted;
  preview never claimed as persist; `supervised:false` stated plainly).
- Perf-degraded UX: TRUTHFUL everywhere a degraded state is KNOWN (chips + detail + retry). The gap
  is DETECTION (voice has no liveness to detect with; UI has no staleness rule) — P3-03/P3-04 carry.
- Remaining full-pass scope (all surfaced, none hidden): desktop Unknown→re-fetch wiring + banner
  direction (3.6), staleness downgrade rule (3.9-if-policy + UI), viewer sandbox cross-check (F-10).

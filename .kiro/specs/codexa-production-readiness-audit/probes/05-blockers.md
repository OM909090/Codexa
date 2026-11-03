# Task 3.3 new blocker candidates (P3-xx) — report-only, for 3.8 ranking

Policy: candidates only. No P0–P4 ranking here (3.8 owns ranking); no repairs
(3.9 owns policy-gated fixes). Each links to matrix row + evidence + impact.
Severity hints are advisory words (ship-stopper / major / moderate / minor /
hygiene), not ranks.

| ID | Title | Matrix row(s) | Evidence | Impact if unaddressed | Class hint |
|----|-------|---------------|----------|----------------------|------------|
| P3-01 | Locked exploration baseline shifted 7/7→5/2 by untracked tree additions (record-only) | Row 28 (android-connections), Row 30 (drift bundle) | `04-provenance.md` P2; vitest runs 15:15 (5F/2P, probes 1+5 pass); `git status --short` untracked list | 3.10 could misread token-presence passes as "fixed" and close the gap without end-to-end/failure/preservation proof | hygiene (process) |
| P3-02 | Desktop CallUiState contract present but unwired: zero consumers of `toCallUiState`/`callUiStateRequiresRefetch`; no Unknown observer calls `refresh()`; live banner omits direction | Row 27 (ui-surfaces, CB-02), Row 28 (CB-05) | `00-call-truthfulness.md` A1/A2/A3; grep: no product consumer of `toCallUiState`/`callUiStateRequiresRefetch`; `AppNavigation.kt` has no Unknown branch; `Settings.tsx` banner | Requesting/Unknown truthfulness exists as type, not behavior; Unknown recovery path unexercised; banner direction incompleteness | major (truthfulness gap, no live lie found) |
| P3-03 | Voice `connected` emitted without liveness payload (no heartbeat/media/supervision) — X-06 fires | Row 19 (voice, CB-04), Row 25 (ipc-event-bus, CB-04) | `01-liveness.md` B1 voice row; `LiveVoiceEngine.ts:190-193,252,269,332,397,426` (status+detail only) | Wedged-but-started engine keeps last `connected` in registry indefinitely; sticky-CONNECTED risk open on exactly one channel | major (liveness gap) |
| P3-04 | No UI surface consumes `ChannelLiveness` freshness — normative SUSPECT rule unenforced | Row 27 (ui-surfaces, CB-02), Row 25 (CB-04) | `01-liveness.md` B1 badges row; `ConnectionChip`, WA health chip, sidebar dots, ActivityPanel render status+detail only | Stale `connected` renders green; telegram/WhatsApp evidence attached but unread; the interface's HEALTHY-vs-SUSPECT distinction has no render path | moderate (detection gap; reporting is honest) |
| P3-05 | Explicit trust fence missing at source for tool-result / web-content / MCP-output / contact-message ingestion (report-only candidate class, NOT an UNSAFE verdict) | Row 26 (security, CB-07), Rows 7/8/21/22 (provider/MCP/WhatsApp/Telegram) | `02-ingestion-trust-boundary.md` C1 (I-3..I-6, I-8); grep: no product `frameUntrusted` call site for `web-page`/`web-search`/`mcp-tool`/`contact-message`/`file-content`/`command-output`/`document` | External bytes reach model context without the explicit DATA fence; posture rests on architectural containment (approval+jail) alone for these paths; needs 3.4 reachability trace before any UNSAFE verdict | moderate (defense-in-depth; compensating boundaries hold) |

Relationship to prior candidates: P3-02 extends F-01/CB-02/CB-05 (does not replace —
the type-absence finding is superseded as "type present, unwired" for the working
tree, while the committed-baseline F-01 stands until the owner adopts the tree);
P3-03/P3-04 extend F-03/CB-04; P3-05 extends CB-07; P3-01 is new process record.
No prior blocker closed by this task.

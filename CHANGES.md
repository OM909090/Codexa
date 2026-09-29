# CHANGES.md — Audit remediation log

This log records what was actually changed, why, which consumers were adapted,
and the verification evidence. It is **honest about scope**: it lists what is
done-and-verified, and — critically — what is **not** done and why, so no one
mistakes this for a finished production hardening of all 10 phases.

Verification harness available in this environment: `npm run typecheck`
(tsc, all of `src`), `npm test` (vitest), `npm run build` (electron-vite
production bundle), `npx eslint`. **Not** available: launching the Electron app,
audio hardware, live Telegram/WhatsApp accounts, an X display for desktop
control, or any visual/interaction QA.

Baseline at start: 57 tests. Now: **69 tests, all green.** Typecheck clean.
Production build succeeds.

---

## Phase 0 — Audit (complete)
`AUDIT_REPORT.md`: architecture map, per-channel flow traces, S1–S15
symptom→root-cause table (with CONFIRMED / PARTIAL / NEEDS-REPRODUCTION
verdicts), hardcoded-data inventory, silent-failure inventory, fix order.

Key correction to the brief's premise: the codebase was already substantially
hardened; several symptoms (S8/S9/S5/S10) were partly inaccurate and were
narrowed to their real residual gaps.

---

## Phase 1 — Foundations: observability + FE state sync (complete + verified)

### S4 — Frontend doesn't attach after restart (ROOT CAUSE FIXED)
- `SessionService.restoreActiveSessions()` (new) re-registers the most-recent
  persisted session per workspace as active via `ensure()` (hydrate + activate,
  no `session:created`), then republishes `session_status`. Wired as a
  `post-init` `sessions.restore` lifecycle hook, ordered before channel start.
- Files: `src/main/chat/SessionService.ts`, `src/main/contracts.ts`,
  `src/main/backend/createBackend.ts`.
- Impact checked: uses only existing, tested `ensure`/`latestForWorkspace`
  paths; read-only against the store; idempotent (won't clobber a voice/inbound
  session that opened first).
- Verified: `src/__tests__/session-restore.test.ts` (4 cases) — empty pre-restore,
  populated + latest-wins post-restore, idempotent, event-emitting, store-less no-op.

### S6 — Agent auto-stops with no cause shown (ROOT CAUSE FIXED)
- `useAgentStream` now carries `doneReason` into the timeline task; `MessageList`
  renders an abnormal-stop footer (max_steps / error / cancelled) with styling.
- Files: `src/renderer/main/hooks/useAgentStream.ts`,
  `src/renderer/main/components/MessageList.tsx` + `.css`.

### S5 (partial) — Failures invisible outside the active view (ADDRESSED)
- `useBackgroundActivity` now globally toasts agent `error` events and
  `max_steps` stops (skips end_turn / cancelled / error-done to avoid noise).

### Unified error contract — "fail loud" spine (complete + verified)
- `AppError` envelope (`src/shared/types.ts`), `app:error` bus event
  (`src/shared/events.ts`), IPC channel + `onAppError` (`src/shared/ipc.ts`,
  `src/preload/index.ts`), fanout (`src/main/core/RendererFanout.ts`).
- `src/main/core/ErrorReporter.ts` (new): `reportError()` — the single fail-loud
  primitive (logs with context + emits, never throws) + `toAppError` normalizer.
- Renderer consumer: `useBackgroundActivity` toasts `app:error` by severity.
- Adopted (Phase-1-owned): global `uncaughtException`/`unhandledRejection`
  (`src/main/index.ts`) and `LifecycleManager` boot-hook failures
  (`src/main/core/LifecycleManager.ts` + reporter wired in `createBackend`).
- Verified: `src/__tests__/error-contract.test.ts` (4 cases) — single-emit,
  Error + non-Error normalization, no-throw on bad subscriber.

---

## Phase 4/13 — Sub-agent DAG dependencies (partial: one confirmed gap fixed)

### S13 — `dependsOn` unreachable via the tool (FIXED)
- The scheduler already honored caller-supplied `id`/`dependsOn`, but
  `spawn_subagents`' schema + `normalizeSpecs` dropped them. Now exposed and
  parsed, so the parent can declare a real DAG (e.g. analyzer dependsOn mapper).
- Files: `src/main/agent/tools/builtin/SubAgentTools.ts`.
- Verified: `src/__tests__/subagent-dag.test.ts` (4 cases).
- Correction to audit: `subAgentTokenBudget` default is **4,000,000 (enforced)**,
  not 0/off — that part of S13 needs no change.

---

## Phase 3/6/8 — Fail-loud channel + tooling hardening (partial: silent paths closed)

Converted the confirmed silent-failure paths from audit §5 to the unified error
contract, and centralized the provider context window. Additive (no control-flow
removal); typecheck + tests + build green.

- **S2 (Telegram dropped reply):** `TelegramBridge.send` no longer log-drops a
  failed reply — retries each chunk 3× with backoff and, on final failure,
  reports `telegram.send_failed`. Remaining chunks still attempted.
- **S3 (WhatsApp):** inbound-turn watchdog reports `whatsapp.turn_timeout` AND
  sends the contact a graceful apology instead of silently dropping the message;
  mid-send socket drop reports `whatsapp.send_failed` (recoverable — queued).
- **S5/S8 (MCP):** a failed MCP connect now reports `mcp.connect_failed` with a
  suggested action, so missing tools aren't a silent gap.
- **S6/S9 (provider):** centralized the `128_000` fallback into
  `DEFAULT_CONTEXT_WINDOW` + `ProviderService.contextWindowFor(model)` (single
  source of truth for context fitting / future compaction).

---

## NOT DONE (and why) — the rest of Phases 2, 3, 4, 5, 6, 7, 8, 9

These were **not** completed. Doing them blind (without the running app, audio,
live channel accounts, an X display, design iteration, or the requested
reproduction logs) would violate the operating rules ("do not guess", "every fix
ships with verification", "preserve what works") and carry high regression risk.

- **Phase 2 (compaction from real model window):** needs live provider `/models`
  data + a running session to validate the threshold and the summarize→reseed
  flow. Not blind-safe.
- **Phase 3 (S1 voice latency, S2 telegram, S3 whatsapp):** require audio
  hardware, a live bot token, a paired WhatsApp account, and the S2 reproduction
  log that was requested and not provided. Latency profiling is meaningless
  without running the pipeline.
- **Phase 5 (settings UI rebuild):** adding the missing tabs (search/limits/
  whatsapp/swarm) + rebuilding the UI is a large surface needing visual QA.
- **Phase 6 (provider/model registry):** partially present already; centralizing
  it + removing hardcoded fallbacks needs live model data to verify.
- **Phase 7 (responsive layout + polish):** inherently visual; the app shell grid
  is already responsive, so the work is per-view CSS that needs the requested
  clipping repro + design iteration.
- **Phase 8 (desktop non-vision A11y):** needs an X session + a target app.
- **Phase 9 (full regression):** depends on all of the above running.

---

## Verdict
See the conversation summary. In short: the Phase-1 observability/state-sync
foundation and two confirmed root-cause gaps (S4, S6, S13-DAG) are fixed and
verified; the application is **not** 100% production-ready — the remaining phases
require runtime, hardware, live accounts, design iteration, and QA that a
headless environment cannot provide.

---
---

# ROUND 2 — Deep audit remediation (data safety, privacy isolation, SSRF, process env)

Separate pass from the Phase 0–1 work above. Independent audit missions were run
across the agent runtime, provider layer, IPC, persistence, knowledge graph,
revert, security, UI wiring, error handling and dead code; the findings that were
**verified against the code** are remediated below.

## Verification gates (all five, this round)

| Gate | Start of round | End of round |
|---|---|---|
| `npx tsc --noEmit` | 0 errors | **0 errors** |
| `npx vitest run` | 131 files / 1508 pass, 1 skip | **136 files / 1615 pass, 1 skip** |
| `npx eslint src/` | 1 error, 605 warnings | **0 errors**, 611 warnings |
| `npm run build` | succeeds | **succeeds** (2m34s) |

107 tests added. No test was weakened, skipped, or deleted to reach green.

**Warnings are NOT zero.** 611 remain (mostly `no-restricted-syntax` on
unbindable `catch {}` blocks and `consistent-type-imports`). `lint:strict` still
fails. That is unfinished work, not a passing grade.

---

## 1. Data loss on undo — `GenerationSnapshotService`

The revert/undo path could destroy user work.

- **Binary files were corrupted on restore.** Pre-images were read as utf8, so
  restoring a binary file wrote back mojibake. Pre-images are now stored base64
  when the bytes are not valid utf8 (`isUtf8`), making restore byte-exact.
- **Un-capturable files were DELETED.** A file whose pre-image could not be read
  was treated as "absent before", so undo removed it. `BeforeState` is now
  three-valued (`absent` | `captured` | `uncapturable`) and an uncapturable file
  is **refused, never deleted**.
- **`reverted` was set even on partial failure**, so a half-applied undo looked
  complete and could not be retried. It now flips only on full success, and
  `summary()` reports `incomplete`.
- **`conflicts` vs `refusals` split.** `force` exists to override a user's later
  edit (a conflict) — it must NOT be able to report success while silently
  skipping files it can never act on (a refusal). Refusals abort even under force.
- **Concurrent apply.** `apply()` now runs behind an active-run guard
  (`IChatService.isTaskActive`) plus a per-generation serialization set, so an
  undo cannot interleave with the generation still writing.
- **Unbounded growth.** `load()` sorts by mtime, keeps the newest 40, deletes the rest.

Rejected: debounced/coalesced persistence. A 250 ms window loses the undo record
on crash. Durability beats write amplification here.

Tests: `src/__tests__/generation-revert-safety.test.ts` (10).

## 2. Duplicated destructive tool effects on Stop — `ChatService`

`isSuperseded` was derived from `activeTaskByKey`, but `cancel()` clears that
map — so a plain user **Stop** looked like a supersede, the seal was skipped, and
destructive tool effects could run twice. Supersession is now an explicit
`superseded` Set, marked *before* cancel and awaited via `quiesce`.

Tests: `src/__tests__/chat-cancel-seal.test.ts` (6).

## 3. Knowledge-graph privacy — three leaks to the external WhatsApp surface

The existing gate was `ownerPrivate`, which is **not a containment boundary**:
session-title topics, the project node (summary/props carry its absolute path),
file nodes and url nodes are all written NON-private. A contact could
prompt-inject the agent into reading them.

- **Search** is now scope-gated in SQL (`KnowledgeRepository.scopeClause`, which
  fails CLOSED to `0` if a restriction is requested with an empty scope list).
  Owner lexical recall stays unrestricted on purpose — that is how conversation
  scopes like `code#<id>` are reachable at all.
- **Direct-id read** (`knowledge_neighbors` → `KnowledgeService.node`) bypassed
  that gate entirely, since `getNode` is `SELECT * … WHERE id = ?`. It now
  applies the same boundary, filters neighbors/edges so a visible node cannot be
  used as a hop into an invisible one, withholds provenance, and returns `null`
  indistinguishably for "absent" and "not visible" so existence cannot be probed.
  Fails CLOSED when an untrusted caller cannot resolve its workspace.
- **Privacy ratchet.** `reinforceNode`'s UPDATE never touched `owner_private`, so
  a WhatsApp contact first mirrored PUBLIC (no profile detail) stayed public
  after later enrichment with private detail — the natural-key match
  short-circuits to reinforce, so the private draft never reached an INSERT. Now
  `owner_private = MAX(owner_private, @ownerPrivate)`: privacy is monotonic and a
  public re-mirror can never downgrade it.
- **Fixed a leak introduced mid-fix**: giving an external surface the
  `whatsapp#` scope PREFIX would have let contact A read contact B's nodes. An
  external surface now gets EXACT scopes only (`[workspace, scope]`), matching
  `contextFor`. Caught by an existing test — left as-is deliberately.

Also: owner `about` (free-form self-description, routinely carrying health,
employer and financial context) was injected into **every** workspace's system
prompt while the memories block below it was carefully gated
(`IdentityService.contextFor`). Same boundary now applies to both. Name/callMe
still cross, so the agent can say who it works for.

Tests: `src/__tests__/knowledge-privacy-isolation.test.ts` (19).

## 4. Full-Access conflated two different policies

`isFullAccess` returned `true` unconditionally for `whatsapp`. Four consumers
(file, shell and search tools, `DocumentService`) each patched it back to `false`
with their own inline `ws === 'whatsapp' ? false : …` ternary. **Two did not**,
and so honoured Full-Access for a third party:

- `FileViewer` built view payloads **outside the workspace jail**.
- The `Orchestrator` repeat-tool-call **loop guard stopped hard-blocking**.

Root cause fixed at the source: `isFullAccess` now excludes hard-isolated
workspaces, so every present and future consumer is correct by default. The rule
has ONE definition (`isHardIsolatedWorkspace` in `src/shared/types.ts`) applied
at each enforcement point — the tool-level checks are retained as defense in
depth, because a tool must not have to trust an injected predicate
(`audit-regressions.test.ts` pins this).

Telegram keeps Full-Access: it is the owner's own channel (one authorized chat
id). WhatsApp is other people's messages, and the contact allowlist decides only
*who* may talk to the agent — not what their words may then do.

## 5. SSRF — IPv6 spelling bypasses (18 confirmed live vectors)

`SafeFetch.isPrivateV6` compared **string prefixes**. IPv6 has many spellings of
the same address, so it let through — verified by replaying the old function:

```
0:0:0:0:0:0:0:1   ::0:1   0::1   ::ffff:7f00:1   ::7f00:1      (loopback)
::ffff:a9fe:a9fe  ::a9fe:a9fe  64:ff9b::a9fe:a9fe  2002:a9fe:a9fe::
                                          (169.254.169.254 — CLOUD METADATA)
::ffff:a00:5  ::ffff:c0a8:101  ::ffff:ac10:1  64:ff9b::c0a8:101  (private v4)
febf::1  fea0::1                        (fe80::/10 is fe80–febf, not "fe80")
100::1                                                    (discard prefix)
```

Reaching the metadata endpoint on a cloud host serves instance credentials.

Replaced with a real parser: full 8-group expansion, then numeric range tests,
covering IPv4-mapped, IPv4-compatible, NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`)
and Teredo (`2001::/32`, one's-complement client address). Unparseable input
fails closed. `isPrivateAddress` is now exported so secondary guards share the
one rule — `provider/image.ts isBlockedImageHost` had its own weaker IPv6 branch
with the identical bug and now delegates.

Tests: `src/__tests__/ssrf-ipv6-decoding.test.ts` (41), including that genuinely
public addresses still resolve, so this is isolation and not a blanket deny.

## 6. Unguarded network path — `video/download.ts`

`tryImageDownload` made three bare `fetch` calls with `redirect: 'follow'` and
**no SSRF guard at all** — a general-purpose "read any URL the agent names and
write the bytes to a file the agent can then read" primitive. `redirect: 'follow'`
also meant a public URL could 302 to a private one, so a hostname check alone
would not have held.

Now routed through `safeFetchBinary`, which validates every hop, pins the socket
to the checked address (defeating DNS rebinding), caps the body and bounds time.
A truncated body is refused rather than written as a silently corrupt image. An
SSRF refusal is reported as *handled* so the URL is not then passed to yt-dlp.

`SafeFetchBinaryResult` gained a lower-cased `headers` map so callers can
implement correct HTTP behaviour (`Retry-After`, `Content-Length`) **without
reaching for a bare `fetch`** to get at the live Response — which is exactly how
an unguarded path gets reintroduced. `Retry-After` handling was preserved.

`downloadEnv()` spread raw `process.env` into yt-dlp — a third-party binary
invoked with an agent-supplied URL. Now uses `scrubSecretEnv()`, matching every
other non-interactive spawn in the app (ShellTools, McpService, voice runtime,
WakeWordEngine); this was the only one that missed it.

## 7. MCP child-process environment

The argv surface was already well defended (allow-listed launcher names, no
absolute/relative command paths, no shell metacharacters, no eval/debugger
flags). The **env** surface had gaps that make all of that moot:

- **`PATH`** decides which binary the allow-listed *name* `npx` resolves to, so
  `PATH=/tmp/evil` yields arbitrary code with no argv check tripping. Not
  blanket-denied (real configs add Homebrew / version-manager bin dirs) —
  each entry is validated: must be absolute *on either platform*, no
  world-writable scratch dirs (`/tmp`, `/var/tmp`, `/dev/shm`, Windows
  `AppData\Local\Temp`), no empty entry (POSIX resolves it as `.`), normalized
  first so `/usr/bin/../../tmp` is judged as the `/tmp` it resolves to.
- Added: `NODE_TLS_REJECT_UNAUTHORIZED` (silently disables cert verification),
  `PYTHONUSERBASE`/`PYTHONPLATLIBDIR` (auto-imported `sitecustomize.py` —
  PYTHONPATH by another name), `NODE_ICU_DATA`, `RUBYOPT`/`RUBYLIB`,
  `PERL5OPT`/`PERL5LIB`, `GEM_PATH`/`GEM_HOME`, the four TLS-trust-store
  variables, `PATHEXT`, `COMSPEC`.

Two implementation bugs were caught by the new tests and fixed before landing: a
naive `/[;:]/` split tore `C:\Windows` into `C` + `\Windows` (so every Windows
PATH would be refused), and `path.isAbsolute` is platform-bound, so a Windows
path is judged "relative" on Linux — wrong for a portable config file.

Tests: `src/__tests__/mcp-env-hardening.test.ts` (31), including that ordinary
config variables and normal Windows PATHs still pass.

---

## Findings investigated and judged NOT REAL

Recorded so they are not "fixed" later by someone trusting the audit list.

- **`terminal:create` cwd is not path-validated.** Not a vulnerability. The
  terminal is a full interactive shell for the owner by design; `cd` works, so
  restricting the initial directory is theater and would break "open a terminal
  in this project".
- **`TerminalService` spawns with unscrubbed `process.env`.** Not a leak. Verified
  the app never assigns secrets into `process.env` (only read sites exist), so
  this is the owner's own environment — which is what they would get from any
  terminal, and scrubbing it would break `gh`, `aws`, etc.
- **`isFullAccess` disables the approval gate for whatsapp.** Inaccurate as to
  mechanism: `ApprovalService.request` returns early on
  `uiDriven = workspace === 'assistant' || 'code'`, before `isFullAccess` is ever
  consulted. Destructive tools on whatsapp running unprompted is a deliberate
  design decision (there is no owner at a modal on that surface), mitigated by
  the filesystem jail. Left as designed; flagged for a product decision, not
  patched silently.
- **`McpCommandValidator` allows absolute-path arguments** (`node /tmp/evil.js`).
  Real. Was deferred here pending an answer to "is MCP config owner-only-
  writable?" — **that question is now answered and the defect is FIXED**; see
  §21 at the end of this document.

## Known-unfinished (explicitly not done)

- `lint:strict` still fails; 611 warnings remain.
- Audit missions 16–20 (performance, messaging bridges, context assembly) were
  never dispatched.
- Provider layer: mid-stream `{"error":…}` in the OpenAI SSE reader is still not
  inspected, so a failed stream can be reported as a successful turn; the gateway
  still has header-only timeouts with no body/idle deadline.
- Persistence: `kg_nodes_fts` is created but never backfilled, and `search()`
  returns `[]` on an empty FTS instead of falling back to LIKE — knowledge search
  is silently dead on upgraded installs.
- UI: `ConfigService.redacted()` blanks the Telegram token, so
  `TelegramView` `hasToken` is permanently false and the whole `channel:health`
  chip is dead code; `ControlRoomView` renders reassuring empty states and zeroed
  counters on load failure instead of an error state.
- `SchedulerService` catches a load failure, returns `[]`, then persists over the
  user's saved schedule — total silent loss.
- No Electron runtime, audio hardware, live Telegram/WhatsApp account, or display
  was available, so nothing here has been exercised interactively.

---

## Round 2, continued — silent failures and dead UI

Gates after this batch: typecheck 0 errors · **139 files / 1650 tests pass**,
1 skipped · eslint **0 errors** (610 warnings) · build succeeds.

### 8. Scheduler could permanently destroy the user's reminders

`createFileSchedulerStore.load()` was `catch { return [] }`, and the service
persists its in-memory list on the next mutation — so one unreadable or truncated
file turned into the **permanent loss of every scheduled wake**, reported nowhere.

A file that cannot be understood is now **quarantined** (renamed to
`<file>.corrupt-<timestamp>`) *before* `[]` is returned, so the original bytes
survive on disk and the following save cannot reach them. Distinct cases are
handled distinctly: absent → `[]` (fresh install); unreadable → reported, no
quarantine (a rename would likely fail too, and unreadable ≠ corrupt); invalid
JSON or non-array → quarantined; a readable array with some malformed rows → keep
the valid ones and **log the dropped count** (previously silent, so a schema
change could discard every wake and look like success).

Tests: `scheduler-data-safety.test.ts` (11), including the exact loss sequence
(load → `[]` → save) and that a second failure does not overwrite the first
quarantine.

### 9. Knowledge search silently dead on upgraded installs

Two halves compounding:

- `kg_nodes_fts` is created with `CREATE VIRTUAL TABLE IF NOT EXISTS`, and only
  `insertNode`/`reinforceNode` ever write index rows — so on an install that
  already had knowledge, the index was created **empty and never populated**.
- `search()` had `else if (ids.length === 0 && ftsAvailable) { rows = [] }`, so an
  empty index returned zero results for every query and **never fell back to LIKE**.

Together: knowledge search returned nothing, forever, with no error — a
capability both the UI and the agent's tool description claim.

Fixed with a lazy one-time backfill (`ensureFtsPopulated`, on first search rather
than in the constructor so it never lands on the boot path, in one transaction so
there is no half-built index) plus an `ftsHasRows()` guard on the short-circuit,
so a *populated* index that matches nothing still returns `[]` (no LIKE noise)
while a *dead* index falls back.

**Honest scope:** verified read-only against the real database on this machine —
3197 live nodes / 3228 FTS rows, i.e. the index **is** populated here, so this
was not a live outage on this install. The fix is correct defensive work for
upgraded installs; it is a no-op on a healthy one. Not unit-testable under vitest
(better-sqlite3 is built against the Electron ABI).

### 10. Provider stream reported failures as success

`parseOpenAIStream` read only `choices[0].delta` and `usage`. It never inspected:

- **`error` on a data frame.** An OpenAI-compatible gateway that loses its
  upstream *after* committing a 200 reports it this way, then closes — often with
  no `[DONE]`. The loop fell out of the bottom and yielded `stop`, so the
  orchestrator saw a clean `end_turn`: the failure vanished and whatever partial
  text had streamed was presented as the finished answer. The Anthropic reader in
  the same folder has always handled `case 'error'` — this was an asymmetry
  between two paths to the same model, not a missing concept.
- **`finish_reason`.** `length` (cut off at the token ceiling, mid-sentence) and
  `content_filter` (suppressed) both ended in an unqualified `stop`,
  indistinguishable from a complete reply.

Now: an error frame yields `{type:'error'}` and **returns** (terminal, no `stop`);
an abnormal finish reason yields a plain-language `notice` before `stop`.
`ChatCompletionChunk` gained the `error` field it was missing.

**Execution path proven end to end** rather than assumed:
`parseOpenAIStream` → `ProviderService` → `Orchestrator case 'notice'` (emits
`level:'warn'`) → `useAgentStream` (`'notice'` is in the `CREATOR` set, so it can
create the task row) → `MessageList` → `NoticeRow` (`.cdx-notice.warn`). The
error path reaches `Orchestrator case 'error'`, which sets `errored` and drives
the fail-loud spine.

Tests: `provider-stream-honesty.test.ts` (12), including that the normal endings
stay silent so no noise is added to successful turns.

### 11. Secret redaction made three pieces of UI permanently dead

`ConfigService.redacted()` blanked secrets to `''`, which destroyed the
distinction between "set but hidden" and "not set". The renderer never needs the
value — it does need presence:

- `TelegramView`: `hasToken = Boolean(settings.telegram.botToken)` was **always
  false**, so `inactive = !enabled || !hasToken` was **always true**. The page
  reported the bridge as not running *even while it was connected*, and the
  `channel:health` chip beside it was unreachable dead code.
- Settings API-key and bot-token fields could never show `'•••••••• (saved)'`, so
  a user had no way to tell a stored key from an empty one.

`redacted()` now writes the fixed `REDACTED = '***'` marker — a constant that
already existed in `src/shared/settings.ts` **unused**, which is strong evidence
this was the original intent. Made safe by `dropEmptySecret` now stripping the
marker as well as `''`, so a settings round-trip can never persist `'***'` over a
real key. One shared `isSecretSet()` helper replaces the three inline truthiness
tests.

Tests: `settings-secret-presence.test.ts` (12), including saving a **whole
redacted settings object** back (every secret leaf arriving as the marker at
once) and asserting the stored keys survive, plus that a genuine rotation still
applies. The one existing test that pinned `''` was updated to assert the real
*guarantee* — the true value never leaves the main process, checked across the
whole serialized payload — which is stronger than the placeholder it replaced.

---

### Additional findings judged NOT REAL this batch

- **`TerminalService` env / cwd** — see the earlier section. Confirmed by grep
  that the app never assigns into `process.env` (only read sites exist), so there
  is nothing extra to leak into an owner-driven interactive shell.
- **`McpCommandValidator` allows absolute command paths** — it does not; absolute
  and relative command paths are both rejected. The audit note was wrong about
  the command; it is only *arguments* that may be absolute, which is intentional.

### Still unfinished after this batch

`lint:strict` fails (610 warnings). Audit missions 16–20 never dispatched.
Gateway still has header-only timeouts with no body/idle deadline.
`ControlRoomView` still renders reassuring empty states and zeroed counters on
load failure. Settings sliders still commit per-tick (up to ~64 saves and 64
`/models` fetches per drag). `useKnowledge.reindex` still swallows its error so
the failure toast is unreachable. `useFileTabs.close()` is still local-only.
WhatsApp connect failure still shows a permanent "Connecting…". No Electron
runtime, audio hardware, live account, or display was available, so none of the
UI work here has been exercised interactively.

---

## Round 2, batch 3 — UI honesty

Gates: typecheck 0 errors · 139 files / 1650 tests pass, 1 skipped · eslint
**0 errors** (610 warnings) · build succeeds.

These are all the same defect in different clothes: **the UI reported a state it
had not verified.** For an app a non-technical user is meant to trust, a confident
wrong answer is worse than an error message.

### 12. Reindex always claimed success

`KnowledgeView.onReindex` was
`reindex().then(→ 'Knowledge graph reindexed').catch(→ 'Reindex failed')`, but
`useKnowledge.reindex` swallowed its error and resolved `undefined` either way —
so the `.catch` was **unreachable** and a failed reindex still showed the green
success toast. `reindex()` now resolves a boolean (still never rejects, so no
caller needs an unhandled-rejection guard), and "no bridge" counts as failure
rather than silent success.

### 13. Settings showed a spinner forever when it could not load

`useSettings` caught a load failure with `setLoading(false)` and left `settings`
null. The view renders `if (loading || !settings) return <spinner "Loading
settings…" />` — so a failed load showed that spinner **indefinitely**, with no
message and nothing to click. Indistinguishable from a slow load.

Added an `error` state and a `retry()`; the view now renders a distinct
`role="alert"` panel with the reason and a Retry button. A missing preload bridge
is reported as its own explainable condition instead of "still loading".

### 14. One slider drag = up to 65 disk writes and 65 HTTP requests

Two independent causes, both fixed:

- The provider sliders wired `onChange` straight to `commit()`. A range input
  emits `change` on every step, and "max output tokens" is `0–65536 step 1024` —
  65 positions, so one drag wrote settings 65 times and broadcast
  `settings:changed` 65 times.
- The `onSettingsChanged` listener called `loadModels()` **unconditionally**, so
  every one of those saves also fired a `/models` HTTP request — for a value that
  has nothing to do with the model list.

Now: a module-scope `useSliderDraft` keeps the thumb and its label live locally
and saves **once**, on pointer-up / key-up / blur (dragging back to the original
value saves nothing at all); and the model refetch compares a connection
signature (`provider.type` + `baseURL` + *whether* a key is set, via
`isSecretSet` — never the value) so it fires only when the answer could differ.

The hook is declared at module scope and called unconditionally before the
loading/error early returns — calling it inside the tab-conditional JSX, where the
sliders live, would have been a rules-of-hooks violation.

### 15. Control Room presented "we could not check" as "all clear"

Its three loaders each ended in `.catch(swallow(...))`, leaving state at its
initial `[]` / `[]` / `null`. A total backend failure therefore rendered:
"No issues reported by any agent yet", an empty relay graph, "No usage recorded
yet", and green zeroes in the overview strip. On the one page whose entire purpose
is telling the user whether things are healthy, that is the worst available
failure mode. A `0` there is a strong claim, and it was being made from a state a
swallowed error had never overwritten.

`useControlRoom` now tracks per-source `failed` flags plus `loading` (each source
independent, so one broken getter does not implicate the others; "no bridge" marks
all three failed rather than returning silently). Each panel renders a distinct
warn-coloured `role="alert"` — "Could not load X. This is not an all-clear" — and
the overview shows `—` in a neutral tone instead of a green zero. `loading` gets
its own placeholder so empty never means "nothing yet" while a fetch is in flight.

---

## Totals for round 2

| Gate | Before | After |
|---|---|---|
| `tsc --noEmit` | 0 errors | 0 errors |
| `vitest run` | 131 files / 1508 pass | **139 files / 1650 pass**, 1 skipped |
| `eslint src/` | **1 error**, 605 warnings | **0 errors**, 610 warnings |
| `npm run build` | succeeds | succeeds |

142 tests added across 8 new files. No test weakened, skipped or deleted; the two
existing tests that changed were changed to assert a *stronger* property than the
implementation detail they had pinned, and both are called out above.

15 defects fixed at root cause. 4 audit findings investigated and recorded as
**not real** rather than "fixed". 2 findings deliberately **not** patched because
they need a product decision, and are named so.

**This is not a finished production hardening.** `lint:strict` still fails,
missions 16–20 were never dispatched, and the outstanding list at the end of each
section above is real. Nothing in any batch has been exercised interactively:
this environment has no Electron runtime, no display, no audio hardware, and no
live Telegram or WhatsApp account.

---

## Round 2, batch 4 — tool workspace restrictions were not enforced

Gates: typecheck 0 errors · **142 files / 1693 tests pass**, 1 skipped · eslint
**0 errors** · build succeeds.

### 16. `Tool.workspaces` filtered the model's tool LIST but authorized nothing

Every `Tool` declares `workspaces: WorkspaceId[] | 'all'`. That array was read in
exactly one place — `ToolRegistry.listFor`, which builds the tool list handed to
the model — and **`execute()` did not take a workspace at all**. It checked only
registry membership:

```ts
async execute(name, input, signal) {
  const tool = this.tools.get(name)
  if (!tool) return { text: `Unknown tool: ${name}`, isError: true }
  // …straight to dispatch
```

So the array decided what the model was **told about**, never what it was
**allowed to run**. Any `tool_call` naming a registered tool executed, from any
surface. `visibleIn`'s own comment asserted the opposite — that `computer_use_*`
and the browser tools omitting `'whatsapp'` from their `workspaces` is what stops
"an external contact driving the owner's screen". Visibility is not enforcement:
a model only has to emit the name, which a prompt-injected WhatsApp message can
supply verbatim and a hallucinating model produces by accident.

`execute` now applies the same `visibleIn` predicate as an authorization check,
reading the orchestrator-injected `__workspace`, **validated** against
`WORKSPACE_IDS` rather than trusted. An absent or unrecognized value refuses a
workspace-restricted tool, so it fails CLOSED; `'all'` tools are unaffected.

Sound because the channel cannot be forged: both real callers
(`Orchestrator.execCall` and the swarm's `AgentRunner`) strip **every**
model-supplied `__` key before injecting their own — verified by reading both
sources, and now pinned by a test that asserts the stripping still exists next to
the check that depends on it.

Tests: `tool-authorization.test.ts` (12). **Verified against the pre-fix code** by
removing the new block and re-running: 6 of the 12 fail, including "a tool hidden
from a workspace also cannot be executed there" — a direct demonstration that
`listFor` and `execute` disagreed. All 12 pass with the block restored.

Three tests in `system-hardening.test.ts` were updated to pass
`{ __workspace: 'assistant' }` — their tools already declared
`workspaces: ['assistant']`, so the harness was simply not mirroring what the real
orchestrator injects. They still assert exactly what they did before (timeout,
exception handling, `longRunning` opt-out).

### Note on two flaky tests (not a regression, not fixed)

During this batch, `context-token-verification.test.ts` (4 cases) and
`knowledge-tools.test.ts` (2 cases) failed in one full-suite run and passed in
every other run, and pass consistently in isolation. `vitest.config.ts` already
documents `context-token-verification` as CPU-heavy and timing-sensitive under
parallel contention, which is consistent with what was observed. They are **not**
caused by the changes in this batch and are **not** fixed — recorded here so the
flakiness is known rather than rediscovered as a regression.

---

## Round 2 final totals

| Gate | Session start | Now |
|---|---|---|
| `tsc --noEmit` | 0 errors | 0 errors |
| `vitest run` | 131 files / 1508 pass | **142 files / 1693 pass**, 1 skipped |
| `eslint src/` | **1 error**, 605 warnings | **0 errors**, 610 warnings |
| `npm run build` | succeeds | succeeds |

**16 defects fixed at root cause**, 185 tests added across 9 new files.
4 audit findings investigated and recorded as **not real**. 2 findings
deliberately not patched because they need a product decision. 1 pre-existing
test flake documented rather than papered over.

No test was weakened, skipped or deleted. Three test changes are individually
justified above: two assert a *stronger* property than the implementation detail
they had pinned, and one supplies a parameter the harness had been omitting.

**Still not a finished production hardening.** `lint:strict` fails (610 warnings).
Audit missions 16–20 were never dispatched. The gateway still has header-only
timeouts with no body/idle deadline, so a hung stream can hold a semaphore permit.
`useFileTabs.close()` is still local-only, and a WhatsApp connect failure still
shows a permanent "Connecting…". Nothing in any batch has been exercised
interactively: no Electron runtime, display, audio hardware, or live account is
available here.

---

## Round 2, batch 5 — a stalled stream could freeze the app

Gates: typecheck 0 errors · **143 files / 1696 tests pass**, 1 skipped · eslint
**0 errors** · build succeeds.

### 17. The provider response BODY had no deadline at all

`ProviderGateway.fetchChat` bounds only header acquisition
(time-to-first-byte), and its comment says so deliberately — "so the deadline
never truncates a long body stream". That reasoning is right, but it left the body
**completely unbounded**: a provider or proxy that sent headers and then stalled
produced a turn that hung forever with no text and no error.

Worse than a stuck turn: `ProviderSemaphore` caps global provider concurrency and
releases a permit only on completion or abort, so each stall permanently consumed
one. At the default of 6, six stalls freeze every subsequent request — the app
looks broken with nothing in the log to say why.

Fixed with an **idle** deadline in the byte reader (`readChunks`), not a total
one: every chunk resets the clock, so the long-generation guarantee the gateway
comment protects is preserved, and only a stream that has genuinely stopped
producing is cut. The throw propagates to the existing catch, which turns it into
a visible `{type:'error'}`, and the reader's `finally` cancels it — tearing down
the socket and releasing the permit.

Tests: `provider-stream-idle.test.ts` (3), using fake timers so they assert real
behaviour without waiting 90s. **Verified against the pre-fix code** by removing
the deadline: 2 of the 3 hang and are killed by the 30s test timeout — direct
evidence the body was unbounded. All 3 pass in 22ms with it. One test specifically
pins that a stream with 60s gaps and 180s total elapsed is *not* cut, so the fix
cannot regress into the total-deadline behaviour the gateway comment warns about.

### 18. Contact pause / quarantine could be cleared by an unrelated upsert

`whatsapp_contacts` upsert wrote `paused = excluded.paused` and
`quarantined = excluded.quarantined`, and the binding was `c.paused ? 1 : 0` — so a
caller that simply did not know the flag **cleared** it.

**Honest scope: this is not a live bug.** `WhatsAppBridge` rehydrates its
`paused`/`quarantined` sets from the database at startup (lines ~394-398, with a
comment explaining exactly why), and every one of the eight `persistContact` call
sites either spreads the existing contact or reads the live set. Verified by
reading all of them. The audit finding claimed active data loss; that claim is
wrong.

What is real is the fragility: correctness depends on every present and future
caller remembering to populate two columns that hold **user decisions** and that
nothing upstream can reconstruct — WhatsApp's roster data has no such concept. So
the invariant is now enforced in SQL with `COALESCE`, the same pattern
`SessionRepository` already documents for `platform`/`parent_session_id`, and
`undefined` binds NULL instead of 0. An explicit `false` still binds 0, so
`setPaused(jid, false)` continues to un-pause (COALESCE only skips NULL).

---

## Round 2 running totals

**18 defects fixed at root cause** · 200 tests added across 11 new files ·
143 files / 1696 tests pass · 0 typecheck errors · 0 lint errors · build succeeds.

5 audit findings investigated and recorded as **not real** (the two above plus the
terminal env/cwd pair and the MCP absolute-command claim). 2 findings deliberately
not patched pending a product decision. 1 pre-existing test flake documented.

Four fixes were verified by **reverting them and re-running** to confirm the tests
actually detect the defect: the IPv6 SSRF decoder (18 of 18 addresses passed the
old check), tool authorization (6 of 12 tests fail without it), and the stream
idle deadline (2 of 3 hang without it).

**Still outstanding:** `lint:strict` (610 warnings); audit missions 16-20 never
dispatched; `useFileTabs.close()` local-only so closed tabs reopen; WhatsApp
connect failure shows a permanent "Connecting…"; an empty model turn still reports
`done{end_turn}` as success; `max_steps` truncation emits no notice; tool approval
has no timeout and can park a turn indefinitely; `RateLimiter.gcTimer` and
`TerminalService.idleTimer` are never cleared on dispose. Nothing here has been
exercised interactively — no Electron runtime, display, audio hardware, or live
account is available in this environment.

---

## Round 2, batch 6 — a turn that produced nothing reported success

Gates: typecheck 0 errors · **146 files / 1731 tests pass**, 1 skipped · eslint
**0 errors** · build succeeds.

### 19. An empty model response was reported as a completed task

The run loop ended a step with:

```ts
if (calls.length === 0) return 'end_turn'
```

`end_turn` is the SUCCESS reason. So a turn with no tool calls, **no text and no
reasoning** — an empty or filtered completion, a gateway returning an empty
`choices` array, a model rejecting the prompt shape — was reported as a
successfully completed task. The user got a blank assistant bubble, a green
"done", and nothing to act on. This is the "the agent did nothing and said it was
done" symptom.

Now an empty turn emits an `error` naming the likely cause and returns
`model_error`. Deliberately scoped to `step === 0` and to turns that did not
already error: after a tool has run there is visible work in the transcript and
some models legitimately end a turn silently once their results are in, and a
provider error is a more specific diagnosis that must not be overwritten with a
vaguer one. Text-only, reasoning-only, and short answers are all unaffected.

### 20. Hitting the step ceiling said nothing

`return 'max_steps'` emitted no timeline event, so a run cut off mid-task looked
identical to one that finished — even though the ceiling is a setting the user can
raise. It now emits a warn notice naming the actual limit, stating the task is
INCOMPLETE, and pointing at Settings.

Tests: `orchestrator-empty-turn.test.ts` (8), covering both, plus the four
non-regression cases (text-only, reasoning-only, provider-error precedence, and a
normal completion emitting no ceiling notice).

**A note on how this test was built**, because it is a trap worth recording:
`getLimits` is the **12th** constructor parameter of `Orchestrator`. Passing it in
the 8th slot fails **silently** — the orchestrator simply falls back to
`DEFAULT_MAX_STEPS` (500), so the test appeared to prove a 2-step ceiling while
actually exercising a 500-step one. It was caught only by dumping the emitted
events and seeing "maximum of 500 steps". The harness now names every positional
argument.

---

## Test suite stability — measured, not assumed

Four files (`knowledge-tools`, `knowledge-privacy-isolation`,
`context-token-verification`, `agent-comm`) intermittently fail, and occasionally
fail to *collect*, when the suite runs while a full production build competes for
the same 8 cores. Evidence gathered:

- each fails **in isolation: never** — all pass every time when run alone;
- the suite run **alone**: 4 consecutive clean runs (146 files / 1731 tests);
- the suite run **concurrently with `npm run build`**: 1-4 failures, in a
  different file each time.

`vitest.config.ts` already documents `context-token-verification` as CPU-heavy and
timing-sensitive under parallel contention, and raised `testTimeout` to 30s for
exactly this reason. The observed behaviour matches: CPU oversubscription, not a
logic defect, and not caused by any change in this round.

**Not fixed.** The principled remedy is to cap test parallelism or isolate the
heavy files — a test-infrastructure decision, and one that must not be reached by
loosening assertions. Recorded here so a future failure is recognised rather than
chased as a regression, and so the flakiness is not mistaken for a green gate.

---

## Round 2 — final totals

| Gate | Session start | End |
|---|---|---|
| `tsc --noEmit` | 0 errors | **0 errors** |
| `vitest run` | 131 files / 1508 pass | **146 files / 1731 pass**, 1 skipped |
| `eslint src/` | **1 error**, 605 warnings | **0 errors**, 610 warnings |
| `npm run build` | succeeds | **succeeds** |

**20 defects fixed at root cause.** 223 tests added across 13 new files.

5 audit findings investigated and recorded as **NOT REAL** rather than "fixed".
2 findings deliberately not patched because they need a product decision, and named.
1 pre-existing test flake measured and documented rather than papered over.

Five fixes were verified by **reverting them and re-running**, to confirm the
tests actually detect the defect rather than merely passing alongside it:

| Fix | Evidence against pre-fix code |
|---|---|
| IPv6 SSRF decoder | 18 of 18 blocked addresses passed the old check, incl. the cloud metadata endpoint |
| Tool authorization | 6 of 12 tests fail |
| Stream idle deadline | 2 of 3 tests hang until the 30s timeout kills them |
| Empty-turn detection | reported `end_turn` (success) for a no-output turn |
| Step-ceiling notice | no timeline event at all |

No test was weakened, skipped or deleted. Three test changes are individually
justified in the sections above.

**This is still not a finished production hardening.** `lint:strict` fails (610
warnings). Audit missions 16-20 were never dispatched. Remaining known items:
`useFileTabs.close()` is local-only so closed tabs reopen; a WhatsApp connect
failure shows a permanent "Connecting…"; tool approval has no timeout and can park
a turn indefinitely; `RateLimiter.gcTimer` and `TerminalService.idleTimer` are
never cleared on dispose; the loop detector emits one notice per repeated call
(hundreds per run — the renderer coalesces them, so it is bus noise rather than a
UI defect). Nothing in any batch has been exercised interactively: this environment
has no Electron runtime, no display, no audio hardware, and no live Telegram or
WhatsApp account, so every claim above rests on typecheck, tests, lint, build, and
source reading — not on running the app.

---

## Round 2, batch 7 — the MCP argument gap (the deferred finding, now resolved)

Gates: typecheck 0 errors · **148 files / 1771 tests pass**, 1 skipped · eslint
**0 errors** · build succeeds.

### First: the question that had blocked it

The finding was deferred because the right fix depended on **who can write an MCP
server spec**. Traced end to end:

`McpService.connect(id, name, spec)` has exactly three callers —
`ComputerUseEngine`, `BrowserOsEngine`, and `MarketplaceService.connectRecord`,
where `spec = rec.install.mcp`. Records carrying `install.mcp` are created in only
two places:

- `MarketplaceService` line ~93 — from the app's own hardcoded `MCP_CATALOG` in
  `src/shared/catalog.ts`; and
- line ~116 — from `input.command` / `input.args`, i.e. the owner typing into the
  "Add custom MCP server" form.

ClawHub (the remote registry) supplies `install.skill`, **never** `install.mcp`.
There is no IPC handler and no agent tool that writes an MCP spec — verified by
grep across `src/main/backend/ipc.ts` and every builtin tool file.

**So MCP config IS effectively owner-only-writable, and this is NOT privilege
escalation.** The owner can already run any binary; `node /tmp/evil.js` typed into
their own settings grants nothing new.

### 21. …but the allow-list was still bypassable one level down

The real exposure is **copy-paste**, and it is the exact threat the existing
command allow-list was built for. People paste MCP configs out of READMEs, blog
posts and AI answers without reading them. The validator already refuses `curl`,
`bash`, absolute command paths, relative command paths, shell metacharacters,
eval/debugger flags and path traversal — precisely so a pasted config cannot run
arbitrary code. Then:

```
command: "node",  args: ["/tmp/evil.js"]
```

sails through, because `node` is allow-listed and the ARGUMENT was never
inspected. Every guard above it is decorative against that one line.

Absolute arguments cannot be blanket-denied — `node /opt/my-mcp/server.js` is the
normal way to run a local MCP server, and rejecting it would break real setups.
So the rule is the same one already applied to `PATH` in §7: **an absolute path
into a world-writable scratch directory is refused**; any other absolute path is
fine. Nobody installs a permanent MCP server in `/tmp`.

Implementation: the scratch-directory test was extracted from the PATH checker
into a shared `isScratchPath`, so "unsafe location" has ONE definition covering
`/tmp`, `/var/tmp`, `/dev/shm`, `/private/tmp`, `/private/var/tmp` and Windows
`AppData\Local\Temp`. `scratchPathIn(arg)` checks both argument shapes — a bare
path (`node /tmp/x.js`) and an attached value (`--config=/tmp/x.json`), since the
latter is how most real configs pass paths. Normalization happens before matching,
so `/usr/lib/../../tmp/evil.js` is judged as the `/tmp/evil.js` it resolves to.

**Honest scope of what was newly closed.** Reverting the check makes exactly ONE
of the new tests fail: the bare `node /tmp/evil.js` case. The `--import=/tmp/x.mjs`
form was *already* blocked by the existing eval-flag list, so that test documents
defense-in-depth rather than a hole this closed. Stating that plainly because the
count of "tests that fail without the fix" is the honest measure of what it buys.

Tests: `mcp-env-hardening.test.ts` grew to 41 (12 new for arguments), plus a new
`mcp-catalog-validates.test.ts` (13) that walks the **actual shipped
`MCP_CATALOG`** and asserts every stdio entry still passes the validator — a
hardening rule that rejects a catalog entry would silently break the marketplace's
one-click Install for every user, and the symptom ("server won't connect") appears
far from the cause. It also pins this app's own `npx computer-use-linux mcp`
launch. The filesystem, github, memory, fetch, sqlite, time, puppeteer and
sequential-thinking entries all validate unchanged.

Also fixed in passing: a `prefer-const` lint **error** on `vectorHits` in
`KnowledgeService` (only ever `.push()`-ed, never reassigned), restoring the gate
to 0 errors.

---

## Round 2 — closing state

**21 defects fixed at root cause** · 236 tests added across 15 new files ·
**148 files / 1771 tests pass** · 0 typecheck errors · 0 lint errors · build succeeds.

5 audit findings recorded as **not real**. **1 remaining** finding deliberately
unpatched pending a product decision: destructive tools run unprompted on
`whatsapp`, which is a deliberate design choice (there is no owner at a modal on
that surface) mitigated by the filesystem jail — a product call, not a silent patch.

Six fixes were verified by reverting them and re-running, with the number of
failing tests recorded each time as the honest measure of what each bought.

**Still not a finished production hardening.** `lint:strict` fails (610 warnings).
Audit missions 16-20 never dispatched. `useFileTabs.close()` is local-only; a
WhatsApp connect failure shows a permanent "Connecting…"; tool approval has no
timeout; `RateLimiter.gcTimer` and `TerminalService.idleTimer` are never cleared on
dispose; the loop detector emits one notice per repeated call. The suite remains
intermittently flaky under heavy concurrent CPU load (measured; see above) and that
is unfixed. Nothing has been exercised interactively — no Electron runtime,
display, audio hardware, or live account exists in this environment.

---

# FEATURE — composer dictation (mic → live text in the chat input)

Gates: typecheck 0 errors · **158 files / 1997 tests pass**, 1 skipped · eslint
**0 errors** · build succeeds.

## What the mic button did before

`Composer` took `onMic` + `recording`, and both owners (`Dashboard`,
`CodeWorkspace`) wired them to `useMicCapture` — push-to-talk that on release
sent the clip to `voice:audio` → `VoiceEngine.ingestAudio` → `chat.start()`. So
clicking the mic in the chat input **immediately dispatched an agent turn and
spoke the reply aloud**; the words never reached the textarea. There was no way to
see what was heard, edit it, or decide not to send it. `useMicCapture.error` was
also never rendered anywhere, so a denied microphone looked identical to one that
was listening and hearing nothing.

## What it does now

Click → **"Listening"** (label, not just a colour) → speak → text streams into the
input → keeps listening across pauses → click again to stop → one cleanup pass →
final text sits in the box for the user to edit and send.

### Why this is a separate path from VoiceEngine

`VoiceEngine` is a *conversation* engine: every clip it ingests ends in a turn and
a spoken reply, and it carries an echo guard, barge-in, an aggregation window and
TTS. Dictation needs none of that — the words are text the user owns. Bolting a
"don't actually do anything" mode onto the turn machinery would have entangled the
two. `DictationService` is its own leaf instead: transcribe, filter, return.

### Pieces added

- `src/main/provider/complete.ts` — `completeOnce()`. `IProviderService` exposes
  only `stream()`, so every caller wanting a plain string drains the iterable
  itself (the Orchestrator and swarm runner each do it inline). This is that drain,
  factored out. Passes **no tools**, so a utility call cannot touch the machine,
  and never throws — a failure returns `{ text: '', error }` so callers can fall
  back instead of wrapping every call.
- `src/main/voice/DictationService.ts` — `transcribeClip(b64, final)` and
  `refine(text)`.
- `IPC.voiceDictate` / `IPC.voiceDictateRefine` — the transcript is **returned to
  the caller** rather than broadcast on `voice:transcript`. A broadcast string
  carries no request id and no workspace, so a composer could not tell its own
  dictation from an Island caption; an invoke result is unambiguous by
  construction. Same payload sanitizer and 64 MiB cap as the voice channels;
  30/10 s for finals, 120/10 s for partials (matching `voice:audio-interim`), and
  20/10 s for refine since it reaches the provider.
- `src/renderer/main/hooks/useDictation.ts` — the session.
- `src/renderer/main/lib/dictationText.ts` — `joinDictated()`.
- `voice.refineDictation` setting (default on) to keep dictation fully offline.

### How "keeps listening until you click stop" works

`useContinuousListen` ends an **utterance** on trailing silence — it does not end
the session. Each finalized utterance is APPENDED and the mic stays open, so a
pause just separates sentences; only `stop()` disables the hook and releases the
mic. The endpoint window is widened to 900 ms (vs ~350 ms for conversation)
because while dictating a pause is usually the user thinking mid-sentence, and
cutting there fragments one thought into several transcription passes — which is
itself a source of garbage, since Whisper punctuates each fragment as its own
sentence.

### How the live text works

The STT backend is batch faster-whisper with **no streaming API**, so partials come
from re-transcribing the growing clip — the same approach the Island already uses
for captions. Partials REPLACE the live tail rather than appending, so a corrected
guess does not leave its earlier version behind, and `transcribe()`'s existing
in-flight dedup means the early-offset clip and the final clip share one
recognition pass rather than costing two.

### How garbage is kept out — two layers

1. **Deterministic, every chunk, no model.** Whisper hallucinates confidently on
   silence and room noise, always with the same stock phrases ("Thank you.",
   "you", "Thanks for watching!"). Those are exactly what the existing
   `isNoiseTranscript` set enumerates, and it now runs on partials too. This is
   the layer that stops the box filling with junk while the user thinks, and it
   works with refinement switched off.
2. **One LLM pass at stop.** A tightly-scoped *transcript cleaner* — punctuation,
   capitalization, filler, false starts, self-corrections, obvious mis-hearings —
   explicitly forbidden from answering, summarizing or adding anything. Once per
   session, not per chunk: per-chunk would cost a call per sentence and make the
   text visibly re-word itself while the user is still talking.

`sanitizeRefined` then decides whether to trust the result, because a model asked
to clean a transcript sometimes answers it instead. It strips added quote pairs
and "Here is the corrected text:" preambles, and REJECTS (keeping the raw text) a
refusal, a large expansion, a collapse below 45% of the original, or
multi-paragraph output from single-paragraph input. Silently replacing the user's
message with the assistant's reply would be far worse than shipping an unpolished
transcript.

### Bugs caught while building this, by reading and by tests

- **`normalizeTranscript` would have destroyed the text.** It lowercases and
  strips every non-letter — it is a comparison key for the noise/echo sets, not a
  display normalizer. Using it would have returned "open the file" for "Open the
  file." and deleted every dictated comma. Replaced with a local `displayText`
  that only collapses whitespace; a test pins case and punctuation survival.
- **The collapse guard was inert.** `Math.min(8, original.length) * 0.4` capped
  the floor at ~3 characters, so a one-word summary of a full sentence passed
  straight through. Caught by a test that expected rejection and got `'Port.'`.
  Now a 45% keep-ratio above a 24-character floor (below which a ratio is
  meaningless — "um yes" → "Yes." is a legitimate 33% cut).
- **Two of my own test fixtures were wrong**, asserting that dropping "and change
  the port" was an acceptable cleanup. It is not — that is a lost instruction. The
  fixtures were corrected rather than the guard loosened.
- **Sending while the mic was open** left it listening, so the next utterance
  appended to an input the user had just emptied. `submit()` now resets the session.
- **`joinDictated` reformatted typed text.** Now only the dictated side is
  whitespace-collapsed (it is machine output stitched from separate passes); the
  user's own indentation and blank lines survive verbatim.

### Execution path, verified hop by hop

`Composer` mic `onClick` → `toggleDictation` → `useDictation.start()` →
`useContinuousListen({ enabled })` opens the mic → VAD → `onInterim`/`onSegment` →
`codexa.dictate(b64, final)` → preload `invoke(IPC.voiceDictate)` → handler →
`DictationService.transcribeClip` → `transcribe()` → noise filter → **returned** →
`setLive`/`setCommitted` → live-fill effect → `setValue(joinDictated(base, text))`
→ textarea. Stop → `refineDictation` → `IPC.voiceDictateRefine` →
`DictationService.refine` → `completeOnce` → `sanitizeRefined` → `onCommit` →
`setValue`. Each of these 14 links was grepped and confirmed present, not assumed.

### Correction — the mic button grew a text label (rejected on review)

The first cut put the state *inside* the button: `width: auto` plus a
`.cdx-composer__mic-label` span that rendered "Listening" / "Transcribing…" /
"Cleaning up…". That was wrong twice over. It reflowed the toolbar every time the
mic opened — the paperclip, the context gauge and the send button all slid
sideways — and it invented a control shape that exists nowhere else in the app,
next to a row of 32 px icon-only tool buttons.

Fixed by separating the two jobs, indicator and wording:

- **The button is an indicator only.** `.cdx-composer__mic` is now the same
  32 px box as `.cdx-composer__tool` (28 px under `--compact`, matching that
  variant's tool override), icon-only, with no `width: auto`, `padding` or `gap`.
  Nothing can reflow. Idle shows `<Mic size={16}/>`; active swaps in
  `.cdx-composer__mic-ring` — a spinning arc drawn as a border pseudo-element in
  the mic glyph's own 16 px box, so the swap shifts no pixels. It uses the global
  `@keyframes cdx-spin` rather than a private copy.
  - The stop square renders **only while listening**, i.e. exactly when a click
    stops something. `refining` disables the button, so a stop glyph there would
    promise an action that does not exist.
  - Tint moved from `--cdx-state-error` to the accent tokens of
    `.cdx-composer__tool.active`. An engaged mic is an engaged tool, not a fault;
    red now belongs solely to `.cdx-composer__mic-error`.
  - `prefers-reduced-motion` kills the spin, so the state falls back to a
    `cdx-pulse` opacity beat on the button — otherwise suppressing motion would
    suppress the only "busy" signal.
- **The wording moved to the textarea placeholder**, the channel that already
  carries the agent's working/thinking/responding line. One `dictationStatus`
  value feeds both the placeholder and an `.cdx-sr-only` `aria-live` region, so
  the visible text and the announced text cannot drift.
  - Dictation outranks `activity?.active` in that chain. It describes what is
    happening to *this* box, it lasts seconds, and the agent's state has its own
    readout plus the stop button. The other order would suppress the dictation
    state entirely whenever the user dictates a follow-up while a turn is still
    running — the common case.
- `.cdx-composer__mic-error` **stayed a dedicated line.** It is not transient and
  a placeholder vanishes the moment the box has text, so folding the error in
  there would let a denied microphone look like silence.

Verified in the shipped bundle, not just the source: `cdx-composer__mic-label`
occurs in **0** files under `out/renderer/`; the built CSS carries
`.cdx-composer__mic`, `.cdx-composer__mic-ring`, `.cdx-composer__mic-error` and
the compact override; the built JS carries
`placeholder: dictationStatus ? ... : activity?.active ? ... : placeholder`.

### Removed

`useMicCapture.ts` — orphaned once the composer mic became dictation (the Island
uses `createPushToTalkCapture` directly). `onMic`/`recording` props and their
wiring in both owner views went with it, so no dead props remain.

`.cdx-composer__tool.recording` and `@keyframes cdx-mic-pulse` — dead CSS left
behind by that same removal. Grepped to confirm no `.tsx` still sets `recording`
and no other rule used the keyframe before deleting either.

Tests: `dictation.test.ts` (33) — `completeOnce` drain/error/abort/no-tools, every
refine accept + reject rule, the noise filter, and `joinDictated`. Not covered:
the capture/VAD loop and IPC transport need a real microphone and an Electron
runtime, neither of which exists here.

**Not verified interactively.** No microphone, display, or Electron runtime is
available in this environment, so the audio capture, the spinning ring, the
placeholder swap and end-to-end latency have NOT been exercised on screen. What is
verified is typecheck, 1997 tests, lint, build, that every link in the path above
exists, and that the classes and placeholder expression above are present in the
built output.

---

# DEFECT — "Microphone access denied" was a guess, and it was wrong

Gates: typecheck 0 errors · **158 files / 2006 tests pass**, 1 skipped · eslint
0 errors (621 warnings, unchanged) · production build succeeds.

## Report and actual cause

The user clicked the composer mic and reported back: *"microphone denied"*. That
is exactly what the UI said. It was not true.

The app's own log had recorded the real rejection all along:

```
renderer.voice.capture.error m=island mic getUserMedia failed — nothing can be
captured err=NotFoundError: Requested device not found
```

`NotFoundError` means Chromium enumerated **zero** audio input devices. There was
no permission to grant. Confirmed down the stack on the reporting machine:

| Layer | Observation |
| --- | --- |
| ALSA | capture PCMs **do** exist — `00-00 HDA Analog: capture 1`, `00-06 DMIC`, `00-07 DMIC16kHz` on `sof-hda-dsp` |
| Kernel | `sof-audio-pci-intel-tgl: ipc tx error for 0x60010000 … -22`, `STREAM_PCM_PARAMS ipc failed`, repeated `ASoC error (-22)` |
| PipeWire (1.4.10, active) | `Audio → Sources:` **empty**; only sink is `Dummy Output` |
| Chromium | `NotFoundError: Requested device not found` |
| Codexa UI | ❌ "Microphone access denied" |

The SOF DSP fails IPC, so no PCM can be configured, so WirePlumber publishes no
source, so the browser sees no device. Every layer reported its failure honestly
except the last one, which invented a cause.

**This is a host audio-driver fault, not an app bug, and it is NOT fixed here.**
No code change can produce a capture device. What *was* an app bug is that the
app misnamed it and sent the user hunting a permission setting.

## Defect 1 — every capture failure was reported as a permission denial

`getUserMedia` rejects with a `DOMException` whose `name` states the cause. Three
places threw that away:

- `useContinuousListen.ts` — `fail('Microphone access denied')` for **any**
  rejection (this is the one the composer and the island caption both use).
- `pushToTalk.ts` — `return 'denied'` for any rejection; its `CaptureStart` type
  had no other failure value to return.
- `IslandView.tsx` — `result === 'denied' ? 'Microphone access denied' :
  'Microphone unavailable'`, a two-way guess over a one-bit input.

Fixed with `src/renderer/main/audio/captureError.ts`: `classifyCaptureError()`
maps the rejection to `denied | no-device | in-use | unsupported | unknown`, and
`captureFailureMessage()` words each one. `CaptureStart` became
`'ok' | 'unavailable' | CaptureFailure`.

- Legacy aliases (`PermissionDeniedError`, `DevicesNotFoundError`,
  `TrackStartError`, `ConstraintNotSatisfiedError`) are mapped too — without them
  an older engine falls through to `unknown` and loses a cause we could have named.
- `SecurityError` → `denied`: an insecure context withholds the mic just as a
  refused prompt does, and the user's next step is the same.
- `unknown` appends the `DOMException` name. Deliberately technical: a bare
  "Microphone unavailable" is the dead end that hid `NotFoundError`, and the name
  is what makes the next report diagnosable instead of a guessing game.
- `'unavailable'` is kept for the non-`getUserMedia` cases (no `mediaDevices` in
  the window, no `AudioContext`, worklet would not build, caller stopped during
  the async gap). Those are not device faults and must not be worded as such.

## Defect 2 — a session that never opened kept claiming it was listening

Found while tracing the above. `useDictation`'s `onError` only did
`setError(message)`. `listening` stayed `true`, so on a capture failure the mic
button span forever and the placeholder read "Listening…" — for a microphone that
had never opened. The error line and the spinner contradicted each other, and the
spinner was the more prominent of the two.

A capture error now ends the session. Two details that make that correct rather
than merely convenient:

- It is routed through `stop()`, not a bare `setListening(false)`, so anything
  already dictated is still refined and committed instead of dropped. `stop()`
  does not touch `error`, so the failure stays on screen.
- Treating a non-null error as end-of-session is accurate, not defensive: every
  non-null `fail()` in `useContinuousListen` is a startup failure that returns
  immediately. That contract is now written on `fail` so it cannot be broken
  silently by a future non-fatal error.

## Verified

`dictation.test.ts` 33 → **42 tests**. The added block asserts the reported
regression directly: a `NotFoundError` must produce a message matching
`/no microphone detected/i` **and** must NOT match `/denied|permission|access/i`.
Also covered: each kind maps distinctly, every kind has a non-empty sentence (an
empty one would render as a blank error line — a silent failure), legacy aliases,
and non-`Error` rejections producing no invented parenthetical.

Confirmed present in the built output, both entry points: `classifyCaptureError`
ships in the main-window chunk and in `island-*.js`, with the `NotFoundError →
"no-device"` arm and the "No microphone detected" wording intact.

**Not verified interactively, and cannot be here:** this machine has no working
capture device (that is the whole subject of this entry), so the *denied*,
*in-use* and *unsupported* branches were exercised only by unit test, not by a
real refused prompt or a real busy device. The `no-device` branch is the one
matching the live failure observed above.

## Noted, not fixed

`renderer.voice.capture.error … could not start the PCM capture worklet …
AbortError: Unable to load a worklet's module` appears in older log rotations
(2026-07-25, 2026-08-31). Not reproducible here — with no capture device the code
never reaches the worklet. The emitted asset does ship
(`out/renderer/assets/pcmCollector.worklet-*.js`), so the packaged path resolves;
the failing entries reference a dev-server path. Left alone rather than
speculatively "fixed" against a failure that cannot currently be observed.

---

# VOICE + CHAT UI — composer dictation aligned to the island, restyled, STT made pluggable

Gates: typecheck 0 errors · **159 files / 2011 tests pass**, 1 skipped · eslint
0 errors (621 warnings, baseline — no net new) · production build succeeds. Every
claim below was checked in the SHIPPED bundle, not just the source.

Started from three parallel investigations (island-vs-dictation, the STT backend,
and the in-chat user-message UI) before touching anything, so each change is
grounded in how the code actually works.

## 1. Why composer dictation "felt not normal" next to the island — the real cause

The capture stack is ALREADY shared: island continuous mode and composer
dictation both drive `useContinuousListen` → `pcmRecorder` → `pcm`, and both hit
the same Whisper worker in `SpeechToText.ts`. So the difference was never the
microphone. It was one missing guard.

`VoiceEngine.ingestInterim` (the island's live-caption path) drops any partial
that arrives while one is still decoding: `if (this.interimBusy || this.audible)
return`. `useDictation.onInterim` had **no such guard** — it fired a transcription
for every interim the VAD emitted. A partial is a re-read of the WHOLE growing
clip, so with two in flight and `setLive` being last-writer-**by-resolution**, an
older shorter guess could land after a newer longer one. The live text visibly
jumped backwards mid-sentence. That regression-against-itself is what read as
"abnormal".

Fixed by porting the island's guard: an `interimBusy` ref in `useDictation`,
skip-when-busy (dropping a partial is correct — the next one re-reads an even
longer clip, so a skipped partial is simply superseded), reset on
`start()`/`reset()` so a partial in flight at session end can't wedge the next
session. Results now land strictly in order; the tail never regresses.

Deliberately NOT changed: the 900 ms dictation endpoint (vs the island's 350 ms).
The longer pause is correct for dictation — a mid-sentence think shouldn't
fragment one dictated thought into several Whisper passes — and it is documented
where it lives. The complaint was the flicker, not the latency.

## 2. The composer mic animation → the Spokes spinner

New reusable `src/renderer/main/components/Spokes.tsx` (+ `Spokes.css`): the eight
tapered rays from the supplied design, drawn in `currentColor` so they inherit the
button's tint, spun by the shared global `@keyframes cdx-spin` rather than
injecting a `<style>` block on every mount (the supplied snippet did — that would
duplicate the keyframe per instance). `prefers-reduced-motion` stops the spin and
drops opacity so a frozen spinner doesn't read as "stuck"; the exact state is
still spelled out in the textarea placeholder.

Wired into the composer mic: while listening/refining it now renders `<Spokes
size={16}/>` instead of the old bordered-arc ring with an inset stop square. The
`.cdx-composer__mic-ring` CSS (and its reduced-motion block) is deleted; the
button keeps only its 32 px box + active tint, so the toolbar still never
reflows. Confirmed in the build: `cdx-spokes` ships, `cdx-composer__mic-ring`
occurs in **0** files under `out/`.

## 3. The in-chat user prompt — from "flat box" to a real card

Root cause of the beginner look, found in the CSS: the card's `background` pointed
at `var(--cdx-bg-subtle, …)`, and **`--cdx-bg-subtle` is not defined anywhere** in
`theme.css` — so it fell through to `--cdx-bg-base`, the exact colour of the page.
A bordered rectangle the same colour as its background is the flat look.

`.cdx-usermsg` rebuilt with defined tokens only:
- a lifted surface — a subtle top-down gradient over `--cdx-bg-raised` tinted by
  the workspace accent — with `--cdx-shadow-sm` + the `--cdx-inset-highlight`
  hairline, and a 12 px (`--cdx-radius-lg`) card;
- the flat 2 px left rail replaced by a soft, inset, rounded accent bar
  (`::before`) that follows the corners;
- a speaker header (a tinted `User`-icon avatar + "You"), so a prompt is
  attributed the way a modern chat transcript is, instead of relying on a bare box;
- the accent (avatar + rail) keyed to the **owning workspace's** identity colour
  via an inline `--cdx-usermsg-accent` var (`--cdx-ws-code`, `-studio`, …), so a
  prompt reads as belonging to Code/Studio/Telegram at a glance;
- body text bumped 12.5 → 13.5 px to match the assistant reply, so the two sides
  read as one conversation;
- the Copy / Copy image / Edit actions reveal on hover / keyboard focus
  (`:focus-within`, and `@media (hover: none)` keeps them visible on touch), so a
  resting transcript is clean and the controls surface when the card is in play.

One rule styles every surface (no per-view overrides exist), and sub-agent
sessions use `.cdx-sas__task`, so this is consistent everywhere and doesn't touch
the drill-in. All `.cdx-usermsg*` classes plus `.cdx-spokes` are present in the
shipped CSS.

## 4. STT backend — pluggable, and the duplicated fallback removed

The backend "did not adapt to any possibilities": TTS has a `PluginRegistry`, but
STT had none, and the source-selection + "remote fell over, use local for this
clip" fallback was written out IDENTICALLY in both `VoiceEngine.transcribeClip`
and `DictationService.finalTranscribe`. Adding a third source meant editing every
caller.

Added a real dispatch seam in `SpeechToText.ts`:
- `SttProvider` type + `SttCallOptions` (model, timeout, cloud config, optional
  language);
- `registerSttProvider(id, fn)` — refuses to override the built-in `local`, which
  is the guaranteed floor;
- `transcribeWithSource(source, audio, opts)` — the single resolver every caller
  now uses: a registered remote provider is tried first, and a `null` result (or
  an unknown/unconfigured source) falls back to the local worker for the SAME
  clip, so a dead endpoint costs latency, never the turn;
- the Kaggle `/transcribe` server registered as the built-in `cloud` provider at
  module load;
- `transcribeCloud` generalized to forward an optional `language` (the server
  already accepted it; default stays auto-detect, so no behaviour change).

`VoiceEngine.transcribeClip` and `DictationService.finalTranscribe` are now
one-liners over `transcribeWithSource`, so their STT behaviour can never drift
apart again. A new source (OpenAI, Deepgram, self-hosted) is now one
`registerSttProvider` call, not edits across the codebase. Removed the now-unused
`transcribeCloud` import from `VoiceEngine` and the now-unused
`createLogger`/`log` from `DictationService`.

`src/__tests__/stt-providers.test.ts` (5 tests): provider selection, full
option pass-through (model/timeout/cloud/language), the empty-audio short-circuit,
that `sttProviderIds()` lists `local` + `cloud` + registered ids, and that `local`
cannot be overridden. `dictation.test.ts` stays at 42. **Not** unit-tested (needs
the Python/faster-whisper worker, absent here): the fall-through to the local
worker when a provider returns null or the source is unknown — that path is
exercised in the running app, and confirmed present in the built bundle
(`transcribeWithSource` + "falling back to local for this clip").

## Not verified interactively

No microphone/display/Electron runtime here (see the previous entry — this
machine's audio DSP is down this boot), so the spinning Spokes, the live-caption
ordering under a real mic, the restyled card on screen, and cloud-vs-local STT
switching were NOT exercised live. What is verified: typecheck, 2011 tests, lint,
build, and that each piece above is present in the shipped `out/` bundle.

---

# DEFECT — `recall` ranked by FREQUENCY, not relevance (returned "most-used", not "most-relevant")

Gates: typecheck 0 errors · **160 files / 2060 tests pass**, 1 skipped · eslint
0 errors · production build succeeds · fix confirmed in the shipped `out/main`.

## The report

The owner ran `recall("what you remembered owner preferences projects")` against a
large 5-workspace knowledge base and got back, in order: `[profile:command] cd
×349`, `echo ×79`, `find ×46`, … then `[knowledge:project] om ×7549`,
`[knowledge:tool] run_command ×944`. Zero resemblance to the query — the results
were simply the **most-used** commands and the highest-`mention_count` nodes.

## Root cause (traced to the line)

`recall` → `KnowledgeGateway.recall()` fans out to four legs, concatenates, and
re-ranks. Two independent faults made frequency win:

1. **Three of the four legs never consulted the query.** `experienceLeg` fetched
   `episodes.recent()`, `recipeLeg` fetched `recipes.list()`, and `profileLeg`
   fetched `profile.entries()` — the latter via `ORDER BY count DESC`, which is
   the literal source of `cd ×349`. None filtered by the query at all.
2. **The gateway re-rank was ~half query-independent and the query-dependent half
   was disabled.** It called `rankFused(candidates, q, () => undefined, {
   weights: { ...DEFAULT_WEIGHTS, semantic: 0 } })` — the semantic term (the only
   thing that can match meaning) was zeroed because no per-candidate cosine was
   available, leaving `lexical` (literal substring) as the sole query signal at
   ~36% of the weight, while `confidence + recency + salience + pattern` (~52%)
   were query-independent and pinned near max for high-frequency owner facts.
   `salienceScore` saturates at 50 mentions, so 349 and 7549 both score 1.0. And
   there was **no relevance floor** before `.slice(limit)` (unlike
   `KnowledgeService.searchSemantic`, which does floor its own hits).

Net: a maximally-frequent row with **zero** query relevance scored ~0.5 and beat
genuinely relevant matches. The gateway's own doc comment already named the fix:
*"Exposing cosines from `searchSemantic` would let the [semantic] term come back."*

## The fix

**1. Expose relevance from the knowledge service.** `KnowledgeService.searchSemantic`
already computed each hit's relevance (the greater of lexical overlap and cosine)
and applied `isRelevantHit` as a floor — then threw the score away, returning bare
nodes. Added `searchSemanticScored()` (same pipeline, same floor, same order) that
returns `{ node, relevance }[]`, and made `searchSemantic` a thin wrapper over it
so every existing caller (`search_knowledge`, etc.) is byte-for-byte unchanged.
New exported `queryRelevance(node, query, queryVector, vecByKey)`.

**2. Gate the frequency-blind legs.** In `KnowledgeGateway.recall`, experience /
recipe / profile candidates now must have lexical overlap with the query
(`lexicalScore > 0`) to survive. A frequently-used command that shares no words
with the query is frequency noise, not a match, and is dropped — `cd ×349` no
longer appears for a query about schemas or preferences. Knowledge hits are kept
(they already cleared the service's own floor) and ranked on their carried
relevance.

**3. Rank relevance-primary.** The gateway feeds each candidate's relevance as the
`semantic` signal (from `searchSemanticScored` for graph nodes, lexical overlap
for the others) and re-weighted: `semantic .46, lexical .18` (query ≈ 64% of the
score) vs `salience .06` (frequency is now a minor tie-break, never a ranking).
So a node seen twice that IS the query outranks a structural node reinforced 944
times that merely brushed the relevance floor.

## Verified

4 new tests in `knowledge-gateway.test.ts` (21 total, all pass) reproduce the
exact pathology and lock the fix:
- a `cd ×349` profile command is **excluded** from an unrelated query;
- a command is kept **only** when it shares tokens with the query;
- a relevance-0.95 / 2-mention node ranks **above** a relevance-0.29 / 944-mention
  one (frequency can't override relevance);
- the gateway uses `searchSemanticScored` when present (frequency would have
  inverted the order).
All 6 knowledge suites (94 tests) still pass — `search_knowledge`, privacy
isolation, fusion and rank behaviour are unchanged. `searchSemanticScored`,
`queryRelevance`, the `semantic: 0.46` weights and the gate
`(c) => c.store === "knowledge" || (c.relevance ?? 0) > 0` are all present in the
built `out/main/index.js`.

## Not verified interactively

I could not re-run `recall` against the owner's real 5-workspace database here (no
Electron runtime, and the fix runs in the main process against the live SQLite +
embedding store). The proof is the root-cause trace, unit tests that reproduce the
reported frequency-noise pattern, and the shipped bundle. A live re-run of the same
query in the running app is the remaining confirmation, and the profile-command
noise the owner saw is now provably gated out.

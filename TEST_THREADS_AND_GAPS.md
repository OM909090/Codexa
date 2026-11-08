# Codexa — Test Threads, Run Results & Coverage Gap Analysis

**Date:** 2026-10-22 · **Branch:** `main` @ `58ffaec` · **App:** Codexa 0.1.0 (Electron 42 + React 19 + SQLite)

---

## 0. Executive summary

I mapped the codebase, got the real app running, drove it end-to-end through a
purpose-built CDP harness, and compared what the existing test suite claims to
cover against what actually breaks.

| Signal | Result |
|---|---|
| Typecheck (`tsc --noEmit`) | **PASS** — 0 errors |
| Build (`electron-vite build`) | **PASS** — 79 s |
| Unit/integration suite (`npm test`) | **3461 passed · 1 failed · 8 skipped** / 3470 (174 s) |
| The 1 failure | `voice-benchmark.e2e.test.ts` — needs a piper/chatterbox Python venv. **Environment-dependent, not a code defect.** |
| Full-app e2e (new harness) | **59 / 60 checks pass** |
| Real defects found | **4** (1 high, 2 medium, 1 low) — all reproduced with root causes isolated |
| Coverage gate | **DEAD** — `@vitest/coverage-v8` is not installed and not declared. The 55/60/55/70 thresholds in `vitest.config.ts` have never run. |

**Headline finding:** the repository has a large, genuinely behavioural test
suite (3,263 cases) but the *renderer* — 131 files, ~40 % of the UI surface —
is excluded from the coverage gate entirely, and the one e2e script that does
exercise the real app is not wired into CI. Four defects survived because
they live precisely in those blind spots.

---

## 1. Codebase map

### 1.1 Shape

Three processes, two renderer entries:

```
src/main/     Electron main — Node, owns all state
src/preload/  contextBridge surface — ONE file, shared by both windows
src/renderer/ React — index.html (main window) + island.html (voice pill)
src/shared/   frozen cross-process contract (ipc.ts, types.ts, settings.ts)
```

- `src/shared/ipc.ts` — **186 IPC channels**, `CodexaApi` interface (1,877 lines)
- `src/main/backend/createBackend.ts` — composition root (2,522 lines), the only
  place that touches the `Container`
- `src/main/agent/Orchestrator.ts` — ReAct engine (3,673 lines): tool loop,
  approval gating, context budgeting, compaction, loop guard
- `src/main/core/DatabaseService.ts` — 55-table SQLite schema, v37, WAL, corruption quarantine
- `src/main/contracts.ts` — 114 intra-process interfaces

### 1.2 Feature areas (31 main subdirectories)

| Area | Directory | Notes |
|---|---|---|
| Agent runtime | `main/agent/` | Orchestrator, context engine, 28 tool factories (79 distinct tools), MCP client |
| Multi-agent | `main/swarm/`, `main/live/` | DAG swarm, background-task supervisor, resource broker |
| Messaging | `main/services/`, `main/transfer/` | WhatsApp + Telegram bridges, outbox |
| Voice | `main/voice/` | Live engine, STT/TTS plugins, wake word, echo guard |
| Calling | `main/calls/` | Gateway server (`:8787`), orchestrator, pairing, transcripts |
| Knowledge | `main/knowledge/`, `main/memory/` | KG, LightRAG, Qdrant, memory books, embeddings |
| Security | `main/security/` | IpcGuard, PathValidator, sandbox, sender trust |
| Workspace | `main/workspace/`, `main/browser/` | Project roots, jail, BrowserOS CDP driver |
| Marketplace | `main/marketplace/` | MCP server catalog + ClawHub skills |
| Renderer | `renderer/main/` | 9 hash-routed views, 34 components, 37 hooks |

### 1.3 The 9 routed views

`dashboard · code · browser · telegram · whatsapp · knowledge · marketplace ·
controlroom · settings`

`dashboard`, `code`, `telegram`, `whatsapp` are **persistent** — mounted on
first visit and kept alive so a running agent keeps streaming (`App.tsx:60`).
This has a testing consequence that bit me twice and is worth recording: a
naive `document.querySelector('.cdx-composer__textarea')` can land on a
**hidden** composer in an inactive column (zero width, not clickable).

---

## 2. Test suite inventory

| Metric | Value |
|---|---|
| Test files | 274 (`src/__tests__/` 272 + `src/evals/` 2) |
| Test cases | 3,263 (`it(` 3,236 + `test(` 27) |
| Test LOC | 60,182 |
| Source LOC | 143,759 |
| Source files | 465 (main 301, renderer 131, shared 21, preload 1) |
| Behavioural test files | 236 |
| Mixed (behavioural + source-text) | 29 |
| **Pure source-text ("static")** | **7 files / 73 cases** |
| Self-contained (re-implements the logic) | 2 |
| Files never referenced by any test | **49 main · 99 renderer** |

The suite is genuinely strong: it exercises real modules, not mocks. The
`ipc-contract-completeness.test.ts` set-relation check over `IPC` constants is
a good structural lock. But the coverage scope is the problem:

```ts
// vitest.config.ts:44
include: ['src/main/**', 'src/shared/**', 'src/evals/**']
//                    ^^^^^^^^^^ renderer and preload are NOT in the gate
```

---

## 3. Test threads executed on the running application

### 3.1 Harness

`scripts/app-surface-e2e.mjs` (new) drives the **real built app**:

- the shipped `out/` bundle in Electron under Xvfb
- an **isolated home** (`HOME`/`XDG_*` → temp dir, `--password-store=basic`,
  no session bus) — the real `~/.config/codexa` and keyring are never touched
- a scripted **mock OpenAI-compatible provider** on loopback, so agent turns
  travel the real path: Orchestrator → approval → ToolRegistry → tool →
  `agent:event` → renderer
- the renderer over **CDP with real input** (mouse clicks, key events,
  `Input.insertText`) and direct `window.codexa.*` calls for the IPC surface

Companion scripts: `app-surface-probe.mjs` (diagnostic tracer),
`gateway-double-start-repro.mjs` + `gateway-mechanism-probe.mjs` (mechanism
isolation for D1).

### 3.2 Results

| Thread | Checks | Result |
|---|---|---|
| T1 boot & navigation | 13 | **PASS** |
| T2 IPC API surface | 5 | **PASS** |
| T3 agent turn (tool call → result → answer) | 4 | **PASS** |
| T4 approval gate (write_file blocked → approved → ran) | 3 | **PASS** |
| T5 sessions (new → list → read → delete) | 6 | **PASS** |
| T6 settings (read → patch → push → persist) | 4 | **PASS** |
| T7 code workspace | 5 | **4 PASS / 1 FAIL (D4)** |
| T8 knowledge + marketplace | 5 | **PASS** |
| T9 control room + diagnostics | 6 | **PASS** |
| T10 window / island / misc | 7 | **PASS** |
| Final state (no error toast, no renderer exception) | 2 | **PASS** |
| **Total** | **60** | **59 pass / 1 fail** |

#### T1 — boot & navigation (13/13)

| # | Test case | Expected | Result |
|---|---|---|---|
| 1.1 | Renderer document reaches `readyState=complete` | completes | PASS |
| 1.2 | Boot curtain clears within 45 s | `.cdx-boot` removed | PASS |
| 1.3 | App shell mounts | `.cdx-app` present | PASS |
| 1.4 | Sidebar renders the brand | text = `Codexa` | PASS |
| 1.5–1.13 | Each of the 9 views mounts, renders >40 chars, raises **no** renderer exception | mount + clean | PASS ×9 |

#### T2 — IPC API surface (5/5)

| # | Test case | Expected | Result |
|---|---|---|---|
| 2.1 | `window.codexa` bridge exposed | present | PASS |
| 2.2 | Bridge exposes a substantial method surface | ≥120 (actual **186**: 144 invoke / 42 subscribe) | PASS |
| 2.3 | **Every** safe read-only method resolves without throwing | 67/67 ok | PASS |
| 2.4 | No read-only method hangs | none > 8 s | PASS |
| 2.5 | Every push subscription registers and returns an unsubscribe | 42 channels | PASS |

> **Note on my own first run:** an earlier pass reported 12 failures in 2.3.
> Every one was my harness calling methods with the wrong argument shape
> (`listDir()` with no path, `getKnowledgeGraph()` with no filter, and
> workspace-bearing methods called with no workspace). After supplying real
> arguments per signature, all 67 resolve. **These were harness bugs, not
> contract defects** — the IPC layer is correct and fails closed.

#### T3 — agent turn (4/4)

| # | Test case | Expected | Result |
|---|---|---|---|
| 3.1 | Typed prompt → agent turn, no renderer exception | clean | PASS |
| 3.2 | Mock provider served both scripted steps | `list_dir`, `text` | PASS |
| 3.3 | Answer text reaches the transcript | sentinel present | PASS |
| 3.4 | Tool call renders as a tool row | `.cdx-row--tool` present | PASS |

Full event trace captured: `user_message → session_status → started →
context_breakdown → context_state → usage → tool_call:list_dir → tool_result →
text_delta → usage → session_status → done`.

#### T4 — approval gate (3/3)

| # | Test case | Expected | Result |
|---|---|---|---|
| 4.1 | A `write_file` raises an approval card | `.cdx-approve-inline` appears | PASS |
| 4.2 | **The tool does not run before approval** | file absent on disk | PASS |
| 4.3 | The tool runs after `Allow` | file on disk | PASS |

#### T5 — sessions (6/6) · T6 — settings (4/4) · T8 — knowledge+marketplace (5/5) · T9 — control room (6/6) · T10 — window/island/misc (7/7)

All passed. Notable confirmations:

- **T6.2** — the API key is **redacted** before reaching the renderer (`"***"`).
- **T6.3/6.4** — `saveSettings` broadcasts a `settings:changed` push **and** the
  patched value persists.
- **T9.1** — `getDiagnostics` answered **and** surfaced a real
  `process.uncaught_exception` — this is how D1 was discovered in the wild.

#### T7 — code workspace (4/5)

| # | Test case | Expected | Result |
|---|---|---|---|
| 7.1 | Project tree lists the seeded files | `alpha.ts, README.md` | PASS |
| 7.2 | `listDir` returns project contents | nodes[] | PASS |
| 7.3 | `readFile` returns file content | `alpha = 1` | PASS |
| 7.4 | `writeFile` creates the file | on disk | PASS |
| 7.5 | `gitStatus` degrades cleanly for a non-repo | `isRepo:false`, **no `error` field** | **FAIL → D4** |

---

## 4. Defects found

### D1 — HIGH · `CallGatewayServer.start()` turns a port conflict into an uncaught exception

**Where:** `src/main/calls/CallGatewayServer.ts:532-545`, `src/main/backend/createBackend.ts:847-870`

**Symptom.** A second instance (or anything already holding `:8787`) produces
`process.uncaught_exception` in the diagnostics ring with
`Error: listen EADDRINUSE: address already in use 0.0.0.0:8787`.

**Root cause — isolated by mechanism probe** (`scripts/gateway-mechanism-probe.mjs`):

```
CASE A — http server alone
  promise REJECTED (caught): EADDRINUSE          ✓
CASE B — with WebSocketServer, exactly as CallGatewayServer.start()
  http 'error' listeners before listen(): 1
  wss  'error' listeners before listen(): 0
  UNCAUGHT_EXCEPTION: EADDRINUSE
  => promise rejected: false                     ✗
```

`new WebSocketServer({ server: http })` registers its own `'error'` listener on
the HTTP server that **re-emits the error on the `wss`**. The `wss` has zero
`'error'` listeners, so Node's EventEmitter contract throws it. That throw
unwinds the HTTP server's `emit('error')` **before** the promise's `reject`
listener — registered *later* — can run.

Consequence: the promise **never settles**. `createBackend.ts:867`'s
`.catch(err => log.warn('voice gateway did not start: …'))` **never fires**, and
the error escapes to `index.ts`'s `uncaughtException` handler instead.

**Impact.** The intended graceful degradation ("voice gateway did not start,
carry on") is dead code. Every port conflict surfaces as a process-level crash
report, which the Control Room renders to the user as "An unexpected internal
error occurred."

**Fix.** Attach an `'error'` listener to the `wss` (or keep the HTTP `'error'`
listener attached for the server's lifetime) so the error is handled once,
rather than re-emitted into an emitter with no listener.

---

### D2 — MEDIUM · One rate-limited channel locks the entire window out for 5 minutes

**Where:** `src/main/security/IpcGuard.ts:33-35, 217-240`; `src/main/backend/ipc.ts:1423`

**Evidence from the live app's log** (`~/.config/codexa/logs/codexa.log`):

```
30  rate denied   channel=whatsapp:download-media
 3  LOCKOUT TRIGGERED window=1 denials=10 duration=300000ms
1638 lockout active window=1
```

**Root cause.** `whatsapp:download-media` is rate-limited to 120/10 s. A
media-heavy group mounts one component per attachment and each mount fires a
download; the burst exceeds the limit, `recordDenial()` counts **10** denials
inside the 60 s window and trips `LOCKOUT_THRESHOLD = 10` — a **5-minute
lockout of the whole renderer window**, not of the offending channel. During
the lockout `checkLockout()` rejects **every** IPC channel in that window,
including completely unrelated ones.

The lockout window is measured from the first denial to 5 minutes, so the 1638
`lockout active` lines are the repeated rejections of unrelated calls during
those windows.

**A partial fix exists but is not sufficient, and is uncommitted.**
`src/renderer/main/lib/waMediaCache.ts` is **untracked** (`??` in git) and
dedupes *re-mounts* of an already-decoded attachment. It does **not** cap the
initial concurrent-download stampede, which is the actual trigger.

**Impact.** A single media-heavy WhatsApp group freezes the entire UI for five
minutes. This is the highest-user-impact defect in the set.

**Fix.** (a) Cap concurrent downloads in the renderer (a small queue, e.g. 4
in flight). (b) Make the lockout **per-channel** rather than per-window, or
exclude rate-limit denials from the lockout counter — a busy channel is not
the same threat as an unauthorised sender.

---

**+ plugin-cluster test sweep:** `echoGuard.ts`, `transcriptGuards.ts`, `previewText.ts`,
`PiperPlugin.ts` (`safePiperVoice`), `KokoroPlugin.ts` (voice-id validation, Hindi/Latin routing),
`workerPrelude.ts` (PARENT_WATCHDOG) — 43 new assertions in `src/__tests__/voice-plugin-cluster.test.ts`,
all green. **Real defect fixed:** `normalizeTranscript` and `normalizeForEcho` stripped Unicode combining
marks (`\p{M}`), collapsing every Devanagari word onto its consonant skeleton (काम≡कम) — i.e. the
bilingual Hindi path never actually matched echo/noise on its own script. Both regexes now keep `\p{M}`.
### D3 — MEDIUM · Voice event mismatch floods the log and burns rotation budget

**OUTCOME: FIXED 2026-11-08.** The line-handler now only logs a WARNING when a live voice turn is awaiting its reply and the mismatched id genuinely disagrees with `t.runId` AND that turn is still running; everything else stays at debug. Covered by the live-voice/bus-wiring suites. (Note: the observed evidence `want:"(no turn)"` could only arise with `t` null, by which point the handler had already returned — the true flood was `want≠got` lines while awaiting a reply.)

### D3 — MEDIUM · Voice event mismatch floods the log and burns rotation budget

**Where:** `src/main/voice/LiveVoiceEngine.ts:552-563`

**Evidence.**

```
3419  voice: dropped a text_delta for another task {"want":"(no turn)","got":"<task-id>"}
116   distinct task ids affected
```

**Every single one has `want: "(no turn)"`** — meaning `this.turn` was `null`
when the event arrived. The engine subscribes to the global `agent:event` bus
(line 233), so it sees **every** task's events, including typed turns and
background tasks, and logs a warning for each `text_delta` that does not
belong to a live voice turn.

**Impact.** 3,536 lines — **7.5 %** of the live log, 572 KB — is one repeated
warning. The log rotates at 10 MB (`fileLogger.ts:23`), so this noise consumes
a rotation generation on its own and buries the genuinely interesting events.

**Note.** The warning itself is a *good* idea — it exists to diagnose the
"reply produced text but was never spoken" class of bug. The defect is that
the normal case (a typed turn while no voice turn is active) is treated as an
anomaly. It should be `debug`, or only warned when a voice turn *was* expected
(`t` is non-null and the ids disagree).

---

### D4 — LOW · `gitStatus` leaks raw git stderr into the IPC DTO

**Where:** `src/main/services/GitService.ts:43-93`

**Symptom.**

```json
{"isRepo":false,"branch":"","clean":true,"files":[],
 "error":"Error: Command failed: git rev-parse --is-inside-work-tree\nfatal: not a git repository (or any parent up to mount point /)\nStopping at fi…"}
```

**Root cause.** `status()` has a clean non-repo path at line 52
(`if (isInside.trim() !== 'true') return { isRepo: false, … }`), but
`git rev-parse --is-inside-work-tree` **exits 128** outside a repository, so
`execFileAsync` **throws** and the `catch` at line 92 attaches the raw stderr.
The clean path is unreachable for the exact case it was written for.

**Impact.** Low — the renderer only reads `.isRepo` (`CodeWorkspace.tsx:1529`)
and ignores `.error`, so there is no visible UI impact. But raw subprocess
stderr crosses the IPC boundary into a DTO that is persisted in the app's
diagnostics ring, and it contradicts the clean-degradation contract the rest
of the method follows.

**Fix.** Catch the exit-128 case explicitly and return the clean non-repo
shape; reserve `.error` for genuine failures.

---

## 5. Coverage gap analysis

### 5.1 The coverage gate has never run — **highest-leverage finding**

```bash
$ npm test -- --coverage
 MISSING DEPENDENCY  Cannot find dependency '@vitest/coverage-v8'
```

- `@vitest/coverage-v8` is **not in `devDependencies`** and **not installed**
  (`node_modules/@vitest/` contains only `expect, mocker, pretty-format, runner, snapshot, utils`).
- CI runs plain `npm test` (`build.yml:135`) — **no `--coverage`**, so the
  thresholds are never evaluated.
- No `coverage/` directory, no checked-in lcov artifact, and `coverage` is
  not in `.gitignore`.

So the `thresholds: { lines: 55, functions: 60, statements: 55, branches: 70 }`
block in `vitest.config.ts` is **decorative**. It cannot fail a build, cannot
regress silently, and has never measured anything. Every comment in that file
about "coverage cannot silently DROP" is currently false.

### 5.2 The renderer is outside the gate entirely

`vitest.config.ts` measures `src/main/**` + `src/shared/**` + `src/evals/**`.
`src/renderer/**` (131 files) and `src/preload/**` (1 file) are excluded.

- **99 of 131 renderer files** are never referenced by any test.
- **No jsdom or happy-dom** is installed and the environment is `'node'`, so
  React components **cannot be mounted**. Renderer behaviour is covered only
  by source-text regex assertions — 13 files qualify, of which 7 are pure
  static (73 cases).
- **`src/preload/index.ts` has no behavioural test at all** — it is only ever
  read as source text. The `contextBridge` surface (the entire renderer↔main
  contract) is therefore unverified at runtime. My harness proves it works
  (186 methods, 67/67 resolving), but nothing in CI proves it.

Untested renderer components with the highest blast radius — `CommandPalette`,
`AskModal`, `ErrorBoundary`, `Toast`, and the `useApprovals` hook: **zero
test references**. The approval gate is the app's main safety interlock; it is
covered only end-to-end by my new script and by the existing editor e2e.

### 5.3 Nothing e2e runs in CI

`scripts/code-editor-e2e.mjs` — 842 lines, ~90 CDP assertions against the real
app — exists and is excellent, but:

```bash
$ grep -nE 'e2e|playwright|xvfb' .github/workflows/build.yml
(no matches)
```

CI runs `lint`, `typecheck`, `npm test` (Linux + Windows), a `webserver` gate,
and a packaging smoke test. **Zero e2e.** The single highest-signal test
asset in the repository is manual-only. My new harness is also not wired in.

### 5.4 Untested main modules (49 of 301)

The notable clusters:

| Cluster | Files | Risk |
|---|---|---|
| DB repositories | 13 (`SessionRepository`, `AgentCommRepository`, `SwarmRepository`, `MarketplaceRepository`, `EmbeddingRepository`, `McpRegistryRepository`, `rowGuard`, …) | Persistence logic reached only indirectly |
| Voice plugins | 7 (`PiperPlugin`, `PythonWorkerPlugin`, `KittenPlugin`, `workerPrelude`, `previewText`, `WakeWordEngine`, `echoGuard`) | Voice is a headline feature (score 3/5 in `SCORECARD.md`) |
| Documents | 5 (`pdfRender`, `docxBuild`, `imageEmbed`, `FileViewer`, `WhiteboardWatcher`) | Export/render paths |
| Search / Remotion | 4 (`SearchEngineService`, `ExtractEngineService`, `RemotionEngine`, `RemotionRuntime`) | Zero references to either subsystem |
| Swarm internals | 3 (`AgentRunner`, `projectCommands`, `scan`, `git`) | Multi-agent isolation |
| Misc | `TerminalService`, `FileWatcher`, `contactMessages`, `waTranscripts`, `chatCommands`, `SessionJournal`, `IslandController`, `AppIndexer`, `ArtifactStream`, `GatewayDelivery`, `fileLogger`, `processWarnings`, `EmbeddingProviderRegistry`, `vectorMath`, `CloudEmbeddingProvider`, `embedWithin`, `phoneCountry` | — |

`src/main/backend/ipc.ts` (1,657 lines) and `src/main/backend/createBackend.ts`
(2,522 lines) — the composition root — have **no behavioural test**. They are
only covered indirectly by the static `ipc-contract-completeness` check.

### 5.5 The working tree contains deleted source + deleted tests

`git status` shows **322 changed paths**, including **9 deleted source files**
and **3 deleted test files**:

| Deleted source | Deleted test |
|---|---|
| `agent/tools/builtin/IdentityTools.ts` | `__tests__/knowledge-gateway.test.ts` |
| `agent/tools/builtin/KnowledgeFabricTools.ts` | `__tests__/knowledge-tools.test.ts` |
| `agent/tools/builtin/NotesTools.ts` | `__tests__/voice-context-trim.test.ts` |
| `agent/tools/builtin/ProfileTools.ts` | |
| `agent/tools/builtin/RecallTools.ts` | |
| `agent/tools/builtin/RecipeTools.ts` | |

I verified this is an **intentional consolidation**, not damage: the removed
tools (`remember`, `forget`, `recall`, `read_notes`, `knowledge_query`,
`knowledge_recent`, `knowledge_workspace`, `remember_coding_style`,
`list_recipes`, `run_recipe`, `save_recipe`) are superseded by the unified
`MemoryTools` (14 tools) and `KnowledgeTools` (3 tools). I grepped for
dangling registrations and found **only comments** referencing the old names —
no code path or prompt surface still advertises them.

**But two things need attention:**
1. `knowledge-gateway.test.ts` covered `main/knowledge/KnowledgeGateway.ts`,
   which is **still present and now has no test at all** (it is on the untested
   list in §5.4). Deleting the test orphaned the module.
2. `voice-context-trim.test.ts` covered the voice context-trim logic. The
   logic survives in `ContextAssembler.ts`, but the named regression is gone.

`src/renderer/main/lib/waMediaCache.ts` — the partial D2 fix — is **untracked**,
so it is not in any commit and would be lost on a clean checkout.

### 5.6 Environment-dependent tests are not gated

**FIXED 2026-11-08 (see follow-up note).** The gate now requires both the venv
and the Piper voice file (`hasVenv && hasPiper`); the suite is deterministic.

8 tests skip silently. `voice-benchmark.e2e.test.ts` skips if no venv exists
but **fails** if a venv exists without Piper — the inverse of what you want:

```ts
describe.skipIf(!hasVenv)('runBenchmark — against the real models', () => {
  // "If the venv exists but piper does not, this is an environment problem"
  // …but the test still asserts res.ok === true
```

The suite result flips between green and red depending on what is installed on
the machine. The Android contract-parity tests (5 of them) skip when
`ANDROID_APP_PRESENT` is false — so the Android↔desktop call contract is
**never verified in CI** either.

---

## 6. Recommendations, in priority order

| # | Action | Effort | Closes |
|---|---|---|---|
| 1 | Add `@vitest/coverage-v8` to `devDependencies`, add `--coverage` to the CI test step, and add `src/renderer/**` + `src/preload/**` to the coverage scope | S | §5.1, §5.2 — makes every other gap *visible* |
| 2 | Wire `scripts/code-editor-e2e.mjs` **and** `scripts/app-surface-e2e.mjs` into CI under `xvfb-run` | M | §5.3 — both defects in this report would have been caught |
| 3 | Fix D1: attach an `'error'` listener to the `wss` (or keep the HTTP `'error'` listener alive) so the port conflict rejects the promise instead of throwing | S | D1 — **fixed 2026-11-08** (`CallGatewayServer.ts` attaches the listener) |
| 4 | Fix D2: cap concurrent WhatsApp media downloads in the renderer; make the IpcGuard lockout per-channel, or exclude rate denials from the lockout counter | S-M | D2 |
| 5 | Commit `src/renderer/main/lib/waMediaCache.ts` (currently untracked) and add the concurrency cap it does not yet provide | S | D2 |
| 6 | Downgrade the D3 warning to `debug`, or warn only when a voice turn was actually expected | S | D3 — **fixed 2026-11-08** (`LiveVoiceEngine.ts` — debug; mismatch only suspicious when a spoken reply is awaited) |
| 7 | Fix D4: catch the `git rev-parse` exit-128 case and return the clean non-repo shape | S | D4 |
| 8 | Add `jsdom` + `@testing-library/react` and write behavioural tests for `CommandPalette`, `AskModal`, `ErrorBoundary`, `Toast`, `useApprovals` | M | §5.2 — the approval interlock is the app's main safety surface |
| 9 | Add a behavioural test for `src/preload/index.ts` (mock `electron` and assert the exposed surface matches `CodexaApi`) | S | §5.2 |
| 10 | Restore coverage for `main/knowledge/KnowledgeGateway.ts` (orphaned when its test was deleted) | S | §5.5 |
| 11 | Add tests for the untested clusters: DB repositories, voice plugins, documents, search, remotion | L | §5.4 |
| 12 | Make `voice-benchmark.e2e.test.ts` skip when the engine is unavailable (not only when the venv is missing), so the suite is deterministic | S | §5.6 — **fixed 2026-11-08** (skips unless venv **and** Piper voice file both exist) |
| 13 | Remove `src/main/calls/drive-incoming.tmp.ts` (a 104-line scratch file whose own header says "deleted after the drive test") | S | hygiene |

---

## 7. Reproduction

```bash
# Full-app surface e2e (60 checks, real app under Xvfb)
npm run build && xvfb-run -a -s "-screen 0 1600x1000x24" node scripts/app-surface-e2e.mjs

# D1 mechanism isolation
node scripts/gateway-mechanism-probe.mjs

# Unit suite
npm test
```

**Environment note:** `npm test` and `npm run typecheck` both OOM-killed on
this 23 GB box when run concurrently with the dev app. Run them **sequentially**
with `NODE_OPTIONS="--max-old-space-size=5120"`.

---

## 8. Artifacts added

| File | Purpose |
|---|---|
| `scripts/app-surface-e2e.mjs` | 10-thread, 60-check full-app e2e over CDP |
| `scripts/app-surface-probe.mjs` | Diagnostic tracer for agent events / diagnostics ring / app log |
| `scripts/gateway-double-start-repro.mjs` | Reproduces D1 end-to-end |
| `scripts/gateway-mechanism-probe.mjs` | Isolates D1's exact mechanism (Case A vs Case B) |

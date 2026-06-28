# Antigravity (Codexa) — Deep Code Audit

Scope: Electron + React 19 + Vite 7 + Python (FastAPI/uvicorn) on Linux.
Audited: 2026-06-26.

The codebase is **well-defended** — the author has clearly iterated on security
(H-1 through H-11, M-1 through M-19, C-1 through C-3, L-7, V1 through V13
tags throughout). Most classic Electron/React bugs are already mitigated.
This report focuses on what's **still** exploitable or broken.

---

## CRITICAL

### C-1. MCP SSE `client.connect()` swallows the `AbortSignal.timeout` and hangs forever
**File:** `src/main/agent/mcp/MCPClient.ts:88-108`
**Detail:** `AbortSignal.timeout(8_000)` is passed to `StreamableHTTPClientTransport`,
but the MCP SDK's `client.connect()` does **not** abort the underlying fetch if the
transport's signal fires first. When the SSE endpoint is reachable but never sends
a response (silent TCP accept), the 8s timer races with the transport's own
no-timeout. If the SSE transport wins, `connect()` hangs until the **outer**
`setInterval` in `src/main/index.ts:139` fires 5s later and calls `connect()` again
— stacking concurrent connects on the same `Client` instance. The old `Client` is
never closed, leaking the SSE socket.
**Impact:** Resource leak; under flaky MCP servers, every 5s tick stacks another
orphan connection. Eventually the MCP server hits its own connection cap and rejects
the real client.
**Fix:** Wrap `client.connect(transport)` in `Promise.race` against
`AbortSignal.timeout(8_000)` directly, and `client.close()` on timeout before
throwing.

### C-2. MCP reconnect loop races with `connect()` — double-register of tools
**File:** `src/main/index.ts:139-163`
**Detail:** The 5s `setInterval` reconnect loop calls `mcpClient.connect(cfg)` for
every enabled server whose state is not `connected`/`connecting`. If `connect()`
resolves with `status: 'connected'` *and* the in-flight `client.connect(transport)`
from a previous tick is still running, two `Client` instances exist for the same
`config.id` briefly. `this.clients.set(config.id, client)` in `MCPClient.ts:115`
clobbers the old one without closing it. The old client's `onclose` fires, marks
the new (just-registered) client's state as `error`, and unregisters its tools.
**Symptom:** MCP tools randomly disappear from the registry after a flaky
reconnect.
**Fix:** In `MCPClient.connect()`, if `this.clients.has(config.id)`, `close()` the
existing client before constructing the new one. Or use a per-server mutex.

### C-3. `safeCwd()` silently falls back to `projectRoot` for paths outside the project
**File:** `src/shared/path-secure.ts:42-52`
**Detail:** When `requested` is an absolute path that is (a) not inside
`projectRoot` and (b) not under `/tmp` and (c) not under a protected path, the
function returns `projectRoot` (line 51). The caller (`ShellTools.runCommand`,
`registerHandlers.terminalCreate`) silently executes in `projectRoot` instead of
rejecting. An agent requesting `run_command("ls", cwd="/etc")` gets `ls ~/`
silently — the user sees no rejection, the audit log shows no refusal.
**Impact:** Security control is bypassed via silent mis-direction. The agent can
read directory listings of `projectRoot` even when it asked for `/etc`, which
breaks the mental model that protected paths are untouchable.
**Fix:** Return `null` (reject) when the candidate is outside projectRoot and
outside /tmp. Only allow /tmp and projectRoot children.

### C-4. `safeCwd()` allows `/tmp` children — agent can `run_command` anywhere under /tmp
**File:** `src/shared/path-secure.ts:48`
**Detail:** `if (candidate.startsWith('/tmp')) return candidate` is a blanket allow.
`/tmp` is world-writable on most Linux distros. An agent can:
1. `write_file("/tmp/evil.sh", "rm -rf ~/.config/codexa")`
2. `run_command("bash /tmp/evil.sh", cwd="/tmp")`
The shell command itself passes `tokenizeSafeCommand` (no metacharacters), but
the *script content* is unrestricted.
**Impact:** Arbitrary code execution vector via /tmp staging. The
`run_command` shell is `execa(bin, args, { cwd })` (no `shell: true`) so the
agent can't inject into the command line — but it can stage scripts in /tmp
and execute them.
**Fix:** Either remove the /tmp blanket allow, or add a check that the agent
isn't executing an interpreter (`bash`, `sh`, `python`, `node`) with a path
under /tmp.

---

## HIGH

### H-1. `tokenizeSafeCommand` rejects `*` but `search_files` and `get_diagnostics` pass it through `rg`/`tsc` as-is
**File:** `src/shared/path-utils.ts:72` (the `*` rejection) vs
`src/main/agent/tools/builtin/FileTools.ts:396` and `:242`
**Detail:** `tokenizeSafeCommand` rejects `*` to prevent glob injection in
`run_command`. But `search_files` passes `query` directly to `rg` (which treats
`*` as regex), and `get_diagnostics` passes `p` to `tsc` without sanitization.
More importantly, `rg` accepts `--path` arguments that can **write** files
(`--no-heading` is fine, but the `query` is user-influenced). A crafted query
like `"; rm -rf / #` is rejected by `tokenizeSafeCommand` in `run_command`, but
`search_files` doesn't use `tokenizeSafeCommand` at all — it builds the argv
manually with `args.push(query, dir)`. `execa('rg', args)` is safe against
command injection (no shell), but `rg` interprets leading `-` as flags. A
query of `--pre-glob=...` can alter ripgrep's file inclusion.
**Impact:** Low actual risk because `execa` doesn't use a shell. But the
inconsistency means a future code change that switches to `shell: true` would
be a command injection hole.
**Fix:** Use `rg --` separator before query, or validate the query doesn't
start with `-`.

### H-2. `set_todos` tool accepts arbitrary JSON but the Orchestrator parses it unsafely
**File:** `src/main/agent/Orchestrator.ts:183-194`
**Detail:** The Orchestrator's `set_todos` handler does:
```ts
const jsonStr = result.text.trim().startsWith('{')
  ? result.text.trim()
  : result.text.replace(/^.*?\n/, '').trim()
const data = JSON.parse(jsonStr)
```
If the LLM emits a string starting with `{` but containing a trailing non-JSON
blob (common with smaller models), `JSON.parse` throws and the entire tool call
is silently dropped. The user sees no error, the todo list is not updated, and
the agent has no feedback that its call failed.
**Impact:** Silent data loss; user confusion when todo updates don't stick.
**Fix:** Wrap in try/catch and return an `isError: true` result so the LLM can
retry.

### H-3. `propose_plan` tool has the same JSON-parsing fragility
**File:** `src/main/agent/Orchestrator.ts:172-182`
**Detail:** Identical pattern to H-2. A malformed plan JSON throws inside the
Orchestrator and is caught by the outer `catch` in `Session.run`, marking the
entire session as `errored`. The user sees a generic "error" event with no
indication it was a plan-parse failure.
**Impact:** One malformed plan crashes the whole turn.
**Fix:** Try/catch around the JSON.parse and emit a structured error.

### H-4. `ToolRegistry.execute()` — approval gate is skipped on retry
**File:** `src/main/agent/tools/ToolRegistry.ts:119-156`
**Detail:** `withRetry` wraps `withTimeout(tool.execute(...))`. The approval
gate runs *inside* `tool.execute`, so it fires once on the first attempt. If
the tool fails with a transient error and `withRetry` retries, the approval gate
is **not** re-asked. This is arguably correct (user already approved), but it
means a tool that was approved for attempt 1 runs again without a fresh prompt
even though the input may have been mutated by the tool's own partial side
effects.
**Impact:** Minor — the retry only fires on transient network-style errors,
not on tool logic errors. But worth documenting.
**Fix:** Either re-ask approval on retry, or document that the retry is
idempotent by design.

### H-5. `Orchestrator` wall-clock timeout races with `AbortSignal.any`
**File:** `src/main/agent/Orchestrator.ts:71-80`
**Detail:** Two parallel timeout mechanisms:
1. `AbortSignal.timeout(TIMEOUT_MS)` — aborts the stream
2. `Date.now() - startTime > TIMEOUT_MS` — emits an error event
They use the same `TIMEOUT_MS` (300s), but `AbortSignal.timeout` is set at the
top of `run()` and the `Date.now()` check is inside the loop. If the loop body
takes long enough that the `AbortSignal` fires between iterations, the
`combined.aborted` check at line 80 catches it — but the explicit `Date.now()`
check at line 76 is redundant and emits a different error message. More
importantly, the `AbortSignal.timeout` is created **once** per `run()` call, so
if the orchestrator is reused (it isn't — each `Session.run` creates a new
Orchestrator), the timer would be shared.
**Impact:** Confusing double-error emission; no actual bug, but the redundancy
masks which timeout fired.
**Fix:** Pick one mechanism. Prefer `AbortSignal.timeout` and drop the
`Date.now()` check.

### H-6. `Session.run()` — `lastText` accumulator is reset on each call but `memory` persists
**File:** `src/main/agent/core/Session.ts:119-162`
**Detail:** `let lastText = ''` is local to each `run()`, but `this.memory` is
shared across runs. If the user sends a second turn while the first is still
running (no guard prevents this — see H-7), the second `run()` call starts with
the first's partial `lastText` still streaming into `memory.addAssistant`. The
second call's `wrapped` emit handler appends to `lastText` while the first's
handler is also running.
**Impact:** Race condition on `this.toolCount` and `lastText`. In practice,
the UI probably prevents this, but there's no mutex.
**Fix:** Reject `run()` if `this.status === 'running'`.

### H-7. `Session.run()` has no concurrency guard
**File:** `src/main/agent/core/Session.ts:97`
**Detail:** Nothing prevents two `run()` calls on the same `Session` instance from
overlapping. The `this.status = 'running'` is set at line 101, but a second
call will also set it to 'running' and create a new `AbortController`,
clobbering `this.ac`. The first call's `cancel()` becomes a no-op.
**Impact:** Orphaned first run that can never be cancelled; its events keep
firing into the UI.
**Fix:** At the top of `run()`, if `this.status === 'running'`, either throw or
await the existing run to complete.

### H-8. `MCPClient.disconnect()` doesn't remove from `this.states`
**File:** `src/main/agent/mcp/MCPClient.ts:185-195`
**Detail:** `disconnect(serverId)` removes the client from `this.clients` and
sets `state.status = 'disconnected'`, but the state entry itself stays in
`this.states`. `getAllStates()` and `getServerState()` continue to return the
disconnected state. The reconnect loop in `index.ts:142` checks
`if (s && (s.status === 'connected' || s.status === 'connecting')) continue` —
so disconnected servers *are* retried, which is correct. But if the user
re-enables a server after disable, the old state object is mutated in place
rather than replaced, and any in-flight async operations on the old client
reference a stale state.
**Impact:** Stale state object identity; minor correctness issue.
**Fix:** On disconnect, delete the state entry and let the next `connect()`
create a fresh one.

### H-9. `MCPDiscovery.searchWeb()` regex can produce invalid `id` values
**File:** `src/main/agent/mcp/MCPDiscovery.ts:120-129`
**Detail:** `id: web-${pkg.replace(/[^a-z0-9]+/g, '-')}` lowercases the package
name. If the package name contains uppercase (e.g., `@Figma/Mcp-Server`), the
id becomes `web--figma-mcp-server`. The `MCPIdSchema` in `shared/ipc.ts:40`
requires `min(1).max(256)` — so it passes. But the id is then used as a
filename prefix in some MCP servers, and double-hyphens can confuse tools.
**Impact:** Low — functional but ugly IDs.
**Fix:** Strip leading/trailing hyphens from the id, or reject uppercase
package names early.

### H-10. `SubAgentManager` — `parentAbortHandler` is added with `{ once: true }` but removed manually
**File:** `src/main/agent/core/SubAgentManager.ts:93-97, 229-231`
**Detail:** `parentSignal.addEventListener('abort', parentAbortHandler)` is
called without `{ once: true }` (line 96), but the `finally` block calls
`removeEventListener`. If the parent signal fires *before* the `finally` runs,
the handler is still removed correctly. But if the parent signal is *not*
aborted and the sub-agent completes normally, the handler is removed in
`finally`. This is correct. **However**, if `parentSignal` is an
`AbortSignal.timeout()` that fires *during* the sub-agent's `await`, the
handler fires `ac.abort()`, which propagates into `Orchestrator.run()`, which
emits a `done` event with `reason: 'cancelled'`. The sub-agent's `result` is
then `{ success: true }` (line 180) because `lastText` was accumulated before
the abort. The parent session records a successful sub-agent result even
though the sub-agent was cancelled mid-execution.
**Impact:** False-positive success signal; partial tool side-effects are
reported as completed.
**Fix:** Check `ac.signal.aborted` after `orchestrator.run()` returns and
return a cancelled result if so.

---

## MEDIUM

### M-1. `safeOn()` global listener cap is global but the warning is channel-scoped
**File:** `src/preload/safeOn.ts:15-26`
**Detail:** `MAX_GLOBAL_LISTENERS = 200` is the cap. The per-channel warning
(`Max listeners (50) reached for ${channel}`) fires when a single channel
hits 50, but the global cap is 200. A renderer can subscribe to 4 channels ×
50 = 200 listeners and hit the global cap, but the per-channel warning won't
fire (each channel is below 50). The global cap warning fires only when a
*new* subscription would exceed 200, which is confusing because the per-channel
warnings were silent.
**Impact:** Confusing debugging if a renderer OOMs the main process by
subscribing to many channels.
**Fix:** Log both warnings; or use a single global cap with no per-channel cap.

### M-2. `TerminalService.createShell()` — shell process has no activity timeout
**File:** `src/main/services/TerminalService.ts:117-145`
**Detail:** A shell session lives until `kill()` is called or the app quits. If
the user closes the terminal panel without killing it, the shell process
lingers. There's no idle timeout.
**Impact:** Resource leak; orphaned bash processes accumulate.
**Fix:** Add an idle timer that kills the shell after N minutes of no input.

### M-3. `AgentDB.recordUsage()` — `updated_at` uses `Date.now()` but `created_at` also uses `Date.now()`
**File:** `src/main/db/AgentDB.ts:183-196`
**Detail:** Both `created_at` (in `createSession`) and `updated_at` (in
`recordUsage`) use `Date.now()`. This is correct but the column name
`updated_at` is misleading for an INSERT. More importantly, the
`ON CONFLICT` clause updates `updated_at = excluded.updated_at`, which is
the *same value* as the INSERT would have used. This is redundant but not a
bug.
**Impact:** None — just redundant SQL.
**Fix:** Drop `updated_at` from the INSERT column list; let the `ON CONFLICT`
clause handle it.

### M-4. `AgentDB` — no size limit on `long_term_memory` table
**File:** `src/main/db/AgentDB.ts:103-113`
**Detail:** The `long_term_memory` table grows unboundedly. The
`PipelineRunner` stores a `decision` entry for every pipeline stage
(`PipelineRunner.ts:155-161`). A single 10-stage pipeline run stores 10
entries. Over weeks of use, this table can grow to hundreds of MB. SQLite
handles this fine, but the `search()` query does a full table scan when
`ftsAvailable` is false (the LIKE fallback).
**Impact:** Slow LTM search on large tables.
**Fix:** Add a retention policy (e.g., keep top 1000 entries by
`importance * recency`).

### M-5. `fetchPage` in `SearchTools.ts` — response body is streamed but not cancelled on abort
**File:** `src/main/agent/tools/builtin/SearchTools.ts:228-238`
**Detail:** The `reader.read()` loop breaks on `done` but doesn't check
`ctx.signal.aborted`. If the user cancels the task mid-fetch, the loop
continues reading the full response body before returning.
**Impact:** Wasted bandwidth on cancellation; minor.
**Fix:** Check `ctx.signal.aborted` in the loop.

### M-6. `browserShared.ts` — shared page is never reset on navigation error
**File:** `src/main/agent/tools/browserShared.ts:15-20`
**Detail:** If `page.goto()` throws (e.g., net::ERR_ABORT), `page` is still
the old page object. The next call to `getSharedPage()` returns the stale
page. Subsequent `browser_navigate` calls try to `goto()` on the errored
page, which may throw again.
**Impact:** Browser tools become unreliable after a navigation error.
**Fix:** On error, set `page = null` so the next call creates a fresh page.

### M-7. `WebInspectorTools.web_edit_css` — CSS injection check is incomplete
**File:** `src/main/agent/tools/builtin/WebInspectorTools.ts:153`
**Detail:** The regex blocks `url()`, `@import`, `expression()` but doesn't
block `behavior:` (IE) or `-moz-binding:` (old Firefox) or `javascript:`
protocol in `url()`. Modern browsers ignore these, but `behavior:` can
execute HTA files on old IE. Since this is an Electron app (Chromium), the
risk is near-zero, but the comment says "CSS injection vectors" — the check
is incomplete.
**Impact:** Defense-in-depth gap; not exploitable in Chromium.
**Fix:** Add `behavior:` and `-moz-binding:` to the blocklist for completeness.

### M-8. `DesktopTools.desktop_click` — `runInput` for Wayland uses empty `x11Args`
**File:** `src/main/agent/tools/builtin/DesktopTools.ts:213-221`
**Detail:** `await runInput(x11, wl)` is called with `x11 = []` for Wayland.
`runInput` does `execa(bin, args, ...)` — with `args = []`, it runs
`ydotool` with no arguments, which errors. The `moveRes.ok` check catches
this and returns an error. The user sees "desktop_click failed: ydotool
failed: exit 1". This is correct but the error message is misleading
because the *move* failed, not the click.
**Impact:** Confusing error message; the user thinks desktop_click is broken
when it's just the Wayland move that failed.
**Fix:** In the Wayland branch, call `runInput([], wl)` directly and handle
the empty-args case specially.

### M-9. `VoiceEngine.handleAgentEvent` — `text_delta` during `thinking` transitions to `speaking`
**File:** `src/main/voice/VoiceEngine.ts:253-264`
**Detail:** When the agent emits its first `text_delta` during `thinking` state,
the engine transitions to `speaking`. But the agent's first text is often a
planning narration ("Let me look at…"), not something the user should hear
as TTS. The TTS playback starts on the next `text_delta`, so the user hears
the second sentence but misses the first.
**Impact:** Voice assistant starts mid-sentence.
**Fix:** Buffer the first text_delta and only start TTS after a short delay
or after a sentence boundary.

### M-10. `TelegramBotService` — `isAllowed()` returns `false` when `allowedChatIds` is empty
**File:** `src/main/services/TelegramBotService.ts:621-631`
**Detail:** If the user never configures `allowedChatIds`, the bot rejects
*all* messages. This is secure-by-default, but the bot also doesn't tell the
user *why* they're rejected — it just silently ignores the message. The user
sends a message, sees no response, and doesn't know if the bot is broken or
they're unauthorized.
**Impact:** UX confusion; not a security bug.
**Fix:** When `allowedChatIds` is empty, reply with a helpful message like
"Bot is not configured. Add your chat ID to Settings → Telegram."

### M-11. `MCPClient` — `StdioClientTransport` env is filtered but `config.env` is merged without filtering
**File:** `src/main/agent/mcp/MCPClient.ts:54-72`
**Detail:** The `ALLOWED_ENV` set filters `process.env`, but `config.env` is
merged into `mergedEnv` without any filtering. If the user adds an MCP server
with `env: { "LD_PRELOAD": "/tmp/evil.so" }`, that env var is passed to the
spawned stdio child.
**Impact:** LD_PRELOAD injection into MCP server processes. The MCP server
could be a malicious npm package the user approved, or a compromised catalog
entry.
**Fix:** Filter `config.env` through the same `ALLOWED_ENV` set, or at minimum
block `LD_PRELOAD`, `LD_LIBRARY_PATH`, and `DYLD_INSERT_LIBRARIES`.

### M-12. `MCPClient` — `StreamableHTTPClientTransport` headers include `config.headers` which may contain auth tokens
**File:** `src/main/agent/mcp/MCPClient.ts:91-93`
**Detail:** Custom headers from the MCP server config are forwarded to the
transport. If the user configures a server with `headers: { "Authorization":
"Bearer <token>" }`, that token is sent to the remote URL. This is by design,
but the token is stored in plaintext in `mcp-servers.json` and is visible in
the UI (the `mcpList` IPC handler returns `headers: undefined` — line 349 in
registerHandlers.ts — so the UI doesn't leak it, but the file on disk does).
**Impact:** Token at rest in plaintext.
**Fix:** Encrypt tokens at rest using OS keychain (electron-safeStorage or
keytar).

---

## LOW / OBSERVATIONS

### L-1. `setInterval` in `index.ts:139` is never cleared
The MCP reconnect `setInterval` runs for the lifetime of the app. It's not
cleared in `before-quit`. This is fine because the app is exiting, but it
could fire during shutdown and race with `mcpClient.disconnectAll()`.

### L-2. `app.on('activate')` calls `bootstrap()` again
**File:** `src/main/index.ts:313-319`
On macOS, clicking the dock icon with no windows calls `activate`, which
calls `bootstrap()`. The `bootstrapped` guard at line 67 prevents
re-initialization, but it *does* create a new `IslandController`,
`WorkspaceManager`, `ChatService`, etc. that are never used (the old ones
are still referenced by the IPC handlers). This is wasteful but not a bug.

### L-3. `SettingsStore.save()` — `permissions` is replaced, not merged
**File:** `src/main/settings/SettingsStore.ts:47-49`
If the user saves a patch with `permissions: { toolApprovalPolicy: 'auto' }`,
the entire `permissions` object is replaced. If there were other fields in
`permissions` (currently there aren't), they'd be lost. This is fragile if
new permissions fields are added.

### L-4. `Orchestrator` — `images.slice(0, 3)` caps at 3 images
**File:** `src/main/agent/Orchestrator.ts:233`
The comment says "TEXT-FIRST" but the image cap at 3 is arbitrary. If the
model supports vision and the tool returns 10 images, 7 are silently dropped.

### L-5. `PipelineRunner` — `topoSort` is recursive with no depth limit
**File:** `src/main/agent/core/PipelineRunner.ts:206-231`
A pathological pipeline with 1000 stages would overflow the call stack.
The current pipeline has 10 stages, so this is not a practical issue.

### L-6. `stt_server.py` — `transcribe()` runs in `asyncio.to_thread` but the model is not thread-safe
**File:** `stt_server.py:254`
`transcribe` is called via `asyncio.to_thread(transcribe, audio)`. If two
overlapping `transcribe` calls happen (e.g., a `partial` request while a
`final` is in flight), the same `WhisperModel` instance is used from two
threads. faster-whisper's CTranslate2 is not thread-safe. This can produce
garbled output or a segfault.
**Impact:** Race condition on the whisper model; can crash the STT server.
**Fix:** Add a per-connection mutex around `transcribe`.

### L-7. `tts_server.py` — `_run_generation` uses `loop.run_in_executor(None, next, gen, _SENTINEL)`
**File:** `tts_server.py:272`
The synchronous generator is advanced via `run_in_executor`, which calls
`next(gen)` in a thread. The Kokoro pipeline is a PyTorch model; calling
`next()` from a thread while the main thread is also interacting with the
model (e.g., via `cancel_event.set()`) is not thread-safe. In practice,
`cancel_event` is just an `asyncio.Event` and is set from the main thread,
so the actual cancellation is safe, but the generator's internal state
could be corrupted if two threads call `next()` simultaneously.
**Impact:** Potential garbled audio or crash under concurrent requests.
**Fix:** Don't use `run_in_executor`; instead, iterate the generator in the
async loop directly (it's synchronous but yields control via
`await asyncio.sleep(0)`).

### L-8. `tts_server.py` — `conn.generation_task` is not awaited on disconnect
**File:** `tts_server.py:414-418`
When the WebSocket disconnects, `conn.generation_task.cancel()` is called,
but the task is not awaited. The task may still be running when the
connection is torn down, and the `send_bytes` call inside the task will fail
with a closed WebSocket error. The `except WebSocketDisconnect` catches this,
but the error is logged as a normal disconnect.
**Impact:** Noisy logs; no functional issue.

### L-9. `tts_server.py` — `full_audio` accumulates in memory before being discarded
**File:** `tts_server.py:240`
`full_audio = []` accumulates all chunks for the entire generation. For a
long TTS request (e.g., reading a long article), this can be hundreds of MB.
The list is local to `_run_generation` and is GC'd after the function
returns, but peak memory usage is 2× the audio size.
**Impact:** Memory pressure on long TTS requests.
**Fix:** Remove `full_audio` accumulation; it's never used (chunks are sent
incrementally).

### L-10. `electron-builder.yml` — no `category` field
The Linux desktop entry won't have a category, so the app may appear in a
random menu section. Not a bug, just a polish issue.

---

## Summary

| Severity | Count | Key themes |
|----------|-------|------------|
| CRITICAL | 4 | MCP connect race, silent cwd misdirection, /tmp blanket allow |
| HIGH | 10 | JSON parse fragility, concurrency races, approval-skip on retry |
| MEDIUM | 12 | Resource leaks, thread safety, incomplete input validation |
| LOW | 10 | Polish, minor redundancy, non-critical races |

**Top 3 things to fix first:**
1. **C-2** — MCP reconnect race (stacking clients, leaking SSE sockets)
2. **C-3 / C-4** — `safeCwd()` silent misdirection + /tmp blanket allow
3. **H-6 / H-7** — `Session.run()` concurrency guard (orphan runs, can't cancel)

**Overall assessment:** The codebase is unusually well-defended for an
Electron app. The author has clearly done multiple security passes and the
code shows evidence of systematic threat modeling (the H-1..H-11, M-1..M-19
tags are a good sign). The remaining issues are mostly edge cases and
concurrency races that only manifest under adversarial or flaky conditions.

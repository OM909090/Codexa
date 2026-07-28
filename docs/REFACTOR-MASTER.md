# Codexa — End-to-End Map & Refactor Master Plan

Produced from a 10-agent parallel audit of `src/` (365 files, 283 production, 61 356 LOC + 82 test files).
Baseline at audit time: **787 tests pass**, 1 typecheck error, `npm run lint` passes.

Every claim below carries a `file:line`. Sections 1–11 are the MAP. Section 12 is the execution plan.

---

## 0. System shape in one page

```
┌─ renderer (3 windows) ────────────────────────────────────────────────┐
│  main (index.html)      island (island.html)    overlay (overlay.html)│
│  App.tsx → 9 hash routes  voice pill             click-through visuals │
└──────────────────────────── window.codexa ───────────────────────────┘
                     preload/index.ts  (contextBridge, sandbox:true)
        ┌───────── 91 invoke channels ──────┬── 36 push channels ───────┐
        ▼                                    ▲
   backend/ipc.ts  ──guard──▶ services       │ RendererFanout (only send site)
        │                                    │        ▲
        ▼                                    │        │
   di/Container.ts  ← createBackend.ts (sole composition root)
        │
        ├── chat/       ChatService → SessionService → Orchestrator
        ├── agent/      Orchestrator | OrchestrationService | SubAgentService
        │               AgentCommService | ToolRegistry (67 tools) | McpService
        ├── provider/   ProviderService → gateway → anthropic|openai wire
        ├── memory/     MemoryService WorkingMemory Episode Embedding Profile Recipe
        ├── knowledge/  KnowledgeService + KnowledgeExtractor (kg_* tables)
        ├── voice/      VoiceEngine → VoiceRuntime → Kokoro/Piper/Kitten (python)
        │               WakeWordEngine, SpeechToText (faster-whisper)
        ├── system/     DesktopControlRouter → {CuaDesktopController, DesktopController}
        ├── browser/    BrowserController (WebContentsView per workspace)
        ├── documents/  DocumentService (PDF via printToPDF, DOCX via docx)
        ├── services/   WhatsAppBridge (2331L) TelegramBridge (1151L) Terminal Search
        └── core/       EventBus DatabaseService(24 tables) ConfigService fileLogger
```

**The single best property:** all 127 IPC channels are declared, handled, preloaded and
fanned out with exact parity (mechanically verified). Nothing in CI asserts this.

**The single worst property:** ESLint has **no type-aware linting**, no `no-empty`, no
`no-floating-promises` — so **136 empty catch blocks, 84 no-op rejection handlers and 182
floating promises all pass `npm run lint` today**.

---

## 1. Memory / context / knowledge layer

### Built
| Tier | Component | File | Role |
|---|---|---|---|
| 0 | `MemoryService` | `memory/MemoryService.ts:84` | sliding window (400 turns) + deterministic section digest |
| 1 | `WorkingMemoryService` | `memory/WorkingMemoryService.ts:46` | the `write_todos` plan, persisted per scope |
| 2 | `LongTermProfileService` | `memory/LongTermProfileService.ts:41` | command stems + coding style |
| 3 | `EmbeddingService` + `LocalEmbedder` | `memory/EmbeddingService.ts:32`, `embedding/localEmbedder.ts:88` | offline fastembed vectors, SQLite cache |
| 4 | `RecipeService` | `memory/RecipeService.ts:61` | named re-runnable procedures |
| — | `EpisodeService` | `memory/EpisodeService.ts:36` | one episode per finished task, failure-first recall |
| — | `KnowledgeService` + `KnowledgeExtractor` | `knowledge/*` | kg_nodes/kg_edges/kg_node_sources property graph |
| — | `ContextAssembler` | `agent/context/ContextAssembler.ts:128` | the one seam that assembles + budgets everything |

`ContextAssembler.assemble()` (`:137`) is genuinely well-designed: compaction → 8 volatile
blocks → ONE shared token budget (`volatileBudget.ts:123`) admitted by priority → stable/volatile
system-message split for prompt caching.

### Dead wiring (defined, never consumed)
- `episode:recorded` emitted `EpisodeService.ts:83` — **zero listeners** anywhere.
- `KnowledgeRepository.recentTaskNodes:537` — never called, and queries `type='task'` nodes the extractor no longer creates → always `[]`.
- `ContextAssemblyInput.signal` declared `:91`, passed `Orchestrator.ts:486`, **never used** → the awaited embed at `:189` is uncancellable.
- Settings `memoryDigestTokenBudget` / `knowledgeContextTokenBudget` / `experienceTokenBudget` (`shared/settings.ts:363/366/369`) only widen an aggregate ceiling; the real blocks use hardcoded `1200`/`800`/`500`. **Changing them does nothing.**

### Top defects
1. `IdentityService.ts:149` `if (!text.trim()) return` means `MemoryService.reset()`'s `saveSummary(key,'')` (`:160`) **never erases the digest file** → after a restart the previous conversation's gist re-enters a "fresh" session.
2. `WorkingMemoryService.ts:95` LRU-evicts `plans` but leaves `hydrated` set → `planFor` returns `''` forever for that scope.
3. `ChatService.ts:277` `clearSessionMemory` drops the window but `sessionByKey` survives → `start()` takes the cached-session branch and never rehydrates. A workspace round-trip amnesias the conversation.
4. `KnowledgeService.ts:188` includes `'global'` scope for `workspace==='whatsapp'` → **"Your interests: Python, Docker…" leaks into an external contact's system prompt.**
5. `KnowledgeService.ts:134` `Promise.resolve().then(() => backfill())` defers by one microtask and then blocks the Electron main thread through 60 sessions × 300 messages × up to 300 regexes.
6. `EventBus.emit` is synchronous (`core/EventBus.ts:32`) → `KnowledgeService.onAgentEvent:87` and `LongTermProfileService.onAgentEvent:66` do **SQLite writes inline in the ReAct loop**, contradicting both files' doc comments.
7. `kg_nodes`/`kg_edges`/`kg_node_sources` have **no retention policy** — one node+edge per tool call, forever.
8. Embedding dimension never validated (`EmbeddingRepository.getMany:47` stores `dim` and never checks it; `LocalEmbedder.dimension:103` has no reader) → a silent model swap makes every `cosine` return 0 and semantic recall becomes a no-op reporting "enabled".

### Should be wired
`EmbeddingService.warm()` at boot + `Promise.race([embed, 400ms])` honouring `input.signal`;
bus handlers buffered into a ring drained on `setImmediate` in one transaction; `backfill`
chunked with `setImmediate` yields; the three configured budgets threaded down as `() => number`
getters exactly like `memoryWindowSize` already is (`createBackend.ts:334`); a `decay()` pass;
one `SessionService.hydrateMemory(key, sessionId)` replacing three near-duplicate rehydrate loops.

---

## 2. Provider / LLM layer

### Built
Two **wire adapters**, not two providers: Anthropic Messages and OpenAI-compatible.
`ProviderService.stream()` (`provider/ProviderService.ts:424`) is the single chokepoint:
empty-key short-circuit → model resolution → per-model cooldown → global semaphore →
auth headers → image preflight → tool-schema sanitize + local wire validation → retry ladder →
SSE parse → usage enrichment. `ProviderGateway` (`gateway.ts:459`) owns the **only two `fetch`
call sites** in the layer.

**Not implemented** despite partial recognition: Gemini (`modelRegistry.ts:~340` detects it, no
`generateContent` adapter), Ollama/LM Studio (detected by port, no adapter, and `:435` hard-rejects
an empty API key so a keyless local server is unusable), embeddings/rerank/image-gen (classified
then discarded at `useProviderControls.ts:89`).

### Top defects
1. **Parallel tool-call args cross-contaminate.** `openai.ts:246,266` emit `tool_input` with **no tool id**; `Orchestrator.ts:1006` appends to `pending[pending.length-1]`. Any provider that interleaves `tool_calls[].index` 0 and 1 writes tool 0's args onto tool 1 — confidently wrong actions, not errors.
2. **Truncation is invisible.** `finish_reason` (`openai.ts:226`) and `message_delta.stop_reason` (`anthropic.ts:257`) are never read → a `max_tokens` cut-off is indistinguishable from a clean finish.
3. **No mid-stream idle timeout.** `gateway.ts:554` bounds only header acquisition; a provider that sends headers then stalls hangs the turn until the user presses Stop.
4. **All subagent token spend is off the ledger.** `SubAgentService.ts:568` accumulates locally and never emits `agent:event` → `SessionService.ts:557` never fires. With `subAgentMaxParallel=4` most swarm spend is invisible.
5. **Cost math is wrong both ways.** `ProviderService.ts:758` bills `inputTokens*prompt`; OpenAI's `prompt_tokens` *includes* cached tokens (over-states), Anthropic's *excludes* cache reads and adds `cache_creation_input_tokens` which is declared (`types.ts:~124`) and never read (under-states).
6. **A local 60 s lockout for faults that are ours.** `isCooldownError` matches `'request_body_invalid'` (`wire.ts:196`) → a malformed-tool-schema bug of our own blocks that model app-wide for a minute.
7. **Anthropic `/models` can never succeed** — `gateway.ts:571` always sends `Bearer`; native Anthropic needs `x-api-key` + `anthropic-version`.
8. Retry backoff has **no jitter** (`wire.ts:118`) → six concurrent streams retry in lockstep and re-create the 429.
9. Provider image fetch bypasses the hardened firewall: `image.ts:274` bare `fetch` behind a hostname-only blocklist while `SafeFetch.assertPublicHost` + pinned dispatcher already solve DNS-rebind and TOCTOU.
10. Error bodies surfaced verbatim (`wire.ts:228` → UI → Telegram/WhatsApp relays); many gateways echo the key prefix.
11. `capabilitiesFor` (`:225`) is production-dead (not on `IProviderService`) while a drifted copy of the same reasoning-hint list runs in `useProviderControls.ts:18`.

### Should be wired
A `ProviderAdapter` interface (`provider/adapters/types.ts`) owning `matches`, `capabilities`,
`chatUrl`, `authHeaders`, `modelsRequest`, `buildBody`, `parseStream`, `classifyError`. Then
`resolveFormat`/`isNativeAnthropic`/`isOpenRouter` host-sniffing dies, `openai.ts:69,76,84` and
`anthropic.ts:95,117` gate on `adapter.capabilities`, and Gemini/Ollama become one new file each.

---

## 3. Connection / IPC / event layer

### Built (verified mechanically)
**127 channels = 91 invoke + 36 push.** All 91 have exactly one `ipcMain.handle` and one preload
caller. All 36 are in `RendererFanout.FORWARDS` (`core/RendererFanout.ts:12`) and have a preload
subscriber. `RendererFanout.broadcast` (`:80`) is the **only** `webContents.send` in main.
`contextIsolation:true`, `nodeIntegration:false`, `sandbox:true` on all three windows;
cert errors never bypassed; `<webview>` refused; webview guests rejected by `getType()`.

### Dead / broken wiring
9 invoke channels have **no renderer caller**: `app:ping`, `session:messages`, `usage:total`,
`usage:session`, `apps:list`, `mcp:list`, `voice:list-voices`, and two that are **live defects**:
- **`chat:cancel`** (`ipc.ts:299`) — there is no per-task cancel from the UI at all.
- **`permissions:get`** (`:310`) — while `permissions:set` IS used, so the composer's Ask/Full toggle has no source of truth to seed from.

`dep:check-result` is a **guaranteed startup race**: single emit at `createBackend.ts:961` inside
`await lifecycle.boot()` (`:710`), windows created at `:657` ~50 ms earlier, no seed getter → the
dependency-missing banner essentially never appears. Everything emitted between `fanout.start()`
(`:576`) and window creation (`:657`) is dropped with no log and no buffer.

### Type drift
- **`IEventBus` erases `BusEvents` entirely** (`contracts.ts:132`: `emit<K extends string>(event: K, ...args: unknown[])`). Drift already live: `TerminalService.ts:142` emits an *IPC channel constant* as a *bus event name*.
- `FORWARDS` exhaustiveness unenforced — a new renderer-facing event compiles while never reaching the renderer.
- **`str()` silently truncates at 100 000 chars** and is applied to megabyte payloads with now-unreachable 40 MB guards: `whiteboard:save` (`:162`) truncates a PNG data URL, the regex still matches, and `writeBinary` **writes a corrupt PNG**; `whiteboard:save-doc` (`:181`) truncates a `.tldr` to invalid JSON over the user's board.
- **Over-broadcast:** `getWindows = BrowserWindow.getAllWindows()` (`:575`) with no scoping → the 220×420 island pill and the offscreen PDF window receive `session:history` full transcripts and the entire `agent:event` token stream.

### Written-but-dead security controls
- `SecurityGateway.seal()` (`security/SecurityGateway.ts:98`) — **zero call sites**; the documented tamper-resistance does not exist.
- `IpcGuard.checkRate` is never called by the wrapper (`ipc.ts:65-79`) — **~63 of 91 channels are unlimited**; `DEFAULT_RATE_LIMIT` is stored and never consulted.
- `IpcGuard.checkPayloadSize` (`:171`) — **zero call sites**; no invoke payload is size-bounded (`chat:send` can carry ~204 MB of base64).
- `applySessionLockdown()` (`windows/lockdown.ts:187`) — **zero call sites**; its permission/header policy never applies.
- `overlay.html` is missing from both trusted-sender allow-lists (`IpcSenderGuard.ts:34`, `lockdown.ts:7`, `main/index.ts:57`) while loading the same privileged preload.
- `ApprovalService.prompt` (`chat/ApprovalService.ts:88`) has **no timeout and no pending-approvals getter** → a missed push hangs the agent turn indefinitely.

---

## 4. Tools layer + MCP

**20 factories → 67 tools.** Zero zod anywhere: every `inputSchema` is a hand-written JSON-Schema
literal forwarded verbatim to the provider and **never enforced at runtime** — each `run()`
re-checks args ad hoc via `num()`/`String(x ?? '')`, which is the origin of the whole coercion
bug class.

**Effective approval reality** (`chat/ApprovalService.ts:38`): a prompt appears only if
`workspace ∈ {assistant, code}` AND `destructive` AND Full-Access off. `telegram`/`whatsapp` are
hardcoded permanent full-access (`createBackend.ts:192`) → **no tool ever prompts there.**

### Critical
1. **A WhatsApp contact can drive the owner's authenticated browser with zero approval.** `BrowserTools.ts:26,48,69,83,101,120,141,156,168,180,196,210,229` all list `'whatsapp'` while the file's own comment at `:15-19` asserts exclusion.
2. **`run_command`'s credential deny-scan is disabled exactly on the untrusted surface.** `ShellTools.ts:87` `full = isFullAccess(ws)` is true for whatsapp → `cat ~/.ssh/id_rsa` works from a contact thread despite FileTools' hard isolation (`FileTools.ts:51`).
3. **`run_swarm` edits code and git-commits but is `destructive:false`** (`OrchestrationTools.ts:31` vs `:53`).
4. `browser_click/type/key/scroll` (`BrowserTools.ts:136-192`) take unvalidated args with no vision gate; `num()` turns junk into `0` → a false "Clicked page at (0.000, 0.000)".
5. Tool timeout **does not cancel** — `ToolRegistry.ts:161` resolves the race and swallows the late rejection, so a timed-out `write_file` still writes.
6. Uncapped results: `browser_extract_text` (`:70`), `desktop_snapshot` (`DesktopTools.ts:441`), `whatsapp_group_info` (`MessagingTools.ts:234`), and the full `tool_result` is emitted over IPC (`Orchestrator.ts:1184`) *before* `capLiveResult`.
7. Errors reported as success: `WhiteboardTools.ts:127,131` (no `isError`), `FileTools.ts:194` (batch of 20 all-fail is `isError:false`), `DesktopTools.ts:399`, `BrowserTools.ts:52`.

**MCP is the best-hardened subsystem in the repo**: 20-server cap, command+env validator,
DNS-resolving `assertPublicHost` for remote, 30 s handshake and listTools races, deep schema
sanitize to an allow-listed JSON-Schema subset, description bounding, destructive-by-default
unless `readOnlyHint`, global 600/min + per-server 120/min, 1 MiB text / 5 MiB×10 image caps,
`onclose`/`onerror` unregister-by-prefix. Remaining gaps: un-timed `client.close()` (`:466`) can
hang quit, serial `disconnectAll` (`:473`), `cwd` never path-validated, and per-workspace scoping
is **unreachable from the UI** because the IPC sanitizer drops `workspaces` (`backend/ipc.ts:376`).

### What the agent CAN do
Read/write/edit/list files (jailed, batch 20, 5 MiB budget) · arbitrary shell with 10-min budget,
process-group kill, scrubbed env, truncate-not-fail output · recursive substring code search ·
8-way parallel SearXNG search + SSRF-hardened page extraction · drive the real desktop (screenshot
incl. per-window, click/drag/slide/scroll/move/type/key, window list/focus/query, a11y tree,
engine switch) · drive an embedded browser (http(s) only, element snapshot, click-by-ref, fill,
type, key, scroll, back, reload) · create PDF/DOCX from Markdown with embedded images, extract
text from PDF/DOCX · stream a live artifact pane · draw + read editable tldraw diagrams · send
real WhatsApp/Telegram text and media, resolve contacts, read group rosters · persist durable
memory/profiles/recipes, query the knowledge graph with privacy filtering · delegate to ≤8
subagents over a dependency DAG, to a repo-wide swarm that can fix + commit, and relay tasks
across workspaces · maintain a persisted plan · call any tool from ≤20 MCP servers.

### What it CANNOT
Speak (`say` is registered at `createBackend.ts:348` then **always filtered** at
`Orchestrator.ts:935`) · delete/move/copy/mkdir (no tool — only via shell) · regex or glob search
(substring only, `SearchTools.ts:66`) · write binary (NUL rejected) · read a line range in batch
mode · use an interactive shell or send stdin · get a structured exit code (`ShellTools.ts:158`) ·
cancel/poll a long-running tool or get partial results · screenshot-free coordinate clicking on
desktop (gated) while the browser pixel-click has **no such guard** · open tabs, manage
cookies/downloads/dialogs, upload files, execute JS in the browser · send email or make an
arbitrary HTTP request with method/body · read/convert/resize images · query a DB or JSON-path
data · manage MCP servers or install skills (no self-extension) · search its own past
conversations · run git as structured data · retry, dry-run, or cache any call.

---

## 5. Controls layer (desktop / browser / CUA)

Two engines behind one `IDesktopController`, routed by `DesktopControlRouter` (`system/DesktopControlRouter.ts:32`):
`CuaDesktopController` (background, one `cua-driver` process **per action**, `:99`) and
`DesktopController` (foreground xdotool/wmctrl/ImageMagick, X11-only).

### The largest gap: **no action verification anywhere**
`DesktopTools.ts:197` returns the literal `Clicked at (x,y)` regardless of outcome; both engines
return `void`. There is no before/after comparison, no settle-and-reground loop, no evidence.
The only feedback is the model voluntarily re-screenshotting.

### Other defects
- `CuaDesktopController.elementSourceAvailable(): true` is **hardcoded** (`:344`) → ungates pointer tools for no-vision models even when `elementTree()` fails.
- The foreground a11y bridge is a permanent stub (`DesktopController.ts:38-43` `available: () => false`) → `desktop_snapshot` in foreground mode is a dead path.
- **cua `scale_factor` is parsed and thrown away** (`cuaProtocol.ts:178` vs `:59`) → every HiDPI background click is off by the scale factor. cua screen size is cached for process lifetime (`:145`) and the screenshot reports `get_screen_size` dims instead of the PNG's (`:169`) even though `pngSize` is imported.
- `desktop_type` caps at 2000 chars (`DesktopTools.ts:8`) but at `--delay 12` that is ~24 s against a 10 s execFile kill (`DesktopController.ts:374`) → >~800 chars is killed mid-type.
- No `AbortSignal` reaches any desktop/browser tool. Daemon stderr is `stdio:'ignore'` (`CuaDriverService.ts:72`). Readiness is an English substring match `/daemon is running/i` (`:236`). `ensureSession` sets `sessionReady` even on failure (`:136`). No disposer for `desktop`, `browser` or `cuaDriver`.
- cua path bypasses key validation entirely (`cuaProtocol.ts:141`) while foreground validates a chord allowlist and refuses session-seizing combos (`DesktopController.ts:437-490`) — and neither refuses `alt+F4`/`ctrl+q`/`ctrl+w`.
- **Telegram-driven desktop control is never approval-prompted** — desktop tools include `'telegram'` (`DesktopTools.ts:100`) and `ApprovalService.ts:41` auto-approves non-UI workspaces. A remote chat message drives mouse and keyboard.
- Duplicated primitives: `clamp01` ×3, PNG header parse ×2, child-env builder ×3 — which is exactly how the two engines' screenshot-dims and cache behaviour diverged.
- `desktopControl` settings are snapshotted once at boot (`createBackend.ts:237`) → toggling `cuaEnabled` is inert until restart, silently.

---

## 6. Voice layer — latency is the headline

### Pipeline
`getUserMedia 48k` → AnalyserNode RMS @50 ms → `MediaRecorder(webm, 1 s)` → endpoint →
base64 → IPC → `VoiceEngine.ingestAudio` → **temp webm → ffmpeg spawn → temp wav** → persistent
whisper worker → guards → **650 ms aggregation debounce** → `chat.start` → LLM →
`flushSentences` first-phrase break → `VoiceRuntime.pump` (LOOKAHEAD 2) →
**`plugin.initialize()` cold python spawn** → worker writes temp WAV → node reads + rm → base64
`voice:audio` → `decodeAudioData` → 90 ms crossfade.

### Latency budget (measured against the code)
| Stage | Streaming? | Cost | Cause |
|---|---|---|---|
| VAD endpoint | polling | **900 ms** (+1600 ms on the first utterance) | `settings.ts:191`; `IslandView.tsx:81` `useState(2500)` |
| webm→ffmpeg→wav | **batch** | 60–160 ms + spawn | `SpeechToText.ts:338-345` |
| Whisper full utterance | **batch** | 400–1200 ms | `SpeechToText.ts:113` |
| **aggregation debounce** | timer | **650 ms dead air** | `VoiceEngine.ts:428` |
| LLM TTFT | streaming | 400–1500 ms | — |
| first-phrase gate | streaming ✅ | 150–500 ms | `VoiceEngine.ts:1181`, thresholds `:31,:34` |
| **TTS cold start** | **blocking** | **3000–15000 ms** | `VoiceRuntime.ts:177` is the ONLY `initialize()` call site; Kokoro emits `ready` at `KokoroPlugin.ts:110` *before* building `KPipeline` lazily at `:101` |
| WAV via temp file | blocking | 10–40 ms + 2 disk hops | `PythonWorkerPlugin.ts:88,105,111` |
| decode + 90 ms overlap | blocking | 10–40 ms | `useVoicePlayback.ts:99,128` |

**Warm ≈ 3.0–5.4 s end-of-speech → first audio. First turn of a session: +3–15 s.**

Verdicts on the classic anti-patterns: TTS waiting for the full LLM response is **NOT** present
(genuine sentence streaming + generate-ahead — the strongest part of the layer). Python cold start
per request is avoided for STT/TTS but **ffmpeg is spawned per utterance**. STT *is* warmed
(`VoiceEngine.ts:226,248,343` → `warmupStt`); **TTS has no warmup command and no warm call
anywhere** — that is the single biggest win. The audio cache (`runtime/Cache.ts`) is in-memory
only, cleared on dispose, never pre-populated, keyed on exact LLM text — so its docstring promise
("Good morning." instant) can hold twice in one session, never across restarts.

### Two 8-second silent stalls
1. `useVoicePlayback.ts:82` — a clip decode failure `console.warn`s and leaves `everPlayed` false, so `maybeIdle()` never notifies and main waits `PLAYBACK_DRAIN_SAFETY_MS` (`VoiceEngine.ts:59`).
2. `useVoicePlayback.ts:173` — Web Speech with zero voices never notifies idle either.

### Human-likeness gaps
Barge-in is **off by default** (`settings.ts:184`) → out of the box the assistant cannot be
interrupted by voice. No barge-in while *thinking* (`VoiceEngine.ts:843` requires `status==='speaking'`).
No backchannel/filler — 3–5 s (up to 20 s cold) of total silence; only 3 earcons. Emotion is
inferred (`EmotionAnalyzer.ts:36`) then reduced to a rate multiplier — it never reaches the model.
**Natural pauses are actively destroyed**: `CROSSFADE_S=0.09` with `start = max(now+0.02, scheduledEnd - CROSSFADE_S)`
*overlaps* sentences by 90 ms where humans pause 150–400 ms → breathless run-on delivery, plus
clipping from two unity-gain clips into `master.gain=1`. Echo policy is over-broad: 15 s window ×
0.6 token overlap means the user cannot repeat back anything the assistant just said.
Silent mid-reply engine/voice fallback (`VoiceRuntime.ts:186`) can change speaker mid-paragraph.
Ambient noise while thinking **cancels the in-flight reply** (`VoiceEngine.ts:701,710`).

### Dead voice surface
`speakAllReplies`, `personality`, `wakeQueueMax`, `profiles` are settings nothing reads;
`wakeQueue` is never pushed to so the island's "N queued" can only show 0;
`shouldQueueIslandTranscript` is tested (`transcriptGuards.ts:69`) and never called;
the acoustic wake word is dead while the island is open (`VoiceEngine.ts:745`).

**Target: ≤900 ms warm, ≤1.3 s first turn** — endpoint 900→350, AudioWorklet 16 kHz PCM (delete
ffmpeg), interim STT as authoritative partials + tail-only final, aggregation off the critical
path, first-phrase 16/90→8/45, TTS warmup, PCM over stdout, +120 ms gap instead of −90 ms overlap.

---

## 7. Logging / errors / monitoring

### What exists and is good
`AppError` envelope (`shared/types.ts:332`) + `reportError` (`core/ErrorReporter.ts:60`) + the
`app:error` bus event + `RendererFanout` forwarding + `useBackgroundActivity.ts:188` toast mapping.
`channel:health` spine with a passive `ChannelHealthRegistry` and a seed getter.
A rotating 0600 file log (`core/fileLogger.ts`, 10 MB × 5). `logEvent` with key redaction.
Both `uncaughtException` and `unhandledRejection` handlers (`main/index.ts:42`).
`LifecycleManager` per-hook try/catch → `reportError('lifecycle.hook_failed')`.

### The failure is adoption and enforcement
| Metric | Count |
|---|---|
| catch blocks | **463** |
| …with no error binding (`catch {`) | **263** (56.8%) |
| **empty catch bodies** | **136** |
| catch bodies that are only `log.*` | **65** (30 at `.error`, 4 at `.debug`) |
| **no-op rejection handlers** `.catch(() => {})` | **84** |
| `void expr` with no `.catch` | **182** |
| `reportError` call sites | **22** → **4.8% of catches** |
| `Result<` occurrences | **0** |
| renderer files using `createLogger` | **0** |
| renderer `window.onerror` / `onunhandledrejection` | **0** |
| error boundaries | 1 class, **1 of 3 roots** wrapped |

**Highest-blast-radius silent failures:** `ConfigService.ts:82,89,123` (settings silently revert to
defaults) · `ConfigService.ts:206,219,222` + `DatabaseService.ts:35,54,57,64,65` +
`IdentityService.ts:93,94,95,338,355` (**chmod 0600/0700 failures swallowed — the settings/db may
stay world-readable and nobody knows**) · `PathValidator.ts:230,268` (**a symlink check that fails
open** — the catch absorbs EACCES/ELOOP, not just ENOENT) · `SafeFetch.ts:405,533` (SSRF guards) ·
`ToolRegistry.ts:161` (**every tool-execution rejection discarded**) · `MarketplaceService.ts:215`
(**every MCP reconnect failure silent**) · `ProviderService.ts:300,368` ("no model available" with
zero diagnostics) · `SubAgentService.ts:744` at `log.debug` (**a sub-agent's result is lost and the
log line is invisible without `CODEXA_DEBUG`**) · `useFullAccess.ts:28,39` (the security toggle
silently reverts) · `WhiteboardCanvas.tsx:208,232` (**silent data loss on a user document**) ·
`fileLogger.ts:45` `catch { written = 0 }` (**silently disarms rotation against an oversized file**).

**Structurally wrong:** the 8 async boot hooks (`createBackend.ts:611,625,626,630,635,638,640,644`)
all `void` their promise or defer into `setTimeout`, so `LifecycleManager`'s `await hook.fn()` +
`onHookError` → `reportError` **can never fire for any of them**.

### Root cause
`eslint.config.js:22` has `parserOptions: { ecmaFeatures: { jsx: true } }` only — **no `project`,
no `projectService`**, so `no-floating-promises` and `no-misused-promises` cannot even be enabled.
`no-empty` is absent (only `no-empty-function`, which does not cover catch blocks).
`no-console` explicitly allows `warn`/`error`. `src/__tests__/**` (82 files) is unlinted.

---

## 8. Renderer UI

9 routes, all fully implemented, zero placeholders. `theme.css` (691 lines) is a genuinely strong
token set: 13+9+7 palette, 16 glass-layer tokens, 13 type sizes, 18 spacing, 16 radius, 10-step
z-scale, 60 light-theme overrides.

### The problem is adoption
| Token group | Defined | Consumers outside theme.css |
|---|---|---|
| `--cdx-card-*` | `:400` | **0** |
| `--cdx-input-*` | `:395` | 1 file |
| `--cdx-btn-height-*` | `:388` | 1 file |
| `--cdx-skeleton-*` + `.cdx-skeleton` | `:415,:569` | **0 — zero skeleton loaders exist** |

**Live bug: three conflicting global `.cdx-panel` definitions** — `Dashboard.css:118` (glass +
padding), `KnowledgeView.css:210` (glass, no padding), `OrchestratorView.css:230` (**not glass**,
`bg-surface`, `overflow:hidden`). All CSS is global; import order in `App.tsx:37-44` makes
Orchestrator's variant win, so Dashboard and Knowledge panels are **silently losing glass and padding today.**

**9 undefined tokens across 24 sites** (`--cdx-surface`, `--cdx-text`, `--cdx-border`, …) always
fall through to literal fallbacks, so those panes are frozen at dark-mode values and ignore the
theme + accent setting. `Dashboard.tsx:400` has **no fallback** → invalid declaration, no border.

**Hardcoded bypasses:** 41 raw hex, 148 raw `rgba()`, 38 raw `font-size:Npx` (off-scale
9/9.5/10/10.5px), 335 raw padding/margin/gap, 37 raw border-radius, 28 ad-hoc transition durations.
`IslandView.tsx:12-16` holds the entire voice-state palette as hardcoded JS hex.
`Dashboard.css:8-10` **overrides `--cdx-accent-400/500/600` globally**.

**1 button system + 21 bespoke button classes, 8 distinct heights.** 4 different modal patterns —
and `Modal.tsx` (the only accessible one, with Radix focus trap) has **0 uses**, while
Marketplace's AddServer dialog is a plain div at `--cdx-z-modal` with **no role, no aria-modal, no
Escape, no focus management**. ~500 lines of dead UI: `ActivityPanel`, `WorkspaceUsage`,
`ContextMeter`, `useUsage` — all 0 uses.

**Performance:** `KnowledgeView.tsx:405` `forceRender` driven by a RAF loop `:441` until
`alpha<0.02` at `*=0.985` → **≈260 full re-renders of up to 500 SVG nodes ≈ 4.3 s** per filter
change, plus one per pointermove `:519`, and it mutates refs **during render** (`:409`) which is
unsafe under React 19 + StrictMode. `MessageList.tsx:262` is **not virtualized** — one live
framer-motion node per timeline item, uncapped, and `Item`/`NoticeRow`/`InlineApproval` are
unmemoized so every token re-renders all of them.

**Async surface matrix: 0 skeletons across 33 surfaces, 11 with no loading state, 2 that lie**
(`MarketplaceView.tsx:72` and `KnowledgeView.tsx:311` both say "nothing here" while data is in
flight — Knowledge even destructures `loading` at `:114` and never renders it), **zero optimistic
updates anywhere**, and 34 silent `.catch(() => undefined)` sites across 23 files.

**Contrast:** `--cdx-text-muted` ≈3.9:1 (**fails AA**, 86 uses) and `--cdx-text-faint` ≈2.3:1
(**fails AA and AA-large**, 27 uses) — and `text-faint` is systematically paired with the 10px
`--cdx-text-micro`, so the smallest text is the least readable. `overlay.tsx` **does not import
theme.css** → no tokens and no reduced-motion on a fullscreen layer shown during desktop control.

**z-index:** raw `40` twice on the same anchor (`Composer.css:267`, `ContextGauge.css:30`), raw `60`
(`PaneClip.css:4`), a three-way tie at `1000`, `3000` invented outside the scale (`BootOverlay.css:9`),
and the palette (1500) renders **above** `aria-modal` dialogs (1000).

Below `max-width:900px`, `Dashboard.css:76` sets `.cdx-dash__secondary{display:none}` →
Sessions, Agent Comms, Recent tasks and Files become **permanently unreachable**.

---

## 9. Agent loop, swarm, inter-agent comms

### The agent loop
Three nested loops in `Orchestrator.ts`: auto-resume driver (`:879`, `maxResume=2`) → ReAct step
loop (`:606`, `maxSteps=500`) → per-step tool dispatch (`:731`). Genuinely good: parsed-once tool
inputs reused for both the recorded `tool_use` and execution (`:665`), index-stable `toolResults`
preserving 1:1 pairing (`:731`), order-preserving pre-pass with a 512 KiB input gate and loop
detection (`:770`), consecutive parallel-safe batching that never reorders across a mutation
(`:809`), 50 ms text coalescing with `flushText()` before every non-text event, `__`-key stripping
before trusted injection (`:1104`), abort re-checked after approval resolves (`:1176`).

### Duplicated responsibility (named)
1. **The ReAct loop exists twice** — `Orchestrator.runReactLoop` (`:606`) and `SubAgentService.runOne` (`:426`) — and they have **diverged**. The subagent copy lacks parallel-safe batching, the 512 KiB input gate, secret redaction of live context, `capLiveResult`, `frame` emission and the artifact mirror. Two loop detectors with different semantics (ring buffer + exemptions vs 3-in-a-row, no exemptions) mean a subagent polling screenshots is loop-broken where the parent is not.
2. **Two token accountants that don't know about each other** — `TokenBudget` (per *attempt*, 2M) and `tokenCounts` (per parent task, 4M). A parent can burn 4M subagent tokens while its own `tokenBudget.total` reads ~5k.
3. **Two schedulers** — `SubAgentService.schedule` (real DAG + semaphore) and `OrchestrationService.scheduleFixWaves:557` (file-disjoint packing), where the latter's output is re-scheduled by the former.
4. **Three owners of the parent task id** — `ChatService` mints it, `SubAgentService` keys budgets by it, and `OrchestrationService` **invents its own** `randomUUID()` (`:130`) for UI-initiated runs, which corresponds to no real task, so nothing can cancel it and `persistResults` writes unjoinable rows.
5. Episodes recorded twice per subagent (`SubAgentService.recordEpisode:697` + `Orchestrator.doneWith:583`) at inconsistent granularity.

### Swarm capability, answered honestly
- **Concurrency:** sub-agents 4 by default (real semaphore `:302`, blocked agents free their slot `:317`). Top-level: one per conversation key, unbounded across keys. **Swarm runs: exactly one process-wide** — `begin()` calls `cancel()` (`:194`), so a second `run_swarm` **silently kills the first**, and the first caller then returns a summary computed from the *second* run's state (`:250`).
- **Scheduler:** real for sub-agents (validated DAG, cascade-fail, fail-closed on unknown deps and cycles, tested). **Spawn-and-hope at the swarm level** — `scheduleFixWaves` is greedy first-fit by filename, so every distinct-file finding lands in wave 0 and the documented contract-first ordering **is a no-op**.
- **Budgets:** spawn cap 40/task ✅, token budget 4M/task ✅ (checked per step, tested). **No swarm-level budget.** **Deadline: NOT IMPLEMENTED** — no wall-clock bound anywhere in the three services. A `deep+fix` swarm can run for hours.
- **Shared state:** there *is* a blackboard — the artifact table — used deliberately (mappers publish `contract:<fp>:<slice>`, fixers receive upstream contracts, versions retained). But it is **untyped** and **scope-inconsistent**: subagents write `__scope = workspace` (`SubAgentService.ts:605`) while the parent writes/reads `__scope = memoryKey` (`Orchestrator.ts:1110`) → in `assistant#voice`, `whatsapp#<jid>` or any relay lane, **the parent cannot read the artifacts its own subagents wrote.**
- **Sub-agent ↔ sub-agent messaging: NOT IMPLEMENTED.** And `message_agent` is **missing from `SPAWN_TOOL_NAMES`** (`:32`), so a sub-agent can relay to another workspace agent which can itself spawn a swarm — unbounded indirect recursion charged to no budget.
- **Write conflicts:** prevented *by scheduling only*. The `OrchLock` table is **advisory UI bookkeeping** — nothing in the write path ever reads `this.locks`, and `acquireLock:599` silently no-ops on contention. Detection is basename-keyed (`subAgentReport.ts:39`) → `a/index.ts` vs `b/index.ts` is a false conflict, and only a literal `input.path` on a destructive tool is counted.
- **Hang:** a `provider.stream` that stalls inside a sub-agent has **no wall-clock timeout**, and `spawn_subagents` is `longRunning:true` so the registry timeout is bypassed → `spawnBatch` never returns and the parent turn hangs until the user hits Stop.
- **Cancellation:** genuinely good and end-to-end by signal threading, with three gaps — `AgentCommService.reportContactReply:338` fires a relay with **no signal at all** (unkillable), the UI swarm's synthetic task id has no cancel handle, and in-flight sub-agents finish their current tool.

### The bug that corrupts conversations permanently
`Orchestrator.ts:696` writes the assistant turn (with `toolUses`) to durable memory and the
transcript. Three paths return **before** the matching `tool_result` is written: `:713` (token
budget), `:813` and `:843` (abort). `MemoryService.compactToTokenBudget` only repairs orphans at
the **front** of the window (`:186`), never a trailing one. The next turn's `rebuildMessages()`
therefore replays `tool_use` with no `tool_result` → Anthropic 400 / silent protocol corruption —
and the `context_exhausted` path feeds straight into auto-resume (`:884`), which **re-sends exactly
that broken history.**

Also: `LoopDetector` and `TokenBudget` are constructed **inside** `runReactLoop` (`:607`), which
auto-resume re-enters up to `maxResume` times → real worst case is 3 × 500 steps and 3 × 2M tokens,
and a detected loop is forgotten on resume.

`src/evals/*` is a complete three-stage harness (deterministic gates → LLM judge with
evidence-before-score and different-family assertion → weighted rubric with per-dimension floors)
that is **entirely unwired** — zero imports outside `src/evals/`, no npm script.

---

## 10. Documents, artifacts, persistence, bridges

**WRITE formats: PDF only (Chromium `printToPDF`, not a PDF lib), DOCX (`docx@9.7.1`), and raw
bytes.** No xlsx anywhere. **READ: PDF (`pdf-parse`) and DOCX (`mammoth`)** — so the layer can read
a .docx but **cannot edit one**; `createDocx` always builds a fresh `Document` from Markdown.
Markdown **tables are styled in `DOC_CSS` but never parsed** (`documents/markdown.ts`) → every
generated PDF renders them as literal pipe text.

Two separate pipelines: explicit `create_pdf`/`create_docx` (**no DB record at all**) and the
streamed `render_document` artifact (renderer-side reducer + a user-triggered export).

**Highest-severity document bug:** WhatsApp document and whiteboard output goes to the **shared
workspace root, not the per-contact folder** — `DocumentService.ts:84` via `createBackend.ts:290`
applies `perUserSubdir` only to *image lookup*, never the output path. Contact A's `create_pdf`
output is readable by contact B via `read_document` and sendable via `whatsapp_send_media`. All
WhatsApp contacts also share one `whiteboard.tldr`.

**Persistence:** there is **no real per-step migration ledger** — one gate
`if (current < SCHEMA_VERSION=24)` (`DatabaseService.ts:93`) runs ~25 `CREATE TABLE IF NOT EXISTS`
+ ~40 indexes + 10 `addColumnIfMissing` + a data-cleanup `DELETE`, then stamps the version at
`:674`. The "N→M" comments are documentation only; the v17 dedup `DELETE` re-runs on every upgrade;
there is no downgrade guard. WAL/FK/busy_timeout are on, statements prepared once, the whole
migration is one transaction. **24 tables; 7 unbounded** (sessions, messages, artifacts,
artifact_versions, subagent_results, kg_nodes, kg_edges) — `artifact_versions` is worst, storing a
full 2 MiB content copy per overwrite forever. `messages.session_id` has **no FK**, so session
deletion is two unprotected statements that can orphan rows.

**Bridges:** WhatsApp has a genuinely strong reliability story — two-tier zombie detection with an
active authenticated probe (`checkLiveness:` + `probeConnection:`), a durable per-JID outbox with
suffix-only requeue, four independent dedup layers, a quarantine state machine, fail-closed
authz, `connGen` guarding against resurrecting an unlinked socket. **Telegram is materially
weaker:** no durable outbox (replies dropped after 3 retries), no persisted polling offset, no
dedup, no send rate limiting, and an empty allowlist **auto-pairs the first sender**.

`WhatsAppBridge.ts` crams **18 distinct responsibilities** into 2331 lines. Proposed split, ordered
by risk: `WaOutbox` (701 lines of existing tests) → `WaContacts` → `WaGroups` → `WaHistory` →
`WaQuarantine` → `WaMedia` → `WaTurnRunner` → `WaSocketManager` (last — the `connGen`/zombie
invariants are the subtlest code in the repo).

Also: `writeBinary` has **no temp+rename** (whiteboard corruption on a crash mid-write);
agent-initiated `sendMessage` **bypasses the rate limiter entirely**; dead letters are write-only
(attempts always 1, no consumer); Baileys creds, the bot token and identity memories are all
plaintext with **no `safeStorage`**; every better-sqlite3 call plus IdentityService's full-file
memories rewrite is **synchronous on the Electron main thread**.

---

## 11. Cross-cutting summary — the ten things that matter most

> **Status note.** Item 1 is fixed (Wave 0) and the reporting/observability half of this list is
> covered by Wave 2 — see §12 for exactly what landed. Items 2, 3, 5, 6, 8, 9, 10 are still open and
> belong to Waves 3–5; item 4 (voice) is owned by a separate track. Each entry below is kept as
> originally written so the diagnosis stays readable next to the fix.

1. ~~**ESLint has no teeth.**~~ **FIXED (Wave 0).** Type-aware linting is on, with
   `no-empty(allowEmptyCatch:false)`, `no-floating-promises(ignoreVoid:false)`,
   `no-misused-promises` and a `no-restricted-syntax` guard against both bindless catches and no-op
   rejection handlers. Tests are linted too. `lint:strict` fails on any warning, so the remaining
   backlog is measurable rather than invisible: 651 warnings at Wave 0, **542 after Wave 2**.
2. **Tool-protocol corruption survives restarts and is re-sent by auto-resume** (`Orchestrator.ts:696/713/813/843`).
3. **Parallel tool-call arguments cross-contaminate** (`openai.ts:246` + `Orchestrator.ts:1006`).
4. **TTS has no warmup** → a 3–15 s silent cliff on the first voice turn, plus 1.55 s of unconditional timer dead air per turn and two separate 8 s silent playback stalls.
5. **A WhatsApp contact can drive the owner's browser and read `~/.ssh` with no approval** (`BrowserTools.ts` workspace arrays + `ShellTools.ts:87`).
6. **No wall-clock deadline anywhere** in Orchestrator / SubAgentService / OrchestrationService; a stalled sub-agent stream hangs the parent turn forever.
7. **Four written-but-never-called security controls**: `SecurityGateway.seal`, `IpcGuard.checkRate`, `IpcGuard.checkPayloadSize`, `applySessionLockdown`.
8. **`str()` truncation writes corrupt PNGs and invalid `.tldr` over user documents** (`backend/ipc.ts:162,181`).
9. **Three conflicting `.cdx-panel` definitions** silently strip glass and padding from two views; 0 skeletons across 33 async surfaces; a RAF loop doing 260 full re-renders of 500 SVG nodes.
10. **WhatsApp per-contact document isolation is broken** — generated documents land in the shared root.

---

## 12. Execution plan

Ordered so each wave makes the next safe. Risk is per-item.

### Wave 0 — Enforcement (nothing else sticks without it)
| # | Change | Files | Risk |
|---|---|---|---|
| 0.1 | Fix the typecheck error | `__tests__/whatsapp-offline-inbound.test.ts:114` | low |
| 0.2 | Type-aware ESLint + `no-empty(allowEmptyCatch:false)` + `no-floating-promises(ignoreVoid:false)` + `no-misused-promises` + `no-restricted-syntax` on `CatchClause[param=null]`; lint tests | `eslint.config.js` | med |
| 0.3 | Renderer `window.onerror`/`onunhandledrejection` + `ErrorBoundary` on island & overlay + per-view boundary | `renderer/*/{main,island,overlay}.tsx`, `App.tsx` | low |
| 0.4 | Renderer-aware `createLogger` batching to `log:client`; `ErrorBoundary` logs through it | `shared/logger.ts`, `backend/ipc.ts` | low |
| 0.5 | Redact log lines through `redactSecretsInText` in the file sink | `core/fileLogger.ts` | low |

### Wave 1 — Voice: lightning + human (user's #1)
| # | Change | Expected win | Risk |
|---|---|---|---|
| 1.1 | `cmd:'warmup'` in all three TTS workers + `PythonWorkerPlugin.warmup()` + `VoiceRuntime.warm()` called from `enterIslandMode`/`start` | **3000–15000 ms** first turn | low |
| 1.2 | Fix both 8 s silent stalls (`useVoicePlayback.ts:82,173`, suspended-context path `:96`) | removes 8000 ms stalls | low |
| 1.3 | Aggregation off the critical path: start the turn at endpoint, cancel+restart on late speech | **650 ms/turn** | med |
| 1.4 | Endpoint 900→350, first-utterance 2500→350, POLL 50→20, first-phrase 16/90→8/45 | **550 + 100–400 ms** (1600 ms first) | med |
| 1.5 | Playback: +120 ms inter-sentence gap instead of −90 ms overlap, `DynamicsCompressor` limiter, parallel decode, prewarmed context | removes clipping + run-on cadence | low |
| 1.6 | Route `voice:audio` to the owning window only | 5–30 ms/clip, closes the dropped-clip race | low |
| 1.7 | Thinking earcon + cached filler after 600 ms | large perceived win | low |
| 1.8 | Persist + pre-seed the audio cache | 150–400 ms | low |
| 1.9 | Barge-in during `processing`; fix ambient-noise-cancels-reply | correctness | med |
| 1.10 | Delete ffmpeg: AudioWorklet 16 kHz PCM → interim STT as authoritative partials + tail-only final | **360–960 ms** | high |
| 1.11 | Emotion → real prosody; latency telemetry for every stage | 0 ms; verifiability | med |

### Wave 2 — No silent errors ✅ DONE (except the voice + WhatsApp layers, owned elsewhere)

**Landed.** Gates at completion: `npm run typecheck` clean · `npx vitest run` 92 files / 1023 tests
green · `npm run lint` **0 errors**, warnings 651 → 542 · `npm run build` succeeds.

Two primitives had to be added first, because reporting everything through the existing
`reportError` would have been unusable:

- **`AppError.notify?: boolean`** (default true). `notify:false` means *loud in the trace, quiet in
  the UI*: still logged, still retained by the error ring, still counted, still in the diagnostics
  drawer — but no toast. Without it, reporting a per-tool-call or per-compaction background failure
  would have meant dozens of toasts a minute, so those failures would have stayed silent instead.
  `useBackgroundActivity` skips the toast on `notify === false`.
- **An ambient error sink** — `setErrorSink(bus)` + `report(input)` in `core/ErrorReporter.ts`.
  Roughly half the modules holding a genuinely silent failure hold no bus (`DatabaseService`,
  `IdentityService`, `WorkingMemoryService`, `RecipeService`, `SearchEngineService`,
  `KnowledgeExtractor`, `ProviderService`, `browser/stealth.ts`). Threading one through every
  constructor would have been a wide, high-risk change; the composition root installs it once.
  With no sink installed (unit tests, pre-boot) `report` degrades to logging.

New files: `shared/swallow.ts`, `core/correlation.ts`, `core/diagnostics.ts`,
`renderer/main/hooks/useDiagnostics.ts`. New tests: `swallow`, `correlation`, `diagnostics`,
`lifecycle-hooks`, `error-reporting-sink`, `path-validator` (+64 tests).

**Deliberately NOT touched** (in-flight work by other owners): everything under `src/main/voice/**`,
`src/renderer/island/**`, the voice-related renderer hooks, `WhatsAppBridge.ts`, and two catches in
the voice-settings pane of `Settings.tsx:1268-1269`. The `whatsapp.start` and `wakeword.start` boot
hooks were left on the old shape for the same reason.

2.1 ✅ Boot hooks surface failures. Root cause was structural, not a missing `return`: every slow
hook was `() => { void service.start() }` or `() => { setTimeout(() => void work(), N) }`, both of
which return `undefined` synchronously, so `LifecycleManager`'s `await hook.fn()` completed
instantly and `onHookError` was **unreachable for exactly the hooks most likely to fail**. Awaiting
them instead would block `lifecycle.boot()` on a network connect, so a new hook *mode* was added:
`lifecycle.onDetached(phase, name, fn, delayMs?)` starts the work without awaiting it and routes its
rejection (and a synchronous throw) to the same sink. Plus `settleDetached()` for tests and
`dispose()` so a delayed hook can't fire after shutdown. 6 in-scope sites converted.
2.2 ✅ Error-level log-only catches → `report`/`reportError`. 27 in scope → 0 unresolved. Toasted
where the user must act (`db.unavailable`, `db.migration_column_failed`, `identity.init_failed`,
`identity.file_unrecoverable`, `identity.write_failed`, `memory.recipe_save_failed`,
`search.start_failed`); `notify:false` for the high-frequency background ones
(`knowledge.capture_failed`, `knowledge.extraction_failed`, `knowledge.backfill_failed`,
`memory.episode_record_failed`, `memory.plan_*`, `profile.*`).
The error machinery itself stays log-only **on purpose** — `EventBus.emit` (reportError re-enters
`emit`), `ErrorReporter`'s own emit failure, `LifecycleManager`'s reporter fallback, `Container`
disposers and the two quit-time disposes — each now carries an in-catch `// SILENT-OK (Wave 2.2):`
justification so it reads as deliberate rather than missed.

2.3 ✅ Debug-level swallows. 10 in scope → 0. `SubAgentService`'s lost sub-agent result is now
`subagent.result_persist_failed`; the genuinely-expected ones (`browser.debugger_detach_failed`,
`browser.set_permission_unavailable`, `marketplace.skill_doc_candidate_missing`,
`marketplace.skills_subdir_missing`, `provider.model_detail_probe_failed`) stay at debug but are
**counted**, so "this happens 200× a session" stops being invisible. `RendererFanout` uses `swallow`
at `warn` rather than `reportError` — `app:error` is forwarded through that same method.

2.4 ✅ Effectively-empty catches. 66 in scope → 3 (one scanner false positive, two in the voice
settings pane). 52 conversions, almost all to `catch (err) { swallow(err, 'ctx.event', fields) }`.
The security-relevant one: `IdentityService`'s three `chmod 0700` calls were three separate empty
catches, so on a filesystem that cannot represent POSIX modes the owner's memories stayed
world-readable and nothing said so — they now collect failures and report **once** as
`identity.permissions_not_enforced`. Genuinely-silent sites carry `// SILENT-OK (Wave 2.4):` plus
`void err`; three live inside injected page-script template literals, where no logger exists.

2.5 ✅ Fail-open / value-corrupting fallbacks. `PathValidator.isDeviceOrSpecial` and
`fileLogger`'s rotation guard were **already** fixed. `toRealPath` now rethrows unless the errno is
ENOENT/ENOTDIR — for `validate()` that is defence in depth (`isDeviceOrSpecial` re-stats and already
failed closed), but for **`grantRoot()` it closed a real hole**: an unresolvable root was stored
*unresolved*, so every later containment check compared against a path whose real target was never
established. Also: `safeCwd`'s `return ''`, both `screenshotTarget` `return null` paths (where `null`
already means "no window matched", so a broken capture silently handed the agent the whole desktop),
and the messaging screen/browser capture providers. `WhatsAppBridge`'s `sec=0`/`qr=undefined` are
left to that layer's owner.

2.6 ✅ `swallow(err, ctx, fields?, level?)` in `shared/swallow.ts` — logs through `logEvent` (so it
inherits secret redaction) and **counts per context**, bounded to 200 keys. 36 no-op rejection
handlers converted, starting with the worst two: `ToolRegistry.withTimeout` (every tool rejection
that lost the timeout race vanished entirely) and `MarketplaceService.initEnabled` (every boot-time
MCP reconnect failure). The log-forwarding handlers in `clientLog.ts` are excluded by design —
logging the log path recurses.

2.7 ✅ `ErrorLogRegistry` (200-entry ring) + `MetricsRegistry`, both passive bus subscribers modelled
on `ChannelHealthRegistry`, so no emit site imports them. Counts errors by code and severity, tool
failures by name, **non-healthy** channel transitions only (a stable channel and a flapping one must
not look alike), and merges in the `swallow` counters. Served over one pull-only
`diagnostics:snapshot` getter; `useDiagnostics` seeds once and re-pulls off the existing `app:error`
push rather than polling. Surfaced as a collapsed "Issues" drawer in `ActivityPanel` — which was
**dead UI with 0 uses** and is now mounted in the Dashboard rail, so Wave 5.9 should no longer delete
it.

2.8 ✅ Correlation IDs. `AsyncLocalStorage` in `core/correlation.ts`; `shared/logger.ts` takes a
pluggable provider so it never imports `node:async_hooks` (keeping the renderer bundle clean).
Scoped at four boundaries: process start, the IPC `handle` wrapper (`ch=`), the `ChatService` turn
(`task=`, `ws=`), and each sub-agent (`sub=`, refining rather than replacing the parent scope). A
failure many awaits deep is now attributable to the turn that caused it, with no service accepting
an id parameter.

### Wave 3 — Correctness (highest blast radius)
3.1 Tool-protocol integrity on every early return + a `MemoryService.remember` guard.
3.2 `toolId` on `tool_input` end-to-end (contract, both parsers, both consumers).
3.3 Hoist `LoopDetector` + `TokenBudget` above `runReactLoop`.
3.4 Remove `'whatsapp'` from all 13 browser tools; apply whatsapp isolation in `ShellTools.ts:87` + `SearchTools.ts:62`.
3.5 `run_swarm` destructive when `fix||commit`; take the workspace from `__workspace`; restrict to owner surfaces.
3.6 Unify the artifact/blackboard scope from the root task (with a one-release read fallback).
3.7 Emit subagent usage; fix the cost formula; read `cache_creation_input_tokens`.
3.8 Memory: digest `deleteSummary`; `WorkingMemoryService.ts:95` `hydrated.delete`; rehydrate after `clearSessionMemory`; drop `'global'` from whatsapp scopes.
3.9 IPC: call `SecurityGateway.seal()`; enforce `checkRate` + `checkPayloadSize` in the wrapper; `body()` instead of `str()` on the three write channels; add `overlay.html` to both allow-lists; clamp `browser:inspect-at`; validate `voice:control`.
3.10 Documents: per-user subdir on the output path; atomic temp+rename in `writeBinary`.
3.11 Type the event bus against `BusEvents`; make `FORWARDS` exhaustive + window-scoped.

### Wave 4 — Reliability & bounds
4.1 `RunBudget` with a wall-clock deadline shared parent↔children; `limits.taskDeadlineMs`.
4.2 Per-subagent wall-clock timeout (`Promise.race` in `schedule`).
4.3 Provider mid-stream idle deadline + abort into preflight and `/models`.
4.4 Retry jitter; full `Retry-After`; cooldown only on a parsed hint.
4.5 Approval timeout + `tool:pending-approvals` seed getter.
4.6 Multi-run `OrchestrationService` keyed by `runId`; guard every `this.run!` emit site.
4.7 Real file leases consulted by `ToolRegistry` before any destructive dispatch.
4.8 `agent.comm` disposer; `message_agent` in `SPAWN_TOOL_NAMES`; refuse same-workspace relays; `relayDepth` cap; await + surface the report-back.
4.9 `persistTurnPair` in one transaction.
4.10 Controls: `ActionResult` verification; shared `inputPolicy` enforced in the router; `scaleFactor`; real element-source probe; abort threading; timeout alignment; driver stderr + disposer; live settings.

### Wave 5 — UI
5.1 Resolve the `.cdx-panel` collision (one definition + three variants).
5.2 Fix the 9 undefined tokens (24 sites) incl. `Dashboard.tsx:400`.
5.3 Stop the KnowledgeView RAF re-render loop; move ref mutation out of render.
5.4 Virtualize / `content-visibility` `MessageList`; memoize `Item`/`NoticeRow`/`InlineApproval`; cap `variants`.
5.5 `Skeleton.tsx` + wire the 11 bare surfaces, starting with the 2 that lie.
5.6 Raise `--cdx-text-muted` / `--cdx-text-faint` to AA (113 call sites inherit).
5.7 Dashboard first-run hero + reserved empty state; streaming caret; agent timeline rail.
5.8 Marketplace dialog → `Modal.tsx`; `⌘K` open-only; normalize the z-scale.
5.9 Delete the ~500 lines of dead UI; load `theme.css` in the overlay.
5.10 Token-ize the 41 hex + 38 font-sizes; adopt `<Button>`; tablist keyboard semantics; breakpoint tokens; `.cdx-scroll-fade`.

### Wave 6 — Capability gaps
6.1 Markdown **table** parsing in `documents/markdown.ts` + `docxBuild.ts`.
6.2 xlsx write; document *editing* (mammoth→docx round-trip); mermaid→PNG for embedding.
6.3 Missing tools: delete/move/copy/mkdir, regex+glob search, structured git, HTTP with method+body, image read/convert, conversation search.
6.4 `ToolResult.code` populated across all tools + surfaced in `tool:failed`.
6.5 Runtime arg validation: zod `inputSchema` + `toJsonSchema()` for `listFor`, validated once in `execute`.
6.6 Extract one `AgentRuntime` and delete the duplicate ReAct loop.
6.7 `ProviderAdapter` seam; then Gemini + Ollama adapters.
6.8 Wire `src/evals` behind `limits.evalHarness` + a `test:evals` script.
6.9 Decompose `WhatsAppBridge` per the 8-file split.
6.10 Retention: `kg_*` decay, `artifact_versions` cap, `messages` FK.

### Missing test floor (every finding above is currently untested)
`ToolRegistry` (timeout/collision/visibility/batching) · `FileTools` jail escape · `ShellTools`
deny-scan across all four workspaces · `PathValidator` · `McpCommandValidator` · `EnvScrubber` ·
IPC contract parity (the 4-way check in §3) · desktop transport failure (driver missing/crash/
non-JSON/HiDPI) · voice latency-critical paths (`firstPhraseBreak`, `AudioCache`, `pump()` under
`interrupt()`, renderer VAD, playback scheduling, worker restart) · memory (`MemoryService`
digest/compaction, `EpisodeService` ranking, `WorkingMemoryService` hydrate/evict, `UserSignals`,
`KnowledgeService.contextFor` privacy gating) · provider (parallel tool-call interleaving,
mid-stream stall, cost math, subagent usage, Anthropic `/models` auth).

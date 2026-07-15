# AUDIT_REPORT.md — Phase 0: Full System Mapping

**Scope:** Multi-workspace AI assistant platform (Electron + React, TypeScript).
**Status:** Phase 0 only — mapping and root-cause analysis. **No fixes applied.**
**Method:** Read the shared contracts, DI wiring, and every subsystem in the
symptom path; traced end-to-end flows; confirmed error handling loud-vs-silent
at each step with file:line references.

> **Honesty note up front.** This codebase is substantially more mature and
> more defensively-coded than the symptom brief assumes. Many symptoms describe
> problems that are already partially or fully handled (isolated event bus,
> per-JID WhatsApp lanes, provider retry/backoff, live-bound usage panels,
> settings that *are* wired to backend behavior). Where the brief's premise is
> inaccurate, this report says so and narrows each symptom to the **real**
> residual gap, with evidence. Several symptoms remain genuine and are
> confirmed at file:line. A few cannot be confirmed as bugs from code alone and
> are flagged **NEEDS REPRODUCTION** rather than guess-fixed (per operating
> rule: do not guess-fix).

---

## 1. Architecture map

### 1.1 Process model
- **Main process** (`src/main`) — Electron main. Owns all state, services, DB,
  provider calls, channels, voice, tools.
- **Preload** (`src/preload/index.ts`) — exposes the typed `window.codexa`
  surface defined in `src/shared/ipc.ts`.
- **Renderers** — `src/renderer/main` (main app window) and
  `src/renderer/island` (dynamic island window). Both hydrate over IPC.

### 1.2 The spine (frozen contracts)
- `src/shared/events.ts` — `BusEvents` map: the internal main-process pub/sub
  contract.
- `src/shared/ipc.ts` — `IPC` channel constants + `CodexaApi` (the renderer
  surface). One channel per feature.
- `src/shared/types.ts` — domain types incl. `AgentEvent` union (the multiplexed
  main→renderer agent stream), `WorkspaceId`, session id helpers.
- `src/shared/settings.ts` — zod `Settings` schema, single source of truth.
- `src/main/core/EventBus.ts` — `EventEmitter`-backed bus; **emit is isolated**
  (per-listener try/catch) so one throwing subscriber can't break fanout.
- `src/main/core/RendererFanout.ts` — subscribes to the renderer-facing subset
  of `BusEvents` and rebroadcasts to every live window via `webContents.send`.

### 1.3 Dependency wiring
`src/main/backend/createBackend.ts` is the composition root. It builds (in order):
ConfigService → DatabaseService → security gateway → provider → tool registry
(builtin tools) → SubAgentService → OrchestrationService (Swarm) → KnowledgeService
→ EpisodeService → Orchestrator → SessionService → ChatService → McpService →
MarketplaceService → WorkspaceService → IslandController → **VoiceEngine** →
WakeWordEngine → AppIndexer → FileService → TerminalService → **TelegramBotService**
→ **WhatsAppBridge** → messaging tools → RendererFanout → LifecycleManager.

DI container: `src/main/di/Container.ts`. Service contracts: `src/main/contracts.ts`.

### 1.4 State ownership (who owns what)
| State | Owner | Persistence |
|---|---|---|
| Settings | `ConfigService` | `~/.config/codexa/settings.json` (0600, atomic) |
| Chat sessions + messages | `SessionService` (in-memory) + `SessionRepository`/`MessageRepository` (SQLite) | `data.db` |
| Live memory window/digest | `MemoryService` | in-memory (reseeded from transcript) |
| Usage totals | `UsageRepository` | SQLite |
| WhatsApp contacts/messages | `WhatsAppBridge` (in-memory `contactMap`) + `WhatsAppRepository` | SQLite + `authDir` creds |
| Knowledge graph | `KnowledgeService` + `KnowledgeRepository` | SQLite |
| Episodes | `EpisodeService` + `EpisodeRepository` | SQLite |
| Swarm runs | `OrchestrationService` + `OrchestrationRepository` | SQLite |
| Artifacts | `ArtifactRepository` | SQLite |
| Provider/model capabilities | `ProviderService` (in-memory caches) | none (fetched live from `/models`) |

---

## 2. End-to-end flow traces

### 2.1 Message in → response out (per channel)
**UI chat:** `Composer` → `codexa.sendTask(...)` → IPC `chat:send` →
`ChatService.start(workspace, text)` → resolves/creates session
(`SessionService`) → `Orchestrator.run(...)` ReAct loop → streams `agent:event`
(`text_delta`/`tool_call`/`tool_result`/`usage`/`done`) → `RendererFanout` →
`useAgentStream` timeline. **Error handling:** loud — orchestrator emits a real
`error` event when a stream fails with no partial text (`Orchestrator.ts` ~430),
and `ChatService.start`'s `.catch` emits `error`+`done` (`ChatService.ts` ~155).

**Telegram:** `bot.on('message:text')` → `authorize()` (fail-closed,
`TelegramBridge.ts:247`) → `chat.start('telegram', text)` → maps `taskId→chatId`
+ watchdog → collects `text_delta` into `taskBuf` → on `done` `send()` (chunked
4096). Single continuing session; resumed lazily on first message after restart
(`ChatService.ts` ~130 via `latestForWorkspace('telegram')`).

**WhatsApp:** `messages.upsert` → `onMessages` → per-JID FIFO `enqueue` →
`process` → allowlist + rate-cap → `chat.start('whatsapp', text, {conversationId: jid})`
→ lane held on a Promise + watchdog → on `done` `send()` (queues if socket down).
Per-JID isolation is real (`WhatsAppBridge.ts:506`).

**Voice:** mic → IPC `voice:audio` → `VoiceEngine.ingestAudio` → **serialized**
STT (`sttBusy` gate) → ffmpeg transcode → faster-whisper worker → aggregation
window → `chat.start('assistant', text, {voice, island, conversationId:'voice'})`
→ streamed reply → sentence-by-sentence TTS (`VoiceRuntime`, generate-ahead) →
`voice:audio` clips → island `<audio>`.

### 2.2 App restart → session restore → frontend attach
- Boot: `LifecycleManager` `post-init` starts telegram bot + whatsapp connect,
  kg backfill, marketplace init, search, wake word (`createBackend.ts` ~300).
- **No hook restores/re-registers active sessions.** `SessionService.records`
  and `activeByWorkspace` start **empty** (`SessionService.ts:31`). They fill only
  on `create`/`ensure`/`restore`, none of which run at boot.
- `codexa.listSessions()` reads persisted rows (works). `codexa.listSessionState()`
  iterates `activeByWorkspace` only → returns `[]` on fresh boot
  (`SessionService.ts` `listState` ~64). Timeline attach requires a
  `session:history` emit, which only fires on explicit `session.restore()`.
- **Result:** frontend can list sessions but nothing is *active*; the timeline
  doesn't auto-attach after restart. → **root cause of S4** (below).

### 2.3 Settings change → persist → consume → reflect
UI `commit` → `useSettings.save` → IPC `settings:save` → `config.save(sanitize(patch))`
→ `bus.emit('settings:changed', redacted)` (`ipc.ts:148`) → RendererFanout →
consumers. **Backend consumers of `settings:changed`:** VoiceEngine (stop mic when
disabled), `syncWakeWord`, `telegram.reconfigure`, `whatsapp.reconfigure`
(`createBackend.ts:282/289/293`). **Renderer consumers:** `useSettings`,
`useContextWindow`, `useProviderControls`, `Dashboard`, `Settings`, `IslandView`.
This loop **works**. The real settings gaps are UI coverage + polish (see S8).

### 2.4 Parent → swarm → audit → store → user
`run_swarm` tool → `OrchestrationService.pipeline`: scan → build slices/edges →
heuristic findings → (deep) mapping wave → analysis wave → fix/verify loop
(bounded `MAX_VERIFY_ROUNDS=2`) → reviewer → report. Persisted to SQL
(`OrchestrationRepository`). `spawn_subagents` → `SubAgentService` DAG dispatcher
(bounded parallel). **Gaps:** parent doesn't auto-validate/re-dispatch subagent
results (guidance-only); `spawn_subagents` results not persisted; per-agent token
budget is logging-only (enforced budget default OFF). See S13/S14.

### 2.5 Tool invocation → result/error propagation
Builtin tools return `{text, isError?, images?}` → orchestrator emits
`tool_result` with `isError`. MCP tools registered as `mcp__<id>__<tool>`;
connect lifecycle flips status + emits `mcp:tools-changed`+`marketplace:changed`.
Desktop/browser tools execute via `DesktopController`/`BrowserController`.
**Gap:** a tool that "succeeds" wrongly (non-vision desktop click) returns success
text with no error — see S7.

---

## 3. Symptom → root-cause table (S1–S15)

Legend: **CONFIRMED** = root cause located in code. **PARTIAL** = premise partly
inaccurate; residual gap identified. **NEEDS REPRODUCTION** = cannot confirm as a
code bug without logs/repro.

| # | Verdict | Root cause (file:line) | Notes |
|---|---|---|---|
| **S1** Voice latency | **CONFIRMED** | (a) STT serialized + awaited before model: `VoiceEngine.ingestAudio` `sttBusy` gate (`VoiceEngine.ts` ~505) + `await sttTranscribe` (~540). (b) ffmpeg transcode per utterance: `SpeechToText.transcribe` `exec('ffmpeg',…)`. (c) Whisper cold-start (90s ready timer, `SpeechToText.ts` `awaitReady`). (d) **Full per-turn context rebuild + full `memory.recall` history** every turn: `Orchestrator.run` ~270–390; no token-window trim in the voice path. (e) Turn-taking delays: `aggregateMs` floor 250ms, `FOLLOWUP_ECHO_COOLDOWN_MS=350`, `PLAYBACK_DRAIN_SAFETY_MS=8000`. TTS half **is** already streamed (generate-ahead, `VoiceRuntime.pump`) — do not rewrite it. |
| **S2** Telegram degrades after a few chats | **PARTIAL / NEEDS REPRODUCTION** | No context-window token accounting in the telegram path → the single growing session inflates per-turn input every turn (ties to S1d + no compaction, Phase 2). Provider errors surface only when *nothing* streamed (`Orchestrator.ts` ~430); a `done` with empty buffer sends bare `'(no response)'` (`TelegramBridge.ts` ~308). **Successful-reply send failure is dropped silently** with no retry/dead-letter: `send()` catch at `TelegramBridge.ts:370`. The "silently swallowed, unknown if model or system" is real: several `.catch(()=>undefined)` in the path. Exact trigger (429 vs 413-context-overflow vs handle leak) needs a repro log. |
| **S3** WhatsApp corruption/recovery | **PARTIAL** | Transport recovery is solid (`scheduleReconnect` backoff, `flushOutbound` queue). Real gaps: (a) **no corrupted per-JID conversation quarantine** — a poisoned agent context keeps replaying; (b) **inbound messages whose turn crashes/times out get watchdog-cancelled with no reply and no dead-letter** (`WhatsAppBridge.ts` ~558); (c) DB read/write errors degrade silently (`persistContact`/`persistMessage` ~167/172; `messages()` returns `[]` on error ~684). |
| **S4** FE doesn't attach after restart | **CONFIRMED** | `SessionService.activeByWorkspace` empty on boot (`SessionService.ts:31`); `listState()` returns `[]` (~64); no `post-init` hook restores/re-registers active sessions; `session:history` only emitted on explicit `restore()`. Persisted data exists but the live/timeline layer never hydrates. Clearest, most actionable root cause. |
| **S5** Frontend too silent | **PARTIAL** | Not fully silent: `useBackgroundActivity` toasts swarm milestones, blocked sub-agents, MCP + knowledge changes; `voice:notice` + `dep:check-result` toast. **Real gaps:** (a) `agent:event` `error` is only a timeline row inside the *active* workspace — invisible if you're on another view; (b) tool failures (`isError`) have no distinct surfaced signal; (c) **no channel-health / heartbeat events exist** for telegram/whatsapp/voice. |
| **S6** Agents auto-stop with no cause | **CONFIRMED** | A stop reason *is* produced (`AgentEvent 'done' {reason}`: `end_turn`/`cancelled`/`error`/`max_steps`) but the renderer **never renders it** (`MessageList.tsx` has no `done`/reason row) and it is **not toasted**. So `max_steps`/`error`/`cancelled` stops look like silent halts. The reason enum is also narrower than the brief wants (no `context_exhausted`/`rate_limited`/`tool_failure`/`model_error`/`crashed`). |
| **S7** Desktop non-vision silently fails | **CONFIRMED** | Architectural gap, not a broken switch. There is **no desktop accessibility/element-tree** path (unlike the browser's `data-codexa-ref` snapshot). A non-vision model has no coordinate source, yet `desktop_click` executes and returns success `"Clicked at (x,y)"` (`DesktopTools.ts` ~60). Vision gating lives only in a prompt note (`Orchestrator.ts:250–262`); pointer tools are identical regardless of vision (`DesktopController.click` `toPixels`). |
| **S8** Settings broken | **PARTIAL — premise largely inaccurate** | Most settings **are** real & wired (provider, voice, telegram, whatsapp, island, approvalPolicy, appearance) with live `settings:changed` consumers. Real issues: (a) `settings.location` is **pure decoration** — no backend consumer (only About card); (b) **real settings with NO UI control**: `search.*`, `limits.*`, `provider.subAgentModel/subAgentReasoningEffort/promptCache`, `telegram.allowedChatIds/allowAll`, `whatsapp.allowedJids/allowAll`; (c) Settings tabs missing entirely for `search`, `whatsapp`, `limits`, `swarm/subagents`; (d) UI polish (Phase 7). "Changing them affects nothing" is **false** for the wired groups — needs verification of any specific control the user saw fail. |
| **S9** Hardcoded/fake UI data, no live tracking | **PARTIAL** | Most per-workspace/token panels are **live-bound** (`useWorkspaceUsage`, `useUsageStats`, `useContextWindow`, `Dashboard` fleet). Real issues: (a) **cron feature does not exist** — `src/main/cron/` is empty, nothing to render; (b) `Dashboard.tsx:156` synthesizes a fake `ws:${workspace}` sessionId placeholder; (c) provider context-window fallback `?? 128_000` (`ProviderService.ts:599`) + default model string (`settings.ts:25`). Static presentation (suggestions, sidebar, status label maps) is legitimate, not fake data. |
| **S10** Layout not responsive | **PARTIAL / NEEDS PER-COMPONENT VERIFICATION** | The **app shell is already responsive**: `App.css` uses `display:grid; grid-template-columns:auto 1fr; min-width:0` (`App.css:5`). The reported clipping is therefore in specific views/components (the composer input box "fixed bounds", per-view CSS), not the shell. Need to enumerate fixed-dimension rules per view (Composer.css, view CSS) — flagged for Phase 7. |
| **S11** Data/session inconsistency | **PARTIAL / NEEDS REPRODUCTION** | Same root as S4 for the restore side. Dual-write candidates: chat turns written both by `SessionService` (in-memory `records`) and the `store` (SQLite), and WhatsApp persists via its own repo. No confirmed corruption path from code alone; needs a concrete repro of the observed inconsistency. |
| **S12** Artifact management | **CONFIRMED** | No state machine — ad-hoc. `ArtifactsBar` rendered **only** in `CodeWorkspace` with hardcoded `scope="code"` (`CodeWorkspace.tsx:636`); assistant-scoped and swarm-produced artifacts have **no surface**. Show/hide is renderer heuristic (`useArtifacts.ts` debounce; `ArtifactsBar` returns null when empty). Overwrite bumps version with no history. |
| **S13** Swarm orchestration | **CONFIRMED (gaps)** | (a) Parent does **not** auto-audit/re-dispatch failed subagents — `supervise()` only warns (`SubAgentService.ts:826`). (b) `spawn_subagents` results **not persisted** to DB (only aggregate string + episode). (c) Per-agent token budget is **logging-only**; enforced budget is cumulative-per-parent and **default 0 = OFF** (`settings.ts` `subAgentTokenBudget`). (d) UI-initiated swarm subagent `agent:event`s use `run.id` not a chat taskId (`OrchestrationService.ts:170`), so they don't attach to a chat task. (e) `dependsOn` DAG exists in the type but is **not exposed** in the `spawn_subagents` schema (`SubAgentTools.ts` `normalizeSpecs`). |
| **S14** Subagent model auto-select | **CONFIRMED** | No auto-select. `subAgentModel` default `''` → `createBackend.ts:189` omits `model` → subagents inherit the main model, only forcing `reasoningEffort:'low'`. No task-type/context/capability heuristic exists. |
| **S15** Amateur UI polish | **SUBJECTIVE / DESIGN** | Design tokens exist (`theme.css`, motion helpers, Toast/Tooltip/Button components). This is a quality-bar judgment for Phase 7, not a located bug. |

---

## 4. Hardcoded / fake frontend-data inventory (drives Phases 5–7)

| Location | Classification | Detail |
|---|---|---|
| `Dashboard.tsx:31` SUGGESTIONS | static (legit) | Quick-prompt chips — presentation. |
| `Sidebar.tsx:40` WORKSPACES | static (legit) | Nav definition. |
| `WhatsAppView.tsx:25` STATUS_META/BUCKET_LABEL | static (legit) | Label/color maps; the status *value* is live. |
| `OrchestratorView` EmptyState goals | static (legit) | Example goals. |
| `IslandView.tsx:42` DEFAULT_STATE accent | fallback | Until real state arrives. |
| `Dashboard.tsx:156` fleet fallback `ws:${workspace}` | **FAKE** | Synthesized sessionId placeholder. |
| `ProviderService.ts:599` `?? 128_000` | **HARDCODED CONSTANT** | Context-window fallback; should come from registry. |
| `settings.ts:25` `'anthropic/claude-3.5-sonnet'` | **HARDCODED DEFAULT** | Default model string. |
| `useProviderControls.ts:19` REASONING_HINTS | **HARDCODED HEURISTIC** | Model-name list to show reasoning control. |
| `settings.location` (About card) | **DEAD SETTING** | No backend consumer. |
| Cron surface | **ABSENT** | `src/main/cron/` empty; no data exists. |

Live-bound (verified good, do not touch): `useWorkspaceUsage`, `useUsageStats`,
`useContextWindow`, Dashboard usage/fleet, `WorkspaceUsage`, TelegramView/WhatsAppView
status, OrchestratorView.

---

## 5. Silent-failure inventory (drives Phase 1)

Confirmed silent/opaque handling to convert to the error contract + bus emission:
- `TelegramBridge.ts:370` — reply send failure logged then **dropped** (no retry/DLQ).
- `TelegramBridge.ts:70/87/96/113/139/339` — `.catch(()=>undefined)` / empty catches.
- `WhatsAppBridge.ts:167/172` — persistence errors swallowed.
- `WhatsAppBridge.ts:684` — `messages()` returns `[]` on DB error (looks like empty thread).
- `WhatsAppBridge.ts:223/302` — Baileys version fetch / QR encode swallowed.
- `VoiceEngine.ts` `ingestInterim` (~715) — empty catch (by design, but unlogged).
- `VoiceRuntime.synthWith` — synth errors `log.warn` then silent fallback to Web Speech.
- No `agent:error`/`agent:stopped{reason}`/`tool.failed`/`channel.health` typed
  events exist as a first-class, always-surfaced contract (only per-task
  `agent:event` `error`/`done`).

---

## 6. Proposed fix order (dependency-correct, non-overlapping)

The brief's phase order is sound. Confirmed dependency chain:

1. **Phase 1 (foundations)** — extend `AgentEvent`/`BusEvents` with typed
   `agent.stopped{reason}`, `agent.error{envelope}`, `tool.failed`,
   `channel.health`, `session.*`; add a **state-snapshot IPC** + a boot
   `post-init` restore hook. Fixes the *root* of **S4, S5, S6, S7-visibility, S9-live**.
2. **Phase 2 (session/identity/data)** — compaction threshold from real model
   window; boot restore registration (consumes Phase 1 snapshot); WhatsApp
   corrupted-session quarantine + inbound DLQ. Fixes **S4-data, S11, S3-partial**.
3. **Phase 3 (channels)** — voice latency (S1), telegram degradation + reply DLQ
   (S2), whatsapp hardening (S3). Consumes Phase 1 error contract + Phase 2 sessions.
4. **Phase 4 (code/swarm)** — artifact state machine + surfaces (S12); parent↔swarm
   audit/retry + persistence + per-agent budget (S13); model auto-select (S14).
5. **Phase 5 (settings)** — add missing UI (search/limits/whatsapp/swarm), remove
   dead `location`, rebuild UI (S8).
6. **Phase 6 (providers)** — provider/model registry as single source of truth;
   remove hardcoded model + 128k constants; feed Phase 2 compaction + Phase 4
   auto-select (S6-partial, S9-constants).
7. **Phase 7 (UI/UX)** — responsive per-view layout (S10), live activity views +
   error/stop toasts consuming Phase 1 bus (S5/S6/S9), polish (S15).
8. **Phase 8 (tooling)** — desktop non-vision A11y path or structured
   "requires-vision" error (S7 root fix); browser click-map staleness events; MCP
   install lifecycle events.
9. **Phase 9** — full regression sweep + `CHANGES.md`.

**Cross-cutting rule to enforce:** Phases 5–8 must *consume* the Phase 1 bus and
error contract — no new notification/error mechanisms.

---

## 7. What I could NOT confirm from code (no guess-fixing)

- **S2 exact trigger** — need a reproduction log of the Telegram failure (status
  code / stack) to distinguish provider 429 vs context-overflow 413 vs handle leak.
- **S11 specific inconsistency** — need the concrete observed mismatch (which
  record diverged after which action) to identify the offending dual-writer.
- **S10 per-view clipping** — the shell grid is responsive; need the specific
  view(s)/window sizes where clipping occurs to target the fixed-dimension CSS.
- **S8 "changes affect nothing"** — need the specific control the user changed
  that had no effect; most groups are demonstrably wired.

---

*End of Phase 0. Awaiting go-ahead to begin Phase 1 (foundations), which unblocks
the largest cluster of confirmed root causes (S4, S5, S6).*

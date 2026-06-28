# Codexa — System Design Architecture
### A personal AI desktop assistant · Electron + React · Linux · OpenRouter (Anthropic wire format) · Local voice · Morphing workspaces

> This document is the single source of truth for the build. It supersedes the
> terminal-UI spec in `~/Downloads/CODEXA_TUI_BUILD_SPEC.md`: we **keep that spec's
> agent "brain"** (Orchestrator, ToolRegistry, SubAgents, Memory, MCP) and **replace
> its terminal "face" with a polished Electron + React desktop GUI** driven by the
> same `AgentEvent`s over IPC.

---

## 0. Locked decisions

| Area | Decision |
|---|---|
| Shell | **Electron** (main = Node "brain", renderer = React "face") + **electron-vite** |
| Target OS | **Linux** — X11 primary (verified `XDG_SESSION_TYPE=x11`); Wayland caveats flagged |
| Provider | **OpenRouter**, **Anthropic Messages wire format kept** → you see the assistant's text message *before* every tool call |
| Voice | **Fully local**: wake word → whisper.cpp STT → agent → Piper TTS; + live **voice-optimizer** that cleans dictation |
| Settings | Provider config + all settings live on the **Dashboard** |
| Dynamic Island | Always-on-top frosted pill; **minimize app into the island** + toggle for **persistent island-only mode** |
| Visual | Slate dark (`#0F172A`/`#1E293B`/`#334155`), text `#F5F5F7` (never pure white) / `#94A3B8`, electric-blue glow, frosted glass |
| Workspaces | Morph by task: **Assistant** (default) → **Code** → **Media** → **Design** |

---

## 1. The big picture (layered)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ ELECTRON                                                                       │
│                                                                                │
│  RENDERER ×2 (React, contextIsolation)            ┌──────────────────────────┐ │
│   ├─ main-window app  → Dashboard + Workspaces    │ ISLAND window (frameless, │ │
│   │     Assistant│Code│Media│Design + Sidebar     │ transparent, always-on-top│ │
│   └─ island-window app → Dynamic Island           │ pill; own React entry)    │ │
│                    ▲  preload contextBridge (typed IPC)  ▲                     │ │
│ ───────────────────┼──────────────────────────────────┼──────────────────────│ │
│  MAIN (Node "brain")                                                           │
│   WorkspaceManager ─ IntentRouter ─ SkillStore                                 │
│        │ selects role+tools+model+systemPrompt per turn                        │
│   Orchestrator (streaming ReAct loop) ──► ProviderClient ──► OpenRouter        │
│        │                                   (/v1/messages, Anthropic wire)      │
│        ├─ SubAgentManager (coder/researcher/desktop/media/design/…)            │
│        ├─ ToolRegistry ─┬ FileTools  ShellTools  SearchTools  GitTools         │
│        │                ├ SystemTools (launch_app, xdg-open, volume, clipboard)│
│        │                ├ DesktopTools (screenshot, click, type — X11)         │
│        │                ├ BrowserTools (playwright-core)                       │
│        │                └ MCP tools (mcp__server__tool, dynamic)               │
│        ├─ MessageBus (eventemitter3) ──► IPC fan-out to BOTH windows           │
│        ├─ Memory: ShortTermMemory (window) + LongTermMemory (better-sqlite3)   │
│        ├─ VoiceEngine: wakeword → VAD → whisper.cpp → (optimizer) → … → Piper  │
│        └─ AppIndexer (.desktop parser, SQLite cache)                           │
│                                                                                │
│   Persistence: ~/.config/codexa/  (codexa.db, settings.json, models/, skills/) │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. The chain — one voice request, end to end

```
🎙 "Hey Codexa, open Chrome and find me a flight"
  │
  1. island renderer: getUserMedia mic stream ──IPC voice:control──► main VoiceEngine
  2. VoiceEngine: wake-word hit → VAD segments speech → whisper.cpp → transcript
       (emits voice:state: listening→transcribing; island morphs)
  3. (if dictation into a field) VoiceOptimizer cleans text; else transcript = task
  4. transcript ──► WorkspaceManager.runTurn(sessionId, text)
  5. IntentRouter: "open/find" + system verb → stay in Assistant workspace
  6. WorkspaceManager picks {role:orchestrator, model:profile.orchestrator,
       allowedTools: assistant set, systemPrompt} → Orchestrator.run(...)
  7. Orchestrator ──► ProviderClient.streamMessage() ──► OpenRouter /v1/messages
  8. assistant TEXT streams first (agent:text_delta) → shown in chat + island
       "I'll open Chrome and search flights…"   ← visible BEFORE the tool call
  9. stop_reason=tool_use → tool_use{launch_app, {name:"google-chrome"}}
       (agent:tool_call event → chat + island "⚡ launch_app")
 10. ToolRegistry.execute("launch_app") → SystemTools → execa('gtk-launch', …)
       → tool_result → appended → loop continues
 11. … browser tools navigate/screenshot (agent:frame streamed live) …
 12. final assistant text (end_turn) → agent:done
 13. main → Piper TTS synthesizes answer → audio → island shows speaking waveform
 14. transcript + usage persisted to SQLite; ContextPanel updates tokens/cost
```

**Single source of truth for the happy path** — every module/channel it traverses is named above.

---

## 3. Repository structure (electron-vite)

```
codexa/
├── package.json                 "type":"module"; scripts dev/build/package/test/typecheck
├── electron.vite.config.ts      3 entries: main, preload, renderer (+ island html input)
├── electron-builder.yml         Linux targets: AppImage + deb
├── tsconfig.json                NodeNext ESM
├── .codexarc.example.json       example provider config
│
├── resources/                   icons, Piper voices, whisper models (or first-run dl), logo
│
├── src/
│   ├── main/                    ← the BRAIN (Node)
│   │   ├── index.ts             app bootstrap: create windows, wire IPC, createAgentCore()
│   │   ├── windows/
│   │   │   ├── mainWindow.ts    workspace shell BrowserWindow
│   │   │   └── islandWindow.ts  frameless transparent always-on-top pill
│   │   ├── ipc/
│   │   │   ├── channels.ts      ★ channel-name constants (see §6)
│   │   │   ├── registerHandlers.ts   ipcMain.handle(...) for invoke channels
│   │   │   └── busBridge.ts     MessageBus → ipcMain.send → BOTH windows
│   │   ├── provider/            ★ OpenRouter + Anthropic wire (see §4)
│   │   │   ├── types.ts  config.ts  stream.ts  ProviderClient.ts  translate.ts  models.ts
│   │   │   ├── agent/               ← adopted brain (see §5)
│   │   │   │   ├── types.ts constants.ts index.ts
│   │   │   │   ├── core/ Orchestrator.ts SubAgentManager.ts MessageBus.ts
│   │   │   │   ├── tools/ ToolRegistry.ts builtin/{File,Shell,Search,Git,System,Desktop,Browser}Tools.ts
│   │   │   │   ├── memory/ ShortTermMemory.ts LongTermMemory.ts
│   │   │   │   └── mcp/ MCPClient.ts MCPRegistry.ts MCPMarketplace.ts
│   │   ├── workspace/           ★ morphing (see §8)
│   │   │   ├── types.ts WorkspaceRegistry.ts IntentRouter.ts
│   │   │   ├── WorkspaceStateMachine.ts SkillStore.ts WorkspaceManager.ts
│   │   ├── voice/               ★ local voice (see §7)
│   │   │   ├── VoiceEngine.ts WakeWord.ts Stt.ts Tts.ts Vad.ts VoiceOptimizer.ts
│   │   ├── system/              ★ Linux system control (see §9)
│   │   │   ├── AppIndexer.ts  desktopFileParser.ts
│   │   ├── settings/ SettingsStore.ts (zod schema, ~/.config/codexa/settings.json)
│   │   └── db/ AgentDB.ts (better-sqlite3, ~/.config/codexa/codexa.db)
│   │
│   ├── preload/
│   │   ├── index.ts             contextBridge.exposeInMainWorld('codexa', api)
│   │   └── island.ts            slimmer bridge for the island window
│   │
│   ├── renderer/                ← the FACE (React)
│   │   ├── main/                main-window app
│   │   │   ├── index.html main.tsx App.tsx
│   │   │   ├── store/           IPC-backed state (zustand)
│   │   │   ├── theme/           tokens.css, glass.css (see §10)
│   │   │   ├── components/      shared: Button Input Card Panel Tabs CommandPalette Waveform DiffView Toast
│   │   │   ├── dashboard/       Dashboard.tsx (omni-input, workspace cards, app grid, recent, usage)
│   │   │   ├── settings/        Settings.tsx (Provider/Voice/Workspaces/Appearance/Permissions/MCP)
│   │   │   ├── layout/          Shell.tsx WorkspaceRail.tsx Sidebar.tsx InputBar.tsx StatusBar.tsx
│   │   │   └── workspaces/
│   │   │       ├── assistant/   ChatView ContextPanel McpPanel TodoPanel AppLauncher   (M1)
│   │   │       ├── code/        Editor(Monaco) Navigator Preview Terminal(xterm)        (M2)
│   │   │       ├── media/       Canvas(Konva) Layers Timeline Monitor MediaBin          (M3)
│   │   │       └── design/      DesignCanvas Layers Inspector ToolStrip ElementPicker   (M4)
│   │   └── island/              island-window app
│   │       ├── index.html island.tsx Island.tsx
│   │       └── components/ Pill.tsx Waveform.tsx ExpandedPanel.tsx (Thought/Action/Command/Status)
│   │
│   └── shared/                  types shared main↔renderer (AgentEvent, WorkspaceId, IPC payloads)
│
└── __tests__/ provider.test.ts orchestrator.test.ts tool-registry.test.ts intent-router.test.ts
```

Persistence (XDG): `~/.config/codexa/codexa.db` · `settings.json` · `models/` (whisper/piper) · `skills/`.

---

## 4. Provider layer — OpenRouter, Anthropic wire format

**Why Anthropic format:** the user wants to see the assistant's reasoning/message *before* each tool call. Anthropic's streaming surfaces `content_block`s in order (text first, then `tool_use`), which maps cleanly to `agent:text_delta` → `agent:tool_call`. The whole agent core speaks this shape.

**Strategy:** `ProviderClient` targets OpenRouter. OpenRouter exposes a native Anthropic-style `/api/v1/messages` (best parity for `anthropic/*` models) **and** the OpenAI `/api/v1/chat/completions`. We:
1. Default to `POST {baseURL}/messages` with Anthropic body + SSE.
2. Keep a `translate.ts` shim (Anthropic ⇄ OpenAI: `messages`, `tools`, `tool_use`⇄`tool_calls`, image blocks, streaming deltas) so non-Anthropic models route through `/chat/completions` while the agent core stays unchanged.

**Files**
- `types.ts` — hand-rolled Anthropic Messages types (`MessageParam`, `ContentBlock`, `ToolUseBlock`, `ToolResultBlock`, `RawStreamEvent`, `Usage`).
- `config.ts` — zod schema. Defaults: `baseURL: https://openrouter.ai/api/v1`, `apiKeyHeader: 'Authorization'`, `apiKeyPrefix: 'Bearer '`, `extraHeaders: { 'HTTP-Referer', 'X-Title' }` (OpenRouter attribution), `model`, `maxTokens`, `temperature`. Sourced from **Dashboard → Settings** → `~/.config/codexa/settings.json`.
- `stream.ts` — SSE byte-stream → typed `RawStreamEvent` generator.
- `ProviderClient.ts` — `createMessage()` (non-stream) + `streamMessage()` → yields `text_delta | tool_use_start | tool_input_delta | block_stop | message_stop | error`; assembles final `AssistantMessage`.
- `models.ts` — `GET /api/v1/models` → powers the Settings model picker; supports **model profiles** (e.g. `orchestrator: anthropic/claude-opus-4`, `subagent: anthropic/claude-haiku-4.5`, `optimizer: a cheap fast model`).
- **Usage/cost** — read `usage` from `message_delta`/response; map to `$` via model pricing → `agent:usage` → ContextPanel.

---

## 5. Agent core (adopted brain, rewired to IPC)

- **Roles** (`AgentRole`): orchestrator, coder, researcher, tester, reviewer, browser-operator, desktop-operator, **system-operator**, **media-operator**, **design-operator**.
- **`Orchestrator`** — single **streaming ReAct loop**: stream assistant message (surface text *before* tools) → if `stop_reason==='tool_use'`, execute every `tool_use` block → append `tool_result` (text **and/or images**) → loop until `end_turn` / `task_complete` / `maxSteps`. Emits every step as an `AgentEvent`. Honors `AbortSignal` for cancel.
- **`SubAgentManager`** — `spawn(role, task)` with per-role `ROLE_ALLOWED_TOOLS`; exposed to the orchestrator as the `spawn_subagent` meta-tool (`allowedRoles:[orchestrator]`).
- **`MessageBus`** (eventemitter3) — all `AgentEvent`s flow here; `busBridge.ts` fans them out over IPC to **both** windows.
- **`ToolRegistry`** — `register/list/listFor/toWireFormat/execute(+timeout)`; tools expose Anthropic `input_schema`; `execute()` → `{ text, images?, isError?, meta? }`.
- **Memory** — `ShortTermMemory` (sliding token window; never drop first task or last 2 turns); `LongTermMemory` (better-sqlite3).
- **MCP** — `MCPClient`(@modelcontextprotocol/sdk over stdio/sse), `MCPRegistry` (drives the MCP sidebar panel: `name`, `status`, `error`, `tools[]`), `MCPMarketplace` (catalog). Tools registered namespaced `mcp__<server>__<tool>`.

**SQLite schema** (`codexa.db`): `sessions(id,title,workspace,created_at,model)` · `messages(id,session_id,role,content_json,created_at)` · `todos(id,session_id,text,status,…)` · `usage(session_id,input_tokens,output_tokens,cost_usd,updated_at)` · `app_index(id,name,exec,icon,categories,source,updated_at)` · `voice_transcripts(id,session_id,text,created_at)` · `workspace_state(session_id,active_workspace,…)`.

---

## 6. IPC contract (verified channel names)

**Renderer → Main (invoke/handle):** `chat:send` · `chat:cancel` · `workspace:switch` · `workspace:get_active` · `workspace:list` · `settings:get` · `settings:save` · `models:list` · `apps:list` · `voice:control` · `island:set-mode` · `island:set_clickthrough` · `island:snap` · `island:resize` · `island:restore` · `window:control` · `tool:approval`.

**Main → Renderer (send/on, streaming):** `agent:event` (the multiplexed `AgentEvent` stream: `agent:text_delta` · `agent:thought` · `agent:tool_call` · `agent:tool_result` · `agent:diff` · `agent:frame` · `agent:todo_update` · `agent:usage` · `agent:done`) · `voice:state` · `island:state` · `workspace:active_changed` · `workspace:accent_changed` · `workspace:confirm_request` · `mcp:tools_changed`.

Typed IPC layer in `src/shared/ipc.ts` (channel→payload map) so preload, main handlers, and renderer all share one contract.

---

## 7. Voice engine (fully local, Linux)

Pipeline: **mic (renderer `getUserMedia`)** → stream PCM over IPC → **main**: `WakeWord` → `Vad` → `Stt` → text → agent; agent answer → `Tts` → audio → island playback.

| Stage | Tech | Notes |
|---|---|---|
| Wake word | **openWakeWord** (Apache-2.0, ONNX) — default; Porcupine optional | "Hey Codexa" custom model; runs on CPU |
| VAD | Silero VAD (onnxruntime-node) | segments speech, endpointing |
| STT | **whisper.cpp** via `nodejs-whisper` / `whisper-cli` child process | `base.en`/`small` model; partial transcripts for live caption; optional Vulkan/CUDA |
| TTS | **Piper** (`piper` binary via execa, `.onnx` voice) | streamed playback; low latency |
| Optimizer | **VoiceOptimizer** | when dictating into a text field: debounced fast LLM pass via `ProviderClient` (cheap `optimizer` profile) fixing punctuation/casing/filler removal; falls back to local rule-based cleanup offline |

Audio on Linux: PipeWire/PulseAudio capture @16 kHz mono. Models live in `~/.config/codexa/models/` (first-run download w/ progress). `voice:state` drives the island state machine.

---

## 8. Workspace manager + morphing

- **`Workspace`** = `{ id, role, allowedTools, skills, layoutComponent, accent, systemPromptAddon }`. Registry holds the 4 workspaces.
- **`IntentRouter`** — cheapest-first: (1) explicit command (`/code`, "switch to design"), (2) file-type heuristic (open `.mp4`→media, repo→code), (3) fast LLM classification pre-pass; switch only above a **confidence threshold**, else **confirm-on-ambiguity** (`workspace:confirm_request`). Avoids jarring switches.
- **Seamless handoff** — **one continuous conversation** across switches: memory, todos, open files/media persist; only the layout + allowed tools + accent change. `WorkspaceStateMachine` drives both the main-window layout and the island accent.
- **Skills** (OpenClaw-style playbooks) — `SkillStore` loads manifests from `~/.config/codexa/skills/` + built-ins; a skill = prompt + tool allow-list + optional steps, attached per workspace, invokable by name.
- **`WorkspaceManager.runTurn(sessionId, text)`** is the integration seam between IPC and the Orchestrator: resolves active workspace → builds `AgentConfig` (role, model profile, tools, system prompt + skill addons) → runs the Orchestrator → streams events back.

**Workspaces & their tools/skills**

| WS | Role | Tools | UI (libs) | Milestone |
|---|---|---|---|---|
| 💬 Assistant | orchestrator | system, desktop, browser, file, search | Chat + Sidebar + AppLauncher (react-markdown + shiki) | **M1** |
| `</>` Code | coder | file, shell, search, git, editor | Monaco + Navigator + Preview + xterm terminal | M2 |
| 🎬 Media | media-operator | ffmpeg ops, image ops, file | Konva canvas + Layers + multi-track Timeline + Monitor (ffmpeg-static/fluent-ffmpeg) | M3 |
| 🎨 Design | design-operator | element-interaction, browser, asset | Figma-like Layers│Canvas│Inspector + ElementPicker | M4 |

---

## 9. System control + app indexer (Linux)

**AppIndexer** — parse `.desktop` files from `/usr/share/applications`, `~/.local/share/applications`, `/var/lib/flatpak/exports/share/applications`, snap; extract `Name/Exec/Icon/Categories`, strip Exec field codes (`%U/%F`), resolve icon-theme paths; cache in `app_index`; drives the Dashboard launcher grid + `launch_app` tool.

**System tools** (verified binaries present): `launch_app` (`gtk-launch`/exec), `open_path`/`open_url` (`xdg-open`), `list_apps`, `set_volume` (`pactl`/`wpctl`), `clipboard_read/write` (`xclip`), `notify` (`notify-send`), `window_list/focus` (`wmctrl`/`xdotool`), `system_info`.

**Desktop control (computer use)** — `desktop_screenshot/click/move/type/key/scroll`, normalized `[0,1]` coords. **X11:** `xdotool` (input) + a screenshot tool. ⚠ **`scrot`/`maim`/`grim` are NOT installed** → M1 setup installs `scrot` (X11) or `grim` (Wayland). ⚠ **Wayland gotcha:** global input injection needs `ydotool` (uinput perms) or XDG desktop portal; **M1 requires/recommends an X11 session.**

**Browser control** — `playwright-core` Chromium tools (navigate/click/type/key/scroll/screenshot/extract_text); screenshots streamed as `agent:frame`.

---

## 10. Design system, Dashboard, Settings

- **Styling:** Tailwind v4 (the no-Tailwind rule applied only to the abandoned TUI) + CSS vars for the glass/glow tokens. **Radix** primitives, **lucide-react** icons, **cmdk** command palette, **motion/react** (Framer Motion) for the island morph.
- **Tokens:** colors above; radii `8/12/16`; glass = `background: rgba(30,41,59,.6); backdrop-filter: blur(20px)`; active glow = `box-shadow: 0 0 0 1px #3b82f6, 0 0 24px rgba(59,130,246,.35)`.
- **Dashboard:** omni-input (text + 🎙), 4 workspace cards, recent sessions, auto-fetched pinned-apps grid, usage/activity, `⌘K` palette, settings gear.
- **Settings** (zod-validated, `settings.json`): **Provider** (OpenRouter key, baseURL, live model picker, model profiles, maxTokens/temp) · **Voice** (wake-word on/off, STT/TTS model + Piper voice, optimizer toggle, mic device) · **Workspaces** · **Appearance** · **Permissions** (tool-approval policy: auto / confirm-destructive / confirm-all) · **MCP servers**.

---

## 11. Dependencies (key)

**Runtime:** `electron@42`, `react`, `react-dom`, `zustand`, `zod@4`, `eventemitter3@5`, `uuid@14` (ESM), `execa@9`, `better-sqlite3@12`, `@modelcontextprotocol/sdk@1.29`, `playwright-core`, `@nut-tree/nut-js` (X11 input fallback), `react-markdown`, `shiki`, `motion`, `@radix-ui/*`, `lucide-react`, `cmdk`, `@monaco-editor/react` (M2), `react-konva`/`konva` (M3), `xterm`+`node-pty` (M2), `fluent-ffmpeg`+`ffmpeg-static` (M3), `onnxruntime-node` (voice), `nodejs-whisper`.
**Dev:** `electron-vite`, `electron-builder`, `typescript@5`, `@types/*`, `vitest`, `tsx`, `electron-rebuild` (native modules: better-sqlite3, node-pty, nut-js).
**External binaries:** `whisper.cpp`, `piper`, `scrot`/`grim`, plus verified `xdotool wmctrl xclip xdg-open notify-send`.

---

## 12. Milestones

- **M0 — Skeleton (1–2 days):** electron-vite app, two windows (main + island), typed IPC, theme tokens, SQLite + settings store. *Accept:* both windows render, IPC round-trips, settings persist.
- **M1 — Assistant + Voice + System control (the first product):** ProviderClient→OpenRouter (Anthropic wire), Orchestrator + ToolRegistry, System/Desktop/Browser tools, AppIndexer, Dashboard + Assistant chat + Sidebar, Dynamic Island (minimize-into + island-only), local voice in/out + optimizer. *Accept:* "Hey Codexa, open <app>" launches it and speaks back; assistant message shows before tool calls; app grid auto-populated.
- **M2 — Code workspace:** Monaco + navigator + preview + xterm terminal + inline diffs; coder role + file/shell/git tools.
- **M3 — Media workspace:** image (Konva) + video (timeline + ffmpeg); media-operator tools.
- **M4 — Design workspace:** Figma-like canvas + element picker; design-operator.
- **M5 — Polish:** MCP marketplace UI, skills authoring, multi-monitor island, packaging (AppImage + deb), Wayland support.

---

## 13. Top risks & mitigations

1. **Wayland desktop automation** — input injection blocked → *require/recommend X11 for M1; portal/ydotool path for M5.*
2. **Native module rebuilds under Electron** (better-sqlite3, node-pty, nut-js) → *electron-rebuild in postinstall; pin Electron 42.*
3. **Transparent always-on-top pill on Linux** compositor variance → *1-day island spike; fallback opaque pill if blur unsupported.*
4. **Voice latency** (wake→STT→TTS) → *small whisper model + Piper streaming; partial transcripts; barge-in interrupt.*
5. **OpenRouter tool/stream parity** for non-Anthropic models → *default `/messages` for `anthropic/*`; `translate.ts` shim to `/chat/completions` for others.*
6. **Screenshot binary missing** (`scrot`/`grim` absent) → *first-run dependency check installs it; `ToolContext.binCheck`.*
7. **Packaging size** (Chromium + whisper + piper + ffmpeg) → *first-run model download instead of bundling; AppImage.*
8. **Billing/rate caps during dev** (already hit $10/5h) → *use cheap model profiles for sub-agents + the optimizer; cap maxSteps.*

---

## 14. Verification (per milestone)

- **Unit (vitest):** SSE parser, Anthropic⇄OpenAI translate, ToolRegistry timeout/error, IntentRouter classification, ShortTermMemory truncation, `.desktop` parser.
- **Integration:** Orchestrator drives a mock provider through a full tool round-trip (text-before-tool ordering asserted).
- **E2E (manual + agent-browser on the Electron app):** launch app → Dashboard renders + app grid populated → type "open <app>" → app launches, assistant text precedes tool call, island morphs → voice: wake word → spoken command → spoken answer → minimize-into-island and back → settings: set OpenRouter key + model, persists across restart.

---

> **Status:** 4 of 10 subsystem specs (agent-core, electron-shell, dynamic-island, workspace-manager) were produced by a deep parallel design pass; the remaining 6 (provider, voice, system-control, design-system, workspaces-ui, build) are designed here from the same locked decisions (the design agents were interrupted by a billing rate-limit and can be deepened later). Build order starts at **M0 → M1**.

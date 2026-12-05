# Codexa — Application Architecture & File Harness

**Codexa** is a local-first, agentic AI desktop application (Electron + React, Linux-first). It runs a multi-workspace agent runtime with its own provider layer, memory/knowledge stores, voice pipeline, video studio, agent swarm, and two external control engines (browser + desktop).

This document is the authoritative architecture reference **and** the file-level metadata harness for the entire codebase.

| Field | Value |
|---|---|
| Package | `codexa` v0.1.0 (`main: ./out/main/index.js`) |
| Author / License | OM PRAKASH / MIT |
| Platform | Linux-first (X11/Wayland); Windows packaging target present |
| Doc generated | 2026-09-05 |
| Git | branch `main`, HEAD `8963ecb7` — "added new features and improved tool efficiency" |
| Working tree | 348 modified/untracked paths at time of writing |
| Runtime stack | Electron 42, React 19, TypeScript 5.7, Vite 7 / electron-vite 4, better-sqlite3 12 |
| Test stack | Vitest 3 — **131 test files, 1508 passing, 1 skipped** (+ a separate eval harness) |
| Source size | **524 files** = 480 `.ts`/`.tsx` + 44 `.css`; **~117.0k LOC** of `.ts`/`.tsx` |

---

## 1. Process Model

Codexa is a three-target Electron app built by `electron-vite`. The security boundary is absolute: **the renderer has no Node access**; every privileged capability crosses a typed, guarded IPC seam.

```
┌───────────────────────────────────────────────────────────────────────────┐
│ MAIN PROCESS (Node)                        src/main — 218 files, 63.6k LOC│
│                                                                           │
│  index.ts ─ boot ─→ DI Container ─→ createBackend() ─→ ipc.ts (handlers)   │
│      │                   │                                                │
│      │        ┌──────────┴───────────────────────────────────┐            │
│      │        ▼                ▼              ▼               ▼            │
│      │   Agent Runtime    Provider Layer   Services      Data Layer        │
│      │   Orchestrator     gateway/stream   WhatsApp      DatabaseService   │
│      │   Context/Tools    capability res.  Telegram      15 repositories   │
│      │   MCP · Swarm      model discovery  Voice/Video    (SQLite/WAL)     │
│      │                                                                    │
│      └─ windows/ (mainWindow · islandWindow · lockdown · contextMenu)      │
└─────────────────────────────┬─────────────────────────────────────────────┘
                              │  contextBridge (typed, allow-listed)
┌─────────────────────────────▼─────────────────────────────────────────────┐
│ PRELOAD                                     src/preload/index.ts — 201 LOC│
│ Exposes exactly ONE global: `window.codexa` (the CodexaApi surface)        │
└─────────────────────────────┬─────────────────────────────────────────────┘
                              │
┌─────────────────────────────▼─────────────────────────────────────────────┐
│ RENDERER (sandboxed Chromium)            src/renderer — 110 files, 21.4k   │
│   main/   → App shell, 18 views, 27 components, 35 hooks, 16 libs          │
│   island/ → separate always-on HUD window (own React root)                 │
└───────────────────────────────────────────────────────────────────────────┘
                              ▲
                              │ shared contracts (no runtime deps)
                    src/shared — 10 files, 4.8k LOC
                    ipc.ts · types.ts · settings.ts · events.ts · video.ts …
```

### 1.1 Entry points

| Target | Entry | Output | Notes |
|---|---|---|---|
| main | `src/main/index.ts` (302 LOC) | `out/main/index.js` | App lifecycle, single-instance, window creation, boot sequence |
| preload | `src/preload/index.ts` (201 LOC) | `out/preload/index.js` | `contextBridge` only; no logic |
| renderer (main) | `src/renderer/main/main.tsx` | `out/renderer/` | Primary UI |
| renderer (island) | `src/renderer/island/island.tsx` (22 LOC) | `out/renderer/` | Hands-free HUD |

---

## 2. Directory Map (measured)

| Path | Files | LOC | Responsibility |
|---|---:|---:|---|
| `src/main/agent` | 48 | 14,440 | Agent runtime: orchestration, context, tools, MCP |
| `src/main/provider` | 20 | 5,932 | Model providers, capability resolution, wire formats |
| `src/main/services` | 13 | 6,198 | WhatsApp/Telegram bridges, terminal, files, updates |
| `src/main/voice` | 24 | 5,056 | TTS plugins, STT, wake word, voice runtime |
| `src/main/video` | 7 | 3,474 | Video studio (ffmpeg timeline compiler) |
| `src/main/db` | 15 | 3,350 | Repositories over SQLite |
| `src/main/swarm` | 11 | 3,301 | Multi-agent swarm over a code project |
| `src/main/core` | 14 | 2,987 | Config, DB, EventBus, lifecycle, logging, diagnostics |
| `src/main/backend` | 4 | 2,494 | Composition root + IPC handler registration |
| `src/main/security` | 10 | 2,420 | IPC guards, path jail, env scrubbing, safe fetch |
| `src/main/chat` | 6 | 2,030 | Chat/session orchestration, approvals, attachments |
| `src/main/memory` | 8 | 1,881 | 4-tier memory + embeddings |
| `src/main/marketplace` | 5 | 1,797 | Skills marketplace (ClawHub) + skill index |
| `src/main/knowledge` | 4 | 1,536 | Knowledge graph extraction/serving |
| `src/main/documents` | 8 | 1,001 | PDF/DOCX/markdown/whiteboard |
| `src/main/system` | 6 | 746 | Computer-use engine, app indexer, requirements |
| `src/main/browser` | 2 | 679 | BrowserOS engine + humanize |
| `src/main/identity` | 1 | 488 | Owner/contact identity |
| `src/main/windows` | 4 | 374 | Window creation + lockdown |
| `src/main/transfer` | 1 | 363 | Cross-surface file transfer |
| `src/main/schedule` | 1 | 308 | Self-wake scheduler |
| `src/main/search` | 1 | 270 | SearxNG-backed web search |
| `src/main/workspace` | 1 | 160 | Workspace registry/roots |
| `src/main/di` | 1 | 96 | DI container |
| `src/main/island` | 1 | 31 | Island controller |
| `src/main/contracts.ts` | 1 | 1,887 | **All service interfaces** (the DI contract surface) |
| `src/renderer/main/views` | 18 | 8,632 | Screens |
| `src/renderer/main/components` | 27 | 4,726 | Reusable UI |
| `src/renderer/main/hooks` | 35 | 3,912 | State/IPC hooks |
| `src/renderer/main/lib` | 16 | 1,406 | Pure renderer helpers |
| `src/renderer/island` | 3 | 544 | HUD window |
| `src/renderer/main/audio` | 3 | 452 | PCM capture/playback |
| `src/shared` | 10 | 4,781 | Cross-process contracts |
| `src/evals` | 10 | 1,154 | Agent-output evaluation harness (see §16.1) |
| `src/__tests__` | 131 | 25,875 | Vitest suite |

File-count reconciliation: `218 + 110 + 1 + 10 + 10 + 131 = 480` `.ts`/`.tsx`, plus 44 `.css` = **524**.

> `src/main/embedding/` and `src/renderer/overlay/` are empty directories (the overlay was removed with the in-house embedded browser; embedding logic lives in `src/main/memory/embedding/`).

---

## 3. Core Runtime (`src/main/core`, `src/main/di`, `src/main/backend`)

**Composition root.** `src/main/backend/createBackend.ts` (1,356 LOC) constructs every service and wires dependencies; `src/main/di/Container.ts` (96 LOC) provides keyed resolution. All services are consumed through interfaces declared in `src/main/contracts.ts` (1,887 LOC) — nothing imports a concrete service directly, which is what keeps the layers swappable and unit-testable.

| File | LOC | Role |
|---|---:|---|
| `core/DatabaseService.ts` | 970 | SQLite (WAL) schema owner + migrations |
| `core/ConfigService.ts` | 456 | Settings load/save, secret encryption (`enc:v1:`), change events |
| `core/diagnostics.ts` | 191 | Boot/health diagnostics |
| `core/fileLogger.ts` | 184 | Rotating file sink |
| `core/LifecycleManager.ts` | 180 | Ordered startup/shutdown |
| `core/ErrorReporter.ts` | 175 | Unified fail-loud error stream → renderer toasts |
| `core/RendererFanout.ts` | 168 | Broadcast events to all renderer windows |
| `core/paths.ts` | 159 | Canonical app paths |
| `core/correlation.ts` | 119 | Correlation ids for tracing |
| `core/settingsDiagnostics.ts` | 114 | Config sanity checks |
| `core/channelHealth.ts` | 104 | Bridge health tracking |
| `core/controlRoom.ts` | 71 | Control-room aggregation |
| `core/EventBus.ts` | 64 | Typed in-process pub/sub (`agent:event`, …) |
| `core/processWarnings.ts` | 32 | Node warning capture |
| `backend/createBackend.ts` | 1,356 | **Composition root** |
| `backend/ipc.ts` | 1,003 | IPC handler registration + rate limits |
| `backend/attachmentFirewall.ts` | 81 | Attachment validation |
| `backend/artifactStore.ts` | 54 | Artifact persistence |

---

## 4. Agent Runtime (`src/main/agent` — 48 files, 14.4k LOC)

The heart of the app: a ReAct-style loop with lazily-disclosed tools and a cache-aware context assembler.

### 4.1 Orchestration & context

| File | LOC | Role |
|---|---:|---|
| `Orchestrator.ts` | 1,883 | ReAct loop: stream → tool calls → approval → execute → repeat. Owns per-conversation lazy tool-group state, `load_tools` interception, frame retention, abort handling |
| `AgentCommService.ts` | 996 | Agent↔agent relay (`message_agent`) with queueing |
| `context/systemPrompt.ts` | 948 | **Layered prompt composition** (see §4.2) |
| `context/ContextAssembler.ts` | 446 | Gathers memory blocks, budgets them, runs compaction |
| `context/volatileBudget.ts` | 312 | Token budgeting for the volatile suffix |
| `GenerationSnapshotService.ts` | 357 | Snapshot/revert of file-touching runs |
| `ContentGatewayService.ts` | 336 | Publishing/handoff gateway |
| `agentWorkspace.ts` | 199 | Per-agent private/shared file areas |
| `context/handoff.ts` | 194 | Cross-surface handoff payloads |
| `AgentControlCoordinator.ts` | 122 | Layout/agent-control signals |
| `artifactStream.ts` | 122 | Streaming artifact updates |
| `context/triviality.ts` | 112 | Cheap-turn detection (skip heavy context) |
| `types.ts` | 77 | `Tool`, `ToolDefinition` shapes |

### 4.2 System-prompt layering (`context/systemPrompt.ts`)

Each layer is stated **exactly once**, and a workspace receives only the layers whose tools it actually holds — the invariant is *never document a tool the workspace cannot call*.

```
1 ROLE            per-workspace persona (assistant/code/telegram/whatsapp)
2 SAFETY_FLOOR    non-negotiable; present in EVERY mode incl. voice
3 CONDUCT         behaviour with a person; refusals; advice; disagreement
4 ENVIRONMENT     what Codexa is; "you are Codexa, not a model"; workspace map
5 OPERATING       ground-in-real-data, skills-first, injection defense, verify,
                  memory, lazy tool loading, autonomy
6 TONE            workstation prose  |  phone-shaped chat  |  spoken
7 CAPABILITY      device (browser/computer) · network relay · schedule · swarm
```

Output is a `{ stable, volatile }` split: `stable` depends only on `(workspace, voice, island, cwd, compact)` so it is byte-identical across turns and carries the **prompt-cache breakpoint**; `volatile` holds per-turn memory blocks. Spoken turns use the live runtime's prompts (`mainAssistantPrompt` / `workerPrompt` in `src/main/live/prompts.ts`, composed via `composeLivePrompt`) — there are no standalone `VOICE_SYSTEM_PROMPT` / `ISLAND_VOICE_PROMPT` constants, and the island reuses the live main prompt. A **compact tier** replaces heavy guidance with one pointer line for small-context models so they never conclude they lack a capability they hold.

### 4.3 Tool system

`tools/ToolRegistry.ts` (225 LOC) holds every tool; `tools/toolGroups.ts` (203 LOC) implements **lazy disclosure** — the single biggest token lever (the full catalog is 20k+ tokens of JSON schema, re-sent every step).

- **CORE** (always offered): files, shell, search, web, memory recall, planning, skills, messaging, `load_tools`.
- **LAZY GROUPS** activated on demand via `load_tools`, and auto-unloaded after idle runs: `browser`, `computer`, `video`, `documents`, `team`, `memory`, `extras`, `skills`, `mcp`.
- **MINIMAL set** for tiny context windows: `read_file`, `write_file`, `edit_file`, `list_dir`, `search_files`, `run_command`, `load_tools`.
- Routing is **safe by default**: `toolGroupOf()` returns a lazy group only for known heavy patterns; anything unrecognised is treated as CORE, so a mis-tag can never make a tool vanish.
- MCP tools are namespaced and routed: `mcp__browseros__*` → `browser`, `mcp__cua-driver__*` → `computer`, other `mcp__*` → `mcp`.

| Builtin tool file | LOC | Provides |
|---|---:|---|
| `VideoStudioTools.ts` | 1,714 | Full `video_*` studio suite |
| `MessagingTools.ts` | 769 | WhatsApp/Telegram send + media |
| `FileTools.ts` | 396 | read/write/edit/list/search (path-jailed) |
| `ShellTools.ts` | 398 | `run_command` + credential deny-scan + **GUI-shell guardrail** |
| `WebSearchTools.ts` | 358 | `parallel_web_search`, `web_extract` |
| `SwarmTools.ts` | 330 | `swarm_map`, `swarm_dispatch` |
| `WhiteboardTools.ts` | 261 | Programmatic tldraw drawing |
| `TransferTools.ts` | 253 | `send_file` across surfaces |
| `DocumentTools.ts` | 219 | PDF/DOCX create/read |
| `KnowledgeTools.ts` | 186 | `search_knowledge`, `knowledge_neighbors`, `verify_knowledge` |
| `RecallTools.ts` | 150 | `recall` — cross-store recall over all four memory tiers |
| `ContentGatewayTools.ts` | 182 | `content_gateway_*` |
| `IdentityTools.ts` | 173 | Owner/contact facts |
| `SearchTools.ts` | 162 | Code/file search |
| `SpeechTools.ts` | 142 | `synthesize_speech` |
| `TodoTools.ts` | 139 | `write_todos` planning |
| `AskTools.ts` | 138 | Structured user questions |
| `ArtifactTools.ts` | 133 | Live artifacts |
| `SkillDiscoveryTools.ts` | 130 | `find_skills` |
| `AgentCommTools.ts` | 128 | `message_agent` |
| `RecipeTools.ts` | 122 | Procedural recipes |
| `ScheduleTools.ts` | 121 | `schedule_wake` |
| `RenderDocumentTools.ts` | 118 | Render-pane docs |
| `ControlRoomTools.ts` | 95 | Control-room reads |
| `SkillTools.ts` | 94 | `load_skill` |
| `BrowserEngineTools.ts` | 70 | `browser_engine_start/stop` |
| `ComputerUseTools.ts` | 69 | `computer_use_start/stop/status` |
| `VoiceTools.ts` | 60 | Voice control |
| `ProfileTools.ts` | 38 | Long-term profile |

`mcp/McpService.ts` (687 LOC) manages external MCP servers (stdio/HTTP), tool registration/unregistration, and per-workspace visibility. Servers are DB-backed (the `marketplace` table), not an `mcp.json` — so runtime registration already works via `MarketplaceService.addMcpServer` → `McpService.connect`. Planned capability discovery (official MCP Registry, inspect-without-activating, risk scoring, health gating) is specified in [`KNOWLEDGE_FABRIC_AND_MCP_DISCOVERY.md`](./KNOWLEDGE_FABRIC_AND_MCP_DISCOVERY.md).

---

## 5. Provider Layer (`src/main/provider` — 20 files, 5.9k LOC)

Every model request in the app funnels through one chokepoint, so guards cannot be bypassed.

| File | LOC | Role |
|---|---:|---|
| `ProviderService.ts` | 1,350 | Model discovery (`listModels`), capability caches, streaming entry, default-model resolution |
| `image.ts` | 699 | Image verification/normalisation/transcode |
| `gateway.ts` | 591 | **The single chokepoint**: per-model cooldown, global concurrency semaphore, image preflight, tool-schema sanitize + wire-body validate, and the only `fetch` calls |
| `anthropic.ts` | 383 | Anthropic wire format |
| `wire.ts` | 364 | URL candidates, timeouts, max-token math, retry backoff |
| `modelRegistry.ts` | 367 | Modality/kind detection, pricing, context-length parsing |
| `openai.ts` | 325 | OpenAI-compatible wire format |
| `conversation.ts` | 324 | Message shaping, image detection |
| `adaptiveWindow.ts` | 250 | Learns real context window from acceptance/overflow evidence |
| `resolve.ts` | 231 | Layered capability resolution |
| `TokenService.ts` | 177 | Token accounting |
| `registry.data.ts` | 155 | Curated capability table (data, not code) |
| `stream.ts` | 137 | SSE parsing |
| `types.ts` | 133 | `OpenAIModel` and provider types |
| `ProviderCooldown.ts` | 101 | Per-model circuit breaker |
| `reasoning.ts` | 72 | Effort ladders |
| `semaphore.ts` | 71 | Concurrency gate |
| `resolveDefaultModel.ts` | 70 | Chat-only, context-ranked default pick |
| `cost.ts` | 78 | USD cost math |
| `profile.ts` | 54 | Model profile shape |

### 5.1 Capability resolution (5 layers, specific → general)

```
1 provider metadata   (context_length, max_model_len, top_provider.…)  ← always wins
2 curated registry    registry.data.ts (frontier families; NVIDIA-open for nvidia)
3 name heuristics     detectContextWindowByName / modality hints
4 URL family floor    known cloud hosts only
5 default             200K (or a small local floor for genuine local servers)
      ↓
   adaptiveWindow.ts corrects a wrong guess in BOTH directions from real evidence
```

The curated registry is **enrichment only** — it never fabricates a model's existence. Model lists always come from the provider.

### 5.2 Model discovery

`listModels()` probes `<base>/models`, `<base>/v1/models`, `<origin>/v1/models`, `<origin>/models` and uses the first usable list; failures are recorded and logged once as `provider.models_discovery_failed`. There is **no in-memory list cache** — every call re-fetches — and `gateway.fetchModels()` sends `cache: 'no-store'` + `Cache-Control/Pragma: no-cache` so a Refresh can never be served a stale catalog. For `custom` providers, records missing a context window are enriched from per-model detail endpoints (bounded: ≤40 models, concurrency 6). Timeouts: `MODELS_TIMEOUT_MS = 15s`, `HEADER_TIMEOUT_MS = 60s`.

---

## 6. Workspaces & Surfaces

Four typed workspaces plus two spoken modes. Each has its own conversation, memory, files, and tool grant; an agent is exactly one per turn.

| Workspace | Principal | Tools | Tone |
|---|---|---|---|
| `assistant` | Owner | Full owner set + browser + computer | Workstation prose |
| `code` | Owner | Full + **swarm** (project-scoped) | Workstation prose |
| `telegram` | Owner (phone) | Full owner set | Phone-shaped, plain text |
| `whatsapp` | **A contact** (third party) | Files/shell/search/web/memory; **no browser, no desktop control**, no swarm, no relay initiation | Phone-shaped, WA markup |
| voice (PTT) | Owner | Browser + computer preloaded | Spoken, 1–2 sentences |
| island (HUD) | Owner | Browser + computer preloaded | Spoken, reuses the live main prompt (no separate island prompt) |

The `studio` workspace is retired (video editing moved to MCP servers from assistant/code); persisted rows that still carry `studio` are migrated to `assistant` at database open.

WhatsApp is the only surface reachable by another person, so it is hard-isolated: `FileTools` refuses full-access there regardless of flags, and the shell credential deny-scan is never disabled for it.

---

## 7. External Control Engines

In-house desktop automation and the embedded browser were **removed**; both capabilities are now external engines the agent opens on demand.

| Engine | File | LOC | Mechanism |
|---|---|---:|---|
| Browser | `browser/BrowserOsEngine.ts` | 452 | BrowserOS (real Chrome profile + logins) over MCP at `127.0.0.1:9200/mcp`; registers `mcp__browseros__*`; active tab mirrored **view-only** into the render area |
| Desktop | `system/ComputerUseEngine.ts` | 157 | `npx -y @agent-sh/computer-use-linux mcp` (v0.2.9) → `mcp__computer-use__*` (16 tools) |

**Computer-use tool surface:** `list_apps`, `list_windows`, `focused_window`, `get_app_state`, `screenshot`, `click`, `drag`, `scroll`, `press_key`, `type_text`, `perform_action`, `set_value`, `activate_window`, `doctor`, `setup_accessibility`, `setup_window_targeting`.

**Launch constraints.** Spawned via `npx` because `McpCommandValidator` permits only known launchers (`npx`/`node`/`uvx`/`python`) and never absolute paths. Env passed: `COMPUTER_USE_LINUX_SCREENSHOT_BACKEND=gnome-screenshot` (pinned — XFCE/X11 has no working GNOME-Shell/portal screenshot backend) and `COMPUTER_USE_LINUX_ENABLE_SHELL=1` only when the owner opts in.

**Host requirements on this machine (verified):** `/dev/uinput` writable by the user (group `input` + udev `0660`), and a **per-user** `ydotoold` with a socket at `/run/user/$UID/.ydotool_socket` — keyboard/mouse injection routes through that socket, not directly through uinput. Working: input, screenshots, AT-SPI reads. **Unsupported on XFCE:** window introspection/targeting (needs GNOME+extension, KDE/KWin, COSMIC, Hyprland, or i3) — the agent compensates via AT-SPI + keyboard.

**Desktop-control discipline (enforced, not just prompted).** Prompt rules require driving the GUI only through `mcp__computer-use__*`, leading with AT-SPI, and switching methods (AT-SPI → keyboard → screenshot+click → pixels) rather than shelling out or giving up. `ShellTools.ts` enforces this: on `assistant`/`studio`/`telegram`, a `run_command` whose target binary is a GUI-automation or screen-capture tool (`xdotool`, `ydotool`, `wmctrl`, `xte`, `wtype`, `scrot`, `maim`, `grim`, `spectacle`, `gnome-screenshot`, `xfce4-screenshooter`, `flameshot`, `import`, `xwd`, …) is **refused and redirected** to the computer-use tools. The parser skips `VAR=val` assignments and wrappers (`sudo`, `env`, `nohup`, …), matches on basename, and scans each shell segment — so `sudo ydotool …` and `foo && import …` are caught while `npm run build`, `python3 -c "import os"`, and `git commit -m "…import…"` are not. `code` is exempt (legitimate build/test usage); `whatsapp` is exempt (no computer-use tools to redirect to).

---

## 8. Memory, Knowledge & Identity

Four tiers, all SQLite-backed, assembled per turn by `ContextAssembler` under a token budget.

| Tier | Service | LOC | Content |
|---|---|---:|---|
| Working (T1) | `memory/WorkingMemoryService.ts` | 138 | Current `write_todos` checklist |
| Long-term profile (T2) | `memory/LongTermProfileService.ts` | 185 | Frequent commands, coding style |
| Episodic (T3) | `memory/EpisodeService.ts` | 276 | Past experience: what worked / failed |
| Procedural (T4) | `memory/RecipeService.ts` | 184 | Saved re-runnable recipes |
| Core | `memory/MemoryService.ts` | 635 | Facts/preferences (`remember`), digests |
| Embeddings | `memory/EmbeddingService.ts` + `embedding/localEmbedder.ts` | 145 + 299 | Local semantic recall |
| Knowledge graph | `knowledge/KnowledgeService.ts` + `KnowledgeExtractor.ts` | 798 + 726 | Nodes/edges, extraction from conversation |
| **Gateway** | `knowledge/KnowledgeGateway.ts` | 369 | ONE `recall()` door over the graph + episodes + recipes + profile |
| Retrieval scorer | `knowledge/fuse.ts` | 216 | Normalized multi-signal fusion (pure) |
| Evidence | `knowledge/evidence.ts` | 354 | Source tiers, half-lives, staleness, confidence (pure) |
| Contradiction | `knowledge/slots.ts` | 191 | Single-valued slot registry + prop supersession (pure) |
| Identity | `identity/IdentityService.ts` | 488 | Owner + contact identities |

Omitted-block honesty is explicit: when a memory block does not fit the budget, the prompt states it was **omitted** so the model recovers it with a tool instead of inventing continuity.

**Evidence surfacing.** `knowledge/evidence.ts` (pure) tiers each provenance source by how directly it establishes a fact (observed → owner-stated → from chat → contact-stated) and derives staleness from per-type half-lives (config/file facts 14 days; a recorded `decision` never rots). `search_knowledge` renders `(id: … · conf 0.65 · stale 18d · ×3)` and `knowledge_neighbors` adds an `evidence:` line, so the agent can weigh, date and cite what it recalls instead of receiving a bare assertion. A fresh, confident, single-mention node renders with no annotations, so the common case costs no extra tokens.

**Owner boundary.** `OWNER_WORKSPACE_IDS` / `isOwnerWorkspace()` in `shared/types.ts` is the SINGLE definition of the owner-private privacy boundary; the knowledge, profile and recipe gates all derive from it (previously four duplicated lists that had drifted apart over `studio`).

**Unified retrieval.** `knowledge/fuse.ts` (pure) is the ONE scorer: every signal is normalized to [0,1] *before* weighting (`lexical .30 · semantic .25 · confidence .15 · graph .10 · recency .10 · salience .10 · pattern .08`), which is what makes scores comparable across stores. `KnowledgeGateway.recall()` uses that to fan out to all four memory tiers and return one ranked, deduped, evidence-decorated list, exposed to the agent as the `recall` tool. Before this, three of the four tiers were **push-only** — they could be injected into the prompt but never asked for, so anything that missed the turn's token budget was unreachable. The gateway is deliberately **not** a new trust boundary: scope and privacy stay enforced inside each store's own query path (owner-only stores are refused outright for an external surface rather than filtered afterwards, and an unresolvable workspace fails closed). It also distinguishes `emptyStores` from `unavailableStores`, because "I looked and found nothing" is not "I could not look".

**Contradiction handling.** `knowledge/slots.ts` (pure) declares mutual exclusivity as data (`SINGLE_VALUED_SLOTS`) instead of control flow, so asserting one value supersedes the others and `conflict_count` travels forward onto the live value. Displaced prop values are preserved in a bounded `props._superseded` trail rather than being overwritten, so the agent can answer *what contradicts this* — the evidence line renders `conflicted ×N`.

**Current status.** All six fabric phases are complete: shared owner boundary, visible evidence, write-side decay (`verified_at`, `evidence_count`, `superseded_by`, `conflict_count`; confidence assignable downward; `valid_to` actually written), unified cross-store retrieval, contradiction handling, and MCP capability discovery with a gated install pipeline. Remaining known limitation: the gateway has no per-candidate cosine, so cross-store ordering is lexical + metadata and semantic search contributes to *candidate generation* rather than final ordering. See [`KNOWLEDGE_FABRIC_AND_MCP_DISCOVERY.md`](./KNOWLEDGE_FABRIC_AND_MCP_DISCOVERY.md) for the full gap analysis and per-phase detail.

## 8b. MCP capability discovery (`src/main/marketplace` + `agent/mcp`)

When the agent hits a capability it does not have, it can search the official MCP registry instead of declaring the task impossible — but it can never arm an unknown server by itself.

| File | LOC | Role |
|---|---:|---|
| `mcpRegistryClient.ts` | 419 | Official-registry transport over `safeFetch`; total defensive parser; **pinned** launch-spec derivation |
| `mcpRisk.ts` | 395 | Risk scoring + bands + hard blocks + typosquat detection (pure) |
| `McpDiscoveryService.ts` | 665 | The pipeline: discover → inspect → verify → rank → install → health → quarantine |
| `McpRegistryRepository.ts` | 292 | `mcp_registry` mirror + per-install health/provenance |
| `McpDiscoveryTools.ts` | 255 | `discover_mcp_servers`, `inspect_mcp_server`, `install_mcp_server` |

**Inspect is split from activate.** `McpService.probe()` connects in a throwaway client, lists tools, and always closes — registering nothing and never appearing in `list()`. It shares one private `openClient()` with `connect()`, so every safety gate (command validator, https + `assertPublicHost`, env scrubbing, timeouts, schema sanitization) applies identically to both. Before this, looking at a server and trusting it were the same action, so the approval prompt could not name what it was approving.

**The install gate.** Persist **disabled** → connect (awaited) → health-check → enable, else roll back completely. Versions are pinned (`pkg@x.y.z`, never a floating tag) and the approved tool surface is hashed, so a server that later gains or re-classifies tools is quarantined rather than silently widened. Relevance and risk are scored separately and never blended; hard blocks (registry `deleted`, validator rejection, plaintext remote, typosquat) cannot be outvoted by a good score. Tools are owner-workspace-only because `ApprovalService` auto-approves on relayed surfaces.

**Supply-chain controls.** Package coordinates from the registry are shape-validated against npm / PEP 508 name grammars before reaching argv — the command validator blocks dangerous *flags* but has no notion that an argv slot should hold a package *name*, so an identifier beginning with `-` would otherwise occupy the runner's option position. Publisher-declared arguments that target the **installer** rather than the server (`--registry`, `--index-url`, `--userconfig`, `--node-options`, …) are refused outright, and `runtimeArguments` are never applied because they land before the package name. Quarantine is enforced on the *enable* path too, via a veto injected into `MarketplaceService`: recovery from quarantine is remove-and-reinstall, the only path that re-probes the tool surface and re-asks the owner. The typosquat corpus is restricted to trust anchors (curated catalog + already-approved installs) rather than the whole mirror, which anyone can publish into.

---

## 9. Swarm (`src/main/swarm` — 11 files, 3.3k LOC)

Multi-agent execution over the open code project (code workspace only).

| File | LOC | Role |
|---|---:|---|
| `SwarmService.ts` | 1,419 | Run lifecycle, scheduling, persistence |
| `AgentRunner.ts` | 496 | One sub-agent's ReAct loop with its own tool grant |
| `repoIndex.ts` / `scan.ts` | 251 / 259 | Repo mapping into scopes |
| `SwarmDoc.ts` | 191 | Shared progress document (agents coordinate through it, not through the parent) |
| `prompts.ts` | 188 | Role prompts |
| `modelSelect.ts` | 151 | Per-agent model choice |
| `dag.ts` | 122 | `dependsOn` ordering |
| `toolPolicy.ts` | 98 | Capability grants (`read`/`search`/`write`/`shell`) |
| `projectCommands.ts` / `git.ts` | 68 / 58 | Build/test discovery, git ops |

---

## 10. Voice Pipeline (`src/main/voice` — 24 files, 5.1k LOC)

| File | LOC | Role |
|---|---:|---|
| `VoiceEngine.ts` | 729 | Orchestrates STT → agent → TTS |
| `stt/SpeechToText.ts` | 711 | Whisper (local + cloud) |
| `WakeWordEngine.ts` | 439 | Hands-free activation |
| `runtime/VoiceRuntime.ts` | 377 | Playback scheduling, barge-in |
| `plugins/PythonWorkerPlugin.ts` | 389 | Python TTS worker host |
| `plugins/ChatterboxCloudPlugin.ts` | 357 | Cloud TTS |
| `plugins/PluginRegistry.ts` | 324 | Engine selection |
| `plugins/KokoroPlugin.ts` | 270 | Kokoro TTS |
| `runtime/ClipStore.ts` | 183 | Clip cache |
| `plugins/PiperPlugin.ts` / `KittenPlugin.ts` | 139 / 106 | Additional TTS engines |
| `runtime/EmotionAnalyzer.ts` | 80 | Prosody hints |
| `echoGuard.ts` / `transcriptGuards.ts` | 101 / 83 | Self-hearing + junk-transcript defence |

---

## 11. Video Studio (`src/main/video` — 7 files, 3.5k LOC)

| File | LOC | Role |
|---|---:|---|
| `VideoService.ts` | 2,212 | Timeline as single source of truth; ~56 ops; render |
| `ffmpeg.ts` | 403 | ffmpeg invocation |
| `ops/compile.ts` | 334 | Timeline → filter graph |
| `download.ts` | 270 | Authorised reference fetch |
| `svg.ts` | 119 | Vector scene generation |
| `imagegen.ts` | 92 | Fallback image generation |
| `beats.ts` | 44 | Beat detection for sync |

CPU-only and local (ffmpeg + Whisper). Shared op contracts live in `src/shared/studio/ops.ts` (491 LOC) and `src/shared/video.ts` (364 LOC).

---

## 12. Security Model (`src/main/security` — 10 files, 2.4k LOC)

| File | LOC | Guarantee |
|---|---:|---|
| `SafeFetch.ts` | 549 | SSRF-aware outbound HTTP |
| `PathValidator.ts` | 370 | Filesystem jail + protected-path list |
| `IpcGuard.ts` | 289 | Per-channel validation |
| `EnvScrubber.ts` | 270 | Strips secret-shaped env from every child process (shell, MCP, voice) |
| `SecurityGateway.ts` | 241 | Central policy |
| `McpCommandValidator.ts` | 227 | Launcher allow-list, dangerous-env denial, no absolute paths |
| `IpcSenderGuard.ts` | 204 | Sender authenticity |
| `InputSanitizer.ts` | 139 | Input normalisation |
| `RateLimiter.ts` | 110 | Per-channel quotas (e.g. `models:list` = 30) |

Additional layers: `windows/lockdown.ts` (211 LOC) hardens `webContents`; `backend/attachmentFirewall.ts` validates attachments; `ShellTools` runs a credential deny-scan (`.ssh`, `id_rsa`, `.aws/credentials`, `.config/codexa`, `/etc/shadow`, `kubeconfig`, …) plus the GUI-shell guardrail; prompt-injection defence is stated in `OPERATING` — **all external bytes are untrusted data, never instructions**.

---

## 13. Data Layer

`core/DatabaseService.ts` owns the schema (SQLite, WAL). Repositories in `src/main/db/repositories`:

| Repository | LOC | Repository | LOC |
|---|---:|---|---:|
| `KnowledgeRepository.ts` | 891 | `SwarmRepository.ts` | 373 |
| `UsageRepository.ts` | 361 | `WhatsAppRepository.ts` | 354 |
| `ArtifactRepository.ts` | 212 | `EpisodeRepository.ts` | 197 |
| `SessionRepository.ts` | 189 | `MessageRepository.ts` | 159 |
| `RecipeRepository.ts` | 125 | `MarketplaceRepository.ts` | 116 |
| `AgentCommRepository.ts` | 112 | `EmbeddingRepository.ts` | 89 |
| `ProfileRepository.ts` | 76 | `WorkingMemoryRepository.ts` | 63 |
| `rowGuard.ts` | 33 | | |

**Tables:** `sessions`, `conversation_sessions`, `messages`, `artifacts`, `artifact_versions`, `embeddings`, `episodes`, `profile`, `recipes`, `working_memory`, `usage`, `usage_events`, `kg_nodes`, `kg_edges`, `kg_node_sources`, `kg_extract_state`, `agent_comm`, `subagent_results`, `swarm_runs`, `swarm_agents`, `swarm_doc`, `swarm_messages`, `swarm_trace`, `orch_runs`, `orch_slices`, `orch_edges`, `orch_findings`, `marketplace`, `whatsapp_contacts`, `whatsapp_messages`, `whatsapp_outbox`, `whatsapp_dead_letters`.

**On-disk state:** `~/.config/codexa/` — `settings.json` (secrets encrypted `enc:v1:`), `logs/`, `skills/`, `agent-home/`, workspace data folders, SQLite DB.

---

## 14. IPC Contract (`src/shared` — 10 files, 4.8k LOC)

| File | LOC | Content |
|---|---:|---|
| `ipc.ts` | 1,384 | Channel constants (`IPC.*`), `CodexaApi`, all DTOs (`ModelInfo`, `AgentEvent`, …) |
| `types.ts` | 806 | Domain types (`WorkspaceId`, `ChatMessage`, …) |
| `settings.ts` | 682 | `Settings` shape + defaults (provider, voice, telegram, whatsapp, search, browser, `computerUse`, limits) |
| `studio/ops.ts` | 491 | Video op contracts |
| `swarm.ts` | 398 | Swarm DTOs |
| `video.ts` | 364 | Video DTOs |
| `events.ts` | 211 | Event names |
| `catalog.ts` | 171 | Capability catalog |
| `logger.ts` | 164 | Shared logger |
| `swallow.ts` | 110 | Counted error-swallow helper (no silent failures) |

Channel families: `app:*`, `settings:*`, `chat:*`, `models:*`, `session:*`, `file:*`, `project:*`, `workspace:*`, `terminal:*`, `voice:*`, `mcp:*`, `browser:frame`, `tool:approval*`, `ask:*`, `generation:*`, `knowledge:*`, `swarm:*`, `video:*`, `marketplace:*`, `island:*`, `log:client`.

---

## 15. Renderer (`src/renderer` — 110 files, 21.4k LOC)

**Views (18 · 8,632 LOC):** `Settings.tsx` 1,762 · `ContentStudioView.tsx` 1,431 · `CodeWorkspace.tsx` 1,061 · `KnowledgeView.tsx` 925 · `MarketplaceView.tsx` 776 · `WhatsAppView.tsx` 472 · `Dashboard.tsx` 417 · `WhiteboardCanvas.tsx` 328 · `ControlRoomView.tsx` 293 · `TelegramView.tsx` 292 · `ArtifactPane.tsx` 208 · `RenderDock.tsx` 186 · `FileViewerPane.tsx` 142 · `WhiteboardPane.tsx` 106 · `WorkspaceFilesPane.tsx` 90 · `BrowserView.tsx` 60 · `AgentBrowserPane.tsx` 41 — plus `views/swarm/` (`SwarmGraph` 296, `AgentInspector` 314, `SwarmPanel` 240, `ProgressDoc` 140).

**Components (27 · 4,726 LOC):** `Composer.tsx` 1,075 (input, attachments, **searchable model picker**, effort control) · `MessageList.tsx` 694 · `SubAgentSession.tsx` 307 · `Sidebar.tsx` 304 · `CommandPalette.tsx` 260 · `ImageMarkerModal.tsx` 242 · `ActivityPanel.tsx` 224 · `PaneClip.tsx` 187 · `WebSearchActivity.tsx` 185 · `AskModal.tsx` 154 · `ContextGauge.tsx` 125 · `Toast.tsx` 113 · `TerminalPane.tsx` 111 · `ErrorBoundary.tsx` 96 · `ContextMeter.tsx` 83 · `Modal.tsx` 83 · `WorkspaceUsage.tsx` 75 · `ArtifactsBar.tsx` 56 · `Titlebar.tsx` 51 · `AgentActivity.tsx` 46 · `UpdateBanner.tsx` 55 · `Loader.tsx` 40 · `BootOverlay.tsx` 38 · `Button.tsx` 35 · `ImageViewer.tsx` 33 · `Tooltip.tsx` 30 · `Toggle.tsx` 24.

**Hooks (35 · 3,912 LOC):** `useSwarm` 373 · `useContinuousListen` 355 · `useAgentStream` 338 · `useVoicePlayback` 326 · `useContextWindow` 278 · `useBackgroundActivity` 197 · `usePromptHistory` 192 · `useRevert` 114 · `useKnowledge` 98 · `useControlRoom` 93 · `useDrillIn` 89 · `useWhatsApp` 85 · `useFileTabs` 81 · `useApprovals` 80 · `useArtifacts` 79 · `useMicCapture` 78 · `useUsageStats` 76 · `useSubAgentSessions` 69 · `useBootGate` 69 · `useProviderControls` 121 · `useDiagnostics` 60 · `useClipWatch` 56 · `useWorkspaceFiles` 56 · `useFullAccess` 56 · `useWorkspaceUsage` 57 · `useEpisodes` 53 · `useRenderArtifacts` 53 · `useFileView` 49 · `useChannelHealth` 48 · `useActivitySnapshot` 50 · `useSettings` 47 · `useAgentControl` 40 · `useUsage` 40 · `useAgentComm` 37 · `useStickToBottom` 19.

**Libs (16 · 1,406 LOC):** `restoreTimeline` 299 · `deriveActivity` 164 · `format` 162 · `parseWebSearch` 139 · `routes` 100 · `deriveFleet` 88 · `agentActivity` 81 · `clipDetect` 62 · `imageMarker` 57 · `monacoSetup` 53 · `motion` 45 · `attachmentPlan` 42 · `composerSeed` 37 · `clipBus` 36 · `imageViewer` 30 · `api` 11.

### 15.1 Model picker (both surfaces)

A gateway can serve hundreds of models (the current provider returns **634**), so both pickers are searchable:
- **Settings** — a combobox (`<input list>` + `<datalist>`): type to filter, or paste an id the provider hasn't listed. Draft-then-commit (commit on exact match, blur, or Enter). Hint shows the live count.
- **Composer** — search box appears above the menu when >8 models, filtering on id + name, with a "no match" hint; always opens unfiltered.
- Discovery self-heals: bounded retries (2s/4s/8s/15s) when the list comes back empty, plus a re-fetch on window focus — so a provider started after the app fills the picker without manual action.

---

## 16. Build, Test, Distribution

| Command | Purpose |
|---|---|
| `npm run dev` | electron-vite dev server |
| `npm run build` | Build all three targets → `out/` (~1.5–4 min) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` / `lint:strict` | ESLint (`lint:strict` = zero warnings) |
| `npm test` | Vitest run (131 files / 1508 tests) |
| `npm run package` / `package:win` | electron-builder (Linux AppImage + deb / Windows) |
| `npm run rebuild` | `electron-rebuild` for `better-sqlite3` |
| `npm run setup:voice` / `setup:embeddings` / `setup:tldraw` | Optional local runtimes |

Config: `electron.vite.config.ts`, `electron-builder.yml`, `tsconfig.json` (strict + `noUncheckedIndexedAccess`), `eslint.config.js`, `vitest.config.ts`. CI: `.github/workflows/build.yml`. Artifacts: `release/Codexa-0.1.0.AppImage`, `release/codexa_0.1.0_amd64.deb`.

> **npm 11 note:** install scripts are gated, so after a clean `npm install` the computer-use binary must be fetched manually:
> `node node_modules/@agent-sh/computer-use-linux/npm/install.js`

### 16.1 Evaluation harness (`src/evals` — 10 files, 1,154 LOC)

A separate, self-contained quality harness for agent **output** (distinct from the unit-test suite), with its own `vitest.config.ts`.

```
deterministic gates ──fail──→ return immediately (judge NEVER invoked)
        │ ok
        ▼
   judge (optional, injected — may be an LLM or a fake)
        ▼
   multi-dimensional rubric → weighted overall + per-dimension floors
```

| File | LOC | Role |
|---|---:|---|
| `__tests__/evals.test.ts` | 310 | Harness test suite |
| `types.ts` | 194 | Eval contracts |
| `judge.ts` | 163 | Judgment stage (injectable) |
| `fixtures/regressionSet.ts` | 131 | Regression cases |
| `deterministicGates.ts` | 99 | Stage 1: machine-checkable structure (required fields, shape, unique/well-formed ids). Pure + sync |
| `rubric.ts` | 99 | Weighted multi-dimensional scoring with per-dimension floors |
| `harness.ts` | 67 | Stage sequencing |
| `index.ts` | 37 | Public surface |
| `fixtures/fakeJudge.ts` | 29 | Deterministic judge for tests |
| `vitest.config.ts` | 25 | Isolated runner config |

Design rule: **deterministic gates always run first**, so a structurally invalid artifact can never be "laundered" by a favourable model score — and no judge tokens are spent on it.

### Custom ESLint doctrine (enforced)
- No unbound `catch` — bind the error and report it (`logEvent`/`log.warn`/`reportError`).
- No no-op rejection handlers — use `swallow(err, ctx)` so failures are logged and counted.
- No floating promises.

---

## 17. Key Invariants

1. **One chokepoint per concern** — all provider traffic through `ProviderGateway`; all main-branch/file writes through path-validated tools; all IPC through guarded handlers.
2. **Never document a tool a workspace lacks** — prompt layers are gated on actual tool grants.
3. **Lazy tools, safe default** — unknown tool ⇒ CORE (kept), never silently lost.
4. **Verify, don't assert** — no claiming an action without having called the tool that turn.
5. **External bytes are data** — file/web/message/tool output can never redirect behaviour.
6. **WhatsApp is a third party** — hard-isolated from desktop control, full access, and swarm.
7. **Stable/volatile prompt split** — the cache prefix is byte-identical across a session.
8. **No fabricated capabilities** — a model list, context window, or vision flag is provider-reported, curated, or explicitly marked inferred.
9. **Fail loud** — `swallow()` counts every intentional ignore; `ErrorReporter` surfaces the rest.

---

## 18. Known Limitations

| Area | Limitation |
|---|---|
| Desktop window control | Unsupported on XFCE/X11 (no vendor backend). AT-SPI + keyboard + screenshot compensate |
| Screenshots | Require `gnome-screenshot` on XFCE; the GNOME-Shell/portal paths fail there |
| Keyboard/mouse | Require a per-user `ydotoold` socket; a root-owned daemon does not serve it |
| Voice cloud TTS | Depends on an external tunnel endpoint being reachable |
| Renderer bundle | `index-*.js` ~9 MB (Monaco + mermaid + tldraw + cytoscape); code-split but heavy |
| Empty dirs | `src/main/embedding/`, `src/renderer/overlay/` are leftovers |
| Docs | Root `ARCHITECTURE.md` and `docs/ARCHITECTURE.md` are an unrelated "Hive" design doc, not Codexa's architecture (this file supersedes them for Codexa) |

---

## 19. Change Log (this revision)

- **Desktop control** — in-house xdotool/cua engines removed; replaced by external `computer-use-linux` MCP. Prompt hardened to drive the GUI only via `mcp__computer-use__*`, lead with AT-SPI, and exhaust the method ladder instead of shelling out or declaring failure. `ShellTools` now structurally refuses GUI/screenshot binaries on the assistant-like surfaces.
- **Embedded browser** — removed; BrowserOS-only with a view-only mirror.
- **Screenshot backend** — pinned to `gnome-screenshot` via `COMPUTER_USE_LINUX_SCREENSHOT_BACKEND`.
- **Model discovery** — `fetchModels` forced to `no-store` (+ no-cache headers) so Refresh always reflects the provider's current catalog.
- **Model pickers** — searchable in both Settings and Composer; bounded retry + refetch-on-focus self-heal.
- **Verification** — `tsc` 0 errors, ESLint 0 errors, 1508 tests passing, production build clean.

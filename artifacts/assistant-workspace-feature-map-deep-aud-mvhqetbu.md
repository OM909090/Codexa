# Codexa — Assistant Workspace: full feature map + deep audit

**Scope:** the `assistant` workspace = the Dashboard view (`src/renderer/main/views/Dashboard.tsx`), workspace id `assistant`, session ids `ws:assistant-<uuid>`.
**Mode:** read-only audit. Nothing was changed. This document is for discussion — no implementation until you pick an option.

---

## 1. What the assistant workspace is

Backend identity lives in `src/shared/types.ts`: `WORKSPACE_IDS = assistant | code | telegram | whatsapp`. `WorkspaceService` (`src/main/workspace/WorkspaceService.ts`) tracks the active one, coalesces rapid switches, and enforces per-workspace tool policy. For `assistant` the policy is `allowed: ['*']` — everything is permitted; the safety boundary is the **approval gate**, not the tool list. `WORKSPACE_AUTONOMY.assistant = 'prompt'` (a human answers destructive calls), `BROWSER_WORKSPACE_IDS` includes it, `OWNER_WORKSPACE_IDS` includes it (owner-private memory is readable here), and `HARD_ISOLATED_WORKSPACES` does not.

---

## 2. Feature map — everything the assistant workspace has

### 2.1 Surfaces (Dashboard, ⌘1)

The view is three columns: a **chat column** (transcript, artifacts bar, composer), a **render dock** (embedded browser / whiteboard / file tabs / rendered artifacts), and a **right rail** (activity + diagnostics, sessions list, agent-communications trail, recent episodes, workspace file tree).

| Surface | What it does |
|---|---|
| Transcript (`MessageList`) | User cards (text + image thumbnails, copy/edit/revert), assistant markdown, collapsible thinking, tool cards, to-do card, subagent rows, notices, compaction checkpoints, inline Allow/Cancel approvals, per-generation Revert |
| Composer | text, attachments (image / text / binary file), paste-as-attachment, screenshot region-crop, model picker, effort picker, Ask/Full-access toggle, Open browser, Open whiteboard, dictation, send/stop |
| Render dock | BrowserOS live mirror (the owner's real Chrome), tldraw whiteboard, file tabs (PDF/image/HTML/DOCX/text/media), artifact pane (markdown/html/svg/mermaid/code) streamed live as the model types it |
| Right rail | ActivityPanel (channel health, diagnostics drawer), Sessions (search + restore, top 20), Agent Communications, Recent tasks (episodes), Files tree |
| Elsewhere | Voice: push-to-talk + hands-free island; Control Room, Knowledge, Marketplace, Settings, standalone Browser view |

### 2.2 Agent runtime

ReAct loop in `src/main/agent/Orchestrator.ts` (3274 lines) with: lazy tool groups (`load_tools`), inline approvals, `ask_questions` modal, context ledger + meter + compaction (85% of usable capacity), per-model token/cost accounting, loop detector, generation revert with file snapshots, session journal + multi-session support, session stamping so a task streaming in session B never renders into session A.

### 2.3 Tool surface for `assistant`

Always on: `read_file`, `write_file`, `edit_file`, `edit_many`, `list_dir`, `search_files`, `run_command`, `parallel_web_search`, `web_extract`, memory tools (`search_memory`, `read_memory_book`, `remember_fact`, …), knowledge tools, `write_todos`, `update_notes`, `find_skills`/`load_skill`, `message_agent`, `send_file`, `ask_questions`, `transcribe_audio`/`synthesize_speech`, `request_human_voice_call`, `load_tools`.

Lazy groups: **browser** (`browser_engine_start/stop/engines` → `mcp__browseros__*`), **computer** (`computer_use_*` → `mcp__cua-driver__*`), **video** (`remotion_*` → `mcp__remotion-studio__*`), **swarm** (`swarm_dispatch` + coordination; `swarm_map` is code-only), **documents** (PDF/DOCX/read/open_file/whiteboard), **extras** (`schedule_wake`, `report_issue`), **skills** (marketplace), **mcp** (discover/inspect/install + servers).

### 2.4 The ten ways the agent can "say" something

1. Assistant text reply (markdown) → transcript.
2. Tool row → compact card, expandable with input/result.
3. Thinking block (collapsible).
4. **Tool-result images** (computer-use screenshots, BrowserOS screenshots) → inside the *expanded* tool card only.
5. Live artifact stream → dock pane.
6. Whiteboard drawing → dock pane.
7. A file it created → file tab / file viewer pane.
8. Browser page → live embedded mirror.
9. Voice (TTS) → island or main window.
10. A relay to another workspace agent.

### 2.5 What it cannot do today

- Put an image, video or file **in the chat bubble**.
- Render **any remote image** anywhere (see B1 — CSP).
- Play a video inline in the transcript (only in the file-viewer dock tab).
- Send a file to the chat: `send_file` destinations are `telegram`, `whatsapp`, `assistant` (agent), `code` (agent) — there is no "chat" destination.
- Revert a specific turn correctly once a session passes 60 turns (see B3).

---

## 3. Bugs found (verified against the code, not inferred)

### B1 — HIGH · Remote images and video are CSP-blocked in the renderer
The built renderer ships `img-src 'self' data: blob:` and `media-src 'self' data: blob:` (`out/renderer/index.html`, from `src/renderer/index.html`). `src/main/windows/lockdown.ts` injects a *header* CSP whose `img-src` does include `https:` — but CSP policies are cumulative, so a page must satisfy **every** policy, and the effective allowance is the intersection: no `https` images, no `https` media. `src/shared/href.ts:sanitizeImageSrc` happily returns `http(s)` URLs — the sanitizer says yes, the browser says no.
**Effect:** `![](https://…)` in an assistant reply renders as a broken image, and `SafeMarkdown`'s `img` has no `onError`, so there is no explanation. This is the single reason "show me the picture from the web" cannot work today, and it also makes the search tool's promised "image/thumbnail previews" undeliverable.

### B2 — MED · The live web-search panel has no working links
`WebSearchTools.formatHits` emits each hit as `   🔗 https://…`, but `parseWebSearchResult` (`src/renderer/main/lib/parseWebSearch.ts`) only accepts a line that *starts* with `http`. I reproduced the exact output through the exact parser: every hit comes back with `url: ""`. The panel then renders each result as non-clickable plain text with no host, and the title keeps its literal `**Bold**` markers (the parser strips `_(engine)_`, not `**`). No test covers this parser, which is why the drift went unnoticed.

### B3 — HIGH · "Revert this turn" deletes the wrong turns after 60+ turns (destructive)
The renderer computes the ordinal of a prompt inside the **trimmed** timeline (`MAX_TASKS = 60`, oldest dropped, `useAgentStream.ts`). The backend (`ChatService.revertTo`) counts user prompts across the **whole persisted transcript**. The two indexes drift by the number of dropped turns. Click Revert on the oldest visible prompt in a long session and the backend truncates from the *first* prompt of the session — the whole conversation is wiped, and the UI reports success. There is no test covering the trimmed-vs-full index mismatch.

### B4 — MED · Tool-result images do not survive a restart
The persistence path deliberately compacts tool results (`compactToolResults` drops images), and the restore path (`buildRestored`) never rebuilds them. So a screenshot the agent took is visible live and gone after a restart — the transcript stops being a faithful record of what the agent saw.

### B5 — LOW/MED · The composer's web-search toggle is dead code
`ComposerContext.webSearch` exists and the Dashboard honours it (prefixing "Use web search to answer this:"), but the Composer always sends `webSearch: false`. There is no search toggle in the composer UI at all; the command-palette "Search the web" entry seeds the prompt text instead. The Dashboard branch is unreachable.

### B6 — MED · There is no media channel from agent to chat (the feature you asked about)
Nothing in the model can produce a media message: `render_document` kinds are markdown/html/svg/mermaid/code only, `send_file` has no "chat" destination, `ChatMessage.images` exists but is only ever set for **user** turns, and the assistant turn persists no media field. Tool-result images are the only media, and they are nested inside the expanded tool card.

### B7 — LOW · Broken media has no error state
`SafeMarkdown`'s `img` has no `onError`; the user-message thumbnails do. A blocked or dead URL therefore shows as an empty box rather than "image failed to load".

---

## 4. Missing features (against the ChatGPT behaviour you described)

1. **Media bubbles in the chat** — an image/video the agent posts inline, in the transcript, not in a dock tab.
2. **Web-sourced media** — an image search returns results; the agent should be able to show the actual pictures (and video previews), not print URLs.
3. **A first-class media message in the persisted transcript** — survive restart, sit next to the text, be part of the model-visible history.
4. **Remote media rendering** — either a CSP change or a main-process fetch→blob path.
5. **Video playback inline** — the app can already play a local file (`MediaPreview` + `readMediaFile` IPC + Blob URL); there is no equivalent for chat.
6. **File cards from the agent** — the agent creates a PDF; today the owner must find it in the Files rail or a dock tab.
7. **Correct per-turn revert** in long sessions (B3).
8. **Citations that open in the embedded browser** — links currently hand off to the OS browser via `shell.openExternal`, not to the in-app BrowserOS mirror.

---

## 5. The media feature — three architectures (pick one)

### Option A — Loosen CSP, let the model emit markdown media
Add `https:` to `img-src`/`media-src` in both CSPs and teach the model to write `![](thumb)` / link videos.
*Pros:* ~10 lines, no new IPC, no new event types, works for any markdown the model writes.
*Cons:* no inline video playback (a markdown link is not a `<video>`); every remote image is a live request from the owner's IP inside the chat (tracking/referrer exposure); no size or type control; still markdown-only and brittle; cannot show a local file the agent made (`file:` is blocked by design, deliberately).

### Option B — First-class media message (ChatGPT-style bubbles)
New agent event `media` (image | video | audio | file) + a tool the agent calls to post one; the renderer gets a `MediaBubble` in the transcript; images open in the existing `ImageViewer`; video plays from a Blob URL through the existing `readMediaFile` IPC; persistence reuses the existing `AttachmentStore` offload/rehydrate already used for user images.
*Pros:* exactly the behaviour you described; works for local files *and* web media; real video/audio playback; CSP untouched (`data:`/`blob:` are allowed); a gallery of N images is natural.
*Cons:* the biggest change: shared type + event + tool + renderer + persistence + restore + limits.

### Option C — Option B plus a main-process fetch (recommended)
Same as B, but when the agent posts a **remote URL**, main fetches it itself (through the existing `safeFetch` / `assertPublicHost` SSRF firewall, with size and MIME caps), caches it to the workspace folder, and emits the media event with a local path. The renderer never talks to the third-party host.
*Pros:* keeps the app's fail-closed CSP posture intact; arbitrary sources work (YouTube thumbnails, CDN images, Instagram); the owner gets a real local copy they can keep; the fetch is auditable and limit-capped.
*Cons:* adds a fetch/cache/cleanup path in main (the one piece not already present).

**My recommendation: C.** It is the only option that delivers the ChatGPT behaviour *and* keeps the renderer's "no remote content by default" posture, which the rest of the app is built around (fail-closed everywhere, `sanitizeImageSrc`, `no-referrer` on markdown images).

---

## 6. Decisions I need from you before implementing

1. **Architecture:** A, B, or C (I recommend C).
2. **Sources in scope:** only files the agent already has on disk; only remote URLs; or both?
3. **Video:** real inline playback (mp4/webm), or a poster + click-to-open in the dock?
4. **Surfaces:** assistant only, or assistant + code (both use the same `MessageList`)? Telegram/WhatsApp already have their own media channels — leave them alone?
5. **Persistence:** should media survive a restart in the transcript (yes = store in the workspace folder and rehydrate, like user images)?
6. **Limits:** max media per message, max file size, and should remote media be auto-downloaded into the workspace folder or held in a cache?

Once you answer those, I'll write the implementation plan (files touched, event shape, persistence path, limits, tests) for your review before touching code.

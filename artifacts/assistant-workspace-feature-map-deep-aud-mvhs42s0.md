# Codexa — Assistant Workspace: full feature map + deep audit (v2)

**Scope:** the `assistant` workspace = the Dashboard view (`src/renderer/main/views/Dashboard.tsx`), workspace id `assistant`, session ids `ws:assistant-<uuid>`.
**Mode:** read-only audit. Nothing was changed. v2 adds a second bug-hunting pass (running the repo's own gates) plus four more product bugs.

---

## 1. What the assistant workspace is

`WORKSPACE_IDS = assistant | code | telegram | whatsapp` (`src/shared/types.ts`). `WorkspaceService` tracks the active one, coalesces rapid switches, enforces per-workspace tool policy. For `assistant` the policy is `allowed: ['*']` — everything is permitted; the boundary is the **approval gate**, not the tool list. `WORKSPACE_AUTONOMY.assistant = 'prompt'` (a human answers destructive calls), it is in `BROWSER_WORKSPACE_IDS` and `OWNER_WORKSPACE_IDS`, and not in `HARD_ISOLATED_WORKSPACES`.

---

## 2. Feature map

### 2.1 Surfaces (Dashboard, ⌘1)

| Surface | What it does |
|---|---|
| Transcript (`MessageList`) | User cards (text + image thumbnails, copy/edit/revert), assistant markdown, collapsible thinking, tool cards, to-do card, subagent rows, notices, compaction checkpoints, inline Allow/Cancel approvals, per-generation Revert |
| Composer | text, attachments (image / text / binary file), paste-as-attachment, screenshot region-crop, model picker, effort picker, Ask/Full-access toggle, Open browser, Open whiteboard, dictation, send/stop |
| Render dock | BrowserOS live mirror (the owner's real Chrome), tldraw whiteboard, file tabs (PDF/image/HTML/DOCX/text/media), artifact pane (markdown/html/svg/mermaid/code) streamed live as the model types |
| Right rail | ActivityPanel (channel health, diagnostics drawer), Sessions (search + restore, top 20), Agent Communications, Recent tasks (episodes), Files tree |
| Elsewhere | Voice: push-to-talk + hands-free island; Control Room, Knowledge, Marketplace, Settings, standalone Browser view |

### 2.2 Agent runtime

ReAct loop in `src/main/agent/Orchestrator.ts` with lazy tool groups (`load_tools`), inline approvals, `ask_questions` modal, context ledger + meter + compaction (85% of usable capacity), per-model token/cost accounting, loop detector, generation revert with file snapshots, session journal + multi-session support, and session stamping so a task streaming in session B never renders into session A.

### 2.3 Tool surface for `assistant`

Always on: file tools, `run_command`, `parallel_web_search`/`web_extract`, memory tools, knowledge tools, `write_todos`, `update_notes`, `find_skills`/`load_skill`, `message_agent`, `send_file`, `ask_questions`, `transcribe_audio`/`synthesize_speech`, `request_human_voice_call`, `load_tools`.
Lazy groups: **browser** (`browser_engine_start/stop/engines` → `mcp__browseros__*`), **computer**, **video** (Remotion), **swarm** (`swarm_dispatch`; `swarm_map` is code-only), **documents**, **extras**, **skills**, **mcp**.

### 2.4 The ten ways the agent can "say" something

1. Assistant text reply (markdown) → transcript.
2. Tool row → compact card, expandable with input/result.
3. Thinking block (collapsible).
4. **Tool-result images** (computer-use / BrowserOS screenshots) → inside the *expanded* tool card only.
5. Live artifact stream → dock pane. 6. Whiteboard → dock pane. 7. A file it created → file tab. 8. Browser page → live mirror. 9. Voice (TTS) → island or main window. 10. A relay to another workspace agent.

### 2.5 What it cannot do today

Put an image/video/file **in the chat bubble**; render **any remote image** anywhere; play a video inline in the transcript; send a file to the chat (`send_file` destinations are telegram/whatsapp/assistant-agent/code-agent only); revert a specific turn correctly past 60 turns.

---

## 3. Bugs — product defects

### B1 — HIGH · Remote images and video are CSP-blocked in the renderer
The built renderer ships `img-src 'self' data: blob:` and `media-src 'self' data: blob:` (`out/renderer/index.html` ← `src/renderer/index.html`). `src/main/windows/lockdown.ts` injects a *header* CSP whose `img-src` does include `https:` — but CSP policies are cumulative, so a page must satisfy **every** policy and the effective allowance is the intersection: no `https` images, no `https` media. `src/shared/href.ts:sanitizeImageSrc` returns `http(s)` URLs happily — the sanitizer says yes, the browser says no.
**Effect:** `![](https://…)` in a reply renders as a broken image, and `SafeMarkdown`'s `img` has no `onError`, so there is no explanation. This is the single reason "show me the picture from the web" cannot work today.

### B2 — MED · The live web-search panel has no working links
`WebSearchTools.formatHits` emits each hit as `   🔗 https://…`, but `parseWebSearchResult` only accepts a line that *starts* with `http`. I ran the exact output through the exact parser: every hit comes back `url: ""`. The panel then renders each result as non-clickable plain text with no host, and the title keeps literal `**Bold**` markers. No test covers this parser — that is why the drift went unnoticed.

### B3 — HIGH · "Revert this turn" deletes the wrong turns after 60+ turns (destructive)
The renderer computes the ordinal of a prompt inside the **trimmed** timeline (`MAX_TASKS = 60`, oldest dropped, `useAgentStream.ts`); the backend (`ChatService.revertTo`) counts user prompts across the **whole persisted transcript**. The indexes drift by the number of dropped turns. Click Revert on the oldest visible prompt of a long session and the backend truncates from the *first* prompt of the session — the whole conversation is wiped, and the UI reports success. No test covers the mismatch.

### B4 — MED · Tool-result images do not survive a restart
`compactToolResults` drops images on persist and `buildRestored` never rebuilds them. A screenshot the agent took is visible live and gone after a restart.

### B5 — MED · Per-generation file Revert disappears after a restart
`buildRestored` assigns **synthetic** task ids (`r1`, `r2`, …) while `useRevert` entries are keyed by the real `generationId` (which is the agent's task id, via `__taskId` → `generationSnapshots.onFileWrite`). So after a restore, `revertState?.[task.taskId]` never matches: the Revert control is gone, and a call would target a bogus id. The behaviour itself (tree refresh + tab reconcile when a run ends) is intact in `CodeWorkspace.tsx:804-811`.

### B6 — MED · An unsupported attachment kills the whole turn, and the reason is thrown away
`prepareChatAttachments` rejects audio/video with a precise message ("…can't be sent to this model"), which rejects the **entire turn** — the user's text included. `Dashboard.tsx:144` then does `.catch(() => pushToast('Failed to send task', 'error'))`, discarding the real reason. Net: attach a video, lose your prompt, get a generic toast. `CodeWorkspace.tsx:973` has the same generic catch; every other surface in the app uses `errorText(err, …)`.

### B7 — MED · There is no media channel from agent to chat (the feature you asked about)
Nothing in the model can produce a media message: `render_document` kinds are markdown/html/svg/mermaid/code only, `send_file` has no "chat" destination, `ChatMessage.images` is only ever set for **user** turns, and the assistant turn persists no media field. Tool-result images are the only media, and they are nested inside the expanded tool card.

### B8 — LOW/MED · The composer's web-search toggle is dead code
`ComposerContext.webSearch` exists and the Dashboard honours it (prefixing "Use web search to answer this:"), but the Composer always sends `webSearch: false`. There is no search toggle in the composer UI at all; the command-palette entry seeds the prompt text instead.

### B9 — LOW · Broken media has no error state
`SafeMarkdown`'s `img` has no `onError` (the user-message thumbnails do). A blocked or dead URL shows as an empty box rather than "image failed to load".

### B10 — LOW · The activity line never says "Browsing the web" for BrowserOS
`deriveAgentActivity`'s prefix map matches `browser_` only — but the assistant browses through `mcp__browseros__*`, so the label reads "Running mcp browseros act".

### B11 — LOW · Unhandled promise rejections in the Dashboard
The four `codexa.listSessions(50)` call sites have no `.catch` — an IPC failure becomes an unhandled rejection instead of a handled error.

---

## 4. Repo health — CI is currently red on all three gates

I ran the project's own commands (`npm run lint`, `npm run typecheck`, `npm test`). The CI workflow (`.github/workflows/build.yml`) runs lint, typecheck and `npm test`.

**`npm run lint` → 7 errors** (the workflow comment claims the baseline is 0 errors):
`CallGatewayServer.ts:47` duplicate import · `UnifiedSourceRepository.ts:348` unbound `catch` · `EmbeddingProviderRegistry.ts:3` duplicate import · `waRuntime.ts:661` `prefer-const` · `LiveVoiceEngine.ts:450` unused `clipStartedAt` · **`MessageList.tsx:471` `await-thenable`** (the assistant workspace's own transcript component) · `zz-scratch-live-cards.test.ts:3` unused import.

The MessageList one is a type lie: `onRevertFiles?: (taskId: string) => void`, but the real callback (`useRevert().revert`) returns a Promise. The `await` is a no-op *per the type system*; at runtime it happens to await correctly because the value really is a Promise. Any genuinely async callback typed `void` would break the sequencing silently.

**`npm run typecheck` → 3 errors:** `zz-scratch-live-cards.test.ts:3`, `LiveVoiceEngine.ts:184` (`vadStartAt`), `LiveVoiceEngine.ts:450` (`clipStartedAt`).

**`npm test` → 2 deterministic failures + 1 environment-dependent** (3286–3290 of 3293 pass):
- `ui-controls-audit.test.ts` — "keeps the file tree fresh": asserts `aria-label="Refresh file tree"`. The Explorer's refresh now lives in `Explorer.tsx` as a context-menu item "Refresh tree" plus a CTA button, and the on-run-end `refreshTree()` + `scheduleReconcile()` are still there — only the label pin is stale.
- `production-readiness-preservation.test.ts` — pins `write_file`'s old wording ("Wrote 79 bytes to w0.txt"); the tool now says "Wrote w0.txt (6 lines, 79 bytes)". Behaviour unchanged.
- `call-voice-settings.test.ts` — 30s timeout, needs a voice engine present (environment, not code).

**Plus:** `src/__tests__/zz-scratch-live-cards.test.ts` is an **untracked scratch file** (its own header says "SCRATCH (not committed)") that hits the **live OpenCode catalog** — it breaks typecheck and lint, and makes the test suite touch the network.

---

## 5. Missing features (against the ChatGPT behaviour you described)

1. Media bubbles in the chat — an image/video the agent posts inline.
2. Web-sourced media — an image search should be able to show the actual pictures, not print URLs.
3. A first-class media message in the persisted transcript (survive restart, sit next to the text).
4. Remote media rendering — a CSP change or a main-process fetch→blob path.
5. Inline video playback — the app can already play a local file (`MediaPreview` + `readMediaFile` + Blob URL); there is no chat equivalent.
6. File cards from the agent (it creates a PDF; today the owner must find it in the Files rail).
7. Correct per-turn revert in long sessions (B3) and per-generation revert after a restart (B5).
8. Citations that open in the embedded browser — links currently hand off to the OS browser.

---

## 6. The media feature — three architectures

**Option A — Loosen CSP, let the model emit markdown media.** Add `https:` to `img-src`/`media-src`; teach the model to write `![](thumb)`.
*Pros:* ~10 lines, no new IPC or event types. *Cons:* no inline video playback; every remote image is a live request from the owner's IP inside the chat; no size/type control; markdown-only and brittle; cannot show a local file the agent made.

**Option B — First-class media message (ChatGPT-style bubbles).** New agent event `media` (image | video | audio | file) + a tool the agent calls; renderer gets a `MediaBubble`; images open in the existing `ImageViewer`; video plays from a Blob URL through the existing `readMediaFile` IPC; persistence reuses the existing `AttachmentStore` offload/rehydrate used for user images.
*Pros:* exactly the behaviour you described; works for local files *and* web media; real video/audio playback; CSP untouched (`data:`/`blob:` are allowed); galleries are natural. *Cons:* the biggest change — shared type + event + tool + renderer + persistence + restore + limits.

**Option C — Option B plus a main-process fetch (recommended).** Same as B, but when the agent posts a **remote URL**, main fetches it itself (through the existing `safeFetch` / `assertPublicHost` SSRF firewall, with size and MIME caps), caches it into the workspace folder, and emits the media event with a local path. The renderer never talks to the third-party host.
*Pros:* keeps the fail-closed CSP posture intact; arbitrary sources work; the owner keeps a real local copy; the fetch is auditable and limit-capped. *Cons:* adds a fetch/cache/cleanup path in main (the one piece not already present).

**Recommendation: C.**

---

## 7. Decisions on record (from your answers) + what still needs confirming

Recorded: architecture **C**; sources **disk + remote URLs**; video **real inline playback with poster + fullscreen**; surfaces **all four workspaces**; persistence **yes**, ~6 media/message and ~25 MB each; and the other verified bugs fixed in the same change set.

Two things worth one more word before I write the plan:
- **"All four" is a different shape of work in each place.** The assistant and Code workspaces share `MessageList`, so one `MediaBubble` serves both. Telegram and WhatsApp are *not* chat transcripts in the app — they are inspectors of a bridge, and they already have their own media paths (`whatsapp_send_media` / `telegram_send_media` deliver real media to the phone; the WhatsApp inspector already renders inbound media inline, while the Telegram inspector renders text only). "Parity" there means either "the agent's outbound media shows up in the in-app inspector" or "the assistant's chat bubbles are reused for those views" — different work from the assistant side.
- **What the repo-health fixes need.** The scratch test file, the 7 lint errors and the 3 typecheck errors are outside the media feature but are what make CI red today. They are small, mechanical, and safe to land in the same change set — but deleting an untracked file you may still want is your call.

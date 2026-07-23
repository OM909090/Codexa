# Renderer Libraries, Utilities & Remaining Files — Comprehensive Documentary

> Auto-generated comprehensive analysis of `src/renderer/main/lib/`, `src/renderer/island/`, `src/renderer/main/main.tsx`, `src/preload/index.ts`, `src/__tests__/`, `src/evals/`, `scripts/`, `docs/`, and `monitor_script.sh`.

---

## Table of Contents

1. [Renderer Library Files (`src/renderer/main/lib/`)](#1-renderer-library-files)
2. [Island Earcons (`src/renderer/island/earcons.ts`)](#2-island-earcons)
3. [Renderer Entry Point (`src/renderer/main/main.tsx`)](#3-renderer-entry-point)
4. [Preload Bridge (`src/preload/index.ts`)](#4-preload-bridge)
5. [Test Suite (`src/__tests__/`)](#5-test-suite)
6. [Evaluation Harness (`src/evals/`)](#6-evaluation-harness)
7. [Scripts](#7-scripts)
8. [Documentation Index (`docs/`)](#8-documentation-index)
9. [Shared Types Reference](#9-shared-types-reference)

---

## 1. Renderer Library Files

### 1.1 `api.ts` — Backend Bridge Singleton

**Path:** `src/renderer/main/lib/api.ts` (11 lines)

**Purpose:** Provides the single, typed entry point for all renderer-to-main-process communication. The renderer never calls IPC directly; it exclusively uses the `window.codexa` bridge installed by the preload script.

**Imports:**
```typescript
import type { CodexaApi } from '@shared/ipc'
```

**Exports:**

| Export | Type | Description |
|--------|------|-------------|
| `codexa` | `CodexaApi` | The frozen `window.codexa` bridge object. Every renderer module imports this to call backend methods. |
| `hasBridge` | `boolean` | `true` when the preload bridge is present (`window.codexa` exists); `false` in a bare browser tab or when running outside Electron. |

**Implementation:** Direct assignment from `window.codexa`. The `hasBridge` guard is a runtime check for `typeof window !== 'undefined' && Boolean(window.codexa)`.

**Contract:** The `CodexaApi` interface (defined in `src/shared/ipc.ts:613-819`) exposes ~90 methods covering: app control, settings, window/island management, chat/task dispatch, workspace switching, permissions, sessions, usage, episodes, subagents, artifacts, marketplace, models, apps, files, terminal, voice, MCP servers, embedded browser, tool approval, WhatsApp, knowledge graph, orchestration, system-stability signals, and dependency checks. Every method returns a `Promise` (invoke) or registers a subscription callback returning an `Unsub` function.

---

### 1.2 `routes.ts` — Hash-Based View Routing & Workspace Mapping

**Path:** `src/renderer/main/lib/routes.ts` (94 lines)

**Purpose:** Defines the top-level view routing system, workspace↔view bidirectional mapping, and knowledge-graph node color tokens. The app uses hash-based routing (`#/viewName`) rather than a router library.

**Imports:**
```typescript
import type { WorkspaceId } from '@shared/types'
```

**Exports:**

| Export | Type | Description |
|--------|------|-------------|
| `ViewId` | Type alias | Union of 9 view identifiers: `'dashboard' \| 'code' \| 'browser' \| 'telegram' \| 'whatsapp' \| 'knowledge' \| 'orchestrator' \| 'marketplace' \| 'settings'` |
| `VIEW_IDS` | `readonly ViewId[]` | Frozen array of all valid view IDs for runtime validation |
| `isViewId(v)` | Function | Type guard — returns `true` if `v` is a valid `ViewId` |
| `viewFromHash()` | Function | Parses `window.location.hash`, strips `#/` prefix, validates, defaults to `'dashboard'` |
| `VIEW_TITLE` | `Record<ViewId, string>` | Human-readable labels: `'dashboard'→'Dashboard'`, `'orchestrator'→'Swarm'`, etc. |
| `VIEW_WORKSPACE` | `Partial<Record<ViewId, WorkspaceId>>` | Maps views to their chat workspace: `dashboard→assistant`, `code→code`, `telegram→telegram`, `whatsapp→whatsapp`. Views not listed (browser, knowledge, etc.) have no associated workspace. |
| `WORKSPACE_VIEW` | `Record<WorkspaceId, ViewId>` | Inverse mapping: `assistant→dashboard`, `code→code`, `telegram→telegram`, `whatsapp→whatsapp`. Used when the backend activates a workspace (e.g. inbound Telegram message) to route the UI to the correct page. |
| `VIEW_EMBEDS_BROWSER` | `ReadonlySet<ViewId>` | Views that host their own embedded browser pane in-place: `dashboard`, `code`, `telegram`, `whatsapp`. When the agent starts browsing from these views, the global agent-control effect must NOT navigate away to the standalone `browser` view. |
| `WORKSPACE_ACCENT` | `Record<WorkspaceId, string>` | CSS custom property tokens for workspace accent colors: `assistant→--cdx-ws-assistant`, `code→--cdx-ws-code`, `telegram→--cdx-ws-telegram`, `whatsapp→--cdx-ws-whatsapp` |
| `KG_NODE_ACCENT` | `Record<string, string>` | Knowledge-graph node type → CSS color mapping. Types: `person`, `project`, `file`, `topic`, `decision`, `fact`, `session`, `organization`, `tool`, `url`, `event`. All use design tokens (`--cdx-ws-*`, `--cdx-state-*`, `--cdx-accent-*`). |
| `KG_NODE_COLOR(type)` | Function | Returns the accent for a known node type, falling back to `var(--cdx-text-secondary)` for unknown types |

**Algorithm — `viewFromHash()`:**
1. Reads `window.location.hash`
2. Strips leading `#/` or `#` via regex `/^#\/?/`
3. Validates against `VIEW_IDS` via `isViewId()`
4. Returns the validated `ViewId` or defaults to `'dashboard'`

---

### 1.3 `format.ts` — Shared Formatting Helpers

**Path:** `src/renderer/main/lib/format.ts` (138 lines)

**Purpose:** Pure formatting utilities used across views for displaying tokens, costs, time, tool labels, and file paths. No side effects, no DOM dependency.

**Imports:** None (zero dependencies).

**Exports:**

| Export | Signature | Description |
|--------|-----------|-------------|
| `formatTokens(n)` | `(n: number) → string` | Formats token counts: `0→'0'`, `12345→'12.3K'`, `1500000→'1.5M'`. Handles `NaN`/`Infinity`/negative as `'0'`. |
| `formatCost(usd)` | `(usd: number \| undefined) → string` | Formats USD costs with adaptive precision: `undefined/NaN/≤0→'$0.00'`, `<0.01→'$0.0023'` (4 decimals), `≥0.01→'$1.23'` (2 decimals) |
| `formatRelativeTime(createdAt)` | `(createdAt: number) → string` | Relative time from epoch ms: `<1m→'now'`, `<60m→'Xm'`, `<24h→'Xh'`, `<30d→'Xd'`, else short date (`'Jan 5'`) |
| `timeGroup(createdAt)` | `(createdAt: number) → 'Today' \| 'Yesterday' \| 'Last 7 days' \| 'Older'` | Bucket label for session list grouping. Uses start-of-today as the anchor point. |
| `truncate(s, max)` | `(s: string, max: number) → string` | Truncates string to `max` chars with `…` ellipsis |
| `previewToolInput(input)` | `(input: Record<string, unknown> \| undefined) → string` | Pretty-JSON stringifies a tool input, truncated at 600 chars. Falls back to `String(input)` on serialization error. |
| `basename(p)` | `(p: string) → string` | Extracts filename from a path, handling both `/` and `\` separators |
| `describeTool(name, input)` | `(name: string, input: Record<string, unknown> \| undefined) → { verb: string; target: string }` | Maps tool names to human-readable "verb + target" labels (Cursor-style). Covers 30+ tools including `read_file`, `write_file`, `run_command`, `browser_*`, `desktop_*`, `remember`, `whatsapp_*`, `telegram_*`. Falls back to splitting snake_case name into Capitalized verb + target. |
| `shortUrl(url)` | `(url: string) → string` | (Private) Extracts hostname + pathname from a URL, truncated to 46 chars |

**Algorithm — `describeTool()`:**
1. Extracts commonly-used input fields: `path`/`file`/`filename`, `command`/`cmd`, `query`/`q`/`pattern`, `url`, `text`
2. Looks up the tool name in a hardcoded map of 30+ entries
3. For known tools: returns `{ verb, target }` pair (e.g. `read_file → { verb: 'Read', target: 'MessageList.tsx' }`)
4. For unknown tools: splits the snake_case name, capitalizes the first word as verb, joins the rest as target

---

### 1.4 `motion.ts` — Framer Motion Presets

**Path:** `src/renderer/main/lib/motion.ts` (45 lines)

**Purpose:** Centralized animation preset library codified from the design system (§9.3 theme tokens). Components import these instead of hand-tuning spring parameters, ensuring visual consistency.

**Imports:**
```typescript
import type { Transition, Variants } from 'framer-motion'
```

**Exports — Transition Presets:**

| Export | Type | Parameters | Use Case |
|--------|------|------------|----------|
| `SPRING_SNAPPY` | `Transition` | `{ type: 'spring', stiffness: 400, damping: 30 }` | Quick, decisive interactions (button clicks, toggles) |
| `SPRING_SMOOTH` | `Transition` | `{ type: 'spring', stiffness: 260, damping: 28 }` | Fluid, natural-feeling transitions |
| `SPRING_GENTLE` | `Transition` | `{ type: 'spring', stiffness: 180, damping: 24 }` | Subtle, low-energy movements |
| `SPRING_BOUNCY` | `Transition` | `{ type: 'spring', stiffness: 500, damping: 20 }` | Playful, energetic bounces |
| `TRANSITION_FAST` | `Transition` | `{ duration: 0.1, ease: [0.22, 1, 0.36, 1] }` | Quick fades/snaps (100ms, custom cubic-bezier) |
| `TRANSITION_NORMAL` | `Transition` | `{ duration: 0.15, ease: [0.22, 1, 0.36, 1] }` | Standard transitions (150ms) |
| `TRANSITION_SLOW` | `Transition` | `{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }` | Deliberate, noticeable transitions (250ms) |

**Exports — Variant Sets:**

| Export | States | Description |
|--------|--------|-------------|
| `fadeUp` | `hidden → visible` | Fades in from 8px below (`opacity: 0, y: 8 → opacity: 1, y: 0`) with `TRANSITION_NORMAL` |
| `fadeIn` | `hidden → visible` | Simple opacity fade (`opacity: 0 → 1`) with `TRANSITION_NORMAL` |
| `scaleIn` | `hidden → visible → exit` | Scales from 0.96 with fade. Uses `SPRING_SNAPPY` for enter, `TRANSITION_FAST` for exit |
| `listStagger` | `visible` | Staggered children entrance (`staggerChildren: 0.04`) — 40ms between each child |
| `listItem` | `hidden → visible` | Individual list item: fades in from 6px below with `SPRING_SNAPPY` |
| `popIn` | `hidden → visible → exit` | Popover/dropdown: scales from 0.95, fades from 8px above. `SPRING_SNAPPY` enter, `TRANSITION_FAST` exit |

**Easing curve:** All `TRANSITION_*` use the same cubic-bezier `[0.22, 1, 0.36, 1]` — a fast-out, slow-in curve that feels responsive without being jerky.

---

### 1.5 `deriveActivity.ts` — Live Activity View-Model

**Path:** `src/renderer/main/lib/deriveActivity.ts` (164 lines)

**Purpose:** Pure selector that derives the live-activity view-model from two backend spine sources: the per-workspace activity snapshot and the per-channel health map. Answers "what's the agent doing + on what + channel health" without duplicating the Dashboard fleet.

**Imports:**
```typescript
import { WORKSPACE_IDS, type ActivitySnapshot, type ChannelHealth, type WorkspaceId } from '@shared/types'
import type { ChannelHealthMap } from '../hooks/useChannelHealth'
import { isRealSessionId } from './deriveFleet'
```

**Exports:**

| Export | Type | Description |
|--------|------|-------------|
| `ActivityTone` | Type | `'active' \| 'warn' \| 'error' \| 'idle'` — visual tone for status chips |
| `ActivityRow` | Interface | One live session row: `key`, `workspace`, `sessionId?`, `status`, `tone`, `label`, `title`, `activity?`, `channel?` |
| `ChannelRow` | Interface | One channel health chip: `channel`, `status`, `tone`, `label`, `detail?` |
| `ActivityView` | Interface | Complete view-model: `rows: ActivityRow[]`, `channels: ChannelRow[]`, `working: boolean`, `degraded: boolean` |
| `deriveActivity(snapshot, health)` | Function | The core pure selector |

**Internal Mappings:**

- `STATUS_LABEL`: `running → 'Working'`, `error → 'Error'`
- `STATUS_TONE`: `running → 'active'`, `error → 'error'`
- `STATUS_RANK`: `running → 0`, `error → 1` (deterministic sort priority)
- `HEALTH_LABEL`: `connected → 'Connected'`, `degraded → 'Degraded'`, `disconnected → 'Disconnected'`, `retrying → 'Reconnecting'`
- `HEALTH_TONE`: `connected → 'active'`, `degraded → 'warn'`, `disconnected → 'error'`, `retrying → 'warn'`
- `CHANNEL_ORDER`: `['voice', 'telegram', 'whatsapp']` — stable output order

**Algorithm — `deriveActivity()`:**

1. **Row generation:** Iterates `snapshot`. Skips entries where `status` is neither `'running'` nor `'error'` (idle sessions produce NO row — this prevents fabricated activity). For each live entry, validates `sessionId` via `isRealSessionId()` (the 8.3 real-id invariant). Constructs `ActivityRow` with stable `key` (real sessionId or workspace fallback).

2. **Row sorting:** Deterministic order — first by status (`running` before `error`), then by workspace canonical order (`WORKSPACE_IDS.indexOf()`), then by key alphabetically.

3. **Channel generation:** Iterates `CHANNEL_ORDER` (fixed voice→telegram→whatsapp). For each channel present in the health map, constructs a `ChannelRow` with mapped label and tone.

4. **Derived flags:** `working = rows.some(r => r.status === 'running')`, `degraded = channels.some(c => c.status !== 'connected')`.

**Guarantees (headlessly tested):**
- Real session IDs only — bare `ws:<workspace>` placeholders never leak into `row.sessionId`
- Empty/all-idle snapshots yield empty views (no fabricated activity)
- Deterministic sorting across all dimensions

---

### 1.6 `deriveFleet.ts` — Dashboard Fleet Derivation

**Path:** `src/renderer/main/lib/deriveFleet.ts` (88 lines)

**Purpose:** Pure selector that derives the Dashboard "Fleet" card list — one per-workspace card showing the live session. Merges two real-id-bearing backend sources: the live activity snapshot and the session-state list.

**Imports:**
```typescript
import type { SessionStateEntry } from '@shared/ipc'
import type { ActivitySnapshot, WorkspaceId } from '@shared/types'
```

**Exports:**

| Export | Type | Description |
|--------|------|-------------|
| `FleetEntry` | Interface | One fleet card: `sessionId`, `workspace`, `status`, `title`, `toolCount`, `activity?` |
| `isRealSessionId(sessionId, workspace)` | Function | Returns `true` iff `sessionId` is a genuine `ws:<workspace>-<uuid>` (not a bare `ws:<workspace>` placeholder). Exported for reuse by `deriveActivity`. |
| `deriveFleet(snapshot, sessions)` | Function | Merges snapshot + sessions into `FleetEntry[]` |

**Algorithm — `isRealSessionId()`:**
1. Returns `false` if `sessionId` is `undefined`/empty
2. Returns `false` if `sessionId === 'ws:${workspace}'` (the bare placeholder from defect 1.29)
3. Returns `true` otherwise (genuine `ws:<workspace>-<uuid>` format)

**Algorithm — `deriveFleet()`:**
1. **Seed phase:** Iterate `sessions` (session-state list). For each with a real session ID, create a `FleetEntry` keyed by workspace in a `Map`. Carries `toolCount` from session-state.
2. **Overlay phase:** Iterate `snapshot` (activity snapshot). For each workspace, overlay `status`/`title`/`activity` from the snapshot (authoritative for "what's live"). The session ID is resolved: use the snapshot's ID if real, else inherit from the session-state seed. If neither source has a real ID, skip.
3. **Return:** `Array.from(byWorkspace.values())`

**Key Design Decisions:**
- Session-state seeds each workspace (carries `toolCount`)
- Activity snapshot overlays it (authoritative for `status`/`title`/`activity`)
- A workspace is included ONLY when a real ID is known from either source
- An entry with no real ID (or a leaked placeholder) is dropped
- Pure and dependency-free for unit testability

---

### 1.7 `clipDetect.ts` — Horizontal Clip Detector

**Path:** `src/renderer/main/lib/clipDetect.ts` (62 lines)

**Purpose:** Pure horizontal-clip detection module for the responsive CSS enumeration pass (Task 8.2, Requirement 2.28). Determines whether a container's content overflows horizontally. Deliberately pure and DOM-free for headless testing.

**Imports:** None (zero dependencies).

**Exports:**

| Export | Type | Description |
|--------|------|-------------|
| `ClipMetrics` | Interface | Input: `{ scrollWidth: number, clientWidth: number }` |
| `ClipResult` | Interface | Output: `{ clipped: boolean, overflow: number }` |
| `ClipOffender` | Interface | Log entry: `{ viewId: string, overflow: number, viewportWidth: number }` |
| `detectClip(m)` | Function | Core detector — pure measurement |
| `formatClipOffender(o)` | Function | Formats an offender as a stable, greppable log line |

**Algorithm — `detectClip()`:**
```
diff = scrollWidth - clientWidth
clipped = diff > 0
overflow = diff > 0 ? diff : 0
```
Overflow is never negative (even when `clientWidth > scrollWidth`).

**Output format — `formatClipOffender()`:**
```
[clip] view=<id> overflow=<n>px viewport=<w>px
```

**Properties verified by tests:**
- `clipped` is true iff `scrollWidth > clientWidth`
- `overflow` equals `max(0, scrollWidth - clientWidth)`
- Handles zero-width boxes, exact boundaries, and large ranges

---

### 1.8 `clipBus.ts` — Visual Clip Pub/Sub Bus

**Path:** `src/renderer/main/lib/clipBus.ts` (36 lines)

**Purpose:** In-renderer pub/sub for delivering a freshly clipped browser region from the embedded BrowserView to a workspace Composer. They live in different React subtrees, so a lightweight event bus bridges them. Not persisted — purely transient UI wiring.

**Imports:**
```typescript
import type { WorkspaceId } from '@shared/types'
```

**Exports:**

| Export | Type | Description |
|--------|------|-------------|
| `ClipDelivery` | Interface | `{ workspace, imageDataUrl, contextText, payloadJson }` — the clipped region data |
| `clipBus` | `ClipBus` (singleton) | The global bus instance |

**Class — `ClipBus`:**
- **`listeners`**: `Set<Listener>` — subscriber set
- **`emit(clip)`**: Broadcasts to all listeners
- **`on(fn)`**: Subscribes a listener; returns an unsubscribe function (`() => this.listeners.delete(fn)`)

**Data Flow:**
1. BrowserView captures a visual region → creates `ClipDelivery` (PNG data-URL + context text + full metadata JSON)
2. Calls `clipBus.emit(clipDelivery)`
3. The Composer for the target workspace subscribes via `clipBus.on(handler)` and receives the clip
4. Composer prepends `contextText` to the prompt and inlines `payloadJson` for the agent

---

### 1.9 `imageViewer.ts` — Full-Screen Image Lightbox

**Path:** `src/renderer/main/lib/imageViewer.ts` (30 lines)

**Purpose:** Global store for a full-screen image lightbox. Any image in the app calls `openImage(src)` to view it large; a single `<ImageViewer/>` component mounted at the app root renders it.

**Imports:** None.

**Exports:**

| Export | Type | Description |
|--------|------|-------------|
| `ImageViewer` (class) | Internal | Pub/sub store for the lightbox state |
| `imageViewer` | `ImageViewer` (singleton) | Global instance |
| `openImage(src)` | Function | Convenience wrapper: `if (src) imageViewer.open(src)` |

**Class — `ImageViewer`:**
- **`open(src)`**: Notifies all listeners with the image src string
- **`close()`**: Notifies all listeners with `null` (dismisses the lightbox)
- **`on(fn)`**: Subscribes; returns unsubscribe function

**Pattern:** Identical pub/sub pattern to `clipBus` — simple Set-based listener management, no external dependencies.

---

### 1.10 `monacoSetup.ts` — Monaco Editor Local Bootstrap

**Path:** `src/renderer/main/lib/monacoSetup.ts` (53 lines)

**Purpose:** Configures Monaco Editor to load from the locally bundled ESM package instead of the CDN AMD loader (which fails offline in Electron). Wires language web-workers through Vite's `?worker` imports for full offline syntax highlighting, indentation, and IntelliSense.

**Imports:**
```typescript
import * as monaco from 'monaco-editor'
import { loader } from '@monaco-editor/react'
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'
```

**Exports:** `export {}` (side-effect-only module)

**Implementation:**

1. **Type shim:** Defines `MonacoGlobal` interface to type-cast `self` to `monaco.Environment` (avoids `as any`)
2. **Worker factory:** Sets `self.MonacoEnvironment.getWorker()` to return the correct worker based on language label:
   - `'json'` → `jsonWorker`
   - `'css'`/`'scss'`/`'less'` → `cssWorker`
   - `'html'`/`'handlebars'`/`'razor'` → `htmlWorker`
   - `'typescript'`/`'javascript'` → `tsWorker`
   - Default → `editorWorker`
3. **Loader config:** `loader.config({ monaco })` — tells `@monaco-editor/react` to use the bundled Monaco instead of the CDN

**Usage:** Import this module once for its side effects before any `<Editor/>` component renders.

---

## 2. Island Earcons

### `src/renderer/island/earcons.ts` — WebAudio Earcon System

**Path:** `src/renderer/island/earcons.ts` (85 lines)

**Purpose:** Tiny WebAudio helper for the Dynamic Island — pure oscillator blips marking voice state transitions. Zero dependencies, fully offline. Three short cues:

| Cue | Sound | Played When |
|-----|-------|-------------|
| `listen` | Rising two-tone (A5→E6, 880Hz→1320Hz) | Entering `listening` state |
| `done` | Soft single tone (E6, 1320Hz) | Returning to `idle` after speaking |
| `error` | Low tone (A3, 220Hz) | Mic error / STT unavailable |

**Exports:**

| Export | Type | Description |
|--------|------|-------------|
| `Earcon` | Type | `'listen' \| 'done' \| 'error'` |
| `playEarcon(cue, enabled)` | Function | Plays a debounced earcon. No-op when disabled/unsupported/debounced. |

**Internal Constants:**
- `RECIPES`: Per-cue note recipes with `{ freq, at, dur }` steps, gain level, and oscillator type
- `DEBOUNCE_MS = 350`: Minimum gap between two plays of the same cue

**AudioContext Management:**
- Created lazily on first use (browsers block before user gesture)
- Shared across all cues via module-level `ctx` variable
- Handles `webkitAudioContext` fallback for Safari
- Best-effort `resume()` if context is suspended (autoplay policy)

**`playEarcon()` Algorithm:**
1. Early return if `enabled === false`
2. Debounce check: skip if `Date.now() - lastPlayed < DEBOUNCE_MS`
3. Get or create `AudioContext`
4. For each step in the recipe:
   - Create `OscillatorNode` + `GainNode`
   - Set frequency at `t0 + step.at`
   - Apply attack/decay envelope (exponential ramps to prevent clicks)
   - Connect: `osc → gain → destination`
   - Schedule `start(t0 + at)` and `stop(t0 + at + dur + 0.02)`
5. All errors swallowed — earcons are best-effort

**Controls:** The caller gates earcons via the `voice.earcons` setting + reduced-motion preference. The earcon system itself has no knowledge of these settings.

---

## 3. Renderer Entry Point

### `src/renderer/main/main.tsx` — Application Bootstrap

**Path:** `src/renderer/main/main.tsx` (16 lines)

**Purpose:** The renderer process entry point. Creates the React root, wraps the app in `StrictMode` and `ErrorBoundary`, and mounts it to the DOM.

**Imports:**
```typescript
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../theme.css'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
```

**Implementation:**
1. Finds `#root` container element (throws if missing)
2. Creates root via `createRoot(container)`
3. Renders:
   ```tsx
   <StrictMode>
     <ErrorBoundary>
       <App />
     </ErrorBoundary>
   </StrictMode>
   ```

**Key Design Decisions:**
- `StrictMode` enabled (double-invokes effects in dev for catching side-effect bugs)
- `ErrorBoundary` wraps the entire app (catches render errors, prevents white-screen crashes)
- `theme.css` imported for side effects (sets CSS custom properties)
- `App` is the main application component (not documented here — covered by other agents)

---

## 4. Preload Bridge

### `src/preload/index.ts` — IPC Bridge Installation

**Path:** `src/preload/index.ts` (153 lines)

**Purpose:** The Electron preload script that creates the typed `window.codexa` API bridge. Runs in the renderer's context with Node.js access, but exposes only the explicitly whitelisted methods via `contextBridge.exposeInMainWorld()`.

**Imports:**
```typescript
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC, type CodexaApi } from '@shared/ipc'
```

**Internal Helpers:**

| Helper | Signature | Description |
|--------|-----------|-------------|
| `invoke<T>(channel, ...args)` | `(channel: string, ...args: unknown[]) → Promise<T>` | Wraps `ipcRenderer.invoke()` with type safety |
| `on(channel, cb)` | `(channel: string, cb: (...args: never[]) => void) → () => void` | Wraps `ipcRenderer.on()` with cleanup; returns unsubscribe function |

**API Object Construction:**

The `api: CodexaApi` object maps every method to an IPC call. Organized by domain:

| Domain | Methods | IPC Channels Used |
|--------|---------|-------------------|
| **App** | `ping()`, `onAppError(cb)` | `app:ping`, `app:error` |
| **Settings** | `getSettings()`, `saveSettings(patch)`, `onSettingsChanged(cb)` | `settings:get`, `settings:save`, `settings:changed` |
| **Window/Island** | `windowControl(action)`, `setIslandMode(mode)`, `onIslandState(cb)` | `window:control`, `island:set-mode`, `island:state` |
| **Chat** | `sendTask(text, attachments?)`, `sendTaskToWorkspace(ws, text, attachments?)`, `cancelTask(id)`, `cancelWorkspace(ws)`, `onAgentEvent(cb)`, `onAgentControl(cb)` | `chat:send`, `chat:send-to-workspace`, `chat:cancel`, `chat:cancel-workspace`, `agent:event`, `agent:control` |
| **Workspace** | `switchWorkspace(ws)`, `onWorkspaceActiveChanged(cb)` | `workspace:switch`, `workspace:active-changed` |
| **Permissions** | `getFullAccess()`, `setFullAccess(ws, full)` | `permissions:get`, `permissions:set` |
| **Sessions** | `listSessions(limit?)`, `listSessionState()`, `getSessionMessages(id)`, `startNewSession(ws)`, `restoreSession(id)`, `deleteSession(id)`, `getUsageTotal()`, `getSessionUsage(id)`, `getLastTurnUsage(id)`, `getUsageStats()`, `listEpisodes(ws?, limit?)`, `promptSubAgent(id, text)`, `listArtifacts(scope)` | 17 IPC channels |
| **Marketplace** | `getMarketplaceCatalog()`, `installMarketplaceItem(id)`, `uninstallMarketplaceItem(id)`, `setMarketplaceItemEnabled(id, enabled)`, `addMcpServer(input)`, `browseClawHubSkills(query, sort?, cursor?)`, `installClawHubSkill(slug)`, `onMarketplaceChanged(cb)`, `onSessionCreated(cb)`, `onSessionHistory(cb)` | 10 IPC channels |
| **Models** | `listModels()` | `models:list` |
| **Apps** | `listApps(query?)` | `apps:list` |
| **Files** | `openProject()`, `readFile(path)`, `writeFile(path, content)`, `getFileTree(root)` | `project:open`, `file:read`, `file:write`, `file:tree` |
| **Terminal** | `createTerminal(cwd?)`, `sendTerminalInput(id, data)`, `resizeTerminal(id, cols, rows)`, `killTerminal(id)`, `onTerminalData(cb)` | 5 IPC channels |
| **Voice** | `voiceControl(action)`, `onVoiceState(cb)`, `sendVoiceAudio(audio)`, `sendVoiceInterim(audio)`, `onVoiceSpeak(cb)`, `onVoiceAudio(cb)`, `onVoiceFlush(cb)`, `notifyVoicePlaybackIdle()`, `onVoiceTranscript(cb)`, `onVoiceNotice(cb)`, `listVoices()`, `getVoiceCatalog()`, `previewVoice(voice)` | 14 IPC channels |
| **MCP** | `listMcpServers()`, `onMcpToolsChanged(cb)` | `mcp:list`, `mcp:tools-changed` |
| **Browser** | `browserNavigate(url)`, `browserSetBounds(rect)`, `browserShow(visible)`, `browserBack()`, `browserForward()`, `browserReload()`, `getBrowserState()`, `onBrowserState(cb)`, `onBrowserAction(cb)`, `browserScreenshot()`, `browserInspectAt(nx, ny)` | 11 IPC channels |
| **Tool Approval** | `onToolApprovalRequest(cb)`, `respondToolApproval(taskId, toolId, approved)`, `onToolApprovalResolved(cb)` | 3 IPC channels |
| **WhatsApp** | `whatsappConnect()`, `whatsappDisconnect()`, `whatsappGetState()`, `whatsappListContacts()`, `whatsappListMessages(jid)`, `whatsappPauseContact(jid, paused)`, `whatsappSetAutoReply(on)`, `onWhatsAppState(cb)`, `onWhatsAppContacts(cb)`, `onWhatsAppMessage(cb)` | 10 IPC channels |
| **Knowledge Graph** | `getKnowledgeGraph(filter?)`, `getKnowledgeNode(id)`, `searchKnowledge(query, filter?)`, `reindexKnowledge()`, `onKnowledgeChanged(cb)` | 5 IPC channels |
| **Orchestration** | `startOrchestration(goal, opts?)`, `cancelOrchestration()`, `getOrchestrationState()`, `clearOrchestration()`, `onOrchestrationEvent(cb)` | 5 IPC channels |
| **System Stability** | `onToolFailed(cb)`, `onChannelHealth(cb)`, `getChannelHealth()`, `onActivityChanged(cb)`, `getActivitySnapshot()`, `onAgentComm(cb)`, `listAgentComm()`, `onArtifactChanged(cb)`, `onBrowserClickmapStale(cb)` | 9 IPC channels |
| **Dependency Check** | `onDepCheckResult(cb)` | `dep:check-result` |

**Final Line:**
```typescript
contextBridge.exposeInMainWorld('codexa', api)
```

This is the Electron security boundary — only the methods explicitly listed here are accessible from renderer JavaScript.

---

## 5. Test Suite

### `src/__tests__/` — 41 Headless Test Files

**Path:** `src/__tests__/` (41 test files)

**Test Runner:** Vitest (configured in project root `vitest.config.ts`)

**Testing Philosophy:**
- All tests run in the `node` environment (no DOM)
- Pure business logic is tested headlessly — no React, no Electron, no IPC
- Many tests are generative/fuzz-style (200-250 randomized iterations per property)
- Tests enforce architectural invariants (no placeholder IDs, no fabricated activity, etc.)

**Test Categories:**

| Category | Files | What They Test |
|----------|-------|----------------|
| **Activity/Fleet** | `activity-view.test.ts`, `dashboard-fleet.test.ts` | Pure selectors `deriveActivity` and `deriveFleet` — session identity invariants, no-placeholder guarantees, deterministic sorting, empty-state behavior |
| **Clip Detection** | `clip-detect.test.ts` | `detectClip()` and `formatClipOffender()` — pure math, boundary conditions, invariants across input ranges |
| **Channel Health** | `channel-health.test.ts` | Channel health mapping and status transitions |
| **Session Management** | `conversation-session.test.ts`, `session-divergence.test.ts`, `session-restore.test.ts`, `compact-new-session.test.ts` | Session creation, restoration, divergence detection |
| **Provider/Model** | `provider-registry.test.ts`, `provider-cache-prefix.test.ts`, `provider-stream-resilience.test.ts`, `subagent-model-select.test.ts` | Provider resolution, caching, streaming resilience, model selection |
| **Subagent System** | `subagent-dag.test.ts`, `subagent-results.test.ts`, `subagent-safety.test.ts` | DAG execution, result aggregation, safety invariants |
| **Security** | `secret-redaction.test.ts`, `system-hardening.test.ts`, `resource-governance.test.ts` | Secret scrubbing, system hardening, resource limits |
| **Voice** | `voice-regression.test.ts`, `voice-context-trim.test.ts` | Voice pipeline regression, context trimming |
| **Telegram/WhatsApp** | `telegram-degradation.test.ts`, `fix-telegram-bridge.test.ts`, `whatsapp-outbox.test.ts` | Degradation handling, bridge fixes, outbox behavior |
| **Browser** | `browser-clickmap.test.ts`, `desktop-vision.test.ts`, `fix-desktop-control.test.ts` | Click map validation, desktop vision, control fixes |
| **Settings** | `settings-preservation.test.ts`, `settings-diagnostics.test.ts`, `config-recovery.test.ts` | Settings save/load, diagnostics, config recovery |
| **Error Contract** | `error-contract.test.ts` | App error envelope validation |
| **Tools** | `tool-failure.test.ts`, `tool-pair-repair.test.ts` | Tool failure handling, tool pair repair |
| **Artifacts** | `artifact-history.test.ts` | Artifact versioning and history |
| **Knowledge** | `knowledge-tools.test.ts` | Knowledge graph tool operations |
| **Infrastructure** | `container-lifecycle.test.ts`, `spine-isolation.test.ts`, `orchestrator-stop.test.ts` | DI container lifecycle, spine isolation, orchestrator stop |
| **UI** | `ui-preservation.test.ts`, `system-prompt-compose.test.ts` | UI state preservation, system prompt composition |
| **Misc** | `signal-log-filter.test.ts`, `context-token-verification.test.ts` | Signal filtering, context token verification |

**Key Test Patterns:**

1. **Generative/Property-Based Testing:**
   ```typescript
   // From activity-view.test.ts
   for (let iter = 0; iter < 250; iter++) {
     // Random snapshot generation
     // Assert invariants hold for EVERY randomized input
   }
   ```

2. **Invariant Enforcement:**
   ```typescript
   // Placeholder IDs never leak
   expect(PLACEHOLDERS).not.toContain(row.sessionId)
   expect(PLACEHOLDERS).not.toContain(row.key)
   ```

3. **Empty-State Guards:**
   ```typescript
   // No fabricated activity
   expect(deriveActivity([], {})).toEqual<ActivityView>({
     rows: [], channels: [], working: false, degraded: false
   })
   ```

4. **Deterministic Sorting Assertions:**
   ```typescript
   expect(view.rows.map(r => [r.workspace, r.status, r.key])).toEqual([...])
   ```

---

## 6. Evaluation Harness

### `src/evals/` — Offline Agent Output Evaluation

**Path:** `src/evals/` (9 files + fixtures)

**Purpose:** A three-stage evaluation framework for agent outputs that runs fully offline with no API keys. Implements the "Agent Skills for Context Engineering" evaluation methodology.

**Architecture:**
```
AgentOutput → [Deterministic Gates] → [Judge (optional)] → [Multi-Dimensional Rubric] → EvalReport
```

### 6.1 `types.ts` — Shared Type Definitions

**Core Types:**

| Type | Description |
|------|-------------|
| `Complexity` | `'simple' \| 'medium' \| 'complex' \| 'very_complex'` — regression set stratification |
| `Citation` | `{ id, source }` — a citation attached to an answer |
| `ToolCall` | `{ id, name }` — a tool invoked by the agent |
| `AgentOutput` | `{ id, answer, toolCalls?, citations?, steps? }` — the artifact under test |
| `GateError` | `{ code, field?, message }` — a validation failure |
| `GateResult` | `{ ok: boolean, errors: GateError[] }` |
| `RubricDimension` | `{ key, label, weight, minScore }` — one quality dimension |
| `DimensionScore` | `{ key, score, evidence?, reasoning? }` — raw score for one dimension |
| `ScoredDimension` | Full resolved dimension with normalized weight, floor check, and evidence |
| `RubricResult` | `{ passed, overall, dimensions: ScoredDimension[], failures: string[] }` |
| `JudgeInput` | `{ task, output, groundTruth?, dimensions, agentModelFamily? }` |
| `JudgeDimensionVerdict` | `{ key, evidence, score, reasoning }` — evidence-first verdict |
| `Judgment` | `{ dimensions, overallReasoning, confidence }` |
| `JudgeFn` | `(prompt, input) → Promise<Judgment>` — injected adapter (never network) |
| `EvalReport` | `{ caseId?, passed, stage, gate, rubric?, judgment? }` |
| `RegressionCase` | Full fixture with input, output, expected scores, and expected outcomes |

### 6.2 `deterministicGates.ts` — Stage 1: Structural Validation

**Exports:**
- `isNonEmptyString(v)`: Narrows to non-empty, non-whitespace string
- `findDuplicateIds(ids)`: Returns IDs that appear more than once
- `runDeterministicGates(output)`: Validates the full `AgentOutput` shape

**Gate Checks:**
1. Output must be a non-null object
2. `id` is required, non-empty, matches `^[A-Za-z0-9][A-Za-z0-9\-_:]*$`
3. `answer` is required, non-empty
4. `toolCalls` (if present): array of objects with non-empty `id` and `name`, unique IDs
5. `citations` (if present): array of objects with non-empty `id` and `source`, unique IDs
6. `steps` (if present): finite number ≥ 0

**Design:** Collects ALL failures in one pass (not fail-fast per field) so callers get one actionable report.

### 6.3 `rubric.ts` — Stage 2: Multi-Dimensional Scoring

**Default Rubric:**

| Dimension | Weight | Floor |
|-----------|--------|-------|
| `factual_accuracy` | 0.35 | 0.7 |
| `completeness` | 0.25 | 0.6 |
| `tool_efficiency` | 0.15 | 0.5 |
| `process_quality` | 0.25 | 0.6 |

**Algorithm — `scoreRubric()`:**
1. Normalize weights (sum to 1.0)
2. For each dimension:
   - Look up score by key
   - Missing score → 0 + failure
   - Out-of-range → clamp to [0,1] + failure
   - Check `score < minScore` → belowFloor + failure
   - Accumulate weighted sum
3. `overall = weightedSum / totalWeight`
4. Optional `overallMin` floor check
5. `passed = failures.length === 0`

**Key Property:** A single dimension below its floor FAILS the whole eval, even when the weighted overall looks healthy. This prevents a high aggregate from hiding a critical deficiency.

### 6.4 `judge.ts` — Stage 3: LLM-as-Judge Scaffold

**Exports:**
- `JudgeError`: Custom error class for structural judgment violations
- `buildJudgePrompt(input)`: Builds an evidence-first, length-neutral prompt
- `validateJudgment(judgment, dimensions)`: Structural validation of untrusted judgment
- `runJudge(judge, input)`: Executes injected judge, maps to rubric scores
- `assertDifferentModelFamily(agent, judge)`: Guards against self-enhancement bias

**Prompt Design:**
- Requires EVIDENCE before the score for every dimension
- Explicitly instructs "Do NOT reward length or verbosity"
- Ground truth included when available
- Returns structured JSON format

**Validation Rules:**
- Every requested dimension must be present
- Each score must be in [0,1]
- Evidence arrays must be non-empty (evidence-first)
- Confidence must be in [0,1]
- Missing/out-of-range values throw `JudgeError`

**Bias Mitigation:** `assertDifferentModelFamily()` enforces that the judge uses a different model family than the agent under test (models rate their own outputs higher).

### 6.5 `harness.ts` — Pipeline Orchestrator

**Algorithm — `evaluateOutput()`:**
1. Run `runDeterministicGates(output)` — if it fails, return immediately (judge NEVER called)
2. If a judge is provided: `runJudge(judge.fn, judge.input)` → dimension scores + judgment
3. `scoreRubric(rubric, dimensionScores)` → final result
4. Return `EvalReport` with all stage results

**Key Property:** Deterministic gates ALWAYS run first. No tokens are spent on a structurally invalid artifact.

### 6.6 `fixtures/fakeJudge.ts` — Deterministic Test Judge

Returns fixed scores from a lookup table. No network calls. Dimensions absent from the lookup score 0.

### 6.7 `fixtures/regressionSet.ts` — Stratified Test Cases

6 fixture cases spanning all complexity levels:

| Case | Complexity | Gate | Pass | Notes |
|------|-----------|------|------|-------|
| `simple_lookup` | simple | ✓ | ✓ | Single factual lookup |
| `medium_comparison` | medium | ✓ | ✓ | Multiple tool calls |
| `complex_analysis` | complex | ✓ | ✓ | Aggregation, efficiency dips |
| `very_complex_synthesis` | very_complex | ✓ | ✓ | Deep reasoning |
| `malformed_duplicate_tool_ids` | medium | ✗ | ✗ | Duplicate IDs → gate fail |
| `weak_factual_answer` | medium | ✓ | ✗ | Factual accuracy below floor |

### 6.8 `__tests__/evals.test.ts` — Harness Tests (310 lines)

Comprehensive test coverage:
- Stage 1: 10 tests for deterministic gates (valid/invalid shapes, duplicate IDs, boundary cases)
- Stage 2: 6 tests for rubric math (weight normalization, floor enforcement, missing scores, clamping)
- Stage 3: 7 tests for judge scaffold (prompt building, fake judge, validation, bias guard)
- Pipeline: 3 tests for end-to-end flow (short-circuit on gate failure, full pipeline, direct scores)
- Regression: Parameterized test running all 6 fixture cases

### 6.9 `vitest.config.ts` — Self-Contained Test Config

Runs eval tests in isolation with `node` environment. Root set to repo root for Vite cache sharing.

---

## 7. Scripts

### 7.1 `scripts/setup-voice.sh` — Offline Voice Pipeline Setup

**Path:** `scripts/setup-voice.sh` (162 lines)

**Purpose:** Installs the 100% local, free, unlimited voice stack into a Python venv at `~/.config/codexa/venv`.

**Components Installed:**

| Component | Package | Purpose |
|-----------|---------|---------|
| STT | `faster-whisper` (CTranslate2, CPU int8) | Speech-to-text |
| TTS (primary) | `kokoro` (48 voices, 9 languages) | Text-to-speech |
| TTS (fallback) | `kittentts` (tiny CPU ONNX) | Backup TTS |
| TTS (optional) | `piper-tts` | Legacy TTS engine |
| Wake word | `openwakeword` ("Hey Jarvis") | Always-listening wake detection |
| Mic capture | `sounddevice` (PortAudio) | Audio input |

**Script Flow:**
1. **System dependency check**: Verifies `ffmpeg`, `libespeak-ng`, `libportaudio` (warns if missing)
2. **Python venv creation**: Creates at `$CODEXA_VENV` or `~/.config/codexa/venv`
3. **pip upgrade**: Updates pip to latest
4. **Package installation**: Installs all voice packages (CPU-only, offline at runtime)
5. **Kokoro language packs** (optional): Japanese/Chinese G2P packs when `CODEXA_VOICE_LANGS=all`
6. **Piper voices** (optional): Downloads 3 default voices if piper-tts is installed
7. **Pipeline verification**: Inline Python script that:
   - Tests `openwakeword` with `hey_jarvis_v0.1.onnx`
   - Tests `kokoro` KPipeline initialization
   - Tests `piper` voice loading (optional)
   - Tests `kittentts` initialization (fallback)
   - Tests `faster_whisper` WhisperModel loading (base.en)
8. Reports success/failure for each component

**Usage:** `bash scripts/setup-voice.sh` or `npm run setup:voice`

### 7.2 `monitor_script.sh` — Process Monitor

**Path:** `monitor_script.sh` (40 lines)

**Purpose:** Simple monitoring loop that checks if "kiro" and "browser" processes are running, logging status every 60 seconds.

**Behavior:**
- Infinite `while true` loop
- Checks `pgrep -f "kiro"` and `pgrep -f "browser"` every 60 seconds
- Appends timestamped status to `/home/om/Desktop/antigravity/monitor_log.txt`
- Format: `YYYY-MM-DD HH:MM:SS: KIRO AGENT IS RUNNING` / `NOT FOUND`

---

## 8. Documentation Index

### `docs/` Directory Structure

| File | Lines | Purpose |
|------|-------|---------|
| `AGENT_SYSTEM_SKILL.md` | ~1465+ | Machine-executable skill specification for building a complete AI agent system. Written for Claude Haiku with atomic steps. Covers: shared types, tool registry, builtin tools (read/write/run/search/fetch), message bus, subagent manager. Locked tech: Node.js 20+, Anthropic SDK, EventEmitter3, better-sqlite3, zod, execa, vitest. |
| `AGENT_SYSTEM.md` | ~1435+ | Production-grade multi-agent orchestration system design. Covers: type system (Zod-validated), message bus (typed pub/sub), tool registry with caching, builtin tools (file/shell/search/git/context), MCP client + marketplace (stdio/SSE/WebSocket), full directory structure. More comprehensive than SKILL version. |
| `ARCHITECTURE.md` | 392 | "Hive" — 100-agent software engineering system architecture. Covers: hierarchical orchestration (Orchestrator → Squad Leads → Workers), shared state layer (Task Ledger, Lock Table, Code Atlas, Bug Registry, Learning Feed, Event Log), work distribution (DAG scheduler, task contracts, worker reports), conflict prevention (5 layers), bug intelligence loop, quality gates, resource governance, failure modes. Also covers Knowledge Graph ingestion (§14) mapping all activity sources to graph structure. |

### `docs/design/` — Design Specifications

| File | Purpose |
|------|---------|
| `01-dashboard-home.md` | Dashboard & Home Screen design — current state analysis, spatial design system critique, proposed redesign |
| `02-dynamic-island.md` | Dynamic Island (floating pill) design specification |
| `03-sidebar-navigation.md` | Sidebar navigation design |
| `04-settings-configuration.md` | Settings page design |
| `05-code-workspace.md` | Code workspace (editor + terminal + file tree) design |
| `07-mcp-tools.md` | MCP tools marketplace and integration design |
| `08-command-overlays.md` | Command palette and overlay system design |
| `09-theme-tokens.md` | Theme & design tokens — comprehensive CSS variable system under `--cdx-` prefix. Covers: color palette, spacing scale, typography, radii, shadows, glass effects, motion tokens, workspace accents, state colors. Identifies issues: token duplication, hardcoded colors, no spacing system, no light theme. |
| `10-island-window.md` | Island window (separate Electron window) design |
| `AUDIT-2026-UPGRADE.md` | System audit and upgrade plan |
| `CONTEXT-MANAGEMENT.md` | Context window management strategy |
| `KNOWLEDGE-GRAPH-PLAN.md` | Knowledge graph implementation plan |

---

## 9. Shared Types Reference

### `src/shared/types.ts` — Core Domain Types (526 lines)

The frozen contract shared across main/preload/renderer. Key types:

| Category | Types |
|----------|-------|
| **Workspaces** | `WorkspaceId` (4 values), `WORKSPACE_IDS`, `makeSessionId()`, `parseSessionWorkspace()`, `sessionBelongsToWorkspace()` |
| **Chat** | `ChatRole`, `ToolUseBlock`, `ToolResultPayload`, `ChatMessage` (with `images`, `toolUses`, `reasoning`, `toolResults`) |
| **Geometry** | `Rect` (x, y, width, height) |
| **Browser** | `BrowserState`, `BrowserAction` (click/scroll/type/key with normalized coords) |
| **Agent Events** | `AgentEvent` — discriminated union of 13 event types: `started`, `thought`, `text_delta`, `tool_call`, `tool_result`, `diff`, `frame`, `usage`, `error`, `notice`, `todos`, `done`, `session_status`, `subagent` |
| **Island** | `IslandStatus`, `IslandMode`, `IslandState` |
| **Voice** | `VoiceStatus`, `VoiceState` (with `autoCapture`, `followUp`, `continuous`, `queued`, `island`), `VoiceOption`, `VoiceEngineInfo`, `VoiceNotice` |
| **Agent Communication** | `AgentCommStatus`, `AgentCommRecord` (inter-workspace messaging) |
| **Error Contract** | `AppErrorSeverity`, `AppError` (code, source, severity, userMessage, technicalDetail, recoverable, suggestedAction) |
| **Channel Health** | `ChannelHealth` (channel, status, detail, at) |
| **Tool Failure** | `ToolFailure` (taskId, workspace, toolId, name, message, at) |
| **Activity** | `ActivitySnapshot` (workspace, sessionId, status, title, activity, channel, updatedAt) |
| **Platform** | `PlatformId`, `AgentControl` (surface, active, taskId, workspace, prompt) |
| **WhatsApp** | `WhatsAppStatus`, `WhatsAppContactStatus`, `WhatsAppContact`, `WhatsAppState`, `WhatsAppMessage`, `WhatsAppDeadLetter` |
| **Knowledge Graph** | `KG_NODE_TYPES` (12 types), `KG_EDGE_TYPES` (18 types), `KgNodeType`, `KgEdgeType` |

### `src/shared/ipc.ts` — IPC Contract (838 lines)

The renderer↔main IPC contract with three parts:
1. **`IPC` constants** — 100+ channel name strings (no magic strings anywhere else)
2. **DTOs** — payload shapes crossing the bridge (SessionEntry, SessionStateEntry, SessionMessage, UsageSummary, LastTurnUsage, Artifact, ArtifactVersion, MarketplaceItem, ClawSkill, ModelInfo, FileNode, ChatAttachment, ClipInspect, ToolApprovalRequest, KgNode, KgEdge, KgSource, KgGraph, KgFilter, KgNodeDetail, KgStats, etc.)
3. **`CodexaApi`** — the typed `window.codexa` surface (90+ methods)

---

*This document covers all files requested. The renderer main components (hooks, views, App.tsx) and main process files are covered by other agents.*

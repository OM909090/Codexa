<task id="ses_0896ede2bffen0zP5gjCqRWIKB" state="completed">
<task_result>
I have all the data. Here is the comprehensive documentary:

---

# Antigravity — React Hooks & State Management Documentation

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [IPC Bridge Pattern](#ipc-bridge-pattern)
3. [State Management (No Zustand)](#state-management)
4. [Hook Catalog](#hook-catalog)
   - [useAgentStream](#useagentstream)
   - [useAgentControl](#useagentcontrol)
   - [useOrchestration](#useorchestration)
   - [useEpisodes](#useepisodes)
   - [useKnowledge](#useknowledge)
   - [useApprovals](#useapprovals)
   - [useUsage](#useusage)
   - [useUsageStats](#useusagestats)
   - [useContextWindow](#usecontextwindow)
   - [useActivitySnapshot](#useactivitysnapshot)
   - [useBackgroundActivity](#usebackgroundactivity)
   - [useChannelHealth](#usechannelhealth)
   - [useContinuousListen](#usecontinuouslisten)
   - [useWorkspaceUsage](#useworkspaceusage)
   - [useFullAccess](#usefullaccess)
   - [useMicCapture](#usemiccapture)
   - [useProviderControls](#useprovidercontrols)
   - [useStickToBottom](#usesticktobottom)
   - [useSettings](#usesettings)
   - [useClipWatch](#useclipwatch)
   - [useArtifacts](#useartifacts)
   - [useVoicePlayback](#usevoiceplayback)
5. [Inter-Hook Data Flow](#inter-hook-data-flow)

---

## Architecture Overview

This is an Electron app with a **preload→renderer IPC bridge** pattern. The renderer process never touches `ipcRenderer` directly. Instead:

1. **Preload** (`src/preload/index.ts`) exposes a typed `window.codexa` object via `contextBridge.exposeInMainWorld`.
2. **Renderer** imports `codexa` from `src/renderer/main/lib/api.ts`, which is simply `window.codexa`.
3. A `hasBridge` boolean (`typeof window !== 'undefined' && Boolean(window.codexa)`) guards every hook so the app degrades gracefully in a bare browser.

There is **no Zustand, Redux, or external state library**. All state is managed via:
- React `useState` / `useReducer` (local component state)
- React Context (`useApprovals` is the only Context-based hook)
- IPC push subscriptions (`codexa.on*` handlers) that drive `setState` calls

State flows **unidirectionally**: the main process is the source of truth; the renderer subscribes to push events and fetches snapshots on mount. No hook writes to other hooks' state directly — they communicate indirectly by subscribing to the same IPC event streams.

---

## IPC Bridge Pattern

### The Contract (`src/shared/ipc.ts`)

The `IPC` object defines ~100+ channel name constants (request/response pairs and push channels). The `CodexaApi` interface types every method on `window.codexa`. Three method families exist:

| Pattern | Direction | Example | Purpose |
|---|---|---|---|
| `invoke(channel, ...args)` | renderer → main → renderer | `codexa.getSettings()` | Request/response |
| `on(channel, cb)` | main → renderer (push) | `codexa.onAgentEvent(cb)` | Stream subscription |
| `void invoke(...)` | renderer → main (fire-and-forget) | `codexa.sendVoiceAudio(b64)` | One-way command |

### Preload Implementation (`src/preload/index.ts`)

```ts
function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>
}

function on(channel: string, cb: (...args: never[]) => void): () => void {
  const listener = (_e, ...args) => (cb)(...args)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}
```

Every `on()` returns an **unsubscribe function**. Hooks call this in their `useEffect` cleanup to prevent memory leaks. Every `invoke()` returns a `Promise<T>` typed by the shared contract.

### Renderer Consumption (`src/renderer/main/lib/api.ts`)

```ts
export const codexa: CodexaApi = window.codexa
export const hasBridge = typeof window !== 'undefined' && Boolean(window.codexa)
```

All hooks import `{ codexa, hasBridge }` from this single entry point.

---

## State Management

### No Zustand

A `zustand` / `createStore` grep returns zero hits in the renderer. All state lives inside hooks or React Context. The only React Context is `useApprovals` (the tool-approval approval queue), which is hoisted to the app root via `ApprovalProvider`.

### State Pattern

Every hook follows the same pattern:

1. **Seed** from the backend on mount (IPC `invoke`)
2. **Stay live** via push subscriptions (`codexa.on*`)
3. **Debounce** high-frequency events to avoid IPC hammering
4. **Guard** every IPC call with `if (!hasBridge) return`
5. **Clean up** subscriptions in `useEffect` return functions

---

## Hook Catalog

---

### `useAgentStream`

**File:** `src/renderer/main/hooks/useAgentStream.ts`

**Purpose:** The primary data hook for the agent chat timeline. Subscribes to the multiplexed `agent:event` IPC stream and reduces it into an ordered list of tasks, each holding text/thinking/tool items. Also tracks per-workspace session status for the fleet view.

**Parameters:**
- `scope?: WorkspaceId` — When provided, filters events to only this workspace (workspace isolation for code/assistant panels).

**Return Value:**
```ts
{
  tasks: TimelineTask[]       // ordered list of task timelines
  statuses: Record<string, SessionStatus>  // per-workspace idle/running/error
  clear: () => void           // stable identity, empties tasks + cursors
}
```

**Internal State:**
| State/Ref | Type | Purpose |
|---|---|---|
| `tasks` | `useState<TimelineTask[]>` | The ordered task list |
| `statuses` | `useState<Record<string, SessionStatus>>` | Per-workspace session status |
| `lastTextId` | `useRef<Record<string, string>>` | Tracks the latest text item per task so deltas append in-place (streaming optimization) |
| `lastThinkId` | `useRef<Record<string, string>>` | Same for thinking/deliberation deltas |
| `seq` | `useRef<number>` | Monotonic ID counter for timeline items |
| `hiddenTasks` | `useRef<Set<string>>` | Task IDs flagged hidden (internal turns like spoken welcome cues) |

**Effects:**

1. **Session history restore** (`useEffect([scope])`): Subscribes to `codexa.onSessionHistory`. When a session's history arrives, calls `buildRestored()` to reconstruct the timeline from persisted `SessionMessage[]` — including tool uses and results. Scoped to the hook's workspace.

2. **Live event reducer** (`useEffect([scope])`): Subscribes to `codexa.onAgentEvent`. The `apply` function receives each `AgentEvent` and reduces it into the tasks array via a large switch statement. Handles event types: `started`, `text_delta`, `thought`, `tool_call`, `tool_result`, `diff`, `subagent`, `usage`, `notice`, `error`, `todos`, `done`, `session_status`, `frame` (ignored).

**IPC Calls:**
- `codexa.onSessionHistory(callback)` — push subscription
- `codexa.onAgentEvent(callback)` — push subscription (the core stream)

**Cleanup:** Both effects return the unsubscribe function from `codexa.on*`. `clear()` resets `lastTextId`, `lastThinkId`, and `tasks`.

**Edge Cases:**
- **Hidden tasks:** `started` events with `hidden: true` are tracked in `hiddenTasks`. All subsequent events for that task ID are dropped until `done`/`error` clears it. Prevents internal spoken welcome cues from appearing in the UI.
- **Phantom events:** Late/stray events (e.g., `usage`, `done`, `tool_result` arriving after a task was cleared) are dropped — only CREATOR events (`started`, `text_delta`, `thought`, `tool_call`, `subagent`, `notice`, `error`, `todos`) may materialize a new task.
- **Streaming text append:** `text_delta` and `thought` events append to the most recent item if the `lastTextId`/`lastThinkId` ref still matches, avoiding a new item per token.
- **Subagent text break:** A `subagent` event clears both text/think cursors so later parent narration starts a fresh item below the subagent rows.
- **Coalesced notices:** Consecutive `notice` events (retry countdowns) are coalesced into a single row.
- **Task cleanup on done:** `lastTextId` and `lastThinkId` entries are deleted for finished tasks to prevent ref accumulation.

**Connected Hooks:** Consumed by `MessageList`, Dashboard, and CodeWorkspace components. `clear()` is passed down to components that need to reset on workspace switch.

---

### `useAgentControl`

**File:** `src/renderer/main/hooks/useAgentControl.ts`

**Purpose:** Subscribes to the backend `agent:control` signal to track whether the agent is currently driving a specific surface (e.g., the embedded browser) and the originating prompt.

**Parameters:**
- `workspace: WorkspaceId`
- `surface: AgentControl['surface']` — e.g., `'browser'`

**Return Value:**
```ts
{
  active: boolean      // whether the agent is currently controlling this surface
  prompt: string       // the originating prompt (for showcase labels)
  close: () => void    // manual escape hatch to dismiss the surface
  open: () => void     // manual open (for the composer's browser button)
}
```

**Internal State:**
| State | Type | Purpose |
|---|---|---|
| `active` | `useState<boolean>` | Whether the agent is controlling this surface |
| `prompt` | `useState<string>` | The originating prompt text |

**Effects:**
- Single effect subscribes to `codexa.onAgentControl`. Filters events by `workspace` and `surface`. Updates `active` and `prompt`.

**IPC Calls:**
- `codexa.onAgentControl(callback)` — push subscription
- `codexa.browserShow(false)` / `codexa.browserShow(true)` — on `close()`/`open()` when surface is `'browser'`

**Cleanup:** Returns the unsubscribe from `codexa.onAgentControl`.

**Edge Cases:**
- The browser is never auto-closed on task end (the agent closes it via `browser_close` tool). `close()` is exposed as a manual escape hatch.

**Connected Hooks:** Standalone. Used by composer components that render the embedded browser pane.

---

### `useOrchestration`

**File:** `src/renderer/main/hooks/useOrchestration.ts`

**Purpose:** Subscribes to the live `orchestration:event` stream (multi-agent Swarm) and folds events into a single `OrchState`. Seeds from a persisted snapshot on mount so a reopened Swarm view shows the last run immediately.

**Parameters:** None.

**Return Value:**
```ts
{
  state: OrchState    // { run, slices, findings, edges, locks, log }
  busy: boolean       // whether an orchestration is actively running
  start: (goal: string, opts?: OrchStartOptions) => Promise<void>
  cancel: () => void
  clear: () => void
}
```

**Internal State:**
| State/Ref | Type | Purpose |
|---|---|---|
| `state` | `useState<OrchState>` | The full orchestration state |
| `busy` | `useState<boolean>` | Whether the orchestration is active |
| `ref` | `useRef<OrchState>` | Latest state without re-running subscription effect |
| `seededRef` | `useRef<boolean>` | Whether the durable snapshot has been fetched |
| `bufferRef` | `useRef<OrchEvent[]>` | Events buffered before the seed resolves |

**Effects:**

1. **Seed from durable snapshot** (`useEffect([commit])`): Calls `codexa.getOrchestrationState()`. Once resolved, replays any buffered events on top of the snapshot. If the IPC rejects, still flushes the buffer and goes live (prevents stuck spinner).

2. **Live stream** (`useEffect([commit])`): Subscribes to `codexa.onOrchestrationEvent`. If `seededRef` is false, buffers the event. Otherwise, reduces it via `reduce()` and updates state. Sets `busy` based on phase.

**IPC Calls:**
- `codexa.getOrchestrationState()` — one-time seed fetch
- `codexa.onOrchestrationEvent(callback)` — push subscription
- `codexa.startOrchestration(goal, opts)` — starts a new run
- `codexa.cancelOrchestration()` — cancels current run
- `codexa.clearOrchestration()` — clears persistent state

**Cleanup:** Returns unsubscribe. `start()` resets state to `EMPTY` before launching. `clear()` also resets state and sets `busy=false`.

**Edge Cases:**
- **Buffer race condition:** Events arriving before the seed fetch resolves are buffered in `bufferRef` and replayed after, preventing lost updates.
- **IPC rejection:** If `getOrchestrationState()` rejects, `applySeed(null)` still flushes the buffer — otherwise `seededRef` never flips and events buffer forever.

**Internal reducer (`reduce`):** Handles `run`, `phase`, `slice`, `finding`, `edge`, `lock`, `unlock`, `log`, `done` events. Uses `upsert` for slices/findings (keyed by id) and deduplicates edges by `src>dst`.

**Connected Hooks:** `useBackgroundActivity` subscribes to the same orchestration events for toast notifications.

---

### `useEpisodes`

**File:** `src/renderer/main/hooks/useEpisodes.ts`

**Purpose:** Live episodic memory for a workspace. Each episode is one COMPLETED agent task recorded from its trail. Seeds from `listEpisodes`, then re-fetches on every task completion. Debounced.

**Parameters:**
- `workspace?: WorkspaceId` — when omitted, fetches all workspaces
- `limit: number = 8` — max episodes returned

**Return Value:**
```ts
Episode[]
```

**Internal State:**
| State | Type | Purpose |
|---|---|---|
| `episodes` | `useState<Episode[]>` | The list of episodes |

**Effects:**
- Single effect seeds immediately via `codexa.listEpisodes(workspace, limit)`. Subscribes to `codexa.onAgentEvent`, filtering for `done`/`error` events. On each, debounces a refresh by 400ms so a burst of sub-agent completions coalesces into one fetch.

**IPC Calls:**
- `codexa.listEpisodes(workspace, limit)` — initial fetch + refresh
- `codexa.onAgentEvent(callback)` — push subscription (only `done`/`error`)

**Cleanup:** Unsubscribes from agent events. Clears debounce timer.

**Connected Hooks:** Standalone. Consumed by the episodic memory UI.

---

### `useKnowledge`

**File:** `src/renderer/main/hooks/useKnowledge.ts`

**Purpose:** Fetches the knowledge graph for a filter and live-refreshes when the backend emits `knowledge:changed`. Exposes a manual `reindex` action.

**Parameters:**
- `filter: KgFilter` — graph query filter (serialized as `filterKey` to avoid re-renders on identical objects)

**Return Value:**
```ts
{
  graph: KgGraph           // { nodes, edges }
  stats: KgStats           // { nodes, edges, byType }
  loading: boolean
  reindexing: boolean
  reload: () => void       // manual refresh
  reindex: () => Promise<void>  // triggers backend reindex
}
```

**Internal State:**
| State/Ref | Type | Purpose |
|---|---|---|
| `state` | `useState<KnowledgeState>` | Composite state: graph, stats, loading, reindexing |
| `filterKey` | `JSON.stringify(filter)` | Memoized filter serialization |
| `filterRef` | `useRef(filter)` | Latest filter without re-running load effect |

**Effects:**

1. **Filter change** (`useEffect([filterKey])`): Sets `loading=true` and calls `load()`. Only re-runs when the serialized filter changes.

2. **Live refresh** (`useEffect([load])`): Subscribes to `codexa.onKnowledgeChanged`. Debounces refresh by 400ms.

**IPC Calls:**
- `codexa.getKnowledgeGraph(filter)` — initial + reload fetch
- `codexa.onKnowledgeChanged(callback)` — push subscription
- `codexa.reindexKnowledge()` — manual reindex trigger

**Cleanup:** Unsubscribes from knowledge changed events. Clears debounce timer.

**Edge Cases:**
- Filter changes trigger a fresh fetch without preserving stale data.
- `reindex()` failures are swallowed (no unhandled rejection); the graph simply stays as-is.

**Connected Hooks:** `useBackgroundActivity` subscribes to the same `knowledge:changed` event for toast notifications.

---

### `useApprovals`

**File:** `src/renderer/main/hooks/useApprovals.tsx`

**Purpose:** Tool-approval state, hoisted to the app root via React Context so it survives view navigation. Pending requests are keyed by `${taskId}:${toolId}` — the same identity the timeline's tool items carry — so `MessageList` can render inline approval cards on the matching tool row.

**Parameters:** None (consumed via `useContext`).

**Return Value:**
```ts
{
  approvals: Map<string, ToolApprovalRequest>  // pending approvals, keyed by approvalKey
  respond: (taskId: string, toolId: string, approved: boolean) => void
}
```

**Internal State:**
| State/Ref | Type | Purpose |
|---|---|---|
| `approvals` | `useState<Map<string, ToolApprovalRequest>>` | Map of pending approval requests |
| `answering` | `useRef<Set<string>>` | Guards against rapid double-click before state re-renders |

**Context Provider:** `ApprovalProvider` wraps children and provides `{ approvals, respond }` via `Ctx.Provider`.

**Effects:**

1. **Approval requests** (`useEffect([])`): Subscribes to `codexa.onToolApprovalRequest`. Inserts the request into the Map keyed by `approvalKey(taskId, toolId)`. Clears the `answering` guard so a superseded request can be re-answered.

2. **Approval resolved** (`useEffect([])`): Subscribes to `codexa.onToolApprovalResolved`. Removes the resolved key from the Map (the backend resolved it without a click — task cancelled or superseded).

**IPC Calls:**
- `codexa.onToolApprovalRequest(callback)` — push subscription
- `codexa.onToolApprovalResolved(callback)` — push subscription
- `codexa.respondToolApproval(taskId, toolId, approved)` — on `respond()`

**Cleanup:** Both effects return unsubscribers.

**Edge Cases:**
- **Double-click guard:** `answering` ref prevents dispatching twice before the Map state re-renders. A superseded request deletes the key from `answering`, making it answerable again.
- **Backend-resolved approvals:** When the backend drops an approval (task cancelled, superseded), `onToolApprovalResolved` removes it from the Map so the inline card disappears.

**Connected Hooks:** Used by `MessageList` to look up whether a given tool call is awaiting approval. The `approvalKey()` function is exported for use by other components.

---

### `useUsage`

**File:** `src/renderer/main/hooks/useUsage.ts`

**Purpose:** Consolidated live usage surface for React components. Wraps `useUsageStats` (which re-fetches on every `usage`/`done` agent event) and derives the current month's model distribution as percentage shares for the dashboard.

**Parameters:** None.

**Return Value:**
```ts
{
  stats: UsageStats              // live, auto-refreshing cross-workspace usage
  models: ModelShare[]           // current-month model distribution with pct shares, most-used first
  refresh: () => void            // force refetch (rarely needed)
}
```

**Internal State:** None directly. Delegates entirely to `useUsageStats`.

**Derived State:** `models` is computed via `useMemo` from `stats.currentMonth.byModel`. Calculates each model's token share as a percentage of the month's total.

**Connected Hooks:** Depends on `useUsageStats`. Consumed by dashboard usage panels.

---

### `useUsageStats`

**File:** `src/renderer/main/hooks/useUsageStats.ts`

**Purpose:** Persistent, cross-workspace usage stats (all-time totals + monthly buckets), backed by SQLite. Fetches once on mount and re-fetches whenever any workspace reports token usage or a turn finishes. Monthly figures stay live without polling.

**Parameters:** None.

**Return Value:**
```ts
{
  stats: UsageStats   // { allTime, currentMonth, months }
  refresh: () => void // manual force-refetch
}
```

**Internal State:**
| State | Type | Purpose |
|---|---|---|
| `stats` | `useState<UsageStats>` | The full usage stats object, initialized to `emptyStats()` |

**Effects:**
- Single effect seeds immediately via `codexa.getUsageStats()`. Subscribes to `codexa.onAgentEvent`, filtering for `usage`/`done` events. Coalesces bursts into a single trailing refresh by 400ms (prevents hammering IPC on fast token streams).

**IPC Calls:**
- `codexa.getUsageStats()` — initial fetch + refresh
- `codexa.onAgentEvent(callback)` — push subscription (only `usage`/`done`)

**Cleanup:** Unsubscribes, clears timer.

**Exported Utility:** `currentMonthFor(stats, workspace)` — picks one workspace's slice of the current month's per-workspace breakdown.

**Connected Hooks:** Used by `useUsage`. Also consumed directly by workspace-scoped usage views.

---

### `useContextWindow`

**File:** `src/renderer/main/hooks/useContextWindow.ts`

**Purpose:** Resolves the active model's context length and tracks how full the context window currently is for a single workspace. The most recent turn's input tokens approximate the live window fill (using cumulative session tokens would wrongly peg the bar at 100%).

**Parameters:**
- `workspace: WorkspaceId`

**Return Value:**
```ts
{
  contextWindow: number          // active model's context window in tokens
  lastInputTokens: number        // most recent turn's input tokens (≈ window fill)
  lastOutputTokens: number       // most recent turn's output tokens
  lastReasoningTokens: number    // reasoning/thinking tokens (when available)
  lastCachedTokens: number       // prompt tokens from provider-side cache
  contextPct: number             // 0..100, clamped
  supportsReasoning: boolean     // whether the model supports reasoning/thinking
}
```

**Internal State:**
| State | Type | Purpose |
|---|---|---|
| `models` | `useState<ModelInfo[]>` | The provider's model list |
| `activeModelId` | `useState<string>` | Current model ID (resolved from settings or usage events) |
| `lastInputTokens` | `useState<number>` | Most recent turn's input tokens |
| `lastOutputTokens` | `useState<number>` | Most recent turn's output tokens |
| `lastReasoningTokens` | `useState<number>` | Reasoning tokens |
| `lastCachedTokens` | `useState<number>` | Cached tokens |

**Effects:**

1. **Model resolution** (`useEffect([])`): Fetches `codexa.getSettings()` + `codexa.listModels()` in parallel. Tracks provider identity (`type|baseURL`). On provider switch: replaces model list and resets active model. On unrelated change: keeps last non-empty list. Subscribes to `codexa.onSettingsChanged`.

2. **Usage tracking** (`useEffect([workspace])`): Subscribes to `codexa.onAgentEvent`. On `usage` events for this workspace, updates `lastInputTokens`, `lastOutputTokens`, `lastReasoningTokens`, `lastCachedTokens`, and resolves `activeModelId` from the event's `model` field (handles "auto" mode).

3. **Session lifecycle sync** (`useEffect([workspace])`): Subscribes to `codexa.onSessionCreated` (resets fill to 0 for new chats) and `codexa.onSessionHistory` (hydrates from persisted `getLastTurnUsage` for restored sessions).

**IPC Calls:**
- `codexa.getSettings()` — initial + settings-changed fetch
- `codexa.listModels()` — initial + settings-changed fetch
- `codexa.getLastTurnUsage(sessionId)` — hydrate on session restore
- `codexa.onSettingsChanged(callback)` — push subscription
- `codexa.onAgentEvent(callback)` — push subscription
- `codexa.onSessionCreated(callback)` — push subscription
- `codexa.onSessionHistory(callback)` — push subscription

**Cleanup:** All three effects return unsubscribers.

**Edge Cases:**
- **Default context window:** Falls back to `200,000` tokens when the provider's `/models` doesn't advertise `context_length` (e.g., NVIDIA NIM). Guards against non-positive/NaN values.
- **Auto mode:** `activeModelId` may be empty (`""`) from settings — resolved from usage events carrying the actual model ID.
- **Provider switch:** On switch, model list is replaced (old provider's models can't linger) and active model is reset.

**Connected Hooks:** Standalone. Powers the composer context gauge.

---

### `useActivitySnapshot`

**File:** `src/renderer/main/hooks/useActivitySnapshot.ts`

**Purpose:** Live per-workspace/channel activity: which session is active in each workspace/channel and what it is currently doing. Seeds once from `getActivitySnapshot()` on mount, then stays live by reducing `activity:changed` pushes.

**Parameters:** None.

**Return Value:**
```ts
ActivitySnapshot[]
```

**Internal State:**
| State | Type | Purpose |
|---|---|---|
| `snapshots` | `useState<ActivitySnapshot[]>` | The list of activity snapshots |

**Effects:**
- Single effect seeds immediately via `codexa.getActivitySnapshot()`. Subscribes to `codexa.onActivityChanged`. On each push: replaces the changed workspace's entry in place (preserving order), or appends if it's a new workspace.

**IPC Calls:**
- `codexa.getActivitySnapshot()` — initial seed
- `codexa.onActivityChanged(callback)` — push subscription

**Cleanup:** Unsubscribes, sets `alive=false`.

**Connected Hooks:** Consumed by the "what's happening" view alongside channel health.

---

### `useBackgroundActivity`

**File:** `src/renderer/main/hooks/useBackgroundActivity.ts`

**Purpose:** Surfaces background main-process work in the frontend via global toast notifications. Several subsystems do real work (Swarm edits + commits, sub-agents blocked on approval, MCP servers connecting/crashing, knowledge reindex) that only render inside their own dedicated view. This hook subscribes to the same bus events and raises toasts for the significant ones. Returns `void` — it's a side-effect-only hook.

**Parameters:** None.

**Return Value:** `void`

**Internal State:** None (all side effects via `pushToast`).

**Effects (7 total):**

1. **Orchestration events** (`useEffect([])`): Subscribes to `codexa.onOrchestrationEvent`. Toasts: `run` (info), `phase:fixing` (warning), `phase:verifying` (info), `done` (success/warning/error), `log` entries with `level:error` or commit messages.

2. **Agent events** (`useEffect([])`): Subscribes to `codexa.onAgentEvent`. Toasts: `subagent` with `status:blocked` (warning), `error` (error), `done` with `reason:max_steps` (warning), `done` with extended reasons from `STOP_TOAST` map.

3. **Tool failures** (`useEffect([])`): Subscribes to `codexa.onToolFailed`. Dedupes by `toolId:name` within 4 seconds. Toasts: `Tool "name" failed` (error).

4. **Channel health** (`useEffect([])`): Subscribes to `codexa.onChannelHealth`. Only toasts `disconnected`/`degraded` (not `connected`/`retrying`). Dedupes by `channel:status` within 5 seconds.

5. **MCP tools changed** (`useEffect([])`): Subscribes to `codexa.onMcpToolsChanged`. Debounces 800ms, then toasts "MCP tools updated" (info).

6. **Knowledge graph changed** (`useEffect([])`): Subscribes to `codexa.onKnowledgeChanged`. Debounces 2 seconds, then toasts "Knowledge graph updated" (info).

7. **App errors** (`useEffect([])`): Subscribes to `codexa.onAppError`. Maps severity to toast tone. Appends `suggestedAction` if present. Fatal errors get 12s display; others 8s.

**IPC Calls:**
- `codexa.onOrchestrationEvent(callback)`
- `codexa.onAgentEvent(callback)`
- `codexa.onToolFailed(callback)`
- `codexa.onChannelHealth(callback)`
- `codexa.onMcpToolsChanged(callback)`
- `codexa.onKnowledgeChanged(callback)`
- `codexa.onAppError(callback)`

**Cleanup:** All 7 effects return unsubscribers. Debounce timers are cleared.

**Edge Cases:**
- **Extended stop taxonomy (S6):** `context_exhausted`, `rate_limited`, `tool_failure`, `model_error`, `crashed` each get a specific toast message. `end_turn`/`cancelled`/`error` are intentionally NOT toasted (normal end, user cancel, already surfaced by `error` event).
- **Deduplication:** Tool failures and channel health use timestamp-based deduplication to prevent flooding from flapping/retry loops.
- **Coalescing:** MCP tools and knowledge graph changes are debounce-collapsed to prevent spam.

**Connected Hooks:** Subscribes to the same events as `useOrchestration`, `useKnowledge`, `useEpisodes`, `useChannelHealth`.

---

### `useChannelHealth`

**File:** `src/renderer/main/hooks/useChannelHealth.ts`

**Purpose:** Live per-channel health (voice/telegram/whatsapp). Seeds once from `getChannelHealth()` (the main-process registry's cached state), then subscribes to `onChannelHealth` and reduces to the latest-per-channel.

**Parameters:** None.

**Return Value:**
```ts
ChannelHealthMap  // Partial<Record<ChannelHealth['channel'], ChannelHealth>>
```

**Internal State:**
| State | Type | Purpose |
|---|---|---|
| `health` | `useState<ChannelHealthMap>` | Latest health per channel, keyed by channel name |

**Effects:**
- Single effect seeds immediately via `codexa.getChannelHealth()`. Subscribes to `codexa.onChannelHealth`. The `merge` function replaces a channel's entry only if the new event's `at` timestamp is newer (latest-per-channel wins; out-of-order pushes can't regress a channel to stale status).

**IPC Calls:**
- `codexa.getChannelHealth()` — initial seed
- `codexa.onChannelHealth(callback)` — push subscription

**Cleanup:** Unsubscribes, sets `alive=false`.

**Connected Hooks:** Consumed alongside `useActivitySnapshot` for the channel health view.

---

### `useContinuousListen`

**File:** `src/renderer/main/hooks/useContinuousListen.ts`

**Purpose:** Continuous, hands-free microphone capture for the island's wake-word queue mode. While `enabled`, keeps ONE mic stream open and runs a lightweight energy VAD (Web Audio `AnalyserNode`). Starts a `MediaRecorder` when speech begins, stops after trailing silence, and emits one webm clip per utterance. Also drives live captions (interim clips) and barge-in (mic stays hot during assistant playback).

**Parameters:**
```ts
{
  enabled: boolean           // master gate — when false, mic is fully released
  speaking: boolean          // assistant is currently speaking → apply barge-in gate
  bargeIn: boolean           // allow interrupting the assistant by speaking over it
  endpointMs: number         // trailing silence after speech that ends an utterance (ms)
  maxSegmentMs: number       // hard cap for one utterance clip
  onSegment: (base64: string) => void   // final utterance clip (base64 webm)
  onInterim?: (base64: string) => void  // partial mid-utterance clip for live captions
  onSpeechStart?: () => void            // fired the moment a genuine barge-in begins
}
```

**Return Value:** `void`

**Internal State:** All managed via `useRef` and local variables inside the effect (no React state — the VAD runs at 50ms polling intervals):
| Ref/Variable | Purpose |
|---|---|
| `ref` | Latest mutable options (avoids re-running effect on every prop change) |
| `stream` | The `MediaStream` from `getUserMedia` |
| `audioCtx` | `AudioContext` for VAD analysis |
| `analyser` | `AnalyserNode` for RMS calculation |
| `sampleBuf` | `Uint8Array` for time-domain data |
| `recorder` | `MediaRecorder` instance |
| `chunks` | `Blob[]` accumulating audio chunks |
| `recording` | Whether currently recording |
| `speechMs`, `silenceMs`, `segMs` | Timing state machines |
| `preSpeechMs` | Above-threshold time before segment starts (barge-in gate) |
| `lastInterimAt` | Throttle for interim caption emissions |

**Effects:**
- Single effect runs when `enabled` changes. Acquires mic via `getUserMedia`, creates `AudioContext` + `AnalyserNode`, starts polling `tick()` at 50ms intervals.

**VAD Logic (tick function):**
- **Not recording:** Checks RMS against `SPEECH_ON_RMS` (or `SPEECH_ON_RMS_SPEAKING` during playback). During playback with barge-in OFF, no processing happens at all (hard mic gate). With barge-in ON, requires sustained speech above threshold for `BARGEIN_MIN_MS` (350ms).
- **Recording:** Tracks speech/silence duration. Ends on trailing silence (after real speech) or hard cap. If assistant starts speaking while recording (and barge-in is OFF), discards the segment.

**IPC Calls:**
- None directly (audio is captured in the renderer, shipped to main via `onSegment` callback which typically calls `codexa.sendVoiceAudio`)

**Cleanup:** Sets `disposed=true`, clears polling interval, stops recorder, closes AudioContext, stops all media stream tracks.

**Edge Cases:**
- **Echo cancellation:** Browser-level AEC is the front line; `SPEECH_ON_RMS_SPEAKING` threshold + `BARGEIN_MIN_MS` gate cover residual TTS bleed.
- **Segment-per-utterance:** Clips are independently decodable, mapping the queue 1:1 to things the user actually said.
- **No AudioContext:** If `AudioContext` is unavailable, releases the mic stream to prevent the OS mic indicator from staying on.
- **getUserMedia failure:** Logs a warning so "nothing captured" is diagnosable.

**Connected Hooks:** Used by the island voice interface. `onSegment` typically pipes into the STT engine.

---

### `useWorkspaceUsage`

**File:** `src/renderer/main/hooks/useWorkspaceUsage.ts`

**Purpose:** Live token usage aggregated per workspace since launch. Subscribes to the multiplexed agent event stream and folds `usage` deltas into per-workspace totals, plus a live `running` flag from `session_status`. Powers the "usage by workspace" panel.

**Parameters:** None.

**Return Value:**
```ts
{
  list: WorkspaceUsage[]       // one entry per known workspace
  grandTotal: number           // sum of all input + output tokens
}
```

**Internal State:**
| State | Type | Purpose |
|---|---|---|
| `usage` | `useState<Record<WorkspaceId, WorkspaceUsage>>` | Per-workspace usage, initialized to zero for all `WORKSPACE_IDS` |

**Effects:**
- Single effect subscribes to `codexa.onAgentEvent`. On `usage` events: adds `inputTokens`/`outputTokens`/`costUsd` to the workspace's entry. On `session_status`: sets `running` flag.

**IPC Calls:**
- `codexa.onAgentEvent(callback)` — push subscription

**Cleanup:** Returns the unsubscribe function.

**Edge Cases:** Only updates the workspace that reported the event; other workspaces remain unchanged.

**Connected Hooks:** Standalone. Consumed by the workspace usage sidebar panel.

---

### `useFullAccess`

**File:** `src/renderer/main/hooks/useFullAccess.ts`

**Purpose:** The composer's per-workspace Ask/Full-access toggle. "Full" tells the backend to run this workspace's agent without approval prompts and outside the workspace jail. The backend's full-access map is runtime-only (resets on restart), so the renderer is the source of truth: the choice is persisted in `localStorage` and pushed to the backend on every mount (and on every toggle).

**Parameters:**
- `workspace?: WorkspaceId`

**Return Value:**
```ts
{
  full: boolean
  toggle: () => void
}
```

**Internal State:**
| State/Ref | Type | Purpose |
|---|---|---|
| `full` | `useState<boolean>` | Current toggle state |
| `fullRef` | `useRef<boolean>` | Current value without adding to `toggle`'s deps (stable callback identity) |

**Effects:**
- Single effect runs on `workspace` change. Reads `localStorage` key `cdx.fullAccess.${workspace}`. Sets local state and pushes to backend via `codexa.setFullAccess(workspace, saved)`.

**IPC Calls:**
- `codexa.setFullAccess(workspace, value)` — on mount and on toggle

**Cleanup:** None needed (no subscriptions).

**Edge Cases:**
- **localStorage persistence:** The toggle "sticks" across restarts because the renderer pushes the persisted choice to the backend on mount.
- **Backend runtime-only map:** Closing the window where an enabled toggle still prompted because the flag never reached the main process is closed by re-asserting on mount.
- **Stable callback:** `toggle` doesn't depend on `full` state — it reads `fullRef.current` to avoid re-creating the callback on every render.

**Connected Hooks:** Standalone. Used by composer components.

---

### `useMicCapture`

**File:** `src/renderer/main/hooks/useMicCapture.ts`

**Purpose:** Reusable microphone capture for push-to-talk in the composer. Records mic audio via `MediaRecorder`, and on stop ships the clip (base64) to the main process for STT → agent. Mirrors the island's capture but packaged as a hook so any composer can drop in a mic button.

**Parameters:** None.

**Return Value:**
```ts
{
  recording: boolean
  toggle: () => void
  error: string | null
}
```

**Internal State:**
| State/Ref | Type | Purpose |
|---|---|---|
| `recording` | `useState<boolean>` | Whether currently recording |
| `error` | `useState<string | null>` | Error message (e.g., "Microphone access denied") |
| `recorderRef` | `useRef<MediaRecorder \| null>` | The recorder instance |
| `streamRef` | `useRef<MediaStream \| null>` | The mic stream |
| `chunksRef` | `useRef<Blob[]>` | Accumulating audio chunks |
| `wantActiveRef` | `useRef<boolean>` | Guards the async gap in `start()` — true between `start()` and `stop()`/unmount |

**Effects:**
- **Cleanup effect** (`useEffect([])`): Runs on unmount. Stops recording, releases stream, and calls `codexa.voiceControl('stop')` if was recording — prevents main-process state leak.

**IPC Calls:**
- `codexa.voiceControl('start')` — on `start()`
- `codexa.voiceControl('stop')` — on `stop()` and unmount
- `codexa.sendVoiceAudio(base64)` — on recorder `onstop` (ships the clip)

**Cleanup:** The cleanup effect handles unmount. `wantActiveRef` prevents orphaned recorders from the async permission-prompt gap.

**Edge Cases:**
- **Permission prompt gap:** If `stop()` or unmount happens while `getUserMedia` is awaiting the permission prompt, the resolved stream is released immediately rather than starting an orphaned recorder (which would leave the OS mic indicator on and `recording` stuck true).
- **WebM support:** Falls back to default MIME if `audio/webm` isn't supported.
- **Blob-to-base64:** Uses `FileReader.readAsDataURL` then strips the data-URL prefix.

**Connected Hooks:** Standalone. Used by composer mic buttons.

---

### `useProviderControls`

**File:** `src/renderer/main/hooks/useProviderControls.ts`

**Purpose:** Shared agent-panel controls: the active model + reasoning effort, persisted to provider settings. Used by the dashboard and code-workspace composers so the model can be switched directly from the agent panel.

**Parameters:** None.

**Return Value:**
```ts
{
  models: ModelInfo[]           // chat-only models (filtered)
  activeModel: string           // current model ID
  setModel: (id: string) => void
  effort: ReasoningEffort       // 'off' | 'low' | 'medium' | 'high'
  setEffort: (e: ReasoningEffort) => void
  supportsReasoning: boolean    // whether the active model supports reasoning
  efforts: ReasoningEffort[]    // available effort levels for the active model
}
```

**Internal State:**
| State | Type | Purpose |
|---|---|---|
| `models` | `useState<ModelInfo[]>` | The provider's model list |
| `activeModel` | `useState<string>` | Current model ID |
| `effort` | `useState<ReasoningEffort>` | Current reasoning effort |

**Effects:**
- Single effect fetches `codexa.getSettings()` + `codexa.listModels()` in parallel. Tracks provider identity for switch detection. Subscribes to `codexa.onSettingsChanged`.

**IPC Calls:**
- `codexa.getSettings()` — initial + settings-changed fetch
- `codexa.listModels()` — initial + settings-changed fetch
- `codexa.saveSettings({ provider: { model: id } })` — on `setModel`
- `codexa.saveSettings({ provider: { reasoningEffort: e } })` — on `setEffort`
- `codexa.onSettingsChanged(callback)` — push subscription

**Cleanup:** Unsubscribes, sets `alive=false`.

**Edge Cases:**
- **Provider switch:** On switch, model list is replaced even when the new provider returns NONE (so old provider's models can't linger). On unrelated changes, last non-empty list is kept.
- **Reasoning support:** When the provider reports `efforts` capability, uses that. Falls back to name-hint matching against `REASONING_HINTS` (o1, o3, gpt-5, claude-3.7, etc.) with `['off', 'low', 'medium', 'high']`.
- **Chat-only filter:** Filters out embedding/image/rerank models (e.g., from NVIDIA NIM's mixed `/models` list).

**Connected Hooks:** Standalone. Used by agent panel model pickers.

---

### `useStickToBottom`

**File:** `src/renderer/main/hooks/useStickToBottom.ts`

**Purpose:** Keeps a scroll container pinned to the bottom as new content streams in, unless the user has scrolled up to read earlier messages (within `threshold` px of the bottom counts as "following").

**Parameters:**
- `dep: T` — streaming data dependency; re-checks on every update
- `threshold: number = 160` — px from bottom that counts as "following"

**Return Value:**
```ts
RefObject<HTMLDivElement>  // attach to the scrollable element
```

**Internal State:**
| Ref | Type | Purpose |
|---|---|---|
| `ref` | `useRef<HTMLDivElement>(null)` | The scroll container element |

**Effects:**
- Single effect runs on `dep` change. Checks if `el.scrollHeight - el.scrollTop - el.clientHeight < threshold`. If near bottom, sets `scrollTop = el.scrollHeight`.

**Cleanup:** None needed (no subscriptions).

**Connected Hooks:** Standalone. Used by `MessageList` and other scrolling containers.

---

### `useSettings`

**File:** `src/renderer/main/hooks/useSettings.ts`

**Purpose:** Loads settings via `getSettings()` (secrets arrive redacted), subscribes to `onSettingsChanged`, and exposes a `save(patch)` that round-trips through `saveSettings` and returns the persisted (redacted) settings.

**Parameters:** None.

**Return Value:**
```ts
{
  settings: Settings | null
  loading: boolean
  save: (patch: DeepPartial<Settings>) => Promise<Settings>
}
```

**Internal State:**
| State | Type | Purpose |
|---|---|---|
| `settings` | `useState<Settings \| null>` | The full settings object |
| `loading` | `useState<boolean>` | Whether the initial fetch is in flight |

**Effects:**
- Single effect fetches `codexa.getSettings()` on mount. Subscribes to `codexa.onSettingsChanged` for live updates.

**IPC Calls:**
- `codexa.getSettings()` — initial fetch
- `codexa.saveSettings(patch)` — on `save()`
- `codexa.onSettingsChanged(callback)` — push subscription

**Cleanup:** Unsubscribes, sets `alive=false`.

**Edge Cases:**
- `save()` is guarded with `if (!hasBridge) return settings as Settings` so calling it in a bare browser doesn't throw.
- `save()` depends on `settings` in its closure but is stable enough for typical usage (settings change infrequently).

**Connected Hooks:** Standalone. Consumed by settings panels and any component that needs to read/write settings.

---

### `useClipWatch`

**File:** `src/renderer/main/hooks/useClipWatch.ts`

**Purpose:** DEV-ONLY per-view horizontal-clip instrumentation. Enumerates which views clip (`scrollWidth > clientWidth`) at which viewport widths BEFORE any CSS is touched. Observes the shared view container (`#main`) on mount and on every resize, logging offenders via `console.warn`. Entire body gated behind `import.meta.env.DEV` — production builds tree-shake it to a no-op.

**Parameters:**
- `viewId: string` — identifier for the current view (included in warning output)

**Return Value:** `void`

**Internal State:** None.

**Effects:**
- Single effect (DEV-only): Gets `#main` element. Creates a `ResizeObserver` on it and a `resize` listener on `window`. Calls `detectClip()` which checks `scrollWidth > clientWidth`. Logs via `formatClipOffender()`.

**Cleanup:** Disconnects `ResizeObserver`, removes resize listener, cancels `requestAnimationFrame`.

**Edge Cases:**
- Inert in production (`import.meta.env.DEV` is statically false).
- Never mutates layout or CSS — read-only observer.

**Connected Hooks:** Standalone. Dev-only debugging tool.

---

### `useArtifacts`

**File:** `src/renderer/main/hooks/useArtifacts.ts`

**Purpose:** Live view of shared artifacts for a scope (a workspace, or `workspace#conversation`). Refreshes on mount and whenever the backend emits `artifact:changed(scope)` for THIS scope. Also refreshes as a fallback heuristic from the agent stream when the direct signal is unavailable.

**Parameters:**
- `scope: string` — the artifact scope

**Return Value:**
```ts
{
  artifacts: Artifact[]
  refresh: () => void
}
```

**Internal State:**
| State/Ref | Type | Purpose |
|---|---|---|
| `artifacts` | `useState<Artifact[]>` | The list of artifacts |
| `artifactCallsRef` | `useRef<Set<string>>` | Tracks which toolIds were `write_artifact` calls (from preceding `tool_call`) |

**Effects:**

1. **Initial fetch** (`useEffect([refresh])`): Calls `refresh()` on mount.

2. **Live refresh** (`useEffect([refresh, scope])`): Two subscriptions:
   - `codexa.onArtifactChanged` (primary): If the changed scope matches, debounce-refresh by 400ms.
   - `codexa.onAgentEvent` (fallback heuristic): Tracks `tool_call` with `name === 'write_artifact'` → adds `toolId` to `artifactCallsRef`. On `tool_result` for that `toolId` (if not error): debounce-refresh. Also refreshes on `done` or `subagent` with `status === 'completed'`.

**IPC Calls:**
- `codexa.listArtifacts(scope)` — initial + refresh
- `codexa.onArtifactChanged(callback)` — push subscription
- `codexa.onAgentEvent(callback)` — push subscription (fallback)

**Cleanup:** Unsubscribes both. Clears debounce timer.

**Edge Cases:**
- **Fallback heuristic:** Kept for back-compat with older preloads that don't emit `artifact:changed`.
- **Parent direct write:** Without tracking `write_artifact` tool calls, the parent's artifact wouldn't appear until the whole task finishes (potentially minutes).
- **Scoped refresh:** Only refreshes when the changed scope matches the hook's scope.

**Connected Hooks:** Standalone. Consumed by artifact viewers.

---

### `useVoicePlayback`

**File:** `src/renderer/main/hooks/useVoicePlayback.ts`

**Purpose:** Speaker Controller — the renderer end of the Voice Runtime. The main-process runtime synthesizes speech sentence-by-sentence and pushes each clip (a `data:audio/wav` URL) over `voice:audio`, in order. This hook decodes each clip with the Web Audio API and schedules them back-to-back on a shared timeline with a short (~90ms) crossfade, so live speech has no clicks or gaps between sentences. Barge-in (`voice:flush`) hard-stops every scheduled source and clears the queue instantly.

**Parameters:**
- `enabled: boolean = true` — when false, the hook no-ops (for windows that shouldn't play audio)

**Return Value:** `void`

**Internal State:** All managed inside the effect (no React state):
| Variable | Purpose |
|---|---|
| `ctx` | `AudioContext` |
| `master` | `GainNode` connected to destination |
| `pending` | `string[]` queue of data-URL clips to decode |
| `active` | `Set<AudioBufferSourceNode>` of currently playing sources |
| `decoding` | Whether the decode pump is running |
| `scheduledEnd` | AudioContext timeline end of the last scheduled clip |
| `everPlayed` | Whether any clip has ever played (for idle notification) |
| `speechEpoch` | Incremented on `stopAll` to invalidate stale utterance callbacks |

**Effects:**
- Single effect runs when `enabled` changes. Creates `AudioContext` + master gain node. Subscribes to three IPC events.

**IPC Calls:**
- `codexa.onVoiceAudio(callback)` — push subscription (receives data-URL clips)
- `codexa.onVoiceSpeak(callback)` — push subscription (receives text for browser `SpeechSynthesis`)
- `codexa.onVoiceFlush(callback)` — push subscription (barge-in hard stop)
- `codexa.notifyVoicePlaybackIdle()` — called when queue drains after playing

**Audio Pipeline:**
1. **Decode:** Each `data:audio/...` URL is decoded via `decodeAudioData` — base64 payload is decoded directly (CSP-independent, no `fetch()` of data: URLs).
2. **Schedule:** Each decoded buffer is scheduled on the AudioContext timeline with crossfade overlap (`CROSSFADE_S = 0.09s`). Fade-in/fade-out envelope via `exponentialRampToValueAtTime`.
3. **Crossfade:** Consecutive clips overlap by 90ms with gain envelopes, creating seamless transitions.
4. **Idle notification:** When `pending` is empty, `decoding` is false, `active` is empty, and `everPlayed` is true, calls `codexa.notifyVoicePlaybackIdle()`.

**Cleanup:** Sets `disposed=true`, unsubscribes all three IPC listeners, calls `stopAll()` (stops all sources, clears queue), closes AudioContext.

**Edge Cases:**
- **CSP independence:** Base64 data-URL clips are decoded via `atob()` → `Uint8Array` → `decodeAudioData` instead of `fetch()`, avoiding CSP `connect-src` blocks.
- **Barge-in:** `voice:flush` handler calls `stopAll()` which increments `speechEpoch` (invalidating any in-flight SpeechSynthesis callbacks), stops all sources, clears pending queue, and cancels browser speech synthesis.
- **SpeechSynthesis fallback:** `onVoiceSpeak` uses the browser's `SpeechSynthesis` API for text-to-speech when provided text instead of audio clips. Tracks epoch to avoid stale idle notifications.
- **Suspended AudioContext:** Resumes context if suspended before scheduling.
- **Two windows:** Main + island can both subscribe; callers pass `enabled=false` in the window that shouldn't play.

**Connected Hooks:** The voice system (`useContinuousListen` sends audio → main process → synthesizes → `useVoicePlayback` plays it back).

---

## Inter-Hook Data Flow

### Event Bus Topology

The main process emits events on a shared bus. The renderer receives them via `ipcRenderer.on()` subscriptions. Multiple hooks subscribe to the same events independently:

```
agent:event (multiplexed)
  ├── useAgentStream    — reduces into timeline tasks
  ├── useUsageStats     — re-fetches usage stats on usage/done
  ├── useEpisodes       — re-fetches episodes on done/error
  ├── useWorkspaceUsage — folds usage deltas per workspace
  ├── useContextWindow  — tracks last turn's tokens
  ├── useArtifacts      — fallback heuristic for artifact refresh
  └── useBackgroundActivity — toasts errors, sub-agent blocks, abnormal stops

orchestration:event
  ├── useOrchestration  — reduces into OrchState
  └── useBackgroundActivity — toasts Swarm milestones

knowledge:changed
  ├── useKnowledge      — re-fetches graph
  └── useBackgroundActivity — toasts "Knowledge graph updated"

channel:health
  ├── useChannelHealth  — reduces to latest-per-channel
  └── useBackgroundActivity — toasts adverse transitions

tool:failed
  └── useBackgroundActivity — deduplicated tool failure toasts

app:error
  └── useBackgroundActivity — unified error toasts

settings:changed
  ├── useSettings       — updates settings state
  ├── useProviderControls — re-resolves models + effort
  └── useContextWindow  — re-resolves model list
```

### Hook Dependency Graph

```
useUsage → useUsageStats (wraps it, derives model percentages)

useApprovals → ApprovalProvider (React Context, app root)

All other hooks are independent — they share data indirectly
via the IPC event bus, not via direct hook-to-hook references.
```

### State Flow Pattern

```
Main Process (SQLite + services)
    │
    │ ipcRenderer.on() push events
    │ ipcRenderer.invoke() request/response
    ▼
Preload (src/preload/index.ts)
    │
    │ contextBridge.exposeInMainWorld('codexa', api)
    ▼
Renderer (src/renderer/main/lib/api.ts)
    │
    │ import { codexa, hasBridge } from '../lib/api'
    ▼
React Hooks (useState + useEffect + ipc subscriptions)
    │
    │ setState() triggers re-render
    ▼
React Components (render from hook return values)
```

### Key Design Principles

1. **No external state library:** All state is in hooks. The IPC bridge is the single source of truth.
2. **Seed + subscribe pattern:** Every hook fetches initial state on mount, then stays live via push subscriptions.
3. **Debounced refresh:** High-frequency events (usage, knowledge, MCP tools) are coalesced into trailing refreshes (400ms–2s).
4. **hasBridge guard:** Every hook degrades gracefully in a bare browser (no preload).
5. **Workspace isolation:** Hooks accepting `scope`/`workspace` filter events to their workspace.
6. **Stable identity:** `useCallback` with `[]` deps for functions used as effect dependencies (e.g., `clear` in `useAgentStream`).
7. **Cleanup discipline:** Every `codexa.on*` returns an unsubscribe function, called in `useEffect` cleanup.

---

*Document generated from source analysis of all 22 hooks, the preload bridge, and the shared IPC contract.*
</task_result>
</task>
# Context-Window Management & Usage Statistics

Owner-facing design note for how Codexa manages the agent's memory across a
context window, and how token/usage statistics are tracked, persisted, and
surfaced across all four workspaces (**assistant**, **code**, **telegram**,
**whatsapp**).

> Scope note: this document covers memory/context + usage only. It deliberately
> does not touch web search, the visual clip tool, or the browser controller.

---

## 1. Current architecture

Context management is layered. Each layer has a single, narrow responsibility,
and they compose into the messages the provider actually sees each turn.

### 1.1 Live working memory — `MemoryService` (`src/main/memory/MemoryService.ts`)
- Per **conversation scope** keeps a sliding window of the most recent
  `WINDOW_SIZE` (default **400**, from `settings.limits.memoryWindowSize`) turns
  verbatim, keyed by a scope string:
  - `assistant`, `code`, `telegram` → the bare workspace id (one continuing
    conversation each), and
  - `whatsapp#<jid>` → per-contact isolation (each WhatsApp thread is its own
    scope; Telegram is a single-owner bridge so it uses the bare key).
- When a turn scrolls out of the window it is folded into a **rolling digest**
  (bounded to `DIGEST_LIMIT` = 12,000 chars) so a long task never fully loses
  earlier context.
- The digest persists through the `DigestStore` seam, backed by
  `IdentityService`'s summary store, so a conversation's gist survives a restart
  and is re-pinned into the next session's system prompt.
- `clear()` drops only the live window (keeps the durable digest);
  `reset()` is a full wipe for a genuinely new session.

### 1.2 Durable identity + recall — `IdentityService` (`src/main/identity/IdentityService.ts`)
- Owner profile (global), per-conversation contact profiles (for isolated
  WhatsApp/Telegram threads), free-form durable memories, and the rolling
  summary files, all stored under `~/.config/codexa/`.
- `contextFor(scope, workspace)` renders the system-prompt identity block:
  who the owner is, who this specific contact is, private durable memories, and
  "what you remember from earlier".

### 1.3 Context seeding — `Orchestrator` (`src/main/agent/Orchestrator.ts`)
Each `run` builds the system prompt from:
`base prompt + vision note + cwd note + identity block + knowledge-graph block
+ (digest fallback)`, then seeds the conversation from `memory.recall(memKey)`.
The **knowledge-graph block** (`KnowledgeService.contextFor`, the third durable
memory tier — see `KNOWLEDGE-GRAPH-PLAN.md`) is pinned right after the identity
block and is scoped/privacy-filtered per conversation. Assistant turns are
remembered **both** on end-of-turn and on tool-using narration steps (see §4) so
multi-step tasks keep continuity.

### 1.4 Context fitting — `ProviderService.fitToContext` (`src/main/provider/ProviderService.ts`)
- Computes a token budget = `contextLength − maxOutput − systemTokens − margin`
  (system tokens include tool JSON schemas via `estimateToolTokens`).
- Walks newest→oldest keeping a contiguous tail that fits the budget, then
  strips a leading orphaned `assistant`/`tool_result` turn so tool_use/
  tool_result pairing stays valid (Anthropic requires the first message to be a
  clean `user` turn).
- The model's real context length is warmed from `/models` before the first
  call (bounded 4s) so a cold start can't overflow a small-context model.

### 1.5 Session transcript + usage — `SessionService` (`src/main/chat/SessionService.ts`)
- Owns sessions, transcripts, per-workspace status, and token usage.
- Subscribes to the `agent:event` stream; on `usage` it accumulates totals and
  persists them via the `SessionPersistence` seam (SQLite repositories).

---

## 2. Token/usage + monthly-stats data flow (after these changes)

```
provider stream  ──usage──▶  Orchestrator.emit('usage', {workspace, in, out, cost})
                                        │
                                        ▼
                              SessionService.record()
                                        │
                 ┌──────────────────────┼───────────────────────────┐
                 ▼                      ▼                            ▼
     usage table (cumulative     usage_events ledger        in-memory session
     per session, upsert)        (one row per delta:         record (live meter)
                                  workspace + created_at)
                 │                      │
                 ▼                      ▼
        allTime totals          month + per-workspace buckets
                 └──────────┬───────────┘
                            ▼
                 SessionService.usageStats()  ──IPC 'usage:stats'──▶  renderer
```

### 2.1 Persistence (SQLite, `src/main/core/DatabaseService.ts`)
- `usage` (unchanged): cumulative per-session totals — powers all-time totals
  and the per-session meter, and survives restarts.
- **`usage_events` (additive `CREATE TABLE IF NOT EXISTS`; schema now at v8):**
  an append-only ledger — `id, session_id, workspace, input_tokens,
  output_tokens, cost_usd, created_at`. Indexed on `created_at` and
  `(workspace, created_at)`. Additive migration: fresh installs and upgrades
  both get it, and no historical chat/usage is ever dropped.

### 2.2 Aggregation (`src/main/db/repositories/UsageRepository.ts`)
- `insertEvent(...)` appends a ledger row.
- `stats(now)` returns `UsageStats`:
  - `allTime` — from the cumulative `usage` table (so pre-upgrade history still
    shows).
  - `currentMonth` — totals + per-workspace breakdown for the current local
    `YYYY-MM`, from the ledger (SQLite `strftime('%Y-%m', created_at/1000,
    'unixepoch', 'localtime')`).
  - `months` — the recent 12 months (totals only), most-recent-first.

### 2.3 Contract + transport
- `SessionPersistence` gains `recordUsageEvent(...)` and `usageStats()`;
  `ISessionService` gains `usageStats()`.
- New IPC channel **`usage:stats`** → `CodexaApi.getUsageStats(): Promise<UsageStats>`
  (wired in `shared/ipc.ts`, `preload/index.ts`, `backend/ipc.ts`).
- New DTOs in `shared/ipc.ts`: `WorkspaceUsage`, `MonthlyUsage`, `UsageStats`.

### 2.4 Why monthly persists (fixes "usage resets")
The old dashboard "Usage" panel showed **per-session** usage, which resets when
a new session starts. That panel is retained but relabelled **"Usage · this
session"**. The new **"Usage this month"** panel reads `getUsageStats()` (SQLite
ledger), so monthly + all-time figures never reset on a new session or restart.

---

## 3. Per-workspace context-meter + usage behavior

Every workspace now shows both a **live context-window meter** (how full the
active model's window is for that workspace's latest turn — from
`useContextWindow`, driven by the most recent `usage` event's input tokens) and
its **own persistent token usage** (this month, from `useUsageStats`).

| Workspace  | Context meter | Usage | Where |
|------------|---------------|-------|-------|
| assistant  | `Dashboard` context bar (session) + monthly panel | session panel + **Usage this month** (all-workspace total, per-workspace breakdown, all-time) | `views/Dashboard.tsx` |
| code       | `ContextGauge` (circular) in the status bar | `… tok/mo` persistent readout beside the gauge | `views/CodeWorkspace.tsx` |
| telegram   | `ContextMeter` (via `WorkspaceUsage`) | this-month tokens/cost | `views/TelegramView.tsx` → "Context & usage" panel |
| whatsapp   | `ContextMeter` (via `WorkspaceUsage`) | this-month tokens/cost | `views/WhatsAppView.tsx` → contacts sidebar |

Shared building blocks:
- `components/ContextMeter.tsx` / `ContextGauge.tsx` + `hooks/useContextWindow.ts`
  (live window fill; resets per session, which is intended).
- `components/WorkspaceUsage.tsx` (new) — `ContextMeter` + persistent monthly
  usage for one workspace; reused by Telegram and WhatsApp.
- `hooks/useUsageStats.ts` (new) — fetches `getUsageStats()`, coalesces refreshes
  on `usage`/`done` events (400ms) so figures stay live without polling.
- `hooks/useWorkspaceUsage.ts` (unchanged) — the Dashboard's *live-since-launch*
  per-workspace panel (in-memory; complements the persistent monthly view).

---

## 4. Context-memory robustness improvement (this change)

`Orchestrator` now folds an assistant **tool-using narration** turn into memory
(previously only the final, no-tool turn was remembered). This keeps a long,
multi-step task's earlier reasoning in the rolling window/digest so it seeds the
next turn — while tool I/O itself is still left out of long-term memory to keep
it concise. Per-conversation isolation is unchanged (`telegram` continuing
session, `whatsapp#<jid>` per-contact).

---

## 5. Prioritized future improvements

1. **LLM-summarized digest tiers** — replace the deterministic truncated digest
   with periodic LLM summarization at two tiers (recent-detailed + older-terse).
   Steps: add `summarize(scope)` to `MemoryService` invoked on eviction beyond a
   threshold; call the provider with a cheap model; store the tiered result via
   the existing `DigestStore`. File: `memory/MemoryService.ts`,
   `provider/ProviderService.ts` (add a non-streaming completion helper).
2. **Semantic retrieval (RAG over transcripts)** — embed each turn and retrieve
   top-k relevant past turns to pin instead of a linear digest. Steps: add an
   `embeddings` table + `sqlite-vec`/`hnsw` index in `DatabaseService`; an
   `EmbeddingService`; retrieval hook in `Orchestrator` before `fitToContext`.
3. **Token-accurate accounting** — replace the ~4-chars/token estimate in
   `ProviderService.estimateTokens` with a real tokenizer (per model family) for
   precise `fitToContext` budgeting. File: `provider/ProviderService.ts`.
4. **Per-conversation usage (not just per-workspace)** — add `conversation_id`
   to `usage_events` and expose per-JID/per-chat monthly usage. Files:
   `DatabaseService.ts` (additive column), `UsageRepository.ts`,
   `SessionService.record` (pass the memory key's conversation id).
5. **Budget guardrails + alerts** — configurable monthly token/cost caps with a
   dashboard warning banner as a workspace approaches its cap. Files:
   `shared/settings.ts`, `views/Dashboard.tsx`, `UsageRepository.stats`.
6. **Usage history charts** — sparkline/bar of the `months` array already
   returned by `getUsageStats()`; purely a renderer addition in `Dashboard.tsx`.
7. **Context-pressure signal in the meter** — colour the context meter as it
   approaches the window limit and surface when `fitToContext` starts dropping
   turns, so the user knows earlier context is being shed. Files:
   `useContextWindow.ts`, `ContextMeter.tsx`/`ContextGauge.tsx`.

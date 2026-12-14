/**
 * Core domain types shared across main / preload / renderer. This is part of
 * the frozen contract — every domain builds against these shapes. Extend with
 * care; changing a shape here ripples through every layer.
 */

import type { CallStatus } from './callModel'

// ── Workspaces ────────────────────────────────────────────────────────────
// The built-in Content Studio workspace (`studio`) was retired: video editing is
// done through MCP servers from the assistant/code workspaces. Persisted rows
// that still carry `studio` are migrated to `assistant` at database open.
export type WorkspaceId = 'assistant' | 'code' | 'telegram' | 'whatsapp'

export const WORKSPACE_IDS: readonly WorkspaceId[] = ['assistant', 'code', 'telegram', 'whatsapp']

/**
 * Workspaces that can DRIVE a browser — the owner-facing surfaces that carry the
 * `browser_*` tools and the `browser_engine_*` lifecycle tools. WhatsApp is
 * excluded: it has no browser or desktop tools at all.
 *
 * SINGLE SOURCE for browser reach. Both the engine tools and the BrowserOS MCP
 * registration scope must agree, or the agent gets a browser it cannot drive:
 * BrowserOS is LAUNCHED by `browser_engine_start` but driven ONLY through its
 * `mcp__browseros__*` tools, so a workspace present in one list and absent from
 * the other can open a live browser and then find zero tools to act on it.
 */
// WHATSAPP REMOVED (was added by an "explicit owner grant" that traded away the
// fail-closed exclusion). A browser session driven from this workspace is driven
// by whatever an external contact typed into a chat: it shares the owner's real
// profile, cookies and logged-in sessions, and `browser_navigate` +
// `browser_extract` is a complete read-anything primitive against every site the
// owner is authenticated to. `ComputerUseEngine` never accepted whatsapp for the
// same reason, so the two capability lists disagreed about the same threat.
//
// If the grant is wanted back, it belongs behind the explicit
// `whatsapp.browserAllow` setting (default false) plus a per-navigation approval
// — not behind a constant that also silently widens the BrowserOS MCP scope.
export const BROWSER_WORKSPACE_IDS: readonly WorkspaceId[] = ['assistant', 'code', 'telegram']

export function isWorkspaceId(v: unknown): v is WorkspaceId {
  return typeof v === 'string' && (WORKSPACE_IDS as readonly string[]).includes(v)
}

/**
 * Workspaces whose tool calls a HUMAN can actually answer an allow/cancel prompt
 * for, because they are driven from this application's own UI.
 *
 * This is the set `ApprovalService` prompts in, and it is deliberately the same
 * set the composer renders an Ask/Full toggle for — the two must never drift, or
 * a toggle sitting on "Ask" would guard nothing.
 *
 * `telegram` and `whatsapp` are absent because they are driven from a phone with
 * no modal to answer. That is a reason to DENY a destructive call, not a reason
 * to auto-run it — see {@link WORKSPACE_AUTONOMY}.
 */
export const UI_APPROVAL_WORKSPACE_IDS: readonly WorkspaceId[] = ['assistant', 'code']

/** Can a human answer an approval prompt for this workspace? Fails closed. */
export function isUiApprovalWorkspace(v: unknown): boolean {
  return typeof v === 'string' && (UI_APPROVAL_WORKSPACE_IDS as readonly string[]).includes(v)
}

/**
 * What happens to a DESTRUCTIVE tool call that cannot be put in front of a human.
 *
 * The previous rule was one line — `if (!uiDriven || !req.destructive) return
 * Promise.resolve(true)` — and it read as "no UI, so nothing to ask, so allow".
 * Inverted, that sentence is: *the workspaces with no human in the loop are the
 * only ones with no gate at all*. For `whatsapp`, whose input is an external
 * contact's message, that made `run_command` + `write_file` reachable by anyone
 * on the allowlist, with a system-prompt paragraph as the only defense.
 *
 *  - `prompt`  a human is present; ask them (assistant / code)
 *  - `owner`   the owner's own private channel, single authorized chat id, no UI;
 *              destructive calls proceed and are logged (telegram)
 *  - `deny`    third-party driven; a destructive call is refused outright and the
 *              model is told to ask the owner to do it from the app (whatsapp)
 */
export type WorkspaceAutonomy = 'prompt' | 'owner' | 'deny'

export const WORKSPACE_AUTONOMY: Readonly<Record<WorkspaceId, WorkspaceAutonomy>> = {
  assistant: 'prompt',
  code: 'prompt',
  telegram: 'owner',
  // OWNER OPT-IN: the owner has chosen to run the WhatsApp agent with full
  // autonomy — tool calls are auto-approved (and audit-logged) with no prompt,
  // the same as the telegram bridge. This trades the previous 'deny' posture for
  // an autonomous assistant on WhatsApp. Containment now rests on the CONTACT
  // ALLOWLIST (who may talk to the agent at all) plus the retained credential
  // scan + path jail (see HARD_ISOLATED_WORKSPACES) — NOT on per-call approval.
  whatsapp: 'owner'
}

/**
 * Autonomy for a workspace value of unknown provenance (an injected
 * `__workspace`, a value off the wire). FAILS CLOSED to `deny`.
 */
export function autonomyFor(v: unknown): WorkspaceAutonomy {
  if (typeof v !== 'string' || !isWorkspaceId(v)) return 'deny'
  return WORKSPACE_AUTONOMY[v]
}

/**
 * Workspaces driven by the OWNER — the SINGLE definition of the privacy
 * boundary for owner-private memory (knowledge graph, long-term profile,
 * recipes).
 *
 * WHY THIS EXISTS: this predicate was previously duplicated as four hand-written
 * lists (`KnowledgeService.contextFor`, `KnowledgeTools.allowsPrivate`,
 * `LongTermProfileService.ownerFacing`, `RecipeService.ownerFacing`), and they
 * had drifted, so recall behaved differently depending on which gate you hit.
 *
 * `whatsapp` is deliberately ABSENT: it is driven by a third-party contact (see
 * {@link THIRD_PARTY_WORKSPACE_IDS}), so owner-private memory must never be
 * readable there — nor may its knowledge be folded back into owner recall.
 *
 * Derive every owner/external decision from this. An unknown or empty value
 * fails CLOSED (treated as external).
 */
export const OWNER_WORKSPACE_IDS: readonly WorkspaceId[] = ['assistant', 'code', 'telegram']

/** True when `workspace` is an OWNER surface. Fails closed on unknown input. */
export function isOwnerWorkspace(workspace: string | undefined | null): boolean {
  return typeof workspace === 'string' && (OWNER_WORKSPACE_IDS as readonly string[]).includes(workspace)
}

/**
 * Workspaces driven by a THIRD PARTY rather than the owner, and therefore
 * HARD-ISOLATED: no filesystem jail escape, no credential-scan bypass, no
 * loop-guard bypass — regardless of any Full-Access flag.
 *
 * `whatsapp` is the only one. Telegram is the owner's own private channel (one
 * authorized chat id), so it is owner-driven; WhatsApp is other people's
 * messages, and the contact allowlist only decides WHO may talk to the agent,
 * not what their words are then permitted to do.
 *
 * ONE definition, applied at EVERY enforcement point. It used to be an inline
 * `ws === 'whatsapp' ? false : …` ternary re-typed in four different tool files
 * — which is exactly why two other consumers (the file viewer and the
 * orchestrator's loop guard) silently missed it and honoured a Full-Access
 * `true` for an external contact.
 */
export const HARD_ISOLATED_WORKSPACES: readonly WorkspaceId[] = ['whatsapp']

/**
 * Is this workspace driven by a third party (see {@link HARD_ISOLATED_WORKSPACES})?
 *
 * Accepts `unknown` so raw injected `__workspace` values need no pre-validation.
 *
 * FAILS CLOSED. Every one of the seven call sites has the shape
 * `isHardIsolatedWorkspace(ws) ? denyPrivilege : allowPrivilege`, so the answer
 * for an unrecognized value decides what a MALFORMED workspace gets. Returning
 * `false` (the previous behaviour) handed a corrupt, absent or attacker-chosen
 * `__workspace` the *un-isolated* path: no filesystem jail, credential-scan
 * bypass eligible, Full-Access honoured. The comment acknowledged this and
 * deferred the check to callers — and callers did not do it, which is precisely
 * how the file viewer and the orchestrator loop-guard ended up honouring
 * Full-Access for an external contact.
 *
 * A missing or unknown workspace is now treated as isolated. The cost of being
 * wrong is a legitimate owner surface losing a privilege (visible, reported, and
 * only reachable through a bug); the cost of the old default was silent
 * privilege escalation.
 */
export function isHardIsolatedWorkspace(v: unknown): boolean {
  if (typeof v !== 'string' || v === '') return true
  if ((HARD_ISOLATED_WORKSPACES as readonly string[]).includes(v)) return true
  // A string that is not a known workspace at all: treat as isolated.
  return !isWorkspaceId(v)
}

/** Session ids look like `ws:<workspace>-<uuid>`. */
export function makeSessionId(workspace: WorkspaceId, uuid: string): string {
  return `ws:${workspace}-${uuid}`
}

/**
 * The workspace encoded in a session id, or `undefined` when the id does not
 * carry a recognizable one.
 *
 * FAILS CLOSED. This used to return `'assistant'` for any unparseable id — which
 * silently bound a corrupt, truncated or attacker-supplied session id to the
 * OWNER's primary surface, the most privileged workspace in the app. Every
 * decision downstream (which memory scope to read, whose Full-Access flag
 * applies, which conversation key to rebind) then ran as the owner.
 *
 * `undefined` forces each caller to state what it does with an unknown id.
 * Comparison call sites (`parseSessionWorkspace(id) === 'code'`) keep working
 * unchanged; the ones that USE the value now have to handle the gap.
 */
/**
 * Retired workspaces, mapped to the workspace their persisted sessions now live
 * in. Session ids are immutable (they key messages, usage, knowledge
 * provenance…), so a `ws:studio-<uuid>` conversation keeps its id and simply
 * opens — and continues — as an Assistant session.
 */
const LEGACY_WORKSPACE_ALIASES: Readonly<Record<string, WorkspaceId>> = { studio: 'assistant' }
/**
 * Workspace ids that USED to exist. Persisted data can still name them (skill
 * scopes, frontmatter), and a scope that names only retired workspaces must stay
 * dormant rather than being widened to a default surface.
 */
export const RETIRED_WORKSPACE_IDS: ReadonlySet<string> = new Set(Object.keys(LEGACY_WORKSPACE_ALIASES))

export function parseSessionWorkspace(sessionId: string): WorkspaceId | undefined {
  const m = /^ws:([a-z]+)-/.exec(sessionId)
  if (!m || !m[1]) return undefined
  const ws = m[1]
  if (isWorkspaceId(ws)) return ws
  return Object.prototype.hasOwnProperty.call(LEGACY_WORKSPACE_ALIASES, ws) ? LEGACY_WORKSPACE_ALIASES[ws] : undefined
}

export function sessionBelongsToWorkspace(sessionId: string, workspace: WorkspaceId): boolean {
  return parseSessionWorkspace(sessionId) === workspace
}

/**
 * The SESSION id embedded in a conversation/memory scope key, when the key names
 * one — i.e. the inverse of `ChatService.sessionScopeKey`, which builds
 * `<workspace>#<sessionId>` for the multi-session workspaces.
 *
 * WHY IT EXISTS: agent events carry `workspace` + `taskId`, and the renderer's
 * timeline reducer could therefore only isolate by WORKSPACE. Two open sessions
 * of the same workspace share that filter, so a task streaming in session B
 * rendered into whichever session's transcript was on screen. Stamping events
 * with the session lets the reducer drop the ones that aren't the shown session.
 *
 * FAILS CLOSED, deliberately. It returns a value ONLY for a tail that
 * {@link parseSessionWorkspace} accepts, so the single-session scope keys —
 * `assistant#voice`, `whatsapp#<jid>`, `telegram#<chatId>`, a bare `code` — all
 * yield `undefined`. Those surfaces then emit UNSTAMPED events and the reducer
 * treats them exactly as it does today (see `useAgentStream`), which keeps this
 * change scoped to the workspaces that actually multiplex sessions.
 */
export function sessionIdFromScopeKey(scopeKey: string): string | undefined {
  const hash = scopeKey.indexOf('#')
  if (hash < 0) return undefined
  const tail = scopeKey.slice(hash + 1)
  return parseSessionWorkspace(tail) ? tail : undefined
}


/**
 * The SESSION id to stamp on events for a conversation scope: the embedded
 * session id when the key names one, else undefined (the single-session channel
 * bridges stay unstamped — their views render workspace-wide activity strips
 * across contacts/chats, and attributing them would blank those strips).
 *
 * This is the helper every event-stamping site uses (Orchestrator.run,
 * ChatService's direct emits, write_todos). A spoken turn continues the
 * workspace's open session, so it is stamped like any typed turn of that
 * session.
 */
export function sessionIdForScopeKey(scopeKey: string): string | undefined {
  return sessionIdFromScopeKey(scopeKey)
}

/**
 * Whether an agent event may render into the transcript a view currently shows.
 *
 * FAILS OPEN in both unknowns, and that is the whole contract:
 *  • the event carries no session — the single-session surfaces never stamp one
 *    (see {@link sessionIdFromScopeKey}) and their views render a workspace-wide
 *    activity strip, so treating "absent" as a mismatch would blank them;
 *  • the view has no session yet — nothing has hydrated, so there is no session
 *    for the event to contradict.
 * Only a KNOWN-vs-KNOWN mismatch is rejected.
 *
 * Pure and in `shared/` so the renderer's reducer and the tests compute the
 * identical answer — importing the hook itself pulls `window` into Node tests.
 */
export function agentEventIsForShownSession(
  eventSessionId: string | undefined,
  shownSessionId: string | null | undefined
): boolean {
  if (!eventSessionId || !shownSessionId) return true
  return eventSessionId === shownSessionId
}

// ── Chat roles / messages ───────────────────────────────────────────────────
export type ChatRole = 'user' | 'assistant' | 'system'

/** A tool the assistant decided to call (Anthropic `tool_use` block). */
export interface ToolUseBlock {
  id: string
  name: string
  input: Record<string, unknown>
}

/**
 * One media item the agent POSTED into the conversation — the "media bubble".
 *
 * WHY THIS EXISTS: the agent could only ever answer in text. A tool that
 * returned an image (a computer-use screenshot, a BrowserOS frame) hid it
 * inside the tool card, and a picture found on the web was a URL in prose. So
 * "show me the photo" produced a link, not a photo.
 *
 * The BYTES live on disk and the item carries the path: the renderer reads
 * them over the existing `file:read-media` IPC and draws a Blob URL, which
 * keeps the renderer off the disk and keeps the page's CSP at `data:`/`blob:`
 * only (no remote image is ever fetched by the chat surface).
 */
export interface ChatMediaItem {
  /** Stable id within its turn (used as the React key). */
  id: string
  /** What the renderer should draw. */
  kind: 'image' | 'video' | 'audio' | 'file'
  /** Absolute path of the bytes on disk. */
  path: string
  /**
   * The same file RELATIVE to the workspace's data root (e.g. `media/x.png`).
   *
   * The file viewer opens files by a path relative to the workspace root, so
   * this is what makes "open this in the viewer" work; the absolute path stays
   * for the byte read.
   */
  relPath?: string
  /** MIME type of the bytes. */
  mime: string
  /** Display name (the file name). */
  name: string
  /** Size in bytes. */
  size: number
  /** Where the bytes came from. */
  source: 'local' | 'remote' | 'capture'
  /** The original remote URL, when `source === 'remote'`. */
  url?: string
  /** Optional caption the agent wrote alongside the media. */
  caption?: string
}

/** A turn must fit the same number of calls in dispatch, memory and replay. */
export const MAX_TOOL_CALLS_PER_TURN = 50
export const MAX_TOOL_INPUT_BYTES = 524_288

export interface ToolExecutionEvidence {
  startedAt: number
  finishedAt: number
  outcome: 'reported' | 'observed' | 'failed' | 'unknown' | 'cached'
  code?: string
}

/** The result of a tool call, paired back by `toolUseId` (Anthropic `tool_result`). */
export interface ToolResultPayload {
  toolUseId: string
  /** Local receipt, never a model-authored assertion. Older rows have none. */
  execution?: ToolExecutionEvidence
  content: string
  isError?: boolean
  /**
   * The line changes this tool made (how many lines it added and removed, per
   * file). They ride on the tool result because that is what gets PERSISTED —
   * so the transcript's tool card still shows its green +N / red -M after a
   * restart, and the counts are not lost with the live timeline.
   *
   * `before`/`after` are the two sides of the change (the file as it was, and
   * as it was right after THIS edit). They are what the diff view compares —
   * without them a restored card could count the change but not show it.
   */
  diffs?: Array<{ path: string; added: number; removed: number; before?: string; after?: string; line?: number }>
  /** Screenshots / captured frames returned by the tool (vision models). */
  images?: string[]
  /**
   * Media the tool POSTED into the conversation (see {@link ChatMediaItem}).
   *
   * It rides on the tool result because that is where the post happened, and
   * the result turn is what gets PERSISTED — so the media bubble is still there
   * after a restart. The paths are small (the bytes stay on disk), unlike the
   * base64 images above, which are dropped on the way to durable memory.
   */
  media?: ChatMediaItem[]
}

export interface ChatMessage {
  role: ChatRole
  content: string
  /** Optional image data-URLs attached to the message (vision / computer-use). */
  images?: string[]
  /** Assistant turn: tool calls requested this turn (proper tool-use protocol). */
  toolUses?: ToolUseBlock[]
  /** Assistant turn: the model's streamed reasoning/thinking text for this turn.
   *  Replayed on the follow-up tool-result request so extended-thinking models
   *  behind an OpenAI→Anthropic proxy can rebuild their thinking block (a missing
   *  block is rejected as "Invalid tool use format"). Absent for non-thinking turns. */
  reasoning?: string
  /** User turn: results for the assistant's prior tool calls. */
  toolResults?: ToolResultPayload[]
}

/** A rectangle in renderer CSS pixels — used to position the embedded browser. */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * A live screencast frame from BrowserOS — the external browser engine Codexa
 * drives (the owner's real Chrome profile). The renderer treats "frames
 * arriving" as the signal to paint the live view-only mirror in-app.
 */
export interface BrowserFrame {
  /** JPEG data-URL of the latest rendered frame. */
  dataUrl: string
  /** Natural device-pixel size of the frame, for aspect-correct scaling. */
  width: number
  height: number
}

// ── Agent event stream (main → renderer, multiplexed over `agent:event`) ────
/** Kind of a live agent artifact rendered Canvas-style in the render dock. */
export type ArtifactKind = 'markdown' | 'html' | 'svg' | 'mermaid' | 'code'

/**
 * A live compaction report — surfaced to the UI when a compaction cycle runs
 * (the persistent context crossed 85% of the USABLE capacity and the older turns
 * were folded into the session summary, keeping a ~10% verbatim tail). A typed
 * turn awaits the LLM summary before it proceeds, so it is usually emitted once
 * with the summary; a voice turn emits a pending report first and the summary
 * when it lands. The latest report per session is also cached in main so a
 * late-mounting dropdown can seed itself via `getCompactionReport`.
 */
/**
 * Prefix of the inline info notice the compaction seam emits the moment a cycle
 * runs (see `Orchestrator`). The chat timeline ABSORBS a notice carrying this
 * prefix into the richer compaction checkpoint row, so the transcript shows one
 * marker per cycle instead of a bare line plus a checkpoint.
 *
 * Shared (rather than matched as a literal in the renderer) so the emitter and
 * the reducer can never drift: changing the wording in one place cannot silently
 * leave a duplicate row behind. The notice itself is what PERSISTS to the session
 * journal — the per-cycle report is in-memory only — so a restored transcript
 * still shows the marker even though its dropdown is live-only.
 */
export const COMPACTION_NOTICE_PREFIX = 'Context compacted:'

export interface CompactionReport {
  workspace: WorkspaceId
  /**
   * The SESSION this compaction belongs to (`ws:<workspace>-<uuid>`), when the
   * run is session-scoped. The LIVE `compaction_report` event is already isolated
   * per session (it is stamped + filtered), but the MOUNT SEED cache
   * (`getCompactionReport`) was keyed by WORKSPACE alone — so on a multi-session
   * workspace a freshly-opened session's dropdown seeded from ANOTHER session's
   * last compaction. Keying the cache by this id closes that leak. Absent for the
   * single-session surfaces (voice/channels), which fall back to workspace keying.
   */
  sessionId?: string
  /** When this compaction happened (epoch ms). */
  at: number
  /** How many older messages were folded out of the live window this cycle. */
  compactedMessages: number
  /** Live-window token estimate AFTER compaction (the ~10% carryover). */
  tokensAfter: number
  /** Active model context window (tokens) this was measured against. */
  contextWindow: number
  /** True when `summary` was written by the LLM; false for the deterministic
   *  fallback digest (also the interim value until the LLM summary lands). */
  llm: boolean
  /** Whether the LLM summary is still being generated (a spinner in the UI). */
  pending?: boolean
  /** The summary text that now seeds the ongoing / next session. */
  summary: string
  /** Model id that wrote the LLM summary, when known. */
  model?: string
  /**
   * Why the LLM summary did NOT replace the deterministic digest, when it was
   * attempted and did not land (provider error, empty/refused completion, the
   * turn was cancelled, …). Absent on success and when no attempt was made.
   *
   * WHY IT EXISTS: this path is deliberately best-effort — every failure keeps
   * the deterministic digest and the run continues. That made a permanently
   * broken LLM-summary path indistinguishable from "LLM compaction is off":
   * the UI showed `heuristic` forever with no explanation. Surfacing the reason
   * makes a silent degradation visible instead of a mystery.
   */
  skipReason?: string
  /** Why this cycle ran (see {@link CompactionReason}). Absent on older reports. */
  reason?: CompactionReason
  /** Usable capacity (window − output reserve − safety margin) this cycle was
   *  measured against — the SAME denominator the context meter divides by. */
  usableContext?: number
  /** Calibrated whole-context tokens (overhead + history) right BEFORE the cycle. */
  contextBefore?: number
  /** Calibrated whole-context tokens right AFTER the cycle — the post-compaction
   *  baseline the meter restarts from (overhead + summary + verbatim tail). */
  contextAfter?: number
}

/**
 * Why a compaction cycle ran.
 *  - `threshold`         the persistent context reached 85% of usable at turn start;
 *  - `overflow`          the provider's REAL last input reached the usable capacity
 *                        (the local estimate under-counted);
 *  - `mid_run`           the context crossed the threshold BETWEEN two steps of a
 *                        long run (compacted without waiting for the next prompt);
 *  - `context_exhausted` the provider rejected a request as too large and the run
 *                        is being resumed on a compacted context.
 *
 * There is deliberately NO voice/island variant: every surface compacts on the
 * same threshold. A `voice` reason used to exist for a tighter spoken-thread
 * budget that compacted at ~2% of a large window; it folded away the same
 * conversation repeatedly for no gain, so the surface stopped having its own
 * rule.
 */
export type CompactionReason = 'threshold' | 'overflow' | 'mid_run' | 'context_exhausted'

/**
 * The LIVE-CONTEXT LEDGER for one conversation scope — ONE number the meter
 * shows, the compaction trigger fires on, and the post-compaction baseline
 * restarts from.
 *
 * `contextTokens` is the PERSISTENT context — what the next request re-sends:
 * system prompt + tool schemas + memory blocks + the retained conversation —
 * measured with the local estimator and multiplied by `calibration`, a running
 * ratio of the provider's REAL input tokens to the local estimate of what was
 * actually sent. So it is grounded in real usage, yet it does not swing with a
 * one-off payload (a screenshot or a huge tool result is not part of the
 * persistent context, and the real input that includes it is `lastInputTokens`).
 *
 * Emitted by main after context assembly, after every ReAct step and after
 * every compaction, and persisted per scope so a restored session shows the
 * same reading it had when it was last used.
 */
export interface ContextState {
  workspace: WorkspaceId
  /** The memory scope this describes (e.g. `whatsapp#<jid>`, `assistant#ws:assistant-…`). */
  scope: string
  /** Calibrated persistent-context tokens — the meter's headline numerator. */
  contextTokens: number
  /** The same quantity as a raw local estimate (before calibration). */
  estimatedTokens: number
  /** Local estimate of the fixed overhead re-sent every step (system + memory + tools). */
  overheadTokens: number
  /** Local estimate of the retained conversation (verbatim history). */
  historyTokens: number
  /** Usable capacity: window − reserved output − safety margin. The denominator. */
  usableContext: number
  /** The model's full context window. */
  contextWindow: number
  /** Calibrated whole-context size at which compaction fires (85% of usable). */
  compactionThreshold: number
  /** Real ÷ estimated ratio applied to the local estimate (1 = uncalibrated). */
  calibration: number
  /** True once a provider-MEASURED usage (not a local fallback) calibrated the ratio. */
  calibrated: boolean
  /** Provider-reported input of the most recent request (includes one-off payloads). */
  lastInputTokens: number
  /** Highest `contextTokens` reached in this scope (survives compactions). */
  peakContextTokens: number
  /** Compaction cycles run in this scope. */
  compactions: number
  /** The most recent compaction, for the "compacted from X%" note. */
  lastCompaction?: { at: number; beforeTokens: number; afterTokens: number; reason: CompactionReason }
  /** Model the calibration belongs to (it resets when the model changes). */
  model?: string
  /** When this reading was taken (epoch ms). */
  at: number
  /**
   * Session token budget (`limits.sessionTokenBudget`) — the session's
   * cumulative FRESH-input + output spend vs its ceiling. Present only when a
   * finite budget applies (absent = unlimited). The meter reads these, and a
   * restored session hydrates them from the persisted snapshot.
   */
  sessionTokensSpent?: number
  sessionTokenBudget?: number
  sessionBudgetExhausted?: boolean
}

/**
 * Workspaces where the owner can hold SEVERAL sessions at once, so a conversation
 * must be scoped to its SESSION rather than to the workspace — and so an agent
 * event must name its session for a transcript view to route it correctly.
 *
 * The single-session channels are deliberately excluded: `telegram` is one
 * continuing bridge conversation and `whatsapp` is keyed per contact
 * (`whatsapp#<jid>`) by its bridge. Their views render a workspace-wide activity
 * strip across contacts, so narrowing their events to one session would blank it.
 *
 * Lives in `shared/` because three layers need the SAME answer: `ChatService`
 * derives the conversation key from it, the persistence layer decides whether to stamp a
 * mirrored task row with it, and the renderer's timeline reducer relies on the
 * resulting stamp being present for exactly these workspaces.
 */
export const MULTI_SESSION_WORKSPACES: ReadonlySet<WorkspaceId> = new Set<WorkspaceId>(['assistant', 'code'])

/**
 * Origin fields carried by EVERY agent event, independent of its `type`.
 *
 * Intersected onto the {@link AgentEvent} union rather than repeated on each of
 * its ~20 members, so a new member cannot forget it.
 */
export interface AgentEventOrigin {
  /**
   * The SESSION this event belongs to (`ws:<workspace>-<uuid>`), when the turn
   * runs in a session-scoped conversation. Derived once, in main, from the run's
   * memory key via {@link sessionIdFromScopeKey}.
   *
   * `workspace` alone is NOT sufficient to route an event to a transcript: the
   * assistant/code workspaces hold several concurrent sessions, so a task
   * streaming in one of them rendered into whichever session the user happened to
   * have open. Consumers that show ONE session's transcript compare this against
   * the session they are displaying.
   *
   * OPTIONAL on purpose — see {@link sessionIdFromScopeKey}. Single-session
   * surfaces (voice, the channel bridges) leave it absent, and every consumer
   * must treat absent as "not attributable, render as before" rather than as a
   * mismatch, or those surfaces would go silent.
   */
  sessionId?: string
}

export type AgentEvent = AgentEventOrigin &
  // `hidden` marks an internally-generated turn (e.g. the island's spoken
  // welcome cue) that must never appear in a visible chat timeline — it still
  // flows over the SAME bus so VoiceEngine/SessionService see it as before,
  // but the renderer's timeline reducer (useAgentStream) skips rendering any
  // task whose `started` event carried this flag.
  ({ type: 'started'; taskId: string; workspace: WorkspaceId; title: string; hidden?: boolean; projectRoot?: string; conversationId?: string }
  // The user message that OPENED this task — the exact prompt text plus any
  // uploaded image data-URLs — so the timeline renders it as a real user message
  // (with its images), not just a derived task title. Emitted by ChatService
  // right before the run starts; skipped for hidden/ephemeral (e.g. voice-cue) turns.
  // `source` tags a turn the owner did not type (e.g. `team-update`: the subagent
  // runtime delivering reports), so the timeline renders it as what it is.
  | { type: 'user_message'; taskId: string; workspace: WorkspaceId; text: string; images?: string[]; source?: string }
  | { type: 'thought'; taskId: string; workspace: WorkspaceId; text: string }
  | { type: 'text_delta'; taskId: string; workspace: WorkspaceId; text: string }
  | { type: 'tool_call'; taskId: string; workspace: WorkspaceId; toolId: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; taskId: string; workspace: WorkspaceId; toolId: string; result: string; isError?: boolean; images?: string[] }
  // Media the agent POSTED into the conversation (the `post_media` tool). The
  // renderer draws it inline in the transcript as a media bubble — an image, a
  // playable video, an audio clip or a file card — instead of the agent having
  // to describe it or paste a link.
  | { type: 'media'; taskId: string; workspace: WorkspaceId; media: ChatMediaItem[] }
  | { type: 'diff'; taskId: string; workspace: WorkspaceId; toolId: string; path: string; added: number; removed: number; before?: string; after?: string; line?: number }
  | { type: 'frame'; taskId: string; workspace: WorkspaceId; image: string; source: 'browser' }
  // Live artifact stream (Canvas-style): the agent's render_document tool input
  // is streamed to a dedicated dock pane AS IT IS TYPED — `open` reveals the
  // pane with its kind, `delta` appends freshly-typed content, `close` marks it
  // finalized. Rides the same agent:event channel; a separate renderer hook
  // (useArtifacts) consumes these while useAgentStream ignores them.
  | { type: 'artifact_open'; taskId: string; workspace: WorkspaceId; artifactId: string; kind: ArtifactKind; title: string }
  | { type: 'artifact_delta'; taskId: string; workspace: WorkspaceId; artifactId: string; text: string }
  | { type: 'artifact_close'; taskId: string; workspace: WorkspaceId; artifactId: string }
  | {
      type: 'usage'
      taskId: string
      workspace: WorkspaceId
      inputTokens: number
      outputTokens: number
      costUsd?: number
      /** Resolved model id that produced this response (per-model usage metrics). */
      model?: string
      /** Wall-clock request latency in milliseconds. */
      latencyMs?: number
      /** Prompt tokens served from a provider-side cache, when reported. */
      cachedTokens?: number
      /** Reasoning/thinking tokens, when the provider reports them. */
      reasoningTokens?: number
      /** True when the provider reported no usage and main ESTIMATED it locally
       *  (see ProviderService's fallback). Never used to calibrate the meter. */
      estimated?: boolean
      /**
       * An AUXILIARY call — real spend (added to the cumulative session totals)
       * that is not a conversation turn, so consumers must never treat it as the
       * last turn's input or as a context-window reading:
       *   • `compaction` — the compaction SUMMARIZER's own call;
       *   • `narration` — the live voice runtime's between-turn update line.
       */
      purpose?: 'compaction' | 'narration'
    }
  // The live-context ledger (see ContextState): emitted after context assembly,
  // after every ReAct step and after every compaction cycle.
  | ({ type: 'context_state'; taskId: string } & ContextState)
  | {
      /** One-shot per-run estimate of WHERE the input tokens go — the fixed
       *  prompt-side overhead re-sent every step. All figures are LOCAL token
       *  estimates (the provider only returns the grand total). Surfaced in the
       *  context-meter hover so the owner can see what is consuming the window. */
      type: 'context_breakdown'
      taskId: string
      workspace: WorkspaceId
      /** Base system prompt (role + instructions), the cache-friendly prefix. */
      systemPrompt: number
      /** Injected memory blocks (identity / digest / knowledge / profile / …). */
      memory: number
      /** The loaded-skills disclosure block. */
      skills: number
      /** ALL tool schemas offered to the model this turn. */
      tools: number
      /** How many tool schemas this turn offered (the count `tools` is built
       *  from). Emitted for every run — typed, live-main, live-worker, team
       *  member — so a run that re-acquired the full catalog is visible here
       *  in the same place as a typed run's count. Optional so older /
       *  lightweight emitters stay valid. */
      toolCount?: number
      /** The MCP-server subset of `tools`. */
      mcp: number
      /** Per-source token cost of the tools offered this turn — lets the owner
       *  see which lazy group or MCP server is consuming the window instead of
       *  one opaque `tools` figure. Keyed by source name (e.g. `builtin`,
       *  `mcp:rea`, `mcp:ws-gmail`, `computer`). Local estimate. Optional so
       *  older/lightweight emitters stay valid. */
      toolSources?: Record<string, number>
      /** The currently-active lazy groups / MCP selectors for this conversation,
       *  mirrored so the meter can say "why is this still here". */
      activeGroups?: string[]
      /** Model context window (tokens), for the % gauge. */
      contextWindow: number
      /** TOTAL-input tokens at which this turn compacts (history trigger + fixed
       *  overhead). The gauge marks this so the user sees WHERE compaction fires
       *  rather than a bar that appears to never fill (it divides by the raw
       *  window, but the usable ceiling is lower). Authoritative from main. */
      compactionThreshold: number
      /** Live history size (tokens, local estimate) after this turn's compaction
       *  seam — the number the hysteresis trigger is measured against. Shown in
       *  the meter hover so a compaction that fires while the provider-reported
       *  % looks low reads as intended (the two estimates can diverge on
       *  code/tool-heavy turns) rather than as a stuck gauge. */
      historyTokens?: number
      /** History-side trigger (tokens): the live history size at which a typed
       *  turn compacts (`compactionThreshold` minus the fixed overhead). */
      historyTrigger?: number
      /** USABLE context capacity (tokens): `window − reserved_output − safety
       *  margin`. The DENOMINATOR the live-context bar fills toward, so 85% on the
       *  gauge means "compaction fires now" (`compactionThreshold` is 85% of this).
       *  Optional so older/lightweight emitters stay valid. */
      usableContext?: number
      /**
       * Session token budget (`limits.sessionTokenBudget`) — the session's
       * cumulative FRESH-input + output spend vs its ceiling, same shape as the
       * other breakdown figures. Absent when the budget is unlimited. The meter
       * reads these to show spent vs budget alongside the live-context bar.
       */
      sessionTokensSpent?: number
      sessionTokenBudget?: number
      sessionBudgetExhausted?: boolean
    }
  // A compaction cycle fired: older turns were folded out of the live window and
  // summarized into the carryover that seeds the ongoing/next session. Emitted
  // once with the deterministic digest, then again when the LLM summary lands.
  // Consumed by a dedicated per-workspace dropdown (useCompactionReport); the
  // chat timeline reducer ignores it.
  | ({ type: 'compaction_report'; taskId: string } & CompactionReport)
  | { type: 'error'; taskId: string; workspace: WorkspaceId; message: string }
  // Reports from a subagent team that joined this RUNNING turn (the orchestrator
  // kept working after it launched the team). Persisted in the transcript as a
  // `team-note` turn; rendered as a team-update block, not as an owner message.
  | { type: 'team_update'; taskId: string; workspace: WorkspaceId; teamId: string; title: string; text: string }
  // Transient, non-fatal status the user should see (e.g. "rate limited —
  // retrying in 10s…"). Surfaced as a subtle timeline row, not an error.
  | { type: 'notice'; taskId: string; workspace: WorkspaceId; text: string; level?: 'info' | 'warn' }
  // The agent's live task checklist (plan). Replaced wholesale each update so
  // the UI can render a to-do list that ticks off as the work progresses.
  | { type: 'todos'; taskId: string; workspace: WorkspaceId; items: TodoItem[] }
  // A voice call the agent placed. Carries the correlation id so the timeline
  // row, the desktop call panel and the log all refer to one call without
  // agreeing on a lookup — and so an unanswered call is visibly still a call
  // rather than a task that quietly went idle.
  | {
      type: 'call'
      taskId: string
      workspace: WorkspaceId
      callId: string
      correlationId: string
      status: CallStatus
    }
  // Terminal reason for a task. The first four values are the original enum;
  // the trailing five are the extended abnormal-stop taxonomy so a specific
  // cause is preserved instead of collapsing every abnormal halt into `error`.
  // This union is APPEND-ONLY — existing consumers that only handle the first
  // four fall through to their default branches unchanged.
  //
  // The narrow `EpisodeOutcome` (src/shared/ipc.ts) stays fixed; the
  // Orchestrator maps the new reasons down when recording an episode so
  // `EpisodeRepository` / episode consumers are untouched:
  //   context_exhausted → 'error'   rate_limited → 'error'
  //   model_error       → 'error'   crashed      → 'error'
  //   tool_failure      → 'error'
  //   end_turn / max_steps / cancelled → unchanged (same value)
  | {
      type: 'done'
      taskId: string
      workspace: WorkspaceId
      reason:
        | 'end_turn'
        | 'cancelled'
        | 'error'
        | 'max_steps'
        | 'context_exhausted'
        | 'rate_limited'
        | 'tool_failure'
        | 'model_error'
        | 'crashed'
    }
  // A past session the owner MIGRATED into this conversation: the handover the
  // model wrote for it (or the deterministic digest, when the model could not
  // write one). It is injected into the working session's CONTEXT and shown in
  // the transcript immediately — the owner must see the handover land without
  // reloading the session.
  | {
      type: 'migrated_session'
      workspace: WorkspaceId
      /** The session the handover was written for. */
      sessionId?: string
      /** A human name for the migrated session. */
      title: string
      /** The handover itself. */
      text: string
      /** Who wrote it: the model, or the deterministic fallback digest. */
      source: 'model' | 'digest'
    }
  | { type: 'session_status'; workspace: WorkspaceId; status: 'idle' | 'running' | 'error'; title?: string; toolCount?: number }
)

export type AgentEventType = AgentEvent['type']

/** One item in the agent's live task checklist (plan). */
export interface TodoItem {
  text: string
  status: 'pending' | 'in_progress' | 'completed'
}

// ── Island (dynamic pill) ────────────────────────────────────────────────────
export type IslandStatus = 'idle' | 'listening' | 'thinking' | 'speaking' | 'acting'
export type IslandMode = 'hidden' | 'compact' | 'persistent'

export interface IslandState {
  status: IslandStatus
  mode: IslandMode
  accent: string
  label?: string
}

// ── Voice ─────────────────────────────────────────────────────────────────
export type VoiceStatus = 'idle' | 'listening' | 'processing' | 'speaking'
export interface VoiceState {
  status: VoiceStatus
  transcript?: string
  /** Main asks the island to open the mic itself (hands-free conversation). */
  autoCapture?: boolean
  /** Continuous hands-free listening (island): the renderer keeps the mic open
   *  and streams one clip per utterance; every utterance is a turn. */
  continuous?: boolean
  /** Background tasks of the live voice session still working (running, waiting
   *  for an answer, or waiting for a shared engine). */
  tasks?: number
  /**
   * A voice turn has been accepted and the agent is working on it, but nothing
   * has been spoken yet.
   *
   * `status` cannot express this in island mode: the mic deliberately stays
   * OPEN while the agent thinks (so the user can interrupt), which means the
   * status stays `listening` for the several seconds between "you stopped
   * talking" and "the first word plays". The island therefore showed
   * "Listening…" while the agent was actually busy — indistinguishable from the
   * utterance having been missed entirely. This flag drives the thinking cue and
   * label, and is cleared the moment the first audio is queued.
   */
  thinking?: boolean
  /** True for the WHOLE hands-free island session (from enterIslandMode until
   *  stop), across every status. The island window uses this to own TTS playback
   *  for the entire session — including the spoken welcome and 'processing'
   *  states — instead of only during continuous listening. Without it the
   *  welcome played on the minimized (suspended) main window → silent. */
  island?: boolean
}

/**
 * What the renderer's voice-activity detector saw on the open mic, sent the moment
 * it happens so the engine knows the owner is TALKING — before any audio has been
 * transcribed. The live runtime uses it to hold a reply that is still being
 * generated (it may be about to be superseded), to stop its own voice when the
 * owner talks over it, and to keep between-turn updates out of the owner's way.
 */
export interface VoiceActivity {
  phase: 'start' | 'end'
  /** `start`: the assistant was audible when the owner started (a barge-in). */
  duringPlayback?: boolean
  /** `end`: a clip was kept and is on its way for transcription. */
  kept?: boolean
}

/** A selectable TTS voice, discovered from an installed engine (not hardcoded). */
export interface VoiceOption {
  id: string
  label: string
  gender?: 'male' | 'female'
  /** Human language label for grouping (e.g. 'American English'). */
  lang?: string
  /** Quality grade when the model publishes one (e.g. 'A', 'B-', 'C'). */
  grade?: string
  /** Whether the voice's data is present locally (else fetched on first use). */
  downloaded?: boolean
  /** False when the voice's language can't synthesize yet (missing G2P pack).
   *  Undefined = available. */
  available?: boolean
  /** When unavailable, a short hint on what to install to enable it. */
  install?: string
}

/**
 * One local TTS engine as reported by runtime discovery. The Settings page is
 * built ENTIRELY from this — engines the machine doesn't have are shown as
 * unavailable, and each engine's voices are enumerated from reality. Adding a
 * new engine is a registry entry, not a UI change.
 */
export interface VoiceEngineInfo {
  id: string
  label: string
  /** True when the engine's runtime is importable in the app's python. */
  available: boolean
  /** Short reason when unavailable (e.g. 'kokoro not installed'). */
  error?: string
  voices: VoiceOption[]
}

/** What a latency measurement is measuring. */
export type BenchKind = 'stt' | 'tts'

export interface BenchRequest {
  kind: BenchKind
  /** STT: a Whisper checkpoint name. TTS: an engine id (kokoro | piper | kittentts). */
  target: string
  /** TTS only — the voice to speak with. */
  voice?: string
  /** Ceiling in percent of the whole machine. Default 20. */
  budgetPct?: number
}

/**
 * One measured candidate.
 *
 * `loadPct` is the number the verdict hangs on: cpu-seconds burned per second
 * of audio, as a percentage of the whole machine. `rtf` (<1 = faster than
 * realtime) is shown for intuition but never decides pass/fail, because a model
 * can be realtime and still saturate the box while it runs.
 */
export interface BenchResult {
  kind: BenchKind
  target: string
  voice?: string
  /** False when the engine could not be run (missing module, bad voice, timeout). */
  ok: boolean
  error?: string
  audioSeconds?: number
  cpuSeconds?: number
  wallSeconds?: number
  rtf?: number
  loadPct?: number
  fits?: boolean
  ncpu?: number
  /** Recognised text (STT) so quality can be judged alongside speed. */
  transcript?: string
}

/**
 * A user-facing notice about the voice pipeline's health. Emitted by the engine
 * when a silent-failure path is taken (KittenTTS unavailable, STT missing) so
 * the UI can render a toast/chip instead of leaving the island "Speaking" with
 * no audio. `hint` is a short remediation string (e.g. run this script).
 */
export interface VoiceNotice {
  level: 'info' | 'warn' | 'error'
  /** Machine-readable reason code (used for dedup + i18n). */
  reason: 'tts-unavailable' | 'stt-unavailable' | 'setup-required' | 'runtime-error' | 'lifecycle'
  message: string
  hint?: string
}

/** One model the remote (cloud) TTS server reports — drives the Settings model picker. */
export interface CloudTtsModel {
  id: string
  label: string
  /** True when the server currently has this model loaded and can synthesize with it. */
  loaded: boolean
  /** Language codes this model speaks (e.g. ['en','hi', …]); shown as chips in Settings. */
  languages: string[]
  /** Load error the server reported for this model, if any. */
  error?: string | null
}

/**
 * Live catalog fetched from the remote Chatterbox TTS server (its `/health` +
 * `/voices`). The Voice settings UI renders the cloud engine's model picker,
 * voice list, and current server-side defaults ENTIRELY from this — nothing is
 * hardcoded, so switching the server's model/params re-renders from what the
 * server actually reports. Returned by the `voice:cloud-probe` IPC.
 */
export interface CloudTtsProbe {
  /** True when the server was reachable and authenticated. */
  ok: boolean
  /** Human reason when `ok` is false (unreachable, auth failed, endpoint empty). */
  error?: string
  /** Whether the server has at least one model loaded and can synthesize right now. */
  ready: boolean
  /** Short human status detail from the server (e.g. 'ready: multilingual-v3'). */
  detail?: string
  models: CloudTtsModel[]
  voices: VoiceOption[]
  /** The server's current default synth params (model/voice/language/exaggeration/cfg_weight/…). */
  defaults?: Record<string, unknown>
  /** Supported language code → display label, for the language picker. */
  languages?: Record<string, string>
}

/**
 * A change the Settings UI pushes to the remote server's runtime defaults (its
 * POST /config) — most importantly switching the active model, which the server
 * LOADS on switch (a bare /synth against an unloaded model 503s). Fields are
 * optional; only the provided ones are sent. Returns a fresh {@link CloudTtsProbe}.
 */
export interface CloudServerConfigPatch {
  model?: string
  voice?: string
  language?: string
  exaggeration?: number
  cfgWeight?: number
}

// ── Inter-agent communication (the agent network) ──────────────────────────
/**
 * A single directed message between two workspace agents. The `assistant` agent
 * (or any workspace agent) can relay a task to a neighbour agent — e.g. ask the
 * `whatsapp` gateway to deliver something to a contact — and this record tracks
 * the whole exchange: who asked whom, when, the intent, and the response. It is
 * emitted on `agent:comm` at each transition and surfaced in the UI so the owner
 * can see the network's traffic (like a subagent trail, but across workspaces).
 */
export type AgentCommStatus = 'sent' | 'responded' | 'timeout' | 'failed' | 'declined'

export interface AgentCommRecord {
  /** Correlation id shared by every transition of one exchange. */
  id: string
  /** The agent that INITIATED the relay. */
  fromWorkspace: WorkspaceId
  /** The agent asked to handle it. */
  toWorkspace: WorkspaceId
  /** For a per-conversation target (e.g. a WhatsApp JID / Telegram chat id). */
  toConversation?: string
  /** What the initiator asked the target to do. */
  intent: string
  /** Human-readable "who this is from & why" injected into the target's turn. */
  provenance?: string
  status: AgentCommStatus
  /** The target agent's reply (on `responded`). */
  response?: string
  /** Failure/timeout detail (on `failed`/`timeout`/`declined`). */
  error?: string
  createdAt: number
  resolvedAt?: number
}

// ── App-wide error contract (fail loud, degrade gracefully) ─────────────────
/** Severity of an {@link AppError} — drives how the UI surfaces it. */
export type AppErrorSeverity = 'info' | 'warning' | 'error' | 'fatal'

/**
 * The single error envelope. Emitted on the `app:error` bus event and forwarded
 * to the renderer. Any subsystem that catches a failure it can't fully recover
 * from reports one of these (via `reportError`) instead of swallowing it — so
 * nothing fails silently. `technicalDetail` is for logs/debugging;
 * `userMessage` is what the UI shows.
 */
export interface AppError {
  /** Stable, machine-readable code (e.g. 'process.uncaught_exception'). */
  code: string
  /** Subsystem that raised it (e.g. 'voice', 'telegram', 'provider', 'process'). */
  source: string
  severity: AppErrorSeverity
  /** Short, human-facing message safe to show in a toast. */
  userMessage: string
  /** Full technical detail (stack/message) for logs — may be omitted from the UI. */
  technicalDetail?: string
  /** Whether the subsystem recovered / will retry automatically. */
  recoverable?: boolean
  /** Optional next step the user can take. */
  suggestedAction?: string
  /**
   * Whether to interrupt the user with a toast. Defaults to `true`.
   *
   * `false` means "loud in the trace, quiet in the UI": the failure is still
   * logged, still counted by the metrics registry and still listed in the
   * diagnostics drawer — it just doesn't raise a notification. This is what
   * makes it safe to report HIGH-FREQUENCY background failures (a knowledge
   * extraction pass, a per-tool-call capture, an episode write). Reporting those
   * with a toast would have made "no silent errors" mean "40 toasts a minute",
   * so they would have stayed silent instead.
   */
  notify?: boolean
  /** When it happened (ms epoch). */
  at: number
}

// ── Diagnostics (Wave 2.7) ──────────────────────────────────────────────────
// Making failures loud is not the same as making them visible: a reported error
// produced one dismissible toast and one line in a log file nobody opens. These
// are the read-only DTOs for the in-process diagnostics registries, so the app
// can answer "what has actually been going wrong?" from inside the UI.

/** One counted key and its total. */
export interface MetricCount {
  key: string
  count: number
}

/** Counters over the failure signals already on the bus, since process start. */
export interface MetricsSnapshot {
  /** When counting began (ms epoch) — every count below is since then. */
  since: number
  /** Reported errors by {@link AppError.code}, descending. */
  errorsByCode: MetricCount[]
  /** Reported errors by {@link AppError.severity}. */
  errorsBySeverity: MetricCount[]
  /** Failed tool calls by tool name, descending. */
  toolFailures: MetricCount[]
  /** Non-healthy channel transitions, keyed `channel:status`. */
  channelDrops: MetricCount[]
  /** Deliberately-discarded rejections by `swallow()` context, descending. */
  swallowed: MetricCount[]
  totals: {
    errors: number
    toolFailures: number
    channelDrops: number
    swallowed: number
  }
}

/** Growth accounting for the live-context ledger's in-memory scopes. */
export interface LedgerAccountingSnapshot {
  /** Scopes held in memory right now. */
  live: number
  /** Least-recently-used evictions since boot. */
  evicted: number
  /** The hard cap on in-memory entries. */
  cap: number
}

/** What the `diagnostics:snapshot` getter returns. */
export interface DiagnosticsSnapshot {
  /** The retained reported errors, newest first (bounded ring). */
  errors: AppError[]
  metrics: MetricsSnapshot
  /** Optional live-context ledger growth accounting (P4-1). Present only when
   *  the caller resolved an orchestrator; absent (undefined) otherwise. */
  ledgerAccounting?: LedgerAccountingSnapshot
}

// ── Control Room: agent-reported issues ─────────────────────────────────────
// The diagnostics ring above captures failures the RUNTIME reports (via
// reportError → app:error). This captures the ones an AGENT reports about
// ITSELF: it attempted an operation it believed it could do, and something
// broke — a distinction the runtime cannot detect (a tool "succeeded" but the
// agent judged the outcome wrong, an integration it expected was missing, a
// capability it was told it had but could not use). The `report_issue` tool
// (every workspace + sub-agents) emits `issue:reported`; the IssueRegistry
// retains a bounded ring, surfaced to the Control Room.

/** Severity an agent assigns to an issue it reports. Mirrors AppError's scale
 *  minus 'fatal' — an agent reporting on its own operation is never reporting a
 *  process-fatal condition (the runtime owns those via reportError). */
export type ReportedIssueSeverity = 'info' | 'warning' | 'error'

/**
 * One issue an agent reported about its own operation via `report_issue`.
 * Deliberately self-describing (who/what/why) so the Control Room can show it
 * without cross-referencing the transcript.
 */
export interface ReportedIssue {
  /** Unique id for this report. */
  id: string
  /** The workspace whose agent reported it. */
  workspace: WorkspaceId
  /** Sub-agent scope suffix (the `__subAgentId`) when a spawned agent reported
   *  it; omitted for a workspace's main agent. */
  scope?: string
  /** What the agent was trying to do when it hit the problem (the capability /
   *  operation), in its own words. */
  operation: string
  /** What went wrong — the agent's plain-language summary. */
  summary: string
  /** Optional deeper detail (error text, what it tried, what it expected). */
  detail?: string
  severity: ReportedIssueSeverity
  /** The task id the reporting turn belonged to, when known — lets the Control
   *  Room correlate an issue back to the run that raised it. */
  taskId?: string
  /** When it was reported (ms epoch). */
  at: number
}

// ── Channel health / tool failure / live activity ───────────────────────────
// These accompany the error contract as the typed payloads for the new
// renderer-facing signals (`channel:health`, `tool:failed`, `activity:changed`).
// They are contract-only here — emitters and consumers are wired in later
// tasks. All three flow over the existing bus/fanout/IPC spine, never a new
// notification mechanism.

/**
 * Live health of one long-lived channel. Emitted on `channel:health` at real
 * transitions so the frontend can show whether Voice/Telegram/WhatsApp are
 * alive, degraded, disconnected, or retrying.
 */
export interface ChannelHealth {
  channel: 'voice' | 'telegram' | 'whatsapp'
  status: 'connected' | 'degraded' | 'disconnected' | 'retrying'
  /** Optional short reason/context for the current status. */
  detail?: string
  /** When the transition happened (ms epoch). */
  at: number
  /**
   * LIVENESS EVIDENCE — what proves this status is still true RIGHT NOW, rather
   * than a stale echo of the last transition hours ago.
   *
   * A `connected` WITHOUT liveness is a claim, not a fact: the registry caches
   * the latest transition per channel, so a socket that died silently keeps
   * reporting `connected` until something notices. Every field here is OPTIONAL
   * and additive (older emitters send none; consumers treat absence as
   * "unproven"), and every value is a timestamp or counter — never a secret.
   * A UI that renders `connected` MUST prefer these readings over the bare
   * status: `connected` + fresh heartbeat = HEALTHY; `connected` + stale or
   * absent heartbeat = SUSPECT (show degraded, not green).
   */
  liveness?: ChannelLiveness
}

/**
 * One channel's proof-of-life at the moment its health transition was emitted.
 *
 *   • `lastHeartbeatAt` — last PROVEN round-trip (a answered ping/pong, a
 *     successful poll probe, a socket event). Heartbeat proves the TRANSPORT.
 *   • `lastMediaAt` — last time real traffic flowed (audio frame, inbound
 *     message, poll payload). Media proves the CHANNEL, not just the socket:
 *     a connection that answers pings but carries nothing for hours is alive
 *     but idle, and the UI may say so.
 *   • `reconnects` — reconnect/re-poll cycles this process. A climbing count
 *     is the supervision signal that the link is flapping even while the
 *     current status reads `connected`.
 *   • `supervised` — a monitor loop is actively watching this channel (the
 *     Telegram 60s health tick, the gateway ping/pong sweep). Absent/false
 *     means NOBODY will notice if it dies silently.
 */
export interface ChannelLiveness {
  lastHeartbeatAt?: number
  lastMediaAt?: number
  reconnects?: number
  supervised?: boolean
}

/** How old a heartbeat may be before a `connected` stops reading as HEALTHY. */
export const HEARTBEAT_FRESH_MS = 5 * 60_000

/**
 * Rendering verdict for one channel-health snapshot: is this channel proven
 * HEALTHY, merely CLAIMED-connected (SUSPECT — the sticky-CONNECTED case), or
 * plainly down?
 *
 *   • non-`connected` statuses pass through as-is (the emitter already told
 *     the truth: degraded/disconnected/retrying need no proof);
 *   • `connected` + heartbeat within {@link HEARTBEAT_FRESH_MS} → `healthy`;
 *   • `connected` + older/absent heartbeat → `suspect`: the transport MIGHT
 *     be alive, but nothing has proven it recently — the UI must surface the
 *     doubt (a liveness note), NEVER a bare green dot.
 *
 * Pure (takes `nowMs` for tests). Lives here — not in main — so the renderer
 * derives the SAME verdict from the SAME rule as the main-process diagnostics.
 */
export type LivenessVerdict = 'healthy' | 'suspect' | 'down'
export function livenessVerdict(health: ChannelHealth, nowMs = Date.now()): LivenessVerdict {
  if (health.status !== 'connected') return 'down'
  const beat = health.liveness?.lastHeartbeatAt ?? 0
  const media = health.liveness?.lastMediaAt ?? 0
  const latestProof = Math.max(beat, media)
  if (latestProof > 0 && nowMs - latestProof <= HEARTBEAT_FRESH_MS) return 'healthy'
  return 'suspect'
}

/**
 * Whether a channel's supervision loop is known to be watching it (the
 * `supervised` liveness flag). Absent/false means NOBODY will notice a silent
 * death — a `connected` from an unsupervised channel is always `suspect`,
 * however fresh its last heartbeat.
 */
export function isSupervised(health: ChannelHealth): boolean {
  return health.liveness?.supervised === true
}

/**
 * A distinct, surfaceable tool failure. Emitted on `tool:failed` in ADDITION to
 * the inline `tool_result { isError }` timeline row, so a tool failure can be
 * surfaced globally (toast/indicator) rather than looking like a success.
 */
export interface ToolFailure {
  taskId: string
  workspace: WorkspaceId
  toolId: string
  name: string
  message: string
  /** When it failed (ms epoch). */
  at: number
}

/**
 * A snapshot of what is live per workspace/channel — which session is active
 * and what it is currently doing. Served via `getActivitySnapshot()` and pushed
 * on `activity:changed`, so the frontend can bind a live "what's happening" view
 * without waiting for the next event.
 */
export interface ActivitySnapshot {
  workspace: WorkspaceId
  sessionId?: string
  status: 'idle' | 'running' | 'error'
  title?: string
  /** Human-readable current activity (e.g. "Reading SettingsPage.tsx"). */
  activity?: string
  /** The channel driving this workspace's session, when applicable. */
  channel?: ChannelHealth['channel']
  /** When the snapshot was last updated (ms epoch). */
  updatedAt: number
}

// ── Platforms (session grouping) ────────────────────────────────────────────
export type PlatformId = 'desktop' | 'code_editor' | 'telegram'

/** Signals the renderer to enter/exit an agent-control layout (e.g. the split
 *  browser pane or the whiteboard render pane). */
export interface AgentControl {
  surface: 'browser' | 'files' | 'whiteboard'
  active: boolean
  taskId: string
  workspace: WorkspaceId
  prompt?: string
}

/** How the in-app file viewer should render an opened file. */
export type FileViewKind = 'pdf' | 'image' | 'html' | 'docx' | 'markdown' | 'text' | 'audio' | 'video' | 'code' | 'other'

/**
 * A file the agent opened in the right-side viewer pane (surface:'files'). The
 * payload carries whatever the viewer needs to render inline WITHOUT filesystem
 * access: a data URL (pdf/image/html), pre-rendered HTML (docx), or raw text
 * (markdown/text). Exactly one of dataUrl/html/text is set per kind.
 */
export interface OpenFile {
  path: string
  name: string
  kind: FileViewKind
  workspace: WorkspaceId
  dataUrl?: string
  html?: string
  text?: string
  bytes?: number
}

export interface ContactProfile {
  scope: string
  name?: string
  callThem?: string
  relation?: string
  notes?: string
  firstSeenAt?: number
  updatedAt?: number
}

export interface WhatsAppContactLearning {
  jid: string
  profile?: { name?: string; callThem?: string; relation?: string; notes?: string; updatedAt?: number }
  notes: Array<{ id: string; label?: string; text: string; createdAt: number }>
  /** Memory-book TOC for the selected contact. Empty when the proxy has no
   *  scoped books for this chat yet (the most common starting state). */
  books: Array<{
    title: string
    kind: string
    entryCount: number
    chapterCount?: number
    chapters: Array<{ title: string; entryCount: number }>
  }>
  /** Agent-proposed profile writes awaiting the owner's accept/reject. */
  staged: Array<{ id: string; patch: Record<string, unknown>; provenance: string; stagedAt: number }>
  /** ISO timestamp (ms, 0 when none) of the newest captured fact. */
  lastLearned?: number
}

// ── WhatsApp workspace ──────────────────────────────────────────────────────
export type WhatsAppStatus =
  | 'disconnected'
  | 'connecting'
  | 'qr'
  | 'connected'
  | 'logged_out'

/** A contact bucket per the workspace spec. */
export type WhatsAppContactStatus = 'engaged' | 'known_unchatted' | 'external_only'

/** A WhatsApp thread is either a 1:1 contact (`dm`) or a `group`. */
export type WhatsAppThreadKind = 'dm' | 'group'

export interface WhatsAppContact {
  jid: string
  name: string
  status: WhatsAppContactStatus
  lastActiveAt?: number
  paused?: boolean
  /** Corrupted-session hold: auto-reply is suspended for this contact after
   *  repeated consecutive turn failures poisoned its context. Additive +
   *  nullable — old persisted rows load as not-quarantined (defaults false). */
  quarantined?: boolean
  unread?: number
  /** E.164 phone (without +) when the JID is a real phone number. */
  phone?: string
  /** Country derived from the phone's calling code. */
  country?: string
  /** Flag emoji for the country. */
  flag?: string
  /** Whether this thread is a 1:1 contact or a group. Additive — old rows load
   *  as 'dm'. Groups are only auto-answered when the agent is @-tagged. */
  kind?: WhatsAppThreadKind
  /** The contact's LID (`@lid`) form when known, so a LID-addressed message and
   *  the phone-addressed contact collapse to ONE identity/session. */
  lid?: string
  /** Human-facing identifier resolved by the bridge: `+<number>` for a phone,
   *  the group subject for a group, or a neutral label for a LID — so the UI
   *  never renders a LID/group id as a fake `+number` (the wrong-country bug). */
  display?: string
  /** Number of participants (groups only). */
  participantCount?: number
  /** Group roster as JSON `{"subject":"…","count":N,"participants":[{jid,user,name,isAdmin}]}`
   *  — the shape the Go bridge's GET /api/group returns. Persisted at refreshGroupInfo
   *  so a restart re-resolves member JIDs (and the proxy's member cards) without a probe.
   *  Not surfaced to the agent directly — the bridge reads it for speaker attribution. */
  rosterJson?: string
}

export interface WhatsAppState {
  status: WhatsAppStatus
  /** PNG data-URL of the pairing QR (only while status === 'qr'). */
  qr?: string
  /** The linked account, once connected. */
  me?: { jid: string; name: string }
  autoReply: boolean
  contactCount: number
  /**
   * Transport health beyond `status`: `healthy` only when the supervised
   * heartbeat is fresh AND the bridge reports its socket connected. `unproven`
   * = connected per the last transition but no heartbeat-capable bridge yet.
   */
  health?: 'healthy' | 'degraded' | 'reconnecting' | 'stalled' | 'offline' | 'auth_required' | 'unproven'
  /** Why the transport is degraded right now (human-readable). */
  healthDetail?: string
  /** Last heartbeat from the bridge process (epoch ms). */
  lastHeartbeatAt?: number
}

/** A single live message in a WhatsApp conversation (for the inspector). */
/** Attachment kind carried by a WhatsApp message, when it has one. */
export type WhatsAppMediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker'

export interface WhatsAppMessage {
  jid: string
  direction: 'inbound' | 'outbound'
  text: string
  createdAt: number
  /** WhatsApp message id. Present for rows read from the bridge's synced store;
   *  it is the handle used to fetch this message's media on demand. */
  waId?: string
  /** Attachment kind when this message carries media, so the UI can render the
   *  image/video/audio inline (or offer a document download) instead of showing
   *  a bare `[image]` / `[pdf]` text label. Undefined for plain-text messages. */
  media?: WhatsAppMediaKind
  /** Original filename for a document/media attachment, when the sender set one. */
  mediaFilename?: string
  /** An outbound message the Codexa AGENT sent on the owner's behalf (as opposed
   *  to one the owner typed himself). WhatsApp marks both "from me", so the UI
   *  needs this to show which is which. */
  byAgent?: boolean
  /** Who produced this message, resolved at write time. `undefined` on rows
   *  written before WhatsApp-proxy attribution (rendered as `unknown`). */
  authorKind?: 'contact' | 'owner' | 'agent' | 'unknown'
  /** Sender JID when the sender is not the local account (group members, DMs). */
  senderJid?: string
  /** Display name captured when the message was written. */
  senderName?: string
  /**
   * The message this one quotes (a swipe-right reply), when the bridge
   * carried a quote reference for it. Persisted: the Go bridge stores the
   * quote with the message (`messages.quoted_id/quoted_text/quoted_sender`)
   * and the local `whatsapp_messages` table mirrors it, so a reloaded thread
   * shows the quote above the reply after a restart. ABSENT on older rows
   * and on messages that are not replies. The renderer renders the quote
   * block ONLY when this is present — it never invents a quote (Item 8).
   * `sender` is the quoted message's sender JID (the durable key — the
   * bridge re-resolves `senderName` from it at read time, so a renamed
   * contact does not fossilise the old name into history).
   */
  quoted?: { id: string; text?: string; senderName?: string; sender?: string }
  /**
   * Reactions on this message (emoji + how many of each), when the bridge
   * carried them. Persisted: the Go bridge stores one row per (message,
   * reacting sender) in its `reactions` table and the local
   * `whatsapp_reactions` table mirrors it, so chips survive a restart.
   * ABSENT means "no reactions known", not "zero". The renderer renders
   * chips ONLY for reactions present here (Item 8).
   */
  reactions?: Array<{ emoji: string; count: number }>
}

/** A decrypted, downloaded WhatsApp attachment returned to the renderer for
 *  inline display. `dataUrl` is a `data:<mime>;base64,…` payload the UI can drop
 *  straight into an `<img>` / `<video>` / `<audio>` / download anchor. */
export interface WhatsAppMediaBlob {
  kind: WhatsAppMediaKind
  mime: string
  dataUrl: string
  name?: string
}

/**
 * An inbound WhatsApp turn that crashed or timed out before producing a reply,
 * captured in the durable dead-letter store IN ADDITION to the Phase-1 apology
 * so no inbound message is ever silently lost (§2.12 / Property 11). `attempts`
 * is a bounded processing/retry counter carried on the record so a later retry
 * can be capped — the store is the recovery surface, not an auto-redelivery loop.
 */
export interface WhatsAppDeadLetter {
  jid: string
  /** The original inbound message text that failed to be processed. */
  text: string
  /** Why the turn failed (crash message / 'turn timed out'). */
  reason: string
  /** Processing attempts made so far (1 on first capture). */
  attempts: number
  createdAt: number
}

// ── Knowledge graph (seed enums) ────────────────────────────────────────────
/**
 * Seed set of node types for the cross-session knowledge graph. `type` is stored
 * as open TEXT in SQLite so new kinds can appear without a migration; this list
 * mirrors the seed set the UI colors/filters by. See KNOWLEDGE-GRAPH-PLAN §3.1.
 */
export const KG_NODE_TYPES = [
  'person',
  'project',
  'file',
  'topic',
  'decision',
  'fact',
  'organization',
  'tool',
  'url',
  'event',
  // Work + outcome types (episodic enrichment): a `task` is one completed agent
  // run, `error` a failure it hit, `outcome` the terminal reason. These let the
  // graph capture what the agent DID and how it went, linked across workspaces.
  'task',
  'error',
  'outcome',
  // Software-architecture types (target schema, KNOWLEDGE_FABRIC). Open TEXT, so
  // these need no migration — they document the entity vocabulary the retriever
  // and the knowledge_* tools can filter/return, and give the UI stable colours.
  // Populated opportunistically today (a `solution` from a resolved error, a
  // `service`/`technology` surfaced from files/tools) and fully by a future
  // LLM extractor; unpopulated kinds simply return no hits (an honest miss).
  'service', //   a runnable component/service in the codebase
  'code_symbol', // a function/class/module symbol
  'technology', // a language, framework, library or platform
  'mcp_server', // a connected MCP server providing tools
  'agent', //     an agent/subagent identity
  'solution', //  a fix that resolved an error
  'conversation', // a chat thread/session as a first-class entity
  'workspace' //  an owner surface (assistant/code/telegram/whatsapp)
] as const
export type KgNodeType = (typeof KG_NODE_TYPES)[number]

/** Seed set of directed relation types. Open TEXT in storage. See §3.2. */
export const KG_EDGE_TYPES = [
  'RELATED_TO',
  'MENTIONS',
  'DISCUSSED_IN',
  'WORKS_ON',
  'PART_OF',
  'TOUCHED',
  'VISITED',
  'DECIDED',
  'PREFERS',
  'ABOUT',
  'OCCURRED_IN',
  'SAME_AS',
  // Work + outcome relations: a task PRODUCED an outcome, FAILED_WITH an error,
  // an error was CAUSED by a tool, a failed task was RESOLVED_BY a later one,
  // and tasks chain NEXT in time.
  'PRODUCED',
  'FAILED_WITH',
  'RESOLVED_BY',
  'CAUSED',
  'NEXT',
  // task → tool it USED (the task is the hub tying tool usage to the work).
  'USED',
  // Owner → topic the owner keeps returning to (learned interest).
  'INTERESTED_IN',
  // Software-architecture relations (target schema, KNOWLEDGE_FABRIC). Open TEXT,
  // no migration. `CONTAINS` is the inverse of `PART_OF` (a workspace contains a
  // conversation, a project contains a file); the rest capture how components,
  // technologies and fixes relate so a traversal can answer "what depends on X"
  // and "how was this error fixed".
  'DEPENDS_ON', //  service → service / project → technology
  'IMPLEMENTS', //  file/code_symbol → service
  'FIXED_BY', //    error → solution
  'PROVIDES', //    mcp_server → tool
  'EXPERIENCED', // agent → error
  'CHANGED', //     solution → file
  'CONTAINS' //     workspace → conversation / project → file (inverse of PART_OF)
] as const
export type KgEdgeType = (typeof KG_EDGE_TYPES)[number]

/**
 * A simple, provider-agnostic diagram spec the agent hands to the
 * `whiteboard_draw` tool. The renderer turns each node into an editable tldraw
 * geo shape and each edge into a connecting arrow ON THE SAME board the user
 * edits by hand — so the agent's generated diagram and the manual canvas are
 * ONE surface (no separate artifact pane, no MCP server). Coordinates are
 * optional; nodes without them are auto-laid-out in a grid by the renderer.
 */
export interface WhiteboardDrawNode {
  /** Logical id edges reference (NOT the tldraw shape id, which the renderer assigns). */
  id: string
  /** Label text shown inside the shape. */
  text: string
  /** geo kind: rectangle (default) | ellipse | diamond | triangle | hexagon | cloud | star | oval | rhombus. */
  shape?: string
  /** tldraw color name (blue default): black|grey|violet|light-violet|blue|light-blue|yellow|orange|green|light-green|light-red|red|white. */
  color?: string
  x?: number
  y?: number
  w?: number
  h?: number
}

/** A directed connector between two {@link WhiteboardDrawNode}s (by logical id). */
export interface WhiteboardDrawEdge {
  from: string
  to: string
  /** Optional label rendered on the connector. */
  text?: string
}

/** The full diagram the agent asks `whiteboard_draw` to render on the board. */
export interface WhiteboardDrawSpec {
  title?: string
  /** 'append' (default) adds to the current board; 'replace' clears it first. */
  mode?: 'append' | 'replace'
  nodes: WhiteboardDrawNode[]
  edges?: WhiteboardDrawEdge[]
}

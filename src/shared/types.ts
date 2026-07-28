/**
 * Core domain types shared across main / preload / renderer. This is part of
 * the frozen contract — every domain builds against these shapes. Extend with
 * care; changing a shape here ripples through every layer.
 */

// ── Workspaces ────────────────────────────────────────────────────────────
// `studio` is the autonomous Content Studio workspace (timeline-based video
// production). It is a first-class owner workspace alongside assistant/code.
export type WorkspaceId = 'assistant' | 'code' | 'studio' | 'telegram' | 'whatsapp'

export const WORKSPACE_IDS: readonly WorkspaceId[] = ['assistant', 'code', 'studio', 'telegram', 'whatsapp']

export function isWorkspaceId(v: unknown): v is WorkspaceId {
  return typeof v === 'string' && (WORKSPACE_IDS as readonly string[]).includes(v)
}

/** Session ids look like `ws:<workspace>-<uuid>`. */
export function makeSessionId(workspace: WorkspaceId, uuid: string): string {
  return `ws:${workspace}-${uuid}`
}

export function parseSessionWorkspace(sessionId: string): WorkspaceId {
  const m = /^ws:([a-z]+)-/.exec(sessionId)
  return m && isWorkspaceId(m[1]) ? m[1] : 'assistant'
}

export function sessionBelongsToWorkspace(sessionId: string, workspace: WorkspaceId): boolean {
  return parseSessionWorkspace(sessionId) === workspace
}

// ── Chat roles / messages ───────────────────────────────────────────────────
export type ChatRole = 'user' | 'assistant' | 'system'

/** A tool the assistant decided to call (Anthropic `tool_use` block). */
export interface ToolUseBlock {
  id: string
  name: string
  input: Record<string, unknown>
}

/** The result of a tool call, paired back by `toolUseId` (Anthropic `tool_result`). */
export interface ToolResultPayload {
  toolUseId: string
  content: string
  isError?: boolean
  /** Screenshots / captured frames returned by the tool (vision models). */
  images?: string[]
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

/** Live state of the embedded, agent-controlled browser. */
export interface BrowserState {
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
}

/**
 * A single input action the agent just performed on the embedded browser, so
 * the renderer can render live "the agent is doing something" visuals (a ripple
 * at a click point, a directional scroll cue, a border glow). Coordinates are
 * normalized [0,1] against the viewport — absent for `type`/`key`, which have no
 * position. Purely presentational: the actual input already happened in-process.
 */
export interface BrowserAction {
  kind: 'click' | 'scroll' | 'type' | 'key'
  /** Normalized [0,1] X within the viewport (click/scroll only). */
  x?: number
  /** Normalized [0,1] Y within the viewport (click/scroll only). */
  y?: number
  /** Scroll direction cue: +1 = down, -1 = up (scroll only). */
  dir?: number
}

// ── Agent event stream (main → renderer, multiplexed over `agent:event`) ────
/** Kind of a live agent artifact rendered Canvas-style in the render dock. */
export type ArtifactKind = 'markdown' | 'html' | 'svg' | 'mermaid' | 'code'

export type AgentEvent =
  // `hidden` marks an internally-generated turn (e.g. the island's spoken
  // welcome cue) that must never appear in a visible chat timeline — it still
  // flows over the SAME bus so VoiceEngine/SessionService see it as before,
  // but the renderer's timeline reducer (useAgentStream) skips rendering any
  // task whose `started` event carried this flag.
  | { type: 'started'; taskId: string; workspace: WorkspaceId; title: string; hidden?: boolean }
  | { type: 'thought'; taskId: string; workspace: WorkspaceId; text: string }
  | { type: 'text_delta'; taskId: string; workspace: WorkspaceId; text: string }
  | { type: 'tool_call'; taskId: string; workspace: WorkspaceId; toolId: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; taskId: string; workspace: WorkspaceId; toolId: string; result: string; isError?: boolean; images?: string[] }
  | { type: 'diff'; taskId: string; workspace: WorkspaceId; toolId: string; path: string; added: number; removed: number }
  | { type: 'frame'; taskId: string; workspace: WorkspaceId; image: string; source: 'desktop' | 'browser' }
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
    }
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
      /** The MCP-server subset of `tools`. */
      mcp: number
      /** Model context window (tokens), for the % gauge. */
      contextWindow: number
    }
  | { type: 'error'; taskId: string; workspace: WorkspaceId; message: string }
  // Transient, non-fatal status the user should see (e.g. "rate limited —
  // retrying in 10s…"). Surfaced as a subtle timeline row, not an error.
  | { type: 'notice'; taskId: string; workspace: WorkspaceId; text: string; level?: 'info' | 'warn' }
  // The agent's live task checklist (plan). Replaced wholesale each update so
  // the UI can render a to-do list that ticks off as the work progresses.
  | { type: 'todos'; taskId: string; workspace: WorkspaceId; items: TodoItem[] }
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
  | { type: 'session_status'; workspace: WorkspaceId; status: 'idle' | 'running' | 'error'; title?: string; toolCount?: number }
  // Progress of a subagent spawned by the parent orchestrator (assistant/code
  // only). Multiplexed on the same stream, keyed by `subAgentId`, so the UI can
  // render each subagent's live work as its own row/window under the parent task.
  | {
      type: 'subagent'
      taskId: string
      workspace: WorkspaceId
      subAgentId: string
      role: string
      title: string
      status: SubAgentStatus
      /** Human-readable current activity (e.g. "Reading SettingsPage.tsx"). */
      detail?: string
      /** The tool the subagent is currently running, when applicable. */
      toolName?: string
      /** Populated on `blocked`/`failed`: what went wrong. */
      error?: string
    }

export type AgentEventType = AgentEvent['type']

/** Lifecycle status of a spawned subagent (parent-orchestrated work unit). */
export type SubAgentStatus = 'spawned' | 'working' | 'blocked' | 'completed' | 'failed'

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
  /** Main asks the island to open the mic itself (follow-up / conversation mode). */
  autoCapture?: boolean
  /** True while we're in a hands-free follow-up window (no wake word needed). */
  followUp?: boolean
  /** Continuous wake-word queue mode (island): the renderer keeps the mic open
   *  and streams utterance segments; the engine queues them silently and only
   *  answers when the wake word is heard. */
  continuous?: boolean
  /** How many overheard utterances are buffered in the pending wake-word queue. */
  queued?: number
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

/** What the `diagnostics:snapshot` getter returns. */
export interface DiagnosticsSnapshot {
  /** The retained reported errors, newest first (bounded ring). */
  errors: AppError[]
  metrics: MetricsSnapshot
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

/** Signals the renderer to enter/exit an agent-control layout (split browser
 *  pane, or minimized desktop-control mode on the island). */
export interface AgentControl {
  surface: 'browser' | 'desktop' | 'files' | 'whiteboard'
  active: boolean
  taskId: string
  workspace: WorkspaceId
  prompt?: string
  /** For surface:'desktop' — which engine is driving: 'background' (cua-driver,
   *  no focus steal) or 'foreground' (xdotool, visible takeover). Drives the
   *  on-screen overlay (cursor glide is foreground-only) + the live-tracks UI. */
  mode?: 'background' | 'foreground'
}

/** How the in-app file viewer should render an opened file. */
export type FileViewKind = 'pdf' | 'image' | 'html' | 'docx' | 'markdown' | 'text' | 'audio' | 'video' | 'other'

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
}

export interface WhatsAppState {
  status: WhatsAppStatus
  /** PNG data-URL of the pairing QR (only while status === 'qr'). */
  qr?: string
  /** The linked account, once connected. */
  me?: { jid: string; name: string }
  autoReply: boolean
  contactCount: number
}

/** A single live message in a WhatsApp conversation (for the inspector). */
export interface WhatsAppMessage {
  jid: string
  direction: 'inbound' | 'outbound'
  text: string
  createdAt: number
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
  'outcome'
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
  'INTERESTED_IN'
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

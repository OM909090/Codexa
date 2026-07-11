/**
 * Core domain types shared across main / preload / renderer. This is part of
 * the frozen contract — every domain builds against these shapes. Extend with
 * care; changing a shape here ripples through every layer.
 */

// ── Workspaces ────────────────────────────────────────────────────────────
export type WorkspaceId = 'assistant' | 'code' | 'telegram' | 'whatsapp'

export const WORKSPACE_IDS: readonly WorkspaceId[] = ['assistant', 'code', 'telegram', 'whatsapp']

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

// ── Agent event stream (main → renderer, multiplexed over `agent:event`) ────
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
  | { type: 'usage'; taskId: string; workspace: WorkspaceId; inputTokens: number; outputTokens: number; costUsd?: number }
  | { type: 'error'; taskId: string; workspace: WorkspaceId; message: string }
  // Transient, non-fatal status the user should see (e.g. "rate limited —
  // retrying in 10s…"). Surfaced as a subtle timeline row, not an error.
  | { type: 'notice'; taskId: string; workspace: WorkspaceId; text: string; level?: 'info' | 'warn' }
  // The agent's live task checklist (plan). Replaced wholesale each update so
  // the UI can render a to-do list that ticks off as the work progresses.
  | { type: 'todos'; taskId: string; workspace: WorkspaceId; items: TodoItem[] }
  | { type: 'done'; taskId: string; workspace: WorkspaceId; reason: 'end_turn' | 'cancelled' | 'error' | 'max_steps' }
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
  reason: 'tts-unavailable' | 'stt-unavailable' | 'setup-required' | 'runtime-error'
  message: string
  hint?: string
}

// ── Platforms (session grouping) ────────────────────────────────────────────
export type PlatformId = 'desktop' | 'code_editor' | 'telegram'

/** Signals the renderer to enter/exit an agent-control layout (split browser
 *  pane, or minimized desktop-control mode on the island). */
export interface AgentControl {
  surface: 'browser' | 'desktop'
  active: boolean
  taskId: string
  workspace: WorkspaceId
  prompt?: string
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

export interface WhatsAppContact {
  jid: string
  name: string
  status: WhatsAppContactStatus
  lastActiveAt?: number
  paused?: boolean
  unread?: number
  /** E.164 phone (without +) when the JID is a real phone number. */
  phone?: string
  /** Country derived from the phone's calling code. */
  country?: string
  /** Flag emoji for the country. */
  flag?: string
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

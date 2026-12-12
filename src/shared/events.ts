import type {
  ActivitySnapshot,
  AgentCommRecord,
  AgentControl,
  AgentEvent,
  AppError,
  BrowserFrame,
  ChannelHealth,
  IslandState,
  OpenFile,
  ReportedIssue,
  ToolFailure,
  VoiceNotice,
  VoiceState,
  WhatsAppContact,
  WhatsAppMessage,
  WhatsAppState,
  WorkspaceId
} from './types'
import type { Settings } from './settings'
import type {
  AskRequest,
  BackgroundCommandView,
  Episode,
  SessionMessage,
  ToolApprovalRequest,
  UpdateInfo
} from './ipc'
import type { CallStatus } from './callModel'
import type { GitChangedEvent } from './gitTypes'
import type { TeamSummary } from './team'

/**
 * The internal main-process event bus contract. Services emit these; the
 * RendererFanout subscribes and forwards the renderer-facing ones over IPC.
 * This is the frozen pub/sub spine — every domain depends on this map.
 */
export interface BusEvents {
  'agent:event': (event: AgentEvent) => void
  'agent:control': (control: AgentControl) => void
  'island:state': (state: IslandState) => void
  'voice:state': (state: VoiceState) => void
  /**
   * Synthesized TTS audio (data:audio/wav;base64,…) for the renderer to play,
   * plus the silence to leave AFTER it in ms.
   *
   * The gap is per-clip because it is the emotion's, not the session's: a
   * measured warning wants ~220 ms of space after it and an excited line wants
   * ~60 ms. Only the synthesizing side knows which was produced, and only the
   * renderer's scheduler can apply it, so it rides along with the audio.
   */
  'voice:audio': (dataUrl: string, gapMs?: number) => void
  'voice:transcript': (text: string) => void
  /**
   * A voice call changed state.
   *
   * Carries the correlation id as well as the status so the desktop, the mobile
   * client and the agent runtime can all talk about the same call without
   * agreeing on a database lookup, and so one log line can be traced end to end.
   */
  'call:state': (change: {
    callId: string
    correlationId: string
    status: CallStatus
    event: string
  }) => void
  /**
   * A voice call reached a terminal state. Carries the originating task (when
   * the call was agent-initiated) plus the owner's EXPLICIT decisions — and
   * only those. The backend delivers this to the originating task's session so
   * the agent continues with the answer; an empty `decisions` array means "no
   * answer to act on", never implicit approval.
   */
  'call:completed': (completion: {
    callId: string
    correlationId: string
    workspace: WorkspaceId
    taskId: string | null
    status: CallStatus
    endReason: string | null
    decisions: string[]
  }) => void
  /** Barge-in: hard-clear the TTS pipeline + renderer audio queue immediately. */
  'voice:flush': () => void
  /**
   * User-facing notice about the voice pipeline (e.g. KittenTTS unavailable →
   * we're falling back to Web Speech). Emitted by the engine so the renderer
   * can surface a toast/chip instead of the island silently pretending to
   * speak. Deliberately separate from `voice:transcript` so it isn't confused
   * with an ASR result.
   */
  'voice:notice': (notice: VoiceNotice) => void
  /**
   * The live voice runtime SPOKE a between-turn update (a background task's
   * news) in a conversation. It is also recorded in that conversation's
   * transcript as an assistant message; this event is for live display.
   */
  'live:narration': (event: { conversationKey: string; workspace: WorkspaceId; sessionId?: string; text: string; at: number }) => void
  'settings:changed': (settings: Settings) => void
  /**
   * The unified error contract. Any subsystem that hits a failure it can't
   * silently and fully recover from emits one of these (via `reportError`); the
   * RendererFanout forwards it and the renderer surfaces it as a toast. This is
   * the "fail loud" spine — no subsystem may swallow an error without one.
   */
  'app:error': (err: AppError) => void
  /**
   * An AGENT reported an issue about its OWN operation via the `report_issue`
   * tool — it tried something it believed it could do and it broke, in a way the
   * runtime's own error reporting cannot detect. Distinct from `app:error`
   * (runtime failures): this is the agent's self-report. The IssueRegistry
   * retains a bounded ring; the RendererFanout forwards it so the Control Room
   * re-pulls live. See {@link import('./types').ReportedIssue}.
   */
  'issue:reported': (issue: ReportedIssue) => void
  'workspace:active-changed': (workspace: WorkspaceId) => void
  'mcp:tools-changed': () => void
  'browser:frame': (frame: BrowserFrame) => void
  'tool:approval-request': (req: ToolApprovalRequest) => void
  /**
   * A pending approval was resolved WITHOUT a user response — its task was
   * cancelled, or a duplicate request for the same tool call superseded it.
   * The renderer uses this to auto-dismiss the now-stale modal instead of
   * leaving it stuck on screen forever (an "orphaned" prompt whose answer the
   * user submits into the void).
   */
  'tool:approval-resolved': (taskId: string, toolId: string) => void
  /**
   * The agent raised an interactive question batch (`ask_questions` tool). The
   * RendererFanout forwards it so the UI shows a form; the owner's answers return
   * via the `ask:respond` IPC. See {@link import('./ipc').AskRequest}.
   */
  'ask:request': (req: AskRequest) => void
  /**
   * A pending ask was resolved WITHOUT a submitted answer — auto-picked to the
   * recommended options on timeout, or its task was cancelled. The renderer uses
   * it to dismiss the now-stale form.
   */
  'ask:resolved': (id: string) => void
  'terminal:data': (payload: { id: string; data: string }) => void
  'dep:check-result': (payload: { missing: string[]; present: string[] }) => void
  /** An update-availability check found a newer version on the web feed. The
   *  RendererFanout forwards it so the UI can show an "update available" banner. */
  'update:available': (info: UpdateInfo) => void
  'session:created': (sessionId: string) => void
  /**
   * A SUBAGENT's nested session was created under `parentSessionId`.
   *
   * Deliberately NOT `session:created`. That event means "the user started a new
   * conversation", and ChatService reacts by rebinding the workspace's active
   * session and WIPING its live memory window plus its todo plan. A master agent
   * launching a helper must not detonate its own context, so subagent sessions
   * are announced here and the destructive adopt path never sees them.
   */
  'session:childCreated': (sessionId: string, parentSessionId: string) => void
  /**
   * A session transcript arrived. `reason: 'revert'` marks an explicit
   * truncation: the renderer must REPLACE its live timeline with this prefix
   * instead of merging the old live cache back in (which would resurrect the
   * just-reverted prompt on screen).
   */
  'session:history': (
    sessionId: string,
    messages: SessionMessage[],
    reason?: 'revert'
  ) => void
  /**
   * A session was permanently deleted (transcript removed). ChatService listens
   * to drop any in-memory conversation→session cache entry that still points at
   * the now-gone session id — otherwise the NEXT turn for that conversation
   * would bind a conversation to a deleted session row and hit a
   * `FOREIGN KEY constraint failed` (conversation_sessions → sessions), which is
   * exactly what silently broke the Telegram/WhatsApp bridges after a delete.
   */
  'session:deleted': (sessionId: string) => void
  'whatsapp:state': (state: WhatsAppState) => void
  'whatsapp:contacts': (contacts: WhatsAppContact[]) => void
  'whatsapp:message': (message: WhatsAppMessage) => void
  /** A gateway relay actually DELIVERED a message to a resolved contact JID —
   *  lets the agent-comm layer pin the recipient so their later reply can be
   *  reported back to the workspace agent that asked (the async round-trip). */
  'whatsapp:relay-sent': (p: { taskId: string; jid: string }) => void
  /** An owner-side contact wipe erased a contact's notes + profile file — the
   *  renderer invalidates its dossier cache so a stale snapshot never
   *  resurfaces after a "forget". */
  'whatsapp:contact-forgotten': (p: { jid: string }) => void
  /** The WhatsApp master–worker state changed (worker, task, relay, instruction
   *  or timeline). Payload is a hint only — the renderer re-pulls the snapshot. */
  'whatsapp:master': (p: { at: number; kind: string; workerJid?: string; relayId?: string }) => void
  /** Telegram equivalents: a relay delivered to a chat (`jid` = the chat id as a
   *  string), and an inbound message arrived from a chat — together they drive
   *  the Telegram relay reply round-trip (symmetric with WhatsApp). */
  'telegram:relay-sent': (p: { taskId: string; jid: string }) => void
  'telegram:inbound': (p: { chatId: string; text: string }) => void
  /** The knowledge graph changed (extraction/reindex ran) → renderer refresh. */
  'knowledge:changed': () => void
  /**
   * An agent task finished and was recorded as an episode. Internal only (not
   * forwarded to the renderer) — the knowledge domain listens to enrich the
   * graph with task/error/outcome nodes off the ReAct loop.
   */
  'episode:recorded': (episode: Episode) => void
  /** The marketplace changed (install/uninstall/enable/status) → renderer refresh. */
  'marketplace:changed': () => void
  /**
   * A tool result came back with `isError`. Emitted in ADDITION to — never a
   * replacement for — the existing `agent:event` `tool_result { isError }`
   * timeline row: that inline row still renders in place; this event lets the
   * SAME failure also surface globally (toast/indicator) so a tool failure is
   * never mistaken for a success on any view.
   */
  'tool:failed': (f: ToolFailure) => void
  /**
   * A long-lived channel (voice/telegram/whatsapp) changed liveness — one of
   * connected/degraded/disconnected/retrying. Emitted at each real transition
   * so the renderer can render a live per-channel status.
   */
  'channel:health': (h: ChannelHealth) => void
  /**
   * The live per-workspace/channel activity snapshot changed — which session is
   * active and what it's currently doing — so the renderer can bind a "what's
   * happening" view without polling.
   */
  'activity:changed': (a: ActivitySnapshot) => void
  /**
   * Inter-agent communication transition (the agent network): one workspace
   * agent relayed a task to another and this is a state change of that exchange
   * (sent → responded/timeout/failed). Forwarded to the renderer so the owner
   * sees the traffic + gets a notification, and cached so a late-mounting view
   * can seed its list.
   */
  'agent:comm': (record: AgentCommRecord) => void
  /**
   * A schedule fired or a scheduled run settled — the Control Room re-pulls
   * the schedule ledger live. Payload is empty; the getters carry the data.
   */
  'schedule:changed': () => void
  /**
   * An artifact was written/overwritten in the given `scope`. Lets artifact
   * surfaces refresh off a real signal instead of a done/tool heuristic.
   */
  'artifact:changed': (scope: string) => void
  /**
   * The agent opened a file in the in-app viewer pane (a created PDF/DOCX, or an
   * explicit open_file). Forwarded to the renderer, which reveals the right-side
   * 'files' surface and renders the payload (pdf/image/html/docx/markdown/text).
   */
  'file:open': (file: OpenFile) => void
  /**
   * A path inside a WATCHED project root changed on disk — by the agent, by a
   * shell command, by another editor, or by the user. Forwarded to the renderer
   * so the explorer's tree refreshes the folder that changed instead of waiting
   * for a manual reload.
   */
  'file:changed': (payload: { path: string }) => void
  /**
   * A watched repository changed — its index, HEAD, refs, an in-progress
   * operation, a fetch, or working-tree files (see GitWatcher). Forwarded so the
   * Git workspace refreshes exactly what moved instead of polling.
   */
  'git:changed': (payload: GitChangedEvent) => void
  /**
   * A subagent team changed (launched, a member moved stage, posted to the
   * board, changed a file, finished). Forwarded so the launch card, the
   * drill-in header and the Agent Territory page update live.
   */
  'team:changed': (payload: TeamSummary) => void
  /**
   * A subagent team was permanently deleted. Forwarded so every renderer window
   * removes it from its live team store without waiting for a manual refresh.
   */
  'team:deleted': (payload: { teamId: string }) => void
  /**
   * The set of commands running in the BACKGROUND changed (one was handed over
   * after its timeout, finished, or was terminated). The renderer keeps a
   * compact strip of them above the composer.
   */
  'background:changed': (payload: { commands: BackgroundCommandView[] }) => void
  /**
   * A workspace's `whiteboard.tldr` changed on disk (the agent drew via the
   * tldraw MCP server / file tools, or another writer touched it). Forwarded to
   * the renderer so the OPEN whiteboard canvas reloads live — the diagram builds
   * up step-by-step as the agent draws, rather than only on (re)open.
   */
  'whiteboard:changed': (payload: { workspace: WorkspaceId }) => void
  /**
   * The agent asked to DRAW a diagram onto the shared editable whiteboard (via
   * the `whiteboard_draw` tool — no MCP). A poke, per workspace: the open canvas
   * pulls the buffered draw spec(s) and creates real, user-editable tldraw
   * shapes. Buffered in main so a spec emitted before the lazy canvas mounts is
   * still applied once it mounts (mount-race safe).
   */
  'whiteboard:draw': (payload: { workspace: WorkspaceId }) => void
}

export type BusEventName = keyof BusEvents

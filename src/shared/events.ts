import type {
  ActivitySnapshot,
  AgentEvent,
  AppError,
  ChannelHealth,
  IslandState,
  ToolFailure,
  VoiceState,
  WorkspaceId
} from './types'
import type { Settings } from './settings'

/**
 * The internal main-process event bus contract. Services emit these; the
 * RendererFanout subscribes and forwards the renderer-facing ones over IPC.
 * This is the frozen pub/sub spine — every domain depends on this map.
 */
export interface BusEvents {
  'agent:event': (event: AgentEvent) => void
  'agent:control': (control: import('./types').AgentControl) => void
  'island:state': (state: IslandState) => void
  'voice:state': (state: VoiceState) => void
  'voice:speak': (text: string) => void
  /** Synthesized TTS audio (data:audio/wav;base64,…) for the renderer to play. */
  'voice:audio': (dataUrl: string) => void
  'voice:transcript': (text: string) => void
  /** Barge-in: hard-clear the TTS pipeline + renderer audio queue immediately. */
  'voice:flush': () => void
  /**
   * The agent explicitly chose to speak a line via the `say` tool. Only this
   * text is synthesized in voice turns — the agent's raw reply text is NOT
   * auto-spoken — so spoken replies stay short, deliberate, and low-latency.
   */
  'voice:say': (text: string) => void
  /**
   * User-facing notice about the voice pipeline (e.g. KittenTTS unavailable →
   * we're falling back to Web Speech). Emitted by the engine so the renderer
   * can surface a toast/chip instead of the island silently pretending to
   * speak. Deliberately separate from `voice:transcript` so it isn't confused
   * with an ASR result.
   */
  'voice:notice': (notice: import('./types').VoiceNotice) => void
  'settings:changed': (settings: Settings) => void
  /**
   * The unified error contract. Any subsystem that hits a failure it can't
   * silently and fully recover from emits one of these (via `reportError`); the
   * RendererFanout forwards it and the renderer surfaces it as a toast. This is
   * the "fail loud" spine — no subsystem may swallow an error without one.
   */
  'app:error': (err: AppError) => void
  'workspace:active-changed': (workspace: WorkspaceId) => void
  'mcp:tools-changed': () => void
  'browser:state': (state: import('./types').BrowserState) => void
  'browser:action': (action: import('./types').BrowserAction) => void
  'tool:approval-request': (req: import('./ipc').ToolApprovalRequest) => void
  /**
   * A pending approval was resolved WITHOUT a user response — its task was
   * cancelled, or a duplicate request for the same tool call superseded it.
   * The renderer uses this to auto-dismiss the now-stale modal instead of
   * leaving it stuck on screen forever (an "orphaned" prompt whose answer the
   * user submits into the void).
   */
  'tool:approval-resolved': (taskId: string, toolId: string) => void
  'terminal:data': (payload: { id: string; data: string }) => void
  'dep:check-result': (payload: { missing: string[]; present: string[] }) => void
  'session:created': (sessionId: string) => void
  'session:history': (sessionId: string, messages: import('./ipc').SessionMessage[]) => void
  'whatsapp:state': (state: import('./types').WhatsAppState) => void
  'whatsapp:contacts': (contacts: import('./types').WhatsAppContact[]) => void
  'whatsapp:message': (message: import('./types').WhatsAppMessage) => void
  /** The knowledge graph changed (extraction/reindex ran) → renderer refresh. */
  'knowledge:changed': () => void
  /**
   * An agent task finished and was recorded as an episode. Internal only (not
   * forwarded to the renderer) — the knowledge domain listens to enrich the
   * graph with task/error/outcome nodes off the ReAct loop.
   */
  'episode:recorded': (episode: import('./ipc').Episode) => void
  /** The marketplace changed (install/uninstall/enable/status) → renderer refresh. */
  'marketplace:changed': () => void
  /** A multi-agent orchestration (Swarm) run emitted a progress update. */
  'orchestration:event': (event: import('./orchestration').OrchEvent) => void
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
   * An artifact was written/overwritten in the given `scope`. Lets artifact
   * surfaces refresh off a real signal instead of a done/tool heuristic.
   */
  'artifact:changed': (scope: string) => void
  /**
   * A browser navigation / in-page DOM change invalidated the last `snapshot()`
   * / `inspectAt()` ref map (`reason` says why), signalling that a fresh
   * snapshot is needed before acting on a stale `data-codexa-ref`.
   */
  'browser:clickmap-stale': (reason: string) => void
}

export type BusEventName = keyof BusEvents

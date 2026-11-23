import type { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import type { BusEventName } from '@shared/events'
import type { IEventBus } from '../contracts'

const log = createLogger('fanout')

/**
 * Each renderer-facing bus event paired with the IPC channel it forwards over.
 * Kept exhaustive against `@shared/events` BusEvents — every event the renderer
 * cares about is rebroadcast to all live windows.
 */
const FORWARDS: ReadonlyArray<readonly [BusEventName, string]> = [
  ['agent:event', IPC.agentEvent],
  ['agent:control', IPC.agentControl],
  ['island:state', IPC.islandState],
  ['voice:state', IPC.voiceState],
  ['voice:audio', IPC.voicePlay],
  ['voice:flush', IPC.voiceFlush],
  ['voice:transcript', IPC.voiceTranscript],
  ['voice:notice', IPC.voiceNotice],
  ['settings:changed', IPC.settingsChanged],
  ['app:error', IPC.appError],
  ['issue:reported', IPC.issueReported],
  ['workspace:active-changed', IPC.workspaceActiveChanged],
  ['mcp:tools-changed', IPC.mcpToolsChanged],
  ['browser:frame', IPC.browserFrame],
  ['tool:approval-request', IPC.toolApprovalRequest],
  ['tool:approval-resolved', IPC.toolApprovalResolved],
  ['ask:request', IPC.askRequest],
  ['ask:resolved', IPC.askResolved],
  ['call:state', IPC.callState],
  ['terminal:data', IPC.terminalData],
  ['dep:check-result', IPC.depCheckResult],
  ['update:available', IPC.updateAvailable],
  ['session:created', IPC.sessionCreated],
  ['session:history', IPC.sessionHistory],
  ['session:deleted', IPC.sessionDeleted],
  ['whatsapp:state', IPC.whatsappState],
  ['whatsapp:contacts', IPC.whatsappContacts],
  ['whatsapp:message', IPC.whatsappMessage],
  ['whatsapp:master', IPC.whatsappMasterChanged],
  ['knowledge:changed', IPC.knowledgeChanged],
  ['marketplace:changed', IPC.marketplaceChanged],
  // system-stability spine — new renderer-facing signals (additive; existing pairs unchanged).
  ['tool:failed', IPC.toolFailed],
  ['channel:health', IPC.channelHealth],
  ['activity:changed', IPC.activityChanged],
  ['artifact:changed', IPC.artifactChanged],
  ['agent:comm', IPC.agentComm],
  ['schedule:changed', IPC.scheduleChanged],
  ['file:open', IPC.fileOpen],
  ['file:changed', IPC.fileChanged],
  ['git:changed', IPC.gitChanged],
  ['team:changed', IPC.teamChanged],
  ['team:deleted', IPC.teamDeleted],
  ['background:changed', IPC.backgroundChanged],
  ['whiteboard:changed', IPC.whiteboardChanged],
  ['whiteboard:draw', IPC.whiteboardDraw]
]

/**
 * Resolves the ONE window a routed channel should be delivered to, or null to
 * fall back to broadcasting. See {@link RendererFanout.route}.
 */
export type WindowRoute = (args: readonly unknown[]) => BrowserWindow | null

/** True when a window and its webContents are both alive enough to receive. */
function isDeliverable(win: BrowserWindow | null | undefined): boolean {
  if (!win || win.isDestroyed()) return false
  const wc = win.webContents
  return !!wc && !wc.isDestroyed() && !wc.isCrashed()
}

/**
 * The ONLY audience a bus event may be fanned out to: the app windows the
 * composition root registered, in a fixed order, minus any that are dead.
 *
 * The fanout previously enumerated `BrowserWindow.getAllWindows()`. That is not a
 * list of app windows — it is a list of every BrowserWindow in the process,
 * including the OFFSCREEN window `documents/pdfRender.ts` creates to rasterize
 * PDFs and any future auxiliary window. Those windows received every forwarded
 * event: terminal output (shells carrying the user's full environment),
 * synthesized speech, transcripts, settings, WhatsApp messages. They had no
 * business with any of it, and the cost was a full structured clone per window
 * per event.
 *
 * Registered identity — not a URL or a title — decides membership, so an
 * auxiliary window cannot join the audience by loading the right document.
 */
export function registeredAppWindowAudience(
  main: BrowserWindow | null,
  island: BrowserWindow | null
): BrowserWindow[] {
  const audience: BrowserWindow[] = []
  for (const win of [main, island]) {
    if (isDeliverable(win)) audience.push(win as BrowserWindow)
  }
  return audience
}

/**
 * Bridges the internal main-process event bus to the renderer over IPC. On
 * `start()` it subscribes to every renderer-facing bus event and forwards each
 * to all non-destroyed windows via `webContents.send`. `stop()` tears down all
 * subscriptions.
 *
 * Most channels are genuinely broadcast — every window renders some view of the
 * same state. A few are POINT-TO-POINT: a synthesized speech clip is a ~100 KB
 * base64 payload that exactly one window is supposed to play, and sending it to
 * the others cost a structured-clone per window and left the decision of who
 * plays it to two independently-computed renderer predicates. {@link route}
 * moves that decision into main for those channels.
 */
export class RendererFanout {
  private unsubscribers: Array<() => void> = []
  private readonly routes = new Map<string, WindowRoute>()

  constructor(
    private readonly bus: IEventBus,
    private readonly getWindows: () => BrowserWindow[]
  ) {}

  /**
   * Deliver `channel` to a single window instead of broadcasting it.
   *
   * The resolver runs at send time (state may have changed since registration).
   *
   * FAIL-CLOSED. A routed channel is routed, full stop: if the resolver returns
   * null, throws, names a dead window, names a window outside the registered
   * audience, or the send itself throws, the payload is DROPPED — never
   * broadcast. The previous fallback-to-broadcast was written to make a routing
   * mistake lossless, but the routed channels are exactly the confidential ones
   * (`terminal:data` carries shell output from a PTY holding the user's full
   * environment; `voice:audio`/`voice:speak` carry synthesized speech). Falling
   * open meant any transient fault in the routing path turned a point-to-point
   * secret into a broadcast to every window. Losing a chunk is recoverable;
   * leaking it to a window that should not see it is not.
   */
  route(channel: string, resolve: WindowRoute): void {
    this.routes.set(channel, resolve)
  }

  start(): void {
    if (this.unsubscribers.length > 0) return
    for (const [event, channel] of FORWARDS) {
      const unsub = this.bus.on(event, (...args: unknown[]) => {
        this.broadcast(channel, args)
      })
      this.unsubscribers.push(unsub)
    }
  }

  stop(): void {
    for (const unsub of this.unsubscribers) unsub()
    this.unsubscribers = []
  }

  private broadcast(channel: string, args: unknown[]): void {
    // A routed channel NEVER falls back to the broadcast loop below, whatever the
    // routed outcome was. See {@link route}.
    if (this.routes.has(channel)) {
      this.deliverRouted(channel, args)
      return
    }
    for (const win of this.getWindows()) {
      // Guard + isolate every send: a destroyed/crashed window (or a throwing
      // webContents.send) must not abort delivery to the OTHER live windows.
      if (win.isDestroyed()) continue
      const wc = win.webContents
      if (!wc || wc.isDestroyed() || wc.isCrashed()) continue
      try {
        wc.send(channel, ...args)
      } catch (err) {
        // One window failing must never stop fan-out to the rest — but a window
        // that has silently stopped receiving is exactly the kind of fault that
        // used to be invisible.
        //
        // NOT reported via `reportError`: that emits `app:error`, which the fanout
        // forwards through THIS method, so a window whose every send throws would
        // recurse. Raised to `warn` and COUNTED instead (Wave 2.3), so "the island
        // stopped receiving 400 events ago" reads as a number in the diagnostics
        // drawer rather than as silence.
        swallow(err, 'fanout.send_failed', { channel }, 'warn')
      }
    }
  }

  /**
   * Attempt point-to-point delivery for a routed channel.
   *
   * Returns true only when the payload was actually handed to a live, registered
   * window. Every other outcome DROPS the payload — the caller must not broadcast
   * (see {@link route}) — and says so at `warn`, because a routed channel that has
   * stopped delivering is a real fault that used to be hidden behind a silent
   * broadcast.
   */
  private deliverRouted(channel: string, args: unknown[]): boolean {
    const resolve = this.routes.get(channel)
    if (!resolve) return false
    let target: BrowserWindow | null = null
    try {
      // The resolver receives the PAYLOAD so a channel can route per message, not
      // just per channel. `terminal:data` needs this: the target depends on which
      // terminal the chunk belongs to, and that is only knowable from the payload.
      target = resolve(args)
    } catch (err) {
      log.warn(`route resolver for "${channel}" threw; payload dropped:`, err)
      return false
    }
    if (!target || target.isDestroyed()) {
      log.debug(`no live route target for "${channel}"; payload dropped`)
      return false
    }
    const wc = target.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed()) {
      log.debug(`route target for "${channel}" has no live webContents; payload dropped`)
      return false
    }
    // The resolver is main-process code, but it is still code that can name the
    // wrong window (the terminal resolver walks a per-terminal owner id). Confining
    // routed delivery to the SAME registered audience a broadcast would reach means
    // a resolver bug can misdeliver among app windows at worst, never out to an
    // offscreen/auxiliary window.
    if (!this.getWindows().includes(target)) {
      log.warn(`route for "${channel}" resolved outside the registered audience; payload dropped`)
      return false
    }
    try {
      wc.send(channel, ...args)
      return true
    } catch (err) {
      log.warn(`routed send failed for "${channel}"; payload dropped:`, err)
      return false
    }
  }
}

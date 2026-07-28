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
  ['voice:speak', IPC.voiceSpeak],
  ['voice:audio', IPC.voicePlay],
  ['voice:flush', IPC.voiceFlush],
  ['voice:transcript', IPC.voiceTranscript],
  ['voice:notice', IPC.voiceNotice],
  ['settings:changed', IPC.settingsChanged],
  ['app:error', IPC.appError],
  ['workspace:active-changed', IPC.workspaceActiveChanged],
  ['mcp:tools-changed', IPC.mcpToolsChanged],
  ['browser:state', IPC.browserState],
  ['browser:action', IPC.browserAction],
  ['tool:approval-request', IPC.toolApprovalRequest],
  ['tool:approval-resolved', IPC.toolApprovalResolved],
  ['terminal:data', IPC.terminalData],
  ['dep:check-result', IPC.depCheckResult],
  ['session:created', IPC.sessionCreated],
  ['session:history', IPC.sessionHistory],
  ['whatsapp:state', IPC.whatsappState],
  ['whatsapp:contacts', IPC.whatsappContacts],
  ['whatsapp:message', IPC.whatsappMessage],
  ['knowledge:changed', IPC.knowledgeChanged],
  ['marketplace:changed', IPC.marketplaceChanged],
  ['studio:changed', IPC.studioChanged],
  ['studio:asset', IPC.studioAsset],
  ['studio:gathering', IPC.studioGathering],
  ['orchestration:event', IPC.orchestrationEvent],
  // system-stability spine — new renderer-facing signals (additive; existing pairs unchanged).
  ['tool:failed', IPC.toolFailed],
  ['channel:health', IPC.channelHealth],
  ['activity:changed', IPC.activityChanged],
  ['artifact:changed', IPC.artifactChanged],
  ['browser:clickmap-stale', IPC.browserClickmapStale],
  ['agent:comm', IPC.agentComm],
  ['file:open', IPC.fileOpen],
  ['whiteboard:changed', IPC.whiteboardChanged],
  ['whiteboard:draw', IPC.whiteboardDraw]
]

/**
 * Resolves the ONE window a routed channel should be delivered to, or null to
 * fall back to broadcasting. See {@link RendererFanout.route}.
 */
export type WindowRoute = () => BrowserWindow | null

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
   * Returning null — or naming a window that has since been destroyed or
   * crashed — falls back to a broadcast, so a routing mistake can never make a
   * payload vanish; it only loses the optimization.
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
    if (this.deliverRouted(channel, args)) return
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
   * Attempt point-to-point delivery for a routed channel. Returns true only when
   * the payload was actually handed to a live window; every other outcome
   * (no route, no target, dead target, a throwing send) returns false so the
   * caller broadcasts instead.
   */
  private deliverRouted(channel: string, args: unknown[]): boolean {
    const resolve = this.routes.get(channel)
    if (!resolve) return false
    let target: BrowserWindow | null = null
    try {
      target = resolve()
    } catch (err) {
      log.debug(`route resolver for "${channel}" threw; broadcasting instead:`, err)
      return false
    }
    if (!target || target.isDestroyed()) return false
    const wc = target.webContents
    if (!wc || wc.isDestroyed() || wc.isCrashed()) return false
    try {
      wc.send(channel, ...args)
      return true
    } catch (err) {
      log.debug(`routed send failed for "${channel}"; broadcasting instead:`, err)
      return false
    }
  }
}

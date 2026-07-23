import type { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import type { BusEventName } from '@shared/events'
import type { IEventBus } from '../contracts'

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
 * Bridges the internal main-process event bus to the renderer over IPC. On
 * `start()` it subscribes to every renderer-facing bus event and forwards each
 * to all non-destroyed windows via `webContents.send`. `stop()` tears down all
 * subscriptions.
 */
export class RendererFanout {
  private unsubscribers: Array<() => void> = []

  constructor(
    private readonly bus: IEventBus,
    private readonly getWindows: () => BrowserWindow[]
  ) {}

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
    for (const win of this.getWindows()) {
      // Guard + isolate every send: a destroyed/crashed window (or a throwing
      // webContents.send) must not abort delivery to the OTHER live windows.
      if (win.isDestroyed()) continue
      const wc = win.webContents
      if (!wc || wc.isDestroyed() || wc.isCrashed()) continue
      try {
        wc.send(channel, ...args)
      } catch {
        /* one window failing must never stop fan-out to the rest */
      }
    }
  }
}

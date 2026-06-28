import type { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import type { AgentEvent, WorkspaceId } from '@shared/types'
import type { EventBus } from './EventBus'
import { createLogger } from '@shared/logger'

const log = createLogger('fanout')

type WindowGetter = () => BrowserWindow[]

interface WindowWorkspaceTracker {
  getWorkspace(windowId: number): WorkspaceId | undefined
  setWorkspace(windowId: number, ws: WorkspaceId): void
}

export class RendererFanout {
  private unsubs: Array<() => void> = []
  private telegramHandler: ((event: AgentEvent) => void) | null = null

  constructor(
    private readonly bus: EventBus,
    private readonly getWindows: WindowGetter,
    private readonly tracker: WindowWorkspaceTracker,
  ) {}

  start(): void {
    this.unsubs.push(
      this.bus.on('agent:event', (event) => this.fanoutAgentEvent(event)),
      this.bus.on('settings:changed', (settings) => this.broadcast(IPC.settingsChanged, settings)),
      this.bus.on('mcp:state-changed', (update) => this.broadcast(IPC.mcpStateChanged, update)),
      this.bus.on('file:watch-event', (update) => this.broadcast(IPC.fileWatchEvent, update)),
      this.bus.on('terminal:output', (update) => this.broadcast(IPC.terminalOutput, update)),
      this.bus.on('session:created', (sessionId) => this.broadcast(IPC.sessionCreated, sessionId)),
      this.bus.on('session:history', (payload) => this.broadcast(IPC.sessionHistory, payload.sessionId, payload.messages)),
      this.bus.on('workspace:active-changed', (ws) => this.broadcast(IPC.workspaceActiveChanged, ws)),
      this.bus.on('workspace:accent-changed', (accent) => this.broadcast(IPC.workspaceAccentChanged, accent)),
      this.bus.on('voice:state', (update) => this.broadcast(IPC.voiceState, update)),
      this.bus.on('island:state', (state) => this.broadcast(IPC.islandState, state)),
      this.bus.on('tool:approval-request', (req) => this.broadcast(IPC.toolApprovalRequest, req)),
      this.bus.on('dep:check-result', (result) => this.broadcast(IPC.depCheckResult, result)),
    )
    log.info('RendererFanout started')
  }

  setTelegramHandler(handler: ((event: AgentEvent) => void) | null): void {
    this.telegramHandler = handler
  }

  private fanoutAgentEvent(event: AgentEvent): void {
    const eventWs = 'workspace' in event ? (event as { workspace?: string }).workspace : undefined
    for (const w of this.getWindows()) {
      if (w.isDestroyed()) continue
      const windowWs = this.tracker.getWorkspace(w.id)
      if (eventWs === undefined || (windowWs !== undefined && windowWs === eventWs)) {
        w.webContents.send(IPC.agentEvent, event)
      }
    }
    this.telegramHandler?.(event)
  }

  private broadcast(channel: string, ...args: unknown[]): void {
    for (const w of this.getWindows()) {
      if (!w.isDestroyed()) w.webContents.send(channel, ...args)
    }
  }

  stop(): void {
    for (const unsub of this.unsubs) { try { unsub() } catch {} }
    this.unsubs = []
    this.telegramHandler = null
    log.info('RendererFanout stopped')
  }
}

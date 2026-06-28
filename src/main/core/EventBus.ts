import { EventEmitter } from 'node:events'
import type { AgentEvent, IslandState, WorkspaceId } from '@shared/types'
import type { Settings } from '@shared/settings'
import type {
  ToolApprovalRequest,
  DepCheckResult,
  SessionMessage,
} from '@shared/ipc'

export interface McpStateUpdate {
  id: string
  status: string
  toolCount?: number
  error?: string
}

export interface FileWatchUpdate {
  event: 'change' | 'create' | 'delete'
  path: string
}

export interface TerminalOutputUpdate {
  id: string
  data: string
}

export interface VoiceStateUpdate {
  status: string
  caption: string
}

export interface SessionHistoryPayload {
  sessionId: string
  messages: SessionMessage[]
}

export type BackendEventMap = {
  'agent:event': AgentEvent
  'settings:changed': Settings
  'mcp:state-changed': McpStateUpdate
  'file:watch-event': FileWatchUpdate
  'terminal:output': TerminalOutputUpdate
  'session:created': string
  'session:history': SessionHistoryPayload
  'workspace:active-changed': WorkspaceId
  'workspace:accent-changed': string
  'voice:state': VoiceStateUpdate
  'island:state': IslandState
  'tool:approval-request': ToolApprovalRequest
  'dep:check-result': DepCheckResult
}

export type BackendEventName = keyof BackendEventMap

type Handler<K extends BackendEventName> = (payload: BackendEventMap[K]) => void

export class EventBus {
  private readonly emitter = new EventEmitter()

  constructor() {
    this.emitter.setMaxListeners(200)
  }

  emit<K extends BackendEventName>(event: K, payload: BackendEventMap[K]): void {
    this.emitter.emit(event, payload)
  }

  on<K extends BackendEventName>(event: K, handler: Handler<K>): () => void {
    this.emitter.on(event, handler as (...args: unknown[]) => void)
    return () => { this.emitter.off(event, handler as (...args: unknown[]) => void) }
  }

  once<K extends BackendEventName>(event: K, handler: Handler<K>): () => void {
    this.emitter.once(event, handler as (...args: unknown[]) => void)
    return () => { this.emitter.off(event, handler as (...args: unknown[]) => void) }
  }

  off<K extends BackendEventName>(event: K, handler: Handler<K>): void {
    this.emitter.off(event, handler as (...args: unknown[]) => void)
  }

  removeAllListeners(event?: BackendEventName): void {
    if (event) this.emitter.removeAllListeners(event)
    else this.emitter.removeAllListeners()
  }

  listenerCount(event: BackendEventName): number {
    return this.emitter.listenerCount(event)
  }
}

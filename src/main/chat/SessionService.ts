import type { BrowserWindow } from 'electron'
import { SessionRegistry } from '../agent/core/SessionRegistry'
import type { Session } from '../agent/core/Session'
import { SkillStore } from '../agent/core/SkillStore'
import type { LongTermMemory } from '../agent/memory/LongTermMemory'
import type { DatabaseService } from '../core/DatabaseService'
import type { MemoryService } from '../memory/MemoryService'
import type { EventBus } from '../core/EventBus'
import type { WorkspaceId, PlatformId } from '@shared/types'
import { IPC } from '@shared/ipc'

export class SessionService {
  private readonly registry = new SessionRegistry()
  private readonly skillStore: SkillStore
  private readonly ltm: LongTermMemory | null

  // Memory service is held in case future methods need LTM access. The
  // `db` handle covers the short-term session/usage tables.
  constructor(
    private readonly db: DatabaseService | null,
    memory: MemoryService,
    private readonly bus?: EventBus,
  ) {
    this.skillStore = new SkillStore()
    this.ltm = memory.ltm
  }

  get controller() { return this.registry.controller() }
  get skills() { return this.skillStore }
  get longTermMemory() { return this.ltm }

  listState() { return this.registry.list() }
  getActiveSessionId(ws: WorkspaceId) { return this.registry.getActiveSessionId(ws) }
  setActiveSessionId(ws: WorkspaceId, id: string) { this.registry.setActiveSessionId(ws, id) }

  getWorkspaceSession(ws: WorkspaceId): Session { return this.registry.get(ws) }
  cancelWorkspace(ws: WorkspaceId) { this.registry.cancel(ws) }

  clearMemory(ws: WorkspaceId) {
    try { this.registry.get(ws).memory.clear() } catch {}
  }

  notifySessionCreated(sessionId: string, windows: () => BrowserWindow[]): void {
    this.bus?.emit('session:created', sessionId)
    for (const w of windows()) {
      if (!w.isDestroyed()) w.webContents.send(IPC.sessionCreated, sessionId)
    }
  }

  ensureMemorySeeded(session: Session): void {
    if (!this.db) return
    if (session.memory.getMessages().length > 0) return
    try {
      const msgs = this.db.messages.getBySession(session.id, 60)
      for (const m of msgs) {
        if (m.role === 'user') session.memory.addUser(m.content)
        else if (m.role === 'assistant' && m.content) {
          session.memory.addAssistant([{ type: 'text', text: m.content }])
        }
      }
    } catch {}
  }

  buildLtmContext(query: string, workspace?: WorkspaceId): string {
    if (!this.ltm) return ''
    try {
      const memories = this.ltm.search(query, 5, workspace)
      if (memories.length === 0) return ''
      const lines = memories.map((m) => {
        const s = m.content.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').slice(0, 2000)
        return `- [${m.type}] DATA: ${s}`
      }).join('\n')
      return `## Long-Term Memory (relevant past context)\n${lines}`
    } catch {
      return ''
    }
  }

  persistMessage(sessionId: string, role: string, content: string): void {
    this.db?.messages.add(sessionId, role, content)
  }

  persistSession(id: string, title: string, workspace: string, model?: string, platform?: PlatformId): void {
    this.db?.sessions.create(id, title, workspace, model, platform)
  }

  recordUsage(sessionId: string, input: number, output: number, model?: string): void {
    this.db?.usage.record(sessionId, input, output, model)
  }
}

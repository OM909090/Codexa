import { join } from 'node:path'
import { app } from 'electron'
import Database from 'better-sqlite3'
import { chmodSync, existsSync } from 'node:fs'
import { runMigrations } from '../db/migrations/runner'
import { SessionRepository } from '../db/repositories/SessionRepository'
import { MessageRepository } from '../db/repositories/MessageRepository'
import { UsageRepository, computeCost } from '../db/repositories/UsageRepository'
import { MemoryRepository } from '../db/repositories/MemoryRepository'
import { WorkspaceStateRepository } from '../db/repositories/WorkspaceStateRepository'
import { TodoRepository } from '../db/repositories/TodoRepository'
import type { PlatformId } from '@shared/types'

export class DatabaseService {
  readonly db: Database.Database
  readonly path: string

  readonly sessions: SessionRepository
  readonly messages: MessageRepository
  readonly usage: UsageRepository
  readonly memory: MemoryRepository
  readonly workspaceState: WorkspaceStateRepository
  readonly todos: TodoRepository

  constructor() {
    this.path = join(app.getPath('userData'), 'codexa.db')
    this.db = new Database(this.path)
    for (const f of [this.path, this.path + '-shm', this.path + '-wal']) {
      if (existsSync(f)) try { chmodSync(f, 0o600) } catch {}
    }
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    runMigrations(this.db)

    this.sessions = new SessionRepository(this.db)
    this.messages = new MessageRepository(this.db)
    this.usage = new UsageRepository(this.db)
    this.memory = new MemoryRepository(this.db)
    this.workspaceState = new WorkspaceStateRepository(this.db)
    this.todos = new TodoRepository(this.db)
  }

  close(): void {
    this.db.close()
  }

  static computeCost(model: string, inputTokens: number, outputTokens: number): number {
    return computeCost(model, inputTokens, outputTokens)
  }

  createSession(id: string, title: string, workspace = 'assistant', model?: string, platform: PlatformId = 'desktop'): void {
    this.sessions.create(id, title, workspace, model, platform)
  }

  addMessage(sessionId: string, role: string, content: string): void {
    this.messages.add(sessionId, role, content)
  }

  recordUsage(sessionId: string, inputTokens: number, outputTokens: number, model?: string): void {
    this.usage.record(sessionId, inputTokens, outputTokens, model)
  }

  getSessionMessages(sessionId: string, limit = 200): Array<{ role: string; content: string; created_at: number }> {
    return this.messages.getBySession(sessionId, limit)
  }

  getRecentSessions(limit = 20, platform?: string): Array<{ id: string; title: string; workspace: string; platform: string; created_at: number; input_tokens: number; output_tokens: number }> {
    return this.sessions.getRecent(limit, platform)
  }

  getUsage(sessionId: string): { input_tokens: number; output_tokens: number } | null {
    return this.usage.get(sessionId)
  }

  getTotalUsage(): { input_tokens: number; output_tokens: number; cost_usd: number } {
    return this.usage.getTotal()
  }

  getWorkspaceState(key: string): string | null {
    return this.workspaceState.get(key)
  }

  saveWorkspaceState(key: string, value: string): void {
    this.workspaceState.set(key, value)
  }
}

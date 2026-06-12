// src/agent/planning/TodoManager.ts
// In-memory TodoList manager with optional SQLite persistence.
// Powers the `todo_write` / `todo_read` / `todo_update` tools that the agent
// can call to track progress on a complex task.

import Database from 'better-sqlite3'
import path from 'path'
import { v4 as uuid } from 'uuid'
import { TodoItem, TodoList, TodoStatus } from '../types'
import { AGENT_DATA_DIR, ensureDir } from '../../utils/constants'

interface TodoRow {
  id: string
  list_id: string
  conversation_id: string
  content: string
  status: TodoStatus
  priority: 'low' | 'medium' | 'high'
  result: string | null
  created_at: number
  updated_at: number
  ordinal: number
}

export class TodoManager {
  private lists = new Map<string, TodoList>()
  private listByConv = new Map<string, string>()
  private db: Database.Database
  private listeners = new Set<(list: TodoList) => void>()

  constructor(dataDir: string = AGENT_DATA_DIR) {
    ensureDir(dataDir)
    this.db = new Database(path.join(dataDir, 'todos.db'))
    this.db.pragma('journal_mode = WAL')
    this.init()
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS todo_lists (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS todo_items (
        id TEXT PRIMARY KEY,
        list_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        priority TEXT NOT NULL DEFAULT 'medium',
        result TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (list_id) REFERENCES todo_lists(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_todo_items_list ON todo_items(list_id, ordinal);
      CREATE INDEX IF NOT EXISTS idx_todo_lists_conv ON todo_lists(conversation_id);
    `)
  }

  onChange(fn: (list: TodoList) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private notify(list: TodoList): void {
    for (const fn of this.listeners) {
      try { fn(list) } catch { /* ignore listener errors */ }
    }
  }

  getOrCreate(conversationId: string): TodoList {
    const existingId = this.listByConv.get(conversationId)
    if (existingId) {
      const existing = this.lists.get(existingId)
      if (existing) return existing
    }
    const list: TodoList = {
      id: uuid(),
      conversationId,
      items: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    this.lists.set(list.id, list)
    this.listByConv.set(conversationId, list.id)
    this.db.prepare(`
      INSERT INTO todo_lists (id, conversation_id, created_at, updated_at)
      VALUES (?, ?, ?, ?)
    `).run(list.id, conversationId, list.createdAt, list.updatedAt)
    this.notify(list)
    return list
  }

  get(conversationId: string): TodoList | undefined {
    const id = this.listByConv.get(conversationId)
    return id ? this.lists.get(id) : undefined
  }

  setItems(conversationId: string, items: Array<{
    content: string
    status?: TodoStatus
    priority?: 'low' | 'medium' | 'high'
  }>): TodoList {
    const list = this.getOrCreate(conversationId)
    const now = Date.now()

    const tx = this.db.transaction((newItems: typeof items) => {
      this.db.prepare('DELETE FROM todo_items WHERE list_id = ?').run(list.id)
      const insert = this.db.prepare(`
        INSERT INTO todo_items (id, list_id, conversation_id, ordinal, content, status, priority, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      newItems.forEach((it, i) => {
        insert.run(
          uuid(), list.id, conversationId, i,
          it.content, it.status ?? 'pending', it.priority ?? 'medium',
          now, now,
        )
      })
    })
    tx(items)

    list.items = items.map((it, i) => ({
      id: `todo-${i}-${uuid().slice(0, 8)}`,
      content: it.content,
      status: it.status ?? 'pending',
      priority: it.priority ?? 'medium',
      createdAt: now,
      updatedAt: now,
    }))
    list.updatedAt = now
    this.notify(list)
    return list
  }

  updateStatus(conversationId: string, itemId: string, status: TodoStatus, result?: string): TodoList | null {
    const list = this.get(conversationId)
    if (!list) return null
    const item = list.items.find((i) => i.id === itemId)
    if (!item) return null
    const now = Date.now()
    item.status = status
    item.updatedAt = now
    if (result !== undefined) item.result = result
    this.db.prepare(`
      UPDATE todo_items SET status = ?, result = ?, updated_at = ? WHERE id = ?
    `).run(status, result ?? null, now, itemId)
    list.updatedAt = now
    this.notify(list)
    return list
  }

  nextPending(conversationId: string): TodoItem | undefined {
    const list = this.get(conversationId)
    if (!list) return undefined
    return list.items.find((i) => i.status === 'pending' || i.status === 'in_progress')
  }

  clear(conversationId: string): void {
    const id = this.listByConv.get(conversationId)
    if (!id) return
    this.lists.delete(id)
    this.listByConv.delete(conversationId)
    this.db.prepare('DELETE FROM todo_lists WHERE id = ?').run(id)
    this.notify({ id, conversationId, items: [], createdAt: 0, updatedAt: Date.now() })
  }

  getProgress(conversationId: string): { done: number; total: number; percent: number; current?: string } {
    const list = this.get(conversationId)
    if (!list || list.items.length === 0) return { done: 0, total: 0, percent: 0 }
    const done = list.items.filter((i) => i.status === 'done').length
    const current = list.items.find((i) => i.status === 'in_progress')?.content
    return { done, total: list.items.length, percent: Math.round((done / list.items.length) * 100), current }
  }

  close(): void {
    this.db.close()
  }
}

export const todoManager = new TodoManager()

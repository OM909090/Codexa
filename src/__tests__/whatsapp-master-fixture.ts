/**
 * Shared fixtures for the WhatsApp master–worker tests. These are REAL pieces, not
 * mocks: the actual DatabaseService (migrations and all) on a temp file, the real
 * repository and service, and a real SQLite messages archive shaped like the Go
 * bridge writes it. Only the agent runtime (ChatService) is faked, because a test
 * must not spend a model call.
 */
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { DatabaseService } from '../main/core/DatabaseService'
import { EventBus } from '../main/core/EventBus'
import { WhatsAppMasterRepository } from '../main/db/repositories/WhatsAppMasterRepository'
import { WhatsAppMasterService } from '../main/services/whatsapp/master/WhatsAppMasterService'
import { defaultSettings, type DeepPartialSettings, type Settings } from '../shared/settings'
import type { IConfigService } from '../main/contracts'
import { archiveOver, WhatsAppStoreReader, type WaArchive } from '../main/services/whatsapp/waStore'

export const JID_ANA = '15550000001@s.whatsapp.net'
export const JID_BEN = '15550000002@s.whatsapp.net'
export const GROUP_JID = '120363000000000001@g.us'

/** The archive the bridge gives the master and the workers, over one messages.db file. */
export function archiveFile(file: string): WaArchive {
  const reader = new WhatsAppStoreReader(file)
  return archiveOver(() => reader)
}

/** The signal every tool call receives in these tests (never aborted). */
export function abort(): AbortSignal {
  return new AbortController().signal
}

export interface TempDb {
  home: string
  db: DatabaseService
  close(): void
}

/**
 * Open the real DatabaseService on a temp home. Passing the same `home` again
 * reopens the same SQLite file, which is how a test simulates an app restart.
 */
export function openTempDb(home?: string): TempDb {
  const dir = home ?? mkdtempSync(join(tmpdir(), 'codexa-wa-master-'))
  mkdirSync(dir, { recursive: true })
  process.env.HOME = dir
  const db = new DatabaseService()
  return {
    home: dir,
    db,
    close: () => {
      try {
        db.close()
      } catch {
        /* already closed */
      }
    }
  }
}

export function makeMaster(t: TempDb, now: () => number = Date.now): { repo: WhatsAppMasterRepository; master: WhatsAppMasterService; bus: EventBus } {
  const repo = new WhatsAppMasterRepository(t.db)
  const bus = new EventBus()
  const master = new WhatsAppMasterService(repo, { bus, now })
  return { repo, master, bus }
}

/** Go-style timestamp text, as go-sqlite3 stores time.Time ("YYYY-MM-DD HH:MM:SS.fff+00:00"). */
export function goTime(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '+00:00')
}

export interface ArchiveRow {
  id: string
  chat: string
  sender: string
  content: string
  at: number
  fromMe?: boolean
  origin?: string
  mediaType?: string
  filename?: string
}

/**
 * A messages.db shaped like the Go bridge's store (chats + messages), with the
 * `origin` column the desktop writes sends with. Returns the file path.
 */
export function makeArchive(home: string, rows: ArchiveRow[], chatNames: Record<string, string> = {}): string {
  const dir = join(home, 'store')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'messages.db')
  const db = new Database(file)
  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (jid TEXT PRIMARY KEY, name TEXT, last_message_time TIMESTAMP);
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TIMESTAMP, is_from_me BOOLEAN,
      media_type TEXT, filename TEXT, url TEXT, media_key BLOB, file_sha256 BLOB, file_enc_sha256 BLOB,
      file_length INTEGER, origin TEXT, PRIMARY KEY (id, chat_jid)
    );
  `)
  const insChat = db.prepare('INSERT OR REPLACE INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)')
  const insMsg = db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename, origin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const latest = new Map<string, number>()
  for (const r of rows) latest.set(r.chat, Math.max(latest.get(r.chat) ?? 0, r.at))
  for (const [jid, at] of latest) insChat.run(jid, chatNames[jid] ?? jid, goTime(at))
  for (const r of rows) {
    insMsg.run(
      r.id,
      r.chat,
      r.sender,
      r.content,
      goTime(r.at),
      r.fromMe ? 1 : 0,
      r.mediaType ?? '',
      r.filename ?? '',
      r.origin ?? ''
    )
  }
  db.close()
  return file
}

/** Minimal mutable config over the validated defaults (WhatsApp enabled, every contact allowed). */
export function makeConfig(patch: Partial<Settings['whatsapp']> = {}): IConfigService {
  const settings = defaultSettings()
  settings.whatsapp = { ...settings.whatsapp, enabled: true, autoReply: true, allowedJids: [], allowAll: true, ...patch }
  return {
    get: () => settings,
    redacted: () => settings,
    save: (p: DeepPartialSettings): Settings => {
      if (p.whatsapp) Object.assign(settings.whatsapp, p.whatsapp)
      return settings
    },
    lastChange: () => null
  }
}

export interface StartCall {
  workspace: string
  text: string
  conversationId?: string
  ownerRelay?: boolean
}

/**
 * Fake agent runtime. It records every turn the bridge or a tool asks for, and
 * completes each turn on the bus with the outcome the test chooses.
 */
export class FakeChat {
  readonly starts: StartCall[] = []
  readonly cancelled: string[] = []
  readonly resets: Array<{ workspace: string; conversationId?: string }> = []
  private seq = 0
  constructor(
    private readonly bus: EventBus,
    private readonly reply: (call: StartCall) => { outcome: 'done' | 'error'; text?: string } = () => ({ outcome: 'done', text: 'OK' })
  ) {}
  async start(workspace: string, text: string, opts?: { conversationId?: string; ownerRelay?: boolean }): Promise<{ taskId: string }> {
    const taskId = `task-${++this.seq}`
    const call: StartCall = { workspace, text, ...(opts?.conversationId ? { conversationId: opts.conversationId } : {}), ...(opts?.ownerRelay ? { ownerRelay: true } : {}) }
    this.starts.push(call)
    const r = this.reply(call)
    setTimeout(() => {
      if (r.outcome === 'error') this.bus.emit('agent:event', { type: 'error', taskId, workspace, message: 'model error' } as never)
      else {
        if (r.text) this.bus.emit('agent:event', { type: 'text_delta', taskId, workspace, text: r.text } as never)
        this.bus.emit('agent:event', { type: 'done', taskId, workspace, reason: 'end_turn' } as never)
      }
    }, 0)
    return { taskId }
  }
  cancel(taskId: string): void {
    this.cancelled.push(taskId)
  }
  resetConversation(workspace: string, conversationId?: string): string {
    this.resets.push({ workspace, ...(conversationId ? { conversationId } : {}) })
    return `reset-${this.seq}`
  }
  cancelWorkspace(): void {}
  isTaskActive(): boolean {
    return false
  }
  clearSessionMemory(): void {}
}

export const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms))

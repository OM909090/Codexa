/**
 * WhatsApp MASTER session directory — backed by the shared `SessionService`.
 *
 * Every master session is a REAL session in the `whatsapp` workspace
 * (`ws:whatsapp-<uuid>`): its own transcript, live memory scope, compaction,
 * usage and single-flight lane. Its conversation key is
 * `whatsapp#wa-master:<sessionId>` (the migrated default keeps the legacy
 * `whatsapp#wa-master` key), so the conversation id seen by tools/events is
 * `wa-master:<sessionId>` (or legacy `wa-master`).
 *
 * The old `sessions.json` manifest is read ONCE to migrate existing sessions
 * into real SessionService rows, then renamed to `sessions.json.migrated`.
 */
import { mkdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import type { SessionMessage, WaMasterSessionEntry } from '@shared/ipc'
import type { ChatMessage } from '@shared/types'
import {
  isMasterConversation,
  WA_MASTER_CONVERSATION_ID,
  waMasterConversationId
} from '@shared/waMaster'
import type { ISessionService } from '../../../contracts'
import { parseMasterManifestPayload, parseMasterSessionMessagesPayload } from '../waBridgeHelpers'
import { sha } from './policies'

const log = createLogger('whatsapp:master:sessions')
const MASTER_KEY_PREFIX = `whatsapp#${WA_MASTER_CONVERSATION_ID}`

export interface MasterSessionTarget {
  sessionId: string
  conversationId: string
  entry: WaMasterSessionEntry
}

export class WhatsAppMasterSessionDirectory {
  private migration: Promise<void> | null = null

  constructor(
    private readonly deps: {
      session: () => ISessionService | undefined
      masterFolder: () => string
    }
  ) {}

  private get session(): ISessionService | undefined {
    return this.deps.session()
  }

  private get supportsDirectory(): boolean {
    const s = this.session
    return Boolean(s && typeof s.listConversationSessions === 'function' && typeof s.create === 'function')
  }

  private manifestPath(): string {
    return join(this.deps.masterFolder(), 'sessions.json')
  }

  private legacyMessagesPath(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
    return join(this.deps.masterFolder(), 'sessions', `${safe}.json`)
  }

  private async readLegacyManifest(): Promise<WaMasterSessionEntry[]> {
    try {
      const raw = await readFile(this.manifestPath(), 'utf8')
      return parseMasterManifestPayload(raw)
    } catch {
      return []
    }
  }

  private async readLegacyMessages(sessionId: string): Promise<SessionMessage[]> {
    try {
      const raw = await readFile(this.legacyMessagesPath(sessionId), 'utf8')
      return parseMasterSessionMessagesPayload(raw) ?? []
    } catch {
      return []
    }
  }

  /** One-time import of legacy JSON master sessions into real SessionService rows. */
  private ensureMigrated(): Promise<void> {
    if (!this.migration) {
      this.migration = this.migrate().catch((err) => {
        this.migration = null
        log.warn('master session migration failed — will retry on next access', err)
      })
    }
    return this.migration
  }

  private async migrate(): Promise<void> {
    const s = this.session
    if (!s || !this.supportsDirectory) return
    await mkdir(join(this.deps.masterFolder(), 'sessions'), { recursive: true })
    const existing = s.listConversationSessions!('whatsapp', MASTER_KEY_PREFIX)
    if (existing.length > 0) return

    const manifest = await this.readLegacyManifest()
    const importMessages = (targetSessionId: string, messages: SessionMessage[]): void => {
      for (const m of messages) {
        if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'system') continue
        const content = typeof m.content === 'string' ? m.content : ''
        if (!content.trim()) continue
        s.append(targetSessionId, { role: m.role, content } as ChatMessage)
      }
    }

    const legacyKey = MASTER_KEY_PREFIX
    const legacySid = s.sessionForConversation(legacyKey)
    const legacyValid = legacySid && s.workspaceForSession?.(legacySid) === 'whatsapp' ? legacySid : undefined
    const defaultEntry = manifest.find((e) => e.id === WA_MASTER_CONVERSATION_ID)

    if (legacyValid) {
      // Already a real session bound to the legacy key: give it the scoped
      // key too so every master conversation id is `wa-master:<sessionId>`.
      const scoped = `whatsapp#${waMasterConversationId(legacyValid)}`
      if (s.sessionForConversation(scoped) !== legacyValid) s.bindConversation(scoped, legacyValid, 'whatsapp')
    } else {
      const title = defaultEntry?.title?.trim() || 'Master Console'
      const { sessionId } = s.create('whatsapp', { title })
      s.bindConversation(`whatsapp#${waMasterConversationId(sessionId)}`, sessionId, 'whatsapp')
      if (defaultEntry) importMessages(sessionId, await this.readLegacyMessages(WA_MASTER_CONVERSATION_ID))
    }

    for (const entry of manifest) {
      if (entry.id === WA_MASTER_CONVERSATION_ID) continue
      const { sessionId } = s.create('whatsapp', { title: entry.title?.trim() || 'New Master Session' })
      s.bindConversation(`whatsapp#${waMasterConversationId(sessionId)}`, sessionId, 'whatsapp')
      importMessages(sessionId, await this.readLegacyMessages(entry.id))
    }

    // Archive the manifest so it is never imported twice; keep the JSON files as a backup.
    try {
      await rename(this.manifestPath(), `${this.manifestPath()}.migrated`)
    } catch {
      // No manifest (fresh install) — write nothing.
    }
    log.info('migrated WhatsApp master sessions to SessionService', { imported: manifest.length })
  }

  async list(): Promise<WaMasterSessionEntry[]> {
    await this.ensureMigrated()
    const s = this.session
    if (!s || !this.supportsDirectory) return []
    const rows = s.listConversationSessions!('whatsapp', MASTER_KEY_PREFIX)
    const byId = new Map<string, WaMasterSessionEntry>()
    for (const r of rows) {
      const entry: WaMasterSessionEntry = {
        id: r.sessionId,
        title: (r.session.customTitle ?? '').trim() || r.session.title?.trim() || 'New Master Session',
        createdAt: r.session.createdAt,
        updatedAt: Math.max(r.lastActivityAt, r.updatedAt),
        messageCount: r.messageCount
      }
      const prev = byId.get(entry.id)
      if (!prev || entry.updatedAt > prev.updatedAt) byId.set(entry.id, entry)
    }
    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
  }

  async create(title?: string): Promise<WaMasterSessionEntry> {
    await this.ensureMigrated()
    const s = this.session
    if (!s) throw new Error('Session service is unavailable — cannot create a master session.')
    const cleanTitle = (title ?? '').trim().slice(0, 80) || 'New Master Session'
    const { sessionId } = s.create('whatsapp', { title: cleanTitle })
    s.bindConversation(`whatsapp#${waMasterConversationId(sessionId)}`, sessionId, 'whatsapp')
    const now = Date.now()
    return { id: sessionId, title: cleanTitle, createdAt: now, updatedAt: now, messageCount: 0 }
  }

  /** True when the session exists in the whatsapp workspace and is bound to a master conversation key. */
  async isMasterSession(sessionId: string): Promise<boolean> {
    await this.ensureMigrated()
    const s = this.session
    const sid = sessionId.trim()
    if (!s || !sid) return false
    const owner = s.workspaceForSession?.(sid)
    if (owner !== undefined && owner !== 'whatsapp') return false
    try {
      const key = s.conversationForSession?.(sid)
      if (key && key.startsWith('whatsapp#') && isMasterConversation(key.slice('whatsapp#'.length))) return true
    } catch {
      // fall through to the listing check
    }
    if (!this.supportsDirectory) return false
    return s.listConversationSessions!('whatsapp', MASTER_KEY_PREFIX).some((r) => r.sessionId === sid)
  }

  /** The conversation id for a master session: the bound key's tail (legacy `wa-master` or `wa-master:<sid>`). */
  async conversationIdFor(sessionId: string): Promise<string> {
    const s = this.session
    try {
      const key = s?.conversationForSession?.(sessionId)
      if (key && key.startsWith('whatsapp#')) {
        const tail = key.slice('whatsapp#'.length)
        if (isMasterConversation(tail)) return tail
      }
    } catch {
      // fall back to the scoped id
    }
    return waMasterConversationId(sessionId)
  }

  async entryFor(sessionId: string): Promise<WaMasterSessionEntry | null> {
    const entries = await this.list()
    return entries.find((e) => e.id === sessionId) ?? null
  }

  async load(sessionId: string): Promise<{ session: WaMasterSessionEntry | null; messages: SessionMessage[] }> {
    await this.ensureMigrated()
    const s = this.session
    const sid = sessionId.trim()
    if (!s || !sid) return { session: null, messages: [] }
    if (!(await this.isMasterSession(sid))) return { session: null, messages: [] }
    const entry = await this.entryFor(sid)
    if (!entry) return { session: null, messages: [] }
    const messages = s.messages(sid)
    // Refresh messageCount/updatedAt from the live transcript (covers a just-finished turn).
    if (messages.length !== entry.messageCount) {
      entry.messageCount = messages.length
      const lastAt = messages.reduce((m, msg) => Math.max(m, msg.createdAt ?? 0), entry.createdAt)
      entry.updatedAt = Math.max(entry.updatedAt, lastAt)
    }
    return { session: entry, messages }
  }

  async delete(sessionId: string): Promise<boolean> {
    await this.ensureMigrated()
    const s = this.session
    const sid = sessionId.trim()
    if (!s || !sid) return false
    if (!(await this.isMasterSession(sid))) return false
    s.deleteSession(sid)
    return true
  }

  /** Resolve the master session a chat turn runs in (validated id, else latest, else a new default). */
  async chatTarget(sessionId?: string): Promise<MasterSessionTarget> {
    await this.ensureMigrated()
    const s = this.session
    if (!s) throw new Error('Session service is unavailable — WhatsApp Master cannot run a turn.')
    if (sessionId && sessionId.trim()) {
      const sid = sessionId.trim()
      if (!(await this.isMasterSession(sid))) {
        throw new Error(`Unknown WhatsApp Master session "${sid}". Load the session list and pass a valid session id.`)
      }
      const entry = (await this.entryFor(sid)) ?? {
        id: sid,
        title: 'Master Console',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messageCount: 0
      }
      return { sessionId: sid, conversationId: await this.conversationIdFor(sid), entry }
    }
    const list = await this.list()
    if (list.length > 0) {
      const entry = list[0]!
      return { sessionId: entry.id, conversationId: await this.conversationIdFor(entry.id), entry }
    }
    const created = await this.create('Master Console')
    return {
      sessionId: created.id,
      conversationId: await this.conversationIdFor(created.id),
      entry: created
    }
  }

  /**
   * A STABLE master session for a workspace relay that did not name a master
   * session: one per origin (`<fromWorkspace>:<fromSession|fromTask>`), reused
   * on every later relay from that origin and isolated from the owner's own
   * master console sessions.
   */
  async ensureRelaySession(originKey: string): Promise<MasterSessionTarget> {
    await this.ensureMigrated()
    const s = this.session
    if (!s) throw new Error('Session service is unavailable — WhatsApp Master cannot run a relay.')
    const hash = sha(originKey || 'default', 16)
    const conversationId = waMasterConversationId(`relay-${hash}`)
    const key = `whatsapp#${conversationId}`
    const existing = s.sessionForConversation(key)
    if (existing && (await this.isMasterSession(existing))) {
      const entry = (await this.entryFor(existing)) ?? {
        id: existing,
        title: `Relay · ${originKey.slice(0, 48)}`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messageCount: 0
      }
      return { sessionId: existing, conversationId, entry }
    }
    const title = `Relay · ${originKey.slice(0, 48) || 'workspace'}`
    const { sessionId } = s.create('whatsapp', { title })
    s.bindConversation(key, sessionId, 'whatsapp')
    const entry: WaMasterSessionEntry = { id: sessionId, title, createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0 }
    return { sessionId, conversationId, entry }
  }

  /** Auto-title a brand-new master session from its first user message. */
  async maybeAutoTitle(sessionId: string, body: string): Promise<void> {
    const s = this.session
    const text = body.replace(/\s+/g, ' ').trim()
    if (!s || typeof s.setTitle !== 'function' || !text) return
    const entry = await this.entryFor(sessionId)
    if (!entry || entry.messageCount > 0) return
    if (entry.title !== 'New Master Session' && entry.title !== 'Master Console') return
    s.setTitle(sessionId, text.slice(0, 52))
  }
}

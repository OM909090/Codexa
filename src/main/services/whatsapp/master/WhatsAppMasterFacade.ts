/**
 * The WhatsApp master's surface for the desktop UI and IPC. Every action the
 * Master panel can take goes through here, with the same validation and the same
 * service calls the master console's tools use, so the two cannot drift apart.
 */
import type { ChatAttachment, SessionMessage, WaMasterSessionEntry } from '@shared/ipc'
import {
  type WaArchiveHit,
  type WaInstruction,
  type WaMasterSnapshot,
  type WaWorker,
  type WaWorkerDetail,
  type WaWorkerTask
} from '@shared/waMaster'
import { authorOf, type WaArchive, type WaStoreHit, type WaStoreSearch } from '../waStore'
import { normalizeJid } from '../../waJid'
import type { WhatsAppMasterService } from './WhatsAppMasterService'
import type { RelayAdmission, WhatsAppRelayGateway } from './relayGateway'

/** The bridge operations the facade needs (structural, so tests can fake them). */
export interface WaMasterBridgeFacade {
  connectionFacts(): WaMasterSnapshot['overview']['connection']
  contacts(): Array<{ jid: string; name: string; kind?: 'dm' | 'group' }>
  archive(): WaArchive
  assignWorkerTask(
    jid: string,
    instruction: string,
    opts?: { origin?: string; relayId?: string; priority?: 'low' | 'normal' | 'high' }
  ): { task: WaWorkerTask; started: Promise<string>; done: Promise<WaWorkerTask | null> }
  cancelWorkerTask(taskId: string): WaWorkerTask | null
  restartWorker(jid: string): WaWorker | null
  setPaused(jid: string, paused: boolean): void
  resolveHeldReply(taskId: string, approve: boolean): Promise<WaWorkerTask | null>
  masterChat(text: string, attachments?: ChatAttachment[], sessionId?: string): Promise<{ taskId: string; sessionId: string }>
  listMasterSessions(): Promise<WaMasterSessionEntry[]>
  createMasterSession(title?: string): Promise<WaMasterSessionEntry>
  loadMasterSession(sessionId: string): Promise<{ session: WaMasterSessionEntry | null; messages: SessionMessage[] }>
  deleteMasterSession(sessionId: string): Promise<{ ok: boolean }>
  ownerSend(jid: string, text: string): Promise<{ delivered: boolean; mention: boolean }>
}

export interface WhatsAppMasterFacadeDeps {
  master: WhatsAppMasterService
  bridge: WaMasterBridgeFacade
  gateway: WhatsAppRelayGateway
  ownerName: () => string
}

const MAX_TEXT = 4_000

export interface ArchiveQuery {
  query?: string
  chatJid?: string
  author?: 'contact' | 'owner' | 'agent'
  mediaType?: string
  after?: number
  before?: number
  limit?: number
}

export class WhatsAppMasterFacade {
  constructor(private readonly d: WhatsAppMasterFacadeDeps) {}

  /** The whole master state the overview, lists and approvals render from. */
  snapshot(): WaMasterSnapshot {
    const all = this.d.bridge.contacts()
    return this.d.master.snapshot({
      connection: this.d.bridge.connectionFacts(),
      contacts: all.filter((c) => c.kind !== 'group').length,
      groups: all.filter((c) => c.kind === 'group').length
    })
  }

  workerDetail(jid: string): WaWorkerDetail | null {
    const target = normalizeJid(clean(jid, 160))
    if (!target) return null
    return this.d.master.workerDetail(target, this.d.ownerName())
  }

  /** Add a standing instruction: for every chat (`all`) or for one chat's worker. */
  addInstruction(scope: 'all' | 'worker', jid: string | undefined, text: string): WaInstruction {
    const body = clean(text, MAX_TEXT)
    if (!body) throw new Error('The instruction is empty.')
    if (scope === 'worker') {
      const target = normalizeJid(clean(jid ?? '', 160))
      if (!target) throw new Error('Pick the chat the instruction is for.')
      return this.d.master.addInstruction({ kind: 'worker', jid: target }, body, { author: 'owner', origin: 'desktop' })
    }
    return this.d.master.addInstruction({ kind: 'global' }, body, { author: 'owner', origin: 'desktop' })
  }

  revokeInstruction(id: string): WaInstruction | null {
    return this.d.master.revokeInstruction(clean(id, 128), { author: 'owner', origin: 'desktop' })
  }

  /** Assign a task to a chat's worker without waiting for it (the Master panel shows progress). */
  assignTask(jid: string, text: string, priority?: 'low' | 'normal' | 'high'): WaWorkerTask {
    const target = normalizeJid(clean(jid, 160))
    const body = clean(text, MAX_TEXT)
    if (!target) throw new Error('Pick a chat for the task.')
    if (!body) throw new Error('The task is empty.')
    return this.d.bridge.assignWorkerTask(target, body, { origin: 'master-panel', ...(priority ? { priority } : {}) }).task
  }

  cancelTask(taskId: string): WaWorkerTask | null {
    return this.d.bridge.cancelWorkerTask(clean(taskId, 128))
  }

  control(jid: string, action: 'pause' | 'resume' | 'restart'): WaWorker | null {
    const target = normalizeJid(clean(jid, 160))
    if (!target) throw new Error('Pick a chat.')
    if (action === 'restart') return this.d.bridge.restartWorker(target)
    this.d.bridge.setPaused(target, action === 'pause')
    return this.d.master.getWorker(target)
  }

  /** Approve (send the drafted reply) or reject (discard) a held worker reply. */
  decideReply(taskId: string, approve: boolean): Promise<WaWorkerTask | null> {
    return this.d.bridge.resolveHeldReply(clean(taskId, 128), approve)
  }

  /** Approve or reject a relay held for approval. */
  decideRelay(relayId: string, approve: boolean): Promise<RelayAdmission | null> {
    return this.d.gateway.decide(clean(relayId, 128), approve)
  }

  /** Full-text search across the archive (or one chat). Hits are attributed. */
  archiveSearch(q: ArchiveQuery): WaArchiveHit[] {
    const store: WaStoreSearch = { limit: Math.max(1, Math.min(q.limit ?? 40, 200)) }
    const query = clean(q.query ?? '', 200)
    if (query) store.query = query
    if (q.chatJid) store.chatJid = normalizeJid(clean(q.chatJid, 160))
    if (q.author) store.author = q.author
    if (q.mediaType) store.mediaType = clean(q.mediaType, 16)
    if (typeof q.after === 'number' && Number.isFinite(q.after)) store.after = q.after
    if (typeof q.before === 'number' && Number.isFinite(q.before)) store.before = q.before
    const hits = this.d.bridge.archive().search(store)
    return hits.map(toHitDto)
  }

  /** The owner talks to the master from the desktop. */
  masterChat(text: string, attachments?: ChatAttachment[], sessionId?: string): Promise<{ taskId: string; sessionId: string }> {
    const sid = sessionId ? clean(sessionId, 160) : undefined
    return this.d.bridge.masterChat(clean(text, 16_000), attachments, sid || undefined)
  }

  /** List persisted WhatsApp Master console sessions (newest first). */
  listMasterSessions(): Promise<WaMasterSessionEntry[]> {
    return this.d.bridge.listMasterSessions()
  }

  /** Create a new persisted WhatsApp Master console session. */
  createMasterSession(title?: string): Promise<WaMasterSessionEntry> {
    const t = title !== undefined ? clean(title, 120) : undefined
    return this.d.bridge.createMasterSession(t || undefined)
  }

  /** Load a persisted WhatsApp Master console session and its transcript. */
  loadMasterSession(sessionId: string): Promise<{ session: WaMasterSessionEntry | null; messages: SessionMessage[] }> {
    return this.d.bridge.loadMasterSession(clean(sessionId, 160))
  }

  /** Permanently delete a persisted WhatsApp Master console session. */
  deleteMasterSession(sessionId: string): Promise<{ ok: boolean }> {
    return this.d.bridge.deleteMasterSession(clean(sessionId, 160))
  }

  /** The owner sends a message to a WhatsApp chat from the desktop composer. */
  ownerSend(jid: string, text: string): Promise<{ delivered: boolean; mention: boolean }> {
    return this.d.bridge.ownerSend(normalizeJid(clean(jid, 160)), clean(text, 16_000))
  }
}

/** Trim and bound an untrusted string from the renderer. */
export function clean(v: unknown, max: number): string {
  return String(v ?? '').replace(/\u0000/g, '').trim().slice(0, max)
}

export function toHitDto(h: WaStoreHit): WaArchiveHit {
  return {
    chatJid: h.chatJid,
    ...(h.chatName ? { chatName: h.chatName } : {}),
    id: h.id,
    timestamp: h.timestamp,
    author: authorOf(h),
    sender: h.sender,
    content: h.content,
    ...(h.mediaType ? { mediaType: h.mediaType } : {}),
    ...(h.filename ? { filename: h.filename } : {})
  }
}

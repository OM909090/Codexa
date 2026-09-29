import { readFile, writeFile, mkdir, copyFile, stat } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import QRCode from 'qrcode'
import { createLogger, logEvent } from '@shared/logger'
import type {
  AgentEvent,
  WhatsAppContact,
  WhatsAppMediaBlob,
  WhatsAppMediaKind,
  WhatsAppMessage,
  WhatsAppState,
  WhatsAppStatus,
  WorkspaceId
} from '@shared/types'
import type {
  IChatService,
  IConfigService,
  IEventBus,
  IIdentityService,
  IMcpService,
  IProviderService,
  IWhatsAppService,
  WhatsAppPersistence
} from '../contracts'
import { perUserSubdir, workspaceRootDirs } from '../agent/tools/workspaceRoots'
import {
  buildWhatsAppTurnPrompt,
  isNoReply,
  renderOwnerVoiceBlock,
  selectContextLines,
  type WaContextMessage,
  type WaTurnSender
} from './whatsapp/waContext'
import { TRANSCRIPT_FILE, WaTranscriptWriter } from './whatsapp/waTranscripts'
import {
  handleModelCommand,
  isChatCommand,
  parseChatCommand,
  renderContextReport,
  type ContextSnapshot
} from './messaging/chatCommands'
import type { ChatAttachment } from '@shared/ipc'
import { dataSubdir } from '../core/paths'
import { transcribe, DEFAULT_STT_MODEL } from '../voice/stt/SpeechToText'
import { jidMeta } from './phoneCountry'
import {
  normalizeJid,
  isGroupJid,
  isBroadcastJid,
  isLidJid,
  isPhoneJid,
  phoneDigits,
  displayJid,
  jidUser,
  parseAgentDirective
} from './waJid'
import type { PathValidator } from '../security/PathValidator'
import { reportError } from '../core/ErrorReporter'
import { isEmptyAllowlist, isJidAllowed } from './whatsappGates'
import { emitChannelHealth, whatsAppStatusToHealth } from '../core/channelHealth'
import { CONTACT_ERROR_MESSAGE, contactStopNotice } from './contactMessages'
import { swallow } from '@shared/swallow'
import { deriveReplyStyle, renderReplyStyleBlock } from '@shared/replyStyle'
import { extractMentionJids, formatGroupRoster } from './messaging/waMentions'
import type { WhatsAppMcpRuntime, WaRuntimeEvent, WaRuntimeMessage, WaSendMediaType } from './whatsapp/waRuntime'
import { authorOf, type WaAuthor, type WhatsAppStoreReader, type WaStoreMessage } from './whatsapp/waStore'

const log = createLogger('whatsapp')

/** Max UTF-16 code units per outbound WhatsApp message chunk. */
const WA_MAX = 4000
/** Placeholder posted while the agent works; EDITED into the final reply on done. */
const THINKING_TEXT = '💭 Thinking…'
/** After the owner replies to a thread themselves, pause auto-reply this long. */
const TAKEOVER_COOLDOWN_MS = 5 * 60_000
/** Upper bound on inbound text handed to a turn (inbound bypasses IPC clamp). */
const MAX_INBOUND_CHARS = 8000
/** Cap on an inbound image/doc we download + forward to the model. */
const MAX_INBOUND_MEDIA_BYTES = 16 * 1024 * 1024
/** Cap on media downloaded for INLINE VIEWING in the workspace (as a data URL).
 *  Larger than the model cap — the owner explicitly asked to see it — but still
 *  bounded so a huge video can't be base64'd into the renderer. */
const MAX_VIEW_MEDIA_BYTES = 48 * 1024 * 1024
/** Cap on an inbound voice note / audio clip we download + transcribe. */
const MAX_INBOUND_AUDIO_BYTES = 25 * 1024 * 1024
/** Idle (not hard) per-task watchdog: fires only when a turn goes fully silent. */
const LANE_WATCHDOG_MS = 5 * 60_000
/** Consecutive turn failures that mark a JID suspect / quarantine it. */
const SUSPECT_STREAK = 2
const QUARANTINE_STREAK = 3
/** Sliding-window auto-reply rate cap per JID (loop / flood guard). */
const MAX_REPLIES_PER_WINDOW = 8
const RATE_WINDOW_MS = 60_000
/** Durable per-JID outbox cap. */
const MAX_QUEUED_PER_JID = 20
/** Streamed-reply buffer cap per task. */
const MAX_TASK_BUF_CHARS = 64_000
/** Backfill cooldown so repeated connects can't re-scan the whole store. */
const BACKFILL_COOLDOWN_MS = 30_000
/** How many recent messages the reply-style profile is measured over. */
const STYLE_SAMPLE_DEPTH = 60
/** How long a derived style profile is reused before being re-measured. A chat's
 *  register barely moves inside a single sitting, and re-deriving it opens the
 *  synced store on every single turn for no new information. */
const STYLE_CACHE_TTL_MS = 5 * 60_000
/** Bound on cached style profiles (a 24/7 bridge sees many threads). */
const MAX_STYLE_CACHE = 500
/** Most messages a "since your last reply" delta carries before pointing at the transcript. */
const MAX_DELTA_LINES = 60
/** Owner-voice sampling: his own messages in this chat, then across all chats. */
const OWNER_VOICE_CHAT_SAMPLES = 40
const OWNER_VOICE_GLOBAL_SAMPLES = 120
/** Minimum spacing between full transcript sweeps (history syncs arrive in bursts). */
const TRANSCRIPT_SWEEP_COOLDOWN_MS = 60_000
/** On-demand older-history requests per app run, their spacing and batch size. */
const DEEP_HISTORY_MAX_CHATS = 40
const DEEP_HISTORY_SPACING_MS = 3_000
const DEEP_HISTORY_BATCH = 100
/** Bound on remembered inbound message → sender JID (for reactions / quotes). */
const MAX_RECENT_SENDERS = 4_000
/** Workspaces the whatsapp MCP server's tools are offered to: the owner's
 *  `assistant` AND the reactive `whatsapp` agent itself — so, when a contact
 *  messages, the agent can pull proper context (recent messages, last
 *  interaction, who the contact is) BEFORE replying. */
const MCP_WORKSPACES: WorkspaceId[] = ['assistant', 'whatsapp']
/** whatsapp-mcp SEND tools are withheld from the agent: an auto-reply already
 *  goes out through the bridge, and any explicit outbound uses the curated
 *  builtin `whatsapp_send_*` tools (which also close the agent-comm relay
 *  round-trip). Exposing only the READ/context tools gives the agent everything
 *  it needs to ground a reply without a second, competing send path. */
const MCP_TOOL_DENY = ['send_message', 'send_file', 'send_audio_message']
/** whatsapp-mcp READ tools the reactive agent may call WITHOUT an approval
 *  prompt. A contact-driven WhatsApp turn has NO owner present to approve, and
 *  MCP tools fail closed to "destructive" → in this third-party workspace that
 *  is an automatic DENY (the "refused destructive tool … no owner is present"
 *  log). These are all pure reads of the owner's OWN synced WhatsApp store, so
 *  the agent can ground a reply (who is this, what did we last say, fetch a
 *  referenced attachment) before answering. Send/write tools are NOT listed —
 *  they remain denied (MCP_TOOL_DENY) and the builtin whatsapp_send_* path,
 *  which is the real send surface, stays approval-gated as before. */
const MCP_TOOL_READONLY = [
  'search_contacts',
  'list_messages',
  'list_chats',
  'get_chat',
  'get_direct_chat_by_contact',
  'get_contact_chats',
  'get_last_interaction',
  'get_message_context',
  'download_media'
]

/** The subset of the runtime constructor deps the bridge needs (kept optional so
 *  the durable-outbox / quarantine unit tests can construct the bridge with no
 *  transport at all — no process is ever spawned unless the workspace connects). */
export interface WhatsAppBridgeDeps {
  mcp?: IMcpService
  /** Model registry + context-window authority, backing the owner-only `/model`
   *  and `/context` chat commands. Optional: without it those commands answer
   *  "not available" instead of throwing. */
  provider?: IProviderService
  /** Owner + per-person profiles, so each turn can say who the owner is and what
   *  is already known about the person writing (per person, not per chat). */
  identity?: IIdentityService
  /** A chat's workspace folder (the file tools' per-chat working directory).
   *  When provided, the bridge also WRITES there: full transcripts, inbound
   *  media, and captured screenshots. Omitted in tests → nothing is written. */
  chatDir?: (jid: string) => string
}

/** What the bridge knows about the turn currently running in a chat. Tools read
 *  it to act on "the message I am answering" and "the person who wrote it". */
export interface WhatsAppTurnInfo {
  chatJid: string
  messageId?: string
  senderJid: string
  senderName: string
  isOwner: boolean
  isGroup: boolean
}

/**
 * WhatsApp workspace connector — now backed by the lharries/whatsapp-mcp Go
 * bridge (whatsmeow) instead of Baileys.
 *
 * The transport (device pairing, message store, media, sending) lives in a
 * supervised Go process ({@link WhatsAppMcpRuntime}); its Python MCP server is
 * registered with {@link IMcpService} so all `mcp__whatsapp__*` tools are
 * available to the owner. This class keeps the ENTIRE reactive workspace on top:
 * per-JID FIFO sessions routed through the shared Agent Core, the owner
 * allowlist, group `@mention` activation, corrupted-session quarantine, the
 * durable outbox + dead-letters, streamed replies, and the live UI state pushed
 * on the bus — so the desktop behaviour is preserved while the wire protocol
 * changes underneath.
 */
export class WhatsAppBridge implements IWhatsAppService {
  private statusValue: WhatsAppStatus = 'disconnected'
  private qr: string | undefined
  private me: { jid: string; name: string } | undefined
  /** The linked account's privacy id (LID-addressed groups mention it by this). */
  private meLid: string | undefined

  private runtime: WhatsAppMcpRuntime | null = null
  private reader: WhatsAppStoreReader | null = null
  private connecting = false
  private mcpRegistered = false

  private readonly contactMap = new Map<string, WhatsAppContact>()
  private readonly groupInfoCache = new Map<
    string,
    { jid: string; subject: string; count: number; participants: Array<{ jid: string; user: string; name: string; isAdmin: boolean }> }
  >()
  private contactsEmitTimer: ReturnType<typeof setTimeout> | null = null
  private readonly paused = new Set<string>()
  private readonly takeoverUntil = new Map<string, number>()
  private readonly failStreak = new Map<string, number>()
  private readonly quarantined = new Set<string>()
  private readonly replyTimes = new Map<string, number[]>()
  private readonly sentMessageIds = new Set<string>()

  // Per-JID serialization lanes + in-flight task bookkeeping.
  private readonly lanes = new Map<string, Promise<void>>()
  private readonly taskChat = new Map<string, string>()
  private readonly taskBuf = new Map<string, string>()
  private readonly taskResolve = new Map<string, () => void>()
  private readonly taskThinking = new Map<string, { id: string; jid: string }>()
  private readonly laneWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly taskOriginal = new Map<string, string>()

  private readonly outboundQueue = new Map<string, string[]>()
  private readonly reportedPersistenceErrors = new Map<string, number>()

  private unsubBus: (() => void) | null = null
  private activeEnabled = false
  private warnedEmptyAllowlist = false
  private lastHealthKey = ''
  private backfilling = false
  private lastBackfillAt = 0
  /** Per-JID measured reply-style profile (see `@shared/replyStyle`), cached for
   *  {@link STYLE_CACHE_TTL_MS}. This is what calibrates reply LENGTH to the chat
   *  instead of leaving "be brief" to the model's imagination. */
  private readonly styleCache = new Map<string, { at: number; block: string }>()
  /** Latest `context_breakdown` per JID, for the `/context` command. Kept per CHAT
   *  rather than per task because the command is typed between turns, once the task
   *  that produced the reading has already been cleaned up. */
  private readonly contextByJid = new Map<string, ContextSnapshot>()
  /** Newest store timestamp already shown to the agent per chat this run — the
   *  cut line for the next turn's "since your last reply" delta. Absent ⇒ the
   *  next turn gets a history SEED instead. */
  private readonly lastSeen = new Map<string, number>()
  /** The turn currently (or most recently) running in each chat. */
  private readonly turnInfo = new Map<string, WhatsAppTurnInfo>()
  /** Newest tool-returned image per chat, saved to disk so it can be SENT. */
  private readonly lastCapture = new Map<string, string>()
  private readonly capturePending = new Map<string, Promise<void>>()
  /** Inbound message id → full sender JID (WhatsApp needs it to react/quote in groups). */
  private readonly recentSenders = new Map<string, string>()
  /** Per-chat owner-voice blocks (cached like the style profile). */
  private readonly voiceCache = new Map<string, { at: number; block: string }>()
  private globalVoice: { at: number; samples: string[] } | null = null
  /** Chats already asked for older history this run. */
  private readonly historyRequested = new Set<string>()
  private deepHistoryRunning = false
  private lastTranscriptSweep = 0
  private transcripts: WaTranscriptWriter | null = null

  constructor(
    private readonly config: IConfigService,
    private readonly chat: IChatService,
    private readonly bus: IEventBus,
    private readonly store: WhatsAppPersistence | null = null,
    private readonly paths?: PathValidator,
    private readonly deps: WhatsAppBridgeDeps = {}
  ) {}

  private get mcp(): IMcpService | undefined {
    return this.deps.mcp
  }

  private get provider(): IProviderService | undefined {
    return this.deps.provider
  }

  private get identity(): IIdentityService | undefined {
    return this.deps.identity
  }

  /** A chat's workspace folder — the per-chat directory the agent's file tools
   *  use (same derivation as `perUserSubdir`), where transcripts and media live. */
  chatFolder(jid: string): string {
    const resolved = normalizeJid(jid)
    return this.deps.chatDir
      ? this.deps.chatDir(resolved)
      : join(workspaceRootDirs(homedir()).whatsapp, perUserSubdir('whatsapp', resolved))
  }

  /** The owner's name as the agent should use it: his saved profile first, then
   *  his WhatsApp push name. */
  ownerName(): string {
    const o = this.identity?.getOwner()
    const saved = o?.callMe?.trim() || o?.name?.trim()
    if (saved) return saved
    const push = this.me?.name?.trim()
    return push && push !== 'WhatsApp' ? push : 'your owner'
  }

  private ownerPhone(): string | undefined {
    const jid = this.me?.jid
    return jid && isPhoneJid(jid) ? phoneDigits(jid) || undefined : undefined
  }

  /** The running (or last) turn of a chat: which message is being answered and
   *  who wrote it. Tools use this for reactions, quotes and per-person memory. */
  currentTurn(chatJid: string): WhatsAppTurnInfo | undefined {
    return this.turnInfo.get(normalizeJid(chatJid))
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────
  async start(): Promise<void> {
    this.activeEnabled = this.config.get().whatsapp.enabled
    this.loadPersistedContacts()
    this.loadPersistedOutbound()
    if (this.deps.chatDir && !this.transcripts) {
      this.transcripts = new WaTranscriptWriter({
        dirFor: (jid) => this.chatFolder(jid),
        listAll: (jid) => this.reader?.listAllMessages(jid) ?? [],
        describe: (jid) => this.describeForTranscript(jid)
      })
    }
    this.transcripts?.resume()
    if (!this.unsubBus) this.unsubBus = this.bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent))
    if (this.activeEnabled) await this.connect().catch((err) => log.error('whatsapp auto-connect failed', err))
  }

  async stop(): Promise<void> {
    if (this.unsubBus) {
      this.unsubBus()
      this.unsubBus = null
    }
    if (this.contactsEmitTimer) {
      clearTimeout(this.contactsEmitTimer)
      this.contactsEmitTimer = null
    }
    this.cancelTrackedTasks()
    this.transcripts?.stop()
    if (this.runtime) await this.runtime.stop().catch(() => undefined)
    // The channel is going down — surface the transition on the health spine.
    this.setStatus('disconnected')
  }

  async reconfigure(): Promise<void> {
    const enabled = this.config.get().whatsapp.enabled
    if (enabled === this.activeEnabled) return
    this.activeEnabled = enabled
    if (enabled) await this.connect().catch((err) => log.error('whatsapp reconfigure connect failed', err))
    else {
      if (this.runtime) await this.runtime.stop().catch(() => undefined)
      this.setStatus('disconnected')
    }
  }

  async connect(): Promise<void> {
    if (this.connecting) return
    this.connecting = true
    this.activeEnabled = true
    try {
      this.setStatus('connecting')
      const rt = await this.ensureRuntime()
      if (!rt) {
        this.setStatus('disconnected')
        return
      }
      const ready = await rt.start()
      if (!ready.ok) {
        reportError(this.bus, {
          code: 'whatsapp.connect_failed',
          source: 'whatsapp',
          severity: 'warning',
          userMessage: `WhatsApp could not start its bridge: ${ready.reason ?? 'unknown error'}.`,
          recoverable: true
        })
        this.setStatus('disconnected')
        return
      }
      // The REST port is known now — register the MCP server so mcp__whatsapp__*
      // tools become available to the owner's agent.
      this.registerMcp()
    } finally {
      this.connecting = false
    }
  }

  /** Unlink: stop + wipe the local session/message store and all local state. */
  async disconnect(): Promise<void> {
    this.activeEnabled = false
    if (this.runtime) await this.runtime.wipe().catch(() => undefined)
    this.me = undefined
    this.qr = undefined
    // The store file is being wiped; drop the reader so nothing reads a deleted db.
    this.reader = null
    this.lastSeen.clear()
    this.turnInfo.clear()
    this.recentSenders.clear()
    this.voiceCache.clear()
    this.globalVoice = null
    this.historyRequested.clear()
    this.contactMap.clear()
    this.groupInfoCache.clear()
    this.paused.clear()
    this.takeoverUntil.clear()
    this.replyTimes.clear()
    this.quarantined.clear()
    this.failStreak.clear()
    this.cancelTrackedTasks()
    this.outboundQueue.clear()
    try {
      this.store?.clearAll()
    } catch (err) {
      log.error('failed to clear whatsapp store', err)
    }
    if (this.mcp) {
      try {
        await this.mcp.disconnect('whatsapp')
      } catch {
        /* best-effort */
      }
    }
    this.mcpRegistered = false
    this.setStatus('logged_out')
    this.emitContacts()
  }

  private async ensureRuntime(): Promise<WhatsAppMcpRuntime | null> {
    if (this.runtime) return this.runtime
    try {
      const mod = await import('./whatsapp/waRuntime')
      this.runtime = new mod.WhatsAppMcpRuntime((e) => this.onRuntimeEvent(e))
      return this.runtime
    } catch (err) {
      log.error('failed to initialize whatsapp runtime', err)
      return null
    }
  }

  private async ensureReader(): Promise<WhatsAppStoreReader | null> {
    if (!this.runtime) return null
    if (!this.reader) {
      try {
        const mod = await import('./whatsapp/waStore')
        this.reader = new mod.WhatsAppStoreReader(this.runtime.messagesDbPath)
      } catch (err) {
        log.error('failed to initialize whatsapp store reader', err)
        return null
      }
    }
    return this.reader
  }

  private registerMcp(): void {
    if (this.mcpRegistered || !this.mcp || !this.runtime) return
    this.mcpRegistered = true
    const spec = {
      command: 'uv',
      args: ['--directory', this.runtime.serverDir, 'run', 'main.py'],
      env: {
        WHATSAPP_API_BASE_URL: this.runtime.apiBaseUrl,
        WHATSAPP_MESSAGES_DB: this.runtime.messagesDbPath
      },
      workspaces: MCP_WORKSPACES,
      toolDeny: MCP_TOOL_DENY,
      toolReadOnly: MCP_TOOL_READONLY
    }
    void this.mcp.connect('whatsapp', 'WhatsApp', spec).catch((err) => {
      this.mcpRegistered = false
      log.warn('whatsapp MCP server connect failed', err)
    })
  }

  // ── runtime events ─────────────────────────────────────────────────────────
  private onRuntimeEvent(e: WaRuntimeEvent): void {
    switch (e.type) {
      case 'qr':
        void QRCode.toDataURL(e.code)
          .then((url) => {
            this.qr = url
            this.setStatus('qr')
          })
          .catch(() => {
            this.qr = undefined
            this.setStatus('qr')
          })
        break
      case 'connected':
        this.qr = undefined
        this.me = { jid: normalizeJid(e.jid), name: e.pushName?.trim() || 'WhatsApp' }
        this.meLid = e.lid ? normalizeJid(e.lid) : undefined
        if (this.statusValue !== 'connected') {
          this.setStatus('connected')
          log.info('whatsapp connected as', this.me.name)
        }
        void this.onConnected()
        break
      case 'logged_out':
        this.me = undefined
        this.qr = undefined
        this.setStatus('logged_out')
        break
      case 'qr_timeout':
        this.setStatus('disconnected')
        break
      case 'disconnected':
        if (this.statusValue === 'connected') this.setStatus('connecting')
        break
      case 'process_exit':
        if (this.activeEnabled && this.statusValue === 'connected') this.setStatus('connecting')
        break
      case 'history_synced':
        void this.syncContactsFromStore()
        void this.backfillHistory()
        void this.sweepTranscripts()
        break
      case 'message':
        this.onInbound(e)
        break
      case 'message_edit':
      case 'message_revoke':
        this.transcripts?.schedule(normalizeJid(e.chatJid))
        break
      case 'reaction':
        // An emoji tap is not a message: never a turn, but it IS signal. Remember
        // who reacted so a later turn's history reads naturally.
        if (e.emoji && !e.fromMe) {
          logEvent('whatsapp', 'inbound.reaction', { jid: redactJid(normalizeJid(e.chatJid)) }, 'debug')
        }
        break
      default:
        break
    }
  }

  private async onConnected(): Promise<void> {
    this.flushOutbound()
    await this.syncContactsFromStore()
    await this.backfillHistory()
    await this.sweepTranscripts(true)
    void this.deepHistorySync()
  }

  /**
   * Write the full transcript of every chat into its workspace folder (see
   * {@link WaTranscriptWriter}). Throttled — history syncs arrive in bursts —
   * and incremental: unchanged chats are skipped.
   */
  private async sweepTranscripts(force = false): Promise<void> {
    const writer = this.transcripts
    if (!writer || this.config.get().whatsapp.syncTranscripts === false) return
    const now = Date.now()
    if (!force && now - this.lastTranscriptSweep < TRANSCRIPT_SWEEP_COOLDOWN_MS) {
      // Coalesce: one more sweep once the cooldown passes.
      const wait = TRANSCRIPT_SWEEP_COOLDOWN_MS - (now - this.lastTranscriptSweep)
      setTimeout(() => void this.sweepTranscripts(true), wait).unref?.()
      return
    }
    this.lastTranscriptSweep = now
    const reader = await this.ensureReader()
    if (!reader) return
    try {
      const jids = reader
        .listChats({ withMessagesOnly: true })
        .map((c) => normalizeJid(c.jid))
        .filter((j) => j && !isBroadcastJid(j))
      const written = await writer.writeAll([...new Set(jids)])
      if (written > 0) logEvent('whatsapp', 'transcripts.written', { chats: written }, 'info')
    } catch (err) {
      log.warn('whatsapp transcript sweep failed', err)
    }
  }

  private scheduleTranscript(jid: string): void {
    if (this.config.get().whatsapp.syncTranscripts === false) return
    this.transcripts?.schedule(normalizeJid(jid))
  }

  /** What a transcript needs to label a chat's rows. */
  private describeForTranscript(jid: string): {
    jid: string
    title: string
    kind: 'dm' | 'group'
    ownerName: string
    speakerOf: (m: WaStoreMessage) => string
    authorOf: (m: WaStoreMessage) => WaAuthor
  } | null {
    const group = isGroupJid(jid)
    const contact = this.contactMap.get(jid)
    const title = contact?.name || (group ? 'Group chat' : this.computeDisplay(jid))
    const legacy = this.legacyAgentTexts(jid)
    return {
      jid,
      title,
      kind: group ? 'group' : 'dm',
      ownerName: this.ownerName(),
      speakerOf: (m) => (group ? this.senderName(this.senderJidOf(m, jid)) : title),
      authorOf: (m) => this.authorOfRow(m, legacy)
    }
  }

  /**
   * Pull OLDER history for the most active chats, one on-demand request per chat
   * per run, spaced out. WhatsApp only pushes a bounded window at link time; this
   * is how older messages reach the store (and so the transcripts) afterwards.
   */
  private async deepHistorySync(): Promise<void> {
    const wa = this.config.get().whatsapp
    if (wa.deepHistorySync === false || this.deepHistoryRunning || !this.runtime) return
    const reader = await this.ensureReader()
    if (!reader) return
    this.deepHistoryRunning = true
    try {
      const chats = reader
        .listChats({ withMessagesOnly: true })
        .map((c) => c.jid)
        .filter((j) => j && !isBroadcastJid(j) && !this.historyRequested.has(j))
        .slice(0, DEEP_HISTORY_MAX_CHATS)
      for (const jid of chats) {
        if (!this.isConnected() || !this.runtime) break
        this.historyRequested.add(jid)
        const res = await this.runtime.requestHistory(jid, DEEP_HISTORY_BATCH)
        if (!res.ok) logEvent('whatsapp', 'history.request_failed', { jid: redactJid(jid), reason: res.message }, 'debug')
        await new Promise((r) => setTimeout(r, DEEP_HISTORY_SPACING_MS))
      }
    } catch (err) {
      log.warn('whatsapp deep history sync failed', err)
    } finally {
      this.deepHistoryRunning = false
    }
  }

  /** Build the contact/chat list from the Go bridge's synced store. */
  private async syncContactsFromStore(): Promise<void> {
    const reader = await this.ensureReader()
    if (!reader) return
    try {
      let changed = false
      // Only chats with REAL history become contacts. whatsmeow syncs a `chats`
      // row for far more than the owner's conversations (status feeds, contacts
      // never messaged, privacy `@lid` aliases); mapping every row is what filled
      // the list with hundreds of nameless numbers. Message-backed chats are the
      // actual address book.
      for (const chat of reader.listChats({ withMessagesOnly: true })) {
        const jid = normalizeJid(chat.jid)
        if (!jid || isBroadcastJid(jid)) continue
        // Skip privacy-`@lid` aliases in the bulk sync: they render as opaque
        // "WhatsApp user" duplicates of a real phone contact and are the bulk of
        // the noise. A live message from a LID still creates its contact on the
        // fly (onInbound → markEngaged), and identity collapses via `contact.lid`.
        if (isLidJid(jid)) continue
        if (isGroupJid(jid)) {
          if (this.upsertGroupContact(jid, chat.name || undefined, undefined, chat.lastMessageTime || undefined)) changed = true
          continue
        }
        const meta = jidMeta(jid)
        const existing = this.contactMap.get(jid)
        const keptName = existing?.name && !isNumericName(existing.name) ? existing.name : undefined
        const name = chat.name || keptName || this.computeDisplay(jid, meta.isLid ? undefined : meta.display)
        const contact: WhatsAppContact = {
          jid,
          name,
          status: 'engaged',
          lastActiveAt: chat.lastMessageTime || existing?.lastActiveAt || Date.now(),
          paused: this.paused.has(jid),
          quarantined: this.quarantined.has(jid),
          phone: meta.phone,
          country: meta.country,
          flag: meta.flag,
          kind: 'dm',
          lid: isLidJid(jid) ? jid : existing?.lid,
          display: this.computeDisplay(jid, name)
        }
        this.contactMap.set(jid, contact)
        this.persistContact(contact)
        changed = true
      }
      if (changed) this.emitContacts()
    } catch (err) {
      log.warn('whatsapp contact sync failed', err)
    }
  }

  /** Backfill recent per-thread history into our tables (persist-only, no bus
   *  flood) so the conversation panes + group context have history to show. */
  private async backfillHistory(): Promise<void> {
    if (this.backfilling) return
    const now = Date.now()
    if (now - this.lastBackfillAt < BACKFILL_COOLDOWN_MS) return
    this.backfilling = true
    this.lastBackfillAt = now
    try {
      const reader = await this.ensureReader()
      if (!reader) return
      // Every chat, not just the 40 most recent: the local table backs the
      // workspace panes and the pre-reader fallback for EVERY conversation.
      for (const chat of reader.listChats({ withMessagesOnly: true })) {
        const jid = normalizeJid(chat.jid)
        if (!jid || isBroadcastJid(jid)) continue
        const group = isGroupJid(jid)
        for (const m of reader.listMessages(chat.jid, 100)) {
          const body = m.content || (m.mediaType ? `[${m.mediaType}]` : '')
          if (!body || body === THINKING_TEXT) continue
          let text = body
          if (group) {
            text = `${this.groupSpeakerLabel(m, jid)}: ${body}`
          }
          this.persistMessage(
            { jid, direction: m.fromMe ? 'outbound' : 'inbound', text, createdAt: m.timestamp || Date.now() },
            m.id
          )
        }
        // Yield between chats: this runs on the main process and a large account
        // has hundreds of them.
        await new Promise<void>((r) => setImmediate(r))
      }
    } catch (err) {
      log.warn('whatsapp history backfill failed', err)
    } finally {
      this.backfilling = false
    }
  }

  // ── inbound ─────────────────────────────────────────────────────────────────
  /** Entry point for one inbound message from the Go bridge. */
  onInbound(evt: WaRuntimeMessage): void {
    const rawJid = evt.chatJid
    if (!rawJid || isBroadcastJid(rawJid)) return
    if (evt.isGroup || isGroupJid(rawJid)) {
      this.onGroupMessage(evt)
      return
    }
    const jid = normalizeJid(rawJid)
    const text = evt.content
    this.rememberSender(evt)
    this.scheduleTranscript(jid)

    if (evt.fromMe) {
      // Skip echoes of our own sends (tracked ids), else treat as owner takeover.
      if (evt.id && this.sentMessageIds.has(evt.id)) {
        this.sentMessageIds.delete(evt.id)
        return
      }
      // OWNER CONTROL COMMANDS (`/model`, `/context`). `fromMe` is set by the
      // authenticated device, so this is the one signal on WhatsApp that proves the
      // OWNER wrote the message — which is why commands are gated on it and not on
      // the allowlist. A contact cannot forge it, so they can never reach a command
      // that changes app-wide settings.
      //
      // Returning here also keeps the command from being misread as an owner
      // TAKEOVER: the owner was talking to Codexa, not stepping into the
      // conversation, so auto-reply must not go on cooldown.
      if (text && this.tryOwnerCommand(jid, text)) return
      // OWNER INSTRUCTION: the owner tagging the agent inside a DM ("@jarvis tell
      // her the price is 400") — or in his own "Message yourself" chat — is him
      // talking TO the agent, not taking the conversation over. Run a turn that
      // knows the words are the owner's, instead of going silent for 5 minutes.
      const wa = this.config.get().whatsapp
      const directive = text ? parseAgentDirective(text, (wa.agentTag ?? '').trim(), false) : null
      if (directive?.mentioned && !directive.hold && wa.enabled && wa.autoReply && !this.quarantined.has(jid)) {
        this.emitMessage({ jid, direction: 'outbound', text, createdAt: evt.timestamp || Date.now() }, evt.id)
        this.takeoverUntil.delete(jid)
        const request = directive.cleaned || text
        this.runOnLane(jid, () => this.process(jid, request, evt, { ownerInstruction: true }), text)
        return
      }
      if (text) {
        this.takeoverUntil.set(jid, Date.now() + TAKEOVER_COOLDOWN_MS)
        this.emitMessage({ jid, direction: 'outbound', text, createdAt: evt.timestamp || Date.now() }, evt.id)
      }
      return
    }

    // MEDIA THE AGENT CAN ACTUALLY FETCH.
    //
    // Two bugs lived here. (1) Only `image` and `audio` produced a prompt at all,
    // so a VIDEO, DOCUMENT, sticker or any other attachment fell through to the
    // "no_text" skip and the agent never ran — the contact got silence. (2) Even
    // for an image the agent was handed the bare label `[sent a photo]`, which
    // carries NO handle: `download_media` needs the message id + chat jid, so the
    // agent had a read tool it could not aim and reported that it could not read
    // the file. Both are fixed by naming the media AND passing the identifiers plus
    // an explicit fetch instruction.
    const mediaNote = this.inboundMediaNote(evt)
    // A caption keeps the text AND the fetch hint, so the agent can use both.
    const promptText = text ? (mediaNote ? `${text}\n\n${mediaNote}` : text) : mediaNote
    if (!promptText) {
      logEvent('whatsapp', 'inbound.skipped', { jid: redactJid(jid), reason: 'no_text' }, 'info')
      return
    }
    this.markEngaged(jid, evt.senderName)
    const media = mapMediaKind(evt.mediaType)
    const fresh = this.emitMessage(
      {
        jid,
        direction: 'inbound',
        // A media caption stays as the text; a captionless attachment keeps a
        // bracketed label so the (rare) media-unaware fallback view still reads,
        // while the media-aware UI hides the label and renders the attachment.
        text: text || (media ? `[${media}]` : ''),
        createdAt: evt.timestamp || Date.now(),
        ...(evt.id ? { waId: evt.id } : {}),
        ...(media ? { media } : {}),
        ...(evt.filename ? { mediaFilename: evt.filename } : {})
      },
      evt.id
    )
    if (!fresh) {
      logEvent('whatsapp', 'inbound.skipped', { jid: redactJid(jid), reason: 'duplicate' }, 'info')
      return
    }
    // The raw text goes to the turn (the envelope renders the media note itself);
    // the combined text is what a dead letter keeps.
    this.runOnLane(jid, () => this.process(jid, text ?? '', evt), promptText)
  }

  private onGroupMessage(evt: WaRuntimeMessage): void {
    const text = evt.content ?? ''
    const media = mapMediaKind(evt.mediaType)
    // A captionless photo / voice note / sticker is still a message: it used to be
    // dropped here outright (`if (!text) return`), so it never reached the
    // history, the transcript, or an active agent.
    if (!text && !media) return
    const gjid = normalizeJid(evt.chatJid)
    const fromMe = evt.fromMe
    this.rememberSender(evt)

    if (fromMe && evt.id && this.sentMessageIds.has(evt.id)) {
      this.sentMessageIds.delete(evt.id)
      return
    }
    this.scheduleTranscript(gjid)

    // Owner control commands work in groups too (same `fromMe` proof of identity),
    // and must never be forwarded to the group as conversation.
    if (fromMe && text && this.tryOwnerCommand(gjid, text)) return

    if (!fromMe) this.learnPushName(evt.sender, evt.senderName)
    const who = fromMe ? this.ownerName() : this.senderName(evt.sender, evt.senderName)
    logEvent('whatsapp', 'inbound.message', { jid: redactJid(gjid), kind: 'group', fromMe, chars: text.length })
    this.upsertGroupContact(gjid, evt.chatName || undefined, undefined, evt.timestamp || Date.now())
    this.emitMessage(
      {
        jid: gjid,
        direction: fromMe ? 'outbound' : 'inbound',
        text: `${who}: ${text || (media ? `[${media}]` : '')}`,
        createdAt: evt.timestamp || Date.now(),
        ...(evt.id ? { waId: evt.id } : {}),
        ...(media ? { media } : {}),
        ...(evt.filename ? { mediaFilename: evt.filename } : {})
      },
      evt.id
    )

    const wa = this.config.get().whatsapp
    if (!wa.enabled || !wa.autoReply) return
    if (this.quarantined.has(gjid)) return

    const tag = (wa.agentTag ?? '').trim()
    const dir = parseAgentDirective(text, tag, this.isSelfMentioned(evt))
    const active = !this.paused.has(gjid)

    if (dir.mentioned) {
      if (!fromMe && !wa.groupAllowAnyone) {
        log.info('whatsapp group mention from non-owner ignored (owner-only)', redactJid(gjid))
        return
      }
      if (dir.hold) {
        if (active) {
          this.setPaused(gjid, true)
          void this.send(gjid, `Okay — holding here. Mention me with "@${tag || 'me'} _resume" to bring me back.`)
        }
        return
      }
      if (!active) this.setPaused(gjid, false)
      // A bare tag carries no request; say so plainly rather than inventing one
      // in the sender's mouth (it used to read "Hi — how can I help the group?").
      const request =
        dir.cleaned ||
        (dir.resume
          ? '(they tagged you with _resume — you are active in this group again; acknowledge briefly)'
          : '(they tagged you without a message — greet briefly and ask what they need)')
      void this.refreshGroupInfo(gjid)
      this.enqueueGroup(gjid, request, who, text || request, evt, 'mentioned')
      return
    }

    if (!active || fromMe) return
    void this.refreshGroupInfo(gjid)
    this.enqueueGroup(gjid, text, who, text || `[${media ?? 'message'}]`, evt, 'ambient')
  }

  /**
   * Intercept an OWNER control command (`/model`, `/context`) typed into any of the
   * owner's own WhatsApp chats. Returns true when the text was a command and has
   * been handled — the caller must then stop processing it as conversation.
   *
   * Deliberately handled here, on the inbound path, rather than as an agent tool:
   * a command must not cost an agent turn (asking a model to change the model is
   * absurd and burns tokens), must work while another task is mid-flight, and must
   * be impossible for a contact to reach. Dispatch is fire-and-forget so the
   * synchronous inbound handler is never blocked by a send.
   */
  private tryOwnerCommand(jid: string, text: string): boolean {
    const cmd = parseChatCommand(text)
    if (!cmd || !isChatCommand(cmd.name)) return false
    void this.runOwnerCommand(jid, cmd.name, cmd.arg)
    return true
  }

  private async runOwnerCommand(jid: string, name: string, arg: string): Promise<void> {
    try {
      if (name === 'context') {
        await this.send(jid, renderContextReport(this.contextByJid.get(jid), this.config.get().provider.model.trim()))
        return
      }
      if (!this.provider) {
        await this.send(jid, 'Model switching is not available on this build.')
        return
      }
      await this.send(jid, await handleModelCommand({ provider: this.provider, config: this.config }, arg))
    } catch (err) {
      log.error('whatsapp owner command failed', name, err)
      // The apology send is the last chance to tell the owner anything, so its own
      // failure is reported rather than dropped — otherwise a broken command and a
      // broken transport look identical (total silence).
      try {
        await this.send(jid, 'Sorry — that command failed.')
      } catch (sendErr) {
        swallow(sendErr, 'whatsapp.command_apology_failed', { command: name }, 'warn')
      }
    }
  }

  private isSelfMentioned(evt: WaRuntimeMessage): boolean {
    if (!Array.isArray(evt.mentions) || evt.mentions.length === 0 || !this.me?.jid) return false
    const meNorm = normalizeJid(this.me.jid)
    const meUser = jidUser(meNorm)
    const lidUser = this.meLid ? jidUser(this.meLid) : ''
    return evt.mentions.some((j) => {
      const n = normalizeJid(j)
      return n === meNorm || jidUser(n) === meUser || (lidUser !== '' && jidUser(n) === lidUser)
    })
  }

  private enqueueGroup(
    groupJid: string,
    request: string,
    sender: string,
    original: string,
    evt: WaRuntimeMessage | undefined,
    engagement: 'mentioned' | 'ambient'
  ): void {
    this.runOnLane(groupJid, () => this.processGroup(groupJid, request, sender, evt, engagement), original)
  }

  /** Per-JID FIFO lane: same contact serializes, different contacts parallelize. */
  private runOnLane(jid: string, task: () => Promise<void>, original: string): void {
    const prev = this.lanes.get(jid) ?? Promise.resolve()
    const next = prev
      .then(task)
      .catch(async (err) => {
        log.error('lane error', redactJid(jid), err)
        this.recordTurnFailure(jid, err)
        reportError(this.bus, {
          code: 'whatsapp.turn_failed',
          source: 'whatsapp',
          severity: 'warning',
          userMessage: 'A WhatsApp message could not be processed. The contact was notified.',
          error: err,
          recoverable: true
        })
        await this.send(jid, 'Sorry — I could not process that message. Please try again.')
        this.deadLetter(jid, original, err instanceof Error ? err.message : typeof err === 'string' ? err : 'turn crashed')
      })
      .finally(() => {
        if (this.lanes.get(jid) === next) this.lanes.delete(jid)
      })
    this.lanes.set(jid, next)
  }

  private async process(
    jid: string,
    text: string,
    evt?: WaRuntimeMessage,
    opts: { ownerInstruction?: boolean } = {}
  ): Promise<void> {
    const wa = this.config.get().whatsapp
    const autoReply = wa.autoReply
    const ownerTurn = opts.ownerInstruction === true
    const takeoverExpiry = this.takeoverUntil.get(jid) ?? 0
    const onCooldown = takeoverExpiry > Date.now()
    if (takeoverExpiry !== 0 && !onCooldown) {
      this.takeoverUntil.delete(jid)
      if (this.takeoverUntil.size > 256) {
        const now = Date.now()
        for (const [k, until] of this.takeoverUntil) if (until <= now) this.takeoverUntil.delete(k)
      }
    }
    // The owner's own instruction is not held by the per-contact pause, the
    // takeover cooldown or the allowlist — those exist to control CONTACTS.
    if (!autoReply || this.quarantined.has(jid) || (!ownerTurn && (this.paused.has(jid) || onCooldown))) {
      const reason = !autoReply
        ? 'autoreply_off'
        : this.paused.has(jid)
          ? 'paused'
          : this.quarantined.has(jid)
            ? 'quarantined'
            : 'owner_takeover'
      logEvent('whatsapp', 'reply.held', { jid: redactJid(jid), reason }, 'info')
      return
    }
    if (!isEmptyAllowlist(wa)) this.warnedEmptyAllowlist = false
    if (!ownerTurn && !isJidAllowed(wa, jid)) {
      if (isEmptyAllowlist(wa) && !this.warnedEmptyAllowlist) {
        this.warnedEmptyAllowlist = true
        reportError(this.bus, {
          code: 'whatsapp.allowlist_empty',
          source: 'whatsapp',
          severity: 'warning',
          userMessage:
            'WhatsApp is connected but is not replying to anyone: no contacts are allow-listed. Add contacts to the WhatsApp allowlist (or turn on “reply to all”) in Settings to let the assistant respond.',
          recoverable: true
        })
      }
      logEvent('whatsapp', 'reply.held', { jid: redactJid(jid), reason: 'not_allowlisted', allowed: wa.allowedJids.length }, 'info')
      return
    }

    const now = Date.now()
    const recent = (this.replyTimes.get(jid) ?? []).filter((t) => now - t < RATE_WINDOW_MS)
    if (recent.length >= MAX_REPLIES_PER_WINDOW) {
      log.warn('whatsapp auto-reply rate cap hit; auto-pausing', redactJid(jid))
      logEvent('whatsapp', 'reply.held', { jid: redactJid(jid), reason: 'rate_capped', replies: recent.length }, 'warn')
      this.paused.add(jid)
      this.replyTimes.delete(jid)
      return
    }
    recent.push(now)
    this.replyTimes.set(jid, recent)

    const spoken = evt ? await this.transcribeInboundVoice(evt) : null
    const forAgent = spoken ? `[voice message, transcribed] ${spoken}` : text
    const clamped = forAgent.length > MAX_INBOUND_CHARS ? forAgent.slice(0, MAX_INBOUND_CHARS) : forAgent
    const contactName = this.contactMap.get(jid)?.name?.trim() || evt?.senderName?.trim() || this.computeDisplay(jid)
    const ownerName = this.ownerName()
    const sender: WaTurnSender = ownerTurn
      ? { name: ownerName, jid: this.me?.jid ?? jid, phone: this.ownerPhone(), isOwner: true }
      : {
          name: contactName,
          jid,
          phone: isPhoneJid(jid) ? phoneDigits(jid) || undefined : undefined,
          isOwner: false
        }
    this.turnInfo.set(jid, {
      chatJid: jid,
      messageId: evt?.id || undefined,
      senderJid: sender.jid,
      senderName: sender.name,
      isOwner: sender.isOwner,
      isGroup: false
    })
    const media = evt ? await this.prepareInboundMedia(evt, jid) : { attachment: null, note: '' }
    const prompt = this.buildTurnPrompt({
      kind: 'dm',
      jid,
      chatName: contactName,
      sender,
      text: clamped,
      evt,
      mediaNote: spoken ? '' : media.note,
      // EVERY turn: the measured register of this chat (the contact's) and how the
      // OWNER himself writes here. Without these the model has no calibration for
      // "short" or for "sounds like Om".
      contactStyle: ownerTurn ? '' : this.replyStyleBlock(jid, contactName),
      depth: wa.dmContextDepth ?? 40,
      ...(ownerTurn ? { engagement: 'owner-instruction' as const } : {})
    })
    const { taskId } = await this.chat.start('whatsapp', prompt, {
      conversationId: jid,
      ...(media.attachment ? { attachments: [media.attachment] } : {})
    })
    this.taskChat.set(taskId, jid)
    this.taskBuf.set(taskId, '')
    if (wa.thinkingIndicator !== 'none') await this.sendThinkingPlaceholder(jid, taskId)
    await this.awaitTaskWithWatchdog(taskId, jid, text)
  }

  /**
   * Assemble one turn's user message: situation + attribution legend, the
   * owner-voice and contact-style calibration, the history the agent has not
   * seen yet, and the new message. See {@link buildWhatsAppTurnPrompt}.
   */
  private buildTurnPrompt(input: {
    kind: 'dm' | 'group'
    jid: string
    chatName: string
    sender: WaTurnSender
    text: string
    evt?: WaRuntimeMessage
    mediaNote: string
    contactStyle: string
    depth: number
    roster?: string
    memberCount?: number
    engagement?: 'mentioned' | 'ambient' | 'owner-instruction'
  }): string {
    const { jid, evt } = input
    const ownerName = this.ownerName()
    const rows = this.readStoreMessages(jid, Math.max(input.depth, MAX_DELTA_LINES) + 40) ?? []
    const legacy = this.legacyAgentTexts(jid)
    const group = input.kind === 'group'
    const ctxRows: WaContextMessage[] = rows.map((m) => ({
      id: m.id,
      timestamp: m.timestamp,
      content: m.content,
      mediaType: m.mediaType,
      filename: m.filename,
      author: this.authorOfRow(m, legacy),
      speaker: group ? this.senderName(this.senderJidOf(m, jid)) : input.chatName
    }))
    // No store yet (first seconds after linking): fall back to the local table
    // so the first reply is still grounded.
    if (ctxRows.length === 0) ctxRows.push(...this.localContextRows(jid, input.chatName))
    const selection = selectContextLines(ctxRows, {
      currentId: evt?.id,
      lastSeen: this.lastSeen.get(jid),
      seedDepth: input.depth,
      maxDelta: MAX_DELTA_LINES
    })
    const newest = Math.max(selection.newestTs, evt?.timestamp ?? 0)
    if (newest > 0) this.lastSeen.set(jid, newest)
    if (this.lastSeen.size > 4000) {
      const oldest = this.lastSeen.keys().next().value
      if (oldest !== undefined) this.lastSeen.delete(oldest)
    }

    let known: string | undefined
    if (group && !input.sender.isOwner) known = this.knownAbout(input.sender.jid)
    const sender = known ? { ...input.sender, known } : input.sender
    const chatDir = this.chatFolder(jid)
    const quoted = evt?.quotedId ? { id: evt.quotedId, text: evt.quotedText ?? '' } : undefined

    return buildWhatsAppTurnPrompt({
      kind: input.kind,
      ownerName,
      ownerPhone: this.ownerPhone(),
      chatJid: jid,
      chatName: input.chatName,
      memberCount: input.memberCount,
      sender,
      messageId: evt?.id || undefined,
      text: input.text,
      timestamp: evt?.timestamp,
      mediaNote: input.mediaNote,
      quoted,
      engagement: input.engagement,
      chatDir,
      transcriptFile: this.config.get().whatsapp.syncTranscripts === false ? undefined : TRANSCRIPT_FILE,
      totalMessages: this.reader?.countMessages(jid) || undefined,
      context: selection,
      roster: input.roster,
      contactStyle: input.contactStyle,
      ownerVoice: this.ownerVoiceBlock(jid, ownerName)
    })
  }

  private async processGroup(
    groupJid: string,
    request: string,
    sender: string,
    evt: WaRuntimeMessage | undefined,
    engagement: 'mentioned' | 'ambient'
  ): Promise<void> {
    const wa = this.config.get().whatsapp
    if (!wa.autoReply || this.paused.has(groupJid) || this.quarantined.has(groupJid)) return

    const now = Date.now()
    const recent = (this.replyTimes.get(groupJid) ?? []).filter((t) => now - t < RATE_WINDOW_MS)
    if (recent.length >= MAX_REPLIES_PER_WINDOW) {
      log.warn('whatsapp group reply rate cap hit; auto-holding', redactJid(groupJid))
      this.setPaused(groupJid, true)
      this.replyTimes.delete(groupJid)
      void this.send(groupJid, "I'll step back for a moment — mention me again when you need me.")
      return
    }
    recent.push(now)
    this.replyTimes.set(groupJid, recent)

    const subject = this.contactMap.get(groupJid)?.name ?? 'this group'
    const info = this.groupInfo(groupJid)
    const roster = info ? formatGroupRoster(info.subject, info.count, info.participants) : ''
    const spokenReq = evt ? await this.transcribeInboundVoice(evt) : null
    const effectiveReq = spokenReq ? `[voice message, transcribed] ${spokenReq}` : request
    const clampedReq = effectiveReq.length > MAX_INBOUND_CHARS ? effectiveReq.slice(0, MAX_INBOUND_CHARS) : effectiveReq
    const fromOwner = evt?.fromMe === true
    const senderJid = fromOwner ? (this.me?.jid ?? '') : normalizeJid(evt?.sender || '')
    const turnSender: WaTurnSender = {
      name: fromOwner ? this.ownerName() : sender,
      jid: senderJid,
      phone: fromOwner ? this.ownerPhone() : isPhoneJid(senderJid) ? phoneDigits(senderJid) || undefined : undefined,
      isOwner: fromOwner
    }
    this.turnInfo.set(groupJid, {
      chatJid: groupJid,
      messageId: evt?.id || undefined,
      senderJid: evt?.sender || senderJid,
      senderName: turnSender.name,
      isOwner: fromOwner,
      isGroup: true
    })
    const media = evt ? await this.prepareInboundMedia(evt, groupJid) : { attachment: null, note: '' }
    const prompt = this.buildTurnPrompt({
      kind: 'group',
      jid: groupJid,
      chatName: subject,
      memberCount: info?.count,
      sender: turnSender,
      text: clampedReq,
      evt,
      mediaNote: spokenReq ? '' : media.note,
      contactStyle: this.replyStyleBlock(groupJid, 'this group'),
      depth: wa.groupContextDepth ?? 50,
      roster,
      engagement
    })

    const { taskId } = await this.chat.start('whatsapp', prompt, {
      conversationId: groupJid,
      ...(media.attachment ? { attachments: [media.attachment] } : {})
    })
    this.taskChat.set(taskId, groupJid)
    this.taskBuf.set(taskId, '')
    // Ambient participation must not flash a "Thinking…" bubble at the whole group
    // for a message the agent will most likely decide to leave alone.
    if (engagement === 'mentioned' && wa.thinkingIndicator !== 'none') await this.sendThinkingPlaceholder(groupJid, taskId)
    await this.awaitTaskWithWatchdog(taskId, groupJid, request)
  }

  // ── attribution ─────────────────────────────────────────────────────────────
  /**
   * Who a stored row is from. The Go bridge tags this device's sends with an
   * `origin`; rows from before that existed fall back to the local table, where
   * the agent's own sends were recorded WITHOUT a WhatsApp id (the owner's
   * phone-typed messages always carry one).
   */
  private authorOfRow(m: WaStoreMessage, legacyAgent: ReadonlySet<string>): WaAuthor {
    const a = authorOf(m)
    if (a !== 'owner' || m.origin) return a
    const body = (m.content ?? '').trim()
    if (body === THINKING_TEXT) return 'agent'
    return body && legacyAgent.has(body) ? 'agent' : 'owner'
  }

  private legacyAgentCache = new Map<string, { at: number; texts: Set<string> }>()

  /** Texts the agent sent in a chat before sends were origin-tagged. */
  private legacyAgentTexts(jid: string): ReadonlySet<string> {
    const hit = this.legacyAgentCache.get(jid)
    if (hit && Date.now() - hit.at < STYLE_CACHE_TTL_MS) return hit.texts
    const texts = new Set<string>()
    try {
      for (const m of this.store?.listMessages(jid) ?? []) {
        if (m.direction !== 'outbound' || m.waId) continue
        const t = m.text.trim()
        if (t) texts.add(t)
      }
    } catch {
      /* a read failure only weakens attribution of very old rows */
    }
    if (this.legacyAgentCache.size >= MAX_STYLE_CACHE) this.legacyAgentCache.clear()
    this.legacyAgentCache.set(jid, { at: Date.now(), texts })
    return texts
  }

  /** Full sender JID of a stored row (the store keeps only the user part for
   *  live group messages). */
  private senderJidOf(m: WaStoreMessage, chatJid: string): string {
    if (m.fromMe) return this.me?.jid ?? ''
    const known = this.recentSenders.get(m.id)
    if (known) return normalizeJid(known)
    const raw = (m.sender ?? '').trim()
    if (!raw) return isGroupJid(chatJid) ? '' : chatJid
    if (raw.includes('@')) return normalizeJid(raw)
    const phone = `${raw}@s.whatsapp.net`
    if (this.contactMap.has(phone)) return phone
    const lid = `${raw}@lid`
    if (this.contactMap.has(lid)) return lid
    return phone
  }

  /** Speaker label for a group row in the local table / UI. */
  private groupSpeakerLabel(m: WaStoreMessage, chatJid: string): string {
    const author = this.authorOfRow(m, this.legacyAgentTexts(chatJid))
    if (author === 'agent') return `${this.ownerName()} (assistant)`
    if (author === 'owner') return this.ownerName()
    return this.senderName(this.senderJidOf(m, chatJid))
  }

  private rememberSender(evt: WaRuntimeMessage): void {
    if (!evt.id || !evt.sender) return
    this.recentSenders.set(evt.id, evt.sender)
    if (this.recentSenders.size > MAX_RECENT_SENDERS) {
      const oldest = this.recentSenders.keys().next().value
      if (oldest !== undefined) this.recentSenders.delete(oldest)
    }
  }

  /** Context rows from the local table, for before the synced store is readable. */
  private localContextRows(jid: string, chatName: string): WaContextMessage[] {
    try {
      const group = isGroupJid(jid)
      return (this.store?.listMessages(jid) ?? []).slice(-60).map((m, i) => {
        const speakerMatch = group ? /^([^:\n]{1,40}):\s(.*)$/s.exec(m.text) : null
        return {
          id: m.waId ?? `local-${i}`,
          timestamp: m.createdAt,
          content: speakerMatch ? (speakerMatch[2] ?? '') : m.text,
          mediaType: '',
          author: m.direction === 'inbound' ? 'contact' : m.waId ? 'owner' : 'agent',
          speaker: speakerMatch ? (speakerMatch[1] ?? chatName) : chatName
        }
      })
    } catch {
      return []
    }
  }

  /** One-line "what we know about this person" from their own profile scope, so
   *  a participant is recognised in a group the same way as in their DM. */
  private knownAbout(personJid: string): string | undefined {
    if (!personJid || !this.identity) return undefined
    const p = this.identity.getProfile(`whatsapp#${normalizeJid(personJid)}`)
    if (!p) return undefined
    const bits = [
      p.name && `name ${p.name}`,
      p.callThem && `call them ${p.callThem}`,
      p.relation && `relation to ${this.ownerName()}: ${p.relation}`,
      p.notes && `notes: ${p.notes}`
    ].filter(Boolean)
    return bits.length > 0 ? bits.join('; ').slice(0, 400) : undefined
  }

  /**
   * How the OWNER writes — measured from his own messages in this chat (never
   * the agent's), falling back to his messages across all chats when this chat
   * has too few. Cached like the style block.
   */
  private ownerVoiceBlock(jid: string, ownerName: string): string {
    if (!this.reader) return ''
    const cached = this.voiceCache.get(jid)
    if (cached && Date.now() - cached.at < STYLE_CACHE_TTL_MS) return cached.block
    const legacy = this.legacyAgentTexts(jid)
    const own = (rows: WaStoreMessage[]): string[] =>
      rows.filter((m) => this.authorOfRow(m, legacy) === 'owner').map((m) => m.content)
    let block = renderOwnerVoiceBlock(ownerName, own(this.reader.listOwnerMessages(OWNER_VOICE_CHAT_SAMPLES, jid)), 'this chat')
    if (!block) {
      if (!this.globalVoice || Date.now() - this.globalVoice.at > 30 * 60_000) {
        this.globalVoice = {
          at: Date.now(),
          samples: this.reader
            .listOwnerMessages(OWNER_VOICE_GLOBAL_SAMPLES)
            .filter((m) => (m.content ?? '').trim() !== THINKING_TEXT)
            .map((m) => m.content)
        }
      }
      block = renderOwnerVoiceBlock(ownerName, this.globalVoice.samples, 'his chats', { minSamples: 8 })
    }
    if (this.voiceCache.size >= MAX_STYLE_CACHE) this.voiceCache.clear()
    this.voiceCache.set(jid, { at: Date.now(), block })
    return block
  }

  /**
   * The measured "write like this" block for a thread, or '' when there is not
   * enough history to measure honestly.
   *
   * Injected on EVERY turn, because it is calibration rather than context: the
   * history answers "what were we talking about", whereas this answers "how long
   * and in what register should this reply be" — a question every single turn
   * gets wrong by default. It is a few
   * short lines, and it is cached so the cost is one store read per thread per
   * five minutes.
   */
  private replyStyleBlock(jid: string, who: string): string {
    const cached = this.styleCache.get(jid)
    if (cached && Date.now() - cached.at < STYLE_CACHE_TTL_MS) return cached.block
    const style = deriveReplyStyle(this.inboundStyleSamples(jid, STYLE_SAMPLE_DEPTH))
    const block = style ? renderReplyStyleBlock(style, who) : ''
    if (this.styleCache.size >= MAX_STYLE_CACHE) {
      // Drop the oldest half (insertion order) rather than clearing outright, so
      // the busiest recent threads keep their profile.
      for (const key of [...this.styleCache.keys()].slice(0, Math.floor(MAX_STYLE_CACHE / 2))) {
        this.styleCache.delete(key)
      }
    }
    this.styleCache.set(jid, { at: Date.now(), block })
    return block
  }

  /**
   * Recent INBOUND message bodies for a thread, newest-last.
   *
   * Inbound only — deliberately. The outbound half of a WhatsApp thread contains
   * the agent's OWN previous replies, so measuring it would feed the agent's
   * verbosity back into its own length target and compound it every turn. See the
   * module docblock in `@shared/replyStyle`.
   */
  private inboundStyleSamples(jid: string, depth: number): string[] {
    const rows = this.readStoreMessages(jid, depth)
    if (rows && rows.length > 0) {
      return rows.filter((m) => !m.fromMe).map((m) => m.content ?? '')
    }
    // Fallback to the local table before the synced reader is up. Group rows are
    // speaker-prefixed there ("Alice: hey"); `deriveReplyStyle` strips that.
    try {
      return (this.store?.listMessages(jid) ?? [])
        .filter((m) => m.direction === 'inbound')
        .slice(-depth)
        .map((m) => m.text)
    } catch {
      return []
    }
  }

  /** Download + locally transcribe an inbound voice note (best-effort → text). */
  private async transcribeInboundVoice(evt: WaRuntimeMessage): Promise<string | null> {
    if (!this.runtime || evt.mediaType !== 'audio' || !evt.id) return null
    try {
      const path = await this.runtime.download(evt.id, evt.chatJid)
      if (!path) return null
      const buf = await readFile(path)
      if (!buf.length || buf.length > MAX_INBOUND_AUDIO_BYTES) return null
      const text = await transcribe(buf.toString('base64'), DEFAULT_STT_MODEL)
      return text?.trim() || null
    } catch (err) {
      log.warn('inbound voice transcription failed', err)
      return null
    }
  }

  /** A short label for an inbound attachment (used where no download happens). */
  private inboundMediaNote(evt: WaRuntimeMessage): string {
    const kind = (evt.mediaType || '').toLowerCase()
    if (!kind) return ''
    return `[sent ${mediaArticle(kind)}${evt.filename && kind === 'document' ? ` "${evt.filename}"` : ''}${evt.id ? ` · id ${evt.id}` : ''}]`
  }

  /**
   * Make an inbound attachment ACTUALLY readable by the agent before it replies:
   * download it, keep a copy in the chat's own folder (the bridge's cache lives
   * under the app data dir, which the file tools are not allowed to read — the
   * reason "download_media then read it" never worked), and attach what a vision
   * model can look at: the photo, a sticker, or a still frame of a GIF/video.
   * Returns the attachment (if any) plus a note naming the file and next steps.
   */
  private async prepareInboundMedia(
    evt: WaRuntimeMessage,
    chatJid: string
  ): Promise<{ attachment: ChatAttachment | null; note: string }> {
    const kind = (evt.mediaType || '').toLowerCase()
    if (!kind || !evt.id) return { attachment: null, note: '' }
    const who = evt.fromMe ? this.ownerName() : 'they'
    const label = `${who} sent ${mediaArticle(kind)}${evt.filename && kind === 'document' ? ` "${evt.filename}"` : ''}`
    const fetchHint = `fetch it with whatsapp_get_media (message_id "${evt.id}") if you need it`
    // Voice notes are transcribed separately; big videos are only fetched on demand.
    const eager = kind === 'image' || kind === 'sticker' || kind === 'gif' || (kind === 'document' && isForwardableWhatsAppDoc('', evt.filename))
    if (!eager || !this.runtime) {
      return { attachment: null, note: `[${label} · id ${evt.id} — ${fetchHint}]` }
    }
    try {
      const got = await this.fetchMedia(chatJid, evt.id, { kind, filename: evt.filename })
      if (!got) return { attachment: null, note: `[${label} · id ${evt.id} — download failed; ${fetchHint}]` }
      const saved = got.relPath ? ` — saved in this chat's folder as ${got.relPath}` : ''
      if (got.preview) {
        const what = kind === 'gif' ? 'a still frame of the GIF is attached' : kind === 'sticker' ? 'the sticker is attached' : 'it is attached'
        return {
          attachment: { name: got.name, mime: got.previewMime ?? 'image/png', kind: 'image', dataUrl: got.preview },
          note: `[${label}${saved}; ${what} — LOOK at it before replying, never guess what it shows]`
        }
      }
      if (kind === 'document' && got.size <= MAX_INBOUND_MEDIA_BYTES) {
        const buf = await readFile(got.path)
        const mime = guessMime(got.name, false)
        return {
          attachment: { name: got.name, mime, kind: 'file', dataUrl: `data:${mime};base64,${buf.toString('base64')}` },
          note: `[${label}${saved}; its content is attached — read it before replying]`
        }
      }
      return { attachment: null, note: `[${label}${saved} — open it with read_document/read_file before answering about it]` }
    } catch (err) {
      log.warn('inbound media preparation failed', err)
      return { attachment: null, note: `[${label} · id ${evt.id} — ${fetchHint}]` }
    }
  }

  /**
   * Download one message's media, copy it into the chat's folder (when this
   * bridge owns workspace folders) and build a vision preview for images,
   * stickers and GIF/video frames. Backs both inbound preparation and the
   * `whatsapp_get_media` tool.
   */
  async fetchMedia(
    chatJid: string,
    messageId: string,
    hint: { kind?: string; filename?: string } = {}
  ): Promise<{
    path: string
    relPath?: string
    name: string
    kind: string
    size: number
    preview?: string
    previewMime?: string
  } | null> {
    if (!this.runtime || !messageId) return null
    const jid = normalizeJid(chatJid)
    const row = hint.kind ? null : (this.reader?.getMessage(jid, messageId) ?? null)
    const kind = (hint.kind || row?.mediaType || '').toLowerCase()
    const src = await this.runtime.download(messageId, jid)
    if (!src) return null
    const name = basename(hint.filename || row?.filename || src)
    let path = src
    let relPath: string | undefined
    if (this.deps.chatDir) {
      const dir = join(this.chatFolder(jid), 'media')
      await mkdir(dir, { recursive: true })
      const target = join(dir, `${messageId.replace(/[^\w-]/g, '_')}_${name.replace(/[^\w.-]/g, '_')}`)
      await copyFile(src, target).catch(() => undefined)
      if (await stat(target).then((s) => s.size > 0, () => false)) {
        path = target
        relPath = `media/${basename(target)}`
      }
    }
    const size = await stat(path).then((s) => s.size, () => 0)
    let preview: string | undefined
    let previewMime: string | undefined
    if (size > 0 && size <= MAX_INBOUND_MEDIA_BYTES) {
      if (kind === 'image') {
        const mime = guessMime(name, true)
        preview = `data:${mime};base64,${(await readFile(path)).toString('base64')}`
        previewMime = mime
      } else if (kind === 'sticker' || kind === 'gif' || kind === 'video') {
        const still = await extractStillFrame(path)
        if (still) {
          preview = `data:image/png;base64,${still.toString('base64')}`
          previewMime = 'image/png'
        } else if (kind === 'sticker') {
          preview = `data:image/webp;base64,${(await readFile(path)).toString('base64')}`
          previewMime = 'image/webp'
        }
      }
    }
    return { path, ...(relPath ? { relPath } : {}), name, kind, size, ...(preview ? { preview, previewMime } : {}) }
  }

  // ── agent reply → outbound ─────────────────────────────────────────────────
  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return
    const jid = this.taskChat.get(ev.taskId)
    if (jid === undefined) return

    if (ev.type !== 'done' && ev.type !== 'error') this.bumpWatchdog(ev.taskId)

    // Keep the turn's token budget so `/context` can answer between turns — this is
    // the only place the figures the agent actually budgets against cross the bus.
    if (ev.type === 'context_breakdown') {
      this.contextByJid.set(jid, {
        contextWindow: ev.contextWindow,
        compactionThreshold: ev.compactionThreshold,
        historyTokens: ev.historyTokens ?? 0,
        historyTrigger: ev.historyTrigger ?? 0,
        systemPrompt: ev.systemPrompt,
        memory: ev.memory,
        skills: ev.skills,
        tools: ev.tools,
        mcp: ev.mcp,
        at: Date.now()
      })
      if (this.contextByJid.size > MAX_STYLE_CACHE) {
        const oldest = this.contextByJid.keys().next().value
        if (oldest !== undefined) this.contextByJid.delete(oldest)
      }
      return
    }

    // Any image a tool hands back during a WhatsApp turn (a browser screenshot,
    // a rendered chart, a generated picture) is kept as this chat's "last
    // capture", so the agent can send exactly what it just looked at with
    // whatsapp_send_media source "last_capture" — instead of having no file to send.
    if (ev.type === 'tool_result' && !ev.isError && Array.isArray(ev.images) && ev.images.length > 0) {
      const img = ev.images[ev.images.length - 1]
      if (img) {
        const key = normalizeJid(jid)
        const pending = this.saveCapture(key, img).finally(() => {
          if (this.capturePending.get(key) === pending) this.capturePending.delete(key)
        })
        this.capturePending.set(key, pending)
      }
      return
    }

    if (ev.type === 'text_delta') {
      const prevBuf = this.taskBuf.get(ev.taskId) ?? ''
      if (prevBuf.length < MAX_TASK_BUF_CHARS) {
        const nextBuf = prevBuf + ev.text
        this.taskBuf.set(
          ev.taskId,
          nextBuf.length > MAX_TASK_BUF_CHARS ? `${nextBuf.slice(0, MAX_TASK_BUF_CHARS)}\n… [reply truncated]` : nextBuf
        )
      }
    } else if (ev.type === 'done') {
      const buffered = (this.taskBuf.get(ev.taskId) ?? '').trim()
      const finalText = buffered || contactStopNotice(ev.reason) || ''
      this.recordTurnSuccess(jid)
      void this.deliverReply(ev.taskId, jid, finalText).finally(() => this.finishTask(ev.taskId))
    } else if (ev.type === 'error') {
      this.recordTurnFailure(jid, ev.message)
      void this.deliverReply(ev.taskId, jid, CONTACT_ERROR_MESSAGE).finally(() => this.finishTask(ev.taskId))
    }
  }

  private finishTask(taskId: string): void {
    this.taskChat.delete(taskId)
    this.taskBuf.delete(taskId)
    this.taskThinking.delete(taskId)
    this.taskOriginal.delete(taskId)
    const watchdog = this.laneWatchdogs.get(taskId)
    if (watchdog) {
      clearTimeout(watchdog)
      this.laneWatchdogs.delete(taskId)
    }
    const resolve = this.taskResolve.get(taskId)
    if (resolve) {
      this.taskResolve.delete(taskId)
      resolve()
    }
  }

  private awaitTaskWithWatchdog(taskId: string, jid: string, original: string): Promise<void> {
    return new Promise<void>((resolve) => {
      this.taskResolve.set(taskId, resolve)
      this.taskOriginal.set(taskId, original)
      this.armWatchdog(taskId, jid)
    })
  }

  private armWatchdog(taskId: string, jid: string): void {
    const watchdog = setTimeout(() => {
      if (!this.taskResolve.has(taskId)) return
      log.warn('whatsapp task watchdog fired (idle); cancelling + releasing lane', redactJid(jid))
      reportError(this.bus, {
        code: 'whatsapp.turn_timeout',
        source: 'whatsapp',
        severity: 'warning',
        userMessage: 'A WhatsApp conversation turn stalled with no progress and was cancelled.',
        recoverable: true
      })
      this.recordTurnFailure(jid, 'turn stalled (no progress)')
      try {
        this.chat.cancel(taskId)
      } catch {
        /* best-effort */
      }
      void this.send(jid, 'Sorry — that took too long to process and was cancelled. Please try again.')
      this.deadLetter(jid, this.taskOriginal.get(taskId) ?? '', 'turn stalled')
      this.finishTask(taskId)
    }, LANE_WATCHDOG_MS)
    this.laneWatchdogs.set(taskId, watchdog)
  }

  private bumpWatchdog(taskId: string): void {
    if (!this.laneWatchdogs.has(taskId)) return
    const jid = this.taskChat.get(taskId)
    if (jid === undefined) return
    const existing = this.laneWatchdogs.get(taskId)
    if (existing) clearTimeout(existing)
    this.laneWatchdogs.delete(taskId)
    this.armWatchdog(taskId, jid)
  }

  private async sendThinkingPlaceholder(jid: string, taskId: string): Promise<void> {
    if (!this.isConnected() || !this.runtime) return
    try {
      const res = await this.runtime.send({ recipient: jid, message: THINKING_TEXT })
      if (res.ok && res.id) {
        this.taskThinking.set(taskId, { id: res.id, jid })
        this.trackSent(res.id)
      }
    } catch (err) {
      log.warn('whatsapp thinking placeholder send failed', err)
    }
  }

  private async deliverReply(taskId: string, jid: string, text: string): Promise<void> {
    const ph = this.taskThinking.get(taskId)
    this.taskThinking.delete(taskId)
    // NO_REPLY (or an empty turn — e.g. the agent answered with a reaction or a
    // media send) means "send nothing". The "Thinking…" placeholder is then
    // withdrawn: it used to stay in the chat forever.
    if (isNoReply(text)) {
      if (ph && this.isConnected() && this.runtime && typeof this.runtime.revoke === 'function') {
        const res = await this.runtime.revoke(ph.jid, ph.id).catch(() => ({ ok: false, message: 'revoke failed' }))
        if (!res.ok) log.warn('whatsapp placeholder revoke failed', redactJid(jid), res.message)
      }
      logEvent('whatsapp', 'reply.silent', { jid: redactJid(jid) }, 'info')
      return
    }
    const body = this.withSignature(text.trim())
    if (!ph || !this.isConnected() || !this.runtime) {
      await this.send(jid, body)
      return
    }
    const chunks = chunkByCodepoints(body, WA_MAX)
    const first = chunks[0] ?? body
    const res = await this.runtime.send({ recipient: jid, message: first, editId: ph.id, origin: 'agent' })
    if (res.ok) {
      // The edit keeps the PLACEHOLDER's id — that is the message the chat shows.
      this.trackSent(ph.id)
      if (res.id) this.trackSent(res.id)
      this.emitMessage({ jid, direction: 'outbound', text: first, createdAt: Date.now(), byAgent: true, waId: ph.id }, ph.id)
      for (let i = 1; i < chunks.length; i++) {
        const c = chunks[i]
        if (c) await this.send(jid, c)
      }
    } else {
      await this.send(jid, body)
    }
  }

  /** Append the owner's configured signature (Settings → WhatsApp) to an agent
   *  reply, so people — and the owner himself — can tell the assistant's
   *  messages from his own. Empty by default. */
  private withSignature(text: string): string {
    const sig = (this.config.get().whatsapp.replySignature ?? '').trim()
    if (!sig || !text || text.endsWith(sig)) return text
    return `${text}\n${sig}`
  }

  /** Persist the newest tool-returned image of a chat's turn as its last capture. */
  private async saveCapture(jid: string, dataUrl: string): Promise<void> {
    const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(dataUrl)
    if (!m) return
    const ext = m[1]?.includes('png') ? '.png' : m[1]?.includes('webp') ? '.webp' : m[1]?.includes('gif') ? '.gif' : '.jpg'
    const buf = Buffer.from(m[2] ?? '', 'base64')
    if (!buf.length || buf.length > MAX_INBOUND_MEDIA_BYTES) return
    try {
      const dir = this.deps.chatDir ? join(this.chatFolder(jid), 'captures') : dataSubdir('whatsapp-tmp')
      await mkdir(dir, { recursive: true })
      const path = join(dir, `capture-${new Date().toISOString().replace(/[:.]/g, '-')}${ext}`)
      await writeFile(path, buf)
      this.lastCapture.set(normalizeJid(jid), path)
    } catch (err) {
      log.warn('whatsapp capture save failed', err)
    }
  }

  /** The newest image a tool returned during this chat's turns (see {@link saveCapture}).
   *  Waits for a save still in flight, so "screenshot, then send it" never races. */
  async lastCapturedImage(jid: string): Promise<string | null> {
    const key = normalizeJid(jid)
    await this.capturePending.get(key)?.catch(() => undefined)
    return this.lastCapture.get(key) ?? null
  }

  private cancelTrackedTasks(): void {
    for (const taskId of [...this.taskChat.keys()]) {
      try {
        this.chat.cancel(taskId)
      } catch {
        /* best-effort */
      }
      this.finishTask(taskId)
    }
    for (const timer of this.laneWatchdogs.values()) clearTimeout(timer)
    this.laneWatchdogs.clear()
    this.taskChat.clear()
    this.taskBuf.clear()
    this.taskThinking.clear()
    this.taskOriginal.clear()
    for (const resolve of this.taskResolve.values()) resolve()
    this.taskResolve.clear()
    this.lanes.clear()
  }

  // ── corrupted-session quarantine ───────────────────────────────────────────
  private recordTurnFailure(jid: string, reason?: unknown): void {
    if (this.quarantined.has(jid)) return
    const streak = (this.failStreak.get(jid) ?? 0) + 1
    this.failStreak.set(jid, streak)
    if (streak === SUSPECT_STREAK) {
      log.warn('whatsapp jid entered suspect state', redactJid(jid), `(${streak} consecutive failures)`)
    }
    if (streak >= QUARANTINE_STREAK) this.quarantine(jid, reason)
  }

  private recordTurnSuccess(jid: string): void {
    this.failStreak.delete(jid)
    if (this.quarantined.has(jid)) this.clearQuarantine(jid)
  }

  private quarantine(jid: string, reason?: unknown): void {
    if (this.quarantined.has(jid)) return
    this.quarantined.add(jid)
    this.failStreak.delete(jid)
    this.markQuarantined(jid, true)
    const detail = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : undefined
    reportError(this.bus, {
      code: 'whatsapp.quarantined',
      source: 'whatsapp',
      severity: 'warning',
      userMessage: 'A WhatsApp conversation was quarantined after repeated failures; auto-reply is paused for it until it recovers.',
      error: `${redactJid(jid)}${detail ? `: ${detail}` : ''}`,
      recoverable: true
    })
    try {
      this.chat.resetConversation('whatsapp', jid)
    } catch (err) {
      log.error('quarantine conversation reset failed', redactJid(jid), err)
    }
    log.warn('whatsapp jid quarantined', redactJid(jid))
  }

  private clearQuarantine(jid: string): void {
    if (!this.quarantined.delete(jid)) return
    this.failStreak.delete(jid)
    this.markQuarantined(jid, false)
    log.info('whatsapp jid quarantine cleared', redactJid(jid))
  }

  private markQuarantined(jid: string, quarantined: boolean): void {
    const c = this.contactMap.get(jid)
    if (c) {
      const next = { ...c, quarantined }
      this.contactMap.set(jid, next)
      this.persistContact(next)
    }
    this.emitContacts()
  }

  private deadLetter(jid: string, text: string, reason: string): void {
    if (!text) return
    try {
      this.store?.insertDeadLetter({ jid, text, reason, attempts: 1 })
      log.warn('whatsapp inbound turn dead-lettered', redactJid(jid), `(${reason})`)
    } catch (err) {
      log.error('dead-letter persist failed', redactJid(jid), err)
      this.reportPersistenceError('dead_letter', 'A failed WhatsApp message could not be saved to the dead-letter store.', err)
    }
  }

  // ── outbound transport ──────────────────────────────────────────────────────
  private async send(
    jid: string,
    text: string,
    opts: { replyTo?: string; replyToSender?: string } = {}
  ): Promise<boolean> {
    const body = text.trim()
    if (!body) return false
    if (!this.isConnected() || !this.runtime) {
      this.queueOutbound(jid, body)
      logEvent('whatsapp', 'outbound.deferred', { jid: redactJid(jid), chars: body.length, status: this.statusValue }, 'info')
      return false
    }
    const chunks = chunkByCodepoints(body, WA_MAX)
    let allOk = true
    for (const [i, c] of chunks.entries()) {
      const mentions = extractMentionJids(c)
      const res = await this.runtime.send({
        recipient: jid,
        message: c,
        origin: 'agent',
        // Only the first chunk quotes; the rest follow it.
        ...(i === 0 && opts.replyTo ? { replyTo: opts.replyTo, ...(opts.replyToSender ? { replyToSender: opts.replyToSender } : {}) } : {})
      })
      if (!res.ok) {
        this.queueOutbound(jid, c)
        allOk = false
        continue
      }
      if (res.id) this.trackSent(res.id)
      // The Go bridge turns "@<number>" tokens into real, notifying mentions.
      if (mentions.length > 0) logEvent('whatsapp', 'outbound.mentions', { jid: redactJid(jid), count: mentions.length }, 'debug')
      this.emitMessage(
        { jid, direction: 'outbound', text: c, createdAt: Date.now(), byAgent: true, ...(res.id ? { waId: res.id } : {}) },
        res.id
      )
    }
    return allOk
  }

  private queueOutbound(jid: string, text: string): void {
    const q = this.outboundQueue.get(jid) ?? []
    if (q.length >= MAX_QUEUED_PER_JID) q.shift()
    q.push(text)
    this.outboundQueue.set(jid, q)
    this.persistOutbound(jid)
  }

  private flushOutbound(): void {
    if (!this.isConnected()) return
    for (const [jid, texts] of [...this.outboundQueue]) {
      this.outboundQueue.delete(jid)
      this.persistOutbound(jid)
      for (const t of texts) void this.send(jid, t)
    }
  }

  private trackSent(id: string): void {
    if (!id) return
    this.sentMessageIds.add(id)
    if (this.sentMessageIds.size > 2000) {
      // Bounded: drop the oldest half (insertion order) so a 24/7 bridge can't grow it forever.
      const keep = [...this.sentMessageIds].slice(-1000)
      this.sentMessageIds.clear()
      for (const k of keep) this.sentMessageIds.add(k)
    }
  }

  // ── IWhatsAppService / media-sender surface ──────────────────────────────────
  state(): WhatsAppState {
    return {
      status: this.statusValue,
      qr: this.qr,
      me: this.me,
      autoReply: this.config.get().whatsapp.autoReply,
      contactCount: this.contactMap.size
    }
  }

  noteRelaySend(taskId: string, jid: string): void {
    if (!taskId || !jid) return
    this.bus.emit('whatsapp:relay-sent', { taskId, jid: normalizeJid(jid) })
  }

  contacts(): WhatsAppContact[] {
    return [...this.contactMap.values()].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
  }

  messages(jid: string): WhatsAppMessage[] {
    // The Go bridge's synced `messages.db` is the SOURCE OF TRUTH for history —
    // it holds every chat WhatsApp streamed, not just the bounded set our
    // backfill copied locally. Read it directly so reopening ANY conversation
    // shows the real thread (and its media), fixing "sync doesn't update the
    // previous chats". Fall back to the local table when the reader isn't up yet
    // (pre-connect) or the chat has nothing there.
    const resolved = normalizeJid(jid)
    const fromStore = this.readThreadFromStore(resolved, 300)
    if (fromStore && fromStore.length > 0) return fromStore
    if (!this.reader) void this.ensureReader() // prewarm so the next open is authoritative
    try {
      return this.store?.listMessages(resolved) ?? []
    } catch (err) {
      this.reportPersistenceError('read_messages', 'WhatsApp history could not be read from local storage.', err)
      return []
    }
  }

  /** Map the bridge store's rows for one thread into UI messages, carrying media
   *  handles + group sender prefixes. Synchronous (better-sqlite3); returns null
   *  when the reader isn't available. */
  private readThreadFromStore(jid: string, limit: number): WhatsAppMessage[] | null {
    const rows = this.readStoreMessages(jid, limit)
    if (rows === null) return null
    const group = isGroupJid(jid)
    const legacy = this.legacyAgentTexts(jid)
    return rows.filter((m) => (m.content ?? '').trim() !== THINKING_TEXT).map((m) => {
      const media = mapMediaKind(m.mediaType)
      const caption = m.content || ''
      const byAgent = m.fromMe && this.authorOfRow(m, legacy) === 'agent'
      let text = caption
      if (group) {
        const who = this.groupSpeakerLabel(m, jid)
        // Prefix the speaker even for a media-only line so the group transcript
        // stays attributable; a bare media message shows "Name:" + the chip.
        text = caption ? `${who}: ${caption}` : media ? `${who}:` : ''
      }
      return {
        jid,
        direction: m.fromMe ? ('outbound' as const) : ('inbound' as const),
        text,
        createdAt: m.timestamp || Date.now(),
        ...(byAgent ? { byAgent: true } : {}),
        ...(m.id ? { waId: m.id } : {}),
        ...(media ? { media } : {}),
        ...(m.filename ? { mediaFilename: m.filename } : {})
      }
    })
  }

  /** Low-level, synchronous read from the authoritative bridge store (or null
   *  when the reader isn't initialized). */
  private readStoreMessages(jid: string, limit: number): WaStoreMessage[] | null {
    if (!this.reader) return null
    try {
      return this.reader.listMessages(jid, limit)
    } catch (err) {
      log.warn('whatsapp store read failed', err)
      return null
    }
  }

  /**
   * Fetch (decrypt + download) one message's media on demand for inline viewing
   * in the workspace, returning a bounded `data:` URL. This is what turns a
   * `[photo]` / `[pdf]` label into the actual image/video/audio/document —
   * WhatsApp media is end-to-end encrypted and is only pulled from its servers
   * when asked for, so this runs lazily when the owner opens an attachment.
   */
  async downloadMedia(jid: string, waId: string): Promise<WhatsAppMediaBlob | null> {
    if (!waId || !this.isConnected() || !this.runtime) return null
    const resolved = normalizeJid(jid)
    // Best-effort row lookup for the true media kind + original filename.
    const row = this.readStoreMessages(resolved, 500)?.find((r) => r.id === waId)
    try {
      const path = await this.runtime.download(waId, resolved)
      if (!path) return null
      const buf = await readFile(path)
      if (!buf.length || buf.length > MAX_VIEW_MEDIA_BYTES) return null
      const name = row?.filename?.trim() || basename(path)
      const mime = guessMediaMime(name, mapMediaKind(row?.mediaType ?? ''))
      const kind = mapMediaKind(row?.mediaType ?? '') ?? kindFromMime(mime)
      return {
        kind,
        mime,
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        ...(row?.filename?.trim() ? { name: row.filename.trim() } : {})
      }
    } catch (err) {
      log.warn('whatsapp media view download failed', err)
      return null
    }
  }

  isConnected(): boolean {
    return this.statusValue === 'connected' && this.runtime !== null && this.runtime.isRunning()
  }

  async sendMessage(jid: string, text: string, opts: { replyTo?: string } = {}): Promise<boolean> {
    const body = text.trim()
    if (!body) return false
    const resolved = normalizeJid(jid)
    const replyToSender = opts.replyTo ? this.recentSenders.get(opts.replyTo) : undefined
    return this.send(resolved, this.withSignature(body), {
      ...(opts.replyTo ? { replyTo: opts.replyTo, ...(replyToSender ? { replyToSender } : {}) } : {})
    })
  }

  /**
   * React to a message with an emoji — the human-sized answer to a lot of chat
   * messages ("👍", "😂", "❤️"). Defaults to the message the current turn is
   * answering. An empty emoji removes the reaction.
   */
  async react(jid: string, emoji: string, messageId?: string): Promise<{ ok: boolean; message: string; messageId?: string }> {
    if (!this.isConnected() || !this.runtime) return { ok: false, message: 'WhatsApp is not connected' }
    const chat = normalizeJid(jid)
    const turn = this.turnInfo.get(chat)
    const target = messageId?.trim() || turn?.messageId
    if (!target) return { ok: false, message: 'No message to react to — pass message_id.' }
    const row = this.reader?.getMessage(chat, target) ?? null
    const fromMe = row ? row.fromMe : target === turn?.messageId ? turn.isOwner : false
    const senderJid = this.recentSenders.get(target) ?? (target === turn?.messageId && !fromMe ? turn.senderJid : undefined)
    const res = await this.runtime.react({ chatJid: chat, messageId: target, emoji, ...(senderJid ? { senderJid } : {}), fromMe })
    if (res.ok && res.id) this.trackSent(res.id)
    return { ok: res.ok, message: res.message, messageId: target }
  }

  findContacts(query: string): Array<{ jid: string; name: string }> {
    const raw = query.trim()
    const q = raw.toLowerCase()
    const digits = raw.replace(/\D/g, '')
    const all = this.contacts()
    if (!q) return all.slice(0, 20).map((c) => ({ jid: c.jid, name: c.name }))
    const exact = all.filter(
      (c) => c.name.trim().toLowerCase() === q || (digits.length >= 5 && (c.phone === digits || phoneDigits(c.jid) === digits))
    )
    const pool =
      exact.length > 0
        ? exact
        : all.filter(
            (c) =>
              c.name.toLowerCase().includes(q) ||
              c.jid.toLowerCase().includes(q) ||
              (digits.length >= 3 && (c.phone ?? '').includes(digits))
          )
    return pool.slice(0, 20).map((c) => ({ jid: c.jid, name: c.name }))
  }

  async resolveNumber(number: string): Promise<string | null> {
    const digits = number.replace(/\D/g, '')
    if (digits.length < 5) return null
    for (const c of this.contactMap.values()) {
      if (c.phone === digits || phoneDigits(c.jid) === digits) return c.jid
    }
    // Best-effort: hand the bridge a bare-number JID (whatsmeow resolves it on send).
    return `${digits}@s.whatsapp.net`
  }

  async sendMedia(
    jid: string,
    opts: {
      type: 'image' | 'video' | 'document' | 'audio' | 'sticker' | 'gif' | 'voice'
      source: string
      caption?: string
      fileName?: string
      mimetype?: string
      replyTo?: string
    }
  ): Promise<void> {
    if (!this.isConnected() || !this.runtime) throw new Error('WhatsApp is not connected')
    const resolved = normalizeJid(jid)
    const path = await this.materializeMedia(opts.source, opts.fileName)
    // The TYPE is honoured now: it used to be dropped and the bridge guessed from
    // the extension, so a sticker went out as a photo and a GIF as a still image.
    const mediaType: WaSendMediaType = opts.type
    const caption = opts.type === 'sticker' || opts.type === 'voice' || opts.type === 'audio' ? '' : opts.caption?.trim() || ''
    const replyToSender = opts.replyTo ? this.recentSenders.get(opts.replyTo) : undefined
    const res = await this.runtime.send({
      recipient: resolved,
      message: caption,
      mediaPath: path,
      mediaType,
      origin: 'agent',
      ...(opts.fileName ? { fileName: opts.fileName } : {}),
      ...(opts.replyTo ? { replyTo: opts.replyTo, ...(replyToSender ? { replyToSender } : {}) } : {})
    })
    if (!res.ok) throw new Error(`WhatsApp media send failed: ${res.message}`)
    if (res.id) this.trackSent(res.id)
    const media = mapMediaKind(opts.type === 'voice' ? 'audio' : opts.type)
    this.emitMessage(
      {
        jid: resolved,
        direction: 'outbound',
        text: caption || `[${opts.type}]`,
        createdAt: Date.now(),
        byAgent: true,
        ...(res.id ? { waId: res.id } : {}),
        ...(media ? { media } : {}),
        ...(opts.fileName ? { mediaFilename: opts.fileName } : {})
      },
      res.id
    )
  }

  /** Group session info for the agent (subject + participant roster). */
  groupInfo(
    jid: string
  ): { jid: string; subject: string; count: number; participants: Array<{ jid: string; name: string; phone?: string; admin?: boolean }> } | null {
    const gjid = normalizeJid(jid)
    if (!isGroupJid(gjid)) return null
    const cached = this.groupInfoCache.get(gjid)
    const contact = this.contactMap.get(gjid)
    if (!cached && !contact) return null
    const participants = (cached?.participants ?? []).map((p) => {
      const pjid = normalizeJid(p.jid)
      return {
        jid: pjid,
        name: p.name?.trim() || this.senderName(pjid),
        phone: p.user || (isPhoneJid(pjid) ? phoneDigits(pjid) : undefined) || undefined,
        admin: p.isAdmin
      }
    })
    return {
      jid: gjid,
      subject: cached?.subject ?? contact?.name ?? 'Group chat',
      count: cached?.count ?? contact?.participantCount ?? participants.length,
      participants
    }
  }

  private async refreshGroupInfo(gjid: string): Promise<void> {
    if (!this.runtime) return
    try {
      const info = await this.runtime.groupInfo(gjid)
      if (!info) return
      this.groupInfoCache.set(gjid, info)
      this.upsertGroupContact(gjid, info.subject, info.count)
      this.emitContacts()
    } catch (err) {
      log.warn('group info refresh failed', err)
    }
  }

  setPaused(jid: string, paused: boolean): void {
    if (paused) {
      this.paused.add(jid)
    } else {
      this.paused.delete(jid)
      this.quarantined.delete(jid)
      this.failStreak.delete(jid)
    }
    const c = this.contactMap.get(jid)
    if (c) {
      const next = { ...c, paused, ...(paused ? {} : { quarantined: false }) }
      this.contactMap.set(jid, next)
      this.persistContact(next)
    }
    this.emitContacts()
  }

  setAutoReply(on: boolean): void {
    this.config.save({ whatsapp: { autoReply: on } })
    this.bus.emit('whatsapp:state', this.state())
    this.bus.emit('settings:changed', this.config.redacted())
  }

  // ── contact registry helpers ─────────────────────────────────────────────────
  private loadPersistedContacts(): void {
    if (!this.store || this.contactMap.size > 0) return
    try {
      for (const c of this.store.listContacts()) {
        if (c.paused) this.paused.add(c.jid)
        if (c.quarantined) this.quarantined.add(c.jid)
        this.contactMap.set(c.jid, { ...c, paused: this.paused.has(c.jid), quarantined: this.quarantined.has(c.jid) })
      }
      if (this.contactMap.size > 0) this.emitContacts()
    } catch (err) {
      log.error('failed to restore whatsapp contacts', err)
      this.reportPersistenceError('restore_contacts', 'WhatsApp contacts could not be restored from local storage.', err)
    }
  }

  private loadPersistedOutbound(): void {
    if (!this.store || this.outboundQueue.size > 0) return
    try {
      for (const { jid, texts } of this.store.listOutbound()) {
        if (texts.length > 0) this.outboundQueue.set(jid, texts.slice(0, MAX_QUEUED_PER_JID))
      }
    } catch (err) {
      log.error('failed to restore whatsapp outbox', err)
      this.reportPersistenceError('restore_outbox', 'Pending WhatsApp replies could not be restored.', err)
    }
  }

  private markEngaged(jid?: string, name?: string): void {
    if (!jid) return
    const resolved = normalizeJid(jid)
    if (isGroupJid(resolved) || isBroadcastJid(resolved)) return
    const meta = jidMeta(resolved)
    const existing = this.contactMap.get(resolved)
    const keptName = existing?.name && !isNumericName(existing.name) ? existing.name : undefined
    const cleanName = name && !isNumericName(name) ? name : undefined
    const finalName = cleanName || keptName || this.computeDisplay(resolved, meta.isLid ? undefined : meta.display)
    const contact: WhatsAppContact = {
      jid: resolved,
      name: finalName,
      status: 'engaged',
      lastActiveAt: Date.now(),
      paused: this.paused.has(resolved),
      quarantined: this.quarantined.has(resolved),
      phone: meta.phone,
      country: meta.country,
      flag: meta.flag,
      kind: 'dm',
      lid: isLidJid(resolved) ? resolved : existing?.lid,
      display: this.computeDisplay(resolved, finalName)
    }
    this.contactMap.set(resolved, contact)
    this.persistContact(contact)
    this.emitContacts()
  }

  private upsertGroupContact(groupJid: string, subject?: string, participantCount?: number, lastActiveAt?: number): boolean {
    if (!isGroupJid(groupJid)) return false
    const existing = this.contactMap.get(groupJid)
    // A group is INACTIVE (held) by default (paused ⇔ not active) so the agent
    // stays silent until summoned. A NEW group starts held.
    if (!existing && !this.paused.has(groupJid)) this.paused.add(groupJid)
    const name = subject?.trim() || existing?.name || 'Group chat'
    const contact: WhatsAppContact = {
      jid: groupJid,
      name,
      status: 'engaged',
      lastActiveAt: lastActiveAt ?? existing?.lastActiveAt ?? Date.now(),
      paused: this.paused.has(groupJid),
      quarantined: this.quarantined.has(groupJid),
      kind: 'group',
      participantCount: participantCount ?? existing?.participantCount,
      display: participantCount ? `${participantCount} members` : existing?.display ?? 'Group'
    }
    this.contactMap.set(groupJid, contact)
    this.persistContact(contact)
    return true
  }

  private senderName(participantJid: string | undefined, pushName?: string): string {
    if (!participantJid) return pushName?.trim() || 'Someone'
    const resolved = normalizeJid(participantJid)
    const known = this.contactMap.get(resolved)?.name
    if (known && !isNumericName(known)) return known
    return pushName?.trim() || known || this.computeDisplay(resolved)
  }

  private learnPushName(participantJid: string | undefined, pushName?: string): void {
    const clean = pushName?.trim()
    if (!participantJid || !clean || isNumericName(clean)) return
    const jid = normalizeJid(participantJid)
    if (isGroupJid(jid) || isBroadcastJid(jid)) return
    const existing = this.contactMap.get(jid)
    if (existing?.name && !isNumericName(existing.name)) return
    const meta = jidMeta(jid)
    const contact: WhatsAppContact = {
      ...(existing ?? {
        status: 'known_unchatted' as const,
        paused: this.paused.has(jid),
        quarantined: this.quarantined.has(jid),
        kind: 'dm' as const
      }),
      jid,
      name: clean,
      phone: meta.phone,
      country: meta.country,
      flag: meta.flag,
      lid: isLidJid(jid) ? jid : existing?.lid,
      display: clean
    }
    this.contactMap.set(jid, contact)
    this.persistContact(contact)
    this.emitContacts()
  }

  private computeDisplay(jid: string, name?: string): string {
    const n = name?.trim()
    if (n && !isNumericName(n)) return n
    return displayJid(jid)
  }

  // ── persistence + bus emits ──────────────────────────────────────────────────
  private persistContact(c: WhatsAppContact): void {
    try {
      this.store?.upsertContact(c)
    } catch (err) {
      log.error('contact persist failed', err)
      this.reportPersistenceError('persist_contact', 'A WhatsApp contact update could not be saved.', err)
    }
  }

  private persistMessage(m: WhatsAppMessage, waId?: string): boolean {
    try {
      return this.store?.insertMessage(m, waId ?? null) ?? true
    } catch (err) {
      log.error('message persist failed', err)
      this.reportPersistenceError('persist_message', 'A WhatsApp message could not be saved to local history.', err)
      return false
    }
  }

  private persistOutbound(jid: string): void {
    try {
      this.store?.replaceOutbound(jid, this.outboundQueue.get(jid) ?? [])
    } catch (err) {
      log.error('outbox persist failed', err)
      this.reportPersistenceError('persist_outbox', 'A pending WhatsApp reply could not be saved to the outbox.', err)
    }
  }

  private setStatus(s: WhatsAppStatus): void {
    this.statusValue = s
    this.bus.emit('whatsapp:state', this.state())
    this.publishHealth()
  }

  private publishHealth(): void {
    const status = whatsAppStatusToHealth(this.statusValue)
    const key = `${status}|${this.statusValue}`
    if (key === this.lastHealthKey) return
    this.lastHealthKey = key
    emitChannelHealth(this.bus, { channel: 'whatsapp', status, detail: this.statusValue })
  }

  private emitContacts(): void {
    if (this.contactsEmitTimer) return
    this.contactsEmitTimer = setTimeout(() => {
      this.contactsEmitTimer = null
      this.bus.emit('whatsapp:contacts', this.contacts())
    }, 250)
  }

  private emitMessage(m: WhatsAppMessage, waId?: string): boolean {
    const isNew = this.persistMessage(m, waId)
    if (isNew) this.bus.emit('whatsapp:message', m)
    return isNew
  }

  private reportPersistenceError(code: string, userMessage: string, error: unknown): void {
    const WINDOW_MS = 5 * 60_000
    const now = Date.now()
    const last = this.reportedPersistenceErrors.get(code)
    if (last !== undefined && now - last < WINDOW_MS) return
    this.reportedPersistenceErrors.set(code, now)
    reportError(this.bus, {
      code: `whatsapp.${code}`,
      source: 'whatsapp',
      severity: 'error',
      userMessage,
      error,
      recoverable: true
    })
  }

  /** Materialize a media `source` (path / http(s) / data: URL) into a local file
   *  path the Go bridge can read + upload. */
  private async materializeMedia(source: string, fileName?: string): Promise<string> {
    const s = source.trim()
    if (/^https?:/i.test(s)) {
      const { safeFetchBinary, SafeFetchError } = await import('../security/SafeFetch')
      try {
        const res = await safeFetchBinary(s, { maxBytes: MAX_INBOUND_MEDIA_BYTES, timeoutMs: 20_000 })
        return this.writeTemp(res.buffer, fileName || 'download.bin')
      } catch (err) {
        const reason = err instanceof SafeFetchError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err)
        throw new Error(`refused to fetch media URL: ${reason}`)
      }
    }
    if (/^data:/i.test(s)) {
      const match = /^data:[^;,]*(?:;charset=[^;,]+)?(;base64)?,(.*)$/is.exec(s)
      if (!match) throw new Error('invalid data: URL for media source')
      const [, isBase64, payload] = match
      const buf = isBase64 ? Buffer.from(payload ?? '', 'base64') : Buffer.from(decodeURIComponent(payload ?? ''), 'utf8')
      return this.writeTemp(buf, fileName || 'attachment.bin')
    }
    const path = s.startsWith('file://') ? new URL(s).pathname : s
    // A local file is read off-device → it MUST clear the PathValidator firewall.
    return this.paths ? this.paths.validate(path) : path
  }

  private async writeTemp(buf: Buffer, fileName: string): Promise<string> {
    const dir = dataSubdir('whatsapp-tmp')
    await mkdir(dir, { recursive: true })
    const safeName = fileName.replace(/[^\w.-]/g, '_').slice(-80) || 'file.bin'
    const path = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`)
    await writeFile(path, buf)
    return path
  }
}

// ── module-level helpers ───────────────────────────────────────────────────────
/** Mask the phone-number portion of a JID for logs (PII hygiene). */
function redactJid(jid: string): string {
  const at = jid.indexOf('@')
  if (at <= 0) return jid
  const user = jid.slice(0, at)
  const host = jid.slice(at)
  return `***${user.slice(-3)}${host}`
}

/** Normalize the bridge's `media_type` string into our display kind (or
 *  undefined for a plain-text message). */
function mapMediaKind(mediaType: string): WhatsAppMediaKind | undefined {
  switch ((mediaType || '').toLowerCase()) {
    case 'image':
      return 'image'
    case 'video':
    case 'gif':
      return 'video'
    case 'audio':
    case 'ptt':
    case 'voice':
      return 'audio'
    case 'document':
      return 'document'
    case 'sticker':
      return 'sticker'
    default:
      return undefined
  }
}

/** "a photo", "a voice note", "a GIF", … for a bridge media type. */
function mediaArticle(kind: string): string {
  switch (kind) {
    case 'image':
      return 'a photo'
    case 'audio':
    case 'ptt':
      return 'a voice note'
    case 'gif':
      return 'a GIF'
    case 'sticker':
      return 'a sticker'
    case 'video':
      return 'a video'
    case 'document':
      return 'a document'
    default:
      return `a ${kind}`
  }
}

/**
 * One still frame (PNG) of a video, GIF or (animated) sticker, via ffmpeg, so a
 * vision model can SEE what was sent. Null when ffmpeg is missing or fails —
 * callers then fall back to describing the attachment.
 */
function extractStillFrame(input: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const out = `${input}.still.png`
    execFile(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', input, '-frames:v', '1', '-vf', 'scale=min(1024\\,iw):-2', out],
      { timeout: 20_000 },
      (err) => {
        if (err) {
          resolve(null)
          return
        }
        readFile(out).then(
          (b) => resolve(b.length > 0 ? b : null),
          () => resolve(null)
        )
      }
    )
  })
}

/** True when a "name" is really just a phone number / digits, not a real name. */
function isNumericName(name: string): boolean {
  const s = (name ?? '').trim()
  if (!s) return true
  return /^[+\d\s().-]+$/.test(s)
}

const FORWARDABLE_DOC_MIME =
  /^(application\/pdf|text\/|application\/(json|xml|javascript|typescript|x-yaml|yaml|x-sh)|application\/[a-z0-9.+-]*\+(json|xml))/i

/** Whether a document should be forwarded to the model (PDF/text-like only). */
function isForwardableWhatsAppDoc(mime: string, name: string): boolean {
  const m = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (m) return FORWARDABLE_DOC_MIME.test(m)
  return /\.(pdf|txt|md|csv|json|xml|ya?ml|log|tsv)$/i.test(name || '')
}

/** Guess a mime type for VIEWING a downloaded attachment — covers image, video,
 *  audio and common document types, falling back to the media kind. */
function guessMediaMime(fileName: string, kind?: WhatsAppMediaKind): string {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase()
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    '3gp': 'video/3gpp',
    mkv: 'video/x-matroska',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    amr: 'audio/amr',
    pdf: 'application/pdf',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip'
  }
  if (map[ext]) return map[ext]
  switch (kind) {
    case 'image':
      return 'image/jpeg'
    case 'video':
      return 'video/mp4'
    case 'audio':
      return 'audio/ogg'
    case 'sticker':
      return 'image/webp'
    default:
      return 'application/octet-stream'
  }
}

/** Coarse media kind from a mime type (for a row we couldn't look up). */
function kindFromMime(mime: string): WhatsAppMediaKind {
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return 'document'
}

/** Guess a mime type from a filename (defaulting sensibly for images/docs). */
function guessMime(fileName: string, isImage: boolean): string {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase()
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json'
  }
  return map[ext] ?? (isImage ? 'image/jpeg' : 'application/octet-stream')
}

/** Split into ≤max UTF-16 chunks without splitting a surrogate pair. */
function chunkByCodepoints(text: string, max: number): string[] {
  if (text.length <= max) return text ? [text] : []
  const chunks: string[] = []
  let current = ''
  for (const ch of text) {
    if (current.length + ch.length > max) {
      chunks.push(current)
      current = ''
    }
    current += ch
  }
  if (current) chunks.push(current)
  return chunks
}

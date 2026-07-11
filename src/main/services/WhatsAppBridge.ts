import { join } from 'node:path'
import { homedir } from 'node:os'
import { rm, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import QRCode from 'qrcode'
import { createLogger } from '@shared/logger'
import type {
  AgentEvent,
  WhatsAppContact,
  WhatsAppMessage,
  WhatsAppState,
  WhatsAppStatus
} from '@shared/types'
import type {
  IChatService,
  IConfigService,
  IEventBus,
  IWhatsAppService,
  WhatsAppPersistence
} from '../contracts'
import { jidMeta } from './phoneCountry'
import { installSignalLogFilter } from './signalLogFilter'
import type { PathValidator } from '../security/PathValidator'

const log = createLogger('whatsapp')

/**
 * Baileys ships as a `type: module` package whose CJS build exports the socket
 * factory as `.default`. The bundler's default-import interop mangles that
 * (yielding the namespace, not the function), so we load it via a runtime
 * require and pick the function off `.default` explicitly.
 */
const nodeRequire = createRequire(__filename)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const baileys: any = nodeRequire('@whiskeysockets/baileys')
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const makeWASocket: (opts: any) => any = baileys.default ?? baileys.makeWASocket ?? baileys
// Aliased away from a `use*` name so the React hooks lint rule doesn't mistake
// this Baileys helper for a React hook when it's called inside a class method.
const initAuthState = baileys.useMultiFileAuthState
const DisconnectReason = baileys.DisconnectReason
const Browsers = baileys.Browsers
const fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion

const WA_MAX = 4000
/** After the owner replies to a thread themselves, pause auto-reply this long. */
const TAKEOVER_COOLDOWN_MS = 5 * 60_000
/** Upper bound on inbound message text handed to the agent. Inbound bridge
 *  messages bypass IPC's security.clamp (they call chat.start directly), so a
 *  hostile/huge WhatsApp message (up to ~64KB) would otherwise bloat the agent
 *  context + token spend unchecked. Clamp defensively before it enters a turn. */
const MAX_INBOUND_CHARS = 8000

/** A no-op logger satisfying Baileys' (pino-shaped) logger interface. */
const noop = (): void => undefined
const silentLogger = {
  level: 'silent',
  trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop,
  child() { return silentLogger }
}

type Sock = ReturnType<typeof makeWASocket>

/**
 * WhatsApp workspace connector built on Baileys (multi-device, no headless
 * browser). It pairs the owner's number via QR, syncs contacts, and routes each
 * inbound message through the SHARED Agent Core — scoped per JID so every human
 * gets an isolated conversation. Different JIDs run in parallel; messages from
 * the same JID are serialized (FIFO lane) so the agent never reasons over a
 * half-updated context. Live status/QR/contacts are pushed to the renderer over
 * the bus for an end-to-end UI.
 */
export class WhatsAppBridge implements IWhatsAppService {
  private sock: Sock | null = null
  private readonly authDir = join(homedir(), '.config', 'codexa', 'whatsapp-auth')

  private statusValue: WhatsAppStatus = 'disconnected'
  private qr: string | undefined
  private me: { jid: string; name: string } | undefined
  private connecting = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private backoff = 2000
  private reconnectAttempts = 0

  private readonly contactMap = new Map<string, WhatsAppContact>()
  private readonly paused = new Set<string>()
  private readonly takeoverUntil = new Map<string, number>()
  /** Timestamps of recent auto-replies per JID, for the sliding-window rate
   *  limit + bot-to-bot loop guard. A contact (or another bot) that fires
   *  rapid-fire messages can otherwise drive an unbounded reply storm — cost
   *  burn and a WhatsApp ban risk. When the window fills, the JID is auto-paused. */
  private readonly replyTimes = new Map<string, number[]>()
  /** Max auto-replies to one JID within RATE_WINDOW_MS before auto-pausing it. */
  private static readonly MAX_REPLIES_PER_WINDOW = 8
  private static readonly RATE_WINDOW_MS = 60_000
  /** Message ids WE sent, so their `fromMe` echoes aren't mistaken for the
   *  owner taking over the thread (which would pause auto-reply + double-post). */
  private readonly sentMessageIds = new Set<string>()

  // Per-JID serialization lanes + in-flight task bookkeeping.
  private readonly lanes = new Map<string, Promise<void>>()
  private readonly taskChat = new Map<string, string>()
  private readonly taskBuf = new Map<string, string>()
  private readonly taskResolve = new Map<string, () => void>()
  /** Per-task lane watchdog timers (cleared when the task finishes normally). */
  private readonly laneWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()
  /** How long a JID lane waits for a task's done/error before force-releasing. */
  private static readonly LANE_WATCHDOG_MS = 5 * 60_000

  /** Replies produced while the socket wasn't sendable (mid-reconnect), queued
   *  per-JID and flushed on the next 'open' so a reply is never silently
   *  dropped (bugfix.md §2.15). Bounded so a long outage can't grow it forever. */
  private readonly outboundQueue = new Map<string, string[]>()
  private static readonly MAX_QUEUED_PER_JID = 20

  private unsubBus: (() => void) | null = null
  private activeEnabled = false
  /** Set when we deliberately stop (connection replaced / retries exhausted).
   *  Blocks AUTO reconnects so we never storm the server; a manual connect
   *  (user action) or re-enabling the workspace clears it. */
  private giveUp = false

  constructor(
    private readonly config: IConfigService,
    private readonly chat: IChatService,
    private readonly bus: IEventBus,
    private readonly store: WhatsAppPersistence | null = null,
    private readonly paths?: PathValidator
  ) {}

  // ── lifecycle ──────────────────────────────────────────────────────────────
  async start(): Promise<void> {
    // Quiet libsignal's hardcoded, benign decrypt chatter (Bad MAC etc.) which
    // bypasses Baileys' silent logger and would otherwise flood the console.
    installSignalLogFilter()
    this.activeEnabled = this.config.get().whatsapp.enabled
    // Rehydrate the contact registry from disk so the workspace shows the full
    // contact list immediately — without waiting for a fresh history sync (or a
    // relink) just to repopulate it.
    this.loadPersistedContacts()
    if (!this.unsubBus) this.unsubBus = this.bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent))
    // Auto-resume if the workspace is enabled and we already have credentials.
    if (this.activeEnabled) await this.autoConnect().catch((err) => log.error('auto-connect failed', err))
  }

  private loadPersistedContacts(): void {
    if (!this.store || this.contactMap.size > 0) return
    try {
      for (const c of this.store.listContacts()) {
        // Rehydrate the paused set so per-contact "pause agent" survives a
        // restart (otherwise the agent would resume replying to paused chats).
        if (c.paused) this.paused.add(c.jid)
        this.contactMap.set(c.jid, { ...c, paused: this.paused.has(c.jid) })
      }
      if (this.contactMap.size > 0) {
        log.info('restored', this.contactMap.size, 'whatsapp contacts from disk')
        this.emitContacts()
      }
    } catch (err) {
      log.error('failed to restore whatsapp contacts', err)
    }
  }

  /** Persist a contact, swallowing any DB error so a write failure can NEVER
   *  abort a contact sync or stop the list from rendering. */
  private persistContact(c: WhatsAppContact): void {
    try { this.store?.upsertContact(c) } catch (err) { log.error('contact persist failed', err) }
  }

  /** Persist a message, swallowing any DB error (best-effort history). */
  private persistMessage(m: WhatsAppMessage): void {
    try { this.store?.insertMessage(m) } catch (err) { log.error('message persist failed', err) }
  }

  async stop(): Promise<void> {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    this.unsubBus?.()
    this.unsubBus = null
    try { this.sock?.end(undefined) } catch { /* ignore */ }
    this.sock = null
    for (const t of this.laneWatchdogs.values()) clearTimeout(t)
    this.laneWatchdogs.clear()
    this.setStatus('disconnected')
  }

  async reconfigure(): Promise<void> {
    const enabled = this.config.get().whatsapp.enabled
    if (enabled === this.activeEnabled) return
    this.activeEnabled = enabled
    if (enabled) await this.connect()
    else await this.stop()
  }

  // ── pairing / connection ─────────────────────────────────────────────────
  /** Manual connect (user "Generate QR"/reconnect, or re-enabling the
   *  workspace). Clears any prior give-up so the user can always retry. */
  async connect(): Promise<void> {
    this.giveUp = false
    await this.openSocket()
  }

  /** Auto connect (boot resume / scheduled reconnect). Suppressed after a
   *  deliberate stop so we never fight another client or storm the server. */
  private async autoConnect(): Promise<void> {
    if (this.giveUp) return
    await this.openSocket()
  }

  private async openSocket(): Promise<void> {
    if (this.sock || this.connecting) return
    this.connecting = true
    this.reconnectAttempts = 0
    this.setStatus('connecting')
    try {
      const { state, saveCreds } = await initAuthState(this.authDir)
      // Use the current WhatsApp Web version — a stale version makes the server
      // close the socket immediately, which would otherwise cause an endless
      // connect→close→new-QR loop.
      let version: [number, number, number] | undefined
      try {
        const v = await fetchLatestBaileysVersion()
        version = v?.version
      } catch { /* fall back to the bundled version */ }

      const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome'),
        // Full-history sync makes WhatsApp replay the ENTIRE backlog on connect;
        // many of those old envelopes can't be decrypted against the current
        // ratchet state, so libsignal emits a storm of (benign) "Bad MAC"
        // failures and it costs real CPU. We persist our own contacts/messages
        // and still receive recent history + live contact upserts, so the full
        // backlog isn't needed — disabling it removes the amplifier at its root.
        syncFullHistory: false,
        markOnlineOnConnect: false,
        qrTimeout: 60_000,
        connectTimeoutMs: 60_000,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        logger: silentLogger as any
      })
      this.sock = sock
      if (!this.unsubBus) this.unsubBus = this.bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent))

      sock.ev.on('creds.update', saveCreds)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('connection.update', (u: any) => void this.onConnectionUpdate(u))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('contacts.upsert', (cs: any[]) => this.ingestContacts(cs))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('contacts.update', (cs: any[]) => this.ingestContacts(cs))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('messaging-history.set', (h: any) => {
        if (Array.isArray(h?.contacts)) this.ingestContacts(h.contacts)
        if (Array.isArray(h?.chats)) this.ingestChats(h.chats)
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('chats.upsert', (cs: any[]) => this.ingestChats(cs))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('messages.upsert', (m: any) => this.onMessages(m))
    } catch (err) {
      log.error('connect failed', err)
      this.setStatus('disconnected')
    } finally {
      this.connecting = false
    }
  }

  async disconnect(): Promise<void> {
    // Block auto-reconnect BEFORE tearing down: a connection.update handler
    // firing mid-teardown could otherwise schedule a reconnect that resurrects
    // the socket we're deliberately dropping.
    this.giveUp = true
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    try { await this.sock?.logout() } catch { /* ignore */ }
    try { this.sock?.end(undefined) } catch { /* ignore */ }
    this.sock = null
    this.me = undefined
    this.qr = undefined
    this.contactMap.clear()
    this.paused.clear()
    this.takeoverUntil.clear()
    this.replyTimes.clear()
    for (const t of this.laneWatchdogs.values()) clearTimeout(t)
    this.laneWatchdogs.clear()
    // Wipe persisted contacts + message history so an unlinked account's data
    // doesn't reappear on next launch (privacy).
    try { this.store?.clearAll() } catch (err) { log.error('failed to clear whatsapp store', err) }
    await rm(this.authDir, { recursive: true, force: true }).catch(() => undefined)
    this.setStatus('logged_out')
    this.emitContacts()
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async onConnectionUpdate(u: any): Promise<void> {
    if (u.qr) {
      // A fresh QR means the link channel is healthy — treat it as progress and
      // reset the reconnect backoff so QR refreshes don't count as failures.
      this.reconnectAttempts = 0
      this.backoff = 2000
      try { this.qr = await QRCode.toDataURL(u.qr) } catch { this.qr = undefined }
      this.setStatus('qr')
    }
    if (u.connection === 'open') {
      this.qr = undefined
      this.backoff = 2000
      this.reconnectAttempts = 0
      const user = this.sock?.user
      this.me = { jid: user?.id ?? '', name: user?.name ?? user?.verifiedName ?? 'WhatsApp' }
      // Only announce/emit on a real transition to avoid log spam when Baileys
      // emits multiple `open` updates for one connection.
      if (this.statusValue !== 'connected') {
        this.setStatus('connected')
        log.info('whatsapp connected as', this.me.name)
      }
      // Deliver anything that was queued while the socket was down (§2.15).
      void this.flushOutbound()
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode
      // Fully tear down the old socket so its listeners can't fire again and
      // spawn overlapping reconnects.
      try { this.sock?.end(undefined) } catch { /* ignore */ }
      this.sock = null

      if (code === DisconnectReason.loggedOut) {
        await rm(this.authDir, { recursive: true, force: true }).catch(() => undefined)
        this.setStatus('logged_out')
        log.warn('whatsapp logged out — re-pairing required')
        return
      }

      if (code === DisconnectReason.connectionReplaced) {
        // Another client took over THIS session (usually a second instance of
        // the app still running, or WhatsApp Web open elsewhere). Reconnecting
        // just starts an endless fight where both clients keep kicking each
        // other, which shows up as connect→connected→connect flapping. Stop for
        // good (until a manual reconnect) and let the other client hold it.
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
        this.giveUp = true
        this.qr = undefined
        this.setStatus('disconnected')
        log.warn('whatsapp: connection replaced by another client — stopped. ' +
          'Close any other running instance, then reconnect from the panel.')
        return
      }

      if (!this.activeEnabled) {
        this.setStatus('disconnected')
        return
      }

      if (code === DisconnectReason.restartRequired) {
        // Normal immediately after pairing — reconnect at once (no backoff).
        this.reconnectAttempts = 0
        this.backoff = 2000
        if (!this.qr) this.setStatus('connecting')
        this.scheduleReconnect()
        return
      }

      if (this.reconnectAttempts < 10) {
        this.reconnectAttempts += 1
        // Keep showing the last QR while we re-establish, so the panel doesn't
        // flicker back to a bare "connecting" state on every QR refresh.
        if (!this.qr) this.setStatus('connecting')
        log.info(`whatsapp connection closed (code ${code ?? 'n/a'}), reconnecting (${this.reconnectAttempts}/10)`)
        this.scheduleReconnect()
      } else {
        log.error('whatsapp: giving up after repeated connection failures')
        this.giveUp = true
        this.qr = undefined
        this.setStatus('disconnected')
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.giveUp) return
    const delay = Math.min(this.backoff, 30_000)
    this.backoff = Math.min(this.backoff * 2, 30_000)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.autoConnect()
    }, delay)
  }

  // ── contacts ─────────────────────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private ingestContacts(list: any[]): void {
    let changed = false
    for (const c of list) {
      const jid = typeof c?.id === 'string' ? c.id : undefined
      if (!jid || isGroup(jid) || jid === 'status@broadcast') continue
      const meta = jidMeta(jid)
      // Prefer a real saved/business name, then the contact's push name, then a
      // formatted number. Never downgrade a known name to a bare number.
      const realName = c.name || c.verifiedName || c.notify
      const existing = this.contactMap.get(jid)
      const name = realName || existing?.name || meta.display
      const contact: WhatsAppContact = {
        jid,
        name,
        status: existing?.status ?? 'known_unchatted',
        lastActiveAt: existing?.lastActiveAt,
        paused: this.paused.has(jid),
        unread: existing?.unread ?? 0,
        phone: meta.phone,
        country: meta.country,
        flag: meta.flag
      }
      this.contactMap.set(jid, contact)
      this.persistContact(contact)
      changed = true
    }
    if (changed) this.emitContacts()
  }

  private markEngaged(jid?: string, name?: string): void {
    if (!jid || isGroup(jid) || jid === 'status@broadcast') return
    const meta = jidMeta(jid)
    const existing = this.contactMap.get(jid)
    const keptName = existing?.name && existing.name !== meta.display ? existing.name : undefined
    const contact: WhatsAppContact = {
      jid,
      name: name || keptName || meta.display,
      status: 'engaged',
      lastActiveAt: Date.now(),
      paused: this.paused.has(jid),
      unread: existing?.unread ?? 0,
      phone: meta.phone,
      country: meta.country,
      flag: meta.flag
    }
    this.contactMap.set(jid, contact)
    this.persistContact(contact)
    this.emitContacts()
  }

  /** Fold the synced chat list into engaged contacts (people you've talked to). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private ingestChats(list: any[]): void {
    let changed = false
    for (const c of list) {
      const jid = typeof c?.id === 'string' ? c.id : undefined
      if (!jid || isGroup(jid) || jid === 'status@broadcast') continue
      const meta = jidMeta(jid)
      const existing = this.contactMap.get(jid)
      const chatName = c.name || c.notify
      const keptName = existing?.name && existing.name !== meta.display ? existing.name : undefined
      const contact: WhatsAppContact = {
        jid,
        name: chatName || keptName || meta.display,
        status: 'engaged',
        lastActiveAt: c.conversationTimestamp ? Number(c.conversationTimestamp) * 1000 : existing?.lastActiveAt ?? Date.now(),
        paused: this.paused.has(jid),
        unread: existing?.unread ?? 0,
        phone: meta.phone,
        country: meta.country,
        flag: meta.flag
      }
      this.contactMap.set(jid, contact)
      this.persistContact(contact)
      changed = true
    }
    if (changed) this.emitContacts()
  }

  // ── inbound messages ───────────────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private onMessages(payload: any): void {
    if (payload?.type !== 'notify' || !Array.isArray(payload.messages)) return
    for (const m of payload.messages) {
      const jid: string | undefined = m?.key?.remoteJid
      if (!jid || isGroup(jid) || jid === 'status@broadcast') continue
      const text = extractText(m.message)

      if (m.key.fromMe) {
        // Skip echoes of messages WE sent (Baileys re-delivers our own sends as
        // fromMe). Otherwise every agent reply would look like the owner taking
        // over the thread — pausing auto-reply for 5 min and double-posting.
        const id: string | undefined = m.key?.id
        if (id && this.sentMessageIds.has(id)) {
          this.sentMessageIds.delete(id)
          continue
        }
        // A genuine owner reply from their own phone → take over this thread
        // briefly so the agent doesn't talk over the owner.
        if (text) {
          this.takeoverUntil.set(jid, Date.now() + TAKEOVER_COOLDOWN_MS)
          this.emitMessage({ jid, direction: 'outbound', text, createdAt: Date.now() })
        }
        continue
      }

      if (!text) continue
      this.markEngaged(jid, m.pushName)
      this.emitMessage({ jid, direction: 'inbound', text, createdAt: Date.now() })
      this.enqueue(jid, text)
    }
  }

  /** Per-JID FIFO lane: same contact serializes, different contacts parallelize. */
  private enqueue(jid: string, text: string): void {
    const prev = this.lanes.get(jid) ?? Promise.resolve()
    const next = prev.then(() => this.process(jid, text)).catch((err) => log.error('lane error', jid, err))
    this.lanes.set(jid, next)
  }

  private async process(jid: string, text: string): Promise<void> {
    const wa = this.config.get().whatsapp
    const autoReply = wa.autoReply
    const onCooldown = (this.takeoverUntil.get(jid) ?? 0) > Date.now()
    if (!autoReply || this.paused.has(jid) || onCooldown) return // logged, not answered
    // Sender authorization (fail-closed). The `whatsapp` workspace can drive the
    // autonomous agent + its tools, so only allow-listed contacts are answered.
    // Unlike Telegram there is no first-contact pairing here — on WhatsApp the
    // owner is the phone account and inbound senders are arbitrary contacts, so
    // auto-pairing a stranger would be wrong. Empty list + allowAll off = answer
    // no one (still logged above). Set whatsapp.allowAll to restore open replies.
    if (!wa.allowAll && !wa.allowedJids.includes(jid)) {
      log.info('whatsapp contact not in allowlist; logging without auto-reply', redactJid(jid))
      return
    }

    // Rate limit + bot-to-bot loop guard: if this JID has hit the reply cap
    // within the sliding window, auto-pause it (the owner can un-pause in the
    // UI) instead of feeding a runaway back-and-forth. Prevents cost burn and
    // the WhatsApp ban risk of a machine-gun reply loop.
    const now = Date.now()
    const recent = (this.replyTimes.get(jid) ?? []).filter((t) => now - t < WhatsAppBridge.RATE_WINDOW_MS)
    if (recent.length >= WhatsAppBridge.MAX_REPLIES_PER_WINDOW) {
      log.warn('whatsapp auto-reply rate cap hit; auto-pausing', redactJid(jid))
      this.paused.add(jid)
      this.replyTimes.delete(jid)
      return
    }
    recent.push(now)
    this.replyTimes.set(jid, recent)

    try {
      await this.sock?.sendPresenceUpdate('composing', jid)
    } catch { /* presence is best-effort */ }

    // Clamp before the turn: inbound text bypasses IPC's security.clamp, so an
    // oversized message would otherwise enter the agent context unbounded.
    const clamped = text.length > MAX_INBOUND_CHARS ? text.slice(0, MAX_INBOUND_CHARS) : text
    const { taskId } = await this.chat.start('whatsapp', clamped, { conversationId: jid })
    this.taskChat.set(taskId, jid)
    this.taskBuf.set(taskId, '')
    // Hold the lane until this turn completes, keeping same-JID order — but with
    // a watchdog: if the agent never emits done/error (crash, dropped event),
    // cancel the task and release the lane so this JID isn't wedged forever.
    await new Promise<void>((resolve) => {
      this.taskResolve.set(taskId, resolve)
      const watchdog = setTimeout(() => {
        if (this.taskResolve.has(taskId)) {
          log.warn('whatsapp task watchdog fired; cancelling + releasing lane', redactJid(jid))
          try { this.chat.cancel(taskId) } catch { /* best-effort */ }
          this.finishTask(taskId)
        }
      }, WhatsAppBridge.LANE_WATCHDOG_MS)
      this.laneWatchdogs.set(taskId, watchdog)
    })
  }

  // ── agent reply → outbound ─────────────────────────────────────────────────
  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return
    const jid = this.taskChat.get(ev.taskId)
    if (jid === undefined) return

    if (ev.type === 'text_delta') {
      this.taskBuf.set(ev.taskId, (this.taskBuf.get(ev.taskId) ?? '') + ev.text)
    } else if (ev.type === 'done') {
      const text = (this.taskBuf.get(ev.taskId) ?? '').trim()
      if (text) {
        // Log the reply as outbound only when we can actually send it now;
        // otherwise `send` queues it and emits a "queued" notice instead, so
        // the thread never shows an undelivered reply as sent (§2.15).
        if (this.isConnected()) this.emitMessage({ jid, direction: 'outbound', text, createdAt: Date.now() })
        void this.send(jid, text)
      }
      this.finishTask(ev.taskId)
    } else if (ev.type === 'error') {
      void this.send(jid, `⚠ ${ev.message}`)
      this.finishTask(ev.taskId)
    }
  }

  private finishTask(taskId: string): void {
    this.taskChat.delete(taskId)
    this.taskBuf.delete(taskId)
    const watchdog = this.laneWatchdogs.get(taskId)
    if (watchdog) { clearTimeout(watchdog); this.laneWatchdogs.delete(taskId) }
    const resolve = this.taskResolve.get(taskId)
    if (resolve) { this.taskResolve.delete(taskId); resolve() }
  }

  private async send(jid: string, text: string): Promise<void> {
    // Gate on the SENDABLE state, not just a non-null socket: mid-reconnect the
    // socket can exist but not be open, and sendMessage would throw (caught +
    // logged), silently dropping the reply. Queue it for flush on reconnect.
    if (!this.isConnected() || !this.sock) {
      this.queueOutbound(jid, text)
      return
    }
    try {
      for (const chunk of chunkByCodepoints(text, WA_MAX)) {
        const sent = await this.sock.sendMessage(jid, { text: chunk })
        this.trackSent(sent)
        await delay(400 + Math.random() * 500) // human-ish pacing
      }
      await this.sock.sendPresenceUpdate('paused', jid).catch(() => undefined)
    } catch (err) {
      // The socket dropped mid-send — queue the reply so reconnect delivers it
      // instead of losing it.
      log.error('whatsapp send failed; queuing for reconnect', err)
      this.queueOutbound(jid, text)
    }
  }

  /** Append a reply to the bounded per-JID outbound queue and notify the UI. */
  private queueOutbound(jid: string, text: string): void {
    const q = this.outboundQueue.get(jid) ?? []
    q.push(text)
    while (q.length > WhatsAppBridge.MAX_QUEUED_PER_JID) q.shift() // drop-oldest
    this.outboundQueue.set(jid, q)
    log.warn(`whatsapp not connected — queued reply for ${jid} (${q.length} pending)`)
    this.emitMessage({
      jid,
      direction: 'outbound',
      text: '⏳ Reply queued — will send when WhatsApp reconnects.',
      createdAt: Date.now()
    })
  }

  /** Flush every queued reply once the socket is open again. */
  private async flushOutbound(): Promise<void> {
    if (!this.isConnected()) return
    for (const [jid, texts] of [...this.outboundQueue.entries()]) {
      this.outboundQueue.delete(jid)
      for (const text of texts) {
        if (!this.isConnected()) {
          // Lost the socket again mid-flush — requeue the rest.
          this.queueOutbound(jid, text)
          continue
        }
        await this.send(jid, text)
      }
    }
  }

  /** Remember an outgoing message id so its fromMe echo is ignored. Bounded. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private trackSent(sent: any): void {
    const id: string | undefined = sent?.key?.id
    if (!id) return
    this.sentMessageIds.add(id)
    if (this.sentMessageIds.size > 500) {
      const first = this.sentMessageIds.values().next().value
      if (first) this.sentMessageIds.delete(first)
    }
  }

  // ── public state / controls ─────────────────────────────────────────────────
  state(): WhatsAppState {
    return {
      status: this.statusValue,
      qr: this.qr,
      me: this.me,
      autoReply: this.config.get().whatsapp.autoReply,
      contactCount: this.contactMap.size
    }
  }

  contacts(): WhatsAppContact[] {
    return [...this.contactMap.values()].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
  }

  /** Persisted history for one thread (oldest → newest). */
  messages(jid: string): WhatsAppMessage[] {
    try { return this.store?.listMessages(jid) ?? [] } catch { return [] }
  }

  /** True once paired and the socket is open (used by media tools). */
  isConnected(): boolean {
    return this.statusValue === 'connected' && this.sock !== null
  }

  /** Search the contact registry by name or number — lets the assistant
   *  workspace resolve "send X to <name>" to a real JID. */
  findContacts(query: string): Array<{ jid: string; name: string }> {
    const q = query.trim().toLowerCase()
    const all = this.contacts()
    const hits = q
      ? all.filter((c) => c.name.toLowerCase().includes(q) || c.jid.includes(q) || (c.phone ?? '').includes(q))
      : all
    return hits.slice(0, 20).map((c) => ({ jid: c.jid, name: c.name }))
  }

  /**
   * Send a media attachment (image / video / document / audio / sticker) to a
   * thread. `source` is a local file path or an http(s) URL. Echoed into the
   * thread log so the conversation pane reflects what was sent.
   */
  async sendMedia(
    jid: string,
    opts: { type: 'image' | 'video' | 'document' | 'audio' | 'sticker'; source: string; caption?: string; fileName?: string; mimetype?: string }
  ): Promise<void> {
    if (!this.sock) throw new Error('WhatsApp is not connected')
    const media = await loadMedia(opts.source, this.paths)
    const caption = opts.caption?.trim() || undefined
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let content: any
    switch (opts.type) {
      case 'image': content = { image: media, caption }; break
      case 'video': content = { video: media, caption }; break
      case 'audio': content = { audio: media, mimetype: opts.mimetype ?? 'audio/mp4' }; break
      case 'sticker': content = { sticker: media }; break
      case 'document':
      default:
        content = { document: media, mimetype: opts.mimetype ?? 'application/octet-stream', fileName: opts.fileName ?? 'file', caption }
        break
    }
    const sent = await this.sock.sendMessage(jid, content)
    this.trackSent(sent)
    this.emitMessage({ jid, direction: 'outbound', text: caption ? `[${opts.type}] ${caption}` : `[${opts.type} sent]`, createdAt: Date.now() })
  }

  setPaused(jid: string, paused: boolean): void {
    if (paused) this.paused.add(jid)
    else this.paused.delete(jid)
    const c = this.contactMap.get(jid)
    if (c) {
      const next = { ...c, paused }
      this.contactMap.set(jid, next)
      this.persistContact(next)
    }
    this.emitContacts()
  }

  setAutoReply(on: boolean): void {
    this.config.save({ whatsapp: { autoReply: on } })
    this.bus.emit('whatsapp:state', this.state())
    // Also broadcast a settings change so the Settings view stays in sync.
    this.bus.emit('settings:changed', this.config.redacted())
  }

  // ── bus emits ────────────────────────────────────────────────────────────
  private setStatus(s: WhatsAppStatus): void {
    this.statusValue = s
    this.bus.emit('whatsapp:state', this.state())
  }

  private emitContacts(): void {
    this.bus.emit('whatsapp:contacts', this.contacts())
  }

  private emitMessage(m: WhatsAppMessage): void {
    this.persistMessage(m)
    this.bus.emit('whatsapp:message', m)
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────
function isGroup(jid: string): boolean {
  return jid.endsWith('@g.us') || jid.endsWith('@broadcast')
}

/** Mask the phone-number portion of a JID for logs (PII hygiene): keep the last
 *  3 digits + the server suffix so lines stay correlatable without exposing the
 *  full number. e.g. "15551234567@s.whatsapp.net" → "***567@s.whatsapp.net". */
function redactJid(jid: string): string {
  const at = jid.indexOf('@')
  if (at <= 0) return jid
  const user = jid.slice(0, at)
  const suffix = jid.slice(at)
  const tail = user.length > 3 ? user.slice(-3) : user
  return `***${tail}${suffix}`
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * Split `text` into chunks of at most `max` UTF-16 code units WITHOUT splitting
 * a surrogate pair (emoji, astral chars) across a boundary — a naive
 * `slice(i, i+max)` can cut a multi-unit code point in half, producing a broken
 * character at the chunk edge. Iterating by code point keeps each intact.
 */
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

/** Extract plain text — or a descriptive label for media/stickers/emoji — from
 *  a Baileys message node, so the agent is aware of (and can react to) media
 *  the user sends, not just plain text. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractText(message: any): string {
  if (!message) return ''
  const plain =
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    ''
  if (plain) {
    if (message.imageMessage) return `[sent a photo] ${plain}`
    if (message.videoMessage) return `[sent a video] ${plain}`
    if (message.documentMessage) return `[sent a document] ${plain}`
    return plain
  }
  // No text — describe the media so the agent can respond appropriately
  // (e.g. reply with an emoji or a sticker of its own).
  if (message.stickerMessage) return '[sent a sticker]'
  if (message.imageMessage) return '[sent a photo without a caption]'
  if (message.videoMessage) return '[sent a video without a caption]'
  if (message.audioMessage) return message.audioMessage.ptt ? '[sent a voice note]' : '[sent an audio clip]'
  if (message.documentMessage) {
    const name = message.documentMessage.fileName ? ` (${message.documentMessage.fileName})` : ''
    return `[sent a document${name}]`
  }
  if (message.contactMessage || message.contactsArrayMessage) return '[shared a contact]'
  if (message.locationMessage) return '[shared a location]'
  if (message.reactionMessage?.text) return `[reacted ${message.reactionMessage.text}]`
  return ''
}

/**
 * Resolve a media `source` (local file path or http(s) URL) into the shape
 * Baileys expects: a Buffer, always.
 *
 * SECURITY: remote http(s) URLs are NEVER handed to Baileys as `{ url }` — if
 * they were, Baileys would fetch the URL itself, inside the main process, with
 * no SSRF protection, timeout, or size cap. A prompt-injected model could then
 * make the app fetch `http://169.254.169.254/...` (cloud metadata) or any
 * internal/loopback endpoint via `whatsapp_send_media`. Instead we fetch the
 * URL ourselves through `safeFetchBinary` (DNS/IP firewall, redirect
 * revalidation, byte cap) and pass Baileys the resulting bytes.
 */
async function loadMedia(source: string, paths?: PathValidator): Promise<Buffer> {
  const s = source.trim()
  if (/^https?:/i.test(s)) {
    const { safeFetchBinary, SafeFetchError } = await import('../security/SafeFetch')
    try {
      const res = await safeFetchBinary(s, { maxBytes: 16 * 1024 * 1024, timeoutMs: 20_000 })
      return res.buffer
    } catch (err) {
      const reason = err instanceof SafeFetchError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err)
      throw new Error(`refused to fetch media URL: ${reason}`)
    }
  }
  if (/^data:/i.test(s)) {
    const match = /^data:[^;,]*(?:;charset=[^;,]+)?(;base64)?,(.*)$/is.exec(s)
    if (!match) throw new Error('invalid data: URL for media source')
    const [, isBase64, payload] = match
    return isBase64 ? Buffer.from(payload ?? '', 'base64') : Buffer.from(decodeURIComponent(payload ?? ''), 'utf8')
  }
  const path = s.startsWith('file://') ? new URL(s).pathname : s
  // A local file is read off-device → it MUST clear the PathValidator firewall
  // (realpath + granted-root + protected-store blocklist) so a model-chosen
  // path can't exfiltrate ~/.ssh, the WhatsApp auth store, etc.
  const safe = paths ? paths.validate(path) : path
  return readFile(safe)
}

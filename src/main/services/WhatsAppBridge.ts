import { join } from 'node:path'
import { homedir } from 'node:os'
import { rm, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import QRCode from 'qrcode'
import { createLogger, logEvent } from '@shared/logger'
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
import type { ChatAttachment } from '@shared/ipc'
import { jidMeta } from './phoneCountry'
import {
  normalizeJid,
  isGroupJid,
  isBroadcastJid,
  isLidJid,
  isPhoneJid,
  phoneDigits,
  displayJid,
  parseAgentDirective
} from './waJid'
import { installSignalLogFilter } from './signalLogFilter'
import type { PathValidator } from '../security/PathValidator'
import { reportError } from '../core/ErrorReporter'
import { emitChannelHealth, whatsAppStatusToHealth } from '../core/channelHealth'
import { changedUnder } from '../core/settingsDiagnostics'
import { CONTACT_ERROR_MESSAGE, contactStopNotice } from './contactMessages'
import { extractMentionJids, formatGroupRoster, type RosterMember } from './messaging/waMentions'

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
// Media downloader for inbound images. Resolved off the same require (it lives
// on the namespace OR its `.default`, mirroring makeWASocket's interop dance).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const downloadMediaMessage: ((...args: any[]) => Promise<Buffer>) | undefined =
  baileys.downloadMediaMessage ?? baileys.default?.downloadMediaMessage
// Aliased away from a `use*` name so the React hooks lint rule doesn't mistake
// this Baileys helper for a React hook when it's called inside a class method.
const initAuthState = baileys.useMultiFileAuthState
const DisconnectReason = baileys.DisconnectReason
const Browsers = baileys.Browsers
const fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion

const WA_MAX = 4000

/** The placeholder posted while the agent works; it is EDITED in place into the
 *  final reply when the turn completes (so the contact sees one message that
 *  turns from "thinking" into the answer), or deleted if there's nothing to say. */
const THINKING_TEXT = '💭 Thinking…'
/** After the owner replies to a thread themselves, pause auto-reply this long. */
const TAKEOVER_COOLDOWN_MS = 5 * 60_000
/** Upper bound on inbound message text handed to the agent. Inbound bridge
 *  messages bypass IPC's security.clamp (they call chat.start directly), so a
 *  hostile/huge WhatsApp message (up to ~64KB) would otherwise bloat the agent
 *  context + token spend unchecked. Clamp defensively before it enters a turn. */
const MAX_INBOUND_CHARS = 8000
/** Cap on an inbound IMAGE we will download + forward to the vision model.
 *  Larger media is skipped (the agent still gets the `[sent a photo]` text
 *  label). The provider normalizer downscales anyway — this only bounds the
 *  download itself so a huge blob can't be pulled just to be dropped. */
const MAX_INBOUND_IMAGE_BYTES = 16 * 1024 * 1024

/** After a history sync (which fires in chunks), wait this long with no further
 *  batch before deciding catch-up replies — so an answer in a later chunk is
 *  seen before we'd reply to a message it already answered. */
const HISTORY_SETTLE_MS = 3_000
/** Only reply to a missed inbound message this recent — older ones are stored
 *  for display but not answered (replying to a 3-day-old "hi" is worse than silence). */
const CATCHUP_WINDOW_MS = 24 * 60 * 60_000
/** Cap catch-up replies per sync so a long absence can't trigger a reply storm. */
const MAX_CATCHUP_CHATS = 5

/** WhatsApp's status ("story") pseudo-recipient. */
const STATUS_BROADCAST_JID = 'status@broadcast'
/** Max recipients a single status post is addressed to. A status is delivered
 *  per-recipient, so an unbounded audience means a huge fan-out (slow + a real
 *  spam/ban risk). Bounded to the most recently active contacts. */
const MAX_STATUS_AUDIENCE = 200

/**
 * Boot history backfill (on-demand history sync).
 *
 * WhatsApp pushes its bulk history bundle exactly ONCE — when a device is newly
 * linked — as a HISTORY_SYNC_NOTIFICATION that Baileys turns into
 * `messaging-history.set`. On a normal restart with saved credentials that
 * notification never arrives, so nothing back-fills and the workspace looks
 * frozen until the user relinks. The protocol does, however, support REQUESTING
 * older messages per chat (`fetchMessageHistory` → ON_DEMAND sync), whose result
 * comes back through the same `messaging-history.set` handler. So on connect we
 * ask for a shallow window of history for the threads that matter, bounded hard
 * so a large account can't hammer the server (which risks a ban).
 */
/** Messages requested per thread — deep enough for the agent to understand a
 *  group conversation, shallow enough to stay cheap. */
const BACKFILL_TARGET_MESSAGES = 20
/** Max threads back-filled per run. */
const MAX_BACKFILL_THREADS = 8
/** Spacing between on-demand requests (never burst the server). */
const BACKFILL_SPACING_MS = 1_500
/** Let the socket settle (and the offline queue drain) before requesting. */
const BACKFILL_START_DELAY_MS = 8_000
/** `connection: open` fires on every reconnect — on a flaky link that is
 *  hundreds of times per session. Never re-run the backfill more often than this. */
const BACKFILL_COOLDOWN_MS = 30 * 60_000

/**
 * True when a "name" is really just a phone number / jid placeholder (e.g.
 * "+919348433703", "919348433703@s.whatsapp.net", "WhatsApp user"). Used so a
 * real name always wins over a numeric stand-in, and so we never persist a
 * number as if it were a name.
 */
function isNumericName(name: string): boolean {
  const s = name.trim()
  if (!s) return true
  if (s.includes('@')) return true
  if (/^whatsapp user$/i.test(s)) return true
  return /^[+\d][\d\s()-]*$/.test(s)
}

/** Await a fixed delay (unref'd so a pending wait never holds the app open). */
function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

/** Baileys message timestamp → epoch ms (handles number / Long / string). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function waTs(m: any): number {
  const raw = m?.messageTimestamp
  let sec = 0
  if (typeof raw === 'number') sec = raw
  else if (raw && typeof raw.toNumber === 'function') { try { sec = raw.toNumber() } catch { sec = 0 } }
  else if (raw != null) sec = Number(raw) || 0
  return sec > 0 ? sec * 1000 : Date.now()
}

/** Documents the attachment gateway can turn into model-readable input (PDF →
 *  extracted text; text/code/config → inlined). Other document binaries
 *  (audio/video/archives) are NOT downloaded — they stay a text label. */
const FORWARDABLE_DOC_MIME =
  /^(application\/pdf|text\/|application\/(json|xml|javascript|typescript|x-yaml|yaml|x-sh)|application\/[a-z0-9.+-]*\+(json|xml))/i
function isForwardableWhatsAppDoc(mime: string, name: string): boolean {
  const m = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (m) return FORWARDABLE_DOC_MIME.test(m)
  return /\.(pdf|txt|md|markdown|json|xml|csv|tsv|log|ya?ml|toml|ini|cfg|conf|ts|tsx|js|jsx|py|rb|go|rs|java|c|h|cpp|cs|php|sh|sql|html?|css)$/i.test(
    name
  )
}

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
  /** In-flight {@link disconnect} promise. A relink ({@link connect}) awaits it
   *  so a fresh pairing never races a still-running unlink (which would read the
   *  half-wiped/stale auth dir and silently reconnect the old session instead of
   *  showing a QR). Null when no disconnect is running. */
  private disconnecting: Promise<void> | null = null
  /** Monotonic connection generation. {@link openSocket} captures it after its
   *  guard and, once its `await`s (auth load + version fetch) resolve, bails if
   *  the value moved — meaning a {@link teardownAndWipe}/{@link stop} ran while
   *  it was suspended. Without this, a resuming openSocket would re-assign
   *  `this.sock` and re-attach `saveCreds`, RESURRECTING a socket the user just
   *  unlinked and RE-CREATING the auth dir we just wiped. */
  private connGen = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private backoff = 2000
  private reconnectAttempts = 0
  /** Liveness watchdog. Baileys only flips status to disconnected on an EXPLICIT
   *  `connection: 'close'`; a silently-dead link (machine sleep / network drop
   *  with no close frame) otherwise leaves status stuck 'connected' with no
   *  inbound — the "false connected" zombie. This timer checks the real
   *  WebSocket state and forces a reconnect when it's dead. */
  private livenessTimer: ReturnType<typeof setInterval> | null = null
  private static readonly LIVENESS_INTERVAL_MS = 30_000
  /** Timestamp of the last inbound signal from the server (message, receipt,
   *  presence, contact/chat/group sync, or connection update). On a live link
   *  the server pushes ambient traffic constantly, so prolonged silence here is
   *  the tell-tale of the "open socket, dead read-path" zombie that Baileys' own
   *  keepalive CAN'T see: its ping/pong keeps Baileys' internal lastDateRecv
   *  fresh even after WhatsApp has silently stopped delivering messages, so it
   *  never fires connectionLost and the status stays stuck 'connected'. */
  private lastInboundAt = Date.now()
  /** Total inbound silence that triggers an ACTIVE liveness probe — NOT an
   *  immediate reconnect. A quiet account is normal, so we verify with a real
   *  round-trip before acting (no reconnect storms on idle links). */
  private static readonly INBOUND_STALE_MS = 60_000
  /** Upper bound on the active probe round-trip before it's deemed failed. */
  private static readonly PROBE_TIMEOUT_MS = 10_000
  /** Guards against overlapping probes from successive watchdog ticks. */
  private probing = false

  private readonly contactMap = new Map<string, WhatsAppContact>()
  /** Group roster: jid → participants (name + phone + admin), so the agent can
   *  be told who's in a group and @mention them by number. Populated from group
   *  sync + group-metadata events; discarded knowledge before this. */
  private readonly groupParticipants = new Map<string, Array<{ jid: string } & RosterMember>>()
  /**
   * LID (`@lid`) → phone JID (`@s.whatsapp.net`) mapping, learned from contact
   * records that carry BOTH forms. WhatsApp's privacy addressing means the same
   * person can arrive as a LID in one event and a phone number in another; this
   * map lets {@link resolveJid} collapse both to ONE canonical identity/session
   * so a contact never fragments into two threads (and the workspace shows the
   * real number, not the opaque LID that looked like a wrong-country number). */
  private readonly lidToPhone = new Map<string, string>()
  /** Trailing-debounce handle for coalesced `whatsapp:contacts` emits. */
  private contactsEmitTimer: ReturnType<typeof setTimeout> | null = null
  private readonly paused = new Set<string>()
  private readonly takeoverUntil = new Map<string, number>()
  /**
   * Corrupted-session quarantine state machine (Requirement 2.11 / Property 9),
   * tracked per JID alongside `paused`/`takeoverUntil`:
   *
   *   healthy ──(SUSPECT_STREAK consecutive turn failures)──▶ suspect
   *   suspect ──(one more failure → QUARANTINE_STREAK)──▶ quarantined
   *   quarantined ──(successful turn OR owner unpause)──▶ recovered → healthy
   *
   * `failStreak` is the consecutive-failure counter (a SUCCESS resets it to 0);
   * `quarantined` holds the JIDs whose auto-reply is suspended. The flag is
   * persisted on the contact record so the hold survives a restart. Isolated
   * per JID — quarantining one contact never affects another (Property 10).
   */
  private readonly failStreak = new Map<string, number>()
  private readonly quarantined = new Set<string>()
  /** Consecutive turn failures that mark a JID as `suspect` (logged only). */
  private static readonly SUSPECT_STREAK = 2
  /** Consecutive turn failures that quarantine a JID (stop auto-reply + reset). */
  private static readonly QUARANTINE_STREAK = 3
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
  /** Per-DM catch-up accumulator, built from history-sync batches: the latest
   *  owner-reply timestamp (to tell if a message was already answered) and the
   *  latest NEW unanswered inbound message (the one we may reply to on wake). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly historyAccum = new Map<string, { lastFromMeTs: number; latest?: { text: string; ts: number; m: any } }>()
  /** Single-flight + cooldown guards for the boot history backfill. */
  private backfilling = false
  private lastBackfillAt = 0
  /** Debounce handle for {@link runCatchup} — fires once the history sync settles. */
  private catchupTimer: ReturnType<typeof setTimeout> | null = null

  // Per-JID serialization lanes + in-flight task bookkeeping.
  private readonly lanes = new Map<string, Promise<void>>()
  private readonly taskChat = new Map<string, string>()
  private readonly taskBuf = new Map<string, string>()
  private readonly taskResolve = new Map<string, () => void>()
  /** Per-task "thinking" placeholder message key, edited into the final reply on
   *  done. Absent when the socket was offline at turn start (falls back to the
   *  durable-outbox send path). */
  private readonly taskThinking = new Map<string, { key: unknown; jid: string }>()
  /** Per-task lane watchdog timers (cleared when the task finishes normally). */
  private readonly laneWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()
  /** How long a JID lane waits for a task's done/error before force-releasing. */
  private static readonly LANE_WATCHDOG_MS = 5 * 60_000

  /** Replies produced while the socket wasn't sendable (mid-reconnect), queued
   *  per-JID and flushed on the next 'open' so a reply is never silently
   *  dropped (bugfix.md §2.15). Bounded so a long outage can't grow it forever. */
  private readonly outboundQueue = new Map<string, string[]>()
  private static readonly MAX_QUEUED_PER_JID = 20
  /** Persistence failures are surfaced once per operation code to avoid a
   * broken database flooding the renderer on every incoming message. */
  private readonly reportedPersistenceErrors = new Map<string, number>()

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
    // Guard against zombie "connected" sockets for the whole bridge lifetime
    // (the check is a no-op unless status is 'connected' AND the WS is dead).
    this.startLiveness()
    // Rehydrate the contact registry from disk so the workspace shows the full
    // contact list immediately — without waiting for a fresh history sync (or a
    // relink) just to repopulate it.
    this.loadPersistedContacts()
    this.loadPersistedOutbound()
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
        // Rehydrate the quarantine hold too, so a poisoned contact stays
        // isolated across a restart instead of immediately replaying (§2.11/§6).
        if (c.quarantined) this.quarantined.add(c.jid)
        this.contactMap.set(c.jid, {
          ...c,
          paused: this.paused.has(c.jid),
          quarantined: this.quarantined.has(c.jid)
        })
      }
      if (this.contactMap.size > 0) {
        log.info('restored', this.contactMap.size, 'whatsapp contacts from disk')
        this.emitContacts()
      }
    } catch (err) {
      log.error('failed to restore whatsapp contacts', err)
      this.reportPersistenceError('restore_contacts', 'WhatsApp contacts could not be restored from local storage.', err)
    }
  }

  private loadPersistedOutbound(): void {
    if (!this.store || this.outboundQueue.size > 0) return
    try {
      for (const { jid, texts } of this.store.listOutbound()) {
        if (texts.length > 0) this.outboundQueue.set(jid, texts.slice(0, WhatsAppBridge.MAX_QUEUED_PER_JID))
      }
    } catch (err) {
      log.error('failed to restore whatsapp outbox', err)
      this.reportPersistenceError('restore_outbox', 'Pending WhatsApp replies could not be restored.', err)
    }
  }

  /** Persist a contact, swallowing any DB error so a write failure can NEVER
   *  abort a contact sync or stop the list from rendering. */
  private persistContact(c: WhatsAppContact): void {
    try { this.store?.upsertContact(c) } catch (err) {
      log.error('contact persist failed', err)
      this.reportPersistenceError('persist_contact', 'A WhatsApp contact update could not be saved.', err)
    }
  }

  /** Persist a message, swallowing any DB error (best-effort history). Returns
   *  true when a NEW row was written (or there's no store) — false when `waId`
   *  deduped it against an already-stored message. Callers use this to emit /
   *  reply only for genuinely-new messages. */
  private persistMessage(m: WhatsAppMessage, waId?: string): boolean {
    try {
      return this.store?.insertMessage(m, waId ?? null) ?? true
    } catch (err) {
      log.error('message persist failed', err)
      this.reportPersistenceError('persist_message', 'A WhatsApp message could not be saved to history.', err)
      return true // fail-open: still show it
    }
  }

  // ── JID identity resolution (LID ↔ phone) ─────────────────────────────────
  /** Remember that a LID and a phone JID are the SAME person, from a contact
   *  record that carries both. Only records real (@lid ↔ @s.whatsapp.net) pairs. */
  private rememberLid(lid?: string | null, phoneJid?: string | null): void {
    if (!lid || !phoneJid) return
    const l = normalizeJid(lid)
    const p = normalizeJid(phoneJid)
    if (isLidJid(l) && isPhoneJid(p)) this.lidToPhone.set(l, p)
  }

  /** Handle the server's LID→phone reveal (`chats.phoneNumberShare`): learn the
   *  mapping AND backfill the resolved number/country/flag onto the existing LID
   *  contact so it stops rendering as a numberless "WhatsApp user" (the reported
   *  "names fetched but number shows unknown country" bug). Best-effort + guarded
   *  so a malformed payload can never throw out of the socket event handler. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private onPhoneNumberShare(p: any): void {
    try {
      const lidRaw = typeof p?.lid === 'string' ? p.lid : undefined
      const phoneRaw =
        typeof p?.jid === 'string' && isPhoneJid(p.jid) ? p.jid
        : typeof p?.phoneNumber === 'string' ? p.phoneNumber
        : undefined
      if (!lidRaw || !phoneRaw) return
      const lid = normalizeJid(lidRaw)
      const phone = normalizeJid(phoneRaw)
      if (!isLidJid(lid) || !isPhoneJid(phone)) return
      this.rememberLid(lid, phone)
      const existing = this.contactMap.get(lid)
      if (!existing) return
      const meta = jidMeta(phone)
      const updated: WhatsAppContact = { ...existing, phone: meta.phone, country: meta.country, flag: meta.flag, lid }
      this.contactMap.set(lid, updated)
      this.persistContact(updated)
      this.emitContacts()
    } catch (err) {
      log.warn('onPhoneNumberShare failed', err)
    }
  }

  /**
   * The canonical, STABLE routing JID for any incoming jid: normalize it, and
   * if it's a LID we've mapped to a real phone number, return the PHONE jid so a
   * LID-addressed event and the phone contact collapse to ONE session/identity.
   * A LID with no known phone stays a LID (still a stable id) — never a fake
   * phone number. Groups/broadcast are returned normalized, unchanged.
   */
  private resolveJid(jid: string): string {
    const norm = normalizeJid(jid)
    if (isLidJid(norm)) return this.lidToPhone.get(norm) ?? norm
    return norm
  }

  /**
   * Human-facing identifier for a thread, resolved from its canonical jid +
   * best-known name. For a phone contact this is `+<number>`; for a group it's
   * the subject; for a LID with no phone mapping it's a neutral label — NEVER a
   * `+<lid>` (which rendered as a random wrong-country number). Falls back to the
   * name when nothing better exists.
   */
  private computeDisplay(jid: string, name?: string): string {
    if (isGroupJid(jid)) return name?.trim() || 'Group chat'
    if (isPhoneJid(jid)) {
      const digits = phoneDigits(jid)
      return digits ? `+${digits}` : (name?.trim() || displayJid(jid))
    }
    // LID or unknown: a real number isn't derivable — prefer the name, else a
    // neutral label. Never emit `+<opaque-id>`.
    return name?.trim() || displayJid(jid)
  }

  async stop(): Promise<void> {
    this.stopLiveness()
    this.stopCatchup()
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    if (this.contactsEmitTimer) { clearTimeout(this.contactsEmitTimer); this.contactsEmitTimer = null }
    // Invalidate any in-flight openSocket() so a suspended connect can't resurrect
    // the socket we're stopping (see connGen).
    this.connGen++
    this.unsubBus?.()
    this.unsubBus = null
    try { this.sock?.end(undefined) } catch { /* ignore */ }
    this.sock = null
    this.cancelTrackedTasks()
    this.setStatus('disconnected')
  }

  async reconfigure(): Promise<void> {
    // Settings diagnostics (§2.24): record which whatsapp key made this consumer
    // react, so the save→consume trace attributes the reconfigure to a real
    // whatsapp change (a whatsapp control that fires nothing here = unwired).
    const reacted = changedUnder(this.config.lastChange(), 'whatsapp')
    if (reacted.length > 0) log.info('reconfigure reacting to settings change:', reacted.join(', '))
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
    // A relink must NOT race an in-flight unlink: if a disconnect is still
    // running (its bounded logout can take a few seconds), wait for it to fully
    // finish — including wiping the auth dir — so this connect pairs FRESH (new
    // QR) instead of `initAuthState` reading the old creds and silently resuming
    // the previous session in the background.
    if (this.disconnecting) { try { await this.disconnecting } catch { /* proceed to fresh connect */ } }
    this.giveUp = false
    this.reconnectAttempts = 0
    this.backoff = 2000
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
    // Capture this attempt's generation AFTER the single-flight guard. If a
    // teardown/stop bumps connGen while we're awaiting below, we abort instead
    // of resurrecting a socket the user just unlinked.
    const gen = ++this.connGen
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
        // Full-history sync so a fresh link populates the WHOLE address book +
        // chat list + groups — otherwise the workspace shows "no users" until
        // someone messages, which is exactly the reported relink regression.
        // The cost is a one-time replay of old envelopes that can't be decrypted
        // against the current ratchet (libsignal's benign "Bad MAC" chatter);
        // that noise is already quieted by installSignalLogFilter() above, so the
        // amplifier is handled without sacrificing the sync we actually need.
        syncFullHistory: true,
        markOnlineOnConnect: false,
        qrTimeout: 60_000,
        connectTimeoutMs: 60_000,
        // Ping more often than the 30s default so a genuine transport drop is
        // detected and closed (→ our reconnect) in ~25s instead of ~35s. This
        // is the first line of defense; the app-level probe below handles the
        // nastier half-dead case Baileys' keepalive can't see.
        keepAliveIntervalMs: 20_000,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        logger: silentLogger as any
      })
      if (gen !== this.connGen) {
        // A disconnect()/stop() ran while initAuthState/fetchLatestBaileysVersion
        // was awaiting: this attempt is stale. Drop the freshly-created socket
        // WITHOUT attaching listeners, so nothing re-writes the wiped auth dir or
        // resurrects the unlinked session (mirror of connect() awaiting disconnect).
        try { sock.end(undefined) } catch { /* ignore */ }
        return
      }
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
        // Log the ARRIVAL itself, before any ingestion. WhatsApp only pushes this
        // bundle on a fresh link (or in response to our on-demand request), so
        // seeing whether it fires at all — and with how much — is the difference
        // between "the server sent nothing" and "we dropped it".
        logEvent(
          'whatsapp',
          'history.set',
          {
            contacts: Array.isArray(h?.contacts) ? h.contacts.length : 0,
            chats: Array.isArray(h?.chats) ? h.chats.length : 0,
            messages: Array.isArray(h?.messages) ? h.messages.length : 0,
            isLatest: h?.isLatest,
            onDemand: h?.peerDataRequestSessionId ? true : undefined
          },
          'info'
        )
        if (Array.isArray(h?.contacts)) this.ingestContacts(h.contacts)
        if (Array.isArray(h?.chats)) this.ingestChats(h.chats)
        // Messages that arrived while the app was OFF / the socket was down are
        // delivered here (never via the live messages.upsert path) — store them
        // so the workspace shows recent conversations, and reply to the ones we
        // missed. Without this the chat looked frozen and offline senders never
        // got a reply.
        if (Array.isArray(h?.messages)) this.ingestHistoryMessages(h.messages)
      })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('chats.upsert', (cs: any[]) => this.ingestChats(cs))
      // LID→phone reveal (WhatsApp privacy addressing): when the server shares a
      // contact's real phone number for a @lid, learn it so the contact stops
      // showing as a numberless "WhatsApp user" with an unknown country.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('chats.phoneNumberShare', (p: any) => this.onPhoneNumberShare(p))
      // Group metadata (subject/participants) — folds each group into the
      // workspace as a `group` thread so it's visible + targetable.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('groups.upsert', (gs: any[]) => this.ingestGroups(gs))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('groups.update', (gs: any[]) => this.ingestGroups(gs))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sock.ev.on('messages.upsert', (m: any) => this.onMessages(m))
      // Ambient liveness taps: presence + receipts fire constantly on a live
      // link but carry no state we otherwise need — they only refresh the
      // inbound heartbeat so the watchdog can distinguish a healthy-but-quiet
      // link from a dead read-path (see checkLiveness/probeConnection).
      sock.ev.on('presence.update', () => this.markInbound())
      sock.ev.on('message-receipt.update', () => this.markInbound())
    } catch (err) {
      log.error('connect failed', err)
      this.sock = null
      this.setStatus('disconnected')
      reportError(this.bus, {
        code: 'whatsapp.connect_failed',
        source: 'whatsapp',
        severity: 'warning',
        userMessage: 'WhatsApp could not connect and will retry automatically.',
        error: err,
        recoverable: true
      })
      if (this.activeEnabled && !this.giveUp) {
        this.reconnectAttempts += 1
        if (this.reconnectAttempts <= 10) this.scheduleReconnect()
        else this.giveUp = true
      }
    } finally {
      this.connecting = false
    }
  }

  async disconnect(): Promise<void> {
    // Serialize + make idempotent: a second disconnect — or a relink's awaited
    // wait (see connect()) — joins the SAME in-flight teardown instead of racing
    // a second one. `connect()` awaits this promise so a fresh pairing can never
    // overlap an unlink.
    if (this.disconnecting) return this.disconnecting
    this.disconnecting = this.teardownAndWipe()
    try {
      await this.disconnecting
    } finally {
      this.disconnecting = null
    }
  }

  /**
   * The actual unlink. Order matters for the "relink resumes the old session
   * instead of showing a QR" bug:
   *   1. detach ALL socket listeners (so no final `creds.update` from
   *      logout/close can RE-WRITE the auth dir via `saveCreds`);
   *   2. WIPE THE AUTH DIR IMMEDIATELY — before the bounded, possibly-slow
   *      logout — so a relink that races this teardown reads an EMPTY dir and
   *      pairs fresh, instead of `initAuthState` loading stale creds and
   *      silently reconnecting in the background;
   *   3. best-effort server-side logout (the socket holds its creds in memory,
   *      so wiping the dir first doesn't break it);
   *   4. clear all in-memory + persisted state and go to `logged_out`.
   */
  private async teardownAndWipe(): Promise<void> {
    // Block auto-reconnect BEFORE tearing down: a connection.update handler
    // firing mid-teardown could otherwise schedule a reconnect that resurrects
    // the socket we're deliberately dropping.
    this.giveUp = true
    // Invalidate any in-flight openSocket() (suspended at initAuthState/version
    // fetch) so it can't resume and resurrect the socket we're wiping.
    this.connGen++
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    if (this.contactsEmitTimer) { clearTimeout(this.contactsEmitTimer); this.contactsEmitTimer = null }
      this.stopCatchup()
    const sock = this.sock
    this.sock = null
    this.connecting = false
    try { sock?.ev?.removeAllListeners?.() } catch { /* best-effort */ }
    // Wipe auth NOW (listeners are detached, so nothing can recreate it). Doing
    // it BEFORE the logout race is what closes the relink window. Surface a wipe
    // failure — it would break the next pairing — instead of swallowing it.
    await rm(this.authDir, { recursive: true, force: true }).catch((err) => log.error('failed to wipe whatsapp auth dir', err))
    // Best-effort server-side logout, BOUNDED — a dead network must never hang
    // the unlink. If it doesn't settle within 3s we proceed anyway.
    try { await Promise.race([Promise.resolve(sock?.logout?.()), delay(3000)]) } catch { /* ignore */ }
    try { sock?.end?.(undefined) } catch { /* ignore */ }
    this.me = undefined
    this.qr = undefined
    this.contactMap.clear()
    this.lidToPhone.clear()
    this.paused.clear()
    this.takeoverUntil.clear()
    this.replyTimes.clear()
    this.quarantined.clear()
    this.failStreak.clear()
    this.cancelTrackedTasks()
    this.outboundQueue.clear()
    // Wipe persisted contacts + message history so an unlinked account's data
    // doesn't reappear on next launch (privacy).
    try { this.store?.clearAll() } catch (err) { log.error('failed to clear whatsapp store', err) }
    this.setStatus('logged_out')
    this.emitContacts()
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async onConnectionUpdate(u: any): Promise<void> {
    this.markInbound()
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
      this.lastInboundAt = Date.now()
      const user = this.sock?.user
      this.me = { jid: user?.id ?? '', name: user?.name ?? user?.verifiedName ?? 'WhatsApp' }
      // Only announce/emit on a real transition to avoid log spam when Baileys
      // emits multiple `open` updates for one connection.
      if (this.statusValue !== 'connected') {
        this.setStatus('connected')
        log.info('whatsapp connected as', this.me.name)
      }
      logEvent('whatsapp', 'conn.open', { me: this.me.name, receivedPending: Boolean(u.receivedPendingNotifications) }, 'info')
      // Deliver anything that was queued while the socket was down (§2.15).
      void this.flushOutbound()
      // Actively pull the full group list on link (the history sync alone can
      // miss groups the account hasn't recently touched). Best-effort + bounded
      // so a fetch failure never blocks the connection.
      void this.syncGroups()
      // Back-fill older messages for the active threads. Required because the
      // push-based history sync only fires on a FRESH link, which is why a plain
      // restart used to sync nothing at all. Bounded + cooldown-guarded, so the
      // repeated `open` updates of a flaky link can't turn this into a flood.
      void this.backfillHistory()
      // Pull the owner's saved contact names so the agent knows WHO people are
      // (and whom to @mention) instead of seeing bare phone numbers.
      void this.resyncContacts()
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode
      logEvent(
        'whatsapp',
        'conn.close',
        { code: code ?? 'n/a', reason: u.lastDisconnect?.error?.message, attempts: this.reconnectAttempts },
        'info'
      )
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

  // ── liveness watchdog (zombie-connection recovery) ─────────────────────────
  private startLiveness(): void {
    if (this.livenessTimer) return
    this.livenessTimer = setInterval(() => void this.checkLiveness(), WhatsAppBridge.LIVENESS_INTERVAL_MS)
    // Never let this timer alone keep the process alive at quit time.
    this.livenessTimer.unref?.()
  }

  private stopLiveness(): void {
    if (this.livenessTimer) { clearInterval(this.livenessTimer); this.livenessTimer = null }
  }

  /** Cancel a pending history catch-up and drop its accumulator (on stop/unlink). */
  private stopCatchup(): void {
    if (this.catchupTimer) { clearTimeout(this.catchupTimer); this.catchupTimer = null }
    this.historyAccum.clear()
  }

  /** Refresh the inbound-liveness heartbeat: the server just pushed us something
   *  (message / receipt / presence / sync / connection update), so the read path
   *  is provably alive right now. */
  private markInbound(): void {
    this.lastInboundAt = Date.now()
  }

  /** True when the underlying Baileys WebSocket is provably CLOSED. Conservative:
   *  an unknown state is treated as ALIVE, so a healthy socket is never killed on
   *  a false signal (which would cause a reconnect storm). */
  private wsClosed(): boolean {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ws = (this.sock as any)?.ws
    if (!ws) return true
    if (typeof ws.isClosed === 'boolean') return ws.isClosed
    if (typeof ws.isOpen === 'boolean') return !ws.isOpen
    return false
  }

  /**
   * Zombie recovery: correct the stuck 'connected' status and force a fresh
   * reconnect. Because stored creds are intact, `openSocket` re-pairs WITHOUT a
   * QR — so the user gets auto-recovery instead of the manual relink they've
   * been forced into. A no-op-safe teardown of the dead socket first so its
   * listeners can't fire again.
   */
  private forceZombieReconnect(reason: string): void {
    log.warn(`whatsapp liveness watchdog: ${reason} — forcing reconnect`)
    reportError(this.bus, {
      code: 'whatsapp.zombie_connection',
      source: 'whatsapp',
      severity: 'warning',
      userMessage: 'WhatsApp looked connected but the link had died; reconnecting now.',
      recoverable: true
    })
    try { this.sock?.end(undefined) } catch { /* ignore */ }
    this.sock = null
    if (this.activeEnabled && !this.giveUp) {
      if (!this.qr) this.setStatus('connecting')
      this.scheduleReconnect()
    } else {
      this.setStatus('disconnected')
    }
  }

  /**
   * Detect + recover the "false connected" zombie in TWO ways:
   *  1. the WebSocket is provably CLOSED (machine slept / drop with no close
   *     frame) — Baileys never emitted 'close', so status is stuck 'connected';
   *  2. the socket is OPEN but the server has silently stopped delivering — the
   *     nastier half-dead case where Baileys' keepalive ping/pong still
   *     round-trips (so it never fires connectionLost) yet real message
   *     notifications have stopped. We catch this via prolonged inbound silence
   *     CONFIRMED by an active round-trip probe: a quiet account alone never
   *     reconnects (the probe must actually fail), so there is no reconnect
   *     storm. A no-op while genuinely healthy or mid-reconnect.
   */
  private async checkLiveness(): Promise<void> {
    if (this.statusValue !== 'connected') return
    if (this.wsClosed()) {
      this.forceZombieReconnect('status was connected but the WebSocket is dead')
      return
    }
    // Open socket: only investigate after a stretch of TOTAL inbound silence.
    if (Date.now() - this.lastInboundAt < WhatsAppBridge.INBOUND_STALE_MS) return
    if (this.probing) return
    this.probing = true
    let alive: boolean
    try {
      alive = await this.probeConnection()
    } finally {
      this.probing = false
    }
    // A teardown/reconnect may have run while we awaited the probe.
    if (this.statusValue !== 'connected' || !this.sock) return
    if (alive) {
      this.markInbound()
      return
    }
    this.forceZombieReconnect('open socket but the liveness probe got no response (dead read-path)')
  }

  /**
   * Active liveness probe: a real authenticated round-trip (`onWhatsApp` on the
   * linked account's OWN number) bounded by {@link WhatsAppBridge.PROBE_TIMEOUT_MS}.
   * Resolves true only if the server actually answered — the definitive test
   * that the SESSION (not merely the TCP socket) is alive. Conservative: if we
   * can't probe (no socket / number / api) we assume alive, so a missing probe
   * capability never triggers a reconnect on a false signal.
   */
  private async probeConnection(): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sock = this.sock as any
    if (!sock || typeof sock.onWhatsApp !== 'function') return true
    const digits = this.me?.jid ? phoneDigits(normalizeJid(this.me.jid)) : ''
    if (!digits) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('probe timeout')), WhatsAppBridge.PROBE_TIMEOUT_MS)
    })
    try {
      const res = await Promise.race([sock.onWhatsApp(`${digits}@s.whatsapp.net`), timeout])
      return Array.isArray(res)
    } catch (err) {
      log.warn('whatsapp liveness probe failed', err)
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  // ── contacts ─────────────────────────────────────────────────────────────
  /**
   * Derive the CANONICAL contact jid from a Baileys contact record (which may
   * carry `id` [phone OR lid], `jid` [phone form], and `lid` [lid form]),
   * recording any LID↔phone pairing along the way. Prefers the phone identity so
   * the same person never fragments into a LID thread + a phone thread.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private canonicalContactJid(c: any): string | undefined {
    const idNorm = typeof c?.id === 'string' ? normalizeJid(c.id) : undefined
    const phoneField = typeof c?.jid === 'string' && isPhoneJid(c.jid) ? normalizeJid(c.jid) : undefined
    const lidField = typeof c?.lid === 'string' && isLidJid(c.lid) ? normalizeJid(c.lid) : undefined
    const phone = phoneField ?? (idNorm && isPhoneJid(idNorm) ? idNorm : undefined)
    const lid = lidField ?? (idNorm && isLidJid(idNorm) ? idNorm : undefined)
    this.rememberLid(lid, phone)
    return phone ?? lid ?? idNorm
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private ingestContacts(list: any[]): void {
    if (!Array.isArray(list)) return
    let changed = false
    for (const c of list) {
      const jid = this.canonicalContactJid(c)
      // Skip groups/broadcast here — groups arrive via groups.upsert/chats and
      // are tracked as their own `group` threads.
      if (!jid || isGroupJid(jid) || isBroadcastJid(jid)) continue
      const meta = jidMeta(jid)
      // Prefer a real saved/business name, then the contact's push name, then the
      // resolved display. Never downgrade a known name to a bare number.
      const realName = c.name || c.verifiedName || c.notify
      const existing = this.contactMap.get(jid)
      const name = realName || existing?.name || this.computeDisplay(jid, meta.isLid ? undefined : meta.display)
      const contact: WhatsAppContact = {
        jid,
        name,
        status: existing?.status ?? 'known_unchatted',
        lastActiveAt: existing?.lastActiveAt,
        paused: this.paused.has(jid),
        quarantined: this.quarantined.has(jid),
        unread: existing?.unread ?? 0,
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
  }

  /** Mark a 1:1 contact engaged (they messaged, or we messaged them). `jid` is
   *  expected already-resolved by the caller; re-resolving is idempotent. */
  private markEngaged(jid?: string, name?: string): void {
    if (!jid) return
    const resolved = this.resolveJid(jid)
    if (isGroupJid(resolved) || isBroadcastJid(resolved)) return
    const meta = jidMeta(resolved)
    const existing = this.contactMap.get(resolved)
    const keptName = existing?.name && existing.name !== meta.display ? existing.name : undefined
    const finalName = name || keptName || this.computeDisplay(resolved, meta.isLid ? undefined : meta.display)
    const contact: WhatsAppContact = {
      jid: resolved,
      name: finalName,
      status: 'engaged',
      lastActiveAt: Date.now(),
      paused: this.paused.has(resolved),
      quarantined: this.quarantined.has(resolved),
      unread: existing?.unread ?? 0,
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

  /** Fold the synced chat list into engaged threads. A chat may be a 1:1 OR a
   *  group; group chats are tracked as `group` threads (subject = chat name). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private ingestChats(list: any[]): void {
    if (!Array.isArray(list)) return
    let changed = false
    for (const c of list) {
      const rawJid = typeof c?.id === 'string' ? c.id : undefined
      if (!rawJid || isBroadcastJid(rawJid)) continue
      const lastActive = c.conversationTimestamp ? Number(c.conversationTimestamp) * 1000 : undefined
      if (isGroupJid(rawJid)) {
        // A group chat entry: track it as a group thread using the chat name as
        // the subject (groups.upsert/groupFetchAllParticipating fill richer data).
        if (this.upsertGroupContact(normalizeJid(rawJid), c.name, undefined, lastActive)) changed = true
        continue
      }
      const jid = this.resolveJid(rawJid)
      const meta = jidMeta(jid)
      const existing = this.contactMap.get(jid)
      const chatName = c.name || c.notify
      const keptName = existing?.name && existing.name !== meta.display ? existing.name : undefined
      const name = chatName || keptName || this.computeDisplay(jid, meta.isLid ? undefined : meta.display)
      const contact: WhatsAppContact = {
        jid,
        name,
        status: 'engaged',
        lastActiveAt: lastActive ?? existing?.lastActiveAt ?? Date.now(),
        paused: this.paused.has(jid),
        quarantined: this.quarantined.has(jid),
        unread: existing?.unread ?? 0,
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
  }

  // ── groups ───────────────────────────────────────────────────────────────
  /** Upsert a group thread into the contact registry. Returns true if changed.
   *  Keeps the richest known subject (never downgrades a real name to a label). */
  private upsertGroupContact(
    groupJid: string,
    subject?: string,
    participantCount?: number,
    lastActiveAt?: number
  ): boolean {
    if (!isGroupJid(groupJid)) return false
    const existing = this.contactMap.get(groupJid)
    // A group is INACTIVE (held) by default — the agent must be @-tagged to
    // join, so it never auto-replies in a group it was merely added to. For a
    // group we reuse the `paused` flag INVERTED: paused ⇔ not active. A NEW group
    // is added to `paused` on first sight so the default is silent. (A persisted
    // group reloads its paused/active state from disk via loadPersistedContacts.)
    if (!existing && !this.paused.has(groupJid)) this.paused.add(groupJid)
    const name = subject?.trim() || existing?.name || 'Group chat'
    const contact: WhatsAppContact = {
      jid: groupJid,
      name,
      status: 'engaged',
      lastActiveAt: lastActiveAt ?? existing?.lastActiveAt ?? Date.now(),
      paused: this.paused.has(groupJid),
      quarantined: this.quarantined.has(groupJid),
      unread: existing?.unread ?? 0,
      kind: 'group',
      participantCount: participantCount ?? existing?.participantCount,
      display: participantCount ? `${participantCount} members` : (existing?.display ?? 'Group')
    }
    this.contactMap.set(groupJid, contact)
    this.persistContact(contact)
    return true
  }

  /** Ingest a batch of Baileys group metadata objects (groups.upsert/update). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private ingestGroups(list: any[]): void {
    if (!Array.isArray(list)) return
    let changed = false
    for (const g of list) {
      const jid = typeof g?.id === 'string' ? normalizeJid(g.id) : undefined
      if (!jid || !isGroupJid(jid)) continue
      const size = typeof g?.size === 'number' ? g.size : Array.isArray(g?.participants) ? g.participants.length : undefined
      if (this.upsertGroupContact(jid, g.subject, size)) changed = true
      // Keep the participant roster (name + number + admin) so the agent can be
      // told who's present and @mention them — this was previously discarded.
      if (Array.isArray(g?.participants)) this.captureParticipants(jid, g.participants)
    }
    if (changed) this.emitContacts()
  }

  /** Map + store a group's raw Baileys participant list as roster members
   *  (jid + resolved name + phone digits + admin). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private captureParticipants(groupJid: string, raw: any[]): void {
    const members: Array<{ jid: string } & RosterMember> = []
    for (const p of raw) {
      const rawId = typeof p?.id === 'string' ? p.id : typeof p?.jid === 'string' ? p.jid : ''
      if (!rawId) continue
      const jid = normalizeJid(rawId)
      // Prefer the phone form (a LID participant resolves to its phone jid when known).
      const phoneJid = isPhoneJid(jid) ? jid : this.resolveJid(jid)
      const phone = isPhoneJid(phoneJid) ? phoneDigits(phoneJid) : undefined
      const admin = p?.admin === 'admin' || p?.admin === 'superadmin' || p?.isAdmin === true || p?.isSuperAdmin === true
      // NOTE: the name is resolved LAZILY in groupInfo(), not frozen here. Group
      // metadata arrives at connect — before any pushName has been learned — so
      // snapshotting the name here permanently pinned every member to their bare
      // number even after we later learned who they are.
      members.push({ jid, name: '', phone, admin })
    }
    if (members.length > 0) this.groupParticipants.set(groupJid, members)
  }

  /**
   * Group session info for the agent: subject, participant count, and the roster
   * (each member's name, phone number, jid, admin flag) so it knows who is in
   * the group and can @mention them. Returns null for a non-group / unknown jid.
   */
  groupInfo(jid: string): { jid: string; subject: string; count: number; participants: Array<{ jid: string } & RosterMember> } | null {
    const gjid = normalizeJid(jid)
    if (!isGroupJid(gjid)) return null
    const contact = this.contactMap.get(gjid)
    const roster = this.groupParticipants.get(gjid) ?? []
    if (!contact && roster.length === 0) return null
    // Resolve each member's name AT READ TIME so names learned since the group
    // metadata arrived (address-book sync, or a pushName from any message they
    // sent) are reflected — that is what lets the agent tag people by name.
    const participants = roster.map((m) => ({ ...m, name: m.name?.trim() || this.senderName(m.jid) }))
    return {
      jid: gjid,
      subject: contact?.name ?? 'Group chat',
      count: contact?.participantCount ?? participants.length,
      participants
    }
  }

  /** Actively fetch every group the account participates in. Best-effort +
   *  bounded: a failure is logged (and retried once) but never blocks connect. */
  private async syncGroups(retry = true): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sock = this.sock as any
    if (!sock || typeof sock.groupFetchAllParticipating !== 'function') return
    try {
      const all = (await sock.groupFetchAllParticipating()) as Record<string, { id?: string; subject?: string; size?: number; participants?: unknown[] }>
      const groups = Object.values(all ?? {})
      if (groups.length > 0) this.ingestGroups(groups)
      log.info('synced', groups.length, 'whatsapp groups')
    } catch (err) {
      log.warn('group sync failed', err)
      // Self-recovery: one delayed retry (the socket may still be settling on a
      // fresh link). Never surface to the user — groups also arrive via events.
      if (retry) setTimeout(() => { void this.syncGroups(false) }, 5_000)
    }
  }

  /** Best-known display name for a group participant. */
  private senderName(participantJid: string | undefined, pushName?: string): string {
    if (!participantJid) return pushName?.trim() || 'Someone'
    const resolved = this.resolveJid(participantJid)
    const known = this.contactMap.get(resolved)?.name
    // A stored "name" that is really just the number is NOT a name: prefer the
    // live pushName over it, so the agent says "Ravi" instead of "+9193…".
    if (known && !isNumericName(known)) return known
    return pushName?.trim() || known || this.computeDisplay(resolved)
  }

  /**
   * LEARN a person's display name from a message's `pushName` (the name they set
   * on their own WhatsApp) and persist it.
   *
   * Why this matters: the owner's ADDRESS-BOOK names live on the phone and only
   * reach us through app-state sync, which can be absent or incomplete — leaving
   * the agent staring at bare numbers, unable to say who sent what or whom to
   * @mention. Every inbound message, however, carries `pushName`. Capturing it
   * gives every active participant a real name within one message, with no
   * dependency on the address book at all.
   *
   * Never DOWNGRADES: a real stored name (address book) is kept over a pushName,
   * and a numeric placeholder is always replaced by a real name.
   */
  private learnPushName(participantJid: string | undefined, pushName?: string): void {
    const clean = pushName?.trim()
    if (!participantJid || !clean || isNumericName(clean)) return
    const jid = this.resolveJid(participantJid)
    if (isGroupJid(jid) || isBroadcastJid(jid)) return
    const existing = this.contactMap.get(jid)
    // Keep an already-known REAL name (the address book wins over a pushName).
    if (existing?.name && !isNumericName(existing.name)) return
    const meta = jidMeta(jid)
    const contact: WhatsAppContact = {
      ...(existing ?? {
        status: 'known_unchatted' as const,
        paused: this.paused.has(jid),
        quarantined: this.quarantined.has(jid),
        unread: 0,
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
    logEvent('whatsapp', 'contact.name_learned', { jid: redactJid(jid), source: 'pushName' })
    this.emitContacts()
  }

  /**
   * Handle one inbound GROUP message:
   *  1. attribute the sender and store it in the group thread (readable
   *     multi-party history + context to seed from);
   *  2. detect an agent directive (`@tag` mention, native @-mention, `_hold`,
   *     `_resume`) — see {@link parseAgentDirective};
   *  3. an authorized mention ACTIVATES the group (agent joins) and answers; a
   *     `_hold` deactivates it; while ACTIVE the agent replies to participants'
   *     messages too (but never talks over the owner's own untagged messages).
   *
   * A group is INACTIVE by default (reuses the `paused` flag inverted), so the
   * agent stays silent in every group until the owner (or, when
   * `groupAllowAnyone`, any participant) summons it.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private onGroupMessage(m: any, groupJid: string): void {
    const text = extractText(m.message)
    if (!text) return
    const gjid = normalizeJid(groupJid)
    const fromMe = Boolean(m.key?.fromMe)

    // Skip echoes of the agent's OWN sends (tracked ids) — not owner input.
    if (fromMe) {
      const id: string | undefined = m.key?.id
      if (id && this.sentMessageIds.has(id)) { this.sentMessageIds.delete(id); return }
    }

    // Learn who this participant is FIRST, so the attribution below (and the
    // group roster the agent reads to @mention people) uses their real name.
    if (!fromMe) this.learnPushName(m.key?.participant, m.pushName)
    const who = fromMe ? (this.me?.name?.trim() || 'You') : this.senderName(m.key?.participant, m.pushName)
    logEvent('whatsapp', 'inbound.message', { jid: redactJid(gjid), kind: 'group', fromMe, chars: text.length })
    this.upsertGroupContact(gjid, undefined, undefined, Date.now())
    this.emitMessage({ jid: gjid, direction: fromMe ? 'outbound' : 'inbound', text: `${who}: ${text}`, createdAt: Date.now() }, m.key?.id)

    const wa = this.config.get().whatsapp
    if (!wa.enabled || !wa.autoReply) return
    // A quarantined group is held like `paused`: logged, never replayed (§2.11).
    if (this.quarantined.has(gjid)) return

    const tag = (wa.agentTag ?? '').trim()
    const dir = parseAgentDirective(text, tag, this.isSelfMentioned(m))
    const active = !this.paused.has(gjid) // group active ⇔ not held

    if (dir.mentioned) {
      // Authorization: the owner (fromMe) may always summon; a participant only
      // when the owner opted into groupAllowAnyone. Fail-closed otherwise.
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
      // Plain mention or `_resume` → ACTIVATE the group and answer.
      if (!active) this.setPaused(gjid, false)
      const request = dir.cleaned || (dir.resume ? "I'm back — how can I help?" : 'Hi — how can I help the group?')
      this.enqueueGroup(gjid, request, who, text, m)
      return
    }

    // Not addressed to the agent. Participate ONLY while active, and never reply
    // to the owner's own untagged messages (they're steering the conversation).
    if (!active || fromMe) return
    this.enqueueGroup(gjid, text, who, text, m)
  }

  /**
   * Download an inbound WhatsApp IMAGE into a bounded `data:` URL so it reaches
   * the vision model through the SAME normalized path as a desktop/browser
   * screenshot: ChatService attachment → live memory → Orchestrator →
   * the ProviderService.stream() preflight gateway (media-type sniff + downscale/transcode) →
   * provider. ONLY images are forwarded — video/audio/documents stay
   * text-described (the model can't view them). Best-effort: returns null on a
   * non-image message, an oversized file, a missing downloader, or ANY download
   * error, so the caller cleanly falls back to the existing `[sent a photo]`
   * text label (no regression, never a thrown lane).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async downloadInboundMedia(m: any): Promise<ChatAttachment | null> {
    if (typeof downloadMediaMessage !== 'function') return null
    const img = m?.message?.imageMessage
    const doc = m?.message?.documentMessage
    const isImg = Boolean(img)
    const media = img ?? doc
    if (!media) return null
    // A document rides through only when the gateway can turn it into model
    // input (PDF/text). Audio/video/archives sent as a document are left as the
    // existing `[sent a document]` text label, so a channel never forwards media
    // that would earn a guaranteed provider rejection.
    if (!isImg) {
      const dmime = typeof doc.mimetype === 'string' ? doc.mimetype : ''
      const dname = typeof doc.fileName === 'string' ? doc.fileName : 'whatsapp-file'
      if (!isForwardableWhatsAppDoc(dmime, dname)) return null
    }
    // Skip an already-too-large blob up front (fileLength is advisory) so we
    // never pull a huge file just to drop it after the fact.
    const advertised = Number(media.fileLength ?? 0)
    if (advertised && advertised > MAX_INBOUND_IMAGE_BYTES) return null
    try {
      const buf = (await downloadMediaMessage(
        m,
        'buffer',
        {},
        // reuploadRequest lets Baileys re-fetch media whose keys rotated; bound
        // to the live socket so an expired file can still be pulled.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { logger: silentLogger as any, reuploadRequest: this.sock?.updateMediaMessage?.bind(this.sock) }
      )) as Buffer
      if (!buf || buf.length === 0 || buf.length > MAX_INBOUND_IMAGE_BYTES) return null
      if (isImg) {
        const mime =
          typeof img.mimetype === 'string' && /^image\//i.test(img.mimetype)
            ? img.mimetype.split(';')[0]!.trim()
            : 'image/jpeg'
        return { name: 'whatsapp-image', mime, kind: 'image', dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
      }
      const mime = (typeof doc.mimetype === 'string' ? doc.mimetype.split(';')[0]?.trim() : '') || 'application/octet-stream'
      const name = typeof doc.fileName === 'string' && doc.fileName ? doc.fileName : 'whatsapp-file'
      return { name, mime, kind: 'file', dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
    } catch (err) {
      log.warn('inbound whatsapp media download failed', err)
      return null
    }
  }

  // ── offline / history sync (messages received while we were away) ───────────
  /**
   * Ingest a Baileys history-sync batch (`messaging-history.set` h.messages):
   * the messages that arrived while the app was OFF or the socket was down,
   * which the live `messages.upsert` path never sees. Each is persisted (deduped
   * by wa_id, so repeated syncs never duplicate the chat log), so the workspace
   * shows recent conversations; NEW inbound DMs are accumulated so a bounded,
   * debounced catch-up can reply to the ones we missed. History arrives in
   * chunks — we accumulate across them and decide catch-up once it settles
   * ({@link scheduleCatchup}), so an answer in a later chunk is seen first.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private ingestHistoryMessages(messages: any[], opts: { emit?: boolean; source?: string } = {}): void {
    if (!Array.isArray(messages)) return
    const source = opts.source ?? 'history'
    let stored = 0
    let seen = 0
    for (const m of messages) {
      const rawJid: string | undefined = m?.key?.remoteJid
      const waId: string | undefined = m?.key?.id
      if (!rawJid || !waId || isBroadcastJid(rawJid)) continue
      seen++
      const fromMe = Boolean(m.key?.fromMe)
      const text = extractText(m.message)
      const ts = waTs(m)
      const isGroup = isGroupJid(rawJid)
      const jid = isGroup ? normalizeJid(rawJid) : this.resolveJid(rawJid)

      // Persist for display, deduped by wa_id. A BULK history replay does not
      // emit (the view loads persisted history on open, and emitting thousands
      // of rows would flood IPC); an OFFLINE batch — the handful of messages the
      // server queued while we were away — DOES emit (`opts.emit`) so the open
      // workspace conversation updates the moment we reconnect.
      let isNew = false
      if (text) {
        // Offline/history messages are just as good a source of names as live
        // ones — learn the sender before attributing the line.
        if (!fromMe) this.learnPushName(isGroup ? m.key?.participant : jid, m.pushName)
        const displayText = isGroup
          ? `${fromMe ? (this.me?.name?.trim() || 'You') : this.senderName(m.key?.participant, m.pushName)}: ${text}`
          : text
        const row: WhatsAppMessage = { jid, direction: fromMe ? 'outbound' : 'inbound', text: displayText, createdAt: ts }
        isNew = opts.emit ? this.emitMessage(row, waId) : this.persistMessage(row, waId)
        if (isNew) {
          stored++
          if (isGroup) this.upsertGroupContact(jid, undefined, undefined, ts)
          else this.markEngaged(jid, m.pushName)
        }
        logEvent('whatsapp', 'inbound.stored', {
          source,
          jid: redactJid(jid),
          kind: isGroup ? 'group' : 'dm',
          dir: fromMe ? 'out' : 'in',
          chars: text.length,
          ts,
          fresh: isNew
        })
      }

      // Catch-up accumulation (DMs only — groups require a live @-tag, never a
      // stale one from history). Track the latest owner reply (from ANY fromMe,
      // even a previously-seen one) and the latest NEW unanswered inbound.
      if (!isGroup) {
        const acc = this.historyAccum.get(jid) ?? { lastFromMeTs: 0 }
        if (fromMe) acc.lastFromMeTs = Math.max(acc.lastFromMeTs, ts)
        else if (text && isNew && (!acc.latest || ts > acc.latest.ts)) acc.latest = { text, ts, m }
        this.historyAccum.set(jid, acc)
      }
    }
    // ALWAYS log the outcome — including "0 new", which is the signal that a
    // sync ran but the server sent nothing we didn't already have. The old code
    // only logged when stored > 0, so a sync that delivered nothing looked
    // identical to a sync that never happened at all.
    log.info(`whatsapp ${source} sync: ${stored} new message(s) stored (${seen} in batch)`)
    logEvent('whatsapp', 'sync.batch', { source, batch: messages.length, usable: seen, stored }, 'info')
    this.scheduleCatchup()
  }

  /**
   * Pull the owner's ADDRESS BOOK (saved contact names) from WhatsApp's app-state
   * store on connect.
   *
   * The saved names the owner sees in WhatsApp live on the PHONE and reach a
   * companion device only through app-state sync — they are NOT part of the
   * message stream. Without this the contact registry fills with `+91…`
   * placeholders (the observed state: 289 of 299 contacts had no name), so the
   * agent could not say who sent what, and had no names to @mention in a group.
   *
   * `resyncAppState` re-fetches those collections and emits `contacts.upsert`,
   * which {@link ingestContacts} already turns into named contacts. Best-effort:
   * an unsupported build or a failed patch just logs and leaves the pushName-based
   * naming (see {@link learnPushName}) as the fallback.
   */
  private async resyncContacts(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sock = this.sock as any
    if (!sock || typeof sock.resyncAppState !== 'function') {
      logEvent('whatsapp', 'contacts.resync.skipped', { reason: sock ? 'unsupported' : 'no_socket' }, 'info')
      return
    }
    // `critical_unblock_low` carries the contact list; the `regular*` collections
    // carry chat/contact mutations that also name people.
    const collections = ['critical_unblock_low', 'regular_high', 'regular_low']
    for (const name of collections) {
      if (!this.sock || !this.activeEnabled) return
      try {
        await sock.resyncAppState([name], false)
        logEvent('whatsapp', 'contacts.resync', { collection: name }, 'info')
      } catch (err) {
        // A single collection can fail (missing app-state key) without harming
        // the others — never let it break the connection.
        log.warn(`whatsapp contact resync failed for ${name}:`, (err as Error)?.message)
        logEvent('whatsapp', 'contacts.resync.failed', { collection: name, error: (err as Error)?.message }, 'info')
      }
    }
    const named = [...this.contactMap.values()].filter((c) => c.kind !== 'group' && c.name && !isNumericName(c.name)).length
    log.info(`whatsapp address book: ${named} of ${this.contactMap.size} contacts have a real name`)
    logEvent('whatsapp', 'contacts.resync.done', { named, total: this.contactMap.size }, 'info')
  }

  /**
   * Ask WhatsApp for a shallow window of older history for the threads that
   * matter, so RESTARTING the app back-fills context instead of requiring a
   * relink (see the {@link BACKFILL_TARGET_MESSAGES} block comment for why the
   * push-based history sync alone is not enough).
   *
   * Results arrive asynchronously through `messaging-history.set` →
   * {@link ingestHistoryMessages}, which persists them deduped by wa_id, so this
   * method only issues requests. Every failure mode is non-fatal: no store, no
   * socket, an older Baileys without the API, or a rejected request all just log
   * and leave the existing behavior untouched.
   *
   * LIMITATION worth knowing: a request must be ANCHORED on a message we already
   * hold (WhatsApp fetches what came *before* a known message), so a thread with
   * no stored messages cannot be back-filled — there is no protocol call that
   * says "give me this chat from scratch" outside the one-time link bundle.
   */
  private async backfillHistory(): Promise<void> {
    if (this.backfilling) return
    const sock = this.sock
    if (!this.store || !sock || !this.activeEnabled) {
      logEvent('whatsapp', 'backfill.skipped', { reason: !this.store ? 'no_store' : !sock ? 'no_socket' : 'disabled' }, 'info')
      return
    }
    if (typeof sock.fetchMessageHistory !== 'function') {
      // Older Baileys build without on-demand history sync.
      logEvent('whatsapp', 'backfill.skipped', { reason: 'unsupported' }, 'info')
      return
    }
    const since = Date.now() - this.lastBackfillAt
    if (this.lastBackfillAt > 0 && since < BACKFILL_COOLDOWN_MS) {
      logEvent('whatsapp', 'backfill.skipped', { reason: 'cooldown', sinceMs: since })
      return
    }
    this.backfilling = true
    this.lastBackfillAt = Date.now()
    try {
      // Let the connection settle first: the offline queue lands right after
      // `open`, and those messages may already cover what we'd request.
      await delayMs(BACKFILL_START_DELAY_MS)
      if (this.sock !== sock || !this.activeEnabled) {
        logEvent('whatsapp', 'backfill.skipped', { reason: 'socket_changed' }, 'info')
        return
      }
      let anchors: Array<{ jid: string; waId: string; fromMe: boolean; createdAt: number; count: number }>
      try {
        anchors = this.store.historyAnchors(MAX_BACKFILL_THREADS * 4)
      } catch (err) {
        log.warn('whatsapp backfill: could not read history anchors', err)
        return
      }
      // Only threads that are actually SHALLOW need topping up; a thread that
      // already holds the target depth is left alone (keeps the run cheap).
      const targets = anchors.filter((a) => a.waId && a.count < BACKFILL_TARGET_MESSAGES).slice(0, MAX_BACKFILL_THREADS)
      log.info(
        `whatsapp history backfill: requesting ${BACKFILL_TARGET_MESSAGES} older message(s) for ${targets.length} thread(s)` +
          ` (${anchors.length} candidate thread(s))`
      )
      logEvent(
        'whatsapp',
        'backfill.start',
        { candidates: anchors.length, requesting: targets.length, perThread: BACKFILL_TARGET_MESSAGES },
        'info'
      )
      for (const a of targets) {
        if (this.sock !== sock || !this.activeEnabled) return
        try {
          await sock.fetchMessageHistory(
            BACKFILL_TARGET_MESSAGES,
            { remoteJid: a.jid, id: a.waId, fromMe: a.fromMe },
            a.createdAt
          )
          logEvent('whatsapp', 'backfill.request', { jid: redactJid(a.jid), held: a.count, want: BACKFILL_TARGET_MESSAGES }, 'info')
        } catch (err) {
          // A single rejected request must not abort the rest.
          log.warn('whatsapp backfill request failed', redactJid(a.jid), err)
          logEvent('whatsapp', 'backfill.failed', { jid: redactJid(a.jid), error: (err as Error)?.message }, 'info')
        }
        await delayMs(BACKFILL_SPACING_MS)
      }
      logEvent('whatsapp', 'backfill.done', { requested: targets.length }, 'info')
    } catch (err) {
      log.warn('whatsapp history backfill failed', err)
    } finally {
      this.backfilling = false
    }
  }

  private scheduleCatchup(): void {
    if (this.catchupTimer) clearTimeout(this.catchupTimer)
    this.catchupTimer = setTimeout(() => { this.catchupTimer = null; this.runCatchup() }, HISTORY_SETTLE_MS)
    this.catchupTimer.unref?.()
  }

  /**
   * Once the history sync settles, reply to the messages that arrived while we
   * were away: the latest NEW, UNANSWERED, RECENT inbound per DM — bounded to
   * {@link MAX_CATCHUP_CHATS} so a long absence can't trigger a reply storm.
   * Each runs through the normal per-JID lane + all reply gates (autoReply /
   * allowlist / paused / quarantine / rate-limit) via {@link enqueue}, so
   * nothing here bypasses them.
   */
  private runCatchup(): void {
    const now = Date.now()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const candidates: Array<{ jid: string; text: string; ts: number; m: any }> = []
    for (const [jid, acc] of this.historyAccum) {
      const li = acc.latest
      if (!li) continue
      if (li.ts <= acc.lastFromMeTs) continue // already answered (by owner or agent)
      if (now - li.ts > CATCHUP_WINDOW_MS) continue // too old to reply now
      candidates.push({ jid, text: li.text, ts: li.ts, m: li.m })
    }
    const considered = this.historyAccum.size
    this.historyAccum.clear()
    if (candidates.length === 0) {
      // Why nothing was answered: every accumulated thread was already answered,
      // or its newest missed message was older than the catch-up window.
      logEvent('whatsapp', 'catchup.none', { threads: considered, windowMs: CATCHUP_WINDOW_MS }, 'info')
      return
    }
    candidates.sort((a, b) => b.ts - a.ts) // newest missed first
    const chosen = candidates.slice(0, MAX_CATCHUP_CHATS)
    const skipped = candidates.length - chosen.length
    log.info('whatsapp catch-up: replying to', chosen.length, 'missed conversation(s)', skipped > 0 ? `(${skipped} older skipped)` : '')
    logEvent('whatsapp', 'catchup.run', { threads: considered, candidates: candidates.length, replying: chosen.length, skipped }, 'info')
    for (const c of chosen) {
      logEvent('whatsapp', 'catchup.reply', { jid: redactJid(c.jid), ageMs: Date.now() - c.ts, chars: c.text.length }, 'info')
      this.enqueue(c.jid, c.text, c.m)
    }
  }

  // ── inbound messages ───────────────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private onMessages(payload: any): void {
    // Any messages.upsert — even a non-'notify' batch — proves the server is
    // still pushing to us: refresh the heartbeat before any filtering below.
    this.markInbound()
    const type = typeof payload?.type === 'string' ? payload.type : 'unknown'
    if (!Array.isArray(payload?.messages)) {
      logEvent('whatsapp', 'inbound.batch.empty', { type })
      return
    }
    const count = payload.messages.length

    // ── THE OFFLINE-DELIVERY FIX ────────────────────────────────────────────
    // Baileys labels a batch 'notify' for a LIVE message and 'append' for one
    // the server had QUEUED because we were offline
    // (messages-recv: `upsertMessage(msg, node.attrs.offline ? 'append' :
    // 'notify')`). This handler used to `return` on anything that wasn't
    // 'notify', so EVERY message that arrived while the app was closed or the
    // socket was down was silently discarded — the workspace never updated on
    // boot, and people who messaged while we were away never got a reply. Worse,
    // the log line sat BELOW that early return, so the drop left no trace at all.
    //
    // Offline batches now go through the history/catch-up path, which persists
    // (deduped by wa_id), emits to the open conversation, and lets the bounded,
    // debounced catch-up decide which missed DMs to answer — through the SAME
    // reply gates as a live message, so nothing here bypasses them.
    if (type === 'append') {
      log.info(`whatsapp offline delivery: ${count} queued message(s) received`)
      logEvent('whatsapp', 'inbound.batch', { type, count, offline: true }, 'info')
      this.ingestHistoryMessages(payload.messages, { emit: true, source: 'offline' })
      return
    }

    if (type !== 'notify') {
      // Any other batch kind is not a deliverable message (Baileys internal
      // append/replace flows). Logged — never silently dropped again.
      logEvent('whatsapp', 'inbound.batch.ignored', { type, count }, 'info')
      return
    }

    // Visibility: log every real-time inbound batch so "not receiving messages"
    // is diagnosable from the logs — no log line here for a message you sent
    // means the socket isn't actually delivering (a dead/zombie link), not a
    // downstream filter.
    log.info('whatsapp inbound:', count, 'message(s) received')
    logEvent('whatsapp', 'inbound.batch', { type, count, offline: false }, 'info')
    for (const m of payload.messages) {
      const rawJid: string | undefined = m?.key?.remoteJid
      if (!rawJid || isBroadcastJid(rawJid)) {
        logEvent('whatsapp', 'inbound.skipped', { reason: rawJid ? 'broadcast' : 'no_jid' })
        continue
      }
      if (isGroupJid(rawJid)) { this.onGroupMessage(m, rawJid); continue }
      const jid = this.resolveJid(rawJid)
      const text = extractText(m.message)
      logEvent('whatsapp', 'inbound.message', {
        jid: redactJid(jid),
        kind: 'dm',
        fromMe: Boolean(m.key?.fromMe),
        chars: text ? text.length : 0,
        media: !text && m?.message ? Object.keys(m.message)[0] : undefined
      })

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
          this.emitMessage({ jid, direction: 'outbound', text, createdAt: Date.now() }, m.key?.id)
        }
        continue
      }

      if (!text) {
        // A media-only message with no caption carries no prompt for the agent.
        logEvent('whatsapp', 'inbound.skipped', { jid: redactJid(jid), reason: 'no_text' }, 'info')
        continue
      }
      this.markEngaged(jid, m.pushName)
      // Pass the WhatsApp message id so a later history re-sync of this same
      // message dedups (no duplicate row / re-reply).
      const fresh = this.emitMessage({ jid, direction: 'inbound', text, createdAt: Date.now() }, m.key?.id)
      if (!fresh) {
        // Already stored (the server re-delivered it) — logged, not re-answered.
        logEvent('whatsapp', 'inbound.skipped', { jid: redactJid(jid), reason: 'duplicate' }, 'info')
        continue
      }
      // Pass the raw message node so the lane can download any inbound image and
      // forward it to the vision model (best-effort — see downloadInboundImage).
      this.enqueue(jid, text, m)
    }
  }

  /** Per-JID FIFO lane: same contact serializes, different contacts parallelize.
   *  `m` is the raw Baileys message node (carried so the lane can download an
   *  inbound image after the auth/active gates pass). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private enqueue(jid: string, text: string, m?: any): void {
    this.runOnLane(jid, () => this.process(jid, text, m), text)
  }

  /** Enqueue a GROUP turn on the same per-JID FIFO lane as DMs. `request` is the
   *  cleaned prompt (tag stripped); `original` is kept for dead-lettering; `m` is
   *  the raw Baileys node carried so the lane can forward an inbound image. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private enqueueGroup(groupJid: string, request: string, sender: string, original: string, m?: any): void {
    this.runOnLane(groupJid, () => this.processGroup(groupJid, request, sender, m), original)
  }

  /**
   * Run one agent turn on the per-JID serialization lane, with the shared
   * failure handling: record the failure (quarantine streak), report it over the
   * error contract, send the contact/group a generic apology, and dead-letter
   * the original inbound so it's recoverable. Same-JID turns serialize; different
   * JIDs run in parallel.
   */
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
        // §2.12: after the Phase-1 apology + report, dead-letter the crashed
        // inbound message (bounded retry) so it is recoverable, not dropped.
        this.deadLetter(jid, original, err instanceof Error ? err.message : typeof err === 'string' ? err : 'turn crashed')
      })
      .finally(() => {
        // Keep only active lanes. Retaining every resolved promise forever made
        // a 24/7 bridge grow with every contact it had ever seen.
        if (this.lanes.get(jid) === next) this.lanes.delete(jid)
      })
    this.lanes.set(jid, next)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async process(jid: string, text: string, m?: any): Promise<void> {
    const wa = this.config.get().whatsapp
    const autoReply = wa.autoReply
    const takeoverExpiry = this.takeoverUntil.get(jid) ?? 0
    const onCooldown = takeoverExpiry > Date.now()
    // Evict this JID's takeover hold once it lapses. Without this, every JID the
    // owner ever replied to accumulated a dead entry that only cleared on a full
    // disconnect — a slow unbounded leak on a 24/7 bridge. If the map has grown,
    // opportunistically sweep every other expired hold too (lazy GC, no timer).
    if (takeoverExpiry !== 0 && !onCooldown) {
      this.takeoverUntil.delete(jid)
      if (this.takeoverUntil.size > 256) {
        const now = Date.now()
        for (const [k, until] of this.takeoverUntil) {
          if (until <= now) this.takeoverUntil.delete(k)
        }
      }
    }
    // A quarantined JID (corrupted/poisoned context) is held like `paused`: the
    // message is still logged, but the bad context is NOT replayed (§2.11).
    if (!autoReply || this.paused.has(jid) || this.quarantined.has(jid) || onCooldown) {
      // Visibility for the "it received my message but never answered" case: name
      // the EXACT gate that held the reply back instead of returning silently.
      const reason = !autoReply
        ? 'autoreply_off'
        : this.paused.has(jid)
          ? 'paused'
          : this.quarantined.has(jid)
            ? 'quarantined'
            : 'owner_takeover'
      log.info('whatsapp reply held:', reason, redactJid(jid))
      logEvent('whatsapp', 'reply.held', { jid: redactJid(jid), reason }, 'info')
      return // logged, not answered
    }
    // Sender authorization (fail-closed). The `whatsapp` workspace can drive the
    // autonomous agent + its tools, so only allow-listed contacts are answered.
    // Unlike Telegram there is no first-contact pairing here — on WhatsApp the
    // owner is the phone account and inbound senders are arbitrary contacts, so
    // auto-pairing a stranger would be wrong. Empty list + allowAll off = answer
    // no one (still logged above). Set whatsapp.allowAll to restore open replies.
    if (!wa.allowAll && !wa.allowedJids.includes(jid)) {
      log.info('whatsapp contact not in allowlist; logging without auto-reply', redactJid(jid))
      logEvent('whatsapp', 'reply.held', { jid: redactJid(jid), reason: 'not_allowlisted', allowed: wa.allowedJids.length }, 'info')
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
      logEvent(
        'whatsapp',
        'reply.held',
        { jid: redactJid(jid), reason: 'rate_capped', replies: recent.length, windowMs: WhatsAppBridge.RATE_WINDOW_MS },
        'warn'
      )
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
    // If the inbound message carried an image, download it (bounded, best-effort)
    // and forward it as a vision attachment. It rides the SAME normalized path
    // to the provider as any screenshot; a download failure falls back to the
    // text label alone (the `[sent a photo]` clamp above), never breaking the turn.
    const media = m ? await this.downloadInboundMedia(m) : null
    const { taskId } = await this.chat.start('whatsapp', clamped, {
      conversationId: jid,
      ...(media ? { attachments: [media] } : {})
    })
    this.taskChat.set(taskId, jid)
    this.taskBuf.set(taskId, '')
    // Post a "thinking" placeholder we'll edit into the reply on done.
    await this.sendThinkingPlaceholder(jid, taskId)
    await this.awaitTaskWithWatchdog(taskId, jid, text)
  }

  /**
   * Hold a lane until the agent turn `taskId` completes, keeping same-JID order,
   * with a watchdog: if the agent never emits done/error (crash, dropped event),
   * cancel the task, notify the recipient, dead-letter the input, and release the
   * lane so the JID isn't wedged forever. Shared by DM ({@link process}) and
   * group ({@link processGroup}) turns.
   */
  private awaitTaskWithWatchdog(taskId: string, jid: string, original: string): Promise<void> {
    return new Promise<void>((resolve) => {
      this.taskResolve.set(taskId, resolve)
      const watchdog = setTimeout(() => {
        if (this.taskResolve.has(taskId)) {
          log.warn('whatsapp task watchdog fired; cancelling + releasing lane', redactJid(jid))
          // 24/7 unattended: a stalled turn must be recoverable AND visible.
          // Report it through the error contract and tell the contact instead of
          // dropping their message silently (S3).
          reportError(this.bus, {
            code: 'whatsapp.turn_timeout',
            source: 'whatsapp',
            severity: 'warning',
            userMessage: 'A WhatsApp conversation turn timed out and was cancelled.',
            recoverable: true
          })
          this.recordTurnFailure(jid, 'turn timed out')
          try { this.chat.cancel(taskId) } catch { /* best-effort */ }
          void this.send(jid, 'Sorry — that took too long to process and was cancelled. Please try again.')
          // §2.12: after the Phase-1 apology + report, dead-letter the timed-out
          // inbound message (bounded retry) so it is recoverable, not dropped.
          this.deadLetter(jid, original, 'turn timed out')
          this.finishTask(taskId)
        }
      }, WhatsAppBridge.LANE_WATCHDOG_MS)
      this.laneWatchdogs.set(taskId, watchdog)
    })
  }

  /**
   * Run one GROUP turn: apply the same rate-limit/loop guard as DMs (auto-HOLD
   * the group on a flood), seed the agent with recent group context so it
   * understands the ongoing multi-party conversation, then run the turn on the
   * lane. The reply streams out through {@link onAgentEvent} to the group jid.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async processGroup(groupJid: string, request: string, sender: string, m?: any): Promise<void> {
    const wa = this.config.get().whatsapp
    // A hold placed AFTER the enqueue (e.g. an owner `_hold` that raced the lane)
    // or a quarantine must suppress the reply.
    if (!wa.autoReply || this.paused.has(groupJid) || this.quarantined.has(groupJid)) return

    const now = Date.now()
    const recent = (this.replyTimes.get(groupJid) ?? []).filter((t) => now - t < WhatsAppBridge.RATE_WINDOW_MS)
    if (recent.length >= WhatsAppBridge.MAX_REPLIES_PER_WINDOW) {
      log.warn('whatsapp group reply rate cap hit; auto-holding', redactJid(groupJid))
      this.setPaused(groupJid, true) // hold the group (owner can @-tag to resume)
      this.replyTimes.delete(groupJid)
      void this.send(groupJid, "I'll step back for a moment — mention me again when you need me.")
      return
    }
    recent.push(now)
    this.replyTimes.set(groupJid, recent)

    try { await this.sock?.sendPresenceUpdate('composing', groupJid) } catch { /* best-effort */ }

    const subject = this.contactMap.get(groupJid)?.name ?? 'this group'
    const context = this.buildGroupContext(groupJid, wa.groupContextDepth ?? 25)
    // Session awareness: tell the agent who is in the group (names + numbers) so
    // it can @mention participants correctly.
    const info = this.groupInfo(groupJid)
    const roster = info ? formatGroupRoster(info.subject, info.count, info.participants) : ''
    const clampedReq = request.length > MAX_INBOUND_CHARS ? request.slice(0, MAX_INBOUND_CHARS) : request
    const prompt = [
      `You are a participant in the WhatsApp GROUP "${subject}". Several people are talking; each context line is "Sender: message". Reply to the WHOLE group (everyone sees it) — concise, helpful, and do NOT prefix your reply with your own name.`,
      roster ? `\n${roster}` : '',
      context ? `\nRecent conversation:\n${context}` : '',
      `\n${sender} is addressing you: ${clampedReq}`
    ].join('\n')

    // Forward an inbound group image/document to the model too (best-effort).
    const media = m ? await this.downloadInboundMedia(m) : null
    const { taskId } = await this.chat.start('whatsapp', prompt, {
      conversationId: groupJid,
      ...(media ? { attachments: [media] } : {})
    })
    this.taskChat.set(taskId, groupJid)
    this.taskBuf.set(taskId, '')
    await this.sendThinkingPlaceholder(groupJid, taskId)
    await this.awaitTaskWithWatchdog(taskId, groupJid, request)
  }

  /**
   * Build a compact, sender-attributed recent-history block for a group from the
   * persisted thread log. Lines are already attributed at store time — inbound
   * as "Sender: text", the owner's own messages as "You: text" — so we render
   * them as-is (an agent reply is the unprefixed line). Empty when nothing
   * (or depth 0). Bounded by `depth`.
   */
  private buildGroupContext(groupJid: string, depth: number): string {
    if (depth <= 0) return ''
    let msgs: WhatsAppMessage[]
    try { msgs = this.store?.listMessages(groupJid) ?? [] } catch { return '' }
    return msgs
      .slice(-depth)
      .map((m) => m.text)
      .filter((t) => t.trim().length > 0)
      .join('\n')
  }

  /** Whether the linked account is @-mentioned in a message via WhatsApp's
   *  native mention metadata (someone tapped the @-autocomplete for our number). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private isSelfMentioned(m: any): boolean {
    const mentioned = m?.message?.extendedTextMessage?.contextInfo?.mentionedJid
    if (!Array.isArray(mentioned) || !this.me?.jid) return false
    const meNorm = normalizeJid(this.me.jid)
    const mePhone = this.resolveJid(this.me.jid)
    return mentioned.some((j: unknown) => {
      if (typeof j !== 'string') return false
      const n = normalizeJid(j)
      return n === meNorm || n === mePhone || this.resolveJid(j) === mePhone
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
      // Prefer the streamed reply; on an abnormal stop with nothing streamed,
      // give the contact a short reason. Editing the placeholder into this final
      // text (or deleting it when empty) is handled by deliverReply.
      const buffered = (this.taskBuf.get(ev.taskId) ?? '').trim()
      const finalText = buffered || contactStopNotice(ev.reason) || ''
      // A completed turn is a healthy turn: reset the failure streak and lift
      // any quarantine hold for this JID (recovered → healthy).
      this.recordTurnSuccess(jid)
      // Release the per-JID lane ONLY after the reply is fully on the wire.
      // Finishing before delivery let the next queued same-JID turn start and
      // interleave its messages with this reply's still-streaming chunks — which
      // defeated the whole point of the FIFO lane. The 5-min lane watchdog stays
      // a safety net if delivery ever hangs.
      void this.deliverReply(ev.taskId, jid, finalText).finally(() => this.finishTask(ev.taskId))
    } else if (ev.type === 'error') {
      // The OPERATOR sees the real actionable message (in-app timeline + toast)
      // and the failure is recorded for quarantine below; the external contact
      // gets a GENERIC message (edited into the placeholder) so owner-oriented
      // setup text never leaks to them.
      this.recordTurnFailure(jid, ev.message)
      void this.deliverReply(ev.taskId, jid, CONTACT_ERROR_MESSAGE).finally(() => this.finishTask(ev.taskId))
    }
  }

  private finishTask(taskId: string): void {
    this.taskChat.delete(taskId)
    this.taskBuf.delete(taskId)
    this.taskThinking.delete(taskId)
    const watchdog = this.laneWatchdogs.get(taskId)
    if (watchdog) { clearTimeout(watchdog); this.laneWatchdogs.delete(taskId) }
    const resolve = this.taskResolve.get(taskId)
    if (resolve) { this.taskResolve.delete(taskId); resolve() }
  }

  /**
   * Post the "thinking" placeholder for a turn (best-effort). Only when the
   * socket is live — offline, we skip it and the reply rides the durable outbox
   * on `done` exactly as before. The key is remembered so {@link deliverReply}
   * can edit this same message into the final answer.
   */
  private async sendThinkingPlaceholder(jid: string, taskId: string): Promise<void> {
    if (!this.isConnected() || !this.sock) return
    try {
      const sent = await this.sock.sendMessage(jid, { text: THINKING_TEXT })
      this.trackSent(sent)
      if (sent?.key) this.taskThinking.set(taskId, { key: sent.key, jid })
    } catch (err) {
      log.warn('whatsapp thinking placeholder send failed', err)
    }
  }

  /**
   * Deliver a turn's final reply. When a "thinking" placeholder is live, EDIT it
   * in place into the reply (one message that turns from "thinking" into the
   * answer); a rare multi-chunk reply edits the first chunk and sends the rest
   * over the normal reliable path. Empty reply → the placeholder is removed. If
   * editing is unsupported/fails, the placeholder is deleted and the reply is
   * sent normally — so the contact ALWAYS gets exactly one final message and
   * never a stuck "thinking". With no placeholder (offline start) it falls back
   * to the normal chunked/outbox `send`.
   */
  private async deliverReply(taskId: string, jid: string, text: string): Promise<void> {
    const ph = this.taskThinking.get(taskId)
    this.taskThinking.delete(taskId)
    const body = text.trim()
    if (!ph || !this.isConnected() || !this.sock) {
      if (body) await this.send(jid, body)
      return
    }
    if (!body) {
      try {
        await this.sock.sendMessage(jid, { delete: ph.key })
      } catch (err) {
        log.warn('whatsapp placeholder delete failed', err)
      }
      return
    }
    const chunks = chunkByCodepoints(body, WA_MAX)
    const first = chunks[0] ?? body
    try {
      const mentions = extractMentionJids(first)
      await this.sock.sendMessage(jid, mentions.length ? { text: first, edit: ph.key, mentions } : { text: first, edit: ph.key })
      this.emitMessage({ jid, direction: 'outbound', text: first, createdAt: Date.now() })
      for (let i = 1; i < chunks.length; i++) {
        const c = chunks[i]
        if (c) await this.send(jid, c)
      }
    } catch (err) {
      log.warn('whatsapp thinking edit failed; deleting placeholder + sending', err)
      try {
        await this.sock.sendMessage(jid, { delete: ph.key })
      } catch {
        /* best-effort */
      }
      await this.send(jid, body)
    }
  }

  /** Cancel and release every tracked agent turn before a socket/service
   * teardown. Clearing only watchdog timers left their lane promises unresolved,
   * so the same JID stayed blocked forever after reconfigure/reconnect. */
  private cancelTrackedTasks(): void {
    for (const taskId of [...this.taskChat.keys()]) {
      try { this.chat.cancel(taskId) } catch { /* best-effort */ }
      this.finishTask(taskId)
    }
    for (const timer of this.laneWatchdogs.values()) clearTimeout(timer)
    this.laneWatchdogs.clear()
    this.taskChat.clear()
    this.taskBuf.clear()
    this.taskThinking.clear()
    for (const resolve of this.taskResolve.values()) resolve()
    this.taskResolve.clear()
    this.lanes.clear()
  }

  // ── corrupted-session quarantine (Requirement 2.11 / Property 9) ───────────
  /**
   * Record a FAILED inbound turn for `jid` (agent error, watchdog timeout, or a
   * thrown lane). Advances the per-JID consecutive-failure streak and, once it
   * crosses {@link WhatsAppBridge.QUARANTINE_STREAK}, quarantines the JID. Only
   * CONSECUTIVE failures count — a successful turn resets the streak — so a
   * transient blip never quarantines a healthy contact (Property 10).
   */
  private recordTurnFailure(jid: string, reason?: unknown): void {
    if (this.quarantined.has(jid)) return // already held; nothing to escalate
    const streak = (this.failStreak.get(jid) ?? 0) + 1
    this.failStreak.set(jid, streak)
    if (streak === WhatsAppBridge.SUSPECT_STREAK) {
      log.warn('whatsapp jid entered suspect state', redactJid(jid), `(${streak} consecutive failures)`)
    }
    if (streak >= WhatsAppBridge.QUARANTINE_STREAK) this.quarantine(jid, reason)
  }

  /**
   * Record a SUCCESSFUL inbound turn for `jid`: reset the failure streak to
   * healthy and lift any quarantine hold (recovered → healthy).
   */
  private recordTurnSuccess(jid: string): void {
    this.failStreak.delete(jid)
    if (this.quarantined.has(jid)) this.clearQuarantine(jid)
  }

  /**
   * Move a JID into the `quarantined` state: suspend its auto-reply (parallel to
   * `paused`), mark + persist the contact, report the quarantine loudly over the
   * error contract, and reset the poisoned agent context so it is not replayed.
   * Other JIDs are completely unaffected (per-JID state — Property 10).
   */
  private quarantine(jid: string, reason?: unknown): void {
    if (this.quarantined.has(jid)) return
    this.quarantined.add(jid)
    // The streak has done its job; the JID is now held by the quarantine flag.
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
    // Drop the poisoned conversation context so a later turn (after the owner
    // clears the hold, or a successful turn) starts from a clean slate rather
    // than replaying the corruption that caused the failures.
    try {
      this.chat.resetConversation('whatsapp', jid)
    } catch (err) {
      log.error('quarantine conversation reset failed', redactJid(jid), err)
    }
    log.warn('whatsapp jid quarantined', redactJid(jid))
  }

  /** Lift a quarantine hold for `jid` (recovered/owner-cleared → healthy). */
  private clearQuarantine(jid: string): void {
    if (!this.quarantined.delete(jid)) return
    this.failStreak.delete(jid)
    this.markQuarantined(jid, false)
    log.info('whatsapp jid quarantine cleared', redactJid(jid))
  }

  /** Reflect the quarantine flag onto the in-memory + persisted contact record
   *  and push the refreshed contact list to the renderer. */
  private markQuarantined(jid: string, quarantined: boolean): void {
    const c = this.contactMap.get(jid)
    if (c) {
      const next = { ...c, quarantined }
      this.contactMap.set(jid, next)
      this.persistContact(next)
    }
    this.emitContacts()
  }

  private async send(jid: string, text: string, fromOutbox = false): Promise<boolean> {
    // Gate on the SENDABLE state, not just a non-null socket: mid-reconnect the
    // socket can exist but not be open, and sendMessage would throw (caught +
    // logged), silently dropping the reply. Queue it for flush on reconnect.
    if (!this.isConnected() || !this.sock) {
      logEvent(
        'whatsapp',
        'outbound.deferred',
        { jid: redactJid(jid), chars: text.length, status: this.statusValue, fromOutbox },
        'info'
      )
      if (!fromOutbox) this.queueOutbound(jid, text)
      return false
    }
    const chunks = chunkByCodepoints(text, WA_MAX)
    logEvent('whatsapp', 'outbound.send', { jid: redactJid(jid), chars: text.length, chunks: chunks.length, fromOutbox })
    const delivered: string[] = []
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      if (!chunk) continue
      try {
        // Turn any @<number> tokens into real WhatsApp mentions (notifies them,
        // and renders as a tappable @name in a group).
        const mentions = extractMentionJids(chunk)
        const sent = await this.sock.sendMessage(jid, mentions.length ? { text: chunk, mentions } : { text: chunk })
        this.trackSent(sent)
        delivered.push(chunk)
        await delay(400 + Math.random() * 500) // human-ish pacing
      } catch (err) {
        // Queue ONLY the unsent suffix. Re-queuing the whole reply after chunk
        // 1/3 succeeded duplicated already-delivered text on reconnect.
        const remainder = chunks.slice(i).join('')
        if (delivered.length > 0) {
          this.emitMessage({ jid, direction: 'outbound', text: delivered.join(''), createdAt: Date.now() })
        }
        log.error('whatsapp send failed; queuing remainder for reconnect', err)
        logEvent(
          'whatsapp',
          'outbound.failed',
          {
            jid: redactJid(jid),
            chunk: i + 1,
            of: chunks.length,
            deliveredChars: delivered.join('').length,
            requeuedChars: remainder.length,
            error: (err as Error)?.message
          },
          'error'
        )
        reportError(this.bus, {
          code: 'whatsapp.send_failed',
          source: 'whatsapp',
          severity: 'warning',
          userMessage: 'A WhatsApp reply could not be sent; its unsent remainder is queued for reconnect.',
          error: err,
          recoverable: true
        })
        if (remainder) {
          if (fromOutbox) this.replaceOutboundHead(jid, text, remainder)
          else this.queueOutbound(jid, remainder)
        }
        return false
      }
    }
    if (delivered.length > 0) {
      this.emitMessage({ jid, direction: 'outbound', text: delivered.join(''), createdAt: Date.now() })
    }
    logEvent('whatsapp', 'outbound.sent', { jid: redactJid(jid), chars: delivered.join('').length, chunks: chunks.length }, 'info')
    try {
      await this.sock.sendPresenceUpdate('paused', jid).catch(() => undefined)
    } catch { /* presence is best-effort */ }
    return true
  }

  /** Append a reply to the bounded per-JID outbound queue and notify the UI. */
  private queueOutbound(jid: string, text: string): void {
    const q = this.outboundQueue.get(jid) ?? []
    q.push(text)
    let dropped = false
    while (q.length > WhatsAppBridge.MAX_QUEUED_PER_JID) {
      q.shift()
      dropped = true
    }
    this.outboundQueue.set(jid, q)
    this.persistOutbound(jid)
    if (dropped) {
      reportError(this.bus, {
        code: 'whatsapp.outbox_overflow',
        source: 'whatsapp',
        severity: 'error',
        userMessage: 'The WhatsApp outbox reached its safety limit; the oldest pending reply was dropped.',
        recoverable: false
      })
    }
    log.warn(`whatsapp not connected — queued reply for ${jid} (${q.length} pending)`)
    logEvent('whatsapp', 'outbox.queued', { jid: redactJid(jid), pending: q.length, chars: text.length, dropped }, 'info')
    this.emitMessage({
      jid,
      direction: 'outbound',
      text: '⏳ Reply queued — will send when WhatsApp reconnects.',
      createdAt: Date.now()
    })
  }

  /** Re-entrancy guard: Baileys emits multiple `connection: open` updates per
   *  connection, and flushOutbound is `await`-heavy, so two invocations would
   *  otherwise interleave over the SAME shared per-JID arrays — double-sending
   *  the head and shift()-dropping a second, un-sent reply. */
  private flushing = false

  /** Flush every queued reply once the socket is open again. */
  private async flushOutbound(): Promise<void> {
    if (!this.isConnected()) return
    if (this.flushing) return
    this.flushing = true
    const pendingThreads = this.outboundQueue.size
    const pendingMsgs = [...this.outboundQueue.values()].reduce((n, t) => n + t.length, 0)
    if (pendingMsgs > 0) logEvent('whatsapp', 'outbox.flush', { threads: pendingThreads, pending: pendingMsgs }, 'info')
    try {
      for (const [jid, texts] of [...this.outboundQueue.entries()]) {
        while (texts.length > 0 && this.isConnected()) {
          const text = texts[0]
          if (!text) {
            texts.shift()
            this.persistOutbound(jid)
            continue
          }
          // Keep the head persisted until the entire remote send succeeds. This
          // gives the unattended bridge at-least-once semantics across crashes.
          const delivered = await this.send(jid, text, true)
          if (!delivered) break
          texts.shift()
          if (texts.length === 0) this.outboundQueue.delete(jid)
          this.persistOutbound(jid)
        }
      }
    } finally {
      this.flushing = false
      const left = [...this.outboundQueue.values()].reduce((n, t) => n + t.length, 0)
      if (pendingMsgs > 0) {
        logEvent('whatsapp', 'outbox.flushed', { sent: Math.max(0, pendingMsgs - left), stillPending: left }, 'info')
      }
    }
  }

  private replaceOutboundHead(jid: string, expected: string, remainder: string): void {
    const q = this.outboundQueue.get(jid)
    if (!q || q[0] !== expected) return
    q[0] = remainder
    this.persistOutbound(jid)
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

  /** Signal that a RELAYED message was delivered to `jid` during agent task
   *  `taskId` (called by whatsapp_send_message). Emitted so the agent-comm layer
   *  can report the contact's later reply back to the originating workspace. */
  noteRelaySend(taskId: string, jid: string): void {
    if (!taskId || !jid) return
    this.bus.emit('whatsapp:relay-sent', { taskId, jid: normalizeJid(jid) })
  }

  contacts(): WhatsAppContact[] {
    return [...this.contactMap.values()].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
  }

  /** Persisted history for one thread (oldest → newest). */
  messages(jid: string): WhatsAppMessage[] {
    try { return this.store?.listMessages(jid) ?? [] } catch (err) {
      this.reportPersistenceError('read_messages', 'WhatsApp history could not be read from local storage.', err)
      return []
    }
  }

  /** True once paired and the socket is open (used by media tools). */
  isConnected(): boolean {
    return this.statusValue === 'connected' && this.sock !== null
  }

  /**
   * Agent-initiated OUTBOUND text send. Delivers a plain message to `jid` over
   * the SAME reliable path as auto-replies: chunked, echoed into the thread log,
   * and — if the socket is mid-reconnect — queued to the durable outbox and
   * flushed on reconnect. Returns true if delivered now, false if queued.
   * This is what lets the assistant/gateway send a message the owner composed
   * (outbound was previously impossible — only inbound auto-replies existed).
   */
  async sendMessage(jid: string, text: string): Promise<boolean> {
    const body = text.trim()
    if (!body) return false
    return this.send(jid, body)
  }

  /**
   * Search the contact registry by name or number so the gateway can resolve
   * "send X to <name>" to a real JID. EXACT matches (a name that equals the
   * query, or a phone number that equals its digits) win OUTRIGHT — so "Om"
   * resolves to the contact named "Om" instead of colliding with "Omkar"/"Tom"
   * and forcing a disambiguation. Only when there's no exact hit do we fall back
   * to substring matching.
   */
  findContacts(query: string): Array<{ jid: string; name: string }> {
    const raw = query.trim()
    const q = raw.toLowerCase()
    const digits = raw.replace(/\D/g, '')
    const all = this.contacts()
    if (!q) return all.slice(0, 20).map((c) => ({ jid: c.jid, name: c.name }))
    // Exact matches (unambiguous) win outright.
    const exact = all.filter(
      (c) =>
        c.name.trim().toLowerCase() === q ||
        (digits.length >= 5 && (c.phone === digits || phoneDigits(c.jid) === digits))
    )
    const pool = exact.length > 0 ? exact : all.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.jid.toLowerCase().includes(q) ||
        (digits.length >= 3 && (c.phone ?? '').includes(digits))
    )
    return pool.slice(0, 20).map((c) => ({ jid: c.jid, name: c.name }))
  }

  /**
   * Verify a raw phone number is registered on WhatsApp and return its canonical
   * JID, or null when it isn't reachable / can't be checked. Lets the gateway
   * text a number the owner typed that isn't a synced contact yet — without
   * blindly sending to an unregistered number (which silently black-holes).
   */
  async resolveNumber(number: string): Promise<string | null> {
    const digits = number.replace(/\D/g, '')
    if (digits.length < 5) return null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sock = this.sock as any
    if (!sock || typeof sock.onWhatsApp !== 'function') return null
    try {
      const res = await sock.onWhatsApp(`${digits}@s.whatsapp.net`)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const hit = Array.isArray(res) ? res.find((r: any) => r?.exists && typeof r?.jid === 'string') : undefined
      return hit?.jid ? normalizeJid(hit.jid) : null
    } catch (err) {
      log.warn('onWhatsApp number resolve failed', err)
      return null
    }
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

  /**
   * Post a WhatsApp STATUS update (the 24-hour "story" surface) as text, image,
   * or video with an optional caption.
   *
   * WhatsApp requires an explicit AUDIENCE: a status is delivered to the jids
   * listed in `statusJidList`, not broadcast blindly. We default that audience to
   * the owner's engaged 1:1 contacts (bounded by {@link MAX_STATUS_AUDIENCE}),
   * which mirrors "My contacts"; an explicit `audience` overrides it. Groups and
   * LID-only identities are excluded — neither can receive a status.
   */
  async sendStatus(opts: {
    type: 'text' | 'image' | 'video'
    text?: string
    source?: string
    caption?: string
    audience?: string[]
    backgroundColor?: string
    font?: number
  }): Promise<{ recipients: number }> {
    if (!this.sock) throw new Error('WhatsApp is not connected')
    const audience = (opts.audience?.length ? opts.audience.map((j) => normalizeJid(j)) : this.statusAudience())
      .filter((j) => isPhoneJid(j))
      .slice(0, MAX_STATUS_AUDIENCE)
    if (audience.length === 0) {
      throw new Error('No status audience — no saved 1:1 contacts to deliver the status to.')
    }
    const caption = opts.caption?.trim() || undefined
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let content: any
    if (opts.type === 'text') {
      const body = opts.text?.trim()
      if (!body) throw new Error('A text status needs `text`.')
      content = { text: body }
    } else {
      if (!opts.source) throw new Error(`A ${opts.type} status needs \`source\`.`)
      const media = await loadMedia(opts.source, this.paths)
      content = opts.type === 'image' ? { image: media, caption } : { video: media, caption }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const options: any = { statusJidList: audience }
    if (opts.type === 'text') {
      options.backgroundColor = opts.backgroundColor ?? '#0B141A'
      options.font = typeof opts.font === 'number' ? opts.font : 0
    }
    const sent = await this.sock.sendMessage(STATUS_BROADCAST_JID, content, options)
    this.trackSent(sent)
    log.info(`whatsapp status posted (${opts.type}) to ${audience.length} recipient(s)`)
    logEvent('whatsapp', 'status.posted', { kind: opts.type, recipients: audience.length, hasCaption: Boolean(caption) }, 'info')
    return { recipients: audience.length }
  }

  /** Default status audience: engaged 1:1 contacts, most recently active first. */
  private statusAudience(): string[] {
    return [...this.contactMap.values()]
      .filter((c) => c.kind !== 'group' && isPhoneJid(c.jid))
      .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
      .map((c) => c.jid)
  }

  setPaused(jid: string, paused: boolean): void {
    if (paused) {
      this.paused.add(jid)
    } else {
      this.paused.delete(jid)
      // Unpausing is an explicit owner override: also lift any quarantine hold
      // and reset the failure streak so the contact starts fresh (§2.11 recovery).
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
    // Also broadcast a settings change so the Settings view stays in sync.
    this.bus.emit('settings:changed', this.config.redacted())
  }

  // ── bus emits ────────────────────────────────────────────────────────────
  private setStatus(s: WhatsAppStatus): void {
    this.statusValue = s
    this.bus.emit('whatsapp:state', this.state())
    // Additive: surface the same transition as a typed channel-health signal on
    // the shared spine so the frontend can render live liveness. Never replaces
    // the `whatsapp:state` emit above.
    emitChannelHealth(this.bus, { channel: 'whatsapp', status: whatsAppStatusToHealth(s), detail: s })
  }

  /**
   * Broadcast the contact list, COALESCED. A full-history sync fires
   * ingestContacts/ingestChats/ingestGroups in many rapid batches; emitting the
   * whole (potentially large) list per batch would flood IPC + the renderer.
   * Debouncing to a trailing flush emits the settled list once. Reads live state
   * at flush time, so the latest snapshot is always what ships.
   */
  private emitContacts(): void {
    if (this.contactsEmitTimer) return
    this.contactsEmitTimer = setTimeout(() => {
      this.contactsEmitTimer = null
      this.bus.emit('whatsapp:contacts', this.contacts())
    }, 250)
  }

  /** Persist + broadcast one message. Returns true when the row was genuinely
   *  NEW (false when `waId` deduped it against an already-stored message), so
   *  offline/history callers can decide whether to count or reply to it. */
  private emitMessage(m: WhatsAppMessage, waId?: string): boolean {
    // Only broadcast to the renderer when the row is genuinely new — so an
    // offline/history re-sync that re-delivers a message we already stored can't
    // duplicate it in the live conversation view.
    const isNew = this.persistMessage(m, waId)
    if (isNew) this.bus.emit('whatsapp:message', m)
    return isNew
  }

  private persistOutbound(jid: string): void {
    try {
      this.store?.replaceOutbound(jid, this.outboundQueue.get(jid) ?? [])
    } catch (err) {
      log.error('outbox persist failed', err)
      this.reportPersistenceError('persist_outbox', 'A pending WhatsApp reply could not be saved to the outbox.', err)
    }
  }

  /**
   * Dead-letter an inbound turn that crashed or timed out before producing a
   * reply (Requirement 2.12 / Property 11). Persists the failed inbound message
   * to the durable dead-letter store with a bounded `attempts` counter so no
   * inbound message is silently lost and a later retry can be capped — this is
   * a recovery surface, NOT an auto-redelivery loop. Strictly ADDITIVE to the
   * Phase-1 apology + `turn_failed`/`turn_timeout` report; a store write failure
   * is swallowed via the existing `reportPersistenceError` pattern so
   * dead-lettering can never cascade a new failure back into the lane.
   */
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

  private reportPersistenceError(code: string, userMessage: string, error: unknown): void {
    // Re-surface a recurring persistence failure at most once per 5 min PER code
    // — the previous Set reported each code once EVER, so a single transient DB
    // error permanently silenced all later failures of that kind (incl. a real
    // later corruption). A time window keeps the signal without flooding.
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
}

// ── helpers ──────────────────────────────────────────────────────────────────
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

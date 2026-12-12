import { readFile, writeFile, mkdir, copyFile, stat, readdir, unlink } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import QRCode from 'qrcode'
import { createLogger, logEvent } from '@shared/logger'
import {
  WORKSPACE_AUTONOMY,
  type AgentEvent,
  type WhatsAppContact,
  type WhatsAppMediaBlob,
  type WhatsAppMessage,
  type WhatsAppState,
  type WhatsAppStatus,
  type WorkspaceId
} from '@shared/types'
import type {
  IChatService,
  IConfigService,
  IEventBus,
  IIdentityService,
  IMcpService,
  IProviderService,
  ISessionService,
  IWhatsAppService,
  WhatsAppPersistence
} from '../contracts'
import { perUserSubdir, workspaceRootDirs } from '../agent/tools/workspaceRoots'
import {
  buildWhatsAppTurnPrompt,
  isNoReply,
  renderOwnerVoiceBlock,
  type selectContextLines,
  type WaContextMessage,
  type WaTurnSender
} from './whatsapp/waContext'
import { renderMemberCards, type RenderedMember } from './whatsapp/memberCards'
import type { MemoryBookService } from '../knowledge/MemoryBookService'
import { TRANSCRIPT_FILE, WaTranscriptWriter } from './whatsapp/waTranscripts'
import {
  handleModelCommand,
  isChatCommand,
  parseChatCommand,
  renderContextReport,
  type ContextSnapshot
} from './messaging/chatCommands'
import type { ChatAttachment, SessionMessage, WaMasterSessionEntry, WhatsAppTurnProbe } from '@shared/ipc'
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
import {
  HEARTBEAT_STALE_MS,
  WhatsAppMcpRuntime,
  isStaleMediaDecline,
  type WaRuntimeEvent,
  type WaRuntimeMessage,
  type WaRuntimeReaction,
  type WaSendMediaType
} from './whatsapp/waRuntime'
import { archiveOver, authorOf, type WaArchive, type WaAuthor, type WhatsAppStoreReader, type WaStoreMessage } from './whatsapp/waStore'
import {
  TurnProbeLog,
  emptyProbe,
  probeContextBreakdown,
  probeProviderUsage,
  probeToolCall,
  probeToolResult,
  markProbeSkipped,
  markProbeTerminal,
  drainPendingTools,
  probeForWire,
  type TurnGateContext
} from './whatsapp/turnProbe'
import {
  parseMediaStatePayload,
  parsePendingMediaPayload,
  parseMasterManifestPayload,
  parseMasterSessionMessagesPayload,
  selectBudgetedContextLines
} from './whatsapp/waBridgeHelpers'
import {
  MAX_INBOUND_MEDIA_BYTES,
  MAX_VIEW_MEDIA_BYTES,
  MAX_INBOUND_AUDIO_BYTES,
  MAX_SWEEP_MEDIA_AGE_MS,
  MAX_SWEEP_CONSECUTIVE_FAILURES,
  hashMediaBytes,
  mapMediaKind,
  mediaArticle,
  getCachedStillFrame,
  getCachedStillFrames,
  isForwardableWhatsAppDoc,
  guessMediaMime,
  kindFromMime,
  guessMime,
  scopeFileForChat,
  validateMediaForSend,
  declaredSendTypeForFile
} from './whatsapp/mediaPipeline'
import { recordMediaDescription } from './whatsapp/mediaDescription'
import { chunkByCodepoints } from './whatsapp/waText'
import { captureFromTurn } from './whatsapp/capturePass'
import { alreadyCaptured, nextCaptureCursor } from './whatsapp/captureCursor'
import { computeDisplay as computeContactDisplay, isNumericName, keptRealName } from './whatsapp/contactRegistry'
import { tokenService } from '../provider/TokenService'
import type { WhatsAppMasterService } from './whatsapp/master/WhatsAppMasterService'
import { groupDecision, replyApprovalReason, sendHash } from './whatsapp/master/policies'
import {
  WA_MASTER_CONVERSATION_ID,
  type WaMasterSnapshot,
  type WaWorker,
  type WaWorkerDetail,
  type WaWorkerTask
} from '@shared/waMaster'
import { buildMasterTurnPrompt, buildWorkerTaskPrompt } from './whatsapp/master/masterPrompts'

const log = createLogger('whatsapp')

/** Max UTF-16 code units per outbound WhatsApp message chunk. */
const WA_MAX = 4000
/** Placeholder posted while the agent works; EDITED into the final reply on done. */
const THINKING_TEXT = '💭 Thinking…'
/** After the owner replies to a thread themselves, pause auto-reply this long. */
const TAKEOVER_COOLDOWN_MS = 5 * 60_000
/** Upper bound on inbound text handed to a turn (inbound bypasses IPC clamp). */
const MAX_INBOUND_CHARS = 8000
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
/** Periodic re-sync while the bridge is up: contacts + history + transcripts.
 *  Catches chats that changed while a sync was throttled, and anything the
 *  live socket missed (offline stretches, throttled history_synced bursts). */
const SYNC_INTERVAL_MS = 5 * 60_000
/** How many recent messages the reply-style profile is measured over. */
const STYLE_SAMPLE_DEPTH = 60
/** How long a derived style profile is reused before being re-measured. A chat's
 *  register barely moves inside a single sitting, and re-deriving it opens the
 *  synced store on every single turn for no new information. */
const STYLE_CACHE_TTL_MS = 5 * 60_000
/** Bound on cached style profiles (a 24/7 bridge sees many threads). */
const MAX_STYLE_CACHE = 500
/** Most messages a "since your last reply" delta carries inline before pointing at the transcript.
 *  Raised from 60: the delta is the ONLY history a continuing turn sees beyond
 *  its session, and truncating it is what made replies follow "the last few
 *  messages" instead of the whole conversation. The transcript file remains the
 *  overflow for anything older. */
const MAX_DELTA_LINES = 120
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
/** Bound on live reactions remembered per run: targets (message ids) and
 *  reacting senders per target. The live map is bounded because it is a
 *  cache, not the record — reactions persist in the stores (see
 *  {@link WhatsAppBridge.applyReaction}). */
const MAX_REACTION_TARGETS = 2_000
const MAX_REACTORS_PER_MESSAGE = 200
/** Bound on live quotes remembered per run (message id → quoted reference),
 *  so a reaction re-emit or a same-run history reload keeps the quote instead
 *  of dropping it. Same in-memory-only limit as reactions. */
const MAX_REMEMBERED_QUOTES = 4_000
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
  /** Optional memory-book service — when present, the capture pass ALSO files
   *  every durable fact into the scope-exact memory book (`whatsapp#<jid>`),
   *  so the agent's own recall surface (read_memory_book / bootstrap) is
   *  grounded in compiled provenance, not just identity notes.
   *  Absent in tests; absent values simply skip book writes (no-op). */
  memoryBook?: MemoryBookService
  /**
   * The WhatsApp MASTER (worker registry, instruction hierarchy, tasks, relays,
   * approvals, timeline). When present every chat gets ONE durable personal
   * worker whose lifecycle the bridge reports at each turn, and the master's
   * standing instructions ride every worker turn. Absent in older tests (no-op).
   */
  master?: WhatsAppMasterService
  session?: ISessionService
  /**
   * Unified-ingestion entry point (E1, §4 + §8). When provided by the
   * composition root, every inbound/outbound message archived to the WhatsApp
   * store is ALSO archived (complete, untruncated) into the canonical
   * source-event store with its exact contact/group scope. Optional so all
   * existing test doubles keep compiling (absent ⇒ no-op).
   */
  ingestion?: {
    ingest(event: {
      eventId?: string
      workspace: string
      sessionId?: string
      conversationId?: string
      sourceChannel: string
      sourceType: string
      speakerId?: string
      speakerType?: string
      speakerName?: string
      contactId?: string
      groupId?: string
      timestamp?: number
      contentFormat?: string
      content: string
      contentRef?: string
      attachmentIds?: string[]
    }): { sourceId: string; alreadyArchived: boolean }
    getAsset?(assetId: string): Record<string, unknown> | undefined
    getAssetByMessageId?(messageId: string): Record<string, unknown> | undefined
    getAssetByStorageRef?(storageRef: string): Record<string, unknown> | undefined
    listAssetsForScope?(jid: string, limit?: number): Array<Record<string, unknown>>
    registerAsset(asset: {
      assetId?: string
      filename?: string
      mime?: string
      sizeBytes?: number
      contentHash?: string
      storageRef?: string
      sourceId?: string
      workspace?: string
      sessionId?: string
      contactId?: string
      groupId?: string
      capturedAt?: number
      extractionStatus?: string
      caption?: string
      transcriptRef?: string
      embeddingStatus?: string
    }): string
  }
}

/** Outcome of an owner-authorized lane task (master task / relay / master chat). */
export interface OwnerTaskResult {
  status: 'done' | 'error' | 'timeout'
  /** The agent's final text — a report to the master, never sent to a contact. */
  text: string
  error?: string
  taskId?: string
}

/** Upper bound for one owner-authorized lane task before it is cancelled. */
const OWNER_TASK_TIMEOUT_MS = 15 * 60_000

/**
 * A relay file that cannot be shared with a worker's chat: missing, failing
 * validation, or uncopyable. Thrown by `WhatsAppBridge.scopeRelayFiles` so
 * `assignWorkerTask` fails the task WITHOUT starting a turn — the worker never
 * sees the file, and nothing is ever sent from the wrong place.
 */
class RelayFileRefusal extends Error {}

/** Per-chat durable media state file (see {@link WhatsAppBridge.hydrateMediaState}):
 * `lastSeen` + already-delivered media ids, kept in the chat's own folder so a
 * restart does not re-attach media or re-seed history. Written next to the
 * transcript, not inside `media/` (it is bridge state, not an attachment). */
const MEDIA_STATE_FILE = 'media-state.json'
/** Bound on cached preview data URLs (see {@link WhatsAppBridge.buildPreview}). */
const MAX_PREVIEW_CACHE = 100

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
  /** Media message IDs already delivered per chat (bounded to last 100) so recent media is not re-attached every turn. */
  private readonly deliveredMediaIds = new Map<string, Set<string>>()
  /** In-flight arrival prefetches, keyed `${jid}|${messageId}`: the turn's
   * `prepareInboundMedia` JOINS the in-flight prefetch instead of starting a
   * second download, so the triggering media's save is awaited exactly once
   * (see {@link prefetchArrivalMedia}). */
  private readonly mediaPrefetch = new Map<string, Promise<void>>()
  /** JIDs whose durable media state (`media-state.json`) has been loaded this
   * run — hydration is once-per-JID, then the in-memory maps are authoritative
   * until {@link persistMediaState} writes them back. */
  private readonly mediaStateLoaded = new Set<string>()
  /** Per-JID write chain for `media-state.json` (serializes overlapping
   * persists so two turns cannot interleave a torn write). */
  private readonly mediaStateWrites = new Map<string, Promise<void>>()
  /** Cached preview data URLs, keyed `${filePath}|${size}|${mtimeMs}` — so a
   * re-fetch of an unchanged file does not re-read + re-base64 it (see
   * {@link buildPreview}). Bounded by {@link MAX_PREVIEW_CACHE}. */
  private readonly previewCache = new Map<string, { preview: string; previewMime?: string }>()

  // Per-JID serialization lanes + in-flight task bookkeeping.
  private readonly lanes = new Map<string, Promise<void>>()
  private readonly taskChat = new Map<string, string>()
  /** Last reply hash delivered per chat — the duplicate-response guard. */
  private readonly lastReplyHash = new Map<string, { hash: string; at: number }>()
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
  private lastHealthStatus: WhatsAppStatus | '' = ''
  private lastHealthEmitAt = 0
  /**
   * Liveness proof for the `ChannelHealth.liveness` evidence (probe 3).
   * Heartbeat = last transport event of any kind (the socket is provably
   * alive); media = last inbound MESSAGE (traffic flows, not just the socket);
   * reconnects = `connecting` transitions this process (flap signal).
   */
  private lastTransportAt = 0
  private lastInboundAt = 0
  /** SUPERVISED liveness from the Go bridge heartbeat (every 20 s): the process
   *  is alive AND reports its own socket state. Absent on an older bridge build. */
  private heartbeatSupervised = false
  private lastHeartbeatAt = 0
  private socketConnected: boolean | undefined
  /** Why the transport is degraded right now ('' = no known problem). */
  private healthDetail = ''
  private reconnectCount = 0
  private backfilling = false
  private lastBackfillAt = 0
  /** A backfill skipped by the cooldown / an in-flight run is retried once the
   *  cooldown passes, so a throttled history_synced burst is never lost. */
  private backfillRetryTimer: ReturnType<typeof setTimeout> | null = null
  /** Periodic re-sync (contacts + history + transcripts) while the bridge is up. */
  private syncTimer: ReturnType<typeof setInterval> | null = null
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
  private readonly prevSeenByJid = new Map<string, number | undefined>()
  /** The turn currently (or most recently) running in each chat. */
  private readonly turnInfo = new Map<string, WhatsAppTurnInfo>()
  /** Newest tool-returned image per chat, saved to disk so it can be SENT. */
  private readonly lastCapture = new Map<string, string>()
  private readonly capturePending = new Map<string, Promise<void>>()
  /** Inbound message id → full sender JID (WhatsApp needs it to react/quote in groups). */
  private readonly recentSenders = new Map<string, string>()
  /** Live reactions by target message id → reacting sender JID → emoji.
   *  The LIVE cache: `applyReaction` also persists every reaction to the
   *  stores (Go `reactions` table + local `whatsapp_reactions`), so a restart
   *  reloads the chips from the thread read instead of dropping them. The map
   *  stays because a reaction whose target row cannot be read yet (or a store
   *  that predates the reactions table) still needs a live chip — see
   *  {@link withLiveMeta}. Sender-keyed, so it cannot be rebuilt from the
   *  stored per-emoji aggregates; it does not need to be (the aggregates ride
   *  the rows themselves). */
  private readonly reactions = new Map<string, Map<string, string>>()
  /** Live quotes by message id → the quoted reference the message carried
   *  when it was emitted this run. The LIVE cache: `emitMessage` persists the
   *  quote with the message (Go `messages.quoted_*` + local
   *  `whatsapp_messages.quoted_*`), so a restart reloads it from the thread
   *  read; the map covers messages emitted before their store write landed
   *  and is re-hydrated from stored rows on a history load (see
   *  {@link readThreadFromStore}). */
  private readonly quotedByMessage = new Map<string, WhatsAppMessage['quoted']>()
  /** Per-chat owner-voice blocks (cached like the style profile). */
  private readonly voiceCache = new Map<string, { at: number; block: string }>()
  private globalVoice: { at: number; samples: string[] } | null = null
  /** Chats already asked for older history this run. */
  private readonly historyRequested = new Set<string>()
  private deepHistoryRunning = false
  private lastTranscriptSweep = 0
  private transcripts: WaTranscriptWriter | null = null
  /** Owner-only observability: the last few turns per JID (in memory). */
  private readonly probes = new TurnProbeLog()
  private sessionService: ISessionService | undefined
  private activeMasterSessionId: string | undefined
  private hydratedMasterSessionId: string | undefined

  constructor(
    private readonly config: IConfigService,
    private readonly chat: IChatService,
    private readonly bus: IEventBus,
    private readonly store: WhatsAppPersistence | null = null,
    private readonly paths?: PathValidator,
    private readonly deps: WhatsAppBridgeDeps = {}
  ) {
    this.sessionService = deps.session
  }

  /** Attach SessionService so legacy `whatsapp#wa-master` transcripts can be migrated seamlessly. */
  setSessionService(session: ISessionService): void {
    this.sessionService = session
  }

  private get mcp(): IMcpService | undefined {
    return this.deps.mcp
  }

  private get provider(): IProviderService | undefined {
    return this.deps.provider
  }

  private get identity(): IIdentityService | undefined {
    return this.deps.identity
  }

  /** The posture the WhatsApp turn runs under. Owner-only, for the probe. */
  private gateContext(
    kind: 'dm' | 'group',
    origin: 'contact' | 'owner' | 'owner-instruction' | 'relay',
    allowlisted: boolean,
    externalSurface: boolean
  ): TurnGateContext {
    const autonomy = WORKSPACE_AUTONOMY.whatsapp
    return {
      autonomy,
      noHumanInTheLoop: autonomy !== 'prompt',
      allowlisted,
      externalSurface,
      origin,
      kind
    }
  }

  /** Owner-only observability of the LAST turn in this chat. Never carries bodies or arguments. */
  getProbe(jid: string): WhatsAppTurnProbe {
    const wa = this.config.get().whatsapp
    const resolved = normalizeJid(jid)
    const existing = this.probes.latest(resolved)
    if (existing) return probeForWire(existing)
    const kind = isGroupJid(resolved) ? 'group' : 'dm'
    const allowlisted = !isEmptyAllowlist(wa) && isJidAllowed(wa, resolved)
    return emptyProbe(
      resolved,
      this.gateContext(kind, 'contact', wa.allowAll || allowlisted, kind === 'group' || kind === 'dm')
    )
  }

  /** A chat's workspace folder — the per-chat directory the agent's file tools
   *  use (same derivation as `perUserSubdir`), where transcripts and media live. */
  chatFolder(jid: string): string {
    const resolved = normalizeJid(jid)
    return this.deps.chatDir
      ? this.deps.chatDir(resolved)
      : join(workspaceRootDirs(homedir()).whatsapp, perUserSubdir('whatsapp', resolved))
  }

  /** The master console's private workspace folder (~/.codexa/workspaces/whatsapp/wa-master). */
  masterFolder(): string {
    return this.chatFolder(WA_MASTER_CONVERSATION_ID)
  }

  async ensureMasterDir(): Promise<void> {
    try {
      await mkdir(this.masterFolder(), { recursive: true })
    } catch (err) {
      swallow(err, 'whatsapp.master_dir_mkdir_failed')
    }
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

  /**
   * Registered full-file SHA-256 (`ukg_assets.content_hash`) for a Codexa-stored
   * file, looked up by its absolute saved path (`storage_ref`) — the
   * `lookupAssetHash` hook the media tools call before a send (Item 3).
   * `fetchMedia` registers inbound media with `storage_ref` = the saved path
   * and `content_hash` = the full-file hash, so a send of that file can be
   * checked against what was stored; `validateMediaForSend` refuses on a
   * mismatch. Returns null when no WhatsApp asset row names this path (an
   * agent-created file, a relay copy — deliberately never registered — or a
   * file from another workspace): the hash check is then skipped and the
   * other pre-send checks (existence / scope / type / size) still run. Never
   * throws — a lookup failure must not block a send, exactly like the tools'
   * own best-effort handling.
   */
  async lookupAssetHash(absPath: string): Promise<string | null> {
    try {
      const row = this.deps.ingestion?.getAssetByStorageRef?.(absPath)
      const hash = row?.content_hash
      return typeof hash === 'string' && hash ? hash : null
    } catch (err) {
      swallow(err, 'whatsapp.lookup_asset_hash_failed')
      return null
    }
  }

  /**
   * Is this chat's media message saved in Codexa (`ukg_assets`)? Backs the
   * renderer's 'Saved in Codexa' badge (`whatsapp:media-saved`, Item 4 (b)).
   *
   * CHAT-SCOPED, and it has to be: `getAssetByMessageId` is keyed on the
   * message id alone, and two chats can hold the same waId — so a hit there
   * is only accepted when the row's contact/group id IS this chat. The
   * chat-scoped asset id (`asset:wa:<jid>:<waId>`, minted by
   * `registerMediaAsset`) is checked first: a hit there IS this chat's asset
   * by construction, no column reading needed. Asset rows mix snake and camel
   * key casing, so the fallback reads both.
   *
   * Relay copies are deliberately never registered as assets (Item 2 (h)) —
   * they have no message id — so they answer false here; the worker reads
   * them by chat-local path, not by asset. Never throws: a lookup failure
   * reads as "not saved", never as a failed badge.
   */
  async isMediaSaved(jid: string, waId: string): Promise<boolean> {
    const resolved = normalizeJid(jid)
    const id = (waId ?? '').trim()
    if (!resolved || !id) return false
    try {
      const scoped = this.deps.ingestion?.getAsset?.(`asset:wa:${resolved}:${id}`)
      if (scoped) return true
      const row = this.deps.ingestion?.getAssetByMessageId?.(id)
      if (!row) return false
      const owner =
        (typeof row.contact_id === 'string' ? row.contact_id : undefined) ??
        (typeof row.group_id === 'string' ? row.group_id : undefined) ??
        (typeof row.contactId === 'string' ? row.contactId : undefined) ??
        (typeof row.groupId === 'string' ? row.groupId : undefined)
      return owner !== undefined && normalizeJid(owner) === resolved
    } catch (err) {
      swallow(err, 'whatsapp.is_media_saved_failed')
      return false
    }
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────
  async start(): Promise<void> {
    this.activeEnabled = this.config.get().whatsapp.enabled
    await this.ensureMasterDir()
    this.loadPersistedContacts()
    this.loadPersistedOutbound()
    // WhatsApp proxy (R1d): restart must resurrect the sender→wa_id map from
    // SQLite, not lose it for the life of this process. Without this the first
    // turn after a reboot cannot attribute a legacy group row to a member server.
    this.rehydrateSightings()
    if (this.deps.chatDir && !this.transcripts) {
      this.transcripts = new WaTranscriptWriter({
        dirFor: (jid) => this.chatFolder(jid),
        listAll: (jid) => this.reader?.listAllMessages(jid) ?? [],
        describe: (jid) => this.describeForTranscript(jid)
      })
    }
    this.transcripts?.resume()
    if (!this.unsubBus) this.unsubBus = this.bus.on('agent:event', (ev) => this.onAgentEvent(ev))
    // BOOT CATCH-UP (works offline): the Go bridge keeps writing its synced
    // store even while the app is closed, so on every boot we re-sync contacts
    // + history + transcripts STRAIGHT FROM DISK — no socket needed. This is
    // what closes an offline gap (e.g. chats that moved address while the app
    // was down): the workspace is current before the socket even connects, and
    // agents get proper context from the first turn.
    await this.bootSync().catch((err) => log.warn('whatsapp boot sync failed', err))
    if (this.activeEnabled) {
      this.armSyncTimer()
      await this.connect().catch((err) => log.error('whatsapp auto-connect failed', err))
    }
  }

  /**
   * Rebuild the in-memory wa_id → sender-JID map from the local SQLite table so
   * post-restart turns know who wrote legacy group rows without a store probe.
   * Bounded at 10k newest rows. Best-effort: a failure only degrades attribution
   * for pre-v28 rows, never correctness of what's stored.
   */
  private rehydrateSightings(): void {
    try {
      const rows = this.store?.senderSightings?.(MAX_RECENT_SENDERS) ?? []
      if (rows.length === 0) return
      const map = new Map<string, string>()
      const live = new Map<string, string>()
      for (const r of rows) {
        map.set(r.waId, r.senderJid)
        // user part → full JID, for the group-sender resolver (LID vs phone).
        // Last-write wins across the bounded window — fine for resolution order.
        const s = r.senderJid
        const at = s.indexOf('@')
        if (at > 0) live.set(s.slice(0, at), normalizeJid(s))
      }
      this.recentSenders.clear()
      for (const [k, v] of [...map.entries()]) this.recentSenders.set(k, v)
      this.liveSightings = live
      log.info('whatsapp: rehydrated', map.size, 'sender sightings from local store')
    } catch (err) {
      log.warn('whatsapp: could not rehydrate sender sightings — attribution of pre-v28 rows degraded', err)
    }
  }

  /**
   * One full catch-up pass from the on-disk synced store: contacts (including
   * LID-addressed DMs), per-thread history into the local tables, and the
   * per-chat transcript files agents read. Safe offline — the reader opens the
   * store read-only per call and no-ops when the file is absent.
   */
  private async bootSync(): Promise<void> {
    // Bypass the backfill cooldown once: a restart must pick up everything the
    // store gained while the app was down, not skip it as "too soon".
    this.lastBackfillAt = 0
    await this.syncContactsFromStore()
    await this.backfillHistory()
    await this.sweepTranscripts(true)
  }

  /**
   * Public full re-sync (contacts + history + transcripts) from the synced
   * store. Works connected AND offline (reads straight from disk), so the UI
   * refresh button and any agent can force the workspace current on demand.
   */
  async syncNow(): Promise<{ contacts: number; freshMessages: number; transcripts: number }> {
    const before = this.contactMap.size
    await this.syncContactsFromStore()
    const freshMessages = await this.backfillHistory()
    const transcripts = await this.sweepTranscripts(true)
    // Keep pulling older phone history on every periodic pass (best-effort,
    // connection-gated inside): this is what lands chats the link-time window
    // never included, so the workspace converges to the phone over runs.
    if (this.isConnected()) {
      void this.deepHistorySync().catch((err) => log.warn('whatsapp periodic deep history failed', err))
      void this.sweepRecentMedia().catch((err) => log.warn('whatsapp periodic media sweep failed', err))
    }
    return { contacts: this.contactMap.size - before, freshMessages, transcripts }
  }

  /** Start the periodic re-sync while the bridge is up (idempotent). Catches
   *  anything the live socket missed: offline stretches, throttled
   *  history_synced bursts, chats that changed mid-cooldown. */
  private armSyncTimer(): void {
    if (this.syncTimer) return
    this.syncTimer = setInterval(() => {
      void this.syncNow().catch((err) => log.warn('whatsapp periodic sync failed', err))
    }, SYNC_INTERVAL_MS)
    this.syncTimer.unref?.()
  }

  private clearSyncTimer(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer)
      this.syncTimer = null
    }
    if (this.backfillRetryTimer) {
      clearTimeout(this.backfillRetryTimer)
      this.backfillRetryTimer = null
    }
  }

  async stop(): Promise<void> {
    // Flush durable per-chat media state before anything else stops: a
    // shutdown must not lose the delivered/lastSeen record of this run.
    await Promise.allSettled([...this.mediaStateWrites.values()])
    if (this.unsubBus) {
      this.unsubBus()
      this.unsubBus = null
    }
    if (this.contactsEmitTimer) {
      clearTimeout(this.contactsEmitTimer)
      this.contactsEmitTimer = null
    }
    this.clearSyncTimer()
    this.cancelTrackedTasks()
    this.transcripts?.stop()
    if (this.runtime) await this.runtime.stop().catch((err) => swallow(err, 'whatsapp.runtime_stop_failed'))
    // The channel is going down — surface the transition on the health spine.
    this.setStatus('disconnected')
  }

  async reconfigure(): Promise<void> {
    const enabled = this.config.get().whatsapp.enabled
    if (enabled === this.activeEnabled) return
    this.activeEnabled = enabled
    if (enabled) {
      this.armSyncTimer()
      await this.connect().catch((err) => log.error('whatsapp reconfigure connect failed', err))
    } else {
      this.clearSyncTimer()
      if (this.runtime) await this.runtime.stop().catch((err) => swallow(err, 'whatsapp.reconfigure_stop_failed'))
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
      // Manual connects (QR pairing button) must also get the periodic re-sync;
      // start()/reconfigure() arm it on their own paths (idempotent).
      this.armSyncTimer()
    } finally {
      this.connecting = false
    }
  }

  /** Unlink: stop + wipe the local session/message store and all local state. */
  async disconnect(): Promise<void> {
    this.activeEnabled = false
    this.clearSyncTimer()
    if (this.runtime) await this.runtime.wipe().catch((err) => swallow(err, 'whatsapp.runtime_wipe_failed'))
    this.me = undefined
    this.qr = undefined
    // The store file is being wiped; drop the reader so nothing reads a deleted db.
    this.reader = null
    this.lastSeen.clear()
    this.mediaStateLoaded.clear()
    this.deliveredMediaIds.clear()
    this.mediaPrefetch.clear()
    this.turnInfo.clear()
    this.recentSenders.clear()
    // The store itself is being wiped, so the live caches go with it — the
    // next load rebuilds them from the (now empty) store.
    this.reactions.clear()
    this.quotedByMessage.clear()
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
      } catch (err) {
        swallow(err, 'whatsapp.mcp_disconnect_failed')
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
    // Offline-capable: the reader only needs the store FILE path, not a live
    // socket. Materialize the runtime object (path holder, no process) when
    // missing so boot/offline syncs read straight from disk.
    if (!this.runtime) await this.ensureRuntime()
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
        WHATSAPP_MESSAGES_DB: this.runtime.messagesDbPath,
        WA_BRIDGE_TOKEN: this.runtime.authToken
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
    // HEARTBEAT proof (probe 3): ANY transport event proves the socket is alive
    // RIGHT NOW. Stamped before dispatch so even an unhandled event type counts.
    this.lastTransportAt = Date.now()
    switch (e.type) {
      case 'qr':
        void QRCode.toDataURL(e.code)
          .then((url) => {
            this.qr = url
            this.setStatus('qr')
          })
          .catch((err) => {
            swallow(err, 'whatsapp.qr_render_failed', {}, 'warn')
            this.qr = undefined
            this.setStatus('qr')
          })
        break
      case 'connected':
        this.qr = undefined
        this.healthDetail = ''
        this.socketConnected = true
        this.me = { jid: normalizeJid(e.jid), name: e.pushName?.trim() || 'WhatsApp' }
        this.meLid = e.lid ? normalizeJid(e.lid) : undefined
        if (this.statusValue !== 'connected') {
          this.setStatus('connected')
          log.info('whatsapp connected as', this.me.name)
        }
        void this.onConnected().catch((err) => swallow(err, 'whatsapp.on_connected_failed', {}, 'warn'))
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
        this.heartbeatSupervised = false
        this.socketConnected = undefined
        if (this.activeEnabled && this.statusValue === 'connected') this.setStatus('connecting')
        break
      case 'heartbeat': {
        const wasSupervised = this.heartbeatSupervised
        this.heartbeatSupervised = true
        this.lastHeartbeatAt = Date.now()
        const prev = this.socketConnected
        this.socketConnected = e.connected
        if (e.connected && this.healthDetail.startsWith('socket')) this.healthDetail = ''
        if (!e.connected && e.loggedIn && this.statusValue === 'connected') {
          this.healthDetail = 'socket not connected — whatsmeow is reconnecting'
          this.setStatus('connecting')
        } else if (e.connected && e.loggedIn && this.statusValue === 'connecting' && this.me) {
          // Auto-reconnect succeeded without a fresh Connected event reaching us.
          this.setStatus('connected')
        } else if (prev !== e.connected || !wasSupervised) {
          this.healthChanged()
        } else {
          // Unchanged: keep the cached liveness fresh (re-emits ≤ once a minute).
          this.publishHealth(true)
        }
        break
      }
      case 'connection': {
        this.withMaster('connection', (m) => m.record('connection', `${e.state}${e.detail ? ` — ${e.detail}` : ''}`))
        if (e.state === 'keepalive_restored') {
          this.healthDetail = ''
          if (this.statusValue === 'connecting' && this.me) this.setStatus('connected')
          else this.healthChanged()
          break
        }
        this.healthDetail =
          e.state === 'stream_replaced'
            ? 'another session with the same device keys took over — restarting the bridge'
            : e.state === 'temporary_ban'
              ? `WhatsApp temporarily banned this device (${e.detail})`
              : e.state === 'client_outdated'
                ? 'WhatsApp rejected the bridge version — update needed'
                : e.state === 'connect_failure'
                  ? `connect failure (${e.detail}) — restarting the bridge`
                  : `${e.state.replace(/_/g, ' ')}${e.detail ? ` (${e.detail})` : ''}`
        if (this.statusValue === 'connected' && e.state !== 'stream_error') this.setStatus('connecting')
        else this.healthChanged()
        break
      }
      case 'stalled':
        this.healthDetail = `bridge restarted by the liveness watchdog: ${e.reason}`
        this.withMaster('connection', (m) => m.record('connection', this.healthDetail))
        reportError(this.bus, {
          code: 'whatsapp.transport_stalled',
          source: 'whatsapp',
          severity: 'warning',
          userMessage: `WhatsApp stopped responding (${e.reason}); the bridge is being restarted automatically.`,
          recoverable: true
        })
        if (this.statusValue === 'connected') this.setStatus('connecting')
        else this.healthChanged()
        break
      case 'history_synced':
        // One serialized pass (not three racing ones): contacts first so the
        // backfill + transcript labels resolve against fresh names.
        void this.runStoreSync('history_synced').catch((err) => swallow(err, 'whatsapp.history_sync_failed', {}, 'warn'))
        break
      case 'message':
        // MEDIA FLOW proof (probe 3): an inbound message traversed the whole
        // socket path and reached dispatch — the channel carries traffic.
        this.lastInboundAt = Date.now()
        this.onInbound(e)
        break
      case 'message_edit':
      case 'message_revoke':
        this.transcripts?.schedule(normalizeJid(e.chatJid))
        break
      case 'reaction':
        // An emoji tap is not a message: never a turn, but it IS signal. Record
        // it and re-emit the target message with fresh reaction chips (Item 4).
        this.applyReaction(e)
        break
      default:
        break
    }
  }

  private async onConnected(): Promise<void> {
    this.flushOutbound()
    await this.runStoreSync('connected')
    this.ensureWorkersForKnownChats()
    void this.deepHistorySync().catch((err) => swallow(err, 'whatsapp.deep_history_sync_failed', {}, 'warn'))
    void this.sweepRecentMedia().catch((err) => log.warn('whatsapp media auto-download sweep failed', err))
  }

  /**
   * One serialized store pass: contacts → history → transcripts, in that order
   * (transcript labels resolve against fresh contact names). Concurrent callers
   * collapse onto the in-flight pass instead of racing three duplicate scans —
   * this is what makes history_synced bursts and reconnects safe.
   */
  private storeSyncChain: Promise<void> | null = null

  private runStoreSync(_reason: string): Promise<void> {
    if (this.storeSyncChain) return this.storeSyncChain
    this.storeSyncChain = (async () => {
      try {
        await this.syncContactsFromStore()
        await this.backfillHistory()
        await this.sweepTranscripts(true)
      } finally {
        this.storeSyncChain = null
      }
    })()
    return this.storeSyncChain
  }

  /**
   * Write the full transcript of every chat into its workspace folder (see
   * {@link WaTranscriptWriter}). Throttled — history syncs arrive in bursts —
   * and incremental: unchanged chats are skipped. Returns how many transcripts
   * were (re)written, so callers can report sync results.
   */
  private async sweepTranscripts(force = false): Promise<number> {
    const writer = this.transcripts
    if (!writer || this.config.get().whatsapp.syncTranscripts === false) return 0
    const now = Date.now()
    if (!force && now - this.lastTranscriptSweep < TRANSCRIPT_SWEEP_COOLDOWN_MS) {
      // Coalesce: one more sweep once the cooldown passes.
      const wait = TRANSCRIPT_SWEEP_COOLDOWN_MS - (now - this.lastTranscriptSweep)
      setTimeout(() => void this.sweepTranscripts(true).catch((err) => swallow(err, 'whatsapp.transcript_sweep_failed', {}, 'warn')), wait).unref?.()
      return 0
    }
    this.lastTranscriptSweep = now
    const reader = await this.ensureReader()
    if (!reader) return 0
    try {
      const jids = reader
        .listChats({ withMessagesOnly: true })
        .map((c) => normalizeJid(c.jid))
        .filter((j) => j && !isBroadcastJid(j))
      const written = await writer.writeAll([...new Set(jids)])
      if (written > 0) logEvent('whatsapp', 'transcripts.written', { chats: written }, 'info')
      return written
    } catch (err) {
      log.warn('whatsapp transcript sweep failed', err)
      return 0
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
   * Pull OLDER history for every chat, rotating across runs. WhatsApp only pushes
   * a bounded window at link time; this is how older messages reach the store
   * (and so the transcripts, contacts and the agent) afterwards. The 40/run cap
   * is a pacing budget, NOT a coverage limit: once every known chat has been
   * asked, the rotation restarts so each new run deepens the next-oldest slice.
   * Without the reset, any chat past the first 40 (usually the older ones on the
   * phone) would NEVER be pulled.
   */
  private async deepHistorySync(): Promise<void> {
    const wa = this.config.get().whatsapp
    if (wa.deepHistorySync === false || this.deepHistoryRunning || !this.runtime) return
    const reader = await this.ensureReader()
    if (!reader) return
    this.deepHistoryRunning = true
    try {
      const all = reader
        .listChats({ withMessagesOnly: true })
        .map((c) => c.jid)
        .filter((j) => j && !isBroadcastJid(j))
      let pending = all.filter((j) => !this.historyRequested.has(j))
      if (pending.length === 0 && all.length > 0) {
        // Rotation complete: start the next pass so older chats keep deepening
        // instead of stalling after the first 40.
        this.historyRequested.clear()
        pending = [...all] as string[]
        logEvent('whatsapp', 'history.rotation_restart', { chats: all.length }, 'info')
      }
      const chats = pending.slice(0, DEEP_HISTORY_MAX_CHATS)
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

  /**
   * Auto-download recent media files across active chats so images, documents,
   * videos and voice notes are saved and maintained in Codexa immediately.
   * Runs in background with bounded pacing so the bridge is never flooded.
   */
  private async sweepRecentMedia(): Promise<void> {
    if (!this.isConnected() || !this.runtime) return
    const reader = await this.ensureReader()
    if (!reader) return
    try {
      const now = Date.now()
      const chats = reader.listChats({ withMessagesOnly: true }).slice(0, 30)
      for (const chat of chats) {
        if (!this.isConnected() || !this.runtime) break
        const jid = normalizeJid(chat.jid)
        if (!jid || isBroadcastJid(jid)) continue
        if (chat.lastMessageTime > 0 && now - chat.lastMessageTime > MAX_SWEEP_MEDIA_AGE_MS) {
          continue
        }
        // Complete any arrival prefetch a crash or transient failure left
        // pending in this chat (see resumePendingMedia) before sweeping.
        await this.resumePendingMedia(jid).catch((err) => log.warn('whatsapp pending media resume failed', err))
        const messages = reader.listMessages(chat.jid, 25)
        const mediaMsgs = messages.filter((m) => m.id && m.mediaType)
        let consecutiveFailures = 0
        for (const m of mediaMsgs) {
          if (!this.isConnected() || !this.runtime) break
          if (consecutiveFailures >= MAX_SWEEP_CONSECUTIVE_FAILURES) {
            log.debug('whatsapp sweep: skipping remaining media in chat due to consecutive failures', {
              jid,
              consecutiveFailures
            })
            break
          }
          if (m.timestamp > 0 && now - m.timestamp > MAX_SWEEP_MEDIA_AGE_MS) {
            continue
          }
          if (this.isMediaFailed(jid, m.id)) {
            continue
          }
          let got: unknown = null
          try {
            got = await this.fetchMedia(jid, m.id, { kind: m.mediaType, filename: m.filename })
          } catch (err) {
            swallow(err, 'whatsapp.sweep_fetch_media_failed')
            got = null
          }
          if (!got) {
            consecutiveFailures++
          } else {
            consecutiveFailures = 0
          }
          await new Promise((r) => setTimeout(r, 150))
        }
      }
    } catch (err) {
      log.warn('whatsapp media sweep failed', err)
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
        // Privacy-`@lid` DMs carry their OWN history (modern WhatsApp is
        // LID-addressed: the phone twin usually has no messages at all), so a
        // message-backed LID chat IS a real conversation — include it. Skipping
        // every LID here is what dropped LID-addressed DMs (including the
        // owner's own migrated self-chat) from the workspace whenever no live
        // message had yet created the contact on the fly. Names resolve via the
        // existing chain (store name → kept name → push-learned name).
        if (isLidJid(jid)) {
          if (this.upsertLidContact(chat.jid, chat.name || undefined, chat.lastMessageTime || undefined)) changed = true
          continue
        }
        if (isGroupJid(jid)) {
          if (this.upsertGroupContact(jid, chat.name || undefined, undefined, chat.lastMessageTime || undefined)) changed = true
          continue
        }
        const meta = jidMeta(jid)
        const existing = this.contactMap.get(jid)
        const keptName = keptRealName(existing?.name)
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
   *  flood) so the conversation panes + group context have history to show.
   *  Returns how many NEW rows were written, so sync callers can report it. A
   *  pass skipped by the cooldown / an in-flight run is retried once the
   *  cooldown passes instead of being dropped — a throttled history_synced
   *  burst must never lose its chats. */
  private async backfillHistory(): Promise<number> {
    if (this.backfilling) {
      this.scheduleBackfillRetry('in-flight')
      return 0
    }
    const now = Date.now()
    if (now - this.lastBackfillAt < BACKFILL_COOLDOWN_MS) {
      this.scheduleBackfillRetry('cooldown')
      return 0
    }
    this.backfilling = true
    this.lastBackfillAt = now
    let fresh = 0
    try {
      const reader = await this.ensureReader()
      if (!reader) return 0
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
          // The quote rides the row (v43): the synced store's quoted sender
          // is a JID, which is what the local table persists — the display
          // name re-resolves at read time.
          const wrote = this.persistMessage(
            {
              jid,
              direction: m.fromMe ? 'outbound' : 'inbound',
              text,
              createdAt: m.timestamp || Date.now(),
              authorKind: m.fromMe ? (m.origin === 'agent' ? 'agent' : 'owner') : 'contact',
              senderJid: m.fromMe ? undefined : this.resolveGroupSender(jid, m.sender),
              senderName: m.fromMe ? undefined : this.storedSenderName(jid, m.sender),
              ...(m.quoted ? { quoted: m.quoted } : {})
            },
            m.id
          )
          if (wrote) {
            fresh++
          } else if (m.quoted) {
            // The row predates quotes (or was written quoteless): fill its
            // quote from the synced store without touching anything else.
            // A live-written quote is never clobbered (see updateMessageQuote).
            try {
              this.store?.updateMessageQuote?.(jid, m.id, m.quoted)
            } catch (err) {
              swallow(err, 'whatsapp.quote_backfill_failed')
            }
          }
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
    return fresh
  }

  /** Retry a skipped backfill once the cooldown passes (single pending retry —
   *  bursts collapse onto it rather than stacking timers). */
  private scheduleBackfillRetry(_why: 'cooldown' | 'in-flight'): void {
    if (this.backfillRetryTimer) return
    const wait = Math.max(0, BACKFILL_COOLDOWN_MS - (Date.now() - this.lastBackfillAt)) + 500
    this.backfillRetryTimer = setTimeout(() => {
      this.backfillRetryTimer = null
      void this.runStoreSync('backfill-retry').catch((err) => log.warn('whatsapp backfill retry failed', err))
    }, wait)
    this.backfillRetryTimer.unref?.()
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
      if (evt.id && this.sentMessageIds.has(evt.id)) {
        this.sentMessageIds.delete(evt.id)
        return
      }
      if (evt.mediaType && evt.id && this.runtime) {
        // Owner-sent media is prefetched the same way: durable + joined by
        // the turn (see prefetchArrivalMedia), never fire-and-forget.
        this.prefetchArrivalMedia(jid, evt.id, evt.mediaType, evt.filename)
      }
      if (text && this.tryOwnerCommand(jid, text)) return
      const ownerMedia = mapMediaKind(evt.mediaType)
      if (text || ownerMedia) {
        this.takeoverUntil.set(jid, Date.now() + TAKEOVER_COOLDOWN_MS)
        // An owner reply sent from the phone carries its quote too (Item 4).
        const quoted = this.resolveQuoted(jid, evt.quotedId, evt.quotedText)
        this.emitMessage(
          {
            jid,
            direction: 'outbound',
            text: text || (ownerMedia ? `[${ownerMedia}]` : ''),
            createdAt: evt.timestamp || Date.now(),
            authorKind: 'owner',
            ...(evt.id ? { waId: evt.id } : {}),
            ...(ownerMedia ? { media: ownerMedia } : {}),
            ...(evt.filename ? { mediaFilename: evt.filename } : {}),
            ...(quoted ? { quoted } : {})
          },
          evt.id
        )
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
    // ARRIVAL PREFETCH: WhatsApp CDN media is transient — the ciphertext URL +
    // keys the Go bridge stored can go stale (or need a live sender for the
    // media-retry path), so fetch EVERY kind NOW, while the sender is online
    // and the keys are fresh. The prefetch is TRACKED (see
    // prefetchArrivalMedia): the turn joins it and awaits the durable save
    // before replying, and a pending marker in the chat folder survives a
    // crash so the media is retried by the next sweep instead of lost.
    if (evt.mediaType && evt.id && this.runtime) {
      this.prefetchArrivalMedia(jid, evt.id, evt.mediaType, evt.filename)
    }
    const mediaNote = this.inboundMediaNote(evt)
    // A caption keeps the text AND the fetch hint, so the agent can use both.
    const promptText = text ? (mediaNote ? `${text}\n\n${mediaNote}` : text) : mediaNote
    if (!promptText) {
      logEvent('whatsapp', 'inbound.skipped', { jid: redactJid(jid), reason: 'no_text' }, 'info')
      return
    }
    this.markEngaged(jid, evt.senderName)
    const media = mapMediaKind(evt.mediaType)
    // The quote the message replies to (Item 4): resolved from the synced store
    // when it is open, else the live event's quoted text — never invented.
    const quoted = this.resolveQuoted(jid, evt.quotedId, evt.quotedText)
    const fresh = this.emitMessage(
      {
        jid,
        direction: 'inbound',
        // A media caption stays as the text; a captionless attachment keeps a
        // bracketed label so the (rare) media-unaware fallback view still reads,
        // while the media-aware UI hides the label and renders the attachment.
        text: text || (media ? `[${media}]` : ''),
        createdAt: evt.timestamp || Date.now(),
        authorKind: 'contact',
        ...(evt.sender ? { senderJid: normalizeJid(evt.sender) } : {}),
        ...(evt.senderName ? { senderName: evt.senderName.trim() } : {}),
        ...(evt.id ? { waId: evt.id } : {}),
        ...(media ? { media } : {}),
        ...(evt.filename ? { mediaFilename: evt.filename } : {}),
        ...(quoted ? { quoted } : {})
      },
      evt.id
    )
    if (!fresh) {
      logEvent('whatsapp', 'inbound.skipped', { jid: redactJid(jid), reason: 'duplicate' }, 'info')
      return
    }
    // ONE durable personal worker per contact — created on first contact,
    // reused forever after (stable id, survives restarts).
    this.touchWorker(jid, 'dm', this.contactMap.get(jid)?.name || evt.senderName)
    // The raw text goes to the turn (the envelope renders the media note itself);
    // the combined text is what a dead letter keeps.
    this.runOnLane(jid, () => this.process(jid, text ?? '', evt), promptText)
  }

  // ── personal workers (master registry) ──────────────────────────────────────
  /**
   * Resolve (or create, exactly once) the chat's personal worker and attach its
   * archive coverage on creation. No-op without a master. Never throws: worker
   * bookkeeping must not stop a message from being answered.
   */
  private touchWorker(jid: string, kind: 'dm' | 'group', name?: string): void {
    const master = this.deps.master
    if (!master || !jid || jid === WA_MASTER_CONVERSATION_ID) return
    try {
      const { created, worker } = master.ensureWorker(jid, { kind, name: name?.trim() || '', paused: this.paused.has(jid) })
      if (created || worker.status === 'hydrating' || worker.status === 'initializing') {
        master.markHydrated(jid, this.archiveCount(jid))
      }
    } catch (err) {
      swallow(err, 'whatsapp.worker_touch_failed', { kind }, 'warn')
    }
  }

  /** One personal worker for every chat the bridge already knows (idempotent). */
  private ensureWorkersForKnownChats(): void {
    for (const c of this.contactMap.values()) {
      if (isBroadcastJid(c.jid) || c.jid === WA_MASTER_CONVERSATION_ID) continue
      this.touchWorker(c.jid, c.kind === 'group' ? 'group' : 'dm', c.name)
    }
  }

  /** Messages the complete archive holds for one chat (Go store, else local mirror). */
  private archiveCount(jid: string): number {
    try {
      const n = this.reader?.countMessages(jid) ?? 0
      if (n > 0) return n
      return this.store?.listMessages(jid).length ?? 0
    } catch (err) {
      swallow(err, 'whatsapp.archive_count_failed')
      return 0
    }
  }

  /** Master bookkeeping wrapper — failures are logged, never thrown into a turn. */
  private withMaster(label: string, fn: (m: WhatsAppMasterService) => void): void {
    const master = this.deps.master
    if (!master) return
    try {
      fn(master)
    } catch (err) {
      swallow(err, `whatsapp.master_${label}_failed`, {}, 'warn')
    }
  }

  /** The master's directive block + active/recent worker tasks + known contact summary for a worker's turn. */
  private workerDirectives(jid: string): string {
    const parts: string[] = []
    const master = this.deps.master
    if (master) {
      try {
        const dirText = master.directivesFor(jid, this.ownerName()).text
        if (dirText) parts.push(dirText)
        const tasks = master.listTasks({ workerJid: jid, limit: 5 })
        if (tasks.length > 0) {
          const lines = tasks.map(
            (t) =>
              `• [${t.status}] ${t.kind}: ${t.instruction.slice(0, 180)}${t.result ? ` → ${t.result.slice(0, 140)}` : ''}`
          )
          parts.push(`Recent/active tasks for this chat's worker:\n${lines.join('\n')}`)
        }
      } catch (err) {
        swallow(err, 'whatsapp.master_directives_failed', {}, 'warn')
      }
    }
    const known = !isGroupJid(jid) ? this.knownAbout(jid) : undefined
    if (known) {
      parts.push(`Known profile & memory for this contact: ${known}`)
    }
    return parts.join('\n\n')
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
    // Same arrival prefetch as DMs (see above): fetch while keys are fresh.
    // Runs for owner-sent media too — the owner's own phone photos deserve the
    // same durability as a contact's.
    if (evt.mediaType && evt.id && this.runtime) {
      this.prefetchArrivalMedia(gjid, evt.id, evt.mediaType, evt.filename)
    }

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
    // The quote the message replies to (Item 4) — in a group the quoted
    // sender resolves through the group labels, same as the message itself.
    const quoted = this.resolveQuoted(gjid, evt.quotedId, evt.quotedText)
    this.emitMessage(
      {
        jid: gjid,
        direction: fromMe ? 'outbound' : 'inbound',
        text: `${who}: ${text || (media ? `[${media}]` : '')}`,
        createdAt: evt.timestamp || Date.now(),
        authorKind: fromMe ? 'owner' : 'contact',
        ...(!fromMe && evt.sender ? { senderJid: normalizeJid(evt.sender) } : {}),
        ...(!fromMe && evt.senderName ? { senderName: evt.senderName.trim() } : {}),
        ...(evt.id ? { waId: evt.id } : {}),
        ...(media ? { media } : {}),
        ...(evt.filename ? { mediaFilename: evt.filename } : {}),
        ...(quoted ? { quoted } : {})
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
          void this.send(gjid, `Okay — holding here. Mention me with "@${tag || 'me'} _resume" to bring me back.`).catch((err) =>
            swallow(err, 'whatsapp.group_hold_send_failed', {}, 'warn')
          )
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
      void this.refreshGroupInfo(gjid).catch((err) => swallow(err, 'whatsapp.refresh_group_info_failed'))
      this.touchWorker(gjid, 'group', evt.chatName || this.contactMap.get(gjid)?.name)
      this.enqueueGroup(gjid, request, who, text || request, evt, 'mentioned')
      return
    }

    // Not tagged and not natively mentioned. A participant REPLYING to one of the
    // agent's own messages in a group where the owner activated it is still
    // talking to the agent. Anything else is the group's own conversation: under
    // the default 'mention-only' policy it never produces an agent turn at all —
    // the agent used to see (and answer) every message once activated, which is
    // where its unrelated group replies came from.
    const replyToAgent = !fromMe && active && this.quotesAgentMessage(gjid, evt.quotedId)
    const decision = groupDecision({
      policy: wa.groupResponsePolicy ?? 'mention-only',
      addressed: false,
      replyToAgent,
      fromOwner: fromMe,
      active
    })
    if (decision === 'ignore') {
      logEvent('whatsapp', 'group.ignored', { jid: redactJid(gjid), reason: active ? 'not_addressed' : 'held' }, 'debug')
      return
    }
    void this.refreshGroupInfo(gjid).catch((err) => swallow(err, 'whatsapp.refresh_group_info_failed'))
    this.touchWorker(gjid, 'group', evt.chatName || this.contactMap.get(gjid)?.name)
    this.enqueueGroup(gjid, text, who, text || `[${media ?? 'message'}]`, evt, decision === 'respond' ? 'mentioned' : 'ambient')
  }

  /** Does `quotedId` name a message the AGENT sent in this chat? Read from the
   *  synced store's `origin` (survives restarts), else the local mirror. */
  private quotesAgentMessage(chatJid: string, quotedId?: string): boolean {
    const id = (quotedId ?? '').trim()
    if (!id) return false
    try {
      const m = this.reader?.getMessage(chatJid, id)
      if (m) return authorOf(m) === 'agent'
      const local = this.store?.listMessages(chatJid) ?? []
      return local.some((r) => r.waId === id && (r.authorKind === 'agent' || r.byAgent === true))
    } catch (err) {
      swallow(err, 'whatsapp.quotes_agent_lookup_failed')
      return false
    }
  }

  // ── quotes + reactions (Item 4) ───────────────────────────────────────────
  /**
   * Resolve a quoted message id into the `WhatsAppMessage.quoted` the renderer
   * shows above a reply. The quoted TEXT comes from the synced store when it
   * is open (authoritative, survives a turn restart); the live event's
   * `quotedText` is the fallback when the store is not open yet. The sender
   * name resolves the same way the group labels do (participant name in a
   * group, contact / owner name in a DM). The sender JID rides along too: it
   * is the durable key the stores persist (`quoted_sender`), so a reloaded
   * quote can re-resolve its name after a restart instead of fossilising the
   * name the live emit happened to carry. Returns undefined when there is no
   * quoted id — a plain message carries no quote block. Never throws: the
   * store read is best-effort.
   */
  private resolveQuoted(chatJid: string, quotedId?: string, quotedText?: string): WhatsAppMessage['quoted'] | undefined {
    const id = (quotedId ?? '').trim()
    if (!id) return undefined
    const jid = normalizeJid(chatJid)
    let text = (quotedText ?? '').trim()
    let senderName: string | undefined
    let sender: string | undefined
    try {
      const row = this.reader?.getMessage(jid, id)
      if (row) {
        if (!text) text = (row.content || '').trim()
        if (row.fromMe) {
          senderName = this.ownerName()
          sender = this.me?.jid
        } else if (isGroupJid(jid)) {
          senderName = this.senderName(this.senderJidOf(row, jid))
          sender = this.senderJidOf(row, jid)
        } else {
          senderName = this.contactMap.get(jid)?.name || this.computeDisplay(jid)
          sender = jid
        }
      }
    } catch (err) {
      swallow(err, 'whatsapp.resolve_quoted_failed')
    }
    return { id, ...(text ? { text } : {}), ...(senderName ? { senderName } : {}), ...(sender ? { sender } : {}) }
  }

  /**
   * Resolve a STORED quote's sender JID into the display name the renderer
   * shows. The stores keep the JID (the durable key); the name is derived at
   * read time so a renamed contact does not fossilise the old name into
   * history. A quote without a sender JID (an old row, or a live emit from
   * before the reader opened) passes through untouched.
   */
  private storedQuote(_jid: string, quoted: WhatsAppMessage['quoted']): WhatsAppMessage['quoted'] | undefined {
    if (!quoted) return undefined
    const sender = quoted.sender
    if (!sender) return quoted
    const senderName = sender === this.me?.jid ? this.ownerName() : this.senderName(sender)
    return { ...quoted, senderName }
  }

  /** Remember a live message's quote (see `emitMessage`). Bounded: the oldest
   *  entries drop once the map passes {@link MAX_REMEMBERED_QUOTES}. */
  private rememberQuoted(waId: string, quoted: NonNullable<WhatsAppMessage['quoted']>): void {
    this.quotedByMessage.set(waId, quoted)
    while (this.quotedByMessage.size > MAX_REMEMBERED_QUOTES) {
      const oldest = this.quotedByMessage.keys().next().value
      if (oldest === undefined) break
      this.quotedByMessage.delete(oldest)
    }
  }

  /** This run's reaction chips for one message id, aggregated per emoji
   *  (sender-keyed, so two 👍 from two people count twice). Undefined when
   *  nobody reacted — a message without reactions carries no chips. */
  private reactionsFor(messageId: string): WhatsAppMessage['reactions'] | undefined {
    const bySender = this.reactions.get(messageId)
    if (!bySender || bySender.size === 0) return undefined
    const counts = new Map<string, number>()
    for (const emoji of bySender.values()) counts.set(emoji, (counts.get(emoji) ?? 0) + 1)
    return [...counts.entries()].map(([emoji, count]) => ({ emoji, count }))
  }

  /**
   * Attach this run's live metadata to a message read back from a store:
   * reaction chips from {@link reactions} and a quote remembered from the live
   * emit. A message the stores already carry (a `quoted`/`reactions` field set
   * by the caller — the durable v43 columns) is never overwritten — the live
   * map only fills what the store could not (a store predating the migration,
   * or a row whose write failed). The live maps are the cache; the stores are
   * the record.
   */
  private withLiveMeta(m: WhatsAppMessage): WhatsAppMessage {
    if (!m.waId) return m
    const reactions = m.reactions ?? this.reactionsFor(m.waId)
    const quoted = m.quoted ?? this.quotedByMessage.get(m.waId)
    if (!reactions && !quoted) return m
    return { ...m, ...(reactions ? { reactions } : {}), ...(quoted ? { quoted } : {}) }
  }

  /**
   * Record one reaction event and re-emit the target message with fresh chips.
   * `WaRuntimeReaction` carries chatJid / sender / senderName / fromMe /
   * targetId / emoji / timestamp; an EMPTY emoji means the sender removed
   * their reaction. Reactions are keyed by SENDER, so two people tapping 👍
   * count twice and one person switching 👍→❤️ moves their vote. Own reactions
   * (fromMe — e.g. the agent's `react()` call) are recorded too; the pane
   * shows them the same way.
   *
   * PERSISTED (v43): the in-memory map is the live cache, and the reaction is
   * ALSO written to the local store (`whatsapp_reactions`) here — the Go bridge
   * writes the same fact to `messages.db` when it handled the event, so both
   * stores hold the chips and a restart reloads them from the thread read
   * instead of dropping them. The write is best-effort and store-optional: a
   * store that predates the reactions table simply has no method, and the live
   * map above still carries the chip for this run. The re-emit goes straight
   * to the bus (not through `emitMessage`: the row already exists, so the
   * local-table dedup would swallow it) and the renderer merges it by `waId`
   * (see `useWhatsApp`). A reaction whose target is unknown to the store is
   * still recorded — a later history load picks it up — but there is nothing
   * to re-emit yet.
   */
  private applyReaction(e: WaRuntimeReaction): void {
    const chatJid = normalizeJid(e.chatJid)
    const targetId = (e.targetId ?? '').trim()
    if (!chatJid || !targetId) return
    const senderKey = (e.sender ?? '').trim() || (e.fromMe ? (this.me?.jid ?? 'me') : '')
    if (!senderKey) return
    let bySender = this.reactions.get(targetId)
    if (!bySender) {
      bySender = new Map<string, string>()
      this.reactions.set(targetId, bySender)
      // Bound the target set (insertion order): a 24/7 bridge can't grow it forever.
      while (this.reactions.size > MAX_REACTION_TARGETS) {
        const oldest = this.reactions.keys().next().value
        if (oldest === undefined) break
        this.reactions.delete(oldest)
      }
    }
    const emoji = (e.emoji ?? '').trim()
    if (emoji) {
      // Re-insert on a switch: a Map keeps a re-set key in its original
      // slot, so switching emoji without deleting first leaves the live chip
      // order (reactionsFor) showing the FIRST vote's position instead of
      // the switch's — disagreeing with the persisted order. Deleting first
      // moves the sender to the end, so chip order tracks current vote time.
      bySender.delete(senderKey)
      bySender.set(senderKey, emoji)
      // Bound the reactors per message (insertion order).
      while (bySender.size > MAX_REACTORS_PER_MESSAGE) {
        const oldest = bySender.keys().next().value
        if (oldest === undefined) break
        bySender.delete(oldest)
      }
    } else {
      bySender.delete(senderKey)
      if (bySender.size === 0) this.reactions.delete(targetId)
    }
    if (e.emoji && !e.fromMe) {
      logEvent('whatsapp', 'inbound.reaction', { jid: redactJid(chatJid) }, 'debug')
    }
    // PERSIST (v43): the chip survives a restart. Best-effort and
    // store-optional — a store that predates the reactions table simply has
    // no method, and the live map above still carries the chip for this run.
    // The Go bridge persists the same fact in `messages.db` when it handled
    // the event; this is the local mirror the renderer reads when the synced
    // store is not open yet.
    try {
      if (emoji) this.store?.upsertReaction?.(targetId, chatJid, senderKey, emoji, e.timestamp || Date.now())
      else this.store?.removeReaction?.(targetId, senderKey)
    } catch (err) {
      log.warn('whatsapp reaction persist failed', err)
    }
    // Re-emit the target message with its updated chips. Built from the
    // synced store row (same mapping as the thread read) so the pane updates
    // live; the remembered quote rides along so the re-emit does not clobber
    // a quote the live message carried (see `withLiveMeta`).
    const row = this.reader?.getMessage(chatJid, targetId) ?? null
    if (!row) return
    try {
      this.bus.emit('whatsapp:message', this.storeRowToMessage(chatJid, row, this.legacyAgentTexts(chatJid)))
    } catch (err) {
      log.warn('whatsapp reaction re-emit failed', err)
    }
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
    void this.runOwnerCommand(jid, cmd.name, cmd.arg).catch((err) =>
      swallow(err, 'whatsapp.owner_command_failed', {}, 'warn')
    )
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
    engagement: 'mentioned' | 'ambient',
    opts: { ownerDesktop?: boolean } = {}
  ): void {
    this.runOnLane(groupJid, () => this.processGroup(groupJid, request, sender, evt, engagement, opts), original)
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
      if (!ownerTurn) {
        markProbeSkipped(
          this.probes.begin(jid, '', this.gateContext('dm', 'contact', isJidAllowed(wa, jid), true)),
          reason
        )
        this.withMaster('skip', (m) => m.noteSkipped(jid, reason.replace(/_/g, ' '), text))
      }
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
      markProbeSkipped(
        this.probes.begin(jid, '', this.gateContext('dm', 'contact', false, true)),
        'not_allowlisted'
      )
      this.withMaster('skip', (m) => m.noteSkipped(jid, 'not on the allowlist', text))
      return
    }

    const now = Date.now()
    const recent = (this.replyTimes.get(jid) ?? []).filter((t) => now - t < RATE_WINDOW_MS)
    if (recent.length >= MAX_REPLIES_PER_WINDOW) {
      log.warn('whatsapp auto-reply rate cap hit; auto-pausing', redactJid(jid))
      logEvent('whatsapp', 'reply.held', { jid: redactJid(jid), reason: 'rate_capped', replies: recent.length }, 'warn')
      if (!ownerTurn) {
        markProbeSkipped(
          this.probes.begin(jid, '', this.gateContext('dm', 'contact', isJidAllowed(wa, jid), true)),
          'rate_capped'
        )
      }
      this.paused.add(jid)
      this.replyTimes.delete(jid)
      return
    }
    recent.push(now)
    this.replyTimes.set(jid, recent)

    // Restore this chat's durable media state (lastSeen cut line + delivered
    // media ids) before the turn reads either — a restart must not re-seed
    // history the session already holds or re-attach media already delivered.
    await this.hydrateMediaState(jid)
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
    const media = evt ? await this.prepareInboundMedia(evt, jid) : { attachment: null, attachments: [] as ChatAttachment[], note: '' }
    // Recent on-disk media of THIS chat so the agent SEES what the conversation
    // already holds (not just the triggering attachment): newest images/stills
    // already saved under the chat folder. Binaries ride `attachments`. Offline
    // (no runtime) the collector returns empty — text history still grounds it.
    const recentMedia = await this.collectRecentMedia(jid, evt?.id)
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
      masterDirectives: this.workerDirectives(jid),
      ...(recentMedia.labels.length > 0 ? { recentMedia: recentMedia.labels } : {}),
      ...(ownerTurn ? { engagement: 'owner-instruction' as const } : {})
    })
    const { taskId } = await this.chat.start('whatsapp', prompt, {
      conversationId: jid,
      displayText: text,
      ...(media.attachments.concat(recentMedia.attachments).length > 0
        ? { attachments: media.attachments.concat(recentMedia.attachments) }
        : {})
    })
    this.withMaster('begin', (m) =>
      m.beginTurn(jid, { agentTaskId: taskId, inbound: forAgent, ...(evt?.timestamp ? { at: evt.timestamp } : {}), source: ownerTurn ? 'owner' : 'contact' })
    )
    const dmOrigin: 'contact' | 'owner' | 'owner-instruction' = ownerTurn
      ? opts.ownerInstruction
        ? 'owner-instruction'
        : 'owner'
      : 'contact'
    const dmProbe = this.probes.begin(
      jid,
      taskId,
      this.gateContext('dm', dmOrigin, isEmptyAllowlist(wa) ? false : isJidAllowed(wa, jid), !ownerTurn)
    )
    dmProbe.taskId = taskId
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
    memberCards?: string
    memberCount?: number
    engagement?: 'mentioned' | 'ambient' | 'owner-instruction'
    /** Recent on-disk media of this chat to name in the turn. */
    recentMedia?: Array<{ id: string; label: string }>
    /** The master's standing instructions for this chat's worker ('' = none). */
    masterDirectives?: string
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
    // BOUNDED SEED (R4): the old DM "full history" branch pushed start-to-end of a
    // thread into the prompt, unbounded — a 10k-line thread was ~10k×600 chars on
    // top of everything else. The context window can't carry that, and a big
    // window is not a license to spend it here: compaction is the correct tool
    // for tail depth, the transcript file is the correct overflow. The seed is
    // now capped by tokens (see `selectBudgeted`), not full-history argv.
    const prevSeen = this.lastSeen.get(jid)
    this.prevSeenByJid.set(jid, prevSeen)
    const selection = this.selectBudgeted(ctxRows, {
      currentId: evt?.id,
      lastSeen: prevSeen,
      seedDepth: input.depth,
      maxDelta: MAX_DELTA_LINES
    })
    const newest = Math.max(selection.newestTs, evt?.timestamp ?? 0)
    if (newest > 0) {
      this.lastSeen.set(jid, newest)
      // Durable: the cut line survives a restart (see hydrateMediaState), so
      // the next turn after a crash does not re-seed history it already saw.
      void this.persistMediaState(jid).catch((err) => swallow(err, 'whatsapp.persist_media_state_failed'))
    }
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
      memberCards: input.memberCards,
      contactStyle: input.contactStyle,
      ownerVoice: this.ownerVoiceBlock(jid, ownerName),
      ...(input.recentMedia && input.recentMedia.length > 0 ? { recentMedia: input.recentMedia } : {}),
      ...(input.masterDirectives ? { masterDirectives: input.masterDirectives } : {}),
      // The worker can always reach its chat's COMPLETE archive (any date) with
      // whatsapp_search_history — the seed above is a window, not the memory.
      historySearch: true
    })
  }

  private async processGroup(
    groupJid: string,
    request: string,
    sender: string,
    evt: WaRuntimeMessage | undefined,
    engagement: 'mentioned' | 'ambient',
    opts: { ownerDesktop?: boolean } = {}
  ): Promise<void> {
    const wa = this.config.get().whatsapp
    // A gate drop means this turn produced no probe: mark skip explicitly.
    if (!wa.autoReply || this.paused.has(groupJid) || this.quarantined.has(groupJid)) {
      markProbeSkipped(
        this.probes.begin(groupJid, '', this.gateContext('group', evt?.fromMe ? 'owner' : 'contact', isJidAllowed(wa, groupJid), evt?.fromMe !== true)),
        !wa.autoReply ? 'autoreply_off' : this.paused.has(groupJid) ? 'paused' : 'quarantined'
      )
      this.withMaster('skip', (m) =>
        m.noteSkipped(groupJid, !wa.autoReply ? 'auto-reply off' : this.paused.has(groupJid) ? 'paused' : 'quarantined', request)
      )
      return
    }

    const now = Date.now()
    const recent = (this.replyTimes.get(groupJid) ?? []).filter((t) => now - t < RATE_WINDOW_MS)
    if (recent.length >= MAX_REPLIES_PER_WINDOW) {
      log.warn('whatsapp group reply rate cap hit; auto-holding', redactJid(groupJid))
      markProbeSkipped(
        this.probes.begin(groupJid, '', this.gateContext('group', evt?.fromMe ? 'owner' : 'contact', isJidAllowed(wa, groupJid), evt?.fromMe !== true)),
        'rate_capped'
      )
      this.setPaused(groupJid, true)
      this.replyTimes.delete(groupJid)
      void this.send(groupJid, "I'll step back for a moment — mention me again when you need me.").catch((err) =>
        swallow(err, 'whatsapp.rate_cap_send_failed', {}, 'warn')
      )
      return
    }
    recent.push(now)
    this.replyTimes.set(groupJid, recent)

    const subject = this.contactMap.get(groupJid)?.name ?? 'this group'
    const info = this.groupInfo(groupJid)
    const roster = info ? formatGroupRoster(info.subject, info.count, info.participants) : ''
    // Member cards carry the same scope-exact "who is this person to the owner"
    // the DM surface has — one bounded fenced line per member the owner has actually
    // learned something about. No additional privacy exposure: every field is
    // already in `this.identity.getProfile`/`listMemories` for this contact.
    const memberCards = info ? this.memberCardsBlock(info.participants) : ''
    // Same durable media-state restore as DMs (see process()).
    await this.hydrateMediaState(groupJid)
    const spokenReq = evt ? await this.transcribeInboundVoice(evt) : null
    const effectiveReq = spokenReq ? `[voice message, transcribed] ${spokenReq}` : request
    const clampedReq = effectiveReq.length > MAX_INBOUND_CHARS ? effectiveReq.slice(0, MAX_INBOUND_CHARS) : effectiveReq
    // The owner typing in the Codexa desktop composer has no WhatsApp event (his
    // send's echo is suppressed) — `ownerDesktop` carries that proof instead.
    const fromOwner = evt?.fromMe === true || opts.ownerDesktop === true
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
    const media = evt ? await this.prepareInboundMedia(evt, groupJid) : { attachment: null, attachments: [] as ChatAttachment[], note: '' }
    // Same recent-media grounding as DMs: the agent must SEE the room's photos,
    // videos and documents, not just their labels. Offline (no runtime) the
    // collector returns empty — the turn still runs on text history.
    const recentMedia = await this.collectRecentMedia(groupJid, evt?.id)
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
      // Groups carry the full thread too — no artificial cap: with a ~1M window
      // the agent should remember everything and respond from the whole room.
      depth: wa.groupContextDepth ?? 500,
      roster,
      ...(memberCards ? { memberCards } : {}),
      engagement,
      masterDirectives: this.workerDirectives(groupJid),
      ...(recentMedia.labels.length > 0 ? { recentMedia: recentMedia.labels } : {})
    })

    const { taskId } = await this.chat.start('whatsapp', prompt, {
      conversationId: groupJid,
      displayText: request,
      ...(media.attachments.concat(recentMedia.attachments).length > 0
        ? { attachments: media.attachments.concat(recentMedia.attachments) }
        : {})
    })
    this.withMaster('begin', (m) =>
      m.beginTurn(groupJid, {
        agentTaskId: taskId,
        inbound: `${turnSender.name}: ${effectiveReq}`,
        ...(evt?.timestamp ? { at: evt.timestamp } : {}),
        source: fromOwner ? 'owner' : 'contact'
      })
    )
    this.probes.begin(
      groupJid,
      taskId,
      this.gateContext(
        'group',
        fromOwner ? (engagement === 'mentioned' ? 'owner-instruction' : 'owner') : 'contact',
        isEmptyAllowlist(wa) ? false : isJidAllowed(wa, groupJid),
        !fromOwner
      )
    )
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
   *
   * The exact-text legacy match below is the LAST RESORT and LOW CONFIDENCE:
   * it runs ONLY when `origin` is absent (an origin-tagged row never reaches
   * it — `authorOf` decides those first), and it can misattribute whenever
   * the owner later types text identical to an old agent reply. It is kept
   * because pre-origin rows carry no other agent/owner signal; whether
   * origin-tagged rows dominate in practice cannot be verified from code
   * alone (it depends on how old the store is), so the fallback stays — but
   * clearly subordinate to origin.
   */
  private authorOfRow(m: WaStoreMessage, legacyAgent: ReadonlySet<string>): WaAuthor {
    const a = authorOf(m)
    if (a !== 'owner' || m.origin) return a
    const body = (m.content ?? '').trim()
    if (body === THINKING_TEXT) return 'agent'
    return body && legacyAgent.has(body) ? 'agent' : 'owner'
  }

  private legacyAgentCache = new Map<string, { at: number; texts: Set<string> }>()

  /**
   * Texts the agent sent in a chat before sends were origin-tagged.
   * LOW-CONFIDENCE, last-resort evidence only: consulted solely by
   * {@link authorOfRow} when a row has NO `origin`, and only as an exact-text
   * match. Origin-tagged rows always dominate — this set is never consulted
   * for them.
   */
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
    } catch (err) {
      swallow(err, 'whatsapp.legacy_agent_texts_failed')
    }
    if (this.legacyAgentCache.size >= MAX_STYLE_CACHE) this.legacyAgentCache.clear()
    this.legacyAgentCache.set(jid, { at: Date.now(), texts })
    return texts
  }

  /** Full sender JID of a stored row (the store keeps only the user part for
   *  live group messages). Resolution order: per-message live sighting (by
   *  message id) → contact map (phone, then LID) → boot-time live sightings
   *  → a single store probe (cached) → phone assumption (LOW-CONFIDENCE,
   *  never cached — see {@link resolveGroupSender}). */
  private senderJidOf(m: WaStoreMessage, chatJid: string): string {
    if (m.fromMe) return this.me?.jid ?? ''
    const known = this.recentSenders.get(m.id)
    if (known) return normalizeJid(known)
    return this.resolveGroupSender(chatJid, m.sender)
  }
  /**
   * Resolve a group message's bare sender user to the full JID. Authoritative
   * resolutions are cached in `groupSenderAliases` for the life of this process
   * so the turn path and restart rehydration agree; the low-confidence phone
   * guess at the end is NOT cached. Order is evidence-first: the contact map (a
   * contact EXISTING under that host is evidence, not an assumption) → the
   * boot-time live sightings → the store probe — and the phone JID is only
   * assumed when every one of those misses. The store probe is synchronous
   * and best-effort: it only runs once the store reader exists (it is null
   * before the first sync), so an early turn may still fall through to the
   * low-confidence phone guess until the reader opens.
   */
  private readonly groupSenderAliases = new Map<string, string>()
  private liveSightings: Map<string, string> | null = null
  private resolveGroupSender(chatJid: string, raw: string | undefined): string {
    const s = (raw ?? '').trim()
    if (!s) return isGroupJid(chatJid) ? '' : normalizeJid(chatJid)
    if (s.includes('@')) return normalizeJid(s)
    const cached = this.groupSenderAliases.get(s)
    if (cached) return cached
    const phone = `${s}@s.whatsapp.net`
    const lid = `${s}@lid`
    if (this.contactMap.has(phone)) return this.rememberGroupSender(s, phone)
    if (this.contactMap.has(lid)) return this.rememberGroupSender(s, lid)
    // Boot-time sighting map from the local table
    const sighting = this.liveSightings?.get(s)
    if (sighting) return this.rememberGroupSender(s, sighting)
    const probed = this.runtime?.messagesDbPath ? this.probeSenderJid(s) : undefined
    if (probed) return this.rememberGroupSender(s, probed)
    // LAST RESORT, LOW CONFIDENCE: no contact-map entry, no live sighting and
    // no store probe settled LID-vs-phone, so assume a phone JID — but do NOT
    // cache the guess. A cached guess would keep winning over a sighting or
    // probe that arrives later (e.g. once the store reader opens); returning
    // it uncached lets the next resolution re-try the evidence first and
    // correct the attribution.
    return phone
  }
  private rememberGroupSender(user: string, jid: string): string {
    this.groupSenderAliases.set(user, jid)
    return jid
  }
  /** One-off query of a full sender JID for a bare user, via the read-only store.
   *  Only reached when contactMap can't settle LID-vs-phone — keeps restarts cheap. */
  private probeSenderJid(user: string): string | undefined {
    try {
      const reader = this.reader
      if (!reader) return undefined
      const hits = reader.lookupSenderJidsByUser(user)
      // A user part resolves to at most one host in practice; take the first.
      const first = hits[0]
      const head = first?.split(':')[0]
      return head ? normalizeJid(head) : first
    } catch (err) {
      swallow(err, 'whatsapp.probe_sender_jid_failed')
      return undefined
    }
  }
  /** Display name for a row whose senderName column is unset — falls back to the
   *  contact registry / bare-user fallback. Used at write time and for legacy rows. */
  private storedSenderName(_chatJid: string, raw: string | undefined): string | undefined {
    if (!raw) return undefined
    if (raw.includes('@')) return this.senderName(normalizeJid(raw)) || undefined
    return this.senderName(`${raw}@s.whatsapp.net`) ?? this.senderName(`${raw}@lid`) ?? undefined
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
        const author: WaAuthor =
          m.authorKind === 'agent' || m.byAgent
            ? 'agent'
            : m.authorKind === 'owner'
              ? 'owner'
              : m.direction === 'inbound'
                ? 'contact'
                : 'owner'
        return {
          id: m.waId ?? `local-${i}`,
          timestamp: m.createdAt,
          content: speakerMatch ? (speakerMatch[2] ?? '') : m.text,
          mediaType: m.media ?? '',
          filename: m.mediaFilename,
          author,
          speaker: m.senderName || (speakerMatch ? (speakerMatch[1] ?? chatName) : chatName)
        }
      })
    } catch (err) {
      swallow(err, 'whatsapp.local_context_rows_failed')
      return []
    }
  }

  /** One-line "what we know about this person" from their own profile scope, so
   *  a participant is recognised in a group the same way as in their DM. */
  private knownAbout(personJid: string): string | undefined {
    if (!personJid || !this.identity) return undefined
    const scope = `whatsapp#${normalizeJid(personJid)}`
    const p = this.identity.getProfile(scope)
    const bits = [
      p?.name && `name ${p.name}`,
      p?.callThem && `call them ${p.callThem}`,
      p?.relation && `relation to ${this.ownerName()}: ${p.relation}`,
      p?.notes && `notes ${p.notes}`
    ].filter(Boolean)
    // Scoped book entries — newest first, capped at 3. This is the DM-side
    // equivalent of the group's member cards: "what the proxy knows about this
    // person, not what it infers." Bounded to 280 chars below so the brief
    // stays tight even for a contact with many facts recorded.
    let bookBullets: string[] = []
    try {
      const notes = this.identity.listMemories(scope) ?? []
      bookBullets = notes
        .filter((n) => (n.text ?? '').trim().length > 0)
        .slice()
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
        .slice(0, 3)
        .map((n) => `book ${(n.label ?? 'fact')}: ${(n.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)}`)
    } catch (err) {
      swallow(err, 'whatsapp.known_about_memories_failed')
      bookBullets = []
    }
    const all = [...bits, ...bookBullets]
    return all.length > 0 ? all.join(' · ').slice(0, 420) : undefined
  }
  /**
   * Bounded, fenced "who's in the room" cards for a group turn: one line per
   * member the owner knows something about (name + relation + one fact),
   * recency-ranked, admins first. No-op on DMs (single counterpart already
   * carries their own dossier). Returns '' when nothing survives the budget.
   */
  private memberCardsBlock(participants: ReadonlyArray<{ jid: string; name: string; admin?: boolean }>): string {
    if (!this.identity) return ''
    const rendered: RenderedMember[] = []
    for (const p of participants) {
      const memberJid = normalizeJid(p.jid)
      if (!memberJid) continue
      const profile = this.identity.getProfile(`whatsapp#${memberJid}`)
      // Scoped notes for THIS member ONLY — never global owner memories.
      const memberScope = `whatsapp#${memberJid}`
      const identitySvc = this.identity
      type MemberNote = ReturnType<typeof identitySvc.listMemories>[number]
      const notes: MemberNote[] = (() => {
        try {
          const withScoped = identitySvc as unknown as {
            listScopedMemories?: (scope: string) => MemberNote[]
          }
          if (typeof withScoped.listScopedMemories === 'function') {
            return withScoped.listScopedMemories(memberScope) ?? []
          }
          return (identitySvc.listMemories(memberScope) ?? []).filter(
            (m) => Boolean(m.scope && m.scope === memberScope)
          )
        } catch (err) {
          swallow(err, 'whatsapp.member_cards_memories_failed')
          return []
        }
      })()
      // Recency: use last-active if the contact registry has it (group-member),
      // else fall back to 0 (forces alphabetical tiebreak among unknowns).
      const contact = this.contactMap.get(memberJid)
      rendered.push({
        name: profile?.name?.trim() || p.name?.trim() || this.senderName(memberJid).trim() || memberJid,
        jid: memberJid,
        profile,
        notes: notes.map((n) => ({ id: n.id, text: n.text, label: n.label, scope: n.scope, createdAt: n.createdAt })),
        isAdmin: p.admin,
        lastSeen: contact?.lastActiveAt ?? 0
      })
    }
    const { text } = renderMemberCards({ ownerName: this.ownerName(), members: rendered })
    return text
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
   * Token-bounded selection: pick the candidate lines, then walk them
   * newest-first and keep only what fits a rough per-line budget, so the agent
   * opens the chat with the *conversation*, not a log dump. The transcript file
   * remains the byte-complete fallback (the prompt names it explicitly).
   *
   * Budget constants: each rendered line ~150 tokens after the 600-char clip —
   * the clip dominates, so this is stable across chat shapes. Overshooting is
   * cheaper than undershooting (a too-small seed reads as amnesia), but unbounded
   * was the actual bug, so we hold the sum of line-tokens under a fixed ceiling.
   */
  private selectBudgeted(
    rows: readonly WaContextMessage[],
    opts: { currentId?: string; lastSeen?: number; seedDepth: number; maxDelta: number }
  ): ReturnType<typeof selectContextLines> {
    return selectBudgetedContextLines(rows, opts, (text) => tokenService.countText(text))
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
    } catch (err) {
      swallow(err, 'whatsapp.inbound_style_samples_failed')
      return []
    }
  }

  /** Download + locally transcribe an inbound voice note (best-effort → text).
   *
   *  The audio file itself is ALSO copied into the chat's `media/` folder (same
   *  naming as every other inbound file) so the agent — and the owner — can
   *  still open the original bytes later via `transcribe_audio` even though the
   *  provider wire only carries the transcript. A failed copy never fails the
   *  transcription: text is the contract, the file is the backup. */
  private async transcribeInboundVoice(evt: WaRuntimeMessage): Promise<string | null> {
    if (!this.runtime || evt.mediaType !== 'audio' || !evt.id) return null
    // CAPTION-FIRST: a previous turn already transcribed this voice note (its
    // transcript is the asset caption) — return the stored text instead of
    // re-downloading and re-transcribing. Checked BEFORE the tombstone gate:
    // a stored caption means the media was already captured durably, so a
    // later CDN decline must not hide it.
    const stored = this.storedCaptionFor(evt.chatJid, evt.id)
    if (stored) return stored
    if (this.isMediaFailed(evt.chatJid, evt.id)) return null
    try {
      const path = await this.runtime.download(evt.id, evt.chatJid)
      if (!path) return null
      const buf = await readFile(path)
      if (!buf.length || buf.length > MAX_INBOUND_AUDIO_BYTES) return null
      // Persist the original audio next to every other inbound file BEFORE
      // transcribing — AWAITED, not fire-and-forget: the turn must not proceed
      // with a transcript whose bytes were never saved, or a crash between
      // transcription and the copy loses the note. A copy failure still never
      // loses the text (caught below); it only loses the backup.
      let savedPath = path
      if (this.deps.chatDir && evt.chatJid) {
        try {
          const jid = normalizeJid(evt.chatJid)
          const dir = join(this.chatFolder(jid), 'media')
          await mkdir(dir, { recursive: true })
          const safeId = (evt.id ?? 'note').replace(/[^\w-]/g, '_')
          // Same `<id>_<id>.ogg` name as before (existing on-disk voice files
          // already use it; fetchMedia finds it by the `<id>_` prefix).
          const target = join(dir, `${safeId}_${safeId}.ogg`)
          await copyFile(path, target)
          if (await stat(target).then((s) => s.size > 0, () => false)) savedPath = target
        } catch (err) {
          swallow(err, 'whatsapp.voice_backup_copy_failed')
        }
      }
      const text = await transcribe(buf.toString('base64'), DEFAULT_STT_MODEL)
      const trimmed = text?.trim() || null
      if (trimmed && this.deps.ingestion && evt.chatJid) {
        try {
          const jid = normalizeJid(evt.chatJid)
          const group = isGroupJid(jid)
          const safeId = (evt.id ?? 'note').replace(/[^\w-]/g, '_')
          const storageRef = savedPath
          const contentHash = hashMediaBytes(buf)
          this.deps.ingestion.registerAsset({
            assetId: `asset:wa:${jid}:${evt.id}`,
            filename: `voice-${safeId}.ogg`,
            mime: 'audio/ogg',
            sizeBytes: buf.length,
            contentHash,
            storageRef,
            workspace: 'whatsapp',
            ...(group ? { groupId: jid } : { contactId: jid }),
            capturedAt: Date.now(),
            extractionStatus: 'completed',
            embeddingStatus: 'pending',
            caption: trimmed.slice(0, 4000)
          })
        } catch (err) {
          swallow(err, 'whatsapp.voice_asset_register_failed')
        }
      }
      return trimmed
    } catch (err) {
      log.warn('inbound voice transcription failed', err)
      return null
    }
  }

  /**
   * A stored caption/transcript for a message, if `ukg_assets` already holds a
   * real one. Placeholder captions (`[photo preview available: …]`) are NOT
   * content and never count — returning one as a transcript would invent
   * speech nobody spoke. Used by the voice path (caption-first transcription)
   * and `fetchMedia` (caption-first extraction).
   */
  private storedCaptionFor(chatJid: string, messageId: string): string | undefined {
    const jid = normalizeJid(chatJid)
    const asset =
      this.deps.ingestion?.getAsset?.(`asset:wa:${jid}:${messageId}`) ??
      this.deps.ingestion?.getAssetByMessageId?.(messageId)
    const caption = typeof asset?.caption === 'string' ? asset.caption.trim() : ''
    if (!caption || caption.startsWith('[')) return undefined
    return caption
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
   * model can look at: the photo, a sticker, or still frames of a GIF/video (up
   * to three for a video: start / middle / end). Returns the attachments (if any)
   * plus a note naming the file and next steps. `attachment` is the first frame,
   * kept so existing single-image callers keep working.
   */
  private async prepareInboundMedia(
    evt: WaRuntimeMessage,
    chatJid: string
  ): Promise<{ attachment: ChatAttachment | null; attachments: ChatAttachment[]; note: string }> {
    const kind = (evt.mediaType || '').toLowerCase()
    if (!kind || !evt.id) return { attachment: null, attachments: [], note: '' }
    // JOIN the arrival prefetch (see prefetchArrivalMedia): if the prefetch is
    // still downloading, the turn WAITS for its durable save instead of
    // starting a second download — the triggering media is saved into the chat
    // folder and registered in ukg_assets before the turn proceeds. Awaiting
    // here costs nothing when the prefetch already finished (fetchMedia then
    // serves the stored copy without re-downloading).
    const prefetch = this.mediaPrefetch.get(this.mediaPrefetchKey(chatJid, evt.id))
    if (prefetch) await prefetch.catch((err) => swallow(err, 'whatsapp.prefetch_join_failed'))
    const who = evt.fromMe ? this.ownerName() : 'they'
    const label = `${who} sent ${mediaArticle(kind)}${evt.filename && kind === 'document' ? ` "${evt.filename}"` : ''}`
    const fetchHint = `fetch it with whatsapp_get_media (message_id "${evt.id}") if you need it`
    // Everything arrives prefetched (see onInbound/onGroupMessage) and is saved
    // into the chat folder by fetchMedia. What can ride the wire depends on what
    // the attachment gateway accepts:
    //   • images / stickers / GIF stills / video still frames (up to 3) → vision attachments
    //   • forwardable documents (PDF, text, JSON) → inline file bytes
    //   • audio + raw video + other binaries → NEVER attached. `prepareChatAttachments`
    //     REJECTS audio/* and video/*, so attaching them threw an AttachmentInputError
    //     that failed the WHOLE inbound turn (the "voice note breaks the reply" report).
    //     They are still saved in the chat folder and named in the note, so the agent
    //     opens them with read_file / read_document / transcribe_audio.
    const eager = kind === 'image' || kind === 'sticker' || kind === 'gif' || kind === 'video' || kind === 'audio' || kind === 'document'
    if (!eager) {
      return { attachment: null, attachments: [], note: `[${label} · id ${evt.id} — ${fetchHint}]` }
    }
    try {
      const got = await this.fetchMedia(chatJid, evt.id, { kind, filename: evt.filename })
      if (!got) return { attachment: null, attachments: [], note: `[${label} · id ${evt.id} — download failed; ${fetchHint}]` }
      const saved = got.relPath ? ` — saved in this chat's folder as ${got.relPath}` : ''
      if (got.preview) {
        // Every frame `fetchMedia` extracted, labelled in order — for a video
        // that is start / middle / end; a single frame (photo, sticker, GIF,
        // or a video whose length could not be read) rides as one attachment
        // exactly as before. `attachment` stays the first frame for callers
        // that only understand one image.
        const frames =
          got.previews && got.previews.length > 0
            ? got.previews
            : [{ preview: got.preview, previewMime: got.previewMime ?? 'image/png', label: 'still frame' }]
        const attachments: ChatAttachment[] = frames.map((f) => ({
          name: frames.length > 1 ? `${got.name} (${f.label})` : got.name,
          mime: f.previewMime ?? 'image/png',
          kind: 'image',
          dataUrl: f.preview
        }))
        const what =
          kind === 'gif'
            ? 'a still frame of the GIF is attached'
            : kind === 'sticker'
              ? 'the sticker is attached'
              : kind === 'video'
                ? attachments.length > 1
                  ? `${attachments.length} still frames of the video are attached, in order from the start to the end of the video (full video saved alongside)`
                  : 'a still frame of the video is attached (full video saved alongside)'
                : 'it is attached'
        return {
          attachment: attachments[0] ?? null,
          attachments,
          note: `[${label}${saved}; ${what} — LOOK at ${attachments.length > 1 ? 'them' : 'it'} before replying, never guess what ${attachments.length > 1 ? 'they show' : 'it shows'}]`
        }
      }
      const excerpt = got.extractedText ? `\nExtracted content from "${got.name}":\n${got.extractedText.slice(0, 2000)}` : ''
      if (kind === 'document' && got.size > 0 && got.size <= MAX_INBOUND_MEDIA_BYTES && got.path) {
        const mime = guessMime(got.name, false)
        if (isForwardableWhatsAppDoc(mime, got.name)) {
          const buf = await readFile(got.path).catch((err) => {
            swallow(err, 'whatsapp.read_doc_attachment_failed')
            return null
          })
          if (buf) {
            const docAttachment: ChatAttachment = {
              name: got.name,
              mime,
              kind: 'file',
              dataUrl: `data:${mime};base64,${buf.toString('base64')}`
            }
            return {
              attachment: docAttachment,
              attachments: [docAttachment],
              note: `[${label}${saved}; its content is attached — read it before replying]${excerpt}`
            }
          }
        }
      }
      const what = kind === 'audio' ? 'its audio was received (listen via transcribe_audio on the saved file if needed)' : kind === 'video' ? 'the full video was received and saved' : 'its content was received and saved'
      const where = got.relPath ?? (got.path ? basename(got.path) : got.name)
      return { attachment: null, attachments: [], note: `[${label}${saved} as ${where}; ${what} — inspect with read_document/read_file or transcribe_audio]${excerpt}` }
    } catch (err) {
      log.warn('inbound media preparation failed', err)
      return { attachment: null, attachments: [], note: `[${label} · id ${evt.id} — ${fetchHint}]` }
    }
  }

  isMediaFailed(chatJid: string, messageId: string): boolean {
    if (this.runtime) {
      return this.runtime.isMediaFailed(chatJid, messageId)
    }
    return WhatsAppMcpRuntime.isMediaFailed(chatJid, messageId)
  }

  markMediaFailed(chatJid: string, messageId: string, reason?: string, transient = false): void {
    if (this.runtime) {
      this.runtime.markMediaFailed(chatJid, messageId, reason, transient)
    } else {
      WhatsAppMcpRuntime.markMediaFailed(chatJid, messageId, reason, transient)
    }
  }

  unmarkMediaFailed(chatJid: string, messageId: string): void {
    if (this.runtime) {
      this.runtime.unmarkMediaFailed(chatJid, messageId)
    } else {
      WhatsAppMcpRuntime.unmarkMediaFailed(chatJid, messageId)
    }
  }

  /**
   * Vision preview for one stored media file, cached in-process per
   * (file, mtime, size): an unchanged file is never re-read + re-base64'd, and
   * a video/GIF/sticker still frame is never re-extracted (see
   * `getCachedStillFrame`, which reuses `<input>.still.png` when the source is
   * unchanged). The cache key carries the file's mtime + size, so a replaced
   * file misses the cache instead of serving stale bytes; entries are evicted
   * oldest-first past {@link MAX_PREVIEW_CACHE}.
   */
  private async buildPreview(
    filePath: string,
    name: string,
    kind: string
  ): Promise<{ preview?: string; previewMime?: string }> {
    const st = await stat(filePath).catch((err) => {
      swallow(err, 'whatsapp.preview_stat_failed')
      return null
    })
    if (!st || st.size <= 0 || st.size > MAX_INBOUND_MEDIA_BYTES) return {}
    const cacheKey = `${filePath}|${st.size}|${st.mtimeMs}`
    const hit = this.previewCache.get(cacheKey)
    if (hit) return { preview: hit.preview, ...(hit.previewMime ? { previewMime: hit.previewMime } : {}) }
    let out: { preview?: string; previewMime?: string } = {}
    if (kind === 'image') {
      const mime = guessMime(name, true)
      const buf = await readFile(filePath).catch((err) => {
        swallow(err, 'whatsapp.preview_read_image_failed')
        return null
      })
      if (buf) out = { preview: `data:${mime};base64,${buf.toString('base64')}`, previewMime: mime }
    } else if (kind === 'sticker' || kind === 'gif' || kind === 'video') {
      const still = await getCachedStillFrame(filePath)
      if (still) {
        out = { preview: `data:image/png;base64,${still.toString('base64')}`, previewMime: 'image/png' }
      } else if (kind === 'sticker') {
        const buf = await readFile(filePath).catch((err) => {
          swallow(err, 'whatsapp.preview_read_sticker_failed')
          return null
        })
        if (buf) out = { preview: `data:image/webp;base64,${buf.toString('base64')}`, previewMime: 'image/webp' }
      }
    }
    if (out.preview) {
      this.previewCache.set(cacheKey, { preview: out.preview, ...(out.previewMime ? { previewMime: out.previewMime } : {}) })
      while (this.previewCache.size > MAX_PREVIEW_CACHE) {
        const oldest = this.previewCache.keys().next().value
        if (oldest === undefined) break
        this.previewCache.delete(oldest)
      }
    }
    return out
  }

  /**
   * Vision previews for one stored media file — the PLURAL of {@link buildPreview}:
   * a video yields up to three still frames (start / middle / end, via
   * `getCachedStillFrames`), everything else yields the same single preview
   * `buildPreview` returns. Each frame carries a label (`frame 1 of 3`, …) so the
   * agent — and the turn note — can tell them apart. Per-frame cache entries
   * share the {@link MAX_PREVIEW_CACHE} budget with single previews. Callers
   * that only understand one image keep using `buildPreview` / `preview`.
   */
  private async buildPreviews(
    filePath: string,
    name: string,
    kind: string
  ): Promise<Array<{ preview: string; previewMime: string; label: string }>> {
    if (kind === 'video') {
      const st = await stat(filePath).catch((err) => {
        swallow(err, 'whatsapp.video_preview_stat_failed')
        return null
      })
      if (!st || st.size <= 0 || st.size > MAX_INBOUND_MEDIA_BYTES) return []
      const frames = await getCachedStillFrames(filePath)
      const out: Array<{ preview: string; previewMime: string; label: string }> = []
      for (let i = 0; i < frames.length; i++) {
        const buf = frames[i]
        if (!buf) continue
        const label = frames.length > 1 ? `frame ${i + 1} of ${frames.length}` : 'still frame'
        const key = `${filePath}|${st.size}|${st.mtimeMs}|frame-${i + 1}`
        const hit = this.previewCache.get(key)
        if (hit?.preview) {
          out.push({ preview: hit.preview, previewMime: hit.previewMime ?? 'image/png', label })
          continue
        }
        const entry = { preview: `data:image/png;base64,${buf.toString('base64')}`, previewMime: 'image/png', label }
        this.previewCache.set(key, { preview: entry.preview, previewMime: entry.previewMime })
        while (this.previewCache.size > MAX_PREVIEW_CACHE) {
          const oldest = this.previewCache.keys().next().value
          if (oldest === undefined) break
          this.previewCache.delete(oldest)
        }
        out.push(entry)
      }
      return out
    }
    const single = await this.buildPreview(filePath, name, kind)
    if (!single.preview) return []
    return [
      {
        preview: single.preview,
        previewMime: single.previewMime ?? 'image/png',
        label: kind === 'gif' ? 'still frame of the GIF' : kind === 'sticker' ? 'sticker' : 'photo'
      }
    ]
  }

  // ── durable per-chat media state (Item 2 (d)) ─────────────────────────────
  //
  // `deliveredMediaIds` + `lastSeen` used to live only in memory Maps, so a
  // restart re-attached recent media and re-seeded history the session already
  // held. They are now persisted per JID in the chat's own folder as
  // `media-state.json` — no schema migration: the chat folder is already the
  // durable per-chat record (transcripts + media live there), and a JSON file
  // beside them needs no new store, no new table, and no interface change.
  // Hydration is lazy (once per JID per run, on first use) because the bridge
  // cannot enumerate chat folders at boot — `chatDir` is a function, not a
  // directory listing. Gated on `deps.chatDir`: without workspace folders
  // there is nowhere durable to write (tests without a chatDir keep the old
  // in-memory behaviour).

  private mediaStatePath(jid: string): string {
    return join(this.chatFolder(normalizeJid(jid)), MEDIA_STATE_FILE)
  }

  /** Load a chat's durable media state into the in-memory maps (once per run). */
  async hydrateMediaState(jid: string): Promise<void> {
    if (!this.deps.chatDir) return
    const key = normalizeJid(jid)
    if (!key || this.mediaStateLoaded.has(key)) return
    this.mediaStateLoaded.add(key)
    try {
      const raw = await readFile(this.mediaStatePath(key), 'utf8')
      const parsed = parseMediaStatePayload(raw)
      if (!parsed) return
      if (parsed.lastSeen !== undefined) this.lastSeen.set(key, parsed.lastSeen)
      if (parsed.deliveredMediaIds.length > 0) this.deliveredMediaIds.set(key, new Set(parsed.deliveredMediaIds))
    } catch (err) {
      swallow(err, 'whatsapp.hydrate_media_state_missing')
    }
  }

  /** Write a chat's durable media state (serialized per JID; best-effort). */
  persistMediaState(jid: string): Promise<void> {
    if (!this.deps.chatDir) return Promise.resolve()
    const key = normalizeJid(jid)
    if (!key) return Promise.resolve()
    const prev = this.mediaStateWrites.get(key) ?? Promise.resolve()
    const next = prev
      .then(async () => {
        const lastSeen = this.lastSeen.get(key)
        const delivered = [...(this.deliveredMediaIds.get(key) ?? [])].slice(-100)
        if (lastSeen === undefined && delivered.length === 0) return
        await mkdir(this.chatFolder(key), { recursive: true })
        await writeFile(
          this.mediaStatePath(key),
          JSON.stringify({ version: 1, ...(lastSeen !== undefined ? { lastSeen } : {}), deliveredMediaIds: delivered }, null, 2),
          'utf8'
        )
      })
      .catch((err) => swallow(err, 'whatsapp.persist_media_state_write_failed'))
    this.mediaStateWrites.set(key, next)
    return next
  }

  // ── arrival prefetch + durable pending state (Item 2 (a)) ─────────────────
  //
  // The arrival prefetch used to be fire-and-forget (`void fetchMedia(…)`):
  // a crash/restart after arrival — or a turn gated before prepareInboundMedia
  // (paused / not allowlisted / quarantined) — lost the media even though the
  // CDN keys were fresh when it arrived. The prefetch is now TRACKED: the
  // turn's prepareInboundMedia JOINS the in-flight prefetch and awaits its
  // durable save, and a `media/<id>.pending.json` marker records the intent
  // durably. A marker is cleared on success or on a DEFINITIVE decline (the
  // tombstone is then the record); a transient failure LEAVES the marker, and
  // the next media sweep retries it (see resumePendingMedia).

  private mediaPrefetchKey(jid: string, messageId: string): string {
    return `${normalizeJid(jid)}|${messageId}`
  }

  private mediaPendingPath(jid: string, messageId: string): string {
    const safeId = messageId.replace(/[^\w-]/g, '_')
    return join(this.chatFolder(normalizeJid(jid)), 'media', `${safeId}.pending.json`)
  }

  /** Tracked arrival prefetch: download + save durably, with a pending marker
   *  that survives a crash. At most one prefetch runs per message; later
   *  arrivals for the same message join the in-flight one. */
  private prefetchArrivalMedia(jid: string, messageId: string, kind: string, filename: string): void {
    if (!messageId || !this.runtime) return
    const key = this.mediaPrefetchKey(jid, messageId)
    if (this.mediaPrefetch.has(key)) return
    const run = (async (): Promise<void> => {
      if (this.deps.chatDir) {
        try {
          const dir = join(this.chatFolder(normalizeJid(jid)), 'media')
          await mkdir(dir, { recursive: true })
          await writeFile(
            this.mediaPendingPath(jid, messageId),
            JSON.stringify({ jid: normalizeJid(jid), messageId, kind, filename, startedAt: Date.now() }, null, 2),
            'utf8'
          )
        } catch (err) {
          swallow(err, 'whatsapp.pending_marker_write_failed')
        }
      }
      try {
        const got = await this.fetchMedia(jid, messageId, { kind, filename })
        if (got) {
          await unlink(this.mediaPendingPath(jid, messageId)).catch((err) =>
            swallow(err, 'whatsapp.pending_marker_unlink_failed')
          )
        } else if (this.isMediaFailed(jid, messageId)) {
          // Definitive decline ⇒ the tombstone is the durable record; a
          // transient failure leaves the marker so the next sweep retries.
          const known = WhatsAppMcpRuntime.getFailedMedia(jid, messageId)
          if (known && !known.transient) {
            await unlink(this.mediaPendingPath(jid, messageId)).catch((err) =>
              swallow(err, 'whatsapp.pending_marker_unlink_failed')
            )
          }
        }
      } catch (err) {
        log.warn('arrival media prefetch failed', redactJid(jid), err)
      }
    })()
    this.mediaPrefetch.set(key, run)
    void run
      .catch((err) => swallow(err, 'whatsapp.prefetch_run_failed'))
      .finally(() => {
        if (this.mediaPrefetch.get(key) === run) this.mediaPrefetch.delete(key)
      })
  }

  /**
   * Retry every pending arrival marker in one chat (bounded). Called from the
   * periodic media sweep, which already visits recent chats while connected —
   * a marker left by a crash or a transient failure is completed there instead
   * of needing a separate boot scan the bridge cannot enumerate (see
   * hydrateMediaState). A marker whose media is now tombstoned definitively
   * is cleared without a download.
   */
  private async resumePendingMedia(jid: string): Promise<void> {
    if (!this.deps.chatDir) return
    const dir = join(this.chatFolder(normalizeJid(jid)), 'media')
    let entries: string[]
    try {
      entries = (await readdir(dir)).filter((e) => e.endsWith('.pending.json'))
    } catch (err) {
      swallow(err, 'whatsapp.resume_pending_readdir_failed')
      return
    }
    for (const entry of entries.slice(0, 10)) {
      try {
        const raw = await readFile(join(dir, entry), 'utf8')
        const pending = parsePendingMediaPayload(raw)
        if (!pending) continue
        const got = await this.fetchMedia(jid, pending.messageId, {
          ...(pending.kind ? { kind: pending.kind } : {}),
          ...(pending.filename ? { filename: pending.filename } : {})
        })
        if (got) {
          await unlink(join(dir, entry)).catch((err) => swallow(err, 'whatsapp.pending_entry_unlink_failed'))
        } else {
          // Definitively tombstoned since the marker was written: the
          // tombstone is the record now, so clear the marker without
          // retrying it on every sweep. Transient failures keep it.
          const known = WhatsAppMcpRuntime.getFailedMedia(jid, pending.messageId)
          if (known && !known.transient) {
            await unlink(join(dir, entry)).catch((err) => swallow(err, 'whatsapp.pending_entry_unlink_failed'))
          }
        }
      } catch (err) {
        swallow(err, 'whatsapp.pending_entry_resume_failed')
      }
    }
  }

  /**
   * Record an AGENT-SUPPLIED description of a WhatsApp attachment (Item 2 (g)).
   * Persists it as the asset caption in `ukg_assets` and as a
   * `media_description` memory scoped to `whatsapp#<jid>` — see
   * `mediaDescription.ts` for the contract and the (deliberately unwired)
   * hook point. Never invents a description: callers pass text the agent
   * actually produced.
   */
  recordMediaDescription(
    jid: string,
    messageId: string,
    description: string
  ): { ok: boolean; reason?: string; wroteAsset: boolean; wroteNote: boolean } {
    return recordMediaDescription(
      { ingestion: this.deps.ingestion ?? null, identity: this.deps.identity ?? null },
      { jid: normalizeJid(jid), messageId, description, isGroup: isGroupJid(normalizeJid(jid)) }
    )
  }

  /**
   * Download one message's media, copy it into the chat's folder (when this
   * bridge owns workspace folders) and build a vision preview for images,
   * stickers and GIF/video frames. Backs both inbound preparation and the
   * `whatsapp_get_media` tool.
   */
  /** Extract text from PDF, DOCX, or UTF-8 text documents so multimedia data is durably indexed in ukg_assets. */
  private async extractMediaText(filePath: string, fileName: string, kind: string): Promise<string | undefined> {
    if (kind !== 'document' && !/\.(pdf|docx|txt|md|csv|json|xml|ya?ml|log|tsv)$/i.test(fileName)) return undefined
    try {
      const ext = (fileName.split('.').pop() ?? '').toLowerCase()
      const buf = await readFile(filePath)
      if (!buf.length || buf.length > MAX_INBOUND_MEDIA_BYTES) return undefined
      if (ext === 'pdf') {
        const { PDFParse } = await import('pdf-parse')
        const parser = new PDFParse({ data: buf })
        try {
          const res = await parser.getText()
          return res?.text?.trim() ? res.text.trim().slice(0, 8000) : undefined
        } finally {
          await parser.destroy?.().catch((err) => swallow(err, 'whatsapp.pdf_destroy_failed'))
        }
      }
      if (ext === 'docx') {
        const mammoth = await import('mammoth')
        const res = await mammoth.extractRawText({ buffer: buf })
        return res?.value?.trim() ? res.value.trim().slice(0, 8000) : undefined
      }
      if (['txt', 'md', 'csv', 'json', 'xml', 'yaml', 'yml', 'log', 'tsv'].includes(ext)) {
        const str = buf.toString('utf8')
        if (!str.includes('\0') && str.trim()) return str.trim().slice(0, 8000)
      }
    } catch (err) {
      swallow(err, 'whatsapp.extract_media_text_failed')
    }
    return undefined
  }

  async fetchMedia(
    chatJid: string,
    messageId: string,
    hint: { kind?: string; filename?: string; force?: boolean; chatScoped?: boolean } = {}
  ): Promise<{
    path: string
    relPath?: string
    name: string
    kind: string
    size: number
    preview?: string
    previewMime?: string
    /** Every vision preview, in order — for a video up to three labelled still frames. `preview` is `previews[0]`. */
    previews?: Array<{ preview: string; previewMime: string; label: string }>
    extractedText?: string
  } | null> {
    if (!messageId) return null
    const jid = normalizeJid(chatJid)
    // Restore durable per-chat media state first (once per JID per run): the
    // delivered/lastSeen record must be in memory before any media decision
    // below consults it.
    await this.hydrateMediaState(jid)
    const row = this.reader?.getMessage(jid, messageId) ?? null
    const dbAsset =
      this.deps.ingestion?.getAsset?.(`asset:wa:${jid}:${messageId}`) ??
      (hint.chatScoped ? undefined : this.deps.ingestion?.getAssetByMessageId?.(messageId))
    if (hint.chatScoped && !row && !dbAsset) return null
    const kind = (hint.kind || row?.mediaType || (typeof dbAsset?.mime === 'string' ? kindFromMime(dbAsset.mime) : '') || '').toLowerCase()
    const safeMsgId = messageId.replace(/[^\w-]/g, '_')
    const prefix = `${safeMsgId}_`

    // 1. Check if already downloaded and maintained in this chat's folder (or alias LID/phone folder)
    if (this.deps.chatDir) {
      const candidateJids = [jid]
      const contact = this.contactMap.get(jid) || [...this.contactMap.values()].find((c) => c.lid === jid || c.jid === jid)
      if (contact?.lid && normalizeJid(contact.lid) !== jid) candidateJids.push(normalizeJid(contact.lid))
      if (contact?.jid && normalizeJid(contact.jid) !== jid) candidateJids.push(normalizeJid(contact.jid))

      for (const candJid of candidateJids) {
        const dir = join(this.chatFolder(candJid), 'media')
        try {
          const entries = await readdir(dir).catch((err) => {
            swallow(err, 'whatsapp.media_readdir_failed')
            return [] as string[]
          })
          const existing = entries.find((e) => e.startsWith(prefix))
          if (existing) {
            const target = join(dir, existing)
            const st = await stat(target).catch((err) => {
              swallow(err, 'whatsapp.media_stat_failed')
              return null
            })
            if (st && st.size > 0) {
              const name = existing.slice(prefix.length) || hint.filename || row?.filename || existing
              const path = target
              const relPath = `media/${existing}`
              const size = st.size
              const previews = await this.buildPreviews(path, name, kind)
              const preview = previews[0]?.preview
              const previewMime = previews[0]?.previewMime
              const extractedText = this.storedCaptionFor(jid, messageId) || (await this.extractMediaText(path, name, kind))
              const result = {
                path,
                relPath,
                name,
                kind,
                size,
                ...(preview ? { preview, previewMime } : {}),
                ...(previews.length > 0 ? { previews } : {}),
                ...(extractedText ? { extractedText } : {})
              }
              // STORED COPY IS THE SOURCE OF TRUTH — but a copy with no asset
              // row is invisible to the knowledge layer, so register it now
              // (awaited: the turn must not proceed with an unregistered
              // triggering file). Re-registering an existing row is an upsert.
              if (!dbAsset) {
                try {
                  await this.registerMediaAsset(jid, messageId, result)
                } catch (err) {
                  swallow(err, 'whatsapp.register_cached_media_asset_failed')
                }
              }
              return result
            }
          }
        } catch (err) {
          swallow(err, 'whatsapp.candidate_media_dir_failed')
        }
      }
    }

    // 2. Check durable ukg_assets storage_ref on disk before hitting live transport.
    //    The stored copy is the source of truth afterwards: once it exists, no
    //    re-download from the CDN ever happens on this path.
    if (dbAsset) {
      const storageRef = typeof dbAsset.storage_ref === 'string' ? dbAsset.storage_ref : ''
      if (storageRef && !storageRef.startsWith('inline:')) {
        const st = await stat(storageRef).catch((err) => {
          swallow(err, 'whatsapp.storage_ref_stat_failed')
          return null
        })
        if (st && st.size > 0) {
          const name = String(dbAsset.filename || hint.filename || row?.filename || basename(storageRef))
          let path = storageRef
          let relPath: string | undefined
          if (this.deps.chatDir) {
            // Mirror the stored copy into the chat folder so the agent's file
            // tools can read it; the ukg_assets row stays the source of truth.
            try {
              const dir = join(this.chatFolder(jid), 'media')
              await mkdir(dir, { recursive: true })
              const target = join(dir, `${safeMsgId}_${name.replace(/[^\w.-]/g, '_')}`)
              const existing = await stat(target).catch((err) => {
                swallow(err, 'whatsapp.mirror_stat_failed')
                return null
              })
              if (!existing || existing.size !== st.size) await copyFile(storageRef, target)
              if (await stat(target).then((s) => s.size > 0, () => false)) {
                path = target
                relPath = `media/${basename(target)}`
              }
            } catch (err) {
              swallow(err, 'whatsapp.mirror_media_copy_failed')
            }
          }
          const previews = await this.buildPreviews(path, name, kind)
          const preview = previews[0]?.preview
          const previewMime = previews[0]?.previewMime
          const extractedText = this.storedCaptionFor(jid, messageId) || (await this.extractMediaText(path, name, kind))
          return {
            path,
            ...(relPath ? { relPath } : {}),
            name,
            kind: kind || 'document',
            size: st.size,
            ...(preview ? { preview, previewMime } : {}),
            ...(previews.length > 0 ? { previews } : {}),
            ...(extractedText ? { extractedText } : {})
          }
        }
      }
    }

    const forceFetch = Boolean(hint.force || hint.chatScoped)
    if (!forceFetch && this.isMediaFailed(jid, messageId)) {
      return null
    }

    const src = this.runtime ? await this.runtime.download(messageId, jid, forceFetch) : null
    if (!src) {
      // 3. Fallback to extracted text/caption stored in ukg_assets even if CDN expired or offline
      const fallbackCaption = this.storedCaptionFor(jid, messageId)
      if (dbAsset && fallbackCaption) {
        return {
          path: typeof dbAsset.storage_ref === 'string' ? dbAsset.storage_ref : '',
          name: String(dbAsset.filename || hint.filename || row?.filename || messageId),
          kind: kind || 'document',
          size: Number(dbAsset.size_bytes || 0),
          extractedText: fallbackCaption
        }
      }
      return null
    }
    const name = basename(hint.filename || row?.filename || src)
    let path = src
    let relPath: string | undefined
    if (this.deps.chatDir) {
      const dir = join(this.chatFolder(jid), 'media')
      await mkdir(dir, { recursive: true })
      const target = join(dir, `${safeMsgId}_${name.replace(/[^\w.-]/g, '_')}`)
      await copyFile(src, target).catch((err) => swallow(err, 'whatsapp.downloaded_media_copy_failed'))
      if (await stat(target).then((s) => s.size > 0, () => false)) {
        path = target
        relPath = `media/${basename(target)}`
      }
    }
    const size = await stat(path).then((s) => s.size, () => 0)
    const previews = await this.buildPreviews(path, name, kind)
    const preview = previews[0]?.preview
    const previewMime = previews[0]?.previewMime
    const extractedText = await this.extractMediaText(path, name, kind)
    const result = {
      path,
      ...(relPath ? { relPath } : {}),
      name,
      kind,
      size,
      ...(preview ? { preview, previewMime } : {}),
      ...(previews.length > 0 ? { previews } : {}),
      ...(extractedText ? { extractedText } : {})
    }
    try {
      await this.registerMediaAsset(chatJid, messageId, result)
    } catch (err) {
      swallow(err, 'whatsapp.register_downloaded_media_asset_failed')
    }
    try {
      const summary = extractedText ? ` — excerpt: "${extractedText.slice(0, 180).replace(/\s+/g, ' ')}"` : ''
      this.deps.identity?.addMemory(
        `Received ${kind || 'media'}: "${result.name}" (saved in media/${basename(result.path)}) [id=${messageId}]${summary}`,
        { scope: `whatsapp#${jid}`, label: 'shared_media' }
      )
    } catch (err) {
      swallow(err, 'whatsapp.add_media_memory_failed')
    }
    return result
  }

  private async registerMediaAsset(
    chatJid: string,
    messageId: string,
    got: { path: string; relPath?: string; name: string; kind: string; size: number; preview?: string; previewMime?: string; extractedText?: string }
  ): Promise<void> {
    const ingestion = this.deps.ingestion
    if (!ingestion) return
    const jid = normalizeJid(chatJid)
    if (!jid || isBroadcastJid(jid)) return
    const group = isGroupJid(jid)
    const mime = guessMediaMime(got.name, mapMediaKind(got.kind))
    let contentHash = ''
    try {
      const buf = await readFile(got.path)
      // FULL-file hash (see hashMediaBytes): inbound files are capped at
      // 16 MiB, so hashing whole is cheap — and unlike the old 1 MiB head
      // sample it cannot alias two files that share a prefix.
      contentHash = hashMediaBytes(buf)
    } catch (err) {
      log.warn('media asset hash failed; skipping asset registration', redactJid(jid), err)
      return
    }
    const caption = got.extractedText
      ? got.extractedText.slice(0, 8000)
      : got.previewMime
        ? `[${got.kind} preview available: ${got.name}]`
        : undefined
    ingestion.registerAsset({
      assetId: `asset:wa:${jid}:${messageId}`,
      filename: got.name,
      mime,
      sizeBytes: got.size,
      contentHash,
      storageRef: got.path,
      workspace: 'whatsapp',
      ...(group ? { groupId: jid } : { contactId: jid }),
      capturedAt: Date.now(),
      extractionStatus: got.extractedText || got.previewMime ? 'completed' : 'pending',
      embeddingStatus: 'pending',
      ...(caption ? { caption } : {}),
    })
    if (got.extractedText) {
      try {
        ingestion.ingest({
          eventId: `wa:doc:${jid}:${messageId}`,
          workspace: 'whatsapp',
          conversationId: jid,
          sourceChannel: 'whatsapp',
          sourceType: 'document',
          ...(group ? { groupId: jid } : { contactId: jid }),
          contentFormat: 'text',
          content: `WhatsApp Document "${got.name}" [id=${messageId}]:\n\n${got.extractedText}`,
          contentRef: got.path,
          timestamp: Date.now()
        })
      } catch (err) {
        swallow(err, 'whatsapp.ingest_media_document_failed')
      }
    }
  }

  /**
   * Recent media already saved for this chat: the newest media-bearing messages
   * (photos, stickers, GIF/video, voice notes, forwardable documents) BEFORE the
   * triggering message, so the agent SEES/HEARS the conversation instead of
   * answering blind from `[photo]` labels. Scans the last 30 store rows for
   * media ids, downloads the newest few not already attached this turn, and
   * returns labelled lines for the envelope plus binary attachments for the
   * model (vision previews where possible, real file bytes otherwise).
   * Bounded (3 files, 16MB each) and best-effort — a failure yields no
   * media, never a failed turn.
   */
  private async collectRecentMedia(
    chatJid: string,
    excludeId?: string
  ): Promise<{ labels: Array<{ id: string; label: string }>; attachments: ChatAttachment[] }> {
    const empty = { labels: [], attachments: [] } as {
      labels: Array<{ id: string; label: string }>
      attachments: ChatAttachment[]
    }
    try {
      const chatKey = normalizeJid(chatJid) || chatJid
      if (excludeId) this.recordDeliveredMedia(chatKey, excludeId)
      const delivered = this.deliveredMediaIds.get(chatKey)
      const rows = this.readStoreMessages(chatJid, 30) ?? []
      const seen = new Set<string>()
      const ids: string[] = []
      for (let i = rows.length - 1; i >= 0; i--) {
        const m = rows[i]
        if (!m || !m.id || m.id === excludeId || seen.has(m.id) || delivered?.has(m.id)) continue
        if (!m.mediaType) continue
        // The external (contact-facing) surface must never carry the OWNER's own
        // phone-typed media back in as "recent media in this chat" — that would
        // tell the agent the counterparty sent something the owner sent (the
        // 2026-11-08 failure: Om's baby-clothes photo was reattached as the
        // contact's contribution and answered with invented baby-shopping advice).
        // Owner-typed media may still travel through `prepareInboundMedia` for
        // the triggering turn itself; it may not be swept in as grounding.
        if (m.fromMe && m.origin !== 'agent') continue
        seen.add(m.id)
        ids.push(m.id)
        if (ids.length >= 3) break
      }
      if (ids.length === 0) return empty
      const labels: Array<{ id: string; label: string }> = []
      const attachments: ChatAttachment[] = []
      for (const id of ids) {
        try {
          const got = await this.fetchMedia(chatJid, id)
          if (!got) continue
          const k = (got.kind || '').toLowerCase()
          if (got.preview) {
            this.recordDeliveredMedia(chatKey, id)
            labels.push({ id, label: `${got.name} [id=${id}] — attached below, LOOK at it` })
            attachments.push({ name: got.name, mime: got.previewMime ?? 'image/png', kind: 'image', dataUrl: got.preview })
            continue
          }
          if (k === 'document' && got.size > 0 && got.size <= MAX_INBOUND_MEDIA_BYTES) {
            try {
              const mime = guessMime(got.name, false)
              if (isForwardableWhatsAppDoc(mime, got.name)) {
                const buf = await readFile(got.path)
                this.recordDeliveredMedia(chatKey, id)
                labels.push({ id, label: `${got.name} [id=${id}] — document attached below` })
                attachments.push({ name: got.name, mime, kind: 'file', dataUrl: `data:${mime};base64,${buf.toString('base64')}` })
                continue
              }
            } catch (err) {
              swallow(err, 'whatsapp.collect_recent_doc_failed')
              continue
            }
          }
          const excerpt = got.extractedText ? ` — content excerpt: "${got.extractedText.slice(0, 220).replace(/\s+/g, ' ')}"` : ''
          labels.push({ id, label: `${got.name} [id=${id}] — ${k || 'file'} saved in media/${got.path ? basename(got.path) : got.name}${excerpt}; inspect with tools` })
        } catch (err) {
          swallow(err, 'whatsapp.collect_recent_media_item_failed')
          continue
        }
      }
      if (labels.length < 3 && this.deps.ingestion?.listAssetsForScope) {
        const dbAssets = this.deps.ingestion.listAssetsForScope(normalizeJid(chatJid), 5)
        for (const a of dbAssets) {
          if (labels.length >= 4) break
          const aid = String(a.asset_id ?? '')
          const msgId = aid.split(':').pop() || aid
          if (msgId === excludeId || labels.some((l) => l.id === msgId)) continue
          const fname = String(a.filename || msgId)
          const cap = typeof a.caption === 'string' && a.caption.trim() ? ` — "${a.caption.trim().slice(0, 200).replace(/\s+/g, ' ')}"` : ''
          labels.push({ id: msgId, label: `${fname} [id=${msgId}] (stored in database${cap})` })
        }
      }
      return { labels, attachments }
    } catch (err) {
      log.warn('recent media collect failed', err)
      return { labels: [], attachments: [] }
    }
  }

  private recordDeliveredMedia(chatKey: string, id: string): void {
    if (!id) return
    let set = this.deliveredMediaIds.get(chatKey)
    if (!set) {
      set = new Set<string>()
      this.deliveredMediaIds.set(chatKey, set)
    }
    set.delete(id)
    set.add(id)
    while (set.size > 100) {
      const oldest = set.values().next().value
      if (oldest === undefined) break
      set.delete(oldest)
    }
    // Durable: a restart must not re-attach media already delivered.
    void this.persistMediaState(chatKey).catch((err) => swallow(err, 'whatsapp.persist_delivered_media_failed'))
  }

  // ── agent reply → outbound ─────────────────────────────────────────────────
  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return
    // Owner-authorized lane tasks (see runOwnerTask) are never in `taskChat`, so
    // they fall through here untouched: their final text is a report to the
    // master, never a message to the contact.
    const jid = this.taskChat.get(ev.taskId)
    if (jid === undefined) return
    const probe = this.probes.findByTaskId(ev.taskId)
    const taskId = ev.taskId

    if (ev.type !== 'done' && ev.type !== 'error') this.bumpWatchdog(taskId)

    // Keep the turn's token budget so `/context` can answer between turns — this is
    // the only place the figures the agent actually budgets against cross the bus.
    if (ev.type === 'context_breakdown') {
      this.contextByJid.set(jid, {
        contextWindow: ev.contextWindow,
        ...(ev.usableContext ? { usableContext: ev.usableContext } : {}),
        compactionThreshold: ev.compactionThreshold,
        historyTokens: ev.historyTokens ?? 0,
        historyTrigger: ev.historyTrigger ?? 0,
        systemPrompt: ev.systemPrompt,
        memory: ev.memory,
        skills: ev.skills,
        tools: ev.tools,
        mcp: ev.mcp,
        ...(ev.toolSources ? { toolSources: ev.toolSources } : {}),
        ...(ev.activeGroups ? { activeGroups: ev.activeGroups } : {}),
        at: Date.now()
      })
      if (probe) {
        probeContextBreakdown(probe, ev)
      }
      if (this.contextByJid.size > MAX_STYLE_CACHE) {
        const oldest = this.contextByJid.keys().next().value
        if (oldest !== undefined) this.contextByJid.delete(oldest)
      }
      return
    }

    if (ev.type === 'usage' && probe) {
      probeProviderUsage(probe, ev)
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
      if (probe) probeToolResult(probe, ev.toolId, typeof ev.result === 'string' ? ev.result : null, ev.isError, ev.images)
      return
    }

    if (ev.type === 'tool_call') {
      if (probe) probeToolCall(probe, ev.toolId, ev.name)
      // Discard intermediate working narration so only the final answer after tool completion is delivered
      this.taskBuf.set(taskId, '')
      return
    }

    if (ev.type === 'tool_result') {
      if (probe) probeToolResult(probe, ev.toolId, typeof ev.result === 'string' ? ev.result : null, ev.isError, ev.images)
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
      const buffered = (this.taskBuf.get(taskId) ?? '').trim()
      const finalText = buffered || contactStopNotice(ev.reason) || ''
      this.recordTurnSuccess(jid)
      // RESPONSE VALIDATION before anything reaches the contact: suppress an
      // exact repeat of the previous reply, and HOLD a reply that would commit
      // the owner (money, purchase, signature, banking data) for his approval.
      const verdict = isNoReply(finalText) ? ({ action: 'send' } as const) : this.validateReply(jid, finalText)
      if (probe) {
        probe.delivered = isNoReply(finalText) || verdict.action !== 'send' ? false : true
        markProbeTerminal(probe, 'done')
        drainPendingTools(probe)
      }
      const delivery =
        verdict.action === 'send'
          ? this.deliverReply(taskId, jid, finalText)
          : this.withholdReply(taskId, jid, finalText, verdict.action, verdict.reason)
      void delivery
        .catch((err) => swallow(err, 'whatsapp.reply_delivery_failed', {}, 'warn'))
        .finally(() => {
        const decision = verdict.action === 'hold' ? 'held' : verdict.action === 'silent' || isNoReply(finalText) ? 'silent' : 'replied'
        this.withMaster('end', (m) => m.endTurn(jid, { decision, ...(decision === 'replied' ? { response: finalText } : {}) }))
        if (decision === 'replied') this.lastReplyHash.set(jid, { hash: sendHash(jid, finalText), at: Date.now() })
        // After the reply is actually delivered, run a lightweight extraction
        // that distills durable facts about the counterparty. Fire-and-forget —
        // a failed extraction never blocks anything and logs its own reason.
        // High-water (`wa_capture_cursor`) skips an already-captured waId so a
        // double-done / restart cannot re-LLM the same inbound turn.
        if (decision === 'replied' && this.deps.provider && this.deps.identity) {
          const userLine = this.taskOriginal.get(taskId) ?? ''
          const turn = this.turnInfo.get(normalizeJid(jid))
          const waId = turn?.messageId
          const ts = Date.now()
          const cursor = this.store?.getCaptureCursor?.(jid) ?? null
          if (alreadyCaptured(cursor, waId, ts)) {
            logEvent('whatsapp', 'capture.skipped', { jidSuffix: jid.slice(-6), reason: 'cursor' }, 'info')
          } else if (userLine.trim().length > 0) {
            void captureFromTurn({
              jid,
              waId,
              userLine,
              agentReply: finalText,
              provider: this.deps.provider,
              identity: this.deps.identity,
              ...(this.deps.memoryBook ? { memoryBook: this.deps.memoryBook } : {}),
              existingProfile: this.deps.identity?.getProfile(`whatsapp#${jid}`)
            })
              .catch((err) => log.warn('whatsapp capture pass failed', redactJid(jid), err))
              .finally(() => {
                const next = nextCaptureCursor(jid, waId, ts, cursor)
                try {
                  this.store?.advanceCaptureCursor?.(next.jid, next.lastWaId, next.lastTs)
                } catch (err) {
                  log.warn('whatsapp capture cursor advance failed', redactJid(jid), err)
                }
              })
          }
        }
        // MEDIA DESCRIPTION HOOK POINT (Item 2 (g), wiring deliberately
        // undone): this is where the turn's final text exists, but the reply
        // text is NOT a media description — filing it as one would store
        // invented content against the asset. When a structured description
        // exists (a future `remember_media_description` tool call, or a
        // capture-pass media extension), call
        // `this.recordMediaDescription(jid, turn.messageId, description)` here
        // with the agent-supplied text; until then the capture pass above is
        // the only turn-text extraction, and it files facts, not captions.
        this.finishTask(taskId)
      })
    } else if (ev.type === 'error') {
      if (this.prevSeenByJid.has(jid)) {
        const prev = this.prevSeenByJid.get(jid)
        if (prev === undefined) this.lastSeen.delete(jid)
        else this.lastSeen.set(jid, prev)
        void this.persistMediaState(jid).catch((err) => swallow(err, 'whatsapp.persist_media_state_failed'))
      }
      this.recordTurnFailure(jid, ev.message)
      if (probe) {
        markProbeTerminal(probe, 'error')
        drainPendingTools(probe)
      }
      this.withMaster('end', (m) => m.endTurn(jid, { decision: 'error', error: ev.message || 'turn failed' }))
      void this.deliverReply(taskId, jid, CONTACT_ERROR_MESSAGE)
        .catch((err) => swallow(err, 'whatsapp.error_reply_delivery_failed', {}, 'warn'))
        .finally(() => this.finishTask(taskId))
    }
  }

  /**
   * Decide whether a finished worker reply may be sent as-is. Pure apart from
   * reading settings and the per-chat last-reply hash.
   */
  private validateReply(jid: string, text: string): { action: 'send' } | { action: 'silent' | 'hold'; reason: string } {
    const last = this.lastReplyHash.get(jid)
    if (last && last.hash === sendHash(jid, text) && Date.now() - last.at < 10 * 60_000) {
      return { action: 'silent', reason: 'identical to the previous reply' }
    }
    const wa = this.config.get().whatsapp
    const turn = this.turnInfo.get(jid)
    // The owner's own instruction (he asked for exactly this) is never held.
    if (wa.holdSensitiveReplies !== false && this.deps.master && turn && !turn.isOwner) {
      const reason = replyApprovalReason(text)
      if (reason) return { action: 'hold', reason }
    }
    return { action: 'send' }
  }

  /** Do NOT send `text`: withdraw the thinking bubble and (hold) park the draft
   *  in the master's approval queue for the owner. */
  private async withholdReply(taskId: string, jid: string, text: string, action: 'silent' | 'hold', reason: string): Promise<void> {
    await this.deliverReply(taskId, jid, '')
    logEvent('whatsapp', action === 'hold' ? 'reply.held_for_approval' : 'reply.suppressed', { jid: redactJid(jid), reason }, 'info')
    if (action !== 'hold') return
    this.withMaster('hold', (m) => {
      m.holdReply(jid, { inbound: this.taskOriginal.get(taskId) ?? '', draft: text, reason })
    })
    reportError(this.bus, {
      code: 'whatsapp.reply_held',
      source: 'whatsapp',
      severity: 'info',
      userMessage: `A WhatsApp reply to ${this.contactMap.get(jid)?.name ?? 'a contact'} is waiting for your approval (${reason}). Review it in WhatsApp → Master.`,
      recoverable: true
    })
  }

  /**
   * The owner approved or rejected a held reply. Approval sends the drafted text
   * as the agent; rejection discards it. Returns the resolved task.
   */
  async resolveHeldReply(taskId: string, approve: boolean): Promise<WaWorkerTask | null> {
    const master = this.deps.master
    if (!master) return null
    const task = master.resolveApproval(taskId, approve, 'owner')
    if (!task) return null
    if (!approve) return task
    const draft = (task.result ?? '').trim()
    if (!draft) return master.updateTask(taskId, { status: 'failed', error: 'held reply had no text' })
    try {
      const delivered = await this.send(task.workerJid, this.withSignature(draft))
      this.lastReplyHash.set(task.workerJid, { hash: sendHash(task.workerJid, draft), at: Date.now() })
      return master.updateTask(taskId, {
        status: 'completed',
        result: delivered ? draft : `${draft}\n(queued — WhatsApp offline, sends on reconnect)`
      })
    } catch (err) {
      return master.updateTask(taskId, { status: 'failed', error: err instanceof Error ? err.message : String(err) })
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
      if (this.prevSeenByJid.has(jid)) {
        const prev = this.prevSeenByJid.get(jid)
        if (prev === undefined) this.lastSeen.delete(jid)
        else this.lastSeen.set(jid, prev)
        void this.persistMediaState(jid).catch((err) => swallow(err, 'whatsapp.persist_media_state_failed'))
      }
      this.recordTurnFailure(jid, 'turn stalled (no progress)')
      this.withMaster('watchdog', (m) => m.endTurn(jid, { decision: 'error', error: 'turn stalled (no progress) — cancelled by the watchdog' }))
      const staleProbe = this.probes.findByTaskId(taskId)
      if (staleProbe) {
        markProbeTerminal(staleProbe, 'watchdog')
        drainPendingTools(staleProbe)
      }
      try {
        this.chat.cancel(taskId)
      } catch (err) {
        swallow(err, 'whatsapp.watchdog_cancel_failed')
      }
      void this.send(jid, 'Sorry — that took too long to process and was cancelled. Please try again.').catch((err) =>
        swallow(err, 'whatsapp.watchdog_notice_send_failed', {}, 'warn')
      )
      this.deadLetter(jid, this.taskOriginal.get(taskId) ?? '', 'turn stalled')
      this.finishTask(taskId)
    }, LANE_WATCHDOG_MS)
    watchdog.unref?.()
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
        const res = await this.runtime.revoke(ph.jid, ph.id).catch((err) => {
          swallow(err, 'whatsapp.placeholder_revoke_failed')
          return { ok: false, message: 'revoke failed' }
        })
        if (!res.ok) log.warn('whatsapp placeholder revoke failed', redactJid(jid), res.message)
      }
      logEvent('whatsapp', 'reply.silent', { jid: redactJid(jid) }, 'info')
      return
    }
    const body = this.withSignature(text.trim())
    // QUOTE THE TRIGGERING MESSAGE (Item 6 (e)): the final reply answers one
    // specific message, so it goes out as a WhatsApp "reply" to it (swipe-right
    // quote) — this turn's `turnInfo` holds that message's id and, in a group,
    // its sender JID. Every layer below already carries it: `send()` →
    // `WaRuntime.send()` → the Go bridge's `/api/send` `reply_to` (see
    // `buildContextInfo` in main.go). The thinking-placeholder EDIT path below
    // is deliberately NOT used here: the Go edit branch builds a plain
    // `Conversation` edit and drops any quote, so quoting through it would
    // silently send unquoted. The placeholder is revoked instead (same
    // best-effort path as the NO_REPLY branch above) and the reply is sent
    // fresh, quoted. When no triggering message is known, behaviour is
    // unchanged (edit the placeholder in place, else plain send).
    const turn = this.turnInfo.get(normalizeJid(jid))
    const replyTo = turn?.messageId?.trim() || undefined
    if (replyTo && body) {
      if (ph && this.isConnected() && this.runtime && typeof this.runtime.revoke === 'function') {
        const res = await this.runtime.revoke(ph.jid, ph.id).catch((err) => {
          swallow(err, 'whatsapp.placeholder_revoke_failed')
          return { ok: false, message: 'revoke failed' }
        })
        if (!res.ok) log.warn('whatsapp placeholder revoke failed', redactJid(jid), res.message)
      }
      await this.send(jid, body, {
        replyTo,
        ...(turn?.isGroup && turn.senderJid ? { replyToSender: turn.senderJid } : {})
      })
      return
    }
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
      this.emitMessage(
        { jid, direction: 'outbound', text: first, createdAt: Date.now(), byAgent: true, authorKind: 'agent', waId: ph.id },
        ph.id
      )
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
    await this.capturePending.get(key)?.catch((err) => swallow(err, 'whatsapp.capture_pending_join_failed'))
    return this.lastCapture.get(key) ?? null
  }

  private cancelTrackedTasks(): void {
    for (const taskId of [...this.taskChat.keys()]) {
      try {
        this.chat.cancel(taskId)
      } catch (err) {
        swallow(err, 'whatsapp.cancel_tracked_task_failed')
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
    this.withMaster('quarantine', (m) => m.markFailed(jid, 'quarantined after repeated failures — auto-reply held until it recovers'))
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
    opts: { replyTo?: string; replyToSender?: string; origin?: 'agent' | 'owner' } = {}
  ): Promise<boolean> {
    const origin = opts.origin ?? 'agent'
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
        origin,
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
      // Only the first chunk quotes (Item 4): it is the chunk the bridge sent
      // with `reply_to` — the follow-ups are plain continuations of it.
      const quoted = i === 0 ? this.resolveQuoted(jid, opts.replyTo) : undefined
      this.emitMessage(
        {
          jid,
          direction: 'outbound',
          text: c,
          createdAt: Date.now(),
          byAgent: origin === 'agent',
          authorKind: origin,
          ...(res.id ? { waId: res.id } : {}),
          ...(quoted ? { quoted } : {})
        },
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
      for (const t of texts) {
        void this.send(jid, t).catch((err) => swallow(err, 'whatsapp.flush_outbound_send_failed', {}, 'warn'))
      }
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
      contactCount: this.contactMap.size,
      health: this.transportHealth(),
      ...(this.healthDetail ? { healthDetail: this.healthDetail } : {}),
      ...(this.lastHeartbeatAt > 0 ? { lastHeartbeatAt: this.lastHeartbeatAt } : {})
    }
  }

  noteRelaySend(taskId: string, jid: string): void {
    if (!taskId || !jid) return
    this.bus.emit('whatsapp:relay-sent', { taskId, jid: normalizeJid(jid) })
  }

  // ── master control surface ──────────────────────────────────────────────────
  get master(): WhatsAppMasterService | undefined {
    return this.deps.master
  }

  /** The master snapshot plus the live connection facts only the bridge has. */
  masterSnapshot(): WaMasterSnapshot | null {
    const master = this.deps.master
    if (!master) return null
    const all = this.contacts()
    return master.snapshot({
      connection: this.connectionFacts(),
      contacts: all.filter((c) => c.kind !== 'group').length,
      groups: all.filter((c) => c.kind === 'group').length
    })
  }

  workerDetail(jid: string): WaWorkerDetail | null {
    return this.deps.master?.workerDetail(normalizeJid(jid), this.ownerName()) ?? null
  }

  /** Connection status + transport liveness for the overview (never "healthy" by assumption). */
  connectionFacts(): WaMasterSnapshot['overview']['connection'] {
    return {
      status: this.statusValue,
      health: this.transportHealth(),
      ...(this.healthDetail ? { healthDetail: this.healthDetail } : {}),
      ...(this.lastTransportAt > 0 ? { lastHeartbeatAt: this.lastTransportAt } : {})
    }
  }

  /**
   * Run an OWNER-AUTHORIZED turn — a master task or a workspace relay — on a
   * chat's own lane. It queues behind (never supersedes) a contact turn already
   * running there, continues the chat's own session (`whatsapp#<jid>`, its full
   * history and memory scope) and runs with owner authority. Its final text is a
   * REPORT returned to the caller and is never delivered to the contact: a worker
   * messages the contact only through an explicit whatsapp_send_* call.
   */
  runOwnerTask(
    jid: string,
    prompt: string,
    opts: { displayText: string; attachments?: ChatAttachment[]; timeoutMs?: number; ownerRelay?: boolean }
  ): { taskId: Promise<string>; done: Promise<OwnerTaskResult> } {
    let resolveId!: (id: string) => void
    let rejectId!: (err: unknown) => void
    const taskId = new Promise<string>((res, rej) => {
      resolveId = res
      rejectId = rej
    })
    void taskId.catch((err) => swallow(err, 'whatsapp.owner_task_id_rejected'))
    let settle!: (r: OwnerTaskResult) => void
    const done = new Promise<OwnerTaskResult>((res) => {
      settle = res
    })
    const target = jid === WA_MASTER_CONVERSATION_ID ? jid : normalizeJid(jid)
    this.runOnLane(
      target,
      async () => {
        // Subscribe BEFORE starting: ChatService launches the run before start()
        // resolves, so a fast `done` would otherwise be missed (and the lane held).
        let id: string | undefined
        let buf = ''
        const early: AgentEvent[] = []
        let finish!: (r: OwnerTaskResult) => void
        const finished = new Promise<OwnerTaskResult>((res) => {
          finish = res
        })
        const onEv = (ev: AgentEvent): void => {
          if (!('taskId' in ev)) return
          if (id === undefined) {
            if (early.length < 4000) early.push(ev)
            return
          }
          if (ev.taskId !== id) return
          if (ev.type === 'text_delta') buf = (buf + ev.text).slice(-20_000)
          else if (ev.type === 'tool_call') buf = ''
          else if (ev.type === 'done') finish({ status: 'done', text: buf.trim(), taskId: id })
          else if (ev.type === 'error') finish({ status: 'error', text: buf.trim(), error: ev.message, taskId: id })
        }
        const off = this.bus.on('agent:event', (ev) => onEv(ev))
        try {
          const started = await this.chat.start('whatsapp', prompt, {
            conversationId: target,
            displayText: opts.displayText,
            // Owner authority (the master console) is opt-in. A worker task keeps
            // its chat's own scope: no owner-wide memory, no other chat.
            ownerRelay: opts.ownerRelay === true,
            ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {})
          })
          id = started.taskId
        } catch (err) {
          off()
          const message = err instanceof Error ? err.message : String(err)
          rejectId(err)
          settle({ status: 'error', text: '', error: message })
          return
        }
        resolveId(id)
        for (const ev of early.splice(0)) onEv(ev)
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<OwnerTaskResult>((res) => {
          timer = setTimeout(
            () => res({ status: 'timeout', text: buf.trim(), error: 'did not finish in time', taskId: id }),
            opts.timeoutMs ?? OWNER_TASK_TIMEOUT_MS
          )
          timer.unref?.()
        })
        const result = await Promise.race([finished, timeout])
        if (timer) clearTimeout(timer)
        off()
        if (result.status === 'timeout' && id) {
          try {
            this.chat.cancel(id)
          } catch (err) {
            swallow(err, 'whatsapp.owner_task_timeout_cancel_failed')
          }
        }
        settle(result)
      },
      opts.displayText
    )
    return { taskId, done }
  }

  // ── WhatsApp Master multi-session persistence ────────────────────────────

  private masterSessionsManifestPath(): string {
    return join(this.masterFolder(), 'sessions.json')
  }

  private masterSessionMessagesPath(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
    return join(this.masterFolder(), 'sessions', `${safe}.json`)
  }

  private async readMasterManifest(): Promise<WaMasterSessionEntry[]> {
    await this.ensureMasterDir()
    let entries: WaMasterSessionEntry[] = []
    try {
      const raw = await readFile(this.masterSessionsManifestPath(), 'utf8')
      entries = parseMasterManifestPayload(raw)
    } catch (err) {
      swallow(err, 'whatsapp.read_master_manifest_failed')
      entries = []
    }
    // Migrate any pre-existing default `wa-master` session from SessionService so existing context is never lost.
    const hasDefault = entries.some((e) => e.id === WA_MASTER_CONVERSATION_ID)
    if (!hasDefault) {
      const legacySid = this.sessionService?.sessionForConversation(`whatsapp#${WA_MASTER_CONVERSATION_ID}`)
      const legacyMsgs = legacySid ? this.sessionService?.messages(legacySid) ?? [] : []
      if (legacyMsgs.length > 0) {
        const firstAt = legacyMsgs[0]?.createdAt ?? Date.now()
        const lastAt = legacyMsgs[legacyMsgs.length - 1]?.createdAt ?? firstAt
        const migrated: WaMasterSessionEntry = {
          id: WA_MASTER_CONVERSATION_ID,
          title: 'Master Console',
          createdAt: firstAt,
          updatedAt: lastAt,
          messageCount: legacyMsgs.length
        }
        entries.push(migrated)
        await this.writeMasterSessionMessages(WA_MASTER_CONVERSATION_ID, legacyMsgs)
        await this.writeMasterManifest(entries)
      }
    }
    return entries.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  private async writeMasterManifest(entries: WaMasterSessionEntry[]): Promise<void> {
    await this.ensureMasterDir()
    await writeFile(this.masterSessionsManifestPath(), JSON.stringify(entries, null, 2), 'utf8')
  }

  private async readMasterSessionMessages(sessionId: string): Promise<SessionMessage[]> {
    try {
      const raw = await readFile(this.masterSessionMessagesPath(sessionId), 'utf8')
      const parsed = parseMasterSessionMessagesPayload(raw)
      if (parsed) return parsed
    } catch (err) {
      swallow(err, 'whatsapp.read_master_session_messages_failed')
    }
    if (sessionId === WA_MASTER_CONVERSATION_ID) {
      const legacySid = this.sessionService?.sessionForConversation(`whatsapp#${WA_MASTER_CONVERSATION_ID}`)
      const legacyMsgs = legacySid ? this.sessionService?.messages(legacySid) ?? [] : []
      if (legacyMsgs.length > 0) {
        await this.writeMasterSessionMessages(sessionId, legacyMsgs).catch((err) =>
          swallow(err, 'whatsapp.migrate_master_session_write_failed')
        )
        return legacyMsgs
      }
    }
    return []
  }

  private async writeMasterSessionMessages(sessionId: string, messages: SessionMessage[]): Promise<void> {
    await mkdir(join(this.masterFolder(), 'sessions'), { recursive: true })
    await writeFile(this.masterSessionMessagesPath(sessionId), JSON.stringify(messages, null, 2), 'utf8')
  }

  async listMasterSessions(): Promise<WaMasterSessionEntry[]> {
    return this.readMasterManifest()
  }

  async createMasterSession(title?: string): Promise<WaMasterSessionEntry> {
    const entries = await this.readMasterManifest()
    const now = Date.now()
    const entry: WaMasterSessionEntry = {
      id: `ws:wa-master-${randomUUID()}`,
      title: (title ?? '').trim().slice(0, 80) || 'New Master Session',
      createdAt: now,
      updatedAt: now,
      messageCount: 0
    }
    entries.unshift(entry)
    await this.writeMasterManifest(entries)
    await this.writeMasterSessionMessages(entry.id, [])
    this.activeMasterSessionId = entry.id
    this.hydratedMasterSessionId = undefined
    return entry
  }

  async loadMasterSession(sessionId: string): Promise<{ session: WaMasterSessionEntry | null; messages: SessionMessage[] }> {
    const entries = await this.readMasterManifest()
    let entry = entries.find((e) => e.id === sessionId) ?? null
    if (!entry && sessionId === WA_MASTER_CONVERSATION_ID) {
      const msgs = await this.readMasterSessionMessages(WA_MASTER_CONVERSATION_ID)
      const now = Date.now()
      entry = {
        id: WA_MASTER_CONVERSATION_ID,
        title: 'Master Console',
        createdAt: msgs[0]?.createdAt ?? now,
        updatedAt: msgs[msgs.length - 1]?.createdAt ?? now,
        messageCount: msgs.length
      }
      entries.unshift(entry)
      await this.writeMasterManifest(entries)
      this.activeMasterSessionId = entry.id
      return { session: entry, messages: msgs }
    }
    if (!entry) return { session: null, messages: [] }
    const messages = await this.readMasterSessionMessages(entry.id)
    if (entry.messageCount !== messages.length) {
      entry.messageCount = messages.length
      await this.writeMasterManifest(entries)
    }
    this.activeMasterSessionId = entry.id
    return { session: entry, messages }
  }

  async deleteMasterSession(sessionId: string): Promise<{ ok: boolean }> {
    const entries = await this.readMasterManifest()
    const next = entries.filter((e) => e.id !== sessionId)
    if (next.length === entries.length) return { ok: false }
    await this.writeMasterManifest(next)
    await unlink(this.masterSessionMessagesPath(sessionId)).catch((err) =>
      swallow(err, 'whatsapp.delete_master_session_file_failed')
    )
    if (this.activeMasterSessionId === sessionId) {
      this.activeMasterSessionId = next[0]?.id
      this.hydratedMasterSessionId = undefined
    }
    return { ok: true }
  }

  /**
   * The owner talking to the WhatsApp MASTER from the desktop. Runs in the
   * master's own conversation (`whatsapp#wa-master`) with owner authority and the
   * master tool set; persists every prompt and reply to the selected session.
   */
  async masterChat(
    text: string,
    attachments?: ChatAttachment[],
    sessionId?: string
  ): Promise<{ taskId: string; sessionId: string }> {
    const body = text.trim()
    if (!body && !(attachments && attachments.length > 0)) {
      throw new Error('Type a message for the master.')
    }
    await this.ensureMasterDir()
    const entries = await this.readMasterManifest()
    const requested = sessionId?.trim()
    let target = requested
      ? entries.find((e) => e.id === requested)
      : this.activeMasterSessionId
        ? entries.find((e) => e.id === this.activeMasterSessionId)
        : entries[0]
    if (!target) {
      const now = Date.now()
      const id = requested || WA_MASTER_CONVERSATION_ID
      target = {
        id,
        title: id === WA_MASTER_CONVERSATION_ID ? 'Master Console' : 'New Master Session',
        createdAt: now,
        updatedAt: now,
        messageCount: 0
      }
      entries.unshift(target)
    }
    const targetId = target.id
    const priorMessages = await this.readMasterSessionMessages(targetId)
    const switched = Boolean(this.activeMasterSessionId && this.activeMasterSessionId !== targetId)
    if (switched) {
      try {
        this.chat.resetConversation('whatsapp', WA_MASTER_CONVERSATION_ID)
      } catch (err) {
        swallow(err, 'whatsapp.master_session_reset_failed')
      }
    }
    const needsCarryover = (switched || this.hydratedMasterSessionId !== targetId) && priorMessages.length > 0
    this.activeMasterSessionId = targetId
    this.hydratedMasterSessionId = targetId
    const displayBody = body || '(attachment)'
    if (
      priorMessages.length === 0 &&
      body &&
      (target.title === 'New Master Session' || target.title === 'Master Console')
    ) {
      target.title = body.replace(/\s+/g, ' ').slice(0, 52)
    }
    const userMsg: SessionMessage = {
      role: 'user',
      content: displayBody,
      createdAt: Date.now()
    }
    const updatedMessages = [...priorMessages, userMsg]
    target.updatedAt = userMsg.createdAt ?? Date.now()
    target.messageCount = updatedMessages.length
    await this.writeMasterSessionMessages(targetId, updatedMessages)
    await this.writeMasterManifest(entries)

    const workers = this.deps.master?.listWorkers() ?? []
    let turnText = body
    if (needsCarryover) {
      const recent = priorMessages
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
        .slice(-12)
        .map((m) => `${m.role === 'user' ? 'Owner' : 'Master'}: ${m.content.trim().slice(0, 600)}`)
      if (recent.length > 0) {
        turnText = `[Prior turns in this Master session "${target.title}":]\n${recent.join('\n')}\n\n[Current owner message:]\n${body}`
      }
    }
    const prompt = buildMasterTurnPrompt({
      ownerName: this.ownerName(),
      text: turnText,
      connection: this.statusValue,
      health: this.transportHealth(),
      workers: workers.length,
      waitingApproval: this.deps.master?.pendingApprovals().length ?? 0
    })
    const run = this.runOwnerTask(WA_MASTER_CONVERSATION_ID, prompt, {
      ownerRelay: true,
      displayText: displayBody,
      ...(attachments && attachments.length > 0 ? { attachments } : {})
    })
    const taskId = await run.taskId
    void run.done
      .then(async (res) => {
        try {
          const msgs = await this.readMasterSessionMessages(targetId)
          for (let i = msgs.length - 1; i >= 0; i--) {
            const current = msgs[i]
            if (current && current.role === 'user' && !current.taskId && current.createdAt === userMsg.createdAt) {
              msgs[i] = { ...current, taskId }
              break
            }
          }
          const reply = res.text || (res.error ? `⚠ ${res.error}` : '')
          if (reply) {
            msgs.push({ role: 'assistant', content: reply, createdAt: Date.now(), taskId })
          }
          await this.writeMasterSessionMessages(targetId, msgs)
          const latestEntries = await this.readMasterManifest()
          const rec = latestEntries.find((e) => e.id === targetId)
          if (rec) {
            rec.updatedAt = Date.now()
            rec.messageCount = msgs.length
            await this.writeMasterManifest(latestEntries)
          }
        } catch (err) {
          swallow(err, 'whatsapp.master_session_persist_failed')
        }
      })
      .catch((err) => swallow(err, 'whatsapp.master_session_done_failed'))
    return { taskId, sessionId: targetId }
  }

  /**
   * Scope a relay's files into a worker chat's folder (Item 2 (h)) and rewrite
   * the task instruction to name the CHAT-LOCAL copies.
   *
   * This is the ONE layer that has both halves: the relay row (via
   * `master.getRelay(relayId)` — the structured `files`, which the pure-text
   * relay gateway deliberately does NOT rewrite) and the destination chat
   * folder (`chatFolder(target)`). The gateway, the transport adapter and the
   * facade need no change: `relayId` already flows through them, and there is
   * no `WaMasterControlPort` in this tree — the chain is relayGateway →
   * `createWaRelayTransport` → this bridge.
   *
   * Per file, fail closed — any refusal aborts the WHOLE assignment, so a
   * task never runs with half its files:
   *   • no path → refuse (a name alone is nothing to copy);
   *   • http(s) URL → left as-is (nothing local to copy; the send tools fetch + cap it);
   *   • data: URL → validated by magic bytes, left as-is (self-contained);
   *   • local path → validated as a file (exists, type by magic bytes, size
   *     cap), copied with `scopeFileForChat` into `<chatDir>/media/`, then the
   *     COPY is re-validated inside the chat folder and against the source's
   *     full-file hash (byte-identical, in-scope). The source path is never
   *     handed to the worker: the worker's send tools jail it to its own chat
   *     folder and would refuse an owner path anyway.
   *
   * No relay (or a relay with no files, or a relay row that is gone) → the
   * instruction is returned unchanged; the worker's jail stays the backstop
   * for any raw path that might still be named in it.
   *
   * Deliberately NOT registered as an asset: a relay copy has no WhatsApp
   * message id, and `whatsapp_get_media` / `fetchMedia` are message-id
   * addressed — inventing one would fabricate provenance. The worker reads
   * and sends the copy by its chat-local PATH (file tools +
   * `whatsapp_send_media`, which is what `workerInstruction` tells it to use).
   */
  private async scopeRelayFiles(target: string, relayId: string | undefined, instruction: string): Promise<string> {
    if (!relayId) return instruction
    let files: Array<{ name: string; path?: string }>
    try {
      files = this.deps.master?.getRelay(relayId)?.files ?? []
    } catch (err) {
      throw new RelayFileRefusal(
        `Refused: could not read relay ${relayId} to scope its files (${err instanceof Error ? err.message : String(err)}) — nothing was sent.`
      )
    }
    if (files.length === 0) return instruction
    const chatDir = this.chatFolder(target)
    const mediaDir = join(chatDir, 'media')
    const replacements: Array<{ from: string; to: string }> = []
    for (const f of files) {
      const name = (f.name ?? '').trim() || 'file'
      const source = (f.path ?? '').trim()
      if (!source) {
        throw new RelayFileRefusal(
          `Refused: relay file "${name}" has no file attached, so there is nothing to copy into this chat — send the file again with its path.`
        )
      }
      if (/^https?:/i.test(source)) continue // Remote — nothing local to copy or validate.
      const declaredType = declaredSendTypeForFile(name)
      if (/^data:/i.test(source)) {
        const checked = await validateMediaForSend({ source, declaredType })
        if (!checked.ok) throw new RelayFileRefusal(checked.reason)
        continue // Self-contained — no copy to make.
      }
      const localPath = source.startsWith('file://')
        ? (() => {
            try {
              return new URL(source).pathname
            } catch (err) {
              swallow(err, 'whatsapp.relay_file_url_parse_failed')
              return source.replace(/^file:\/\//i, '')
            }
          })()
        : source
      // Local file: validate the SOURCE first (no allowedRoot — the source
      // lives in owner scope, where the firewall, not the chat folder, is the
      // boundary; the relay itself was admitted by the owner/master).
      const srcCheck = await validateMediaForSend({ source: localPath, declaredType })
      if (!srcCheck.ok) throw new RelayFileRefusal(srcCheck.reason)
      let copy: { path: string }
      try {
        copy = await scopeFileForChat(localPath, chatDir)
      } catch (err) {
        throw new RelayFileRefusal(
          `Refused: could not copy "${name}" into this chat's folder (${err instanceof Error ? err.message : String(err)}) — nothing was sent.`
        )
      }
      // Re-validate the COPY: inside this chat's media folder and
      // byte-identical to the validated source (relay files carry no
      // registered asset hash, so the source hash is the identity check).
      const copyCheck = await validateMediaForSend({
        source: copy.path,
        declaredType,
        allowedRoot: mediaDir,
        ...('hash' in srcCheck ? { expectedHash: srcCheck.hash } : {})
      })
      if (!copyCheck.ok) {
        // Never leave a copy that failed validation where the worker could find it.
        await unlink(copy.path).catch((err) => swallow(err, 'whatsapp.relay_copy_cleanup_failed'))
        throw new RelayFileRefusal(copyCheck.reason)
      }
      if (copy.path !== source) replacements.push({ from: source, to: copy.path })
    }
    // Longest source first, so one file's path can never rewrite inside
    // another's (e.g. `/tmp/a.png` inside `/tmp/a.png.bak`).
    replacements.sort((a, b) => b.from.length - a.from.length)
    let scoped = instruction
    for (const r of replacements) scoped = scoped.split(r.from).join(r.to)
    return scoped
  }

  /**
   * The master hands a chat's worker a task ("ask Amit whether he reviewed the
   * doc"). The task is persisted first, then runs on that chat's lane as an
   * owner-authorized turn that KEEPS the worker's own scope: owner authority is
   * off, so a task can never reach owner-wide memory or another chat. `started`
   * resolves with the agent task id; `done` settles with the task row. When
   * the task carries a relay, its files are scoped into the chat's folder
   * first (validate + copy + rewrite the instruction — see `scopeRelayFiles`);
   * a refusal fails the task before any turn starts.
   */
  assignWorkerTask(
    jid: string,
    instruction: string,
    opts: { origin?: string; relayId?: string; priority?: 'low' | 'normal' | 'high' } = {}
  ): { task: WaWorkerTask; started: Promise<string>; done: Promise<WaWorkerTask | null> } {
    const master = this.deps.master
    if (!master) throw new Error('The WhatsApp master is not available.')
    const target = normalizeJid(jid)
    if (!target || target === WA_MASTER_CONVERSATION_ID || isBroadcastJid(target)) {
      throw new Error('A worker task needs a WhatsApp chat.')
    }
    const body = instruction.trim()
    if (!body) throw new Error('The task is empty.')
    const contact = this.contactMap.get(target)
    const group = isGroupJid(target)
    this.touchWorker(target, group ? 'group' : 'dm', contact?.name)
    // Directives are read BEFORE the task row exists, so the task never echoes into itself.
    const directives = this.workerDirectives(target)
    const task = master.createTask(target, {
      kind: opts.relayId ? 'relay' : 'message',
      instruction: body,
      origin: opts.origin ?? 'master',
      ...(opts.relayId ? { relayId: opts.relayId } : {}),
      ...(opts.priority ? { priority: opts.priority } : {})
    })
    // MASTER → WORKER SCOPED COPY (Item 2 (h)): when this task carries a
    // relay, its files arrive here as SOURCE paths (owner workspace, transfers
    // dir, …) in the instruction text. The worker is jailed to its own chat
    // folder, so those paths are replaced with chat-local scoped copies
    // BEFORE the turn starts (see `scopeRelayFiles`). Scoping is async
    // (validate + copy), so the prompt is built and the lane started only
    // once it resolves; a refusal rejects the pipeline below, fails the task,
    // and NO turn ever starts. Non-relay tasks (no relayId) skip this
    // entirely and behave as before.
    const outcome = (async () => {
      const scoped = await this.scopeRelayFiles(target, opts.relayId, body)
      if (scoped !== body) {
        // The stored instruction is what later turns see in workerDirectives —
        // it must name the chat-local copies, never a raw owner path.
        master.updateTask(task.id, { instruction: scoped })
      }
      const prompt = buildWorkerTaskPrompt({
        ownerName: this.ownerName(),
        contactName: contact?.name || this.computeDisplay(target),
        chatJid: target,
        kind: group ? 'group' : 'dm',
        taskId: task.id,
        instruction: scoped,
        directives,
        ...(opts.relayId ? { relayId: opts.relayId } : {})
      })
      const run = this.runOwnerTask(target, prompt, { displayText: `[master task] ${body}` })
      const agentTaskId = await run.taskId
      master.updateTask(task.id, { status: 'running', agentTaskId })
      master.beginTurn(target, { agentTaskId, inbound: scoped, source: opts.relayId ? 'relay' : 'master' })
      return { run, agentTaskId }
    })()
    const started = outcome.then((o) => o.agentTaskId)
    void started.catch((err) => swallow(err, 'whatsapp.worker_task_start_failed', {}, 'warn'))
    const done = outcome.then(
      ({ run }) =>
        run.done.then((r) => {
          const ok = r.status === 'done'
          master.finishOwnerTask(target, ok ? undefined : r.error ?? r.status)
          return master.updateTask(
            task.id,
            ok
              ? { status: 'completed', result: r.text || '(the worker finished without a report)' }
              : { status: 'failed', error: r.error ?? r.status, ...(r.text ? { result: r.text } : {}) }
          )
        }),
      (err) => {
        const reason = err instanceof Error ? err.message : String(err)
        if (err instanceof RelayFileRefusal) {
          // Fail closed: no turn ran, so there is no owner-task turn to finish
          // and nothing to degrade — the task just fails with the refusal.
          return master.updateTask(task.id, { status: 'failed', error: reason })
        }
        // The turn failed to start after scoping: mirror the old done-path
        // bookkeeping (a failed turn leaves the worker degraded).
        master.finishOwnerTask(target, reason)
        return master.updateTask(task.id, { status: 'failed', error: reason })
      }
    )
    return { task, started, done }
  }

  /**
   * Run the master console on a relayed request that names no single chat. The
   * console is owner-facing, so it keeps owner authority (`ownerRelay`).
   */
  runMasterTask(prompt: string, opts: { displayText: string }): { started: Promise<string>; done: Promise<OwnerTaskResult> } {
    const run = this.runOwnerTask(WA_MASTER_CONVERSATION_ID, prompt, { displayText: opts.displayText, ownerRelay: true })
    void run.taskId.catch((err) => swallow(err, 'whatsapp.master_task_id_rejected'))
    return { started: run.taskId, done: run.done }
  }

  /** The complete archive as the master and workers read it (empty until the store is open). */
  archive(): WaArchive {
    return archiveOver(() => this.reader)
  }

  /** Relay idempotency for a worker's own sends: has this relay already sent `text` to `jid`? */
  relaySendDuplicate(agentTaskId: string, jid: string, text: string): boolean {
    const master = this.deps.master
    if (!master || !agentTaskId) return false
    const relay = master.relayForAgentTask(agentTaskId)
    return relay ? master.hasRelaySend(relay.id, normalizeJid(jid), text) : false
  }

  /** Record a successful send made for a relayed task (see {@link relaySendDuplicate}). */
  recordRelaySend(agentTaskId: string, jid: string, text: string): void {
    const master = this.deps.master
    if (!master || !agentTaskId) return
    const relay = master.relayForAgentTask(agentTaskId)
    if (relay) master.noteRelaySend(relay.id, normalizeJid(jid), text)
  }

  /** Cancel a pending/running master task (a running turn is cancelled too). */
  cancelWorkerTask(taskId: string): WaWorkerTask | null {
    const master = this.deps.master
    const t = master?.getTask(taskId)
    if (!master || !t) return null
    if (t.status === 'completed' || t.status === 'failed' || t.status === 'cancelled') return t
    if (t.agentTaskId) {
      try {
        this.chat.cancel(t.agentTaskId)
      } catch (err) {
        swallow(err, 'whatsapp.cancel_worker_task_failed')
      }
    }
    return master.updateTask(taskId, { status: 'cancelled', error: 'cancelled by the owner' })
  }

  /**
   * SAFE restart of one worker: stop its in-flight turn, clear its failure
   * streak/quarantine and reset its conversation SESSION. The archive (Go store,
   * transcript, memory book, KG) is untouched; the next turn re-seeds from it.
   */
  restartWorker(jid: string): WaWorker | null {
    const master = this.deps.master
    if (!master) return null
    const target = normalizeJid(jid)
    if (!master.beginRestart(target, 'owner')) return null
    for (const [taskId, chatJid] of [...this.taskChat]) {
      if (chatJid !== target) continue
      try {
        this.chat.cancel(taskId)
      } catch (err) {
        swallow(err, 'whatsapp.restart_worker_cancel_failed')
      }
      this.finishTask(taskId)
    }
    this.failStreak.delete(target)
    this.clearQuarantine(target)
    try {
      this.chat.resetConversation('whatsapp', target)
    } catch (err) {
      log.warn('worker session reset failed', redactJid(target), err)
    }
    this.lastReplyHash.delete(target)
    // Next turn must re-seed the bounded history (the session no longer holds it).
    this.lastSeen.delete(target)
    void this.persistMediaState(target).catch((err) => swallow(err, 'whatsapp.restart_persist_media_state_failed'))
    return master.finishRestart(target, this.archiveCount(target))
  }

  /**
   * The owner typing in the desktop WhatsApp composer. A 1:1 chat is a plain
   * owner message (and a takeover — the worker stands back); the agent tag is
   * honoured ONLY in groups, where it summons the group's worker exactly like a
   * tag from the owner's phone. Server-side rule: a "mention" in a DM is text.
   */
  async ownerSend(jid: string, text: string): Promise<{ delivered: boolean; mention: boolean }> {
    const target = normalizeJid(jid)
    const body = text.trim()
    if (!target || target === WA_MASTER_CONVERSATION_ID || isBroadcastJid(target)) throw new Error('Pick a WhatsApp chat to send to.')
    if (!body) throw new Error('Type a message first.')
    if (body.length > 16_000) throw new Error('That message is too long for WhatsApp.')
    const group = isGroupJid(target)
    const delivered = await this.send(target, body, { origin: 'owner' })
    this.scheduleTranscript(target)
    if (!group) {
      this.takeoverUntil.set(target, Date.now() + TAKEOVER_COOLDOWN_MS)
      return { delivered, mention: false }
    }
    const wa = this.config.get().whatsapp
    const dir = parseAgentDirective(body, (wa.agentTag ?? '').trim(), false)
    if (!dir.mentioned || !wa.enabled || !wa.autoReply || this.quarantined.has(target)) return { delivered, mention: false }
    if (dir.hold) {
      this.setPaused(target, true)
      return { delivered, mention: true }
    }
    if (this.paused.has(target)) this.setPaused(target, false)
    const request =
      dir.cleaned ||
      (dir.resume
        ? '(you were resumed in this group — acknowledge briefly)'
        : '(they tagged you without a message — greet briefly and ask what they need)')
    void this.refreshGroupInfo(target).catch((err) => swallow(err, 'whatsapp.refresh_group_info_failed'))
    this.touchWorker(target, 'group', this.contactMap.get(target)?.name)
    this.enqueueGroup(target, request, this.ownerName(), body, undefined, 'mentioned', { ownerDesktop: true })
    return { delivered, mention: true }
  }

  contacts(): WhatsAppContact[] {
    return [...this.contactMap.values()].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
  }

  async messages(jid: string): Promise<WhatsAppMessage[]> {
    // The Go bridge's synced `messages.db` is the SOURCE OF TRUTH for history —
    // it holds every chat WhatsApp streamed, not just the bounded set our
    // backfill copied locally. Read it directly so reopening ANY conversation
    // shows the real thread (and its media), fixing "sync doesn't update the
    // previous chats". Fall back to the local table when the reader isn't up yet
    // (pre-connect) or the chat has nothing there.
    const resolved = normalizeJid(jid)
    await this.ensureReader()
    const fromStore = this.readThreadFromStore(resolved, 2000)
    if (fromStore && fromStore.length > 0) return fromStore
    // Trigger history request if connected and chat has not been deepened yet
    if (this.isConnected() && this.runtime && !this.historyRequested.has(resolved)) {
      this.historyRequested.add(resolved)
      void this.runtime.requestHistory(resolved, 100).catch((err) => swallow(err, 'whatsapp.request_history_failed'))
    }
    try {
      // The local table now carries quotes + reactions itself (v43); the
      // stored sender JID still needs its display name resolved here, and
      // withLiveMeta fills anything the local row could not hold.
      return (this.store?.listMessages(resolved) ?? []).map((m) =>
        this.withLiveMeta({ ...m, ...(m.quoted ? { quoted: this.storedQuote(resolved, m.quoted) } : {}) })
      )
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
    const legacy = this.legacyAgentTexts(jid)
    const mapped = rows.filter((m) => (m.content ?? '').trim() !== THINKING_TEXT).map((m) => this.storeRowToMessage(jid, m, legacy))
    // HYDRATE (v43): a history load rebuilds the live quote cache from the
    // stored rows, so a re-emit (or a same-run reload through a path that
    // builds a message without its quote) keeps it. Reactions need no such
    // step: the stored per-emoji aggregates ride the rows themselves, and the
    // sender-keyed live map cannot be rebuilt from aggregates — it is only
    // the cache for reactions whose store write has not landed yet.
    for (const m of mapped) {
      if (m.waId && m.quoted) this.rememberQuoted(m.waId, m.quoted)
    }
    return mapped
  }

  /**
   * One synced-store row → the UI message (media handles + group speaker
   * prefix + this run's live reactions / remembered quote). Shared by the
   * thread read and the reaction re-emit so the two never drift.
   */
  private storeRowToMessage(jid: string, m: WaStoreMessage, legacy: ReadonlySet<string>): WhatsAppMessage {
    const group = isGroupJid(jid)
    const media = mapMediaKind(m.mediaType)
    const caption = m.content || ''
    const author = this.authorOfRow(m, legacy)
    const byAgent = author === 'agent'
    let text = caption
    if (group) {
      const who = this.groupSpeakerLabel(m, jid)
      // Prefix the speaker even for a media-only line so the group transcript
      // stays attributable; a bare media message shows "Name:" + the chip.
      text = caption ? `${who}: ${caption}` : media ? `${who}:` : ''
    }
    // Sender attribution persisted at write time (v39): contact rows carry the
    // sender JID/name so a restart needs no re-resolution. Owner/agent rows
    // carry their authored kind for the UI badge without inference.
    const senderJid = m.fromMe ? undefined : m.sender
    const quoted = m.quoted ? this.storedQuote(jid, m.quoted) : undefined
    return this.withLiveMeta({
      jid,
      direction: m.fromMe ? ('outbound' as const) : ('inbound' as const),
      text,
      createdAt: m.timestamp || Date.now(),
      authorKind: author,
      ...(senderJid ? { senderJid: senderJid.includes('@') ? senderJid : this.resolveGroupSender(jid, senderJid) } : {}),
      ...(byAgent ? { byAgent: true } : {}),
      ...(m.id ? { waId: m.id } : {}),
      ...(media ? { media } : {}),
      ...(m.filename ? { mediaFilename: m.filename } : {}),
      // The stored quote + reactions (v43): the sender JID re-resolves to a
      // display name here, so the renderer shows who was quoted even after a
      // restart. withLiveMeta keeps these — the live maps only fill what the
      // store could not hold.
      ...(quoted ? { quoted } : {}),
      ...(m.reactions ? { reactions: m.reactions } : {})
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
    if (!waId) return null
    const resolved = normalizeJid(jid)
    // Best-effort row lookup for the true media kind + original filename.
    const row = this.readStoreMessages(resolved, 500)?.find((r) => r.id === waId)
    const hintKind = row?.mediaType || undefined
    const hintFilename = row?.filename || undefined
    // Media WhatsApp itself released (the bridge declines it as stale: 403/410,
    // "incomplete media information", a hash mismatch) can only fail again —
    // asking for it costs a full bridge round trip PLUS the media-retry
    // timeout, and a group full of month-old photos is hundreds of those at
    // once. A media that failed for a TRANSIENT reason (timeout, socket) is
    // still worth a retry, so only the definitive case is skipped.
    const known = WhatsAppMcpRuntime.getFailedMedia(resolved, waId)
    const released = known ? isStaleMediaDecline(known.reason ?? '') : false
    try {
      const got = await this.fetchMedia(resolved, waId, {
        kind: hintKind,
        filename: hintFilename,
        force: !released
      })
      if (!got) return null
      // Reuse fetchMedia's cached preview for an in-cap IMAGE instead of
      // re-reading + re-base64'ing the whole file a second time (the view cap
      // is 48 MiB, the preview cap 16 MiB — only reuse when the preview IS the
      // whole file at the same mime). Images only: a video/sticker preview is
      // a STILL FRAME, not the file, and must never stand in for it.
      const name = got.name || row?.filename?.trim() || basename(got.path)
      const mediaType = got.kind || (row?.mediaType ?? '')
      const mime = got.previewMime || guessMediaMime(name, mapMediaKind(mediaType))
      if (got.preview && got.kind === 'image' && got.previewMime === mime) {
        return {
          kind: mapMediaKind(mediaType) ?? kindFromMime(mime),
          mime,
          dataUrl: got.preview,
          ...(name ? { name } : {})
        }
      }
      const buf = await readFile(got.path)
      if (!buf.length || buf.length > MAX_VIEW_MEDIA_BYTES) return null
      const kind = mapMediaKind(mediaType) ?? kindFromMime(mime)
      return {
        kind,
        mime,
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        ...(name ? { name } : {})
      }
    } catch (err) {
      log.warn('whatsapp media view download failed', err)
      return null
    }
  }

  isConnected(): boolean {
    return this.statusValue === 'connected' && this.runtime !== null && this.runtime.isRunning()
  }

  /**
   * Owner-authored text sent through the WhatsApp workspace (desktop composer).
   * NOTE: this is NOT the agent relay path — an owner relay is an owner
   * instruction to the agent, and the reply the agent then produces is agent-origin,
   * which is what the interface contract wants (the contact must not read it as the
   * owner typing).
   */
  async sendMessage(jid: string, text: string, opts: { replyTo?: string } = {}): Promise<boolean> {
    const body = text.trim()
    if (!body) return false
    const resolved = normalizeJid(jid)
    const replyToSender = opts.replyTo ? this.recentSenders.get(opts.replyTo) : undefined
    return this.send(resolved, this.withSignature(body), {
      ...(opts.replyTo ? { replyTo: opts.replyTo, ...(replyToSender ? { replyToSender } : {}) } : {}),
      origin: 'owner'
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
    if (res.ok) {
      // whatsmeow does not echo our own reaction back as an event, so record
      // it here: the chip shows live, persists via applyReaction, and the
      // target re-emits with fresh chips. Idempotent per sender — a later
      // bridge event for the same reaction is a no-op overwrite.
      this.applyReaction({
        type: 'reaction',
        chatJid: chat,
        sender: this.me?.jid ?? '',
        senderName: this.ownerName(),
        fromMe: true,
        targetId: target,
        emoji,
        timestamp: Date.now()
      })
    }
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
    // A media reply quotes the triggering message (Item 4), like send() does.
    const quoted = this.resolveQuoted(resolved, opts.replyTo)
    this.emitMessage(
      {
        jid: resolved,
        direction: 'outbound',
        text: caption || `[${opts.type}]`,
        createdAt: Date.now(),
        byAgent: true,
        ...(res.id ? { waId: res.id } : {}),
        ...(media ? { media } : {}),
        ...(opts.fileName ? { mediaFilename: opts.fileName } : {}),
        ...(quoted ? { quoted } : {})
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
      this.upsertGroupContact(gjid, info.subject, info.count, undefined, JSON.stringify(info))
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
    // The bridge's pause set is the single source of truth; the worker mirrors it.
    this.withMaster('pause', (m) => m.setPaused(jid, paused, 'owner'))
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
    const keptName = keptRealName(existing?.name)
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

  private upsertGroupContact(
    groupJid: string,
    subject?: string,
    participantCount?: number,
    lastActiveAt?: number,
    rosterJson?: string
  ): boolean {
    if (!isGroupJid(groupJid)) return false
    const existing = this.contactMap.get(groupJid)
    // A group is INACTIVE (held) by default (paused ⇔ not active) so the agent
    // stays silent until summoned. A NEW group starts held.
    if (!existing && !this.paused.has(groupJid)) this.paused.add(groupJid)
    const name = subject?.trim() || existing?.name || 'Group chat'
    // Roster: prefer fresh JSON from this call, else reuse whatever the last
    // refresh cached, so a periodic contact re-sync (subject/name only) never
    // wipes the roster the attribution index rehydrates from.
    const cached = this.groupInfoCache.get(groupJid)
    const roster: string | undefined = rosterJson ?? (cached ? JSON.stringify(cached) : existing?.rosterJson)
    const contact: WhatsAppContact = {
      jid: groupJid,
      name,
      status: 'engaged',
      lastActiveAt: lastActiveAt ?? existing?.lastActiveAt ?? Date.now(),
      paused: this.paused.has(groupJid),
      quarantined: this.quarantined.has(groupJid),
      kind: 'group',
      participantCount: participantCount ?? existing?.participantCount,
      display: participantCount ? `${participantCount} members` : existing?.display ?? 'Group',
      ...(roster ? { rosterJson: roster } : {})
    }
    this.contactMap.set(groupJid, contact)
    this.persistContact(contact)
    return true
  }

  /**
   * Upsert a privacy-`@lid` DM from the synced store. Same shape as a phone DM
   * but never derives phone/country from the LID (that is the wrong-country
   * bug — see `jidMeta`); the real name resolves through the store name, a
   * previously-kept/learned name, or the neutral LID label. Returns true when
   * the contact was created or its recency/name moved (caller emits).
   */
  private upsertLidContact(rawJid: string, storeName?: string, lastActiveAt?: number): boolean {
    const jid = normalizeJid(rawJid)
    if (!isLidJid(jid)) return false
    const existing = this.contactMap.get(jid)
    const keptName = keptRealName(existing?.name)
    const cleanStore = storeName && !isNumericName(storeName) ? storeName.trim() : undefined
    const name = cleanStore || keptName || this.computeDisplay(jid)
    const at = lastActiveAt || existing?.lastActiveAt || Date.now()
    const prev = existing ? `${existing.name}|${existing.lastActiveAt}` : ''
    const contact: WhatsAppContact = {
      jid,
      name,
      status: 'engaged',
      lastActiveAt: at,
      paused: this.paused.has(jid),
      quarantined: this.quarantined.has(jid),
      kind: 'dm',
      lid: jid,
      display: this.computeDisplay(jid, name)
    }
    this.contactMap.set(jid, contact)
    this.persistContact(contact)
    return prev !== `${name}|${at}`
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
    return computeContactDisplay(jid, name)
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

  /**
   * Transport health beyond the coarse status. `connected` is only HEALTHY when
   * the supervised heartbeat is fresh and the Go client itself reports its
   * socket connected; a bridge build without heartbeats reads as UNPROVEN.
   */
  transportHealth(now = Date.now()): 'healthy' | 'degraded' | 'reconnecting' | 'stalled' | 'offline' | 'auth_required' | 'unproven' {
    if (this.statusValue === 'logged_out' || this.statusValue === 'qr') return 'auth_required'
    if (this.statusValue === 'connecting') return 'reconnecting'
    if (this.statusValue !== 'connected') return 'offline'
    if (!this.heartbeatSupervised) return 'unproven'
    if (now - this.lastHeartbeatAt > HEARTBEAT_STALE_MS) return 'stalled'
    if (this.socketConnected === false) return 'reconnecting'
    if (this.healthDetail) return 'degraded'
    return 'healthy'
  }

  /** Liveness changed without a status transition: refresh UI state + health. */
  private healthChanged(): void {
    this.bus.emit('whatsapp:state', this.state())
    this.publishHealth(true)
  }

  private publishHealth(force = false): void {
    const health = this.transportHealth()
    const base = whatsAppStatusToHealth(this.statusValue)
    // Never report a bare `connected` the liveness evidence contradicts.
    const status =
      base === 'connected' && (health === 'stalled' || health === 'degraded')
        ? 'degraded'
        : base === 'connected' && health === 'reconnecting'
          ? 'retrying'
          : base
    const key = `${status}|${this.statusValue}|${health}|${this.healthDetail}`
    const now = Date.now()
    // Re-emit an unchanged state at most once a minute (keeps liveness fresh).
    if (key === this.lastHealthKey && !(force && now - this.lastHealthEmitAt > 60_000)) return
    // A transition INTO `connecting` is a (re)connect attempt — the flap signal.
    // Counted here (not in connect()) so manual + automatic + retry paths all count.
    if (this.statusValue === 'connecting' && this.lastHealthStatus !== 'connecting') this.reconnectCount++
    this.lastHealthKey = key
    this.lastHealthStatus = this.statusValue
    this.lastHealthEmitAt = now
    emitChannelHealth(this.bus, {
      channel: 'whatsapp',
      status,
      detail: this.healthDetail ? `${this.statusValue} — ${this.healthDetail}` : `${this.statusValue}${health !== 'healthy' ? ` (${health})` : ''}`,
      liveness: {
        ...(this.lastTransportAt > 0 ? { lastHeartbeatAt: this.lastTransportAt } : {}),
        ...(this.lastInboundAt > 0 ? { lastMediaAt: this.lastInboundAt } : {}),
        reconnects: this.reconnectCount,
        // Supervised once the Go bridge sends heartbeats (and the runtime's
        // watchdog restarts a wedged process); before that, `connected` is a
        // claim from the last transition, stated as unsupervised.
        supervised: this.heartbeatSupervised
      }
    })
  }

  private emitContacts(): void {
    if (this.contactsEmitTimer) return
    this.contactsEmitTimer = setTimeout(() => {
      this.contactsEmitTimer = null
      this.bus.emit('whatsapp:contacts', this.contacts())
    }, 250)
    this.contactsEmitTimer.unref?.()
  }

  private emitMessage(m: WhatsAppMessage, waId?: string): boolean {
    // Remember a live message's quote in the live cache AND persist it with
    // the row (see `persistMessage` → the v43 quoted columns), so a reaction
    // re-emit or a same-run history reload keeps the quote instead of
    // dropping it (see `withLiveMeta`).
    if (waId && m.quoted) this.rememberQuoted(waId, m.quoted)
    const isNew = this.persistMessage(m, waId)
    if (isNew) this.bus.emit('whatsapp:message', m)
    // UNIFIED INGESTION (E1, §4 + §8): archive the message (complete,
    // untruncated) into the canonical source-event store with its EXACT
    // contact/group scope. Only on genuinely new rows (dedup-safe), never on
    // a backfill replay of an already-persisted row — though even a double
    // archive is idempotent via the eventId key. Fire-and-forget: never
    // throws, never blocks the bridge.
    if (isNew) {
      try {
        this.archiveToUnifiedStore(m, waId)
      } catch (err) {
        swallow(err, 'whatsapp.archive_to_unified_store_failed')
      }
    }
    return isNew
  }

  /**
   * Archive one WhatsApp message into the unified source-event store (§4.1).
   *
   * Scope resolution ( §2.2–2.4, §3):
   *   • group JID (`@g.us`) → group graph, author = sender push-name when known
   *   • DM JID → that contact's personal graph (stable JID, not display name)
   *   • `byAgent` outbound → speakerType 'agent', else contact 'user'
   *   • owner's own `fromMe` non-agent sends → speakerType 'owner'
   *
   * The eventId (`wa:<jid>:<waId|hash>`) makes replays idempotent; the
   * backfill path reuses emitMessage so history sync is covered with no
   * separate hook. Also advances the per-scope UKG ingestion cursor (§4.3).
   */
  private archiveToUnifiedStore(m: WhatsAppMessage, waId?: string): void {
    const ingestion = this.deps.ingestion
    if (!ingestion) return
    const text = m.text ?? ''
    if (!text.trim()) return
    const jid = normalizeJid(m.jid)
    if (!jid || isBroadcastJid(jid)) return
    const group = isGroupJid(jid)
    // Author for group messages: the sender prefix ("Alice: …") when present.
    let speakerName: string | undefined
    let speakerId: string | undefined
    if (group) {
      const match = /^([^:\n]{1,40}):\s/.exec(text)
      if (match?.[1]) speakerName = match[1].trim()
    } else {
      speakerName = this.contactMap.get(jid)?.name?.trim() || undefined
      speakerId = jid
    }
    const fromAgent = m.byAgent === true
    ingestion.ingest({
      eventId: waId ? `wa:${jid}:${waId}` : `wa:${jid}:${m.createdAt}:${text.length}`,
      workspace: 'whatsapp',
      conversationId: jid,
      sourceChannel: 'whatsapp',
      sourceType: m.direction === 'inbound' ? 'user_message' : 'assistant_response',
      ...(speakerId ? { speakerId } : {}),
      speakerType: fromAgent ? 'agent' : m.direction === 'inbound' ? 'user' : 'owner',
      ...(speakerName ? { speakerName } : {}),
      ...(group ? { groupId: jid } : { contactId: jid }),
      timestamp: m.createdAt || Date.now(),
      contentFormat: 'text',
      content: text,
    })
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


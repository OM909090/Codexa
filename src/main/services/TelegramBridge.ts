import { Bot, GrammyError, HttpError, type Context } from 'grammy'
import { run, type RunnerHandle } from '@grammyjs/runner'
import { fetch as undiciFetch, FormData as UndiciFormData } from 'undici'
import { readFile } from 'node:fs/promises'
import { randomInt } from 'node:crypto'
import { basename, extname } from 'node:path'
import { Agent as HttpsAgent } from 'node:https'
import { createLogger, logEvent } from '@shared/logger'
import type { AgentEvent, ChannelHealth } from '@shared/types'
import type { ChatAttachment } from '@shared/ipc'
import { transcribe, DEFAULT_STT_MODEL } from '../voice/stt/SpeechToText'
import type { IChatService, IConfigService, IEventBus, IProviderService, ITelegramService, TelegramPersistence } from '../contracts'
import {
  handleModelCommand,
  renderContextReport,
  type ContextSnapshot
} from './messaging/chatCommands'
import type { PathValidator } from '../security/PathValidator'
import { readResponseCapped, SafeFetchError } from '../security/SafeFetch'
import { reportError } from '../core/ErrorReporter'
import { emitChannelHealth } from '../core/channelHealth'
import { changedUnder } from '../core/settingsDiagnostics'
import { CONTACT_ERROR_MESSAGE, contactStopNotice } from './contactMessages'
import { deriveReplyStyle, renderReplyStyleBlock } from '@shared/replyStyle'
import { allowlistPermits } from './allowlist'
import { summarizeToolCall, buildStreamStatus } from './messaging/stepStream'
import { isNoReply } from './whatsapp/waContext'
import { ReconnectPolicy, raceWithTimeout } from './messaging/lifecycle'
import { swallow } from '@shared/swallow'
import { redactSecretsInText } from '../security/EnvScrubber'

const log = createLogger('telegram')

const TG_MAX = 4096
/** Upper bound on inbound text handed to the agent. Telegram caps text at 4096,
 *  but inbound bridge messages bypass IPC's security.clamp (they call
 *  chat.start directly), so clamp defensively as a second line of defense. */
const MAX_INBOUND_CHARS = 8000
/** Cap on an inbound IMAGE (photo / image document) we download + forward to
 *  the vision model. Larger media is skipped (the agent still gets the text
 *  label). The provider normalizer downscales anyway; this only bounds the
 *  download. */
const MAX_INBOUND_IMAGE_BYTES = 16 * 1024 * 1024
/**
 * Rolling per-chat window of the OWNER's inbound message texts, used to measure
 * the register their replies should match (`@shared/replyStyle`).
 *
 * Telegram has no message table of its own — history lives only inside
 * ChatService's memory window, which the bridge cannot read — so the samples are
 * accumulated here as messages arrive. That means the profile warms up over a
 * session rather than being available on the very first message, which is the
 * correct trade: measuring 3 messages would produce a confident wrong number.
 */
const STYLE_SAMPLE_DEPTH = 40
/** Bound on chats holding a sample window. */
const MAX_STYLE_CHATS = 200

/**
 * OUTBOUND upload resilience (media send). The upload transport is the flakiest
 * call this bridge makes: a buffered multipart POST over a long-lived TLS
 * connection, where any blip surfaces as undici's generic `fetch failed`
 * (wrapping ECONNRESET / EPIPE / socket hang up / TLS reset). A single attempt
 * meant one blip = a failed send, while a plain TEXT reply (a tiny JSON body)
 * almost always survived — the reported asymmetry where an image needed six tries.
 *
 * Attempts are bounded BY A TOTAL DEADLINE as well as a count, so a genuinely
 * stalled connection cannot hold the tool open for attempts × per-attempt
 * timeout. The per-attempt ceiling stays generous so a legitimately large video
 * on a slow uplink is not cut short.
 */
const UPLOAD_ATTEMPTS = 3
const UPLOAD_ATTEMPT_TIMEOUT_MS = 120_000
const UPLOAD_TOTAL_BUDGET_MS = 300_000
/** Backoff before retry N (index 0 = after the first failure). */
const UPLOAD_BACKOFF_MS = [800, 2_000]
/** Cap on how long we will honour a Telegram 429 `retry_after`. */
const MAX_RETRY_AFTER_MS = 30_000

/** Bound the startup receive-capability probe (getMe / webhook check) so a dead
 *  or slow network can't hang bot startup indefinitely. */
const STARTUP_PROBE_TIMEOUT_MS = 10_000

/** Steady interval (ms) between periodic liveness probes once running. */
const HEALTH_MONITOR_INTERVAL_MS = 60_000
/** Delay (ms) to the FIRST liveness probe after start — short, so a transient
 *  boot-time network blip (getMe failing before the network is ready) recovers
 *  to connected within seconds instead of waiting a full interval. */
const HEALTH_MONITOR_FIRST_MS = 15_000
/** Consecutive failed reachability probes (startup counts as the first) before
 *  the monitor escalates to a single `telegram.unreachable` error report — so a
 *  brief blip that recovers by the next tick never cries wolf. */
const UNREACHABLE_ESCALATE_TICKS = 3

/**
 * Grace window after launching the long-poll runner before the channel is allowed
 * to report `connected`.
 *
 * `run()` returning tells us NOTHING about inbound flow — it just wires a
 * generator and returns. That is why `restartPolling` used to publish a green dot
 * on every restart while a competing poller kept every `getUpdates` at 409:
 * `connected → 409 → retrying → 45s → connected …` forever, with zero throughput.
 *
 * The protocol makes a cheap, non-speculative confirmation possible instead:
 * Telegram rejects a conflicting `getUpdates` IMMEDIATELY (one round-trip), and
 * grammY's runner flips `isRunning()` to false the instant its polling task
 * rejects. So a runner still running several seconds after launch is *observed*
 * evidence that a long-poll is established and unconflicted — not a guess.
 */
const POLL_CONFIRM_MS = 5_000

/** Bound the conflict pre-probe (`getUpdates` with timeout: 0). */
const CONFLICT_PROBE_TIMEOUT_MS = 15_000

/**
 * How long to leave a re-registered webhook alone before deleting it again, and
 * how many times to delete it at all.
 *
 * `verifyReceivable` runs from the 60s liveness monitor, and it deletes any
 * webhook it finds. If ANOTHER integration legitimately owns this bot token and
 * re-registers its webhook, that turned Codexa into a participant in an endless
 * tug-of-war over someone else's integration — deleting their webhook every
 * minute, forever. Clearing a *stray* webhook is right (this app is polling-only);
 * fighting an actively-maintained one is not, so we stop and escalate to the
 * operator instead.
 */
const WEBHOOK_CLEAR_COOLDOWN_MS = 10 * 60_000
const MAX_WEBHOOK_CLEARS = 2

/** Documents the attachment gateway can turn into model-readable input: PDFs
 *  (text extracted) and text/code/config (inlined). Other binaries (audio /
 *  video / archives sent as a document) are NOT forwarded — they stay a text
 *  label, exactly as before, so the bridge never earns a provider rejection. */
const FORWARDABLE_DOC_MIME =
  /^(application\/pdf|text\/|application\/(json|xml|javascript|typescript|x-yaml|yaml|x-sh)|application\/[a-z0-9.+-]*\+(json|xml))/i
function isForwardableDocument(mime: string, name: string): boolean {
  const m = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (m) return FORWARDABLE_DOC_MIME.test(m)
  return /\.(pdf|txt|md|markdown|json|xml|csv|tsv|log|ya?ml|toml|ini|cfg|conf|ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|c|h|cpp|cc|hpp|cs|php|swift|sh|bash|sql|html?|css|scss|less)$/i.test(
    name
  )
}

/**
 * Flatten a fetch rejection into an ACTIONABLE message by walking its `cause`
 * chain. undici rejects with a bare `TypeError: fetch failed` and hides the real
 * reason (ECONNRESET, EPIPE, socket hang up, TLS reset, DNS) underneath — which
 * is why an upload failure was reported as the diagnostically useless
 * "upload failed: fetch failed". PURE, so it is directly unit-testable.
 */
/** Redact any Telegram Bot API token embedded in a URL or error string. PURE. */
export function redactTelegramToken(text: string): string {
  return redactSecretsInText(text)
    .replace(/\/bot[^/\s]+\//gi, '/bot[REDACTED]/')
    .replace(/\bbot\d+:[A-Za-z0-9_-]{10,}\b/g, 'bot[REDACTED]')
}

/** Validate Telegram `getFile().file_path` against path traversal and URL injection. PURE. */
export function sanitizeTelegramFilePath(filePath: string): string | null {
  const trimmed = (filePath ?? '').trim()
  if (!trimmed || trimmed.length > 512) return null
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('#')) return null
  if (!/^[A-Za-z0-9_./-]+$/.test(trimmed)) return null
  const segments = trimmed.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  return trimmed
}

export function describeFetchFailure(err: unknown): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  let cur: unknown = err
  while (cur !== null && cur !== undefined && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur)
    const e = cur as { message?: unknown; code?: unknown; cause?: unknown }
    const message = typeof e.message === 'string' ? e.message.trim() : ''
    const code = typeof e.code === 'string' ? e.code.trim() : ''
    const label = code && message ? `${message} (${code})` : code || message
    if (label && !parts.includes(label)) parts.push(label)
    cur = e.cause
  }
  if (parts.length === 0) {
    const s = String(err).trim()
    return redactTelegramToken(s || 'unknown error')
  }
  return redactTelegramToken(parts.join(' <- '))
}

/** Transport-failure signatures that indicate a TRANSIENT blip worth retrying. */
const TRANSIENT_FETCH_SIGNATURES = [
  'econnreset',
  'epipe',
  'econnrefused',
  'econnaborted',
  'etimedout',
  'ehostunreach',
  'enetunreach',
  'enetdown',
  'eai_again',
  'enotfound',
  'socket hang up',
  'other side closed',
  'premature close',
  'stream closed',
  'terminated',
  'fetch failed',
  'network',
  'tls',
  'timeout',
  'aborted'
]

/**
 * Whether a fetch rejection is a TRANSIENT transport failure (retry is likely to
 * succeed) rather than a permanent/programming error. Matches against the whole
 * cause chain, because undici's outermost message is the generic "fetch failed".
 * A malformed-URL TypeError or a pre-flight config error does not match. PURE.
 */
export function isTransientFetchError(err: unknown): boolean {
  const haystack = describeFetchFailure(err).toLowerCase()
  return TRANSIENT_FETCH_SIGNATURES.some((sig) => haystack.includes(sig))
}

/**
 * Whether a Bot API HTTP status is worth retrying: 429 (rate limited) and 5xx
 * (server-side). Any other 4xx is a PERMANENT client error — a bad chat id, a
 * revoked token, a file the API rejects — where retrying only burns time and
 * re-sends. PURE.
 */
export function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status >= 500
}

/**
 * The ARGUMENT of a slash command — everything after the command word.
 *
 * grammY routes `/model` to the handler but does not split the argument off, and
 * in a GROUP Telegram addresses commands as `/model@YourBot`, so a naive
 * `text.slice('/model '.length)` breaks the moment the bot is in a group. PURE.
 */
export function stripCommand(text: string): string {
  const match = /^\/[A-Za-z_]+(?:@\S+)?\s*([\s\S]*)$/.exec((text ?? '').trim())
  return (match?.[1] ?? '').trim()
}

/** Extract Telegram's `parameters.retry_after` (seconds) as capped ms, if present. */
function retryAfterMs(body: unknown): number | null {
  if (!body || typeof body !== 'object') return null
  const params = (body as { parameters?: unknown }).parameters
  if (!params || typeof params !== 'object') return null
  const secs = (params as { retry_after?: unknown }).retry_after
  if (typeof secs !== 'number' || !Number.isFinite(secs) || secs <= 0) return null
  return Math.min(Math.round(secs * 1000), MAX_RETRY_AFTER_MS)
}

/** Best-effort MIME from a filename extension for outbound uploads. Telegram
 *  also infers the type from the filename/content, so this only sharpens the
 *  hint; unknown extensions fall back to a generic binary type. */
function mimeForFilename(name: string): string {
  const ext = extname(name).slice(1).toLowerCase()
  const map: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
    mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', flac: 'audio/flac',
    pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
    json: 'application/json', xml: 'application/xml', csv: 'text/csv', txt: 'text/plain',
    md: 'text/markdown', markdown: 'text/markdown', log: 'text/plain', yml: 'text/yaml', yaml: 'text/yaml',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript'
  }
  return map[ext] || 'application/octet-stream'
}

/**
 * The verdict of a receive-capability check. `status`/`detail` drive the health
 * dot; the three booleans let the caller pick the right RECOVERY, which the old
 * single-status return could not express:
 *
 *   reachable  — Telegram answered `getMe` at all (drives the outage escalation).
 *   conflict   — another consumer of this bot token holds the `getUpdates`
 *                long-poll. Recoverable, but only on a LONG backoff.
 *   authFailed — the token itself was rejected. NOT recoverable by retrying.
 */
interface ReceiveCheck {
  status: ChannelHealth['status']
  detail?: string
  reachable: boolean
  conflict?: boolean
  authFailed?: boolean
}

/**
 * Telegram bot bridge. Incoming text messages become `telegram`-workspace agent
 * turns; the streamed assistant reply for that task is collected and sent back
 * to the originating chat. Enabled + tokened via Settings; reconfigured live.
 */
export class TelegramBotService implements ITelegramService {
  private bot: Bot | null = null
  private runner: RunnerHandle | null = null
  /** Forced-IPv4 HTTPS agent for the Telegram API client (see {@link start}). */
  private tgAgent: HttpsAgent | null = null
  private unsubBus: (() => void) | null = null
  private readonly taskChat = new Map<string, number>()
  private readonly taskBuf = new Map<string, string>()
  /** Per-chat rolling window of the owner's own inbound texts, newest last —
   *  the sample set the reply-style profile is measured from. */
  private readonly styleSamples = new Map<number, string[]>()
  /** Latest `context_breakdown` per chat, for `/context`. Kept per CHAT rather
   *  than per task because the command is asked between turns, when the task that
   *  produced the reading is already finished and cleaned up. */
  private readonly contextByChat = new Map<number, ContextSnapshot>()
  /** Per-task live "status" message that streams the agent's steps to the chat:
   *  ONE message we EDIT as tool calls happen, so the user sees live progress
   *  without a flood of messages. Cleared on done/error/reset. */
  private readonly taskStream = new Map<
    string,
    { chatId: number; messageId: number | null; steps: string[]; timer: ReturnType<typeof setTimeout> | null; dead?: boolean }
  >()
  /** Most recent chat id we heard from — the default recipient for media sends
   *  now that the session is no longer scoped by chat id. */
  private lastChatId: number | null = null
  private activeToken = ''
  private activeEnabled = false
  /** Pending polling-restart timer (after a transient runner failure). */
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  /** Per-task IDLE watchdog timers: re-armed on every progress event (see
   *  bumpWatchdog), so they fire ONLY when a task goes fully silent for the whole
   *  window (crash / dropped event / truly stuck) — never on a long-but-active
   *  task. On fire they force-clean up + send a fallback so bookkeeping can't leak
   *  and the user still gets a reply. */
  private readonly taskWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()
  /** Idle window (no agent events for this long ⇒ the task is considered stuck). */
  private static readonly TASK_WATCHDOG_MS = 5 * 60_000
  /** Debounce (ms) between live status-message edits — Telegram rate-limits
   *  edits, so rapid tool calls are coalesced into at most one edit per window. */
  private static readonly STREAM_DEBOUNCE_MS = 1200
  /** Cap per-task reply-buffer growth. A runaway/looping agent could otherwise
   *  stream unbounded `text_delta` into taskBuf and exhaust memory before
   *  done/error fires. Once hit we stop appending and mark the reply truncated. */
  private static readonly MAX_TASK_BUF_CHARS = 64_000
  private static readonly TRUNCATION_MARKER = '\n…[reply truncated]'
  /** Throttle (ms) for the `allowAll` security warning so an open bot never
   *  floods the log on every inbound message while still surfacing the risk. */
  private lastAllowAllWarn = 0
  /** Last channel-health `status|detail` we emitted, so {@link setHealth} only
   *  fires on a REAL transition — the dot flips to degraded on send/task
   *  failures and back to connected on recovery, instead of showing a permanent
   *  green "connected" while every message silently fails. */
  private lastHealthKey = ''
  /**
   * Liveness proof for the `ChannelHealth.liveness` evidence (probe 3).
   *
   * `setHealth` stamps these into every emission so `connected` carries its
   * proof instead of being a stale echo: the last successful reachability
   * probe (`verifyReceivable`), the last inbound message that actually flowed,
   * and the poll-restart count as the flap signal. `supervised` is true while
   * the 60s health monitor is armed — somebody WILL notice if this dies.
   */
  private lastProbeAt = 0
  private lastInboundAt = 0
  /** Throttle (ms) for bot.catch API/network degradation reports so a flaky
   *  connection can't spam the error toast on every failed call. */
  private lastCatchReport = 0
  /** Periodic liveness-probe timer (self-rescheduling). Null when not running.
   *  This is what makes the health dot RECOVER on its own after a transient
   *  outage and flip to degraded/retrying on a real mid-session break, instead
   *  of freezing on whatever state boot happened to observe. */
  private healthTimer: ReturnType<typeof setTimeout> | null = null
  /** Guards against overlapping probes if one getMe/webhook call runs long. */
  private healthTickInFlight = false
  /** Consecutive failed reachability probes (getMe). Escalates to an error only
   *  once it crosses {@link UNREACHABLE_ESCALATE_TICKS}. Reset on recovery. */
  private consecutiveUnreachable = 0
  /** Whether the current unreachable outage has already been reported (so we
   *  report ONCE per outage, re-armed when reachability returns). */
  private unreachableReported = false
  /** Throttle (ms) for the webhook-conflict report so a persistent conflict
   *  re-probed on the monitor can't spam the error contract every tick. */
  private lastWebhookConflictReport = 0
  /** How many times we have deleted a webhook off this token, and when we last
   *  did — see {@link MAX_WEBHOOK_CLEARS}. */
  private webhookClears = 0
  private lastWebhookClearAt = 0
  /**
   * Escalating recovery schedule for a POLLING CONFLICT.
   *
   * The old handling was a FIXED 45s retry with no attempt counter, no escalation
   * and no error report — so a genuinely persistent conflict (a second Codexa
   * instance, a dev copy, a script sharing the bot token) produced an unbounded
   * silent loop that looked like a flickering status dot. `baseMs` stays above
   * Telegram's ~30s long-poll window so a retry can never collide with our own
   * just-superseded poll, and the schedule grows (45s → 90s → 180s → 300s
   * forever) so two instances fighting over one token de-synchronise instead of
   * livelocking.
   */
  private readonly pollRecovery = new ReconnectPolicy({
    // HIGH-PRIORITY lane (Oct 2026): Codexa shares this bot token with the
    // OpenClaw gateway, so the conflict pre-probe almost always finds the poll
    // HELD. Retry FAST past Telegram's ~30s long-poll window (not 45s — the
    // first retry is the one most likely to win the race), then ESCALATE hard
    // to a long cooldown with heavy jitter so the two apps de-synchronise
    // instead of livelocking in lockstep. Bounds are jitter-safe: even the
    // lowest jittered delay stays above the 30s window, and the cooldown floor
    // stays above the fast-phase ceiling so the schedule keeps growing.
    baseMs: 38_000,
    maxFastMs: 150_000,
    fastAttempts: 3,
    cooldownMs: 5 * 60_000,
    jitter: 0.3
  })
  /** One-shot latch for the persistent-conflict report. */
  private conflictReported = false
  /** Pending poll-confirmation timer (see {@link POLL_CONFIRM_MS}). */
  private confirmTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * Latched when Telegram rejects the TOKEN itself (401/403). Retrying an invalid
   * credential can never succeed, so this stops the restart loop entirely and
   * surfaces an unrecoverable error instead. Previously a revoked token took the
   * generic 5s path and retried forever, reporting only `retrying` — the one case
   * where "keep trying" is definitively wrong. Cleared by `stop()`, so a token
   * change (which goes through `reconfigure` → stop → start) re-arms it.
   */
  private authFailed = false
  private authReported = false
  /**
   * Monotonic start generation. `start()` has an `await` before it publishes its
   * bot/runner, so a concurrent `settings:changed` could create a second bot whose
   * runner assignment orphaned the first — leaving an unstoppable poller and a
   * permanent 409. Every `start()` claims a generation; a superseded one bails
   * without launching. Mirrors WhatsApp's `connGen`.
   */
  private startGen = 0
  /**
   * Per-chat replies that could not be delivered, oldest first.
   *
   * Telegram's send path retried 3× over ~2.4s and then DISCARDED the reply: the
   * owner asked something, the agent did the work, and the answer was thrown away
   * because of a few seconds of network trouble. Queued here and re-sent once the
   * API answers again. In-memory (unlike WhatsApp's durable outbox) because the
   * grammy runner re-polls on restart anyway and a Telegram outage is measured in
   * seconds, not the hours an unpaired WhatsApp socket can be down.
   */
  private readonly outbox = new Map<number, string[]>()
  private outboxTimer: NodeJS.Timeout | null = null
  private flushingOutbox = false
  /** Re-entrancy guard for {@link armOutboxFlush} — see the comment there. */
  private outboxArming = false
  /** Max queued chunks per chat before the oldest is dropped. */
  private static readonly MAX_QUEUED_PER_CHAT = 40
  /** Backoff between outbox flush attempts. */
  private static readonly OUTBOX_RETRY_MS = 15_000

  constructor(
    private readonly config: IConfigService,
    private readonly chat: IChatService,
    private readonly bus: IEventBus,
    private readonly paths?: PathValidator,
    /** Model registry + context-window authority, for the in-chat `/model` and
     *  `/context` commands. OPTIONAL so existing test doubles that construct the
     *  bridge with four arguments keep compiling; the commands degrade to a clear
     *  "not available" reply when it is absent rather than throwing mid-handler. */
    private readonly provider?: IProviderService,
    /** Durable relay outbox (F-12). When present, queued replies — the ones that
     *  already exhausted their retries mid-outage — are persisted per chat and
     *  restored on start, so a restart no longer silently drops them. Null/absent
     *  keeps the pre-existing in-memory-only behaviour for tests/null-db builds. */
    private readonly outboxStore?: TelegramPersistence | null
  ) {}

  /**
   * Unified-ingestion entry point (§9, E2). Set post-construction by the
   * composition root. Absent (tests, null-db builds) ⇒ no-op.
   */
  ingestion?: {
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

  async start(): Promise<void> {
    // Restore the durable relay outbox FIRST, before any enabled/token checks —
    // a restart mid-outage must not silently drop a reply the owner was waiting
    // on (F-12). The in-memory outbox is restored from the store; flushing still
    // waits for a live bot.
    this.restoreOutbox()
    const tg = this.config.get().telegram
    if (!tg.enabled || !tg.botToken) {
      log.info('telegram disabled or no token; not starting')
      return
    }
    if (this.bot) return
    // Claim the start slot SYNCHRONOUSLY. `start()` awaits `verifyReceivable()`
    // before it assigns `activeToken`/`activeEnabled`, and `onSettingsChanged`
    // calls it fire-and-forget — so a second `settings:changed` arriving during
    // that await saw `this.bot` still unset by the first call's own `if (this.bot)`
    // check only by luck, and once past it created a SECOND Bot + runner. The
    // second assignment to `this.runner` then orphaned the first poller, which
    // kept long-polling the same token forever: a permanent 409 conflict with no
    // handle left to stop it. The generation counter makes the claim atomic.
    const gen = ++this.startGen
    const claimed = (): boolean => this.startGen === gen
    // Issue a fresh pairing code when nothing is authorised yet (replaces the old
    // trust-on-first-use pairing — see `authorize`).
    this.ensurePairingCode()
    // Re-seed any replies stranded by a previous outage BEFORE the first send so
    // a restart mid-outage re-delivers them (F-12). No-op when the durable store
    // is absent (tests/null-db) or the in-memory outbox already holds entries.
    this.restoreOutbox()

    // Force the Telegram API client onto IPv4. On some networks the IPv6 route
    // to api.telegram.org is dead (verified: `curl -6` gets no connection while
    // `curl -4` returns 302), and grammy's underlying node-fetch does NOT fall
    // back from a stalled AAAA route — which surfaced as the repeated
    // "Network request for 'getMe' failed". This mirrors the `--force-ipv4` the
    // video downloader already uses for the same reason. keepAlive reuses the
    // long-poll socket; the agent is destroyed in stop().
    this.tgAgent = new HttpsAgent({ family: 4, keepAlive: true })
    const bot = new Bot(tg.botToken, { client: { baseFetchConfig: { agent: this.tgAgent } } })
    this.bot = bot

    bot.catch((err) => {
      const e = err.error
      if (e instanceof GrammyError) log.error('telegram api error:', e.description)
      else if (e instanceof HttpError) log.error('telegram network error:', e)
      else log.error('telegram error:', e)
      // The bot is reachable enough to poll but an API/network call failed → the
      // channel is DEGRADED, not cleanly connected. Flip the health dot (so the
      // UI stops lying "connected") and report it (throttled) so a real problem
      // is visible instead of only living in the log.
      const desc = e instanceof GrammyError ? e.description : e instanceof HttpError ? 'network error' : String(e)
      this.setHealth('degraded', desc)
      const now = Date.now()
      if (now - this.lastCatchReport > 30_000) {
        this.lastCatchReport = now
        reportError(this.bus, {
          code: 'telegram.api_error',
          source: 'telegram',
          severity: 'warning',
          userMessage: 'The Telegram bot hit a network/API error and is retrying.',
          error: e instanceof Error ? e : String(e),
          recoverable: true
        })
      }
    })

    // `/pair <code>` — the ONLY way an unauthorised chat can gain access. Must be
    // registered before the generic handlers so it is reachable while unpaired.
    bot.command('pair', (ctx) => {
      const reply = this.tryPair(ctx.chat.id, ctx.message?.text ?? '')
      return ctx.reply(reply).catch((err) => swallow(err, 'telegram.reply_failed', { cmd: 'pair' }))
    })

    bot.command('start', (ctx) => {
      // Authorize BEFORE replying: an unauthorized chat should not even learn
      // the bot is online/paired. Mirror the fail-closed check used for text.
      if (!this.authorize(ctx.chat.id)) {
        log.warn('ignoring /start from unauthorized chat', ctx.chat.id)
        return ctx
          .reply('This assistant is private and not paired with this chat.')
          .catch((err) => swallow(err, 'telegram.reply_failed', { cmd: 'start' }))
      }
      return ctx.reply(
        "Codexa is online. Send me a message and I'll get to work.\n\n" +
          'Tip: send /reset (or /new) anytime to clear our context and start a fresh conversation.'
      )
    })

    // Context reset: the Telegram bridge runs ONE continuing session, so the
    // owner has no "New Task" button like the desktop UI. `/reset` (alias
    // `/new`) rolls that session — it archives the current conversation to
    // storage and starts a fresh one with a clean memory window + digest, so
    // the model stops carrying the old context. Durable identity memories and
    // the knowledge graph are intentionally left intact.
    bot.command(['reset', 'new'], (ctx) => {
      if (!this.authorize(ctx.chat.id)) {
        log.warn('ignoring /reset from unauthorized chat', ctx.chat.id)
        return ctx
          .reply('This assistant is private and not paired with this chat.')
          .catch((err) => swallow(err, 'telegram.reply_failed', { cmd: 'reset' }))
      }
      // Drop the bridge's own task bookkeeping FIRST so the abort that
      // resetConversation triggers can't surface as a spurious "(no response)"
      // reply for the superseded turn (its `done` event finds no chat mapping).
      this.clearAllTasks()
      try {
        this.chat.resetConversation('telegram', String(ctx.chat.id), { fresh: true })
        return ctx.reply('🔄 Started a fresh conversation. Previous context cleared.')
      } catch (err) {
        log.error('telegram /reset failed:', err)
        return ctx
          .reply('Sorry — I could not reset the conversation.')
          .catch((replyErr) => swallow(replyErr, 'telegram.reply_failed', { cmd: 'reset_err' }))
      }
    })

    bot.command('model', async (ctx) => {
      if (!this.authorize(ctx.chat.id)) {
        log.warn('ignoring /model from unauthorized chat', ctx.chat.id)
        await ctx
          .reply('This assistant is private and not paired with this chat.')
          .catch((err) => swallow(err, 'telegram.reply_failed', { cmd: 'model' }))
        return
      }
      const arg = stripCommand(ctx.message?.text ?? '')
      if (!this.provider) {
        await this.send(ctx.chat.id, 'Model switching is not available on this build.')
        return
      }
      try {
        const reply = await handleModelCommand({ provider: this.provider, config: this.config }, arg)
        await this.send(ctx.chat.id, reply)
      } catch (err) {
        log.error('telegram /model failed:', err)
        await this.send(ctx.chat.id, 'Sorry — I could not read or change the model.')
      }
    })

    bot.command('context', async (ctx) => {
      if (!this.authorize(ctx.chat.id)) {
        log.warn('ignoring /context from unauthorized chat', ctx.chat.id)
        await ctx
          .reply('This assistant is private and not paired with this chat.')
          .catch((err) => swallow(err, 'telegram.reply_failed', { cmd: 'context' }))
        return
      }
      const model = this.config.get().provider.model.trim()
      await this.send(ctx.chat.id, renderContextReport(this.contextByChat.get(ctx.chat.id), model))
    })

    bot.on('message:text', async (ctx) => {
      const raw = ctx.message.text
      const chatId = ctx.chat.id
      if (raw.startsWith('/')) return
      // Clamp before the turn: inbound text bypasses IPC's security.clamp.
      const text = raw.length > MAX_INBOUND_CHARS ? raw.slice(0, MAX_INBOUND_CHARS) : raw
      // Sender authorization (fail-closed). The `telegram` workspace can run
      // shell/desktop/browser tools, and a bot is reachable by anyone who knows
      // its @username — so only allow-listed chat ids may drive the agent.
      if (!this.authorize(chatId)) {
        log.warn('ignoring telegram message from unauthorized chat', chatId)
        try {
          await ctx.reply('This assistant is private and not paired with this chat.')
        } catch (err) {
          swallow(err, 'telegram.reply_failed', { kind: 'unauthorized_text' })
        }
        return
      }
      // The Telegram bot is a SINGLE-owner bridge: only the owner talks to it,
      // so every message continues ONE persistent 'telegram' session (resumed
      // across restarts by ChatService). Reply routing stays correct because we
      // map taskId → chatId in startTurn, independent of the session/memory key.
      await this.startTurn(chatId, text)
    })

    // Inbound PHOTOS → forward the image to the vision model through the SAME
    // normalized path as a screenshot. Telegram delivers several resized copies
    // of a photo; the LAST entry is the highest resolution.
    bot.on('message:photo', async (ctx) => {
      const chatId = ctx.chat.id
      if (!this.authorize(chatId)) {
        log.warn('ignoring telegram photo from unauthorized chat', chatId)
        try {
          await ctx.reply('This assistant is private and not paired with this chat.')
        } catch (err) {
          swallow(err, 'telegram.reply_failed', { kind: 'unauthorized_photo' })
        }
        return
      }
      const photos = ctx.message.photo
      const largest = photos[photos.length - 1]
      const caption = (ctx.message.caption ?? '').slice(0, MAX_INBOUND_CHARS)
      const text = caption ? `[sent a photo] ${caption}` : '[sent a photo]'
      const image = largest ? await this.downloadInbound(largest.file_id, 'image/jpeg', 'telegram-photo.jpg', 'image') : null
      await this.startTurn(chatId, text, image ? [image] : undefined)
    })

    // Inbound DOCUMENTS. An uncompressed image sent "as a file" rides the image
    // path; a PDF / text / code document rides through as kind:'file' so the
    // gateway can extract/inline it. Other binaries (audio/video/archives as a
    // document) are still not forwarded — unchanged graceful behavior.
    bot.on('message:document', async (ctx) => {
      const doc = ctx.message.document
      const mime = (doc.mime_type ?? '').split(';')[0]?.trim() ?? ''
      const name = doc.file_name ?? 'telegram-file'
      const isImage = /^image\//i.test(mime)
      if (!isImage && !isForwardableDocument(mime, name)) return
      const chatId = ctx.chat.id
      if (!this.authorize(chatId)) {
        log.warn('ignoring telegram document from unauthorized chat', chatId)
        try {
          await ctx.reply('This assistant is private and not paired with this chat.')
        } catch (err) {
          swallow(err, 'telegram.reply_failed', { kind: 'unauthorized_document' })
        }
        return
      }
      const caption = (ctx.message.caption ?? '').slice(0, MAX_INBOUND_CHARS)
      if (isImage) {
        const text = caption ? `[sent an image] ${caption}` : '[sent an image]'
        const image = await this.downloadInbound(doc.file_id, mime || 'image/png', name, 'image')
        await this.startTurn(chatId, text, image ? [image] : undefined)
        return
      }
      const text = caption ? `[sent a file: ${name}] ${caption}` : `[sent a file: ${name}]`
      const file = await this.downloadInbound(doc.file_id, mime || 'application/octet-stream', name, 'file')
      await this.startTurn(chatId, text, file ? [file] : undefined)
    })

    // Inbound VOICE NOTES + audio clips. Telegram used to have no handler at all,
    // so a voice message reached the agent as nothing — the owner "couldn't send
    // voice to the agent". Now the clip is downloaded and transcribed by the
    // LOCAL STT worker, and the transcript drives the turn (best-effort: on a
    // download/transcription failure the agent still gets a clear label).
    const onVoice = async (ctx: Context, fileId: string, mime: string, name: string, label: string): Promise<void> => {
      const chatId = ctx.chat?.id
      if (chatId === undefined) return
      if (!this.authorize(chatId)) {
        log.warn('ignoring telegram voice from unauthorized chat', chatId)
        try {
          await ctx.reply('This assistant is private and not paired with this chat.')
        } catch (err) {
          swallow(err, 'telegram.reply_failed', { kind: 'unauthorized_voice' })
        }
        return
      }
      const att = await this.downloadInbound(fileId, mime, name, 'file')
      const b64 = att?.dataUrl?.split(',')[1]
      const spoken = b64 ? await this.transcribeAudio(b64) : null
      const text = spoken ? `[voice message, transcribed] ${spoken}` : label
      await this.startTurn(chatId, text)
    }
    bot.on('message:voice', async (ctx) => {
      const v = ctx.message.voice
      await onVoice(ctx, v.file_id, v.mime_type || 'audio/ogg', 'telegram-voice.ogg', '[sent a voice message]')
    })
    bot.on('message:audio', async (ctx) => {
      const a = ctx.message.audio
      await onVoice(ctx, a.file_id, a.mime_type || 'audio/mpeg', a.file_name || 'telegram-audio', '[sent an audio clip]')
    })

    this.unsubBus = this.bus.on('agent:event', (ev) => this.onAgentEvent(ev))

    // Verify we can actually RECEIVE before claiming "connected". Launching the
    // grammy runner proves nothing about inbound flow — the #1 reason the bot
    // shows connected yet processes nothing is a webhook still registered on the
    // token: while one is set Telegram REFUSES getUpdates (409), so long-polling
    // silently receives zero updates. getMe proves the token authenticates + the
    // bot is reachable; getWebhookInfo detects the conflict. This app is
    // polling-only, so a stray webhook is always a misconfiguration we clear.
    // `probeUpdates` is safe (and essential) here: no runner of ours is polling
    // yet, so a 409 from this call can only mean ANOTHER consumer of the token
    // holds the long-poll — the conflict getMe/getWebhookInfo cannot see.
    const health = await this.verifyReceivable(bot.api, { probeUpdates: true })

    // A newer start (or a stop) superseded us while the probe was in flight.
    // Abandon this bot WITHOUT launching a runner — launching it would leave an
    // unstoppable poller fighting the current one for the same token.
    if (!claimed() || this.bot !== bot) {
      log.warn('telegram start superseded during verification; discarding this bot')
      try {
        await bot.stop()
      } catch (err) {
        swallow(err, 'telegram.superseded_bot_stop_failed')
      }
      return
    }

    this.activeToken = tg.botToken
    this.activeEnabled = tg.enabled

    // A rejected token must not start a poller at all: grammY would rethrow the
    // 401 immediately and we would loop on a credential that cannot work.
    if (health.authFailed) {
      log.error('telegram bot NOT started: token rejected')
      this.enterAuthFailed(health.detail ?? 'unauthorized')
      this.startHealthMonitor()
      return
    }

    // A KNOWN conflict must not launch a runner either. We already proved, one
    // round-trip ago, that another consumer holds this token's long-poll — so a
    // runner started now would 409 immediately, and the failure would be handled
    // twice (here and in superviseRunner), consuming two recovery attempts for one
    // event. Wait on the escalating schedule instead and re-probe before relaunching.
    if (health.conflict) {
      log.warn('telegram bot started WITHOUT polling: another consumer holds this bot token')
      this.setHealth('retrying', 'polling conflict')
      this.scheduleConflictRestart('polling conflict')
      this.consecutiveUnreachable = 0
      this.unreachableReported = false
      this.startHealthMonitor()
      return
    }

    // Long-polling runner (non-blocking).
    this.runner = run(bot)
    this.superviseRunner(this.runner)
    log.info('telegram bot started')
    // Channel-health now reflects a REAL receive-capability check, not merely
    // "runner launched": getMe proves the token authenticates and Telegram is
    // reachable, getWebhookInfo proves no webhook blocks polling, and getUpdates
    // proves no other process holds this token's long-poll. Even with all three
    // green we publish `retrying` and let schedulePollConfirm() upgrade it, so the
    // dot is only ever green over an OBSERVED surviving poll.
    if (health.status === 'connected') {
      this.setHealth('retrying', 'verifying poll')
      this.schedulePollConfirm()
    } else {
      this.setHealth(health.status, health.detail)
    }
    // Seed the reachability counter from the initial probe (a boot miss counts
    // as the first strike but does NOT report yet) and start the periodic
    // liveness monitor so the dot recovers to connected once the network is back
    // and degrades on a real mid-session break.
    this.consecutiveUnreachable = health.reachable ? 0 : 1
    this.unreachableReported = false
    this.startHealthMonitor()
  }

  /**
   * Preflight the bot's ability to RECEIVE updates before we report "connected".
   * Starting the long-poll runner says nothing about inbound, so:
   *   • getMe() confirms the token authenticates and Telegram is reachable;
   *   • getWebhookInfo() detects a registered webhook — while one is set,
   *     Telegram refuses getUpdates (409) and long-polling receives NOTHING.
   *     This app is polling-only, so we deleteWebhook() to restore inbound and
   *     report it (so the operator learns WHY the bot had gone mute). Pending
   *     updates are preserved (no drop), so queued messages still arrive.
   * Never throws: a probe failure returns a truthful `retrying`/`degraded`
   * health so the caller can still start the self-recovering runner without the
   * dot lying "connected". `api` is grammy's `bot.api` (typed structurally so
   * the probe is unit-testable with a fake). Each call is time-bounded so a dead
   * network can't hang startup.
   */
  private async verifyReceivable(
    api: {
      getMe: () => Promise<unknown>
      getWebhookInfo: () => Promise<{ url?: string }>
      deleteWebhook: () => Promise<unknown>
      getUpdates?: (args: { limit: number; timeout: number }) => Promise<unknown>
    },
    opts?: { probeUpdates?: boolean }
  ): Promise<ReceiveCheck> {
    try {
      await this.withTimeout(api.getMe(), STARTUP_PROBE_TIMEOUT_MS, 'getMe')
    } catch (err) {
      // A 401/403 is the TOKEN being rejected, not the network being down, and it
      // is the one failure that retrying cannot fix. Separating it here is what
      // stops a revoked token from looping as `retrying` forever.
      if (err instanceof GrammyError && (err.error_code === 401 || err.error_code === 403)) {
        log.error('telegram: bot token rejected by Telegram:', err.description)
        return { status: 'disconnected', detail: 'invalid bot token', reachable: true, authFailed: true }
      }
      // getMe failed = we can't reach Telegram. Do NOT fire an error report here:
      // at boot the network is often not ready for a beat (the runner + the
      // liveness monitor recover within seconds), so reporting on the FIRST miss
      // cries wolf. The monitor escalates to an error only once the outage
      // PERSISTS across several probes.
      const desc = err instanceof GrammyError ? err.description : err instanceof Error ? err.message : String(err)
      log.warn('telegram: getMe probe failed (will keep retrying):', desc)
      return { status: 'retrying', detail: 'unreachable', reachable: false }
    }
    try {
      const info = await this.withTimeout(api.getWebhookInfo(), STARTUP_PROBE_TIMEOUT_MS, 'getWebhookInfo')
      if (info?.url && this.webhookClears >= MAX_WEBHOOK_CLEARS) {
        // We have already cleared this webhook the allowed number of times and it
        // keeps coming back, so another integration is actively maintaining it.
        // Deleting it again would just continue a tug-of-war over a token we do
        // not exclusively own; hand the decision to the operator instead.
        log.error('telegram: a webhook keeps being re-registered on this bot; refusing to keep deleting it:', info.url)
        this.reportWebhookConflict(
          'A webhook keeps being re-registered on this Telegram bot, which blocks it from receiving messages. Another integration is using the same bot token — give Codexa its own bot, or remove the webhook via @BotFather.',
          `webhook re-registered ${this.webhookClears} time(s): ${info.url}`
        )
        return { status: 'degraded', detail: 'webhook re-registered by another integration', reachable: true }
      }
      if (
        info?.url &&
        this.webhookClears > 0 &&
        Date.now() - this.lastWebhookClearAt < WEBHOOK_CLEAR_COOLDOWN_MS
      ) {
        // Back off rather than re-deleting on every 60s monitor tick.
        return { status: 'degraded', detail: 'webhook active — polling blocked', reachable: true }
      }
      if (info?.url) {
        // A webhook is registered → Telegram refuses getUpdates, so long-polling
        // receives nothing. Clear it so inbound can flow (keeping any pending
        // updates), and report it so the mute period has a visible cause.
        log.warn('telegram: a webhook is registered on this bot; removing it so long-polling can receive updates:', info.url)
        try {
          await this.withTimeout(api.deleteWebhook(), STARTUP_PROBE_TIMEOUT_MS, 'deleteWebhook')
        } catch (delErr) {
          log.error('telegram: failed to delete the conflicting webhook:', delErr)
          // Throttle: the monitor re-probes on a timer, so a persistent conflict
          // must not spam the error contract every tick.
          this.reportWebhookConflict(
            'A webhook is registered on this Telegram bot, which blocks it from receiving messages, and it could not be removed automatically. Remove it via @BotFather or your other integration.',
            delErr instanceof Error ? delErr.message : String(delErr)
          )
          return { status: 'degraded', detail: 'webhook active — polling blocked', reachable: true }
        }
        this.webhookClears += 1
        this.lastWebhookClearAt = Date.now()
        reportError(this.bus, {
          code: 'telegram.webhook_cleared',
          source: 'telegram',
          severity: 'warning',
          userMessage:
            'A webhook was registered on this Telegram bot (which blocked incoming messages); it was removed so the bot can receive messages again.',
          error: `cleared webhook: ${info.url}`,
          recoverable: true
        })
      }
    } catch (err) {
      // getWebhookInfo failing is non-fatal: getMe already proved reachability,
      // so we can poll. Note it, but don't block `connected` on a flaky metadata
      // call (if a webhook truly blocks polling, superviseRunner's 409 handling
      // still flips the dot to retrying).
      log.warn('telegram: getWebhookInfo failed (non-fatal); proceeding to poll:', err)
    }
    // ── the conflict pre-probe ────────────────────────────────────────────────
    // getMe and getWebhookInfo BOTH succeed while another process holds this
    // token's getUpdates long-poll, which is exactly why start() used to publish
    // a green dot over a completely dead inbound path: the truth only arrived
    // asynchronously, when the runner's first fetch was rejected.
    //
    // `getUpdates` is the only call that answers the actual question, because the
    // conflict is a property of that endpoint. Called with `timeout: 0` it returns
    // immediately, and with NO `offset` it confirms nothing — the server keeps
    // using its own last-confirmed position, so the runner still receives every
    // pending update. It is therefore a read-only liveness probe.
    //
    // Only run when the caller says the poller is NOT active (start / restart).
    // From the periodic monitor it would collide with OUR OWN runner and report a
    // conflict we created ourselves.
    if (opts?.probeUpdates && typeof api.getUpdates === 'function') {
      try {
        await raceWithTimeout(
          Promise.resolve(api.getUpdates({ limit: 1, timeout: 0 })),
          CONFLICT_PROBE_TIMEOUT_MS,
          'telegram.conflict_probe_race_loser'
        )
      } catch (err) {
        if (err instanceof GrammyError && err.error_code === 409) {
          log.warn('telegram: getUpdates is held by another consumer of this bot token:', err.description)
          return { status: 'retrying', detail: 'polling conflict', reachable: true, conflict: true }
        }
        if (err instanceof GrammyError && (err.error_code === 401 || err.error_code === 403)) {
          return { status: 'disconnected', detail: 'invalid bot token', reachable: true, authFailed: true }
        }
        // Anything else (network blip, timeout): not a conflict verdict. getMe
        // already proved reachability, so let the runner start and let
        // superviseRunner own whatever it hits.
        log.warn('telegram: getUpdates conflict probe inconclusive; proceeding to poll:', err)
      }
    }
    return { status: 'connected', reachable: true }
  }

  /** Report a webhook conflict, throttled so a persistent one can't spam the
   *  error contract on every monitor tick. */
  private reportWebhookConflict(userMessage: string, detail: string): void {
    const now = Date.now()
    if (now - this.lastWebhookConflictReport <= 300_000) return
    this.lastWebhookConflictReport = now
    reportError(this.bus, {
      code: 'telegram.webhook_conflict',
      source: 'telegram',
      severity: 'error',
      userMessage,
      error: detail,
      recoverable: false
    })
  }

  /**
   * Periodic liveness monitor — what keeps the health dot TRUTHFUL over time,
   * not just at connect. Launching the poller says nothing about whether inbound
   * still flows, and a transient boot failure would otherwise leave the dot on
   * `retrying` forever. So while enabled we re-probe (getMe + webhook) on a
   * self-rescheduling timer — first soon (fast boot-blip recovery), then steady
   * — and drive the health/report state from the result.
   */
  private startHealthMonitor(): void {
    if (this.healthTimer) return
    this.scheduleHealthTick(HEALTH_MONITOR_FIRST_MS)
  }

  private scheduleHealthTick(delayMs: number): void {
    this.healthTimer = setTimeout(() => {
      this.healthTick()
        .catch((err) => swallow(err, 'telegram.health_tick_failed'))
        .finally(() => {
          // Reschedule ONLY while still enabled (stop() nulls the bot + clears the
          // timer), so the monitor never outlives the bridge.
          if (this.bot && this.activeEnabled) this.scheduleHealthTick(HEALTH_MONITOR_INTERVAL_MS)
        })
    }, delayMs)
  }

  private async healthTick(): Promise<void> {
    if (!this.bot || !this.activeEnabled || this.healthTickInFlight) return
    // Defer to the runner supervisor while it's actively recovering a polling
    // failure (e.g. a 409 getUpdates conflict from another instance): getMe +
    // webhook look perfectly healthy in that window, so upgrading to `connected`
    // here would MASK a real inbound outage the supervisor is already handling.
    if (this.restartTimer) return
    // Same reasoning for the poll-confirmation window. Between a restart firing and
    // its confirmation landing there is no `restartTimer` and the fresh runner is
    // (briefly) `isRunning()`, so a tick arriving in that gap would publish exactly
    // the premature green this bridge no longer allows. The confirmation owns that
    // transition; nothing else may pre-empt it.
    if (this.confirmTimer) return
    // A known-bad token is not a liveness question.
    if (this.authFailed) return
    this.healthTickInFlight = true
    try {
      const h = await this.verifyReceivable(this.bot.api)
      // HEARTBEAT proof (probe 3): the reachability probe answered — the
      // transport round-trips RIGHT NOW. Stamped on every successful probe so
      // the next `connected` emission carries a fresh heartbeat, not a stale one.
      if (h.reachable) this.lastProbeAt = Date.now()
      // The poller died out from under us (not merely a reachability blip) →
      // reflect that instead of a false green.
      if (h.status === 'connected' && this.runner && !this.runner.isRunning()) {
        this.setHealth('retrying', 'poller not running')
        return
      }
      this.setHealth(h.status, h.detail)
      if (!h.reachable) {
        this.consecutiveUnreachable++
        if (this.consecutiveUnreachable >= UNREACHABLE_ESCALATE_TICKS && !this.unreachableReported) {
          this.unreachableReported = true
          reportError(this.bus, {
            code: 'telegram.unreachable',
            source: 'telegram',
            severity: 'warning',
            userMessage: 'The Telegram bot has been unable to reach Telegram for a while — it will keep retrying.',
            error: 'getMe probe failing repeatedly',
            recoverable: true
          })
        }
      } else {
        // Reachability returned — clear the outage so a future one re-reports.
        this.consecutiveUnreachable = 0
        this.unreachableReported = false
        // Telegram is answering again: deliver anything the outage stranded.
        // Without this, a queued reply waited only on its own retry timer.
        if (this.outbox.size > 0) {
          this.flushOutbox().catch((err) => swallow(err, 'telegram.outbox_flush_failed'))
        }
      }
    } finally {
      this.healthTickInFlight = false
    }
  }

  /**
   * Race a probe promise against a timeout so a black-holed network can't hang
   * bot startup before the long-poll runner is even launched. The original
   * promise is settled-guarded so a late rejection (after the timeout wins)
   * never escapes as an unhandledRejection. The underlying request isn't hard-
   * aborted (grammy owns the fetch), which is fine for a one-shot startup probe.
   */
  private withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    })
    // A late rejection once the race is decided: absorbed (the race result has
    // already been returned) but COUNTED, so a probe that always fails just
    // after its deadline is no longer indistinguishable from a clean timeout.
    p.catch((err) => swallow(err, 'telegram.rejected_after_timeout', { label, ms }))
    return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer) })
  }

  /**
   * Emit a telegram channel-health transition, DE-DUPED so only real changes
   * reach the renderer. This is what makes the status dot TRUTHFUL: it flips to
   * `degraded` on send/task/API failures and back to `connected` on recovery,
   * instead of showing a permanent green "connected" while every message fails.
   */
  private setHealth(status: ChannelHealth['status'], detail?: string): void {
    const key = `${status}|${detail ?? ''}`
    if (key === this.lastHealthKey) return
    this.lastHealthKey = key
    emitChannelHealth(this.bus, {
      channel: 'telegram',
      status,
      ...(detail ? { detail } : {}),
      liveness: {
        ...(this.lastProbeAt > 0 ? { lastHeartbeatAt: this.lastProbeAt } : {}),
        ...(this.lastInboundAt > 0 ? { lastMediaAt: this.lastInboundAt } : {}),
        reconnects: this.pollRecovery.attempts,
        supervised: this.healthTimer !== null
      }
    })
  }

  /**
   * Watch the runner's polling task. A polling failure (most often a 409
   * "Conflict: terminated by other getUpdates request" when another — or a
   * just-killed — bot instance is still holding a long-poll) rejects this task.
   * `bot.catch` does NOT cover it, so without this handler it becomes a
   * process-level unhandledRejection that can crash the app. Instead we catch
   * it here and auto-recover: a stale long-poll clears within ~30s, so we
   * restart polling after a short backoff while the bridge is still enabled.
   */
  private superviseRunner(runner: RunnerHandle): void {
    const task = runner.task()
    if (!task) return
    task.catch((err: unknown) => {
      const code = err instanceof GrammyError ? err.error_code : undefined
      const conflict = code === 409
      const auth = code === 401 || code === 403
      const desc = err instanceof GrammyError ? err.description : (err as Error)?.message ?? String(err)
      if (conflict) log.warn('telegram polling conflict (another consumer of this bot token is polling):', desc)
      else if (auth) log.error('telegram polling stopped — token rejected:', desc)
      else log.error('telegram polling stopped:', desc)
      // Only recover if we're still meant to be running (not during stop()).
      if (!this.bot || !this.activeEnabled) return
      // A rejected TOKEN is the one case where retrying is definitively wrong.
      // grammY's runner rethrows 401 without retrying (`throwIfUnrecoverable`),
      // and the old handler funnelled it into the generic 5s branch — retrying an
      // invalid credential every five seconds, forever, reporting only `retrying`.
      if (auth) {
        this.enterAuthFailed(desc)
        return
      }
      // A 409 means another getUpdates long-poll is held against this token —
      // possibly our OWN just-superseded one, which Telegram keeps alive for its
      // poll timeout (~30s). The schedule backs off well past that window and
      // ESCALATES, so a genuinely persistent conflict becomes a reported, bounded
      // condition instead of a silent 45s loop.
      if (conflict) {
        this.setHealth('retrying', 'polling conflict')
        this.scheduleConflictRestart('polling conflict')
        return
      }
      this.setHealth('retrying', desc)
      this.scheduleRestart(5_000, desc)
    })
  }

  /**
   * Latch the unrecoverable auth failure: stop the restart loop, tell the truth on
   * the dot, and report ONCE. Cleared by `stop()`, so changing the token in
   * Settings (which goes through `reconfigure` → stop → start) re-arms the bridge.
   */
  private enterAuthFailed(detail: string): void {
    this.authFailed = true
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null }
    if (this.confirmTimer) { clearTimeout(this.confirmTimer); this.confirmTimer = null }
    this.setHealth('disconnected', 'invalid bot token')
    if (this.authReported) return
    this.authReported = true
    reportError(this.bus, {
      code: 'telegram.auth_failed',
      source: 'telegram',
      severity: 'error',
      userMessage:
        'Telegram rejected this bot token, so the bot cannot connect. Check the token in Settings (or re-issue it via @BotFather).',
      error: detail,
      recoverable: false
    })
  }

  /** Restart long-polling once after `delayMs` (single-flight; never while the
   *  token is known-bad). */
  private scheduleRestart(delayMs: number, reason: string): void {
    if (this.restartTimer || this.authFailed) return
    log.info(`telegram: scheduling polling restart in ${delayMs}ms (${reason})`)
    const timer = setTimeout(() => {
      this.restartTimer = null
      this.restartPolling().catch((err) => swallow(err, 'telegram.restart_polling_failed'))
    }, delayMs)
    // Never hold the event loop open just to retry a poll.
    timer.unref?.()
    this.restartTimer = timer
  }

  /**
   * Schedule the next CONFLICT recovery on the escalating {@link pollRecovery}
   * schedule, reporting the escalation exactly once. The policy never returns
   * "stop": a conflict can be resolved at any moment by the other process exiting,
   * so we keep trying — just slowly, and visibly.
   */
  private scheduleConflictRestart(reason: string): void {
    if (this.restartTimer || this.authFailed) return
    const decision = this.pollRecovery.next()
    const delay = this.pollRecovery.withJitter(decision.delayMs)
    if (decision.escalated && !this.conflictReported) {
      this.conflictReported = true
      log.error(`telegram: polling conflict persisted across ${decision.attempt - 1} attempts`)
      reportError(this.bus, {
        code: 'telegram.polling_conflict',
        source: 'telegram',
        severity: 'error',
        userMessage:
          'Another program is polling this Telegram bot token, so Codexa cannot receive messages. Close the other Codexa instance or script, or give Codexa its own bot token from @BotFather.',
        error: `getUpdates conflict persisted across ${decision.attempt - 1} recovery attempts`,
        recoverable: false
      })
    }
    this.scheduleRestart(delay, reason)
  }

  /**
   * Confirm — by OBSERVATION, not assumption — that the freshly-launched poller is
   * actually polling, and only then report `connected`.
   *
   * Telegram rejects a conflicting `getUpdates` within one round-trip, and grammY's
   * runner sets `running = false` the moment its polling task rejects. So if the
   * runner is still the current one AND still running after {@link POLL_CONFIRM_MS},
   * a long-poll is genuinely established. This replaces the old
   * `setHealth('connected')` fired the instant `run()` returned — which proved
   * nothing and produced a permanent green/retrying oscillation over a dead
   * inbound path.
   */
  private schedulePollConfirm(): void {
    if (this.confirmTimer) { clearTimeout(this.confirmTimer); this.confirmTimer = null }
    const gen = this.startGen
    const runner = this.runner
    const timer = setTimeout(() => {
      this.confirmTimer = null
      if (gen !== this.startGen || !this.bot || !this.activeEnabled) return
      if (this.runner !== runner) return
      // Not running ⇒ the poll already failed; superviseRunner owns the state and
      // has scheduled recovery. Saying `connected` here is exactly the lie we are
      // removing.
      if (!runner?.isRunning()) return
      this.pollRecovery.reset()
      this.conflictReported = false
      this.setHealth('connected')
      // The poll is live again — deliver anything the outage stranded.
      this.flushOutbox().catch((err) => swallow(err, 'telegram.outbox_flush_failed'))
    }, POLL_CONFIRM_MS)
    timer.unref?.()
    this.confirmTimer = timer
  }

  /**
   * Replace the polling runner with a single fresh one. Critically it STOPS the
   * previous runner first — otherwise `run()` would start a second long-poll on
   * the same bot and the two would 409 each other forever (the recover→conflict
   * loop). One runner in, one runner out.
   */
  private async restartPolling(): Promise<void> {
    if (!this.bot || !this.activeEnabled || this.authFailed) return
    try {
      if (this.runner) await this.runner.stop()
    } catch (err) {
      // A stop that fails can leave the OLD runner polling, and two runners on one
      // bot 409 each other forever — the recover-conflict loop this method exists
      // to prevent.
      swallow(err, 'telegram.runner_stop_failed', {}, 'warn')
    }
    this.runner = null
    if (!this.bot || !this.activeEnabled) return
    // Re-probe BEFORE relaunching. A peer poller is invisible to getMe, so without
    // this the only way to discover that the conflict is STILL held was to launch a
    // runner and wait for it to be rejected — which is what made every restart
    // publish a false green first. Safe to probe here precisely because our own
    // runner is stopped.
    const check = await this.verifyReceivable(this.bot.api, { probeUpdates: true })
    if (!this.bot || !this.activeEnabled) return
    if (check.authFailed) {
      this.enterAuthFailed(check.detail ?? 'unauthorized')
      return
    }
    if (check.conflict) {
      this.setHealth('retrying', 'polling conflict')
      this.scheduleConflictRestart('polling conflict')
      return
    }
    if (!check.reachable) {
      this.setHealth(check.status, check.detail)
      this.scheduleRestart(30_000, check.detail ?? 'unreachable')
      return
    }
    try {
      this.runner = run(this.bot)
      this.superviseRunner(this.runner)
      log.info('telegram polling restarted')
      // NOT `connected` yet — `run()` returning proves nothing about inbound flow.
      // The dot goes green only once schedulePollConfirm() observes a surviving
      // poll (or a real inbound turn / successful send does).
      this.setHealth(check.status === 'connected' ? 'retrying' : check.status, check.detail ?? 'verifying poll')
      this.schedulePollConfirm()
    } catch (err) {
      log.error('telegram polling restart failed; will retry:', err)
      this.setHealth('retrying', 'restart failed')
      this.scheduleRestart(30_000, 'restart failed')
    }
  }

  async stop(): Promise<void> {
    // Invalidate any `start()` still awaiting its receive probe, so it discards
    // its bot instead of publishing a runner over the top of this teardown.
    this.startGen++
    // Flush whatever is queued to the durable store before tearing the bot down,
    // so a stop mid-outage never loses a pending reply (F-12).
    if (this.outbox.size > 0 && this.outboxStore) {
      for (const chatId of this.outbox.keys()) this.persistOutboxChat(chatId)
    }
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null }
    if (this.confirmTimer) { clearTimeout(this.confirmTimer); this.confirmTimer = null }
    // Stop the liveness monitor so it never probes (or reschedules) after stop.
    if (this.healthTimer) { clearTimeout(this.healthTimer); this.healthTimer = null }
    if (this.outboxTimer) { clearTimeout(this.outboxTimer); this.outboxTimer = null }
    this.healthTickInFlight = false
    this.consecutiveUnreachable = 0
    this.unreachableReported = false
    // Recovery bookkeeping is per-bot: a fresh start (e.g. a corrected token via
    // reconfigure) must begin from the fast phase with its reports re-armed.
    this.pollRecovery.reset()
    this.conflictReported = false
    this.authFailed = false
    this.authReported = false
    this.webhookClears = 0
    this.lastWebhookClearAt = 0
    this.unsubBus?.()
    this.unsubBus = null
    // UNCONDITIONAL: after a 409 the runner's own `running` flag is already false,
    // so the old `isRunning()` guard skipped `stop()` in exactly the case that
    // needed it — leaving `source.close()` (which releases the update generator)
    // un-run. `stop()` is safe on an already-finished runner.
    if (this.runner) {
      try {
        await this.runner.stop()
      } catch (err) {
        swallow(err, 'telegram.runner_stop_failed', { phase: 'stop' }, 'warn')
      }
    }
    this.runner = null
    this.bot = null
    this.tgAgent?.destroy()
    this.tgAgent = null
    this.activeToken = ''
    this.activeEnabled = false
    this.taskChat.clear()
    this.taskBuf.clear()
    for (const t of this.taskWatchdogs.values()) clearTimeout(t)
    this.taskWatchdogs.clear()
    this.lastChatId = null
    log.info('telegram bot stopped')
    // Additive channel-health: polling stopped → disconnected.
    this.setHealth('disconnected')
  }

  async reconfigure(): Promise<void> {
    // Settings diagnostics (§2.24): record which telegram key made this consumer
    // react, so the save→consume trace attributes the reconfigure to a real
    // telegram change (a telegram control that fires nothing here = unwired).
    const reacted = changedUnder(this.config.lastChange(), 'telegram')
    if (reacted.length > 0) log.info('reconfigure reacting to settings change:', reacted.join(', '))
    const tg = this.config.get().telegram
    if (tg.botToken === this.activeToken && tg.enabled === this.activeEnabled) return
    await this.stop()
    await this.start()
  }

  /**
   * Decide whether `chatId` may drive the agent. Fail-closed:
   *   • `allowAll` explicitly on → anyone (dangerous, opt-in).
   *   • allowlist has ids → only those ids.
   *   • allowlist empty → PAIR with the first sender: record its id as the
   *     owner and allow it. Every subsequent unknown id is then rejected.
   * This gives a friction-free first run without leaving the bot open forever.
   */
  private authorize(chatId: number): boolean {
    const tg = this.config.get().telegram
    if (tg.allowAll) {
      // SECURITY: `allowAll` opens the bot to ANY Telegram user, and the
      // `telegram` workspace can run shell/desktop/browser tools — so an open
      // bot is effectively remote code execution for anyone who knows its
      // @username. This is a dangerous, opt-in escape hatch that must never be
      // silently wide-open: warn (throttled) on every grant so the risk is
      // always visible in the log. (Side effect only — the grant decision is the
      // shared allowlist call below.)
      const now = Date.now()
      if (now - this.lastAllowAllWarn > 60_000) {
        this.lastAllowAllWarn = now
        log.warn(
          'SECURITY: telegram.allowAll is ENABLED — ANY Telegram user can drive the agent ' +
            '(shell/desktop/browser tools). Disable allowAll and use allowedChatIds to restrict access.',
          { chatId }
        )
      }
    }
    // Fail-closed allowlist decision — the SAME primitive the WhatsApp gate uses
    // (allowlistPermits): reply-to-all, or an explicitly-allowed chat id, else
    // deny. There is deliberately NO trust-on-first-use: a bot's @username is
    // discoverable and the `telegram` workspace runs with FULL ACCESS (shell,
    // desktop, browser, no path jail, no approval gate), so first-message pairing
    // was remote code execution for any stranger. Pairing now requires
    // `/pair <code>` (generated in-process, logged at startup — see `tryPair`).
    return allowlistPermits(tg.allowAll, tg.allowedChatIds, chatId)
  }

  /**
   * One-time code that authorises `/pair`. Regenerated on every start, held only
   * in memory, and cleared once used — so it cannot be replayed after a restart or
   * read out of the config file.
   */
  private pairingCode: string | null = null

  /** Issue (and log) a pairing code when no chat is authorised yet. */
  private ensurePairingCode(): void {
    const tg = this.config.get().telegram
    if (tg.allowAll || tg.allowedChatIds.length > 0) {
      this.pairingCode = null
      return
    }
    // 6 digits: enough to make guessing impractical inside one app session, short
    // enough to type on a phone.
    this.pairingCode = String(randomInt(100_000, 1_000_000))
    log.warn(
      `TELEGRAM PAIRING REQUIRED — no chat is authorised yet. Send this to your bot to claim it:\n` +
        `    /pair ${this.pairingCode}\n` +
        `This code is valid until Codexa restarts and can be used ONCE. Anyone who pairs gains full ` +
        `tool access (shell/desktop/browser), so do not share it.`
    )
  }

  /**
   * Handle `/pair <code>`. Returns a reply for the sender.
   *
   * Deliberately does NOT reveal whether a code is outstanding to an unauthorised
   * sender beyond a generic refusal, so the bot cannot be probed for pairing state.
   */
  private tryPair(chatId: number, text: string): string {
    const tg = this.config.get().telegram
    if (tg.allowedChatIds.includes(chatId)) return 'This chat is already paired.'
    const supplied = text.replace(/^\/pair(?:@\S+)?\s*/i, '').trim()
    if (!this.pairingCode || !supplied || supplied !== this.pairingCode) {
      log.warn('rejected telegram pairing attempt', { chatId, hadCode: this.pairingCode !== null })
      return 'This assistant is private and not paired with this chat.'
    }
    // Single use: burn the code before persisting, so two racing attempts cannot
    // both succeed.
    this.pairingCode = null
    this.config.save({ telegram: { allowedChatIds: [...tg.allowedChatIds, chatId] } })
    log.warn('paired telegram owner via /pair', { chatId })
    reportError(this.bus, {
      code: 'telegram.paired',
      source: 'telegram',
      severity: 'warning',
      userMessage: `A Telegram chat was just paired with full tool access (chat ${chatId}). If that was not you, remove it in Settings immediately.`,
      recoverable: true
    })
    return 'Paired. Codexa is online — send me a message and I\'ll get to work.'
  }

  /** True once the bot is running (used by media tools). */
  isConnected(): boolean {
    return this.bot !== null
  }

  /** The chat we last received a message from — used as the default recipient
   *  for media tools when the model doesn't specify one (single-owner bridge). */
  currentChatId(): number | null {
    return this.lastChatId
  }

  /**
   * Agent-initiated OUTBOUND text send. Delivers a plain message to `chatId`
   * over the same retry/chunk path as reply delivery, so the assistant/gateway
   * can proactively message a Telegram chat (not just reply to an inbound turn).
   * Returns 'delivered' when every chunk made it out, 'queued' when at least
   * one chunk is now waiting in the outbox for the outage to clear. Callers that
   * only need fire-and-forget can ignore the outcome.
   */
  async sendMessage(chatId: number, text: string): Promise<'delivered' | 'queued'> {
    const body = text.trim()
    if (!body) return 'delivered'
    const before = this.pendingCount(chatId)
    await this.send(chatId, body)
    const after = this.pendingCount(chatId)
    return after > before ? 'queued' : 'delivered'
  }

  /** Number of chunks awaiting retry in the outbox for `chatId`. */
  private pendingCount(chatId: number): number {
    return this.outbox.get(chatId)?.length ?? 0
  }

  /** Signal that a RELAYED message was delivered to `chatId` during agent task
   *  `taskId` (called by telegram_send_message). Lets the agent-comm layer report
   *  the chat's later reply back to the originating workspace (relay round-trip). */
  noteRelaySend(taskId: string, chatId: string): void {
    const id = String(chatId).trim()
    if (!taskId || !id) return
    this.bus.emit('telegram:relay-sent', { taskId, jid: id })
  }

  /**
   * Send a media attachment to a chat. `source` is a local file path, an
   * http(s) URL, or a Telegram file_id. Mirrors the WhatsApp media tool so the
   * assistant can attach images/video/documents/audio/stickers anywhere.
   */
  async sendMedia(
    chatId: number,
    opts: { type: 'image' | 'video' | 'document' | 'audio' | 'sticker'; source: string; caption?: string }
  ): Promise<void> {
    if (!this.bot) throw new Error('Telegram bot is not running')
    const bot = this.bot
    const caption = opts.caption?.trim() || undefined
    const src = opts.source.trim()
    // Remote http(s) URLs and existing Telegram file_ids are sent BY REFERENCE —
    // a tiny JSON payload, which grammy's default transport handles fine.
    if (/^(https?:)/i.test(src) || /^-?\d+$/.test(src)) {
      switch (opts.type) {
        case 'image': await bot.api.sendPhoto(chatId, src, { caption }); break
        case 'video': await bot.api.sendVideo(chatId, src, { caption }); break
        case 'audio': await bot.api.sendAudio(chatId, src, { caption }); break
        case 'sticker': await bot.api.sendSticker(chatId, src); break
        case 'document':
        default: await bot.api.sendDocument(chatId, src, { caption }); break
      }
      return
    }
    // A REAL upload (local file or data: URL). grammy builds these as a Node
    // Readable multipart stream sent through node-fetch with chunked
    // transfer-encoding — which fails at the transport layer in the Electron
    // main process ("Network request for 'sendDocument' failed!"), even though a
    // text send (a tiny JSON body) succeeds on the very same connection. So we
    // read the bytes ONCE and upload a buffered, known-length multipart body via
    // undici, which is reliable here.
    const media = await this.resolveMediaBytes(src)
    await this.uploadMedia(chatId, opts.type, media, caption)
  }

  /**
   * Resolve a LOCAL path or data: URL media source to its raw bytes + filename +
   * a best-effort MIME. Local paths are read off-device and therefore MUST clear
   * the PathValidator firewall first (a model-chosen source can't exfiltrate a
   * protected credential store); data: URLs are decoded in-memory (nothing is
   * read off the device).
   */
  private async resolveMediaBytes(source: string): Promise<{ bytes: Buffer; filename: string; mime: string }> {
    const s = source.trim()
    if (/^data:/i.test(s)) {
      const m = /^data:([^;,]*)(?:;charset=[^;,]+)?(;base64)?,(.*)$/is.exec(s)
      if (!m) throw new Error('invalid data: URL for media source')
      const [, mime, isB64, payload] = m
      const bytes = isB64 ? Buffer.from(payload ?? '', 'base64') : Buffer.from(decodeURIComponent(payload ?? ''), 'utf8')
      const ext = (mime || 'image/png').split('/')[1]?.split('+')[0] || 'png'
      return { bytes, filename: `capture.${ext}`, mime: mime || 'application/octet-stream' }
    }
    const p = s.startsWith('file://') ? new URL(s).pathname : s
    const safe = this.paths ? this.paths.validate(p) : p
    const bytes = await readFile(safe)
    const name = basename(safe) || 'file'
    return { bytes, filename: name, mime: mimeForFilename(name) }
  }

  /**
   * Upload media to the Bot API with a BUFFERED multipart body via undici. This
   * deliberately bypasses grammy's streamed/chunked upload transport (unreliable
   * in the Electron main process). Throws on a non-ok API response so the caller
   * surfaces a real error instead of a silent drop.
   *
   * RETRIES transient transport failures (up to {@link UPLOAD_ATTEMPTS} attempts,
   * with backoff, inside a total {@link UPLOAD_TOTAL_BUDGET_MS} deadline). The
   * upload is the flakiest call this bridge makes, and a single blip — surfaced by
   * undici as a bare `fetch failed` wrapping ECONNRESET/EPIPE/socket-hang-up —
   * used to fail the whole send, while a tiny TEXT reply on the same connection
   * succeeded. A PERMANENT failure (4xx: bad chat id, revoked token, a file the
   * API rejects) is NOT retried: retrying only burns the budget and risks a
   * duplicate send. Rate limits (429) honour Telegram's `retry_after`.
   *
   * The multipart body is rebuilt per attempt so no attempt can inherit a
   * partially-consumed body.
   */
  private async uploadMedia(
    chatId: number,
    type: 'image' | 'video' | 'document' | 'audio' | 'sticker',
    media: { bytes: Buffer; filename: string; mime: string },
    caption?: string
  ): Promise<void> {
    const token = this.config.get().telegram.botToken
    if (!token) throw new Error('Telegram bot token is not configured')
    const route: Record<typeof type, { method: string; field: string }> = {
      image: { method: 'sendPhoto', field: 'photo' },
      video: { method: 'sendVideo', field: 'video' },
      audio: { method: 'sendAudio', field: 'audio' },
      sticker: { method: 'sendSticker', field: 'sticker' },
      document: { method: 'sendDocument', field: 'document' }
    }
    const { method, field } = route[type]
    // Rebuilt per attempt: a FormData whose body was already read cannot be
    // safely re-sent. The bytes are in memory, so this is cheap.
    const buildForm = (): UndiciFormData => {
      const form = new UndiciFormData()
      form.append('chat_id', String(chatId))
      // Stickers reject a caption; every other type accepts one.
      if (caption && type !== 'sticker') form.append('caption', caption)
      // A fresh Uint8Array view (not the pooled Buffer's shared backing store) is
      // handed to Blob so the multipart part has the exact bytes + a known length.
      const blob = new Blob([new Uint8Array(media.bytes)], { type: media.mime })
      form.append(field, blob, media.filename)
      return form
    }

    const deadline = Date.now() + UPLOAD_TOTAL_BUDGET_MS
    let lastError = ''
    for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
      // Never start an attempt with no budget left, and never let one attempt run
      // past the overall deadline (so a stalled socket can't hold the tool open
      // for attempts × per-attempt timeout).
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const attemptTimeout = Math.min(UPLOAD_ATTEMPT_TIMEOUT_MS, remaining)

      let res: Awaited<ReturnType<typeof undiciFetch>>
      try {
        res = await undiciFetch(`https://api.telegram.org/bot${token}/${method}`, {
          method: 'POST',
          body: buildForm(),
          signal: AbortSignal.timeout(attemptTimeout)
        })
      } catch (err) {
        // undici hides the real cause; describeFetchFailure unwraps the chain so
        // the log and the final error name the ACTUAL fault (e.g. ECONNRESET).
        lastError = describeFetchFailure(err)
        if (!isTransientFetchError(err) || attempt === UPLOAD_ATTEMPTS) break
        log.warn(`telegram upload attempt ${attempt}/${UPLOAD_ATTEMPTS} failed (${lastError}); retrying`)
        await this.delay(UPLOAD_BACKOFF_MS[attempt - 1] ?? 2_000)
        continue
      }

      let body: { ok?: boolean; description?: string } = {}
      try {
        body = (await res.json()) as { ok?: boolean; description?: string }
      } catch (err) {
        swallow(err, 'telegram.upload_body_unparsable')
      }
      if (res.ok && body.ok !== false) return // delivered

      const described = body.description || `Telegram API returned HTTP ${res.status}`
      lastError = described
      // A 4xx (other than 429) is permanent — surface it immediately rather than
      // re-sending a request the API has already rejected on its merits.
      if (!isTransientHttpStatus(res.status) || attempt === UPLOAD_ATTEMPTS) {
        throw new Error(described)
      }
      const wait = retryAfterMs(body) ?? UPLOAD_BACKOFF_MS[attempt - 1] ?? 2_000
      log.warn(`telegram upload attempt ${attempt}/${UPLOAD_ATTEMPTS} got HTTP ${res.status} (${described}); retrying in ${wait}ms`)
      await this.delay(wait)
    }
    throw new Error(`upload failed after ${UPLOAD_ATTEMPTS} attempts: ${lastError || 'unknown error'}`)
  }

  /** Await `ms` (extracted so the upload backoff is easy to stub in tests). */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  /**
   * Shared inbound-turn dispatch for text + image messages. Fires the cosmetic
   * typing indicator (best-effort, never gating the turn), starts the agent turn
   * (optionally carrying a vision attachment that rides the normalized provider
   * path), tracks it for reply routing, arms the watchdog, and refreshes health.
   * A start failure is surfaced over the error contract + a degraded dot — the
   * same behavior the inline text handler had before this was extracted.
   */
  private async startTurn(chatId: number, text: string, attachments?: ChatAttachment[]): Promise<void> {
    // §9 ASSET REGISTRATION (E2): every inbound Telegram file/photo/voice
    // attachment gets a durable asset record under the owner scope (Telegram
    // is an owner workspace — KG_OWNER). Best-effort, never breaks the turn.
    if (this.ingestion && attachments && attachments.length > 0) {
      for (const att of attachments) {
        try {
          this.ingestion.registerAsset({
            filename: att.name,
            mime: att.mime,
            workspace: 'telegram',
            capturedAt: Date.now(),
            // No extractor exists: multimodal extraction is registration-only.
            extractionStatus: 'unsupported',
            embeddingStatus: 'pending',
          })
        } catch (err) {
          swallow(err, 'telegram.asset_register_failed')
        }
      }
    }
    // MEDIA FLOW proof (probe 3): an authorized inbound message traversed the
    // whole poll path and reached the agent — the channel carries traffic, not
    // just an open socket. Stamped before anything can fail below.
    this.lastInboundAt = Date.now()
    try {
      // The typing indicator is the first network call; a transient failure here
      // must NOT throw before chat.start runs (that would drop the turn), so it
      // is fire-and-forget with its own catch.
      void this.bot?.api
        .sendChatAction(chatId, 'typing')
        .catch((err) => swallow(err, 'telegram.typing_failed'))
      this.lastChatId = chatId
      // Signal inbound so the agent-comm layer can report a relayed chat's reply
      // back to the workspace agent that asked to message them (relay round-trip).
      this.bus.emit('telegram:inbound', { chatId: String(chatId), text })
      // Per-CHAT context isolation (mirrors WhatsApp's per-JID scoping). Without
      // a `conversationId`, ChatService keys memory on the bare workspace string
      // `telegram`, so EVERY chat and group shared ONE memory window and ONE
      // rolling digest: the model saw other chats' turns (wrong-context, invented
      // answers) and that single unbounded scope hit compaction far sooner — which
      // is what made replies drift as the conversation grew. Scoping per chat also
      // gives each chat its own durable session binding, so a restart resumes the
      // right conversation instead of a merged one.
      // Measure THIS chat's register from the owner's own messages and hand the
      // model concrete numbers. Without it "keep it short" has no calibration and
      // a two-word question gets a desktop-length answer back.
      const style = this.recordAndRenderStyle(chatId, text)
      const { taskId } = await this.chat.start('telegram', style ? `${style}\n\n[New message] ${text}` : text, {
        conversationId: String(chatId),
        displayText: text,
        ...(attachments ? { attachments } : {})
      })
      this.taskChat.set(taskId, chatId)
      this.taskBuf.set(taskId, '')
      this.armWatchdog(taskId, chatId)
      // Receiving + dispatching a turn worked → the channel is healthy (clears
      // any degraded state a prior transient failure left on the dot).
      this.setHealth('connected')
    } catch (err) {
      // Surface a start failure over the error contract AND degrade the health
      // dot so a persistent break (e.g. a bad DB state) is visible instead of a
      // stale green "connected".
      log.error('failed to start telegram task:', err)
      this.setHealth('degraded', 'task start failed')
      reportError(this.bus, {
        code: 'telegram.task_start_failed',
        source: 'telegram',
        severity: 'error',
        userMessage: 'Telegram received a message but could not start processing it.',
        error: err,
        recoverable: true
      })
      // Best-effort apology over the same chunked/retrying send path.
      try {
        await this.send(chatId, 'Sorry — I could not start that task.')
      } catch (err) {
        // The apology itself failed, so the user is left with NO reply at all after
        // a failed turn.
        swallow(err, 'telegram.apology_send_failed', {}, 'warn')
      }
    }
  }

  /**
   * Record this inbound message as a style sample and return the rendered
   * "write like this" block for the chat ('' until enough samples exist).
   *
   * Only INBOUND text is sampled. On Telegram inbound IS the owner, so this is
   * literally a measurement of how they write — and sampling only one side avoids
   * the feedback loop that measuring the agent's own replies would create (see
   * `@shared/replyStyle`).
   */
  private recordAndRenderStyle(chatId: number, text: string): string {
    const samples = this.styleSamples.get(chatId) ?? []
    samples.push(text)
    if (samples.length > STYLE_SAMPLE_DEPTH) samples.splice(0, samples.length - STYLE_SAMPLE_DEPTH)
    if (!this.styleSamples.has(chatId) && this.styleSamples.size >= MAX_STYLE_CHATS) {
      // Evict the oldest-seen chat so a bot in many chats can't grow this forever.
      const oldest = this.styleSamples.keys().next().value
      if (oldest !== undefined) this.styleSamples.delete(oldest)
    }
    this.styleSamples.set(chatId, samples)
    const style = deriveReplyStyle(samples)
    return style ? renderReplyStyleBlock(style, 'your owner') : ''
  }

  /**
   * Download an inbound Telegram file (photo or image document) into a bounded
   * `data:` URL so it reaches the vision model through the SAME normalized path
   * as a screenshot (ChatService attachment → the ProviderService.stream() preflight gateway).
   * The file lives on Telegram's own servers (api.telegram.org), fetched with a
   * timeout + size cap. Best-effort: returns null on any failure / oversize, so
   * the caller falls back to the text label alone (no thrown handler).
   */
  /**
   * Transcribe base64 audio (a downloaded voice note / audio clip) to text via
   * the LOCAL STT worker, using the owner's configured model. Best-effort:
   * returns null on any failure (ffmpeg/faster-whisper missing, empty speech),
   * so the caller falls back to a plain label and the turn is never broken.
   */
  private async transcribeAudio(audioBase64: string): Promise<string | null> {
    try {
      const v = this.config.get().voice
      const text = (await transcribe(audioBase64, v.sttModel || DEFAULT_STT_MODEL, v.sttTimeoutMs)).trim()
      return text || null
    } catch (err) {
      log.warn('telegram voice transcription failed', err)
      return null
    }
  }

  private async downloadInbound(
    fileId: string,
    mime: string,
    name: string,
    kind: 'image' | 'file'
  ): Promise<ChatAttachment | null> {
    if (!this.bot || !this.activeToken) return null
    const bot = this.bot
    const token = this.activeToken
    // Retry TRANSIENT failures (a getFile hiccup, a slow/interrupted file fetch).
    // Telegram's file endpoint is occasionally flaky and a single 20s attempt was
    // dropping legitimate media, leaving the agent only a text label — which it
    // then blindly re-tried at the turn level (the reported "data not downloading,
    // it tries multiple times"). A bounded retry with backoff + a longer timeout
    // downloads reliably; a definitively OVERSIZE file is a PERMANENT skip.
    const ATTEMPTS = 3
    let lastErr: unknown = null
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const file = await bot.api.getFile(fileId)
        const safePath = sanitizeTelegramFilePath(file.file_path ?? '')
        if (!safePath) return null // missing or invalid path → permanent, don't retry
        // Telegram advertises the size — an oversized file is a PERMANENT skip.
        if (file.file_size && file.file_size > MAX_INBOUND_IMAGE_BYTES) {
          log.warn('inbound telegram media skipped (oversize)', { fileSize: file.file_size, cap: MAX_INBOUND_IMAGE_BYTES })
          return null
        }
        const url = `https://api.telegram.org/file/bot${token}/${safePath}`
        const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(45_000) })
        if (!res.ok) throw new Error(`file fetch HTTP ${res.status}`)
        let buf: Buffer
        try {
          buf = await readResponseCapped(res, MAX_INBOUND_IMAGE_BYTES)
        } catch (capErr) {
          if (capErr instanceof SafeFetchError && capErr.code === 'size') {
            log.warn('inbound telegram media skipped (oversize during stream)', { cap: MAX_INBOUND_IMAGE_BYTES })
            return null
          }
          throw capErr
        }
        if (buf.length === 0) throw new Error('empty file body')
        const clean = mime.split(';')[0]?.trim() || (kind === 'image' ? 'image/jpeg' : 'application/octet-stream')
        const safeMime = kind === 'image' ? (/^image\//i.test(clean) ? clean : 'image/jpeg') : clean
        return { name, mime: safeMime, kind, dataUrl: `data:${safeMime};base64,${buf.toString('base64')}` }
      } catch (err) {
        lastErr = err
        // Backoff before the next attempt (500ms, then 1000ms).
        if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, 500 * attempt))
      }
    }
    log.warn(`inbound telegram media download failed after ${ATTEMPTS} attempts: ${redactTelegramToken(describeFetchFailure(lastErr))}`)
    return null
  }

  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return
    const chatId = this.taskChat.get(ev.taskId)
    if (chatId === undefined) return

    // Keep-alive: the watchdog is an IDLE timer, not a hard task deadline. Any
    // progress event for this task re-arms it, so a long but ACTIVE task runs to
    // completion and only a truly STALLED task (no events for the whole window)
    // is force-cancelled. Without this, a legitimate multi-step task was cut off
    // at 5 minutes mid-work — which looked like "it stopped, I have to say
    // continue every time".
    if (ev.type !== 'done' && ev.type !== 'error') this.bumpWatchdog(ev.taskId)

    if (ev.type === 'tool_call') {
      // Live progress, ONE message edited in place: each tool call appends a
      // step line to the turn's running status, which flushStatus SENDS once
      // and then only EDITS. Never sends a fresh message per step — the chat
      // must show exactly TWO messages per turn at most: the single live status
      // (edited in place, then marked done) and the final reply.
      this.pushStep(ev.taskId, chatId, summarizeToolCall(ev.name, ev.input))
      return
    }

    // Remember the turn's token budget so `/context` can answer between turns.
    // Recorded per chat: the task that produced it is gone by the time the owner
    // asks, and this is the only place the authoritative figures cross the bus.
    if (ev.type === 'context_breakdown') {
      this.contextByChat.set(chatId, {
        contextWindow: ev.contextWindow,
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
      if (this.contextByChat.size > MAX_STYLE_CHATS) {
        const oldest = this.contextByChat.keys().next().value
        if (oldest !== undefined) this.contextByChat.delete(oldest)
      }
      return
    }

    if (ev.type === 'text_delta') {
      const prev = this.taskBuf.get(ev.taskId) ?? ''
      const cap = TelegramBotService.MAX_TASK_BUF_CHARS
      // Bound per-task buffer growth: a runaway/looping agent could stream
      // unbounded deltas before done/error fires. Once the cap is reached we
      // stop appending (append a one-time truncation marker) so memory stays
      // bounded; the partial reply is still delivered on done.
      if (prev.length >= cap) return
      const next = prev + ev.text
      if (next.length > cap) {
        this.taskBuf.set(ev.taskId, next.slice(0, cap) + TelegramBotService.TRUNCATION_MARKER)
      } else {
        this.taskBuf.set(ev.taskId, next)
      }
    } else if (ev.type === 'done') {
      // Prefer the streamed reply. What goes out depends on the STOP REASON:
      //
      //  • A real stop with no text → a short, non-technical notice.
      //  • `end_turn` / `cancelled` with no text → NOTHING. `ChatService.startQueued`
      //    SUPERSEDES an in-flight turn on the same conversation key, so this is
      //    the path a cancelled-by-a-newer-message turn lands on: the newer turn
      //    owns the chat and its answer is on its way. The old code fell
      //    through to a literal "(no response)" and sent it, so a superseded
      //    turn injected a useless line into every chat it lost.
      //  • `NO_REPLY` → also nothing (the agent deliberately stayed silent).
      const buffered = (this.taskBuf.get(ev.taskId) ?? '').trim()
      const text = buffered || contactStopNotice(ev.reason) || ''
      const silent = !text || isNoReply(text)
      logEvent('telegram', silent ? 'reply.silent' : 'reply.sent', {
        chatId,
        reason: ev.reason,
        chars: text.length
      }, 'info')
      this.finalizeStream(ev.taskId)
      // Nothing to say means nothing is sent — never a placeholder apology.
      if (!silent) this.dispatchSend(chatId, text)
      this.cleanupTask(ev.taskId)
    } else if (ev.type === 'error') {
      // Harden+repro (§2.10 / Property 5): capture the turn degradation as a
      // classified reproduction log BEFORE the apology send, so the specific
      // trigger is recorded even if the apology send itself later fails. The
      // OPERATOR gets the real actionable message via that report + the in-app
      // timeline; the external contact gets a GENERIC message so owner-oriented
      // setup instructions ("…choose one in Settings…") never leak to them.
      this.reportDegradation('agent_error', ev.message)
      this.dispatchSend(chatId, CONTACT_ERROR_MESSAGE)
      this.cleanupTask(ev.taskId)
    }
  }

  /** Arm a per-task watchdog so a task that never completes can't leak its
   *  bookkeeping (and the user still gets a reply). */
  private armWatchdog(taskId: string, chatId: number): void {
    const timer = setTimeout(() => {
      if (!this.taskChat.has(taskId)) return
      log.warn('telegram task watchdog fired; cancelling + replying', taskId)
      try {
        this.chat.cancel(taskId)
      } catch (err) {
        swallow(err, 'telegram.cancel_failed', { via: 'watchdog' }, 'warn')
      }
      const buf = (this.taskBuf.get(taskId) ?? '').trim()
      this.dispatchSend(chatId, buf || 'Sorry — that took too long and was cancelled.')
      this.cleanupTask(taskId)
    }, TelegramBotService.TASK_WATCHDOG_MS)
    this.taskWatchdogs.set(taskId, timer)
  }

  /** Re-arm the idle watchdog on task activity so a long-but-progressing task is
   *  never cancelled; only a task that goes silent for the whole window is. */
  private bumpWatchdog(taskId: string): void {
    if (!this.taskWatchdogs.has(taskId)) return
    const chatId = this.taskChat.get(taskId)
    if (chatId === undefined) return
    const existing = this.taskWatchdogs.get(taskId)
    if (existing) clearTimeout(existing)
    this.taskWatchdogs.delete(taskId)
    this.armWatchdog(taskId, chatId)
  }

  private cleanupTask(taskId: string): void {
    this.taskChat.delete(taskId)
    this.taskBuf.delete(taskId)
    const timer = this.taskWatchdogs.get(taskId)
    if (timer) { clearTimeout(timer); this.taskWatchdogs.delete(taskId) }
    const st = this.taskStream.get(taskId)
    if (st?.timer) clearTimeout(st.timer)
    this.taskStream.delete(taskId)
  }

  /** Append a step to the task's live status and schedule a debounced edit. */
  private pushStep(taskId: string, chatId: number, line: string): void {
    const existing = this.taskStream.get(taskId)
    // A stream whose first send failed is abandoned for the turn (see
    // flushStatus): drop the step silently — scheduling another send is what
    // created one chat message per tool call.
    if (existing?.dead) return
    const st = existing ?? { chatId, messageId: null, steps: [], timer: null }
    st.steps.push(line)
    this.taskStream.set(taskId, st)
    if (!st.timer) {
      st.timer = setTimeout(() => {
        st.timer = null
        this.flushStatus(taskId).catch((err) => swallow(err, 'telegram.flush_status_failed', { taskId }))
      }, TelegramBotService.STREAM_DEBOUNCE_MS)
    }
  }

  /** Send (first time) or edit the task's live status message. Best-effort: a
   *  failed edit/send is logged and never breaks the turn.
   *
   *  EXACTLY-ONCE first send: the status message is sent at most once per turn.
   *  If the FIRST send fails (network blip, flood-wait), the live status is
   *  abandoned for the turn — the pending steps are dropped and no further send
   *  is ever attempted. Retrying the first send on every subsequent step is
   *  what turned one status line into N separate chat messages (each retry
   *  landing as its own bubble while the user watched: "starting browser…",
   *  "opening insta…", "will do…" — the reported narration-spam bug). The steps
   *  stay in `st.steps` (the final reply is unaffected); only the live status
   *  display is abandoned. A failed EDIT of an already-sent status is harmless
   *  (the message simply stays one step behind) and keeps its normal
   *  retry-on-next-step behavior, since edits never create new messages. */
  private async flushStatus(taskId: string): Promise<void> {
    const st = this.taskStream.get(taskId)
    if (!st || !this.bot) return
    // Already gave up on this turn's status — never re-attempt (see above).
    if (st.dead) return
    const text = buildStreamStatus(st.steps)
    try {
      if (st.messageId == null) {
        const m = await this.bot.api.sendMessage(st.chatId, text)
        st.messageId = m.message_id
      } else {
        await this.bot.api.editMessageText(st.chatId, st.messageId, text)
      }
    } catch (err) {
      if (st.messageId == null) {
        // First send failed: abandon the live status for this turn. Clear the
        // timer so no further flush is scheduled; subsequent pushStep calls
        // no-op via the `dead` flag (they still record steps for the final
        // reply path, which is separate).
        if (st.timer) { clearTimeout(st.timer); st.timer = null }
        st.dead = true
        log.warn('telegram step-stream first send failed; live status abandoned for this turn', err)
      } else {
        log.warn('telegram step-stream update failed', err)
      }
    }
  }

  /** Finalize the live status message (mark it done) when the turn completes. */
  private finalizeStream(taskId: string): void {
    const st = this.taskStream.get(taskId)
    if (!st) return
    if (st.timer) { clearTimeout(st.timer); st.timer = null }
    if (st.messageId != null && st.steps.length > 0 && this.bot) {
      void this.bot.api
        .editMessageText(st.chatId, st.messageId, buildStreamStatus(st.steps, { done: true }))
        .catch((err) => swallow(err, 'telegram.stream_finalize_failed', { taskId }))
    }
    this.taskStream.delete(taskId)
  }

  /** Forget ALL tracked tasks + their watchdogs (used on /reset). Any pending
   *  agent events for these tasks then find no chat mapping and are ignored, so
   *  a superseded turn can't post a stray reply after the context was reset. */
  private clearAllTasks(): void {
    for (const timer of this.taskWatchdogs.values()) clearTimeout(timer)
    this.taskWatchdogs.clear()
    for (const st of this.taskStream.values()) if (st.timer) clearTimeout(st.timer)
    this.taskStream.clear()
    this.taskChat.clear()
    this.taskBuf.clear()
  }

  /**
   * Capture a Telegram turn DEGRADATION as a structured reproduction log over
   * the unified error contract (Requirement 2.10 / Property 5). The failure is
   * classified defensively (provider-429 / context-overflow / unknown-other)
   * and the label + status/message/stack are carried in `technicalDetail` so
   * the specific trigger can be diagnosed from a real trace LATER — this is a
   * harden+repro diagnostic, NOT a trigger-specific fix (no speculative
   * retry/reset). Strictly ADDITIVE and routed ONLY through the existing
   * `reportError`/`AppError` spine (no parallel mechanism): it never alters the
   * fail-closed authorization, the reply-send retry, or the `telegram.send_failed`
   * report. `site` records which seam observed the degradation.
   */
  private reportDegradation(site: 'agent_error' | 'reply_send', detail: unknown): void {
    const trace =
      detail instanceof Error
        ? (detail.stack ?? detail.message)
        : typeof detail === 'string'
          ? detail
          : String(detail)
    const classification = classifyTelegramDegradation(trace)
    reportError(this.bus, {
      code: 'telegram.turn_degraded',
      source: 'telegram',
      severity: 'warning',
      userMessage: 'A Telegram conversation turn degraded; the failure was captured for diagnosis.',
      error: `[${classification}] (${site}) ${trace}`,
      recoverable: true
    })
  }

  /**
   * Fire-and-forget wrapper around `send` for the async event handlers
   * (`done`/`error`/watchdog). `send` already handles per-chunk delivery
   * failures and surfaces them through the error contract, but a fire-and-forget
   * `void this.send(...)` would let any UNEXPECTED throw (e.g. a bug outside the
   * per-chunk try/catch) escape as a process-level unhandledRejection that can
   * crash the app. Attaching a `.catch` here guarantees the promise is always
   * settled and the failure is logged instead.
   */
  private dispatchSend(chatId: number, text: string): void {
    this.send(chatId, text).catch((err) => {
      log.error('telegram send dispatch failed (unhandled):', err)
    })
  }

  private async send(chatId: number, text: string): Promise<void> {
    if (!this.bot) {
      // No bot yet (starting, or restarting after a token change) — the reply is
      // still owed. Queue it rather than returning silently.
      for (const part of chunkByCodepoints(text, TG_MAX)) this.queueOutbound(chatId, part)
      return
    }
    // A transient Telegram API/network hiccup used to SILENTLY drop the reply
    // (log-only, no retry) — the user just got nothing (S2). Retry each chunk a
    // few times with backoff; a chunk that still fails is QUEUED (see
    // `queueOutbound`) instead of discarded, so the answer survives a short
    // outage. Remaining chunks are still attempted so a single failed chunk
    // doesn't lose the rest of a long reply.
    let anyFailed = false
    for (const part of chunkByCodepoints(text, TG_MAX)) {
      if (!(await this.sendChunk(chatId, part))) anyFailed = true
    }
    // The send path is the most direct "can I actually talk to Telegram?" signal:
    // a clean delivery recovers the health dot to connected; a failure after
    // retries degrades it — so the UI reflects real send capability, not a stale
    // "connected" from boot.
    this.setHealth(anyFailed ? 'degraded' : 'connected', anyFailed ? 'send failed' : undefined)
  }

  /**
   * Deliver ONE chunk with bounded retries. Returns false when it could not be
   * delivered, having queued it for the outbox (unless it is already from there).
   */
  private async sendChunk(chatId: number, part: string, fromOutbox = false): Promise<boolean> {
    const bot = this.bot
    if (!bot) {
      if (!fromOutbox) this.queueOutbound(chatId, part)
      return false
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await bot.api.sendMessage(chatId, part)
        return true
      } catch (err) {
        // A 4xx from Telegram is PERMANENT (blocked by the user, chat deleted,
        // message unparseable): retrying it — now or later — cannot succeed, so it
        // must neither burn the remaining attempts nor enter the outbox, where it
        // would be retried forever and block the chunks behind it.
        const permanent =
          err instanceof GrammyError && err.error_code >= 400 && err.error_code < 500 && err.error_code !== 429
        if (!permanent && attempt < 2) {
          // HONOUR Telegram's own backpressure. Only the upload path did this; a
          // rate-limited TEXT reply retried on a fixed 800/1600ms schedule that can
          // be far shorter than the demanded wait, so its retries were guaranteed
          // to be rejected too and the reply fell through to the outbox.
          const wait = err instanceof GrammyError ? retryAfterMs({ parameters: err.parameters }) : null
          if (wait !== null) log.warn(`telegram send rate-limited; honouring retry_after (${wait}ms)`)
          await new Promise((r) => setTimeout(r, wait ?? 800 * (attempt + 1)))
          continue
        }
        log.error('telegram send failed:', err)
        if (!fromOutbox && !permanent) this.queueOutbound(chatId, part)
        reportError(this.bus, {
          code: 'telegram.send_failed',
          source: 'telegram',
          severity: 'error',
          userMessage: permanent
            ? 'A Telegram reply was rejected and cannot be delivered.'
            : 'A Telegram reply could not be delivered yet; it is queued and will be retried.',
          error: err,
          recoverable: !permanent
        })
        // Additive harden+repro (§2.10): also capture the send failure as a
        // classified degradation trace.
        this.reportDegradation('reply_send', err)
        return false
      }
    }
    return false
  }

  /** Append an undelivered chunk to the bounded per-chat outbox and arm the retry. */
  /**
   * Persist the queued replies for ONE chat to the durable store, replacing its
   * stored list atomically. No-op when no store is wired (tests/null-db builds).
   * A persistence failure is reported but must never take down the send path.
   */
  private persistOutboxChat(chatId: number): void {
    if (!this.outboxStore) return
    try {
      this.outboxStore.replaceOutbound(String(chatId), this.outbox.get(chatId) ?? [])
    } catch (err) {
      swallow(err, 'telegram.outbox_persist_failed', { chatId }, 'warn')
      reportError(this.bus, {
        code: 'telegram.outbox_persist_failed',
        source: 'telegram',
        severity: 'warning',
        userMessage: 'A pending Telegram reply could not be saved to the durable outbox.',
        error: err,
        recoverable: true,
        notify: false
      })
    }
  }

  /** Restore persisted queued replies (per chat, FIFO) into the in-memory
   *  outbox and arm the retry. Called once per start() BEFORE the first send so
   *  a reply stranded by a restart mid-outage is re-delivered. No-op without a
   *  store, and never clobbers replies already queued in-memory this run. */
  private restoreOutbox(): void {
    if (!this.outboxStore) return
    if (this.outbox.size > 0) return
    try {
      let restored = 0
      for (const { chatId, texts } of this.outboxStore.listOutbound()) {
        const id = Number(chatId)
        if (!Number.isInteger(id)) continue
        const capped = texts.slice(0, TelegramBotService.MAX_QUEUED_PER_CHAT)
        if (capped.length === 0) continue
        this.outbox.set(id, [...capped])
        restored += capped.length
      }
      if (restored > 0) {
        logEvent('telegram', 'outbox_restored', { chunks: restored }, 'info')
        this.armOutboxFlush()
      }
    } catch (err) {
      swallow(err, 'telegram.outbox_restore_failed', undefined, 'warn')
      reportError(this.bus, {
        code: 'telegram.outbox_restore_failed',
        source: 'telegram',
        severity: 'warning',
        userMessage: 'Pending Telegram replies could not be restored from the durable outbox.',
        error: err,
        recoverable: true,
        notify: false
      })
    }
  }

  private queueOutbound(chatId: number, part: string): void {
    const q = this.outbox.get(chatId) ?? []
    q.push(part)
    let dropped = 0
    while (q.length > TelegramBotService.MAX_QUEUED_PER_CHAT) {
      q.shift()
      dropped++
    }
    this.outbox.set(chatId, q)
    this.persistOutboxChat(chatId)
    log.warn(`telegram reply queued for ${chatId} (${q.length} pending, ${dropped} dropped)`)
    if (dropped > 0) {
      reportError(this.bus, {
        code: 'telegram.outbox_overflow',
        source: 'telegram',
        severity: 'error',
        userMessage: 'The Telegram outbox reached its safety limit; the oldest pending reply was dropped.',
        recoverable: false
      })
    }
    this.armOutboxFlush()
  }

  private armOutboxFlush(): void {
    // `outboxArming` makes the arm→flush cycle strictly NON-REENTRANT.
    //
    // `flushOutbox` re-arms from its own `finally` when work remains. If the timer
    // callback runs SYNCHRONOUSLY (a fake/instant `setTimeout` — which is exactly
    // what the retry-backoff tests install), that `finally` re-enters this method
    // before the `this.outboxTimer` assignment below has happened, so the timer
    // guard is still null and it recurses until the stack overflows.
    //
    // Checking a flag that is set BEFORE `setTimeout` is called closes that window.
    // Under a real async timer the flag is already false when the callback fires, so
    // behaviour is unchanged.
    if (this.outboxTimer || this.outboxArming || this.outbox.size === 0) return
    this.outboxArming = true
    try {
      const timer = setTimeout(() => {
        this.outboxTimer = null
        this.flushOutbox().catch((err) => swallow(err, 'telegram.outbox_flush_failed'))
      }, TelegramBotService.OUTBOX_RETRY_MS)
      this.outboxTimer = timer
      // Never hold the event loop open just to retry a reply.
      timer.unref?.()
    } finally {
      this.outboxArming = false
    }
  }

  /**
   * Re-attempt every queued chunk, oldest first, preserving order per chat. The
   * head stays queued until it is actually delivered, so ordering is never broken
   * by a partial flush.
   */
  private async flushOutbox(): Promise<void> {
    if (this.flushingOutbox) return
    if (!this.bot || !this.activeEnabled) {
      this.armOutboxFlush()
      return
    }
    this.flushingOutbox = true
    try {
      for (const [chatId, parts] of [...this.outbox.entries()]) {
        while (parts.length > 0) {
          const head = parts[0]
          if (head === undefined) {
            parts.shift()
            continue
          }
          if (!(await this.sendChunk(chatId, head, true))) break
          parts.shift()
        }
        // Persist whatever remains (drained chats are written as empty rows).
        this.persistOutboxChat(chatId)
        if (parts.length === 0) this.outbox.delete(chatId)
      }
    } finally {
      this.flushingOutbox = false
      // Anything left means the outage continues — try again later.
      if (this.outbox.size > 0) this.armOutboxFlush()
    }
  }
}

/**
 * Degradation classification for a Telegram turn failure (Requirement 2.10 /
 * Property 5). Deliberately mirrors — but does NOT cross-import — the
 * Orchestrator's private `isRateLimitError`, so the bridge's classifier stays
 * local and the two can evolve independently.
 *   • 'provider-429'     — rate-limit / HTTP 429 / quota rejection
 *   • 'context-overflow' — context / token-window exhaustion
 *   • 'unknown/other'    — the catch-all bucket (the design's "handle-leak"
 *                          bucket): an as-yet-unknown trigger captured for a
 *                          real trace WITHOUT guess-fixing it.
 */
type TelegramDegradationClass = 'provider-429' | 'context-overflow' | 'unknown/other'

/**
 * Classify a Telegram turn-failure message defensively by string-matching the
 * provider error text/status. Empty/undefined messages fall through to the
 * catch-all bucket. Pure + side-effect-free so it is trivially unit-testable.
 */
function classifyTelegramDegradation(message?: string): TelegramDegradationClass {
  if (!message) return 'unknown/other'
  const m = message.toLowerCase()
  if (
    m.includes('429') ||
    m.includes('rate limit') ||
    m.includes('rate-limit') ||
    m.includes('ratelimit') ||
    m.includes('too many requests') ||
    m.includes('quota')
  ) {
    return 'provider-429'
  }
  if (
    m.includes('context length') ||
    m.includes('maximum context') ||
    m.includes('too many tokens') ||
    m.includes('context window')
  ) {
    return 'context-overflow'
  }
  return 'unknown/other'
}

/**
 * Split `text` into chunks of at most `max` UTF-16 code units WITHOUT splitting
 * a surrogate pair (emoji, astral chars) across a boundary — a naive
 * `slice(i, i+max)` can cut a 👍 in half, producing a mojibake character at the
 * chunk edge. Iterating by code point keeps each grapheme intact.
 */
function chunkByCodepoints(text: string, max: number): string[] {
  if (text.length <= max) return text ? [text] : []
  const chunks: string[] = []
  let current = ''
  for (const ch of text) {
    // ch is a full code point (1 or 2 UTF-16 units). If adding it would exceed
    // the cap, flush the current chunk first.
    if (current.length + ch.length > max) {
      chunks.push(current)
      current = ''
    }
    current += ch
  }
  if (current) chunks.push(current)
  return chunks
}



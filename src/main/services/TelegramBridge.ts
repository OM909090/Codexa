import { Bot, GrammyError, HttpError, InputFile } from 'grammy'
import { run, type RunnerHandle } from '@grammyjs/runner'
import { createLogger } from '@shared/logger'
import type { AgentEvent } from '@shared/types'
import type { IChatService, IConfigService, IEventBus, ITelegramService } from '../contracts'
import type { PathValidator } from '../security/PathValidator'
import { reportError } from '../core/ErrorReporter'
import { emitChannelHealth } from '../core/channelHealth'
import { changedUnder } from '../core/settingsDiagnostics'

const log = createLogger('telegram')

const TG_MAX = 4096
/** Upper bound on inbound text handed to the agent. Telegram caps text at 4096,
 *  but inbound bridge messages bypass IPC's security.clamp (they call
 *  chat.start directly), so clamp defensively as a second line of defense. */
const MAX_INBOUND_CHARS = 8000

/**
 * Telegram bot bridge. Incoming text messages become `telegram`-workspace agent
 * turns; the streamed assistant reply for that task is collected and sent back
 * to the originating chat. Enabled + tokened via Settings; reconfigured live.
 */
export class TelegramBotService implements ITelegramService {
  private bot: Bot | null = null
  private runner: RunnerHandle | null = null
  private unsubBus: (() => void) | null = null
  private readonly taskChat = new Map<string, number>()
  private readonly taskBuf = new Map<string, string>()
  /** Most recent chat id we heard from — the default recipient for media sends
   *  now that the session is no longer scoped by chat id. */
  private lastChatId: number | null = null
  private activeToken = ''
  private activeEnabled = false
  /** Pending polling-restart timer (after a transient runner failure). */
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  /** Per-task watchdog timers: if a task never emits done/error (crash, dropped
   *  event), taskChat/taskBuf would leak forever and the user would get no
   *  reply. The watchdog force-cleans up + sends a fallback. */
  private readonly taskWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()
  private static readonly TASK_WATCHDOG_MS = 5 * 60_000
  /** Cap per-task reply-buffer growth. A runaway/looping agent could otherwise
   *  stream unbounded `text_delta` into taskBuf and exhaust memory before
   *  done/error fires. Once hit we stop appending and mark the reply truncated. */
  private static readonly MAX_TASK_BUF_CHARS = 64_000
  private static readonly TRUNCATION_MARKER = '\n…[reply truncated]'
  /** Throttle (ms) for the `allowAll` security warning so an open bot never
   *  floods the log on every inbound message while still surfacing the risk. */
  private lastAllowAllWarn = 0

  constructor(
    private readonly config: IConfigService,
    private readonly chat: IChatService,
    private readonly bus: IEventBus,
    private readonly paths?: PathValidator
  ) {}

  async start(): Promise<void> {
    const tg = this.config.get().telegram
    if (!tg.enabled || !tg.botToken) {
      log.info('telegram disabled or no token; not starting')
      return
    }
    if (this.bot) return

    const bot = new Bot(tg.botToken)
    this.bot = bot

    bot.catch((err) => {
      const e = err.error
      if (e instanceof GrammyError) log.error('telegram api error:', e.description)
      else if (e instanceof HttpError) log.error('telegram network error:', e)
      else log.error('telegram error:', e)
    })

    bot.command('start', (ctx) => {
      // Authorize BEFORE replying: an unauthorized chat should not even learn
      // the bot is online/paired. Mirror the fail-closed check used for text.
      if (!this.authorize(ctx.chat.id)) {
        log.warn('ignoring /start from unauthorized chat', ctx.chat.id)
        return ctx.reply('This assistant is private and not paired with this chat.').catch(() => undefined)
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
        return ctx.reply('This assistant is private and not paired with this chat.').catch(() => undefined)
      }
      // Drop the bridge's own task bookkeeping FIRST so the abort that
      // resetConversation triggers can't surface as a spurious "(no response)"
      // reply for the superseded turn (its `done` event finds no chat mapping).
      this.clearAllTasks()
      try {
        this.chat.resetConversation('telegram')
        return ctx.reply('🔄 Started a fresh conversation. Previous context cleared.')
      } catch (err) {
        log.error('telegram /reset failed:', err)
        return ctx.reply('Sorry — I could not reset the conversation.').catch(() => undefined)
      }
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
        try { await ctx.reply('This assistant is private and not paired with this chat.') } catch { /* ignore */ }
        return
      }
      try {
        // The "typing…" indicator is cosmetic and MUST NOT gate the turn. It's
        // the first network call in this handler, so a transient failure here
        // (Telegram API hiccup) would otherwise throw before `chat.start` runs —
        // the agent turn never starts and the user gets no reply at all. Fire it
        // best-effort and swallow any error so the task always starts.
        void ctx.replyWithChatAction('typing').catch(() => undefined)
        // The Telegram bot is a SINGLE-owner bridge: only the owner talks to it,
        // so every message continues ONE persistent 'telegram' session (resumed
        // across restarts by ChatService). We intentionally do NOT scope by chat
        // id — that would fragment the owner's context into a new session per
        // chat and defeat the "one continuing conversation" model. Reply routing
        // stays correct because we map taskId → chatId here, independent of the
        // session/memory key.
        this.lastChatId = chatId
        const { taskId } = await this.chat.start('telegram', text)
        this.taskChat.set(taskId, chatId)
        this.taskBuf.set(taskId, '')
        this.armWatchdog(taskId, chatId)
      } catch (err) {
        log.error('failed to start telegram task:', err)
        // Best-effort: the reply itself can fail over the same flaky network —
        // don't let that surface as an unhandled rejection.
        try { await ctx.reply('Sorry — I could not start that task.') } catch { /* ignore */ }
      }
    })

    this.unsubBus = this.bus.on('agent:event', (ev) => this.onAgentEvent(ev as AgentEvent))

    // Long-polling runner (non-blocking).
    this.runner = run(bot)
    this.superviseRunner(this.runner)
    this.activeToken = tg.botToken
    this.activeEnabled = tg.enabled
    log.info('telegram bot started')
    // Additive channel-health: polling is live → connected.
    emitChannelHealth(this.bus, { channel: 'telegram', status: 'connected' })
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
      const conflict = err instanceof GrammyError && err.error_code === 409
      const desc = err instanceof GrammyError ? err.description : (err as Error)?.message ?? String(err)
      if (conflict) log.warn('telegram polling conflict (another instance still polling) — recovering:', desc)
      else log.error('telegram polling stopped:', desc)
      // Only recover if we're still meant to be running (not during stop()).
      // A 409 conflict means another getUpdates long-poll is still held by
      // Telegram — including our OWN just-superseded one, which Telegram keeps
      // alive for its poll timeout (~30s). Back off LONGER than that window so
      // the stale poll fully expires before we retry, otherwise we collide with
      // ourselves forever. Non-conflict errors retry quickly.
      if (this.bot && this.activeEnabled) {
        // Additive channel-health: a backoff restart is scheduled → retrying.
        emitChannelHealth(this.bus, { channel: 'telegram', status: 'retrying', detail: conflict ? 'polling conflict' : desc })
        this.scheduleRestart(conflict ? 45_000 : 5_000)
      }
    })
  }

  /** Restart long-polling once after `delayMs` (debounced; backs off on repeat failure). */
  private scheduleRestart(delayMs: number): void {
    if (this.restartTimer) return
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      void this.restartPolling()
    }, delayMs)
  }

  /**
   * Replace the polling runner with a single fresh one. Critically it STOPS the
   * previous runner first — otherwise `run()` would start a second long-poll on
   * the same bot and the two would 409 each other forever (the recover→conflict
   * loop). One runner in, one runner out.
   */
  private async restartPolling(): Promise<void> {
    if (!this.bot || !this.activeEnabled) return
    try {
      if (this.runner) await this.runner.stop()
    } catch {
      /* runner may already be stopped */
    }
    this.runner = null
    if (!this.bot || !this.activeEnabled) return
    try {
      this.runner = run(this.bot)
      this.superviseRunner(this.runner)
      log.info('telegram polling restarted')
      // Additive channel-health: polling recovered → connected.
      emitChannelHealth(this.bus, { channel: 'telegram', status: 'connected' })
    } catch (err) {
      log.error('telegram polling restart failed; will retry:', err)
      emitChannelHealth(this.bus, { channel: 'telegram', status: 'retrying', detail: 'restart failed' })
      this.scheduleRestart(30_000)
    }
  }

  async stop(): Promise<void> {
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null }
    this.unsubBus?.()
    this.unsubBus = null
    if (this.runner?.isRunning()) await this.runner.stop()
    this.runner = null
    this.bot = null
    this.activeToken = ''
    this.activeEnabled = false
    this.taskChat.clear()
    this.taskBuf.clear()
    for (const t of this.taskWatchdogs.values()) clearTimeout(t)
    this.taskWatchdogs.clear()
    this.lastChatId = null
    log.info('telegram bot stopped')
    // Additive channel-health: polling stopped → disconnected.
    emitChannelHealth(this.bus, { channel: 'telegram', status: 'disconnected' })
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
      // always visible in the log, and still scope the grant to a known chat
      // id when we have an allowlist so the blast radius is auditable.
      const now = Date.now()
      if (now - this.lastAllowAllWarn > 60_000) {
        this.lastAllowAllWarn = now
        log.warn(
          'SECURITY: telegram.allowAll is ENABLED — ANY Telegram user can drive the agent ' +
            '(shell/desktop/browser tools). Disable allowAll and use allowedChatIds to restrict access.',
          { chatId }
        )
      }
      return true
    }
    if (tg.allowedChatIds.includes(chatId)) return true
    if (tg.allowedChatIds.length === 0) {
      log.info('pairing telegram owner (first contact):', chatId)
      this.config.save({ telegram: { allowedChatIds: [chatId] } })
      return true
    }
    return false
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
   * Send a media attachment to a chat. `source` is a local file path, an
   * http(s) URL, or a Telegram file_id. Mirrors the WhatsApp media tool so the
   * assistant can attach images/video/documents/audio/stickers anywhere.
   */
  async sendMedia(
    chatId: number,
    opts: { type: 'image' | 'video' | 'document' | 'audio' | 'sticker'; source: string; caption?: string }
  ): Promise<void> {
    if (!this.bot) throw new Error('Telegram bot is not running')
    const file = this.resolveMediaInput(opts.source)
    const caption = opts.caption?.trim() || undefined
    switch (opts.type) {
      case 'image': await this.bot.api.sendPhoto(chatId, file, { caption }); break
      case 'video': await this.bot.api.sendVideo(chatId, file, { caption }); break
      case 'audio': await this.bot.api.sendAudio(chatId, file, { caption }); break
      case 'sticker': await this.bot.api.sendSticker(chatId, file); break
      case 'document':
      default: await this.bot.api.sendDocument(chatId, file, { caption }); break
    }
  }

  /**
   * Resolve a media source to what grammy expects. Remote (http[s]) and
   * Telegram file_ids (numeric) pass through as strings; a LOCAL path is read
   * off-device and therefore MUST clear the PathValidator firewall first, so a
   * model-chosen source can't exfiltrate a protected credential store.
   */
  private resolveMediaInput(source: string): InputFile | string {
    const s = source.trim()
    if (/^(https?:)/i.test(s) || /^-?\d+$/.test(s)) return s
    // data: URL (e.g. a captured screenshot) → decode straight to a buffer so
    // it never has to masquerade as a filesystem path (which the firewall would
    // reject). No PathValidator needed — nothing is read off the device.
    if (/^data:/i.test(s)) {
      const m = /^data:([^;,]*)(?:;charset=[^;,]+)?(;base64)?,(.*)$/is.exec(s)
      if (!m) throw new Error('invalid data: URL for media source')
      const [, mime, isB64, payload] = m
      const buf = isB64 ? Buffer.from(payload ?? '', 'base64') : Buffer.from(decodeURIComponent(payload ?? ''), 'utf8')
      const ext = (mime || 'image/png').split('/')[1]?.split('+')[0] || 'png'
      return new InputFile(buf, `capture.${ext}`)
    }
    const p = s.startsWith('file://') ? new URL(s).pathname : s
    const safe = this.paths ? this.paths.validate(p) : p
    return new InputFile(safe)
  }

  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return
    const chatId = this.taskChat.get(ev.taskId)
    if (chatId === undefined) return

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
      const text = (this.taskBuf.get(ev.taskId) ?? '').trim() || '(no response)'
      // `send` handles its own delivery errors internally, but guard the
      // fire-and-forget call anyway so an unexpected throw can never escape as
      // a process-level unhandledRejection.
      this.dispatchSend(chatId, text)
      this.cleanupTask(ev.taskId)
    } else if (ev.type === 'error') {
      // Harden+repro (§2.10 / Property 5): capture the turn degradation as a
      // classified reproduction log BEFORE the apology send, so the specific
      // trigger is recorded even if the apology send itself later fails. The
      // apology send + task cleanup below are unchanged.
      this.reportDegradation('agent_error', ev.message)
      this.dispatchSend(chatId, `⚠ ${ev.message}`)
      this.cleanupTask(ev.taskId)
    }
  }

  /** Arm a per-task watchdog so a task that never completes can't leak its
   *  bookkeeping (and the user still gets a reply). */
  private armWatchdog(taskId: string, chatId: number): void {
    const timer = setTimeout(() => {
      if (!this.taskChat.has(taskId)) return
      log.warn('telegram task watchdog fired; cancelling + replying', taskId)
      try { this.chat.cancel(taskId) } catch { /* best-effort */ }
      const buf = (this.taskBuf.get(taskId) ?? '').trim()
      this.dispatchSend(chatId, buf || 'Sorry — that took too long and was cancelled.')
      this.cleanupTask(taskId)
    }, TelegramBotService.TASK_WATCHDOG_MS)
    this.taskWatchdogs.set(taskId, timer)
  }

  private cleanupTask(taskId: string): void {
    this.taskChat.delete(taskId)
    this.taskBuf.delete(taskId)
    const timer = this.taskWatchdogs.get(taskId)
    if (timer) { clearTimeout(timer); this.taskWatchdogs.delete(taskId) }
  }

  /** Forget ALL tracked tasks + their watchdogs (used on /reset). Any pending
   *  agent events for these tasks then find no chat mapping and are ignored, so
   *  a superseded turn can't post a stray reply after the context was reset. */
  private clearAllTasks(): void {
    for (const timer of this.taskWatchdogs.values()) clearTimeout(timer)
    this.taskWatchdogs.clear()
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
    if (!this.bot) return
    // A transient Telegram API/network hiccup used to SILENTLY drop the reply
    // (log-only, no retry) — the user just got nothing (S2). Retry each chunk a
    // few times with backoff; if it still fails, surface it through the unified
    // error contract instead of swallowing. Remaining chunks are still attempted
    // so a single failed chunk doesn't lose the rest of a long reply.
    for (const part of chunkByCodepoints(text, TG_MAX)) {
      let delivered = false
      for (let attempt = 0; attempt < 3 && !delivered; attempt++) {
        try {
          await this.bot.api.sendMessage(chatId, part)
          delivered = true
        } catch (err) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 800 * (attempt + 1)))
            continue
          }
          log.error('telegram send failed after retries:', err)
          reportError(this.bus, {
            code: 'telegram.send_failed',
            source: 'telegram',
            severity: 'error',
            userMessage: 'Failed to deliver a Telegram reply after 3 attempts.',
            error: err,
            recoverable: false
          })
          // Additive harden+repro (§2.10): also capture the send failure as a
          // classified degradation trace. Purely additive — the preserved
          // `telegram.send_failed` report and the retry loop above are unchanged.
          this.reportDegradation('reply_send', err)
        }
      }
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



import { Bot, InlineKeyboard, GrammyError, HttpError, type Context } from 'grammy'
import { run } from '@grammyjs/runner'
import { apiThrottler } from '@grammyjs/transformer-throttler'
import { createLogger } from '@shared/logger'
import type { AgentEvent, WorkspaceId } from '@shared/types'
import type { ChatService } from '../chat/ChatService'
import type { ConfigService } from '../core/ConfigService'

const log = createLogger('telegram')

// ─── Per-chat state ──────────────────────────────────────────────────────────

interface ChatState {
  /** Current active task id (for cancel / status). */
  taskId: string | null
  /** Accumulated assistant text (rebuilt from text_delta events). */
  accumulatedText: string
  /** Telegram message id of the streaming message we're editing. */
  streamingMsgId: number | null
  /** Number of tool calls seen in the current task. */
  toolCallCount: number
  /** Map toolId → short label for status line. */
  activeTools: Map<string, string>
  /** The workspace this chat defaults to. */
  workspace: WorkspaceId
  /** Whether a task is currently running. */
  running: boolean
  /** Last edit timestamp for throttling. */
  lastEdit: number
}

/** Extract taskId from any AgentEvent that has one. */
function getTaskId(event: AgentEvent): string | undefined {
  if ('taskId' in event) return event.taskId
  return undefined
}

// ─── TelegramBotService ──────────────────────────────────────────────────────

export class TelegramBotService {
  private bot: Bot | null = null
  private chatStates = new Map<number, ChatState>()

  /** V5: Per-chat rate limiter — last message timestamp per chat. */
  private lastMessageTime = new Map<number, number>()

  /** Pending approval gates: short random key → { taskId, toolId, chatId, messageId }. */
  private pendingApprovals = new Map<string, { taskId: string; toolId: string; chatId: number; messageId: number }>()

  constructor(
    private readonly settings: ConfigService,
    private readonly chat: ChatService
  ) {}

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  /** Start the bot (polling mode). Call on app boot. */
  start(): void {
    const s = this.settings.get().telegram
    if (!s.botToken) {
      log.info('Telegram bot disabled (no botToken)')
      return
    }

    this.bot = new Bot(s.botToken)
    this.bot.api.config.use(apiThrottler())

    this.registerCommands()
    this.registerMessageHandlers()
    this.registerCallbackHandlers()

    this.bot.catch((err) => {
      const ctx = err.ctx
      log.error(`Error handling update ${ctx.update.update_id}:`)
      const e = err.error
      if (e instanceof GrammyError) {
        log.error('Telegram API error:', e.description)
      } else if (e instanceof HttpError) {
        log.error('Network error:', e)
      } else {
        log.error('Unknown error:', e)
      }
    })

    // Use @grammyjs/runner for concurrent update processing.
    // Do NOT also call bot.start() — that would create a second polling loop.
    log.info('Starting Telegram bot (polling)')
    run(this.bot)
  }

  /** Stop the bot gracefully. */
  async stop(): Promise<void> {
    if (this.bot) {
      await this.bot.stop()
      this.bot = null
      log.info('Telegram bot stopped')
    }
  }

  /** Check if the bot is active. */
  isRunning(): boolean {
    return this.bot !== null
  }

  // ── Event handling (called from broadcast fan-out) ─────────────────────────

  /**
   * Handle an AgentEvent. Routes to the correct chat based on sessionId/taskId.
   * Called from the broadcast function in index.ts.
   */
  handleEvent(event: AgentEvent): void {
    if (!this.bot) return

    const taskId = getTaskId(event)
    if (!taskId) return

    // Find which chat owns this event by looking up taskId → chatId
    const chatId = this.findChatForTask(taskId)
    if (chatId === null) return

    const state = this.chatStates.get(chatId)
    if (!state || state.taskId !== taskId) return

    this.processEvent(chatId, state, event)
  }

  private findChatForTask(taskId: string): number | null {
    for (const [chatId, state] of this.chatStates) {
      if (state.taskId === taskId) return chatId
    }
    return null
  }

  private async processEvent(chatId: number, state: ChatState, event: AgentEvent): Promise<void> {
    if (!this.bot) return

    try {
      switch (event.type) {
        case 'started':
          // Task started — show title if verbose
          if (event.title) {
            log.info(`Task started: ${event.title}`)
          }
          break

        case 'text_delta':
          state.accumulatedText += event.text
          await this.editStreamingMessage(chatId, state)
          break

        case 'thought':
          // Controller narration — append as subtle text
          state.accumulatedText += `\n\n_${event.text}_`
          await this.editStreamingMessage(chatId, state)
          break

        case 'tool_call':
          state.toolCallCount++
          state.activeTools.set(event.toolId, event.name)
          await this.updateToolStatus(chatId, state)
          break

        case 'tool_result':
          state.activeTools.delete(event.toolId)
          break

        case 'subagent':
          // Sub-agent lifecycle — show status
          if (event.action === 'spawned') {
            state.accumulatedText += `\n\n🚀 Spawning ${event.role} sub-agent...`
            await this.editStreamingMessage(chatId, state)
          } else if (event.action === 'done' && event.result) {
            state.accumulatedText += `\n\n✅ ${event.role} done`
            await this.editStreamingMessage(chatId, state)
          } else if (event.action === 'failed') {
            state.accumulatedText += `\n\n❌ ${event.role} failed: ${event.error ?? 'unknown'}`
            await this.editStreamingMessage(chatId, state)
          }
          break

        case 'delegation':
          state.accumulatedText += `\n\n↗️ Delegating to ${event.toWorkspace}...`
          await this.editStreamingMessage(chatId, state)
          break

        case 'done':
          await this.handleDone(chatId, state, event)
          break

        case 'error':
          await this.handleError(chatId, state, event)
          break

        case 'session_status':
          if (event.toolCount !== undefined) {
            state.toolCallCount = event.toolCount
          }
          break

        // These events are informational — no Telegram action needed
        case 'plan':
        case 'todo':
        case 'diff':
        case 'pipeline':
          break
      }
    } catch (err) {
      log.error(`Error processing event for chat ${chatId}:`, err)
    }
  }

  // ── Streaming message editing ──────────────────────────────────────────────

  private async editStreamingMessage(chatId: number, state: ChatState): Promise<void> {
    if (!this.bot || !state.streamingMsgId) return

    const displayText = this.buildStreamingText(state)
    const now = Date.now()

    // Throttle edits: max once per 800ms
    if (now - state.lastEdit < 800) return
    state.lastEdit = now

    try {
      await this.bot.api.editMessageText(chatId, state.streamingMsgId, displayText)
    } catch (err: any) {
      if (err?.description?.includes('not modified')) return
      if (err?.error_code === 429) {
        await new Promise(r => setTimeout(r, 5000))
        return
      }
      log.error('Failed to edit streaming message:', err)
    }
  }

  private buildStreamingText(state: ChatState): string {
    const parts: string[] = []

    if (state.accumulatedText) {
      parts.push(state.accumulatedText)
    }

    // Tool status bar
    if (state.activeTools.size > 0 || state.toolCallCount > 0) {
      const lines: string[] = ['']
      if (state.activeTools.size > 0) {
        for (const [, name] of state.activeTools) {
          lines.push(`  ⚡ ${name}...`)
        }
      }
      if (state.toolCallCount > 0) {
        lines.push(`  🔧 ${state.toolCallCount} tool call${state.toolCallCount > 1 ? 's' : ''}`)
      }
      parts.push(lines.join('\n'))
    }

    if (!parts.length) return '⏳ Thinking...'
    return parts.join('\n')
  }

  // ── Tool status updates ────────────────────────────────────────────────────

  private async updateToolStatus(chatId: number, state: ChatState): Promise<void> {
    const s = this.settings.get().telegram
    if (!s.verboseToolCalls) return
    if (!this.bot || !state.streamingMsgId) return

    // Throttle tool status updates to avoid rate limits
    const now = Date.now()
    if (now - state.lastEdit < 1200) return

    const displayText = this.buildStreamingText(state)
    state.lastEdit = now
    try {
      await this.bot.api.editMessageText(chatId, state.streamingMsgId, displayText)
    } catch {
      // Best effort — don't break on edit failures
    }
  }

  // ── Done / Error handling ──────────────────────────────────────────────────

  private async handleDone(chatId: number, state: ChatState, event: AgentEvent): Promise<void> {
    if (!this.bot) return

    state.running = false
    state.activeTools.clear()

    // Build final response
    const parts: string[] = []
    if (state.accumulatedText) {
      parts.push(state.accumulatedText)
    }

    // Stats footer
    const stats: string[] = []
    if (state.toolCallCount > 0) {
      stats.push(`🔧 ${state.toolCallCount} tool call${state.toolCallCount > 1 ? 's' : ''}`)
    }
    if (event.type === 'done' && event.usage) {
      const totalTokens = event.usage.input + event.usage.output
      stats.push(`📊 ${totalTokens.toLocaleString()} tokens`)
    }
    if (stats.length > 0) {
      parts.push(`\n---\n${stats.join(' · ')}`)
    }

    const finalText = parts.length > 0 ? parts.join('\n') : '✅ Task complete.'

    // Edit the streaming message to final state
    if (state.streamingMsgId) {
      try {
        await this.bot.api.editMessageText(chatId, state.streamingMsgId, finalText)
      } catch {
        await this.bot.api.sendMessage(chatId, finalText)
      }
    }

    // Reset state
    state.taskId = null
    state.accumulatedText = ''
    state.streamingMsgId = null
    state.toolCallCount = 0
  }

  private async handleError(chatId: number, state: ChatState, event: AgentEvent): Promise<void> {
    if (!this.bot) return

    const errorMsg = event.type === 'error' ? event.message : 'Unknown error'
    const errorText = `❌ Error: ${errorMsg}`

    if (state.streamingMsgId) {
      try {
        await this.bot.api.editMessageText(chatId, state.streamingMsgId, errorText)
      } catch {
        await this.bot.api.sendMessage(chatId, errorText)
      }
    } else {
      await this.bot.api.sendMessage(chatId, errorText)
    }
  }

  // ── Commands ───────────────────────────────────────────────────────────────

  private registerCommands(): void {
    if (!this.bot) return

    this.bot.command('start', async (ctx) => {
      if (!this.isAllowed(ctx)) return
      await ctx.reply(
        '🤖 **Codexa Agent Bot**\n\n' +
        'Send any message to start a task.\n\n' +
        '**Commands:**\n' +
        '/cancel — Cancel running task\n' +
        '/status — Show active sessions\n' +
        '/switch <workspace> — Switch workspace (assistant/code)\n' +
        '/clear — Clear chat state\n' +
        '/help — Show this help',
        { parse_mode: 'Markdown' }
      )
    })

    this.bot.command('help', async (ctx) => {
      if (!this.isAllowed(ctx)) return
      await ctx.reply(
        '**How to use:**\n\n' +
        'Simply type any message and the agent will process it.\n\n' +
        '**Commands:**\n' +
        '/cancel — Cancel the current running task\n' +
        '/status — Show what\'s running\n' +
        '/switch assistant — Switch to assistant workspace\n' +
        '/switch code — Switch to code workspace\n' +
        '/clear — Reset chat state\n' +
        '/help — This message',
        { parse_mode: 'Markdown' }
      )
    })

    this.bot.command('cancel', async (ctx) => {
      if (!this.isAllowed(ctx)) return
      if (!this.checkChatRateLimit(ctx.chat.id)) return
      const state = this.chatStates.get(ctx.chat.id)
      if (state?.taskId && state.running) {
        this.chat.cancel(state.taskId)
        state.running = false
        state.taskId = null
        await ctx.reply('✅ Task cancelled.')
      } else {
        await ctx.reply('Nothing running to cancel.')
      }
    })

    this.bot.command('status', async (ctx) => {
      if (!this.isAllowed(ctx)) return
      if (!this.checkChatRateLimit(ctx.chat.id)) return
      const states = this.chatStates.get(ctx.chat.id)
      if (states?.running) {
        await ctx.reply(
          `⚡ **Active Task**\n` +
          `Workspace: ${states.workspace}\n` +
          `Tool calls: ${states.toolCallCount}\n` +
          `Text length: ${states.accumulatedText.length} chars`,
          { parse_mode: 'Markdown' }
        )
      } else {
        const sessions = this.chat.listState()
        if (sessions.length === 0) {
          await ctx.reply('No active sessions.')
        } else {
          const lines = sessions.map(s =>
            `• ${s.workspace}: ${s.status} — ${s.title || '(untitled)'} (${s.toolCount} tools)`
          )
          await ctx.reply(`**Sessions:**\n${lines.join('\n')}`, { parse_mode: 'Markdown' })
        }
      }
    })

    this.bot.command('switch', async (ctx) => {
      if (!this.isAllowed(ctx)) return
      if (!this.checkChatRateLimit(ctx.chat.id)) return
      const target = ctx.match?.trim()
      if (target !== 'assistant' && target !== 'code') {
        await ctx.reply('Usage: /switch <assistant|code>')
        return
      }
      const state = this.getOrCreateState(ctx.chat.id)
      state.workspace = target
      await ctx.reply(`✅ Workspace set to **${target}**`, { parse_mode: 'Markdown' })
    })

    this.bot.command('clear', async (ctx) => {
      if (!this.isAllowed(ctx)) return
      if (!this.checkChatRateLimit(ctx.chat.id)) return
      this.chatStates.delete(ctx.chat.id)
      await ctx.reply('Chat state cleared.')
    })
  }

  // ── Message handlers ───────────────────────────────────────────────────────

  private registerMessageHandlers(): void {
    if (!this.bot) return

    // Handle text messages
    this.bot.on('message:text', async (ctx) => {
      if (!this.isAllowed(ctx)) return

      const text = ctx.message.text.trim()
      if (!text) return

      // V5: Per-chat rate limit — reject if less than 2 seconds since last message.
      const now = Date.now()
      const lastTime = this.lastMessageTime.get(ctx.chat.id) ?? 0
      if (now - lastTime < 2000) {
        await ctx.reply('Please wait before sending another message')
        return
      }
      this.lastMessageTime.set(ctx.chat.id, now)

      const state = this.getOrCreateState(ctx.chat.id)

      // If already running, queue or reject
      if (state.running) {
        await ctx.reply('⏳ Task already running. Use /cancel to stop it first.')
        return
      }

      // Start a new task
      state.running = true
      state.accumulatedText = ''
      state.toolCallCount = 0
      state.activeTools.clear()
      state.lastEdit = 0

      // Send initial "thinking" message
      const msg = await ctx.reply('⏳ Thinking...')
      state.streamingMsgId = msg.message_id

      // Dispatch to ChatService
      const taskId = this.chat.startFromTelegram(text)
      state.taskId = taskId

      log.info(`Task ${taskId} started for chat ${ctx.chat.id}`)
    })

    // Handle non-text messages
    this.bot.on('message', async (ctx) => {
      if (!this.isAllowed(ctx)) return
      if ('text' in ctx.message) return
      await ctx.reply('Only text messages are supported for now.')
    })
  }

  // ── Callback query handlers (inline keyboards for tool approval) ───────────

  private registerCallbackHandlers(): void {
    if (!this.bot) return

    // Handle approve buttons: approve_{shortCode}
    this.bot.callbackQuery(/^approve_(.+)$/, async (ctx) => {
      const shortCode = ctx.match?.[1]
      if (!shortCode) {
        await ctx.answerCallbackQuery({ text: 'Invalid callback.', show_alert: true })
        return
      }

      const entry = this.pendingApprovals.get(shortCode)
      if (!entry) {
        await ctx.answerCallbackQuery({ text: 'This request has expired.', show_alert: true })
        return
      }

      await ctx.answerCallbackQuery({ text: 'Approved!' })
      await ctx.editMessageText(`🔧 Tool approved ✅`).catch(() => { /* best-effort */ })
      this.chat.resolveApproval(entry.taskId, entry.toolId, true)
      this.pendingApprovals.delete(shortCode)
    })

    // Handle deny buttons: deny_{shortCode}
    this.bot.callbackQuery(/^deny_(.+)$/, async (ctx) => {
      const shortCode = ctx.match?.[1]
      if (!shortCode) {
        await ctx.answerCallbackQuery({ text: 'Invalid callback.', show_alert: true })
        return
      }

      const entry = this.pendingApprovals.get(shortCode)
      if (!entry) {
        await ctx.answerCallbackQuery({ text: 'This request has expired.', show_alert: true })
        return
      }

      await ctx.answerCallbackQuery({ text: 'Denied.' })
      await ctx.editMessageText(`🔧 Tool denied ❌`).catch(() => { /* best-effort */ })
      this.chat.resolveApproval(entry.taskId, entry.toolId, false)
      this.pendingApprovals.delete(shortCode)
    })

    // Catch-all for unhandled callbacks (removes loading spinner)
    this.bot.on('callback_query:data', async (ctx) => {
      await ctx.answerCallbackQuery()
    })
  }

  // ── Tool approval via inline keyboard ──────────────────────────────────────

  /**
   * Send an approval request to a Telegram chat.
   * Uses a short random key to fit within Telegram's 64-byte callback data limit.
   */
  async requestToolApproval(
    chatId: number,
    taskId: string,
    toolId: string,
    toolName: string,
    toolInput: Record<string, unknown>,
    destructive: boolean
  ): Promise<void> {
    if (!this.bot) return

    // Generate a short random alphanumeric key for callback data.
    // This avoids UUID prefix collisions since we store the full mapping.
    const shortCode = this.generateShortCode()

    // Store full mapping for callback resolution
    this.pendingApprovals.set(shortCode, { taskId, toolId, chatId, messageId: 0 })

    const keyboard = new InlineKeyboard()
      .text('✅ Approve', `approve_${shortCode}`)
      .text('❌ Deny', `deny_${shortCode}`)

    const inputPreview = JSON.stringify(toolInput, null, 2).slice(0, 300)
    const dangerLabel = destructive ? '⚠️ DESTRUCTIVE' : 'Standard'

    const msg = await this.bot.api.sendMessage(chatId,
      `🔧 **Tool Approval Request**\n\n` +
      `Tool: \`${toolName}\`\n` +
      `Type: ${dangerLabel}\n` +
      `Input:\n\`\`\`\n${inputPreview}\n\`\`\``,
      {
        parse_mode: 'Markdown',
        reply_markup: keyboard
      }
    )

    // Update the stored messageId so we can edit it later
    const entry = this.pendingApprovals.get(shortCode)
    if (entry) entry.messageId = msg.message_id
  }

  /** Generate a 6-char random alphanumeric key for callback data. */
  private generateShortCode(): string {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
    let code = ''
    for (let i = 0; i < 6; i++) {
      code += chars[Math.floor(Math.random() * chars.length)]
    }
    // Ensure uniqueness
    if (this.pendingApprovals.has(code)) return this.generateShortCode()
    return code
  }

  // ── Authorization ──────────────────────────────────────────────────────────

  private isAllowed(ctx: Context): boolean {
    const chatId = ctx.chat?.id?.toString()
    if (!chatId) return false

    const s = this.settings.get().telegram
    if (s.allowedChatIds.length === 0) {
      log.warn(`Telegram message from ${chatId} rejected — allowedChatIds is empty`)
      return false
    }
    if (s.allowedChatIds.includes(chatId)) return true

    log.warn(`Unauthorized Telegram access from chat ${chatId}`)
    return false
  }

  // ── Per-chat rate limiting ─────────────────────────────────────────────────

  /** Check per-chat rate limit (2s cooldown). Returns true if allowed. */
  private checkChatRateLimit(chatId: number): boolean {
    const now = Date.now()
    const lastTime = this.lastMessageTime.get(chatId) ?? 0
    if (now - lastTime < 2000) {
      return false
    }
    this.lastMessageTime.set(chatId, now)
    return true
  }

  // ── State management ───────────────────────────────────────────────────────

  private getOrCreateState(chatId: number): ChatState {
    let state = this.chatStates.get(chatId)
    if (!state) {
      state = {
        taskId: null,
        accumulatedText: '',
        streamingMsgId: null,
        toolCallCount: 0,
        activeTools: new Map(),
        workspace: 'assistant',
        running: false,
        lastEdit: 0,
      }
      this.chatStates.set(chatId, state)
    }
    return state
  }

  /** Get state for a chat (for external inspection). */
  getState(chatId: number): ChatState | undefined {
    return this.chatStates.get(chatId)
  }
}

/**
 * WhatsApp item 6 — quoted replies, reactions, GIFs/emojis.
 *
 * Pins the Item 6 batch (NOT RUN — no node_modules in this extracted copy, so
 * run with `npm test` on the owner's side):
 *
 *   (a) `reply_to` (quote a specific message id) is accepted on
 *       `whatsapp_send_message` AND `whatsapp_send_media` — tool schema +
 *       tool run — and the plumbing underneath already carries it end to end:
 *       `WhatsAppBridge.send/sendMessage/sendMedia` → `WaRuntime.send`
 *       (`replyTo`/`replyToSender`) → the Go bridge's `/api/send`
 *       `reply_to`/`reply_to_sender` (`SendMessageRequest`, `buildContextInfo`
 *       in `resources/whatsapp-mcp/whatsapp-bridge/main.go`), which attaches
 *       the quote to text AND every media type. GIF (`type: "gif"`) and voice
 *       (`type: "voice"`) are in the media schema; the Go bridge converts a
 *       GIF to a looping mp4 (`GifPlayback`) and voice to Ogg/Opus. No Go
 *       change was needed — and none was made.
 *   (b) WHATSAPP_READ_TOOLS teaches: `reply_to` = swipe-right quote (pass the
 *       id of the message being answered), react = one emoji on a message
 *       (often + NO_REPLY), GIF = type "gif" (bridge converts to looping
 *       mp4), voice note = synthesize_speech → send_media type "voice",
 *       emojis go straight into text.
 *   (c) Emoji validation on `whatsapp_react` is the single existing
 *       `[...emoji].length > 8` check — kept, not duplicated (pinned at the
 *       8-vs-9 boundary). Text emojis pass through the send path unchanged:
 *       no sanitiser strips them (`MessagingTools` hands the string to the
 *       bridge as-is; the bridge only trims + surrogate-safe chunks it;
 *       the Go bridge sends it verbatim).
 *   (d) `whatsapp_send_message` has the same `readBack` as
 *       `telegram_send_message`: the "queued and will send on reconnect"
 *       text is observed:false (durable outbox, not delivered).
 *   (e) The bridge's `deliverReply` now quotes the triggering message: when
 *       the turn's `turnInfo` holds a message id, the thinking placeholder is
 *       revoked (best-effort, same path as NO_REPLY) and the final reply is
 *       sent fresh via `send()` with `replyTo` (+ `replyToSender` in groups).
 *       The placeholder-EDIT path is deliberately bypassed for quotes: the
 *       Go edit branch builds a plain `Conversation` edit and drops any
 *       quote, so quoting through it would silently send unquoted. A
 *       react-only turn still works: `whatsapp_react` + final text NO_REPLY
 *       sends nothing (placeholder revoked) — pinned here by the prompt's
 *       react+NO_REPLY teaching; the bridge NO_REPLY branch itself is a
 *       private method with no light harness, so it is NOT unit-tested here.
 *
 * KNOWN LIMITS (not fixed, see the batch report):
 *   • A reply queued while OFFLINE loses its quote: the durable outbox
 *     stores bare strings (`queueOutbound(jid, text)`), so `flushOutbound`
 *     re-sends without `replyTo`. The message still lands on reconnect —
 *     just unquoted.
 *   • The Go edit branch still cannot quote (see (e) above); quoting a
 *     reply therefore always costs a revoke + fresh send instead of an
 *     in-place edit of the "Thinking…" placeholder.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMessagingTools, type WhatsAppMediaSender, type TelegramMediaSender } from '../main/agent/tools/builtin/MessagingTools'
import type { PathValidator } from '../main/security/PathValidator'
import { composeSystemPrompt } from '../main/agent/context/systemPrompt'

const SIG = new AbortController().signal
const JID = '123@s.whatsapp.net'
const TRIGGER_ID = '3EB0ABC123'
const tg = { isConnected: () => false } as unknown as TelegramMediaSender
const fakePaths = { validate: (p: string) => p } as unknown as PathValidator

function waWith(overrides: Partial<WhatsAppMediaSender>): { wa: WhatsAppMediaSender; sent: Array<{ jid: string; text: string; opts?: { replyTo?: string } }>; media: Array<{ jid: string; opts: Record<string, unknown> }>; reacts: Array<{ jid: string; emoji: string; messageId?: string }> } {
  const sent: Array<{ jid: string; text: string; opts?: { replyTo?: string } }> = []
  const media: Array<{ jid: string; opts: Record<string, unknown> }> = []
  const reacts: Array<{ jid: string; emoji: string; messageId?: string }> = []
  const wa = {
    isConnected: () => true,
    findContacts: () => [],
    async sendMessage(jid: string, text: string, opts?: { replyTo?: string }) {
      sent.push({ jid, text, opts })
      return true
    },
    async sendMedia(jid: string, opts: { type: string; source: string; replyTo?: string }) {
      media.push({ jid, opts: opts as unknown as Record<string, unknown> })
    },
    async react(jid: string, emoji: string, messageId?: string) {
      reacts.push({ jid, emoji, messageId })
      return { ok: true, message: 'reacted', messageId: messageId ?? TRIGGER_ID }
    }
  } as unknown as WhatsAppMediaSender
  Object.assign(wa, overrides)
  return { wa, sent, media, reacts }
}

function toolNamed(wa: WhatsAppMediaSender, name: string) {
  const tools = createMessagingTools(wa, tg, fakePaths)
  const tool = tools.find((t) => t.name === name)!
  expect(tool).toBeDefined()
  return tool
}

// ── (a) reply_to on the send tools ─────────────────────────────────────────

describe('whatsapp_send_message — reply_to (quote)', () => {
  it('declares reply_to in its schema', () => {
    const { wa } = waWith({})
    const tool = toolNamed(wa, 'whatsapp_send_message')
    const props = tool.inputSchema.properties as Record<string, { description?: string }>
    expect(props.reply_to).toBeDefined()
    expect(props.reply_to!.description).toMatch(/quote/i)
  })

  it('passes reply_to through to the sender, and carries text emojis verbatim', async () => {
    const { wa, sent } = waWith({})
    const tool = toolNamed(wa, 'whatsapp_send_message')
    const res = await tool.run(
      { message: 'got it 👍', reply_to: TRIGGER_ID, __workspace: 'whatsapp', __conversationId: JID },
      SIG
    )
    expect(res.isError).toBeFalsy()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.opts?.replyTo).toBe(TRIGGER_ID)
    expect(sent[0]!.text).toBe('got it 👍')
  })

  it('sends unquoted when reply_to is absent', async () => {
    const { wa, sent } = waWith({})
    const tool = toolNamed(wa, 'whatsapp_send_message')
    await tool.run({ message: 'hi', __workspace: 'whatsapp', __conversationId: JID }, SIG)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.opts?.replyTo).toBeUndefined()
  })
})

describe('whatsapp_send_media — reply_to (quote) + gif/voice types', () => {
  it('declares reply_to in its schema, and gif + voice in the type enum', () => {
    const { wa } = waWith({})
    const tool = toolNamed(wa, 'whatsapp_send_media')
    const props = tool.inputSchema.properties as Record<string, { description?: string; enum?: string[] }>
    expect(props.reply_to).toBeDefined()
    expect(props.reply_to!.description).toMatch(/quote/i)
    expect(props.type!.enum).toContain('gif')
    expect(props.type!.enum).toContain('voice')
  })

  it('passes reply_to through to the sender (remote source skips local validation)', async () => {
    const { wa, media } = waWith({})
    const tool = toolNamed(wa, 'whatsapp_send_media')
    const res = await tool.run(
      { type: 'image', source: 'https://example.com/photo.png', reply_to: TRIGGER_ID, __workspace: 'whatsapp', __conversationId: JID },
      SIG
    )
    expect(res.isError).toBeFalsy()
    expect(media).toHaveLength(1)
    expect(media[0]!.opts.replyTo).toBe(TRIGGER_ID)
  })
})

// ── (c) whatsapp_react emoji validation (the single ≤8-code-point check) ───

describe('whatsapp_react — emoji validation', () => {
  it('reacts with one emoji, defaulting to the message this turn is answering', async () => {
    const { wa, reacts } = waWith({})
    const tool = toolNamed(wa, 'whatsapp_react')
    const res = await tool.run({ emoji: '👍', __workspace: 'whatsapp', __conversationId: JID }, SIG)
    expect(res.isError).toBeFalsy()
    expect(res.text).toMatch(/Reacted 👍/)
    expect(reacts).toHaveLength(1)
    expect(reacts[0]!.emoji).toBe('👍')
    expect(reacts[0]!.messageId).toBeUndefined()
  })

  it('reacts to an explicit message_id, and an empty emoji removes the reaction', async () => {
    const { wa, reacts } = waWith({})
    const tool = toolNamed(wa, 'whatsapp_react')
    const res = await tool.run(
      { emoji: '❤️', message_id: TRIGGER_ID, __workspace: 'whatsapp', __conversationId: JID },
      SIG
    )
    expect(res.isError).toBeFalsy()
    expect(reacts[0]!.messageId).toBe(TRIGGER_ID)
    const removed = await tool.run({ emoji: '', __workspace: 'whatsapp', __conversationId: JID }, SIG)
    expect(removed.isError).toBeFalsy()
    expect(removed.text).toMatch(/Removed the reaction/)
    expect(reacts[1]!.emoji).toBe('')
  })

  it('allows 8 code points but refuses 9 — the existing validator, unchanged', async () => {
    const { wa, reacts } = waWith({})
    const tool = toolNamed(wa, 'whatsapp_react')
    const eight = await tool.run({ emoji: '👍'.repeat(8), __workspace: 'whatsapp', __conversationId: JID }, SIG)
    expect(eight.isError).toBeFalsy()
    expect(reacts).toHaveLength(1)
    const nine = await tool.run({ emoji: '👍'.repeat(9), __workspace: 'whatsapp', __conversationId: JID }, SIG)
    expect(nine.isError).toBe(true)
    expect(nine.text).toMatch(/Pass ONE emoji/)
    expect(reacts).toHaveLength(1)
  })
})

// ── (d) readBack: queued is not delivered ──────────────────────────────────

describe('whatsapp_send_message — readBack treats queued as not-delivered', () => {
  it('returns observed:false for the offline-queued text', async () => {
    const { wa } = waWith({ sendMessage: (async () => false) as WhatsAppMediaSender['sendMessage'] })
    const tool = toolNamed(wa, 'whatsapp_send_message')
    const res = await tool.run({ message: 'hi', __workspace: 'whatsapp', __conversationId: JID }, SIG)
    expect(res.text).toMatch(/^WhatsApp is offline —/)
    expect(res.text).toMatch(/queued and will send on reconnect/)
    expect(tool.readBack).toBeDefined()
    const gate = await tool.readBack!({}, res)
    expect(gate.observed).toBe(false)
    expect(gate.detail).toMatch(/durable outbox/i)
  })

  it('returns observed:true when the send was delivered', async () => {
    const { wa } = waWith({})
    const tool = toolNamed(wa, 'whatsapp_send_message')
    const res = await tool.run({ message: 'hi', __workspace: 'whatsapp', __conversationId: JID }, SIG)
    expect(res.text).toMatch(/^Sent WhatsApp message/)
    const gate = await tool.readBack!({}, res)
    expect(gate).toEqual({ observed: true })
  })

  it('matches telegram_send_message readBack on the equivalent queued text', async () => {
    const { wa } = waWith({})
    const tools = createMessagingTools(wa, tg, fakePaths)
    const tgTool = tools.find((t) => t.name === 'telegram_send_message')!
    expect(tgTool.readBack).toBeDefined()
    const gate = await tgTool.readBack!(
      {},
      { text: 'Telegram is offline — the message to chat 1 was queued and will be sent on reconnect.' }
    )
    expect(gate.observed).toBe(false)
    expect(gate.detail).toMatch(/durable outbox/i)
  })
})

// ── (b) the prompt teaches reply_to / react / GIF / voice ──────────────────

describe('WhatsApp prompt — quoted replies, reactions, GIFs, voice', () => {
  function stable(ws: 'whatsapp' | 'telegram'): string {
    return composeSystemPrompt({ workspace: ws, voice: false, island: false, vision: 'unknown' }).stable
  }

  it('teaches reply_to as the swipe-right quote with the message id', () => {
    const s = stable('whatsapp')
    expect(s).toContain('swipe-right QUOTE')
    expect(s).toContain('reply_to')
    expect(s).toMatch(/id of the message you are answering/i)
  })

  it('teaches react as one emoji, often with NO_REPLY', () => {
    const s = stable('whatsapp')
    expect(s).toContain('whatsapp_react')
    expect(s).toMatch(/one emoji on a message/i)
    expect(s).toMatch(/often \+ NO_REPLY/)
  })

  it('teaches GIF as type gif with the bridge converting it to a looping mp4', () => {
    const s = stable('whatsapp')
    expect(s).toMatch(/type "gif" sends a looping GIF/i)
    expect(s).toMatch(/converts it to a looping mp4/i)
  })

  it('teaches voice notes as synthesize_speech → send_media type voice', () => {
    const s = stable('whatsapp')
    expect(s).toContain('synthesize_speech')
    expect(s).toContain('type:"voice"')
  })

  it('teaches emojis in text', () => {
    expect(stable('whatsapp')).toMatch(/Emojis go straight into text/i)
  })

  it('does not teach the WhatsApp toolkit to Telegram', () => {
    const s = stable('telegram')
    expect(s).not.toContain('WHATSAPP TOOLKIT')
    expect(s).not.toContain('swipe-right QUOTE')
  })
})

// ── (e) bridge deliverReply quotes the triggering message (source guard) ────
//
// deliverReply is private and needs a full bridge harness (config/chat/bus +
// a live runtime) to execute, so no unit test drives it here. This guard pins
// the wiring that was added: the quote branch reads the triggering message id
// from turnInfo, revokes the thinking placeholder instead of editing it
// (the Go edit branch drops quotes — see the comment at the branch), and sends
// the reply fresh with replyTo (+ replyToSender in groups).

describe('WhatsAppBridge.deliverReply — quotes the triggering message', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, '..', 'main', 'services', 'WhatsAppBridge.ts'), 'utf8')

  it('reads the triggering message id from turnInfo and sends with replyTo', () => {
    expect(src).toContain('const replyTo = turn?.messageId?.trim() || undefined')
    expect(src).toContain('replyTo,')
    expect(src).toContain('replyToSender: turn.senderJid')
  })

  it('documents why the placeholder-edit path is bypassed for quotes', () => {
    expect(src).toContain('QUOTE THE TRIGGERING MESSAGE')
    expect(src).toMatch(/Go edit branch builds a plain[\s\S]*?Conversation[\s\S]*?edit and drops any quote/s)
  })
})

import path from 'node:path'
import { swallow } from '@shared/swallow'
import { existsSync } from 'node:fs'
import type { WorkspaceId } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { PathValidator } from '../../../security/PathValidator'
import { perUserSubdir } from '../workspaceRoots'

type MediaType = 'image' | 'video' | 'document' | 'audio' | 'sticker'
const MEDIA_TYPES: MediaType[] = ['image', 'video', 'document', 'audio', 'sticker']

/**
 * Classify a media `source` the same way the bridges do: remote sources
 * (http(s)/data URLs, and Telegram numeric file_ids) are transmitted as-is,
 * while a LOCAL path is read off the device and therefore MUST pass the same
 * `PathValidator` firewall `FileService` uses (bugfix.md §2.1) — otherwise a
 * protected credential store (~/.ssh, ~/.config/codexa) could be exfiltrated to
 * an arbitrary contact.
 */
function classifyMediaSource(source: string, platform: 'wa' | 'tg'): { kind: 'remote' | 'local'; path?: string } {
  const s = source.trim()
  if (/^(https?:|data:)/i.test(s)) return { kind: 'remote' }
  // A bare numeric id is a Telegram file_id (already on Telegram's servers).
  // WhatsApp has no file_id concept, so a numeric string there is a LOCAL path
  // and MUST still pass the firewall — never classify it as remote.
  if (platform === 'tg' && /^\d+$/.test(s)) return { kind: 'remote' }
  if (/^file:\/\//i.test(s)) {
    try {
      return { kind: 'local', path: new URL(s).pathname }
    } catch {
      return { kind: 'local', path: s.replace(/^file:\/\//i, '') }
    }
  }
  return { kind: 'local', path: s }
}

/**
 * Validate a media source against the path firewall when it is a local file.
 * Returns null when the source is remote (nothing to validate) or valid, or an
 * error `ToolResult` when a local path is refused. Also surfaces the resolved
 * path so the caller can put it in the approval reason.
 */
function guardMediaSource(
  source: string,
  paths: PathValidator,
  platform: 'wa' | 'tg'
): { error?: ToolResult; resolvedPath?: string } {
  const cls = classifyMediaSource(source, platform)
  if (cls.kind === 'remote' || !cls.path) return {}
  try {
    const resolved = paths.validate(cls.path)
    return { resolvedPath: resolved }
  } catch (err) {
    return { error: { text: `Refused: ${err instanceof Error ? err.message : String(err)}`, isError: true } }
  }
}

/** Minimal surfaces the messaging tools need (implemented by the bridges). */
export interface WhatsAppMediaSender {
  isConnected(): boolean
  sendMedia(
    jid: string,
    opts: { type: MediaType; source: string; caption?: string; fileName?: string; mimetype?: string }
  ): Promise<void>
  /** Plain TEXT outbound send. Returns true if delivered now, false if queued
   *  (socket mid-reconnect) — the message still lands on reconnect. */
  sendMessage(jid: string, text: string): Promise<boolean>
  findContacts(query: string): Array<{ jid: string; name: string }>
  /** Group roster (subject + count + participants' name/number/admin) so the
   *  agent can see who's in a group and @mention them. Optional so other
   *  senders / tests can omit it. */
  groupInfo?(
    jid: string
  ): { jid: string; subject: string; count: number; participants: Array<{ jid: string; name: string; phone?: string; admin?: boolean }> } | null
  /** Post a WhatsApp STATUS ("story"). Optional so tests/other senders may omit
   *  it; the tool reports it as unavailable when absent. */
  sendStatus?(opts: {
    type: 'text' | 'image' | 'video'
    text?: string
    source?: string
    caption?: string
    audience?: string[]
    backgroundColor?: string
    font?: number
  }): Promise<{ recipients: number }>
  /** Verify a raw phone number on WhatsApp → canonical JID (or null). Optional
   *  so tests/other senders don't have to implement it. */
  resolveNumber?(number: string): Promise<string | null>
  /** Note that a RELAYED message was just delivered to `jid` during agent task
   *  `taskId`, so the agent-comm layer can report the contact's later reply back
   *  to the originating workspace. Optional (tests/other senders may omit it). */
  noteRelaySend?(taskId: string, jid: string): void
}

export interface TelegramMediaSender {
  isConnected(): boolean
  sendMedia(chatId: number, opts: { type: MediaType; source: string; caption?: string }): Promise<void>
  /** Plain TEXT outbound send to a chat id. */
  sendMessage(chatId: number, text: string): Promise<void>
  /** Default recipient (the last chat we heard from) when none is specified. */
  currentChatId(): number | null
  /** Note that a RELAYED message was delivered to `chatId` during agent task
   *  `taskId`, so the agent-comm layer can report the chat's later reply back to
   *  the originating workspace. Optional (tests/other senders may omit it). */
  noteRelaySend?(taskId: string, chatId: string): void
}

/**
 * Resolve a WhatsApp recipient from a raw `to` (a JID, a phone fragment, or a
 * contact name) to a concrete JID. Returns an error string when nothing/too
 * many match, so the agent is told to disambiguate instead of guessing a wrong
 * recipient (sending a private message to the wrong person is unrecoverable).
 */
async function resolveWaRecipient(rawTo: string, wa: WhatsAppMediaSender): Promise<{ jid?: string; label?: string; error?: string }> {
  const to = rawTo.trim()
  if (!to) return { error: 'No recipient — pass `to` (a contact name, phone, or JID), or send from inside a WhatsApp chat.' }
  // Already a JID (…@s.whatsapp.net) → use directly.
  if (to.includes('@')) return { jid: to }
  const hits = wa.findContacts(to)
  if (hits.length === 1) return { jid: hits[0]!.jid, label: hits[0]!.name }
  if (hits.length > 1) {
    const list = hits.slice(0, 8).map((h) => `${h.name} — ${h.jid}`).join('\n')
    return { error: `"${to}" matches multiple contacts — pass the exact JID of the one you mean:\n${list}` }
  }
  // No contact match. If `to` looks like a phone number, verify it's on WhatsApp
  // and use it directly, so the owner can text a number that isn't saved — but
  // never blindly send to an unregistered number (that silently black-holes).
  const digits = to.replace(/\D/g, '')
  if (digits.length >= 7 && wa.resolveNumber) {
    const jid = await wa.resolveNumber(digits)
    if (jid) return { jid }
    return {
      error: `"${to}" isn't a saved contact and isn't reachable on WhatsApp. Double-check the number (include the country code), or search with whatsapp_find_contact.`
    }
  }
  return { error: `No WhatsApp contact matches "${to}". Search with whatsapp_find_contact, or pass a full JID or a phone number with its country code.` }
}

const SOURCE_DESC =
  'What to send. One of: a file you created (a bare/relative name like "diagram.png" resolves in your ' +
  'workspace folder — e.g. a whiteboard you exported or a chart you generated); an absolute LOCAL path; ' +
  'an http(s) URL; a data: URL; the word "screen" (or "screenshot") to capture the desktop screen right ' +
  'now; or "browser" (or "page") to capture the embedded browser page. Use this to send screenshots, ' +
  'photos, videos, documents, audio or stickers.'

/** Optional server-side capture providers so a media source of "screen"/"browser"
 *  is captured here (returning a data: URL) instead of forcing a huge base64
 *  blob through the model. */
export interface MediaCaptures {
  /** Capture the desktop screen → PNG data URL (or null on failure). */
  screen?: () => Promise<string | null>
  /** Capture the embedded browser page → PNG data URL (or null on failure). */
  browser?: () => Promise<string | null>
}

/** Virtual source keywords that trigger a live server-side capture. */
const VIRTUAL_SOURCE_RE = /^(screen|screenshot|desktop|browser|page)$/i

/**
 * Resolve a virtual `screen`/`browser` source to a concrete data: URL via the
 * capture providers. Returns `{ source }` unchanged for a normal path/URL,
 * `{ source }` with the captured data URL for a virtual keyword, or `{ error }`
 * when capture isn't available/failed.
 */
async function resolveMediaSource(
  raw: string,
  captures?: MediaCaptures
): Promise<{ source?: string; error?: ToolResult }> {
  const s = raw.trim()
  if (!VIRTUAL_SOURCE_RE.test(s)) return { source: raw }
  const wantBrowser = /^(browser|page)$/i.test(s)
  const cap = wantBrowser ? captures?.browser : captures?.screen
  const what = wantBrowser ? 'the browser page' : 'the desktop screen'
  if (!cap) return { error: { text: `Cannot capture ${what} from here.`, isError: true } }
  try {
    const dataUrl = await cap()
    if (!dataUrl) return { error: { text: `Could not capture ${what} (nothing to capture).`, isError: true } }
    return { source: dataUrl }
  } catch (err) {
    return { error: { text: `Capture of ${what} failed: ${msg(err)}`, isError: true } }
  }
}

/**
 * Tools for sending rich media on the messaging workspaces. Available inside a
 * WhatsApp/Telegram thread (where the recipient is the current conversation)
 * and from the assistant workspace (where `to` selects the recipient). Sending
 * is destructive — it delivers a real message — so it goes through approval.
 */
export function createMessagingTools(
  wa: WhatsAppMediaSender,
  tg: TelegramMediaSender,
  paths: PathValidator,
  captures?: MediaCaptures,
  /** Resolve a workspace's data root, so a RELATIVE local `source` (e.g. a file
   *  the agent just created — an exported whiteboard PNG, a generated chart) is
   *  looked up in that workspace's folder, matching where the file tools write.
   *  Optional so tests/other callers keep the cwd-relative behavior. */
  resolveMediaRoot?: (ws?: WorkspaceId) => string
): Tool[] {
  const whatsappFindContact: Tool = {
    name: 'whatsapp_find_contact',
    description:
      'Look up WhatsApp contacts by name or number. Returns matching JIDs so you ' +
      'can target whatsapp_send_message / whatsapp_send_media (WhatsApp gateway agent only).',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Name or phone fragment to search for.' } },
      required: ['query']
    },
    async run(input): Promise<ToolResult> {
      const query = String(input.query ?? '').trim()
      // An empty query would match-all (or nothing) and just waste a turn —
      // ask for a real search term instead.
      if (!query) return { text: 'Provide a name or phone fragment to search for.', isError: true }
      const hits = wa.findContacts(query)
      if (hits.length === 0) return { text: 'No matching contacts.' }
      return { text: hits.map((h) => `${h.name} — ${h.jid}`).join('\n') }
    }
  }

  const whatsappGroupInfo: Tool = {
    name: 'whatsapp_group_info',
    description:
      "Get the roster of a WhatsApp GROUP: its subject, participant count, and each member's name + phone " +
      'number + admin flag — so you know who is in the group and can @mention them. Inside a group chat it ' +
      'defaults to the current group; pass `to` (a group JID ending in @g.us) for another. To @mention ' +
      'someone in your reply, write @<their-number> — it becomes a real mention that notifies them.',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Group JID (…@g.us). Defaults to the current group chat.' }
      }
    },
    async run(input): Promise<ToolResult> {
      if (!wa.groupInfo) return { text: 'Group info is not available on this connection.', isError: true }
      const jid = pick(input.to, input.__conversationId)
      if (!jid) return { text: 'No group — call this from inside a WhatsApp group, or pass `to` (a …@g.us JID).', isError: true }
      if (!jid.endsWith('@g.us')) return { text: 'That is not a group JID (group JIDs end with @g.us); this tool only reports groups.', isError: true }
      const info = wa.groupInfo(jid)
      if (!info) return { text: `No roster is known for ${jid} yet (the group may not be synced).` }
      const lines = info.participants.map((p) => `• ${p.name}${p.phone ? ` — @${p.phone}` : ''}${p.admin ? ' (admin)' : ''}`)
      return { text: [`Group "${info.subject}" — ${info.count} participant${info.count === 1 ? '' : 's'}:`, ...lines].join('\n') }
    }
  }

  const whatsappSendMedia: Tool = {
    name: 'whatsapp_send_media',
    description:
      'Send a media attachment over WhatsApp (image, video, document, audio, or ' +
      'sticker). Inside a WhatsApp chat the current contact is used automatically; ' +
      'pass `to` (a JID from whatsapp_find_contact) to reach a specific contact. ' +
      'To send a plain emoji or text, just reply normally — emojis are text.',
    workspaces: ['whatsapp'],
    destructive: true,
    // Media uploads (large video/docs) can exceed the registry's 30s default;
    // give the send headroom so a real transfer isn't killed mid-flight and
    // reported as a false timeout.
    timeoutMs: 120_000,
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: MEDIA_TYPES, description: 'Kind of media.' },
        source: { type: 'string', description: SOURCE_DESC },
        caption: { type: 'string', description: 'Optional caption (ignored for stickers/audio).' },
        fileName: { type: 'string', description: 'Optional file name for documents.' },
        to: { type: 'string', description: 'Recipient JID. Defaults to the current WhatsApp thread.' }
      },
      required: ['type', 'source']
    },
    approvalReason(input): string | undefined {
      const jid = pick(input.to, input.__conversationId) || 'the current chat'
      const rawSrc = String(input.source ?? '')
      if (VIRTUAL_SOURCE_RE.test(rawSrc.trim())) {
        const what = /^(browser|page)$/i.test(rawSrc.trim()) ? 'a browser-page capture' : 'a desktop screenshot'
        return `Captures ${what} and sends it to ${jid} on WhatsApp.`
      }
      const cls = classifyMediaSource(rawSrc, 'wa')
      if (cls.kind === 'local' && cls.path) {
        // Show the firewall-RESOLVED path, not the raw one — `run()` re-validates
        // independently either way, but the approval prompt should reflect what
        // will actually be read, not an unnormalized/unvalidated string.
        const guard = guardMediaSource(String(input.source ?? ''), paths, 'wa')
        const shownPath = guard.resolvedPath ?? cls.path
        return `Sends LOCAL FILE ${shownPath} off-device to ${jid} on WhatsApp.`
      }
      return undefined
    },
    async run(input): Promise<ToolResult> {
      if (!wa.isConnected()) return { text: 'WhatsApp is not connected.', isError: true }
      // The external whatsapp surface must never CAPTURE the owner's live screen
      // or embedded browser to send to a contact (that reads the owner's device).
      // Local file paths and http(s) URLs are still allowed.
      if (String(input.__workspace ?? '') === 'whatsapp' && VIRTUAL_SOURCE_RE.test(String(input.source ?? '').trim())) {
        return { text: 'Capturing the owner\u2019s screen or browser is not available over WhatsApp — send a file path or an http(s) URL instead.', isError: true }
      }
      const jid = pick(input.to, input.__conversationId)
      if (!jid) return { text: 'No recipient — pass `to` (a JID) or call this from inside a WhatsApp chat.', isError: true }
      const type = mediaType(input.type)
      if (!type) return { text: `Invalid media type. Use one of: ${MEDIA_TYPES.join(', ')}.`, isError: true }
      // Resolve a "screen"/"browser" virtual source to a captured data URL first.
      const resolved = await resolveMediaSource(String(input.source ?? ''), captures)
      if (resolved.error) return resolved.error
      const rawSource = resolved.source ?? String(input.source ?? '')
      // Resolve a relative local path against the calling workspace's folder so
      // the agent can send a file it just created (e.g. an exported whiteboard
      // PNG) by bare name; then firewall it before the bridge reads it (§2.1).
      const finalSource = resolveSourcePath(rawSource, 'wa', wsOf(input), convOf(input), resolveMediaRoot)
      const guard = guardMediaSource(finalSource, paths, 'wa')
      if (guard.error) return guard.error
      try {
        await wa.sendMedia(jid, {
          type,
          // Hand the bridge the firewall-RESOLVED path (for local files) so it
          // reads EXACTLY what was validated — never a raw string that could
          // diverge from the approved/validated one (TOCTOU / classification
          // mismatch). Remote/data sources (incl. captured screenshots) pass
          // through unchanged.
          source: guard.resolvedPath ?? finalSource,
          caption: opt(input.caption),
          fileName: opt(input.fileName)
        })
        return { text: `Sent ${type} to ${jid} on WhatsApp.` }
      } catch (err) {
        return { text: `WhatsApp media send failed: ${msg(err)}`, isError: true }
      }
    }
  }

  const whatsappSendStatus: Tool = {
    name: 'whatsapp_send_status',
    description:
      'Post a WhatsApp STATUS update (the 24-hour "story" everyone in the owner\u2019s contacts can see) as ' +
      'text, image, or video with an optional caption. WHEN: the owner asks you to "put up a status", ' +
      '"post a story", or share something with all their contacts at once \u2014 NOT for messaging one person ' +
      '(use whatsapp_send_message / whatsapp_send_media for that). RETURNS: how many recipients it went to.',
    // Gateway-only, like every other whatsapp_* tool: the owner's assistant/code
    // agents reach this through the `message_agent` relay, never directly.
    workspaces: ['whatsapp'],
    destructive: true,
    // A status carrying video/image is a real upload — same headroom as media.
    timeoutMs: 120_000,
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['text', 'image', 'video'], description: 'Status kind.' },
        text: { type: 'string', description: 'Body of a TEXT status (required when type is "text").' },
        source: { type: 'string', description: `Media for an image/video status. ${SOURCE_DESC}` },
        caption: { type: 'string', description: 'Optional caption shown under an image/video status.' },
        backgroundColor: { type: 'string', description: 'Optional hex background for a text status (e.g. "#0B141A").' }
      },
      required: ['type']
    },
    approvalReason(input): string | undefined {
      const kind = String(input.type ?? 'text')
      // A status is visible to EVERY contact, so always describe it as such —
      // this is a broader disclosure than sending one person a message.
      if (kind === 'text') return 'Posts a WhatsApp status visible to all of the owner\u2019s contacts.'
      const cls = classifyMediaSource(String(input.source ?? ''), 'wa')
      const what = cls.kind === 'local' && cls.path ? `LOCAL FILE ${cls.path}` : `a ${kind}`
      return `Posts ${what} as a WhatsApp status visible to all of the owner\u2019s contacts.`
    },
    async run(input): Promise<ToolResult> {
      if (!wa.isConnected()) return { text: 'WhatsApp is not connected.', isError: true }
      if (!wa.sendStatus) return { text: 'Posting a WhatsApp status is not available.', isError: true }
      const type = String(input.type ?? '')
      if (type !== 'text' && type !== 'image' && type !== 'video') {
        return { text: 'Invalid status type. Use one of: text, image, video.', isError: true }
      }
      if (type === 'text' && !String(input.text ?? '').trim()) {
        return { text: 'A text status needs `text`.', isError: true }
      }
      let source: string | undefined
      if (type !== 'text') {
        const raw = String(input.source ?? '')
        if (!raw.trim()) return { text: `A ${type} status needs \`source\`.`, isError: true }
        // Same capture-resolution + firewall path as whatsapp_send_media: a
        // status leaves the device, so a local file must be validated first.
        const resolved = await resolveMediaSource(raw, captures)
        if (resolved.error) return resolved.error
        const finalSource = resolveSourcePath(resolved.source ?? raw, 'wa', wsOf(input), convOf(input), resolveMediaRoot)
        const guard = guardMediaSource(finalSource, paths, 'wa')
        if (guard.error) return guard.error
        source = guard.resolvedPath ?? finalSource
      }
      try {
        const res = await wa.sendStatus({
          type,
          text: opt(input.text),
          source,
          caption: opt(input.caption),
          backgroundColor: opt(input.backgroundColor)
        })
        return { text: `Posted a ${type} status on WhatsApp to ${res.recipients} contact(s).` }
      } catch (err) {
        return { text: `WhatsApp status post failed: ${msg(err)}`, isError: true }
      }
    }
  }

  const whatsappSendMessage: Tool = {
    name: 'whatsapp_send_message',
    description:
      'Send a plain TEXT message over WhatsApp to a contact. Pass `to` as a contact NAME, phone number, ' +
      'or JID (from whatsapp_find_contact); inside a WhatsApp chat it defaults to the current contact. ' +
      'This is how you PROACTIVELY message someone (e.g. the owner asks you to text a person) — it resolves ' +
      'the contact, delivers the message, and reports whether it was delivered or queued (if offline).',
    workspaces: ['whatsapp'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient: a contact name, phone number, or JID. Defaults to the current WhatsApp chat.' },
        message: { type: 'string', description: 'The plain-text message to send.' }
      },
      required: ['message']
    },
    approvalReason(input): string | undefined {
      const to = pick(input.to, input.__conversationId) || 'the current chat'
      return `Sends a WhatsApp message to ${to}.`
    },
    async run(input): Promise<ToolResult> {
      const message = String(input.message ?? '').trim()
      if (!message) return { text: 'Provide a `message` to send.', isError: true }
      const recipient = await resolveWaRecipient(pick(input.to, input.__conversationId), wa)
      if (recipient.error) return { text: recipient.error, isError: true }
      const jid = recipient.jid!
      const who = recipient.label ?? jid
      try {
        const delivered = await wa.sendMessage(jid, message)
        // If this send is part of an owner relay, pin the recipient so their
        // later reply is reported back to the originating workspace (best-effort).
        // If this pin fails the recipient's later reply is never reported back to
        // the workspace agent that asked — the round-trip just never completes.
        try {
          wa.noteRelaySend?.(typeof input.__taskId === 'string' ? input.__taskId : '', jid)
        } catch (err) {
          swallow(err, 'messaging.note_relay_failed', { channel: 'whatsapp' }, 'warn')
        }
        return {
          text: delivered
            ? `Sent WhatsApp message to ${who}.`
            : `WhatsApp is offline — the message to ${who} was queued and will send on reconnect.`
        }
      } catch (err) {
        return { text: `WhatsApp send failed: ${msg(err)}`, isError: true }
      }
    }
  }

  const telegramSendMessage: Tool = {
    name: 'telegram_send_message',
    description:
      'Send a plain TEXT message over Telegram to a chat. Pass `to` as a numeric chat id; inside a ' +
      'Telegram chat it defaults to the current chat. Use this to proactively message a Telegram chat.',
    workspaces: ['telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient chat id (integer). Defaults to the current Telegram chat.' },
        message: { type: 'string', description: 'The plain-text message to send.' }
      },
      required: ['message']
    },
    approvalReason(input): string | undefined {
      const to = pick(input.to, input.__conversationId) || 'the current chat'
      return `Sends a Telegram message to ${to}.`
    },
    async run(input): Promise<ToolResult> {
      if (!tg.isConnected()) return { text: 'Telegram bot is not running.', isError: true }
      const message = String(input.message ?? '').trim()
      if (!message) return { text: 'Provide a `message` to send.', isError: true }
      const raw = pick(input.to, input.__conversationId) || (tg.currentChatId() != null ? String(tg.currentChatId()) : '')
      // Same strict chat-id validation as telegram_send_media: reject non-integer
      // / precision-losing ids so a large channel id can't round to the wrong chat.
      if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        return { text: 'No valid recipient — pass an integer `to` chat id, or send a message to the bot first.', isError: true }
      }
      const chatId = Number(raw)
      try {
        await tg.sendMessage(chatId, message)
        // If this send is part of an owner relay, pin the recipient so their
        // later reply is reported back to the originating workspace (best-effort).
        try {
          tg.noteRelaySend?.(typeof input.__taskId === 'string' ? input.__taskId : '', String(chatId))
        } catch (err) {
          swallow(err, 'messaging.note_relay_failed', { channel: 'telegram' }, 'warn')
        }
        return { text: `Sent Telegram message to chat ${chatId}.` }
      } catch (err) {
        return { text: `Telegram send failed: ${msg(err)}`, isError: true }
      }
    }
  }

  const telegramSendMedia: Tool = {
    name: 'telegram_send_media',
    description:
      'Send a media attachment over Telegram (image, video, document, audio, or ' +
      'sticker). Inside a Telegram chat the current chat is used automatically; ' +
      'pass `to` (a numeric chat id) to reach a specific chat.',
    workspaces: ['telegram'],
    destructive: true,
    timeoutMs: 120_000,
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: MEDIA_TYPES, description: 'Kind of media.' },
        source: { type: 'string', description: SOURCE_DESC },
        caption: { type: 'string', description: 'Optional caption.' },
        to: { type: 'string', description: 'Recipient chat id. Defaults to the current Telegram chat.' }
      },
      required: ['type', 'source']
    },
    approvalReason(input): string | undefined {
      const to = pick(input.to, input.__conversationId) || 'the current chat'
      const rawSrc = String(input.source ?? '')
      if (VIRTUAL_SOURCE_RE.test(rawSrc.trim())) {
        const what = /^(browser|page)$/i.test(rawSrc.trim()) ? 'a browser-page capture' : 'a desktop screenshot'
        return `Captures ${what} and sends it to ${to} on Telegram.`
      }
      const cls = classifyMediaSource(rawSrc, 'tg')
      if (cls.kind === 'local' && cls.path) {
        const guard = guardMediaSource(String(input.source ?? ''), paths, 'tg')
        const shownPath = guard.resolvedPath ?? cls.path
        return `Sends LOCAL FILE ${shownPath} off-device to ${to} on Telegram.`
      }
      return undefined
    },
    async run(input): Promise<ToolResult> {
      if (!tg.isConnected()) return { text: 'Telegram bot is not running.', isError: true }
      // A whatsapp-driven turn must not capture the owner's live screen/browser
      // to send off-device (even via the Telegram sender) — same privacy rule.
      if (String(input.__workspace ?? '') === 'whatsapp' && VIRTUAL_SOURCE_RE.test(String(input.source ?? '').trim())) {
        return { text: 'Capturing the owner\u2019s screen or browser is not available from a WhatsApp conversation — send a file path or an http(s) URL instead.', isError: true }
      }
      const raw = pick(input.to, input.__conversationId) || (tg.currentChatId() != null ? String(tg.currentChatId()) : '')
      // Reject non-integer / precision-losing chat ids: Number() accepts floats
      // and scientific notation, and large channel ids (-100…) exceed
      // MAX_SAFE_INTEGER and would silently round to the WRONG chat.
      if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        return { text: 'No valid recipient — pass an integer `to` chat id, or send a message to the bot first.', isError: true }
      }
      const chatId = Number(raw)
      const type = mediaType(input.type)
      if (!type) return { text: `Invalid media type. Use one of: ${MEDIA_TYPES.join(', ')}.`, isError: true }
      // Resolve a "screen"/"browser" virtual source to a captured data URL first.
      const resolved = await resolveMediaSource(String(input.source ?? ''), captures)
      if (resolved.error) return resolved.error
      const rawSource = resolved.source ?? String(input.source ?? '')
      // Resolve a relative local path against the calling workspace's folder so
      // the agent can send a file it just created by bare name; then firewall it.
      const finalSource = resolveSourcePath(rawSource, 'tg', wsOf(input), convOf(input), resolveMediaRoot)
      const guard = guardMediaSource(finalSource, paths, 'tg')
      if (guard.error) return guard.error
      try {
        await tg.sendMedia(chatId, { type, source: guard.resolvedPath ?? finalSource, caption: opt(input.caption) })
        return { text: `Sent ${type} to chat ${chatId} on Telegram.` }
      } catch (err) {
        return { text: `Telegram media send failed: ${msg(err)}`, isError: true }
      }
    }
  }

  return [
    whatsappFindContact,
    whatsappGroupInfo,
    whatsappSendMessage,
    whatsappSendMedia,
    whatsappSendStatus,
    telegramSendMessage,
    telegramSendMedia
  ]
}

function pick(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/** The calling workspace (from the injected `__workspace`). */
function wsOf(input: Record<string, unknown>): WorkspaceId | undefined {
  return typeof input.__workspace === 'string' ? (input.__workspace as WorkspaceId) : undefined
}

/** The calling conversation id (injected `__conversationId`) — the per-user
 *  folder key for multi-user workspaces (whatsapp). */
function convOf(input: Record<string, unknown>): string | undefined {
  return typeof input.__conversationId === 'string' && input.__conversationId ? input.__conversationId : undefined
}

/**
 * Resolve a media `source` for sending. Remote sources (http/data/tg file_id)
 * and absolute local paths pass through unchanged; a RELATIVE local path is
 * resolved against the calling workspace's data folder (where the file tools
 * write), so the agent can send a file it just created by bare name. Falls back
 * to the raw string when no resolver/workspace is available (cwd-relative, the
 * prior behavior). The result is still firewalled by {@link guardMediaSource}.
 */
function resolveSourcePath(
  raw: string,
  platform: 'wa' | 'tg',
  ws: WorkspaceId | undefined,
  conversationId: string | undefined,
  resolveRoot?: (ws?: WorkspaceId) => string
): string {
  const cls = classifyMediaSource(raw, platform)
  if (cls.kind === 'remote' || !cls.path) return raw
  if (path.isAbsolute(cls.path) || !resolveRoot) return raw
  const base = resolveRoot(ws)
  // Multi-user workspaces (whatsapp) jail their FILE tools to a per-user
  // sub-folder, but document/whiteboard CREATION writes to the bare workspace
  // root — so a file the agent just made may live in EITHER. Prefer the
  // per-user folder (where write_file/read_file operate), then the bare root,
  // and send whichever actually EXISTS. This is what makes "send the file I
  // just created, by name" reliable regardless of which tool created it (the
  // reported "sending files to WhatsApp fails" — a resolved path that pointed
  // at the wrong folder and 404'd in the firewall/read).
  const sub = perUserSubdir(ws, conversationId)
  const candidates = sub
    ? [path.join(base, sub, cls.path), path.join(base, cls.path)]
    : [path.join(base, cls.path)]
  for (const cand of candidates) {
    try {
      if (existsSync(cand)) return cand
    } catch (err) {
      // SILENT-OK (Wave 2.4): this is a pure existence probe over candidate paths
      // — "not here, try the next one" is the complete meaning of a failure, and
      // the loop itself is the handler.
      void err
    }
  }
  return candidates[0]!
}

function opt(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function mediaType(v: unknown): MediaType | undefined {
  return MEDIA_TYPES.includes(v as MediaType) ? (v as MediaType) : undefined
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { PathValidator } from '../../../security/PathValidator'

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
  findContacts(query: string): Array<{ jid: string; name: string }>
}

export interface TelegramMediaSender {
  isConnected(): boolean
  sendMedia(chatId: number, opts: { type: MediaType; source: string; caption?: string }): Promise<void>
  /** Default recipient (the last chat we heard from) when none is specified. */
  currentChatId(): number | null
}

const SOURCE_DESC =
  'What to send. One of: a LOCAL file path (e.g. /home/me/pic.png); an http(s) URL; a data: URL; ' +
  'the word "screen" (or "screenshot") to capture the desktop screen right now; or "browser" (or ' +
  '"page") to capture the embedded browser page. Use this to send screenshots, photos, videos, ' +
  'documents, audio or stickers.'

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
  captures?: MediaCaptures
): Tool[] {
  const whatsappFindContact: Tool = {
    name: 'whatsapp_find_contact',
    description:
      'Look up WhatsApp contacts by name or number. Returns matching JIDs so you ' +
      'can target whatsapp_send_media from the assistant workspace.',
    workspaces: ['assistant', 'whatsapp', 'code'],
    destructive: false,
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

  const whatsappSendMedia: Tool = {
    name: 'whatsapp_send_media',
    description:
      'Send a media attachment over WhatsApp (image, video, document, audio, or ' +
      'sticker). Inside a WhatsApp chat the current contact is used automatically; ' +
      'from the assistant workspace, pass `to` (a JID from whatsapp_find_contact). ' +
      'To send a plain emoji or text, just reply normally — emojis are text.',
    workspaces: ['assistant', 'whatsapp', 'code'],
    destructive: true,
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
      const jid = pick(input.to, input.__conversationId)
      if (!jid) return { text: 'No recipient — pass `to` (a JID) or call this from inside a WhatsApp chat.', isError: true }
      const type = mediaType(input.type)
      if (!type) return { text: `Invalid media type. Use one of: ${MEDIA_TYPES.join(', ')}.`, isError: true }
      // Resolve a "screen"/"browser" virtual source to a captured data URL first.
      const resolved = await resolveMediaSource(String(input.source ?? ''), captures)
      if (resolved.error) return resolved.error
      const rawSource = resolved.source ?? String(input.source ?? '')
      // Firewall local file sources before the bridge reads them (§2.1).
      const guard = guardMediaSource(rawSource, paths, 'wa')
      if (guard.error) return guard.error
      try {
        await wa.sendMedia(jid, {
          type,
          // Hand the bridge the firewall-RESOLVED path (for local files) so it
          // reads EXACTLY what was validated — never a raw string that could
          // diverge from the approved/validated one (TOCTOU / classification
          // mismatch). Remote/data sources (incl. captured screenshots) pass
          // through unchanged.
          source: guard.resolvedPath ?? rawSource,
          caption: opt(input.caption),
          fileName: opt(input.fileName)
        })
        return { text: `Sent ${type} to ${jid} on WhatsApp.` }
      } catch (err) {
        return { text: `WhatsApp media send failed: ${msg(err)}`, isError: true }
      }
    }
  }

  const telegramSendMedia: Tool = {
    name: 'telegram_send_media',
    description:
      'Send a media attachment over Telegram (image, video, document, audio, or ' +
      'sticker). Inside a Telegram chat the current chat is used automatically; ' +
      'from the assistant workspace, pass `to` (a numeric chat id).',
    workspaces: ['assistant', 'telegram', 'code'],
    destructive: true,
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
      // Firewall local file sources before the bridge reads them (§2.1).
      const guard = guardMediaSource(rawSource, paths, 'tg')
      if (guard.error) return guard.error
      try {
        await tg.sendMedia(chatId, { type, source: guard.resolvedPath ?? rawSource, caption: opt(input.caption) })
        return { text: `Sent ${type} to chat ${chatId} on Telegram.` }
      } catch (err) {
        return { text: `Telegram media send failed: ${msg(err)}`, isError: true }
      }
    }
  }

  return [whatsappFindContact, whatsappSendMedia, telegramSendMedia]
}

function pick(...vals: unknown[]): string {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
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

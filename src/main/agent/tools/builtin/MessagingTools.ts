import path from 'node:path'
import { swallow } from '@shared/swallow'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { WorkspaceId } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
import { isInsideRoot } from './FileTools'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { PathValidator } from '../../../security/PathValidator'
import { perUserSubdir } from '../workspaceRoots'
import { isChatConversation } from '../../capabilities/whatsappDispatch'
import { normalizeJid } from '../../../services/waJid'
import { validateMediaForSend } from '../../../services/whatsapp/mediaPipeline'

type MediaType = 'image' | 'video' | 'document' | 'audio' | 'sticker'
const MEDIA_TYPES: MediaType[] = ['image', 'video', 'document', 'audio', 'sticker']
/** WhatsApp additionally distinguishes a looping GIF and a push-to-talk voice note
 *  (the bridge converts to MP4 / Ogg-Opus as needed). */
type WaMediaType = MediaType | 'gif' | 'voice'
const WA_MEDIA_TYPES: WaMediaType[] = [...MEDIA_TYPES, 'gif', 'voice']
/** `source` keywords meaning "the newest image a tool returned in this chat". */
const LAST_CAPTURE_RE = /^last[_ -]?(capture|screenshot|image|shot)$/i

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
    } catch (err) {
      swallow(err, 'messaging.file_url_parse_failed', { source: s }, 'debug')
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
export function guardMediaSource(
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

/**
 * A chat's worker may write only to its own chat. Checked after the recipient is
 * resolved, so a contact name, a number or a JID all count the same. Returns the
 * refusal text, or null when the send may proceed.
 */
function workerChatError(input: Record<string, unknown>, jid: string): string | null {
  const conv = String(input.__conversationId ?? '').trim()
  if (!isChatConversation(conv)) return null
  if (normalizeJid(jid) === normalizeJid(conv)) return null
  return 'This chat\u2019s worker may only write to its own chat. To reach someone else, the owner asks the WhatsApp master, which assigns that chat\u2019s worker.'
}

/** Minimal surfaces the messaging tools need (implemented by the bridges). */
export interface WhatsAppMediaSender {
  isConnected(): boolean
  sendMedia(
    jid: string,
    opts: { type: WaMediaType; source: string; caption?: string; fileName?: string; mimetype?: string; replyTo?: string }
  ): Promise<void>
  /** Plain TEXT outbound send. Returns true if delivered now, false if queued
   *  (socket mid-reconnect) — the message still lands on reconnect. `replyTo`
   *  quotes a message (WhatsApp "reply"). */
  sendMessage(jid: string, text: string, opts?: { replyTo?: string }): Promise<boolean>
  /** React to a message with an emoji ('' removes it). Defaults to the message
   *  the current turn is answering. Optional so other senders/tests may omit it. */
  react?(jid: string, emoji: string, messageId?: string): Promise<{ ok: boolean; message: string; messageId?: string }>
  /** Download one message's media into the chat's folder, with a vision preview
   *  for images / stickers / GIF+video frames. */
  fetchMedia?(
    jid: string,
    messageId: string,
    hint?: { chatScoped?: boolean }
  ): Promise<{ path: string; relPath?: string; name: string; kind: string; size: number; preview?: string } | null>
  /** Record an agent-supplied description of a media message (Item 2 (g)):
   *  persists it as the asset caption in `ukg_assets` plus a
   *  `media_description` memory scoped to `whatsapp#<jid>` — see
   *  `WhatsAppBridge.recordMediaDescription`, which delegates to the
   *  `recordMediaDescription` helper. Optional so other senders / tests may
   *  omit it; the tool reports it as unavailable when absent. */
  recordMediaDescription?(
    jid: string,
    messageId: string,
    description: string
  ): { ok: boolean; reason?: string; wroteAsset: boolean; wroteNote: boolean }
  /** Newest image a tool returned during this chat's turns, saved to disk. */
  lastCapturedImage?(jid: string): Promise<string | null>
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
  /** Relay idempotency: true when the relay that owns this agent task already sent `text` to `jid`. */
  relaySendDuplicate?(agentTaskId: string, jid: string, text: string): boolean
  /** Relay idempotency: record a successful send made for a relayed agent task. */
  recordRelaySend?(agentTaskId: string, jid: string, text: string): void
}

export interface TelegramMediaSender {
  isConnected(): boolean
  sendMedia(chatId: number, opts: { type: MediaType; source: string; caption?: string }): Promise<void>
  /** Plain TEXT outbound send to a chat id. Resolves to 'delivered' when the
   *  message went out, or 'queued' when it is waiting in the durable outbox.
   *  Implementations may return void/undefined for fire-and-forget senders;
   *  an undefined result is treated as 'delivered'. */
  sendMessage(chatId: number, text: string): Promise<'delivered' | 'queued' | void>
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
export async function resolveWaRecipient(rawTo: string, wa: WhatsAppMediaSender): Promise<{ jid?: string; label?: string; error?: string }> {
  const to = rawTo.trim()
  if (!to) return { error: 'No recipient — pass `to` (a contact name, phone, or JID), or send from inside a WhatsApp chat.' }
  // Already a JID (…@s.whatsapp.net) → use directly.
  if (to.includes('@')) return { jid: to }
  const hits = wa.findContacts(to)
  const firstHit = hits[0]
  if (hits.length === 1 && firstHit) {
    if (!firstHit.jid) return { error: `Contact "${firstHit.name || to}" has no valid WhatsApp JID.` }
    return { jid: firstHit.jid, label: firstHit.name }
  }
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
  'an http(s) URL; a data: URL; or the word "screen" (or "screenshot") to capture the desktop screen right ' +
  'now. Use this to send screenshots, photos, videos, documents, audio or stickers.'

/** Optional server-side capture provider so a media source of "screen" is
 *  captured here (returning a data: URL) instead of forcing a huge base64 blob
 *  through the model. */
export interface MediaCaptures {
  /** Capture the desktop screen → PNG data URL (or null on failure). */
  screen?: () => Promise<string | null>
}

/** Virtual source keywords that trigger a live server-side capture. */
const VIRTUAL_SOURCE_RE = /^(screen|screenshot|desktop)$/i

function isOwnerPrivileged(input: Record<string, unknown>): boolean {
  const ws = input.__workspace
  if (ws === 'assistant' || ws === 'code' || ws === 'telegram') return true
  if (ws !== 'whatsapp') return false
  const convId = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
  const scopeKey = typeof input.__scope === 'string' ? input.__scope : ''
  return (
    isMasterConversation(convId) ||
    scopeKey === 'whatsapp#wa-master' ||
    scopeKey.endsWith('#wa-master') ||
    input.__ownerRelay === true
  )
}

/**
 * Resolve a virtual `screen` source to a concrete data: URL via the capture
 * provider. Returns `{ source }` unchanged for a normal path/URL, `{ source }`
 * with the captured data URL for a virtual keyword, or `{ error }` when capture
 * isn't available/failed.
 */
async function resolveMediaSource(
  raw: string,
  captures?: MediaCaptures
): Promise<{ source?: string; error?: ToolResult }> {
  const s = raw.trim()
  if (!VIRTUAL_SOURCE_RE.test(s)) return { source: raw }
  const cap = captures?.screen
  const what = 'the desktop screen'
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
  resolveMediaRoot?: (ws?: WorkspaceId) => string,
  /** Optional: registered content hash (`ukg_assets.content_hash`, full-file
   *  SHA-256 from Item 2) for a local file about to be sent, looked up by its
   *  absolute path. When the lookup returns a hash, the pre-send validation
   *  refuses a file whose bytes no longer match it; when it returns null (not
   *  a Codexa-stored asset) or is absent, the hash check is skipped and the
   *  other checks (existence / scope / type / size) still run. Wired in
   *  production (`createBackend` passes
   *  `WhatsAppBridge.lookupAssetHash`, an ingestion lookup by `storage_ref`
   *  — see `UnifiedSourceRepository.assetByStorageRef`). */
  lookupAssetHash?: (absPath: string) => Promise<string | null>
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
      'Send media over WhatsApp: image, video, gif (looping; a .gif or .mp4 is converted), document (any ' +
      'file, shown with its name), audio (a music/audio FILE), voice (a push-to-talk voice note — e.g. the file ' +
      'synthesize_speech made), or sticker (a .webp, or an image that is converted). Inside a WhatsApp chat ' +
      'the current chat is used; pass `to` for another. `source` "last_capture" sends the newest image a tool ' +
      'returned in this chat (a browser screenshot, a chart) — the reliable way to send a screenshot you just ' +
      'took. RETURNS what was sent, with a preview of images so you can verify. To send an emoji, just write it.',
    workspaces: ['whatsapp'],
    destructive: true,
    // Media uploads (large video/docs) plus a possible ffmpeg conversion can exceed
    // the registry's 30s default; give the send headroom so a real transfer isn't
    // killed mid-flight and reported as a false timeout.
    timeoutMs: 150_000,
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: WA_MEDIA_TYPES, description: 'How it should appear in the chat.' },
        source: {
          type: 'string',
          description:
            'A file you created (bare name, resolved in this chat\u2019s folder), an absolute local path, an ' +
            'http(s) URL, a data: URL, or "last_capture" (the newest image a tool returned in this chat).'
        },
        caption: { type: 'string', description: 'Optional caption (ignored for stickers/voice/audio).' },
        fileName: { type: 'string', description: 'Optional file name for documents.' },
        reply_to: { type: 'string', description: 'Optional message id to quote (WhatsApp "reply").' },
        to: { type: 'string', description: 'Recipient JID. Defaults to the current WhatsApp thread.' }
      },
      required: ['type', 'source']
    },
    approvalReason(input): string | undefined {
      const jid = pick(input.to, input.__conversationId) || 'the current chat'
      const rawSrc = String(input.source ?? '')
      if (VIRTUAL_SOURCE_RE.test(rawSrc.trim())) {
        const what = 'a desktop screenshot'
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
      // Non-privileged WhatsApp turns (contact workers) must never CAPTURE the owner's live screen.
      // Owner-privileged turns (wa-master / ownerRelay) are allowed.
      const privileged = isOwnerPrivileged(input)
      if (String(input.__workspace ?? '') === 'whatsapp' && !privileged && VIRTUAL_SOURCE_RE.test(String(input.source ?? '').trim())) {
        return { text: 'Capturing the owner\u2019s screen or browser is not available over WhatsApp — send a file path or an http(s) URL instead.', isError: true }
      }
      // Resolve the recipient. Inside a WhatsApp chat, __conversationId is already
      // the JID (used as-is); an explicit `to` may be a contact NAME, a phone
      // number, or a JID — resolve it exactly like whatsapp_send_message, so
      // "send it to John" works, not only a bare JID.
      const rawTo = pick(input.to, input.__conversationId)
      if (!rawTo) return { text: 'No recipient — pass `to` (a contact name, phone, or JID), or send from inside a WhatsApp chat.', isError: true }
      let jid = rawTo
      let who = rawTo
      if (!rawTo.includes('@')) {
        const recipient = await resolveWaRecipient(rawTo, wa)
        if (recipient.error || !recipient.jid) {
          return { text: recipient.error ?? `Could not resolve WhatsApp recipient "${rawTo}".`, isError: true }
        }
        jid = recipient.jid
        who = recipient.label ?? jid
      }
      const scopeError = workerChatError(input, jid)
      if (scopeError) return { text: scopeError, isError: true }
      const type = waMediaType(input.type)
      if (!type) return { text: `Invalid media type. Use one of: ${WA_MEDIA_TYPES.join(', ')}.`, isError: true }
      let sourceIn = String(input.source ?? '')
      // "last_capture": the newest image a tool handed back in THIS chat (saved by
      // the bridge), so a screenshot can be sent without a file path.
      if (LAST_CAPTURE_RE.test(sourceIn.trim())) {
        const here = convOf(input) || jid
        const captured = wa.lastCapturedImage ? await wa.lastCapturedImage(here) : null
        if (!captured) {
          return {
            text:
              'No image has been captured in this chat yet. Take one first (e.g. a browser screenshot tool), ' +
              'then send source "last_capture" — or pass the image file\u2019s path.',
            isError: true
          }
        }
        sourceIn = captured
      }
      // Resolve a "screen"/"browser" virtual source to a captured data URL first.
      const resolved = await resolveMediaSource(sourceIn, captures)
      if (resolved.error) return resolved.error
      const rawSource = resolved.source ?? sourceIn
      // Resolve a relative local path against the calling workspace's folder so
      // the agent can send a file it just created (e.g. an exported whiteboard
      // PNG) by bare name; then firewall it before the bridge reads it (§2.1).
      const finalSource = resolveSourcePath(rawSource, 'wa', wsOf(input), convOf(input), resolveMediaRoot, privileged)
      const guard = guardMediaSource(finalSource, paths, 'wa')
      if (guard.error) return guard.error
      // For non-privileged WhatsApp calls, enforce that resolved local file paths stay inside
      // this contact's own perUserSubdir to prevent $HOME or cross-contact exfiltration.
      // The same folder doubles as the pre-send validation's scope root below.
      let allowedRoot: string | undefined
      if (wsOf(input) === 'whatsapp' && !privileged && guard.resolvedPath && resolveMediaRoot) {
        const sub = perUserSubdir('whatsapp', convOf(input))
        if (!sub) {
          return { text: 'Refused: no contact folder is bound to this WhatsApp turn.', isError: true }
        }
        const contactDir = path.join(resolveMediaRoot('whatsapp'), sub)
        allowedRoot = contactDir
        if (!isInsideRoot(contactDir, guard.resolvedPath)) {
          return {
            text: `Refused: local file "${rawSource}" is outside this chat\u2019s folder and cannot be sent.`,
            isError: true
          }
        }
      }
      // Hand the bridge the firewall-RESOLVED path (for local files) so it reads
      // EXACTLY what was validated — never a raw string that could diverge from
      // the approved/validated one (TOCTOU / classification mismatch). Remote/data
      // sources (incl. captured screenshots) pass through unchanged.
      const sentSource = guard.resolvedPath ?? finalSource
      // Pre-send validation (Item 5a): a local file or data: URL is checked
      // BEFORE it leaves the device — exists, in scope, type matches the
      // declared type by magic bytes (never the extension or label), within
      // the size cap, and — when the caller can look it up — its full-file
      // hash matches the registered asset. A failure is a refusal, never a
      // silent send of the wrong file. Remote http(s) sources skip this (the
      // bridge fetches + caps them); the firewall + scope checks above still
      // apply. Owner-privileged turns pass no scope root here on purpose: an
      // owner's file may legitimately live outside the WhatsApp root (e.g. the
      // shared transfers dir) — the firewall is their boundary, not the chat
      // folder — while a worker's scope root is its own chat folder.
      if (guard.resolvedPath || /^data:/i.test(sentSource)) {
        let expectedHash: string | null | undefined
        if (guard.resolvedPath && lookupAssetHash) {
          try {
            expectedHash = await lookupAssetHash(sentSource)
          } catch (err) {
            // A lookup failure must not block every send: the hash check is
            // skipped and the other checks (existence / scope / type / size)
            // still run. Best-effort by design — the lookup is wired to the
            // ingestion store by storage_ref (see the parameter docs above),
            // but a transient store failure degrades to "no registered hash".
            swallow(err, 'messaging.lookup_asset_hash_failed', { source: sentSource }, 'debug')
            expectedHash = undefined
          }
        }
        const validation = await validateMediaForSend({
          source: sentSource,
          declaredType: type,
          ...(allowedRoot ? { allowedRoot } : {}),
          ...(expectedHash ? { expectedHash } : {})
        })
        if (!validation.ok) return { text: validation.reason, isError: true }
      }
      const mediaTask = typeof input.__taskId === 'string' ? input.__taskId : ''
      const mediaKey = `media:${type}:${sentSource}:${opt(input.caption) ?? ''}`
      if (mediaTask && wa.relaySendDuplicate?.(mediaTask, jid, mediaKey)) {
        return { text: `This relayed task already sent that media to ${who} — not sent again.` }
      }
      try {
        await wa.sendMedia(jid, {
          type,
          source: sentSource,
          caption: opt(input.caption),
          fileName: opt(input.fileName),
          ...(opt(input.reply_to) ? { replyTo: opt(input.reply_to) } : {})
        })
        if (mediaTask) {
          try {
            wa.recordRelaySend?.(mediaTask, jid, mediaKey)
          } catch (err) {
            swallow(err, 'messaging.record_relay_send_failed', { channel: 'whatsapp-media' }, 'warn')
          }
        }
        // Pin the recipient for the agent-comm round-trip (same as text sends):
        // without this the contact's later reply is never reported back to the
        // workspace agent that asked for the delivery.
        try {
          wa.noteRelaySend?.(typeof input.__taskId === 'string' ? input.__taskId : '', jid)
        } catch (err) {
          swallow(err, 'messaging.note_relay_failed', { channel: 'whatsapp-media' }, 'warn')
        }
        // Verify-after-send: name WHAT was sent, and for an image attach a preview
        // (read back from the same validated bytes) so the agent SEES exactly what
        // left the device and can catch a wrong file.
        const descriptor = opt(input.fileName) || sentDescriptor(sentSource)
        const preview = await buildPreview(type === 'sticker' ? 'image' : type === 'image' ? 'image' : 'video', sentSource)
        return {
          text:
            `Sent ${type} (${descriptor}) to ${who} on WhatsApp.` +
            (preview ? ' A preview of EXACTLY what you sent is attached \u2014 confirm it is the right thing.' : ''),
          ...(preview ? { images: [preview] } : {})
        }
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
      const privileged = isOwnerPrivileged(input)
      if (!privileged) {
        return {
          text: 'Permission denied: only owner-privileged turns (WhatsApp Master or owner relay) can post a WhatsApp status.',
          isError: true
        }
      }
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
        if (!privileged && VIRTUAL_SOURCE_RE.test(raw.trim())) {
          return { text: 'Capturing the owner\u2019s screen is not available for non-privileged callers.', isError: true }
        }
        // Same capture-resolution + firewall path as whatsapp_send_media: a
        // status leaves the device, so a local file must be validated first.
        const resolved = await resolveMediaSource(raw, captures)
        if (resolved.error) return resolved.error
        const finalSource = resolveSourcePath(resolved.source ?? raw, 'wa', wsOf(input), convOf(input), resolveMediaRoot, privileged)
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
      'the contact, delivers the message, and reports whether it was delivered or queued (if offline). ' +
      'SINGLE HUMAN-LIKE REPLY CONTRACT: your final reply text at the end of the turn IS your reply — ' +
      'DO NOT use this tool to send progress pings, "checking now", "one moment", or working updates. ' +
      'Work 100% silently while tools run, and let the final turn deliver the single complete answer. ' +
      'Use this tool only when proactively messaging a different contact or when asked to send an explicit separate message.',
    workspaces: ['whatsapp'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient: a contact name, phone number, or JID. Defaults to the current WhatsApp chat.' },
        message: { type: 'string', description: 'The plain-text message to send.' },
        reply_to: {
          type: 'string',
          description: 'Optional message id to QUOTE (WhatsApp "reply") — e.g. the id of the message you are answering in a busy group.'
        }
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
      if (recipient.error || !recipient.jid) {
        return { text: recipient.error ?? 'Could not resolve WhatsApp recipient.', isError: true }
      }
      const jid = recipient.jid
      const who = recipient.label ?? jid
      const scopeError = workerChatError(input, jid)
      if (scopeError) return { text: scopeError, isError: true }
      const relayTask = typeof input.__taskId === 'string' ? input.__taskId : ''
      if (relayTask && wa.relaySendDuplicate?.(relayTask, jid, message)) {
        return { text: `This relayed task already sent that exact message to ${who} — not sent again.` }
      }
      const replyTo = opt(input.reply_to)
      try {
        const delivered = await wa.sendMessage(jid, message, replyTo ? { replyTo } : undefined)
        if (relayTask) {
          try {
            wa.recordRelaySend?.(relayTask, jid, message)
          } catch (err) {
            swallow(err, 'messaging.record_relay_send_failed', { channel: 'whatsapp' }, 'warn')
          }
        }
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
    },
    /**
     * Observe-before-assert for `whatsapp_send_message`, mirroring
     * `telegram_send_message`'s readBack exactly. "Sent" must be true in the
     * system of record — WhatsApp's own delivery path. A message whose send
     * returned false is waiting in the durable outbox, NOT delivered; the
     * tool's success text says so ("queued and will send on reconnect"), and
     * this gate converts that into a visible non-observed result so the agent
     * cannot advance as if the message landed. Enqueued-but-not-delivered
     * therefore fails the gate — which is the honest answer.
     */
    async readBack(_input, result) {
      if (typeof result.text === 'string' && result.text.startsWith('WhatsApp is offline —')) {
        return { observed: false, detail: 'message is queued in the durable outbox, not delivered to WhatsApp' }
      }
      return { observed: true }
    }
  }

  const telegramSendMessage: Tool = {
    name: 'telegram_send_message',
    description:
      'Send a plain TEXT message over Telegram to a chat. Pass `to` as a numeric chat id; inside a ' +
      'Telegram chat it defaults to the current chat. Use this to proactively message a Telegram chat. ' +
      'MID-TURN PROGRESS ONLY: during an active turn, the bridge already delivers your final reply — call ' +
      'this mid-turn ONLY for ONE deliberate progress ping on a genuinely long job (it defaults to this ' +
      'chat). NEVER narrate each step ("checking now", "opening X", "will do") — work silently and let the ' +
      'final reply carry the result.',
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
      // Resolve the recipient. `__conversationId` is honoured ONLY when it is a
      // real chat id — a relay/report-back turn runs in a lane like "relay", which
      // used to both fail the id check AND shadow the currentChatId() fallback, so
      // a relayed reply hit "No valid recipient" and never reached the owner.
      const chatId = resolveTgChat(input, tg)
      if (chatId === null) {
        return { text: 'No valid recipient — pass an integer `to` chat id, or send a message to the bot first.', isError: true }
      }
      try {
        const outcome = await tg.sendMessage(chatId, message)
        // If this send is part of an owner relay, pin the recipient so their
        // later reply is reported back to the originating workspace (best-effort).
        try {
          tg.noteRelaySend?.(typeof input.__taskId === 'string' ? input.__taskId : '', String(chatId))
        } catch (err) {
          swallow(err, 'messaging.note_relay_failed', { channel: 'telegram' }, 'warn')
        }
        return {
          text:
            outcome === 'queued'
              ? `Telegram is offline — the message to chat ${chatId} was queued and will be sent on reconnect.`
              : `Sent Telegram message to chat ${chatId}.`
        }
      } catch (err) {
        return { text: `Telegram send failed: ${msg(err)}`, isError: true }
      }
    },
    /**
     * Observe-before-assert for `telegram_send_message`. "Sent" must be true in
     * the system of record — Telegram's own delivery path. A message whose
     * chunks exhausted their retries is waiting in the durable outbox, NOT
     * delivered; the tool's success text says so, and this gate converts that
     * into a visible non-observed result so the agent cannot advance as if the
     * message landed (F-12). Enqueued-but-not-delivered therefore fails the
     * gate — which is the honest answer.
     */
    async readBack(_input, result) {
      if (typeof result.text === 'string' && result.text.startsWith('Telegram is offline —')) {
        return { observed: false, detail: 'message is queued in the durable outbox, not delivered to Telegram' }
      }
      return { observed: true }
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
    // Must BRACKET the bridge's upload retry budget (3 attempts inside a 300s
    // total deadline). At the old 120s the registry killed the tool mid-retry, so
    // a send that attempt 2 or 3 would have completed still surfaced as a
    // timeout — which defeated the retry that fixes the transient-upload failure.
    timeoutMs: 330_000,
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
        const what = 'a desktop screenshot'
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
      const privileged = isOwnerPrivileged(input)
      if (String(input.__workspace ?? '') === 'whatsapp' && !privileged && VIRTUAL_SOURCE_RE.test(String(input.source ?? '').trim())) {
        return { text: 'Capturing the owner\u2019s screen or browser is not available from a WhatsApp conversation — send a file path or an http(s) URL instead.', isError: true }
      }
      // Resolve the recipient (see resolveTgChat): explicit `to` when a valid chat
      // id, else the calling conversation ONLY when it IS a chat id, else the last
      // chat — so a relay lane ("relay") no longer shadows the fallback and a
      // relayed media send still reaches the owner.
      const chatId = resolveTgChat(input, tg)
      if (chatId === null) {
        return { text: 'No valid recipient — pass an integer `to` chat id, or send a message to the bot first.', isError: true }
      }
      const type = mediaType(input.type)
      if (!type) return { text: `Invalid media type. Use one of: ${MEDIA_TYPES.join(', ')}.`, isError: true }
      // Resolve a "screen"/"browser" virtual source to a captured data URL first.
      const resolved = await resolveMediaSource(String(input.source ?? ''), captures)
      if (resolved.error) return resolved.error
      const rawSource = resolved.source ?? String(input.source ?? '')
      // Resolve a relative local path against the calling workspace's folder so
      // the agent can send a file it just created by bare name; then firewall it.
      const finalSource = resolveSourcePath(rawSource, 'tg', wsOf(input), convOf(input), resolveMediaRoot, privileged)
      const guard = guardMediaSource(finalSource, paths, 'tg')
      if (guard.error) return guard.error
      const sentSource = guard.resolvedPath ?? finalSource
      try {
        await tg.sendMedia(chatId, { type, source: sentSource, caption: opt(input.caption) })
        try {
          tg.noteRelaySend?.(typeof input.__taskId === 'string' ? input.__taskId : '', String(chatId))
        } catch (err) {
          swallow(err, 'messaging.note_relay_failed', { channel: 'telegram-media' }, 'warn')
        }
        // Verify-after-send: name WHAT was sent and, for an image, attach a preview
        // so the agent SEES exactly what left the device.
        const preview = await buildPreview(type, sentSource)
        return {
          text:
            `Sent ${type} (${sentDescriptor(sentSource)}) to chat ${chatId} on Telegram.` +
            (preview ? ' A preview of EXACTLY what you sent is attached \u2014 confirm it is the right thing.' : ''),
          ...(preview ? { images: [preview] } : {})
        }
      } catch (err) {
        return { text: `Telegram media send failed: ${msg(err)}`, isError: true }
      }
    }
  }

  const whatsappReact: Tool = {
    name: 'whatsapp_react',
    description:
      'React to a WhatsApp message with an emoji (👍 ❤️ 😂 😮 🙏 …), exactly like tapping and holding a message. ' +
      'WHEN: a reaction is the natural, human-sized answer (an acknowledgement, a joke, "thanks") — often better ' +
      'than a text reply; then answer the turn with NO_REPLY if nothing else needs saying. Defaults to the ' +
      'message you are answering; pass `message_id` (from the history lines) for another. An empty `emoji` ' +
      'removes your reaction.',
    workspaces: ['whatsapp'],
    // Visible to the chat like any send, so it is gated like the send tools.
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        emoji: { type: 'string', description: 'One emoji, or "" to remove the reaction.' },
        message_id: { type: 'string', description: 'Message to react to. Defaults to the one this turn is answering.' }
      },
      required: ['emoji']
    },
    async run(input): Promise<ToolResult> {
      if (!wa.isConnected()) return { text: 'WhatsApp is not connected.', isError: true }
      if (!wa.react) return { text: 'Reactions are not available on this connection.', isError: true }
      const chat = convOf(input)
      if (!chat) return { text: 'React from inside a WhatsApp chat.', isError: true }
      const emoji = String(input.emoji ?? '').trim()
      if ([...emoji].length > 8) return { text: 'Pass ONE emoji (or "" to remove).', isError: true }
      const res = await wa.react(chat, emoji, opt(input.message_id))
      if (!res.ok) return { text: `Reaction failed: ${res.message}`, isError: true }
      return { text: emoji ? `Reacted ${emoji} to message ${res.messageId}.` : `Removed the reaction on ${res.messageId}.` }
    }
  }

  const whatsappGetMedia: Tool = {
    name: 'whatsapp_get_media',
    description:
      'Fetch the photo, sticker, GIF, video, voice note or document of a WhatsApp message in THIS chat and save it ' +
      'into the chat\u2019s folder, so you can actually look at it or read it. RETURNS the saved path (open ' +
      'documents with read_document/read_file, voice with transcribe_audio) and, for images, stickers, GIFs and ' +
      'videos, the picture itself (a still frame for moving media). Use the id shown in the history line ' +
      '("[photo id=…]"). Prefer this over mcp__whatsapp__download_media, whose path your file tools cannot read.',
    workspaces: ['whatsapp'],
    destructive: false,
    timeoutMs: 90_000,
    inputSchema: {
      type: 'object',
      properties: { message_id: { type: 'string', description: 'The WhatsApp message id.' } },
      required: ['message_id']
    },
    async run(input): Promise<ToolResult> {
      if (!wa.fetchMedia) return { text: 'Media download is not available on this connection.', isError: true }
      const chat = convOf(input)
      if (!chat) return { text: 'Fetch media from inside a WhatsApp chat.', isError: true }
      const id = opt(input.message_id)
      if (!id) return { text: 'Pass the `message_id` of the media message.', isError: true }
      try {
        const got = await wa.fetchMedia(chat, id, { chatScoped: true })
        if (!got) {
          return {
            text: `Could not fetch media ${id}: it is not a media message in this chat, or it expired on the sender\u2019s phone.`,
            isError: true
          }
        }
        const where = got.relPath ? `${got.relPath} (in this chat\u2019s folder; absolute: ${got.path})` : (got.path || '(database record)')
        const extracted = (got as { extractedText?: string }).extractedText
          ? `\n\nExtracted content / transcript:\n${(got as { extractedText?: string }).extractedText}`
          : ''
        return {
          text: `Saved ${got.kind || 'media'} "${got.name}" (${Math.round(got.size / 1024)} KB) → ${where}.` +
            (got.preview ? ' It is attached — look at it before you answer.' : '') +
            extracted,
          ...(got.preview ? { images: [got.preview] } : {})
        }
      } catch (err) {
        return { text: `Media download failed: ${msg(err)}`, isError: true }
      }
    }
  }

  const whatsappRememberMediaDescription: Tool = {
    name: 'remember_media_description',
    description:
      'Record what a WhatsApp photo, video, GIF, voice note or document in THIS chat actually shows or says, ' +
      'in your own words, AFTER you have looked at it (the preview whatsapp_get_media attached, or an image ' +
      'attached to this turn). It is saved as that media\u2019s caption plus a media_description memory for this ' +
      'chat, so you (and the owner) can recall it later without re-fetching the file. Use the message id from ' +
      'the history line ("[photo id=\u2026]"). Describe ONLY what you actually saw or heard \u2014 never guess, ' +
      'never invent detail, never copy the reply text: if you did not look at the media, do not call this.',
    workspaces: ['whatsapp'],
    destructive: false,
    parallelSafe: false,
    timeoutMs: 5_000,
    inputSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'The WhatsApp message id of the media (from the history line).' },
        description: {
          type: 'string',
          description: 'What the media shows or says, in your own words (what you saw or heard when you looked at it).'
        },
        media_kind: {
          type: 'string',
          enum: WA_MEDIA_TYPES,
          description: 'Optional: what kind of media it is (image, video, gif, document, audio, voice, sticker). A label only; it does not change what is stored.'
        }
      },
      required: ['message_id', 'description']
    },
    async run(input): Promise<ToolResult> {
      if (!wa.recordMediaDescription) {
        return { text: 'Recording media descriptions is not available on this connection.', isError: true }
      }
      // Chat-scoped by construction: the JID always comes from the calling
      // conversation (`__conversationId`), never from an argument, so a worker
      // can only describe media in its own chat — there is no `to` to aim at
      // another chat, and a wrong message_id can at worst file a note against
      // an asset id in this chat (the helper's note-only path), never leak
      // into another chat's scope.
      const chat = convOf(input)
      if (!chat) return { text: 'Record a media description from inside a WhatsApp chat.', isError: true }
      const messageId = opt(input.message_id)
      if (!messageId) return { text: 'Pass the `message_id` of the media message.', isError: true }
      const description = String(input.description ?? '').trim()
      if (!description) return { text: 'Provide a `description` of what the media shows or says.', isError: true }
      const res = wa.recordMediaDescription(chat, messageId, description)
      if (!res.ok) return { text: `Could not record the description: ${res.reason ?? 'unknown reason'}`, isError: true }
      const kind =
        typeof input.media_kind === 'string' && WA_MEDIA_TYPES.includes(input.media_kind as WaMediaType)
          ? ` ${input.media_kind}`
          : ''
      return {
        text:
          `Recorded a description of${kind} message ${messageId} in this chat.` +
          (res.wroteAsset ? ' Saved as the media\u2019s caption.' : ' No media file is stored for it yet \u2014 kept as a memory note only.') +
          (res.wroteNote ? ' Filed as a media_description memory for this chat.' : '')
      }
    }
  }

  return [
    whatsappFindContact,
    whatsappGroupInfo,
    whatsappSendMessage,
    whatsappSendMedia,
    whatsappSendStatus,
    whatsappReact,
    whatsappGetMedia,
    whatsappRememberMediaDescription,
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

/**
 * Resolve a Telegram chat id for an outbound send. Precedence:
 *   1. an explicit `to` — but ONLY when it is itself a valid integer chat id (a
 *      name / garbage `to` is an error, never a silent fallback elsewhere);
 *   2. the CALLING conversation (`__conversationId`) — but ONLY when it IS a chat
 *      id. A relay / report-back turn runs in a lane like "relay", which is NOT a
 *      chat id; treating it as the recipient is what produced "No valid
 *      recipient" AND shadowed the fallback below, so a relayed reply never
 *      reached the owner;
 *   3. the last chat we heard from (`currentChatId()`).
 * Returns null when none is usable (the caller surfaces the guidance error).
 */
function resolveTgChat(input: Record<string, unknown>, tg: TelegramMediaSender): number | null {
  const asChatId = (s: string): number | null =>
    /^-?\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : null
  const explicit = pick(input.to)
  if (explicit) return asChatId(explicit)
  const conv = pick(input.__conversationId)
  const fromConv = conv ? asChatId(conv) : null
  if (fromConv !== null) return fromConv
  const cur = tg.currentChatId()
  return cur != null ? cur : null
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
  resolveRoot?: (ws?: WorkspaceId) => string,
  privileged = false
): string {
  const cls = classifyMediaSource(raw, platform)
  if (cls.kind === 'remote' || !cls.path) return raw
  if (path.isAbsolute(cls.path) || !resolveRoot) return raw
  const base = resolveRoot(ws)
  const sub = perUserSubdir(ws, conversationId)
  // Non-privileged WhatsApp calls stay strictly inside their per-user folder (no bare whatsapp/ root fallback).
  const candidates = sub
    ? (ws === 'whatsapp' && !privileged
        ? [path.join(base, sub, cls.path)]
        : [path.join(base, sub, cls.path), path.join(base, cls.path)])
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
  return candidates[0] ?? raw
}

function opt(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function mediaType(v: unknown): MediaType | undefined {
  return MEDIA_TYPES.includes(v as MediaType) ? (v as MediaType) : undefined
}

function waMediaType(v: unknown): WaMediaType | undefined {
  return WA_MEDIA_TYPES.includes(v as WaMediaType) ? (v as WaMediaType) : undefined
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Cap on a preview image we read back and inline into the tool result so the
 *  agent SEES exactly what it sent. Larger images skip the preview (the send
 *  still happens); the descriptor still names the file. */
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp'
}

/**
 * Build a data: URL preview of EXACTLY what is being sent, so the agent can SEE
 * it in the tool result and confirm it is the right file. Images only: an
 * already-captured image data URL passes through; a local image file is read
 * back (from the firewall-validated path, size-capped) and inlined. Remote URLs,
 * Telegram file_ids, and non-image types return null (nothing to preview here).
 * Never throws — a read failure just yields no preview.
 */
async function buildPreview(type: MediaType, source: string): Promise<string | null> {
  if (type !== 'image') return null
  const s = source.trim()
  if (/^data:image\//i.test(s)) return s
  if (/^(https?:|data:)/i.test(s)) return null
  if (/^\d+$/.test(s)) return null // Telegram file_id (already on their servers)
  try {
    const p = s.startsWith('file://') ? new URL(s).pathname : s
    const mime = IMAGE_MIME[path.extname(p).toLowerCase()]
    if (!mime) return null
    const st = await stat(p)
    if (!st.isFile() || st.size === 0 || st.size > PREVIEW_MAX_BYTES) return null
    const bytes = await readFile(p)
    return `data:${mime};base64,${bytes.toString('base64')}`
  } catch (err) {
    swallow(err, 'messaging.build_preview_failed', { type }, 'debug')
    return null
  }
}

/** A short human descriptor of the source being sent (filename for a local file,
 *  the URL for a remote one, a note for a capture / file_id) so the confirmation
 *  names WHAT was sent even when there is no image preview. */
function sentDescriptor(source: string): string {
  const s = source.trim()
  if (/^https?:/i.test(s)) return s
  if (/^data:image\//i.test(s)) return 'captured image'
  if (/^data:/i.test(s)) return 'inline data'
  if (/^\d+$/.test(s)) return `file_id ${s}`
  const p = s.startsWith('file://')
    ? (() => {
        try {
          return new URL(s).pathname
        } catch (err) {
          swallow(err, 'messaging.descriptor_url_parse_failed', { source: s }, 'debug')
          return s
        }
      })()
    : s
  return path.basename(p) || p
}

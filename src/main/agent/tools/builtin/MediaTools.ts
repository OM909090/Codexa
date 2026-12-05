import { basename, extname } from 'node:path'
import { isWorkspaceId, type ChatMediaItem, type WorkspaceId } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
import { MAX_CHAT_MEDIA_BYTES } from '@shared/attachmentLimits'
import type { ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { MaterializedFile } from '../../../transfer/FileTransferService'
import { mediaKindForMime } from '../../../media/MediaStore'
import type { PathValidator } from '../../../security/PathValidator'
import { guardMediaSource, type TelegramMediaSender, type WhatsAppMediaSender } from './MessagingTools'
import { validateMediaForSend } from '../../../services/whatsapp/mediaPipeline'

/** Source keywords that mean "the newest picture a tool returned in this chat". */
const LAST_CAPTURE_RE = /^last[_ -]?(capture|screenshot|image|shot)$/i
/** Source keywords that mean "capture the desktop right now". */
const SCREEN_RE = /^(screen|screenshot|desktop)$/i

function isOwnerPrivilegedWa(input: Record<string, unknown>): boolean {
  if (input.__workspace !== 'whatsapp') return false
  const convId = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
  const scopeKey = typeof input.__scope === 'string' ? input.__scope : ''
  return (
    isMasterConversation(convId) ||
    scopeKey === 'whatsapp#wa-master' ||
    scopeKey.endsWith('#wa-master') ||
    input.__ownerRelay === true
  )
}

/** The channel media kinds both senders accept. */
type ChannelMediaType = 'image' | 'video' | 'audio' | 'document'

/**
 * The slice of the file-transfer service this tool uses.
 *
 * Declared as a narrow STRUCTURAL interface rather than the concrete class, so
 * the tool depends on the one method it calls (and so a test can stand in for
 * it without building a whole transfer service).
 */
export interface MediaTransfer {
  materialize(
    source: string,
    opts?: { workspace?: WorkspaceId; conversationId?: string }
  ): Promise<MaterializedFile>
}

/** The slice of the media store this tool uses. */
export interface MediaWriter {
  save(
    ws: WorkspaceId,
    bytes: Buffer,
    opts: { mime?: string; name?: string; source: ChatMediaItem['source']; url?: string; caption?: string }
  ): ChatMediaItem
  fetchRemote(
    url: string,
    opts?: { signal?: AbortSignal; maxBytes?: number }
  ): Promise<{ buffer: Buffer; contentType: string; finalUrl: string; truncated: boolean }>
}

export interface MediaToolsDeps {
  /** Materializes a local/data source into a firewall-validated file. */
  transfer: MediaTransfer
  /** Writes fetched bytes into the workspace's media folder. */
  media: MediaWriter
  /** WhatsApp sender (absent ⇒ that destination reports unavailable). */
  wa?: WhatsAppMediaSender
  /** Telegram sender (absent ⇒ that destination reports unavailable). */
  tg?: TelegramMediaSender
  /** Capture the desktop → PNG data URL (null when unavailable). */
  captureScreen?: () => Promise<string | null>
  /** The newest image a tool returned in this conversation scope. */
  lastCapture?: (scope: string) => string[]
  /** The path firewall — a LOCAL source on a channel must clear it before the
   *  bytes leave the machine. */
  paths?: PathValidator
  /** Optional: registered content hash (`ukg_assets.content_hash`) for a local
   *  file about to be posted, looked up by absolute path. Same hook semantics
   *  as in `createMessagingTools`: a returned hash is enforced, null/absent
   *  skips the hash check. Wired in production (`createBackend` passes
   *  `WhatsAppBridge.lookupAssetHash`, an ingestion lookup by `storage_ref`). */
  lookupAssetHash?: (absPath: string) => Promise<string | null>
}

/**
 * `post_media` — SHOW the owner something, in the conversation itself.
 *
 * The agent could only ever answer in text. A picture found on the web came
 * back as a URL in prose, a screenshot it took was buried inside a tool card,
 * and a video was a link. So "show me the photo" produced a link, not a photo.
 *
 * This is the tool that closes that gap:
 *   • in the ASSISTANT and CODE workspaces it renders the media INLINE in the
 *     transcript (an image bubble, a playable video, an audio clip, a file
 *     card) — the bytes are fetched by the app, never by the page;
 *   • in the TELEGRAM and WHATSAPP workspaces it delivers the media to the
 *     conversation the agent is currently in, as real media.
 *
 * Sources: an http(s) URL (downloaded by the app through the SSRF firewall), a
 * `data:` URL, a file on disk (absolute, or a bare name in this workspace's
 * folder), `screen` (a live desktop capture), or `last_capture` (the newest
 * picture a tool returned in this conversation).
 */
export function createMediaTools(deps: MediaToolsDeps): Tool[] {
  const postMedia: Tool = {
    name: 'post_media',
    description:
      'SHOW the owner something in the conversation itself — an image, a video, a clip or a file — instead of ' +
      'describing it or pasting a link. WHEN: you found a picture or a video on the web, you took a screenshot, ' +
      'you generated a chart or a render, or you made a file worth showing: post it here so it appears inline ' +
      'in the chat (images render, videos play, audio plays, files get a card). `source` can be an http(s) URL ' +
      '(the app downloads it), a file path (absolute, or the name of a file you just created in this workspace), ' +
      'a `data:` URL, the word "screen" (capture the desktop now), or "last_capture" (the newest picture a tool ' +
      'returned in this conversation). `caption` is optional text shown with the media. RETURNS: confirmation ' +
      'naming exactly what was posted. Prefer this over describing a picture in words or handing over a URL.',
    workspaces: 'all',
    destructive: false,
    // A remote download can be slow, and a screen capture takes a moment.
    timeoutMs: 120_000,
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description:
            'What to post: an http(s) URL, a file path, a data: URL, "screen", or "last_capture".'
        },
        caption: { type: 'string', description: 'Optional text shown with the media.' }
      },
      required: ['source']
    },
    async run(input, signal): Promise<ToolResult> {
      const source = String(input.source ?? '').trim()
      if (!source) return { text: 'Provide a `source` — a URL, a file path, "screen", or "last_capture".', isError: true }
      const caption = optText(input.caption)
      const workspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'

      // The channel workspaces deliver the media to the conversation the agent
      // is in — the same chat the owner is reading on their phone.
      if (workspace === 'telegram') return postToTelegram(deps, input, source, caption)
      if (workspace === 'whatsapp') return postToWhatsApp(deps, input, source, caption, signal)

      // ── the desktop chat ────────────────────────────────────────────────
      let item: ChatMediaItem
      try {
        item = await buildDesktopItem(deps, workspace, source, caption, input, signal)
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }
      const where = item.source === 'remote' ? ` (downloaded from ${item.url})` : ''
      return {
        text: `Posted ${item.kind} "${item.name}" (${describeSize(item.size)}) into the chat${where}.`,
        media: [item]
      }
    }
  }

  return [postMedia]
}

/**
 * Build the media item for the DESKTOP chat: fetch it, capture it, or point at
 * a file that is already on disk.
 */
async function buildDesktopItem(
  deps: MediaToolsDeps,
  workspace: WorkspaceId,
  source: string,
  caption: string | undefined,
  input: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ChatMediaItem> {
  // 1. The newest picture a tool returned in this conversation.
  if (LAST_CAPTURE_RE.test(source)) {
    const scope = typeof input.__scope === 'string' ? input.__scope : workspace
    const frames = deps.lastCapture?.(scope) ?? []
    const dataUrl = frames[frames.length - 1]
    if (!dataUrl) {
      throw new Error('No picture has been captured in this conversation yet — take one first (e.g. a browser screenshot).')
    }
    const captureError = await validatePostSource(deps, dataUrl, mediaKindForMime(mimeOfDataUrl(dataUrl)))
    if (captureError) throw new Error(captureError)
    return deps.media.save(workspace, bytesOfDataUrl(dataUrl), {
      mime: mimeOfDataUrl(dataUrl),
      name: 'capture.png',
      source: 'capture',
      ...(caption ? { caption } : {})
    })
  }

  // 2. A live desktop capture.
  if (SCREEN_RE.test(source)) {
    if (!deps.captureScreen) throw new Error('Capturing the desktop is not available here.')
    let dataUrl: string | null
    try {
      dataUrl = await deps.captureScreen()
    } catch (err) {
      throw new Error(`The desktop capture failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!dataUrl) throw new Error('Could not capture the desktop (nothing to capture).')
    return deps.media.save(workspace, bytesOfDataUrl(dataUrl), {
      mime: mimeOfDataUrl(dataUrl),
      name: 'screenshot.png',
      source: 'capture',
      ...(caption ? { caption } : {})
    })
  }

  // 3. A remote URL — downloaded BY THE APP (SSRF-guarded), so the chat never
  //    asks the page to fetch a third-party host.
  if (/^https?:/i.test(source)) {
    const fetched = await deps.media.fetchRemote(source, { signal })
    if (fetched.truncated) {
      throw new Error(
        `That media is larger than the ${Math.round(MAX_CHAT_MEDIA_BYTES / 1024 / 1024)} MB limit for one item.`
      )
    }
    return deps.media.save(workspace, fetched.buffer, {
      mime: fetched.contentType,
      name: nameFromUrl(fetched.finalUrl || source),
      source: 'remote',
      url: fetched.finalUrl || source,
      ...(caption ? { caption } : {})
    })
  }

  // 4. A `data:` URL (an image a tool produced in memory).
  if (/^data:/i.test(source)) {
    const dataError = await validatePostSource(deps, source, mediaKindForMime(mimeOfDataUrl(source)))
    if (dataError) throw new Error(dataError)
    return deps.media.save(workspace, bytesOfDataUrl(source), {
      mime: mimeOfDataUrl(source),
      name: 'image.png',
      source: 'local',
      ...(caption ? { caption } : {})
    })
  }

  // 5. A file already on disk — validated by the path firewall, and NOT copied
  //    (it already lives somewhere the workspace owns).
  let file: MaterializedFile
  try {
    file = await deps.transfer.materialize(source, {
      workspace,
      ...(typeof input.__conversationId === 'string' ? { conversationId: input.__conversationId } : {})
    })
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : String(err))
  }
  const localError = await validatePostSource(deps, file.path, mediaKindForMime(file.mime))
  if (localError) throw new Error(localError)
  return {
    id: `m_${Date.now().toString(36)}`,
    kind: mediaKindForMime(file.mime),
    path: file.path,
    mime: file.mime,
    name: file.name,
    size: file.size,
    source: file.captured ? 'capture' : 'local',
    ...(caption ? { caption } : {})
  }
}

/**
 * Pre-send validation (Item 5a) for `post_media`: the same checks
 * `whatsapp_send_media` runs — existence, declared-type-by-magic-bytes, size
 * cap, registered-hash match when lookable-up. Returns the refusal text, or
 * null when the source may be posted. Scope is NOT re-checked here:
 * `materialize` already jails the path to the calling workspace's (or chat's)
 * folder and the firewall re-checks it, so this adds the checks those do not
 * (type by bytes, size, hash). Remote http(s) URLs skip validation (the app
 * fetches + caps them in `fetchRemote`).
 */
async function validatePostSource(
  deps: MediaToolsDeps,
  source: string,
  declaredType: string
): Promise<string | null> {
  let expectedHash: string | undefined
  const isLocal = !/^(https?:|data:)/i.test(source)
  if (isLocal && deps.lookupAssetHash) {
    try {
      expectedHash = (await deps.lookupAssetHash(source)) ?? undefined
    } catch {
      // Best-effort, as in MessagingTools: a failed lookup skips the hash
      // check, never the send's other checks.
      expectedHash = undefined
    }
  }
  const v = await validateMediaForSend({
    source,
    declaredType,
    ...(expectedHash ? { expectedHash } : {})
  })
  return v.ok ? null : v.reason
}

/** Deliver the media to the Telegram chat the agent is answering in. */
async function postToTelegram(
  deps: MediaToolsDeps,
  input: Record<string, unknown>,
  source: string,
  caption: string | undefined
): Promise<ToolResult> {
  const tg = deps.tg
  if (!tg || !tg.isConnected()) return { text: 'Telegram is not connected, so the media cannot be sent.', isError: true }
  const chatId = telegramChatId(input, tg)
  if (chatId === null) {
    return { text: 'No valid Telegram chat — post from inside a Telegram conversation, or pass a chat id.', isError: true }
  }
  // A LOCAL source is resolved and firewall-validated before the bytes leave
  // the machine: a relative name is resolved against the calling workspace's
  // own folder, and the result is cleared by the path firewall. A URL is
  // passed through — the channel fetches it.
  const finalSource = await resolveChannelSource(deps, input, source, 'tg')
  if (finalSource.error) return finalSource.error
  const type = channelType(finalSource.path, finalSource.mime)
  try {
    await tg.sendMedia(chatId, { type, source: finalSource.path, caption })
  } catch (err) {
    return { text: `Telegram media send failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
  }
  return { text: `Sent the ${type} to chat ${chatId} on Telegram.` }
}

/** Deliver the media to the WhatsApp conversation the agent is answering in. */
async function postToWhatsApp(
  deps: MediaToolsDeps,
  input: Record<string, unknown>,
  source: string,
  caption: string | undefined,
  signal?: AbortSignal
): Promise<ToolResult> {
  const isOwnerWa = isOwnerPrivilegedWa(input)
  if (!isOwnerWa && SCREEN_RE.test(source)) {
    return {
      text: 'Capturing the owner\u2019s desktop screen is not available in a contact WhatsApp chat — send a file path or an http(s) URL instead.',
      isError: true
    }
  }
  const jid = typeof input.__conversationId === 'string' ? input.__conversationId.trim() : ''
  // WhatsApp Master (non-JID desktop console) renders media inline like desktop workspaces.
  if (isMasterConversation(jid) || (isOwnerWa && !jid.includes('@'))) {
    let item: ChatMediaItem
    try {
      item = await buildDesktopItem(deps, 'whatsapp', source, caption, input, signal)
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err), isError: true }
    }
    const where = item.source === 'remote' ? ` (downloaded from ${item.url})` : ''
    return {
      text: `Posted ${item.kind} "${item.name}" (${describeSize(item.size)}) into the chat${where}.`,
      media: [item]
    }
  }
  const wa = deps.wa
  if (!wa || !wa.isConnected()) return { text: 'WhatsApp is not connected, so the media cannot be sent.', isError: true }
  if (!jid) {
    return { text: 'No WhatsApp conversation — post from inside a WhatsApp chat.', isError: true }
  }
  // The same resolution as Telegram: a local file is resolved against the
  // CONTACT's own folder and cleared by the path firewall before it is sent.
  const finalSource = await resolveChannelSource(deps, input, source, 'wa')
  if (finalSource.error) return finalSource.error
  const type = channelType(finalSource.path, finalSource.mime)
  try {
    await wa.sendMedia(jid, { type, source: finalSource.path, caption, fileName: basename(finalSource.path) })
  } catch (err) {
    return { text: `WhatsApp media send failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
  }
  return { text: `Sent the ${type} to the contact on WhatsApp.` }
}

/**
 * Resolve a channel media source to something safe to send.
 *
 * A URL (or a data: URL) is passed through — the channel fetches it. A LOCAL
 * file is resolved against the calling workspace's folder (the contact's own
 * folder on WhatsApp) and cleared by the path firewall, so nothing outside the
 * granted roots can be shipped off the machine.
 */
async function resolveChannelSource(
  deps: MediaToolsDeps,
  input: Record<string, unknown>,
  source: string,
  platform: 'wa' | 'tg'
): Promise<{ path: string; mime?: string; error?: ToolResult }> {
  const workspace: WorkspaceId = platform === 'wa' ? 'whatsapp' : 'telegram'
  if (LAST_CAPTURE_RE.test(source)) {
    const scope = typeof input.__scope === 'string' ? input.__scope : workspace
    const frames = deps.lastCapture?.(scope) ?? []
    const dataUrl = frames[frames.length - 1]
    if (!dataUrl) {
      return {
        path: source,
        error: {
          text: 'No picture has been captured in this conversation yet — take one first (e.g. a browser screenshot).',
          isError: true
        }
      }
    }
    const captureError = await validatePostSource(deps, dataUrl, channelType(dataUrl, mimeOfDataUrl(dataUrl)))
    if (captureError) return { path: dataUrl, error: { text: captureError, isError: true } }
    return { path: dataUrl, mime: mimeOfDataUrl(dataUrl) }
  }
  if (/^data:/i.test(source)) {
    const dataError = await validatePostSource(deps, source, channelType(source, mimeOfDataUrl(source)))
    if (dataError) return { path: source, error: { text: dataError, isError: true } }
    return { path: source, mime: mimeOfDataUrl(source) }
  }
  if (/^https?:/i.test(source)) return { path: source }
  let resolved: string
  let mime: string | undefined
  try {
    const file = await deps.transfer.materialize(source, {
      workspace,
      ...(typeof input.__conversationId === 'string' ? { conversationId: input.__conversationId } : {})
    })
    resolved = file.path
    mime = file.mime
  } catch (err) {
    return { path: source, error: { text: err instanceof Error ? err.message : String(err), isError: true } }
  }
  // Belt and braces: the materializer already validated the path, but the
  // channel path is the one that leaves the machine, so it is checked twice.
  if (deps.paths) {
    const guard = guardMediaSource(resolved, deps.paths, platform)
    if (guard.error) return { path: resolved, error: guard.error }
    if (guard.resolvedPath) resolved = guard.resolvedPath
  }
  // Pre-send validation (Item 5a): type by magic bytes, size cap, and the
  // registered-hash match when lookable-up — a mismatch is a refusal here,
  // before the bridge ever sees the file.
  const localError = await validatePostSource(deps, resolved, channelType(resolved, mime))
  if (localError) return { path: resolved, error: { text: localError, isError: true } }
  return { path: resolved, ...(mime ? { mime } : {}) }
}

/** The channel media kind for a source (by MIME or extension, else a document). */
function channelType(source: string, mime?: string): ChannelMediaType {
  const m = (mime ?? (/^data:/i.test(source) ? mimeOfDataUrl(source) : '')).toLowerCase()
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  const ext = extname(source.split('?')[0] ?? '').toLowerCase()
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.svg'].includes(ext)) return 'image'
  if (['.mp4', '.webm', '.mov', '.mkv', '.m4v', '.ogv'].includes(ext)) return 'video'
  if (['.mp3', '.wav', '.ogg', '.oga', '.m4a', '.flac', '.opus'].includes(ext)) return 'audio'
  return 'document'
}

/** The Telegram chat id for this turn: the calling conversation, else the last
 *  chat the bridge heard from. */
function telegramChatId(input: Record<string, unknown>, tg: TelegramMediaSender): number | null {
  const raw = typeof input.__conversationId === 'string' ? input.__conversationId.trim() : ''
  if (/^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) return Number(raw)
  const current = tg.currentChatId()
  return current != null ? current : null
}

/** The bytes of a `data:` URL (base64 or percent-encoded). */
function bytesOfDataUrl(dataUrl: string): Buffer {
  const m = /^data:([^;,]*)((?:;[^;,]+)*),(.*)$/s.exec(dataUrl.trim())
  if (!m) throw new Error('That data: URL is malformed.')
  const isB64 = /;base64/i.test(m[2] ?? '')
  const payload = m[3] ?? ''
  const bytes = isB64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8')
  if (bytes.length === 0) throw new Error('That data: URL carried no content.')
  return bytes
}

/** The MIME type declared by a `data:` URL. */
function mimeOfDataUrl(dataUrl: string): string {
  const m = /^data:([^;,]*)/i.exec(dataUrl.trim())
  return (m?.[1] ?? '').trim() || 'application/octet-stream'
}

/** A file name for a downloaded URL. */
function nameFromUrl(url: string): string {
  try {
    const path = new URL(url).pathname
    const base = basename(path)
    if (base && base.includes('.')) return base
  } catch (err) {
    // SILENT-OK: an unparseable URL simply gets the fallback name.
    void err
  }
  return 'media'
}

function optText(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : undefined
}

/** A human size: bytes under a kilobyte, then KB, then MB. */
function describeSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

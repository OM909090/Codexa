import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { createLogger } from '@shared/logger'
import type { ChatMediaItem, WorkspaceId } from '@shared/types'
import { MAX_CHAT_MEDIA_BYTES } from '@shared/attachmentLimits'
import { safeFetchBinary, SafeFetchError } from '../security/SafeFetch'
import type { PathValidator } from '../security/PathValidator'

const log = createLogger('media')

/**
 * WHERE the media an agent posts into a chat lives.
 *
 * The bytes are kept on disk (not inlined as base64) for three reasons: a
 * 25 MB video would blow the IPC payload and the transcript's meta column, the
 * renderer must not read the disk itself, and the page's CSP allows only
 * `data:`/`blob:` — so the renderer fetches the bytes over the existing
 * `file:read-media` IPC and draws a Blob URL.
 *
 * WHERE: `<per-workspace data dir>/media/`. That directory is the workspace's
 * OWN folder (`~/.codexa/workspaces/<workspace>`), never the app data dir
 * (the path firewall blocks it as a credential store) and NEVER an opened
 * project — a picture the agent fetched must not land in the user's repo.
 */
export interface MediaStoreDeps {
  /** The workspace's own data dir (`~/.codexa/workspaces/<workspace>`). */
  dataDir: (ws: WorkspaceId) => string
  /** The path firewall — every written path is validated. */
  paths: PathValidator
}

/** Extension per MIME, so the renderer can derive the type from the file name. */
const EXT_BY_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/ogg': '.ogv',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/flac': '.flac',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/json': '.json',
  'text/markdown': '.md'
}

/** Magic-byte sniffers, in priority order. A declared content-type is only a
 *  claim; the BYTES decide what the file is (a `.jpg` that is really an HTML
 *  error page must not be rendered as an image). */
const MAGIC: Array<{ mime: string; test: (b: Buffer) => boolean }> = [
  { mime: 'image/png', test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/jpeg', test: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) },
  { mime: 'image/gif', test: (b) => b.subarray(0, 6).toString('latin1').startsWith('GIF8') },
  {
    mime: 'image/webp',
    test: (b) =>
      b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP'
  },
  { mime: 'image/bmp', test: (b) => b.subarray(0, 2).toString('latin1') === 'BM' },
  { mime: 'image/avif', test: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' && b.subarray(8, 12).toString('latin1').startsWith('avif') },
  { mime: 'video/mp4', test: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' },
  { mime: 'video/webm', test: (b) => b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) },
  { mime: 'audio/mpeg', test: (b) => b.subarray(0, 3).toString('latin1') === 'ID3' || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0) },
  { mime: 'audio/wav', test: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WAVE' },
  { mime: 'audio/ogg', test: (b) => b.subarray(0, 4).toString('latin1') === 'OggS' },
  { mime: 'application/pdf', test: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' }
]

/** Detect the MIME type from the bytes; falls back to the declared type. */
export function sniffMime(bytes: Buffer, declared?: string): string {
  for (const m of MAGIC) {
    try {
      if (bytes.length >= 12 && m.test(bytes)) return m.mime
    } catch (err) {
      // SILENT-OK: a sniffer that throws on a short buffer simply does not
      // match; the next candidate (or the declared type) decides.
      void err
    }
  }
  const d = (declared ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  return d || 'application/octet-stream'
}

/** The renderer-side kind for a MIME type (drives what is drawn). */
export function mediaKindForMime(mime: string): ChatMediaItem['kind'] {
  const m = (mime ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  return 'file'
}

/** A file name safe to write: no path separators, no traversal, capped length. */
function safeName(name: string): string {
  const base = basename(name || 'media')
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 80)
  return cleaned || 'media'
}

export class MediaStore {
  constructor(private readonly deps: MediaStoreDeps) {}

  /** The folder a workspace's media lives in. */
  dir(ws: WorkspaceId): string {
    return join(this.deps.dataDir(ws), 'media')
  }

  /**
   * Download a REMOTE url and return the bytes — fetched BY THE APP, through
   * the SSRF firewall (scheme allow-list, DNS/IP validation + connection
   * pinning, validated redirect hops, byte cap).
   *
   * WHY THE APP FETCHES: the chat surface's page may not load a third-party
   * host (its CSP allows only `data:`/`blob:`), and letting the PAGE fetch it
   * would leak the owner's read to whoever hosts the image. Fetching in main
   * also means the same bytes can be re-served locally afterwards.
   */
  async fetchRemote(
    url: string,
    opts: { signal?: AbortSignal; maxBytes?: number } = {}
  ): Promise<{ buffer: Buffer; contentType: string; finalUrl: string; truncated: boolean }> {
    let res: Awaited<ReturnType<typeof safeFetchBinary>>
    try {
      res = await safeFetchBinary(url, {
        ...(opts.signal ? { signal: opts.signal } : {}),
        timeoutMs: 30_000,
        maxBytes: opts.maxBytes ?? MAX_CHAT_MEDIA_BYTES
      })
    } catch (err) {
      if (err instanceof SafeFetchError) throw new Error(`Could not download that media: ${err.message}`)
      throw new Error(`Could not download that media: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Could not download that media: the server answered HTTP ${res.status}.`)
    }
    return { buffer: res.buffer, contentType: res.contentType, finalUrl: res.finalUrl || url, truncated: res.truncated }
  }

  /**
   * Write bytes into the workspace's media folder and describe them.
   *
   * The file NAME carries the extension the MIME implies, because the renderer
   * derives the media kind from the extension — a `.jpg` that is really a PNG
   * would be drawn with the wrong decoder.
   */
  save(
    ws: WorkspaceId,
    bytes: Buffer,
    opts: { mime?: string; name?: string; source: ChatMediaItem['source']; url?: string; caption?: string }
  ): ChatMediaItem {
    if (bytes.length === 0) throw new Error('the media was empty')
    if (bytes.length > MAX_CHAT_MEDIA_BYTES) {
      throw new Error(
        `the media is too large (${Math.round(bytes.length / 1024 / 1024)} MB > ${Math.round(
          MAX_CHAT_MEDIA_BYTES / 1024 / 1024
        )} MB cap)`
      )
    }
    const mime = sniffMime(bytes, opts.mime)
    const ext = EXT_BY_MIME[mime] ?? extname(opts.name ?? '').toLowerCase() ?? ''
    const stem = safeName(opts.name ?? 'media').replace(/\.[A-Za-z0-9]{1,5}$/, '')
    const dir = this.dir(ws)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    } catch (err) {
      throw new Error(`could not create the media folder: ${err instanceof Error ? err.message : String(err)}`)
    }
    // A short content hash keeps two different files with the same name apart
    // and makes a re-post of the same media reuse one file.
    const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 10)
    const fileName = `${stem}-${sha}${ext}`
    const target = join(dir, fileName)
    let validated: string
    try {
      validated = this.deps.paths.validate(target)
    } catch (err) {
      throw new Error(`refused to write the media file: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!existsSync(validated)) {
      try {
        writeFileSync(validated, bytes, { mode: 0o600 })
      } catch (err) {
        throw new Error(`could not write the media file: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    log.debug('media saved', { workspace: ws, file: fileName, bytes: bytes.length, mime })
    return {
      id: `m_${sha}_${Date.now().toString(36)}`,
      kind: mediaKindForMime(mime),
      path: validated,
      // The file viewer opens by a path RELATIVE to the workspace root, so the
      // media carries both forms.
      relPath: `media/${fileName}`,
      mime,
      name: fileName,
      size: bytes.length,
      source: opts.source,
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.caption ? { caption: opts.caption } : {})
    }
  }
}

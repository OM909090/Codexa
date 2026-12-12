import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, relative } from 'node:path'
import { createLogger } from '@shared/logger'
import type { WorkspaceId } from '@shared/types'
import type { PathValidator } from '../security/PathValidator'
import { perUserSubdir } from '../agent/tools/workspaceRoots'
import { isMasterConversation } from '@shared/waMaster'

const log = createLogger('transfer')

/**
 * File materialization for cross-agent / cross-channel transfer.
 *
 * The problem this solves: "send this to X" arrived in a dozen shapes — an
 * absolute path, a bare filename the agent had just created, a `data:` URL, or
 * the *intent* to capture the screen or the browser page — and every consumer
 * (WhatsApp media, Telegram media, an agent relay) re-implemented its own
 * partial resolution. Anything it did not handle failed, which is why sending a
 * file "anywhere" was unreliable.
 *
 * {@link FileTransferService.materialize} collapses all of those into ONE
 * contract: whatever the source, you get back a real file on disk that has
 * cleared the {@link PathValidator} firewall, plus the metadata every sender
 * needs (`path`, `name`, `mime`, `size`, `kind`). Captures are written to a
 * shared transfers directory so ANY workspace can read them by absolute path —
 * that is what makes a screenshot taken in one workspace sendable from another.
 *
 * SECURITY: every returned path is `paths.validate()`d, so the firewall's rules
 * (granted roots, protected credential stores, sensitive filename patterns)
 * apply unchanged. A refusal surfaces as a thrown {@link TransferError} with the
 * firewall's reason, never a silent fallback.
 *
 * CROSS-WORKSPACE FILE-SHARING RULE (Item 5c): a file may only move between
 * scopes as a SCOPED COPY into the destination's own folder — never by handing
 * a raw path across scopes. A raw path names a file the destination has no
 * right to read (another chat's folder, the owner's private dir), and the
 * receiving side's jail refuses it. Captures already follow this rule (they
 * land in the shared transfers dir, a granted root, not a private folder);
 * relay files are scoped by `WhatsAppBridge.assignWorkerTask`
 * (`scopeRelayFiles` in `services/WhatsAppBridge.ts`): the bridge validates
 * each relay file, copies it into the destination chat's folder with
 * `scopeFileForChat`, and rewrites the instruction paths before the worker
 * turn starts. A file that fails validation fails the whole assignment; the
 * worker's jail remains the backstop for any raw path that still reaches it.
 *
 * WHERE CAPTURES LIVE: `~/.codexa/transfers`, deliberately NOT under
 * `~/.config/codexa` — the PathValidator blocks its own data directory as a
 * credential store (and `isProtected` is checked BEFORE granted roots, so even a
 * granted subdirectory of it is denied). `~/.codexa` is the same place the
 * per-workspace data roots already live.
 */

/** The transfer-relevant classification of a file (drives the send call). */
export type TransferKind = 'image' | 'video' | 'audio' | 'document'

export interface MaterializedFile {
  /** Absolute, firewall-validated path on disk. */
  path: string
  /** Base filename (what a recipient sees). */
  name: string
  mime: string
  /** Size in bytes. */
  size: number
  kind: TransferKind
  /** True when this file was CREATED by materialization (a live capture or a
   *  decoded data: URL) rather than an existing file the caller pointed at. */
  captured: boolean
}

/** A transfer that could not be prepared, with a reason fit to show the model. */
export class TransferError extends Error {}

export interface FileTransferDeps {
  /** The path firewall. Every resolved path must clear it. */
  paths: PathValidator
  /** Resolve a workspace's data root so a RELATIVE name (a file the agent just
   *  created) is found where the file tools actually wrote it. */
  resolveRoot?: (ws?: WorkspaceId) => string
  /** Capture the desktop screen → PNG data URL (null when unavailable). */
  captureScreen?: () => Promise<string | null>
  /** Override the transfers directory (tests). */
  transfersDir?: string
  /** Max capture files retained in the transfers dir before the oldest are pruned. */
  keepTransfers?: number
}

/** Source keywords that trigger a LIVE capture instead of a file lookup. */
const SCREEN_SOURCE_RE = /^(screen|screenshot|desktop)$/i

/** Extension → mime for the formats a transfer realistically carries. */
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.opus': 'audio/opus',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}

/** Best-effort mime from a filename (PURE). */
export function mimeForPath(name: string): string {
  return MIME_BY_EXT[extname(name).toLowerCase()] ?? 'application/octet-stream'
}

/** Classify a file for transfer from its mime (PURE). */
export function kindForMime(mime: string): TransferKind {
  const m = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('video/')) return 'video'
  if (m.startsWith('audio/')) return 'audio'
  return 'document'
}

/** Hard upper bound on decoded `data:` URL bytes to prevent OOM / disk exhaustion. */
export const MAX_DATA_URL_BYTES = 25 * 1024 * 1024
const SAFE_MIME_EXT_RE = /^[a-z0-9]{1,10}$/

/** Default extension for a captured/decoded mime (PURE). */
export function extForMime(mime: string): string {
  const m = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  for (const [ext, known] of Object.entries(MIME_BY_EXT)) if (known === m) return ext
  const sub = (m.split('/')[1]?.split('+')[0] ?? '').trim()
  return SAFE_MIME_EXT_RE.test(sub) ? `.${sub}` : '.bin'
}

/** Parse a `data:` URL into bytes + mime (PURE). Returns null when malformed or over cap. */
export function parseDataUrl(s: string, maxBytes = MAX_DATA_URL_BYTES): { bytes: Buffer; mime: string } | null {
  const m = /^data:([^;,]*)(?:;charset=[^;,]+)?(;base64)?,(.*)$/is.exec(s.trim())
  if (!m) return null
  const [, mime, isB64, payload] = m
  const rawPayload = payload ?? ''
  if (isB64) {
    const compact = rawPayload.replace(/\s+/g, '')
    const estimatedBytes = Math.ceil((compact.length * 3) / 4)
    if (estimatedBytes > maxBytes) return null
  } else if (rawPayload.length > maxBytes * 3) {
    return null
  }
  try {
    const bytes = isB64
      ? Buffer.from(rawPayload, 'base64')
      : Buffer.from(decodeURIComponent(rawPayload), 'utf8')
    if (bytes.length === 0 || bytes.length > maxBytes) return null
    return { bytes, mime: (mime || 'application/octet-stream').trim() }
  } catch (err) {
    // SILENT-OK: a malformed/undecodable payload IS the null result, and the
    // caller turns that into an actionable "that data: URL is malformed" message.
    void err
    return null
  }
}

export class FileTransferService {
  private readonly transfersDir: string
  private readonly keep: number

  constructor(private readonly deps: FileTransferDeps) {
    this.transfersDir = deps.transfersDir ?? join(homedir(), '.codexa', 'transfers')
    this.keep = Math.max(10, deps.keepTransfers ?? 200)
  }

  /** The directory captures are written to (granted + created on demand). */
  dir(): string {
    return this.transfersDir
  }

  /**
   * Turn ANY source into a real, firewall-validated file plus metadata.
   *
   * Accepted sources:
   *   • `screen` / `screenshot` / `desktop` → live desktop capture
   *   • `browser` / `page` / `tab`          → live embedded-browser capture
   *   • a `data:` URL                        → decoded to a file
   *   • `file:///abs/path` or an absolute path
   *   • a RELATIVE name (e.g. `chart.png`)   → resolved against the calling
   *     workspace's data root (and its per-user sub-folder for whatsapp), which
   *     is where the file tools write, so "the file I just made" works by name.
   *
   * Throws {@link TransferError} with an actionable message on failure.
   */
  async materialize(
    source: string,
    opts: { workspace?: WorkspaceId; conversationId?: string } = {}
  ): Promise<MaterializedFile> {
    const raw = (source ?? '').trim()
    if (!raw) throw new TransferError('No file source given — pass a path, a data: URL, or "screen".')

    if (SCREEN_SOURCE_RE.test(raw)) return this.capture()

    if (/^data:/i.test(raw)) {
      const parsed = parseDataUrl(raw)
      if (!parsed) throw new TransferError('That data: URL is malformed or empty, so there is nothing to send.')
      return this.writeCaptured(parsed.bytes, parsed.mime, `file${extForMime(parsed.mime)}`)
    }
    if (/^https?:/i.test(raw)) {
      // Remote URLs are passed through by the CHANNEL senders (Telegram/WhatsApp
      // fetch them server-side), so materializing them here would download bytes
      // nobody needs. Callers that require a local file must download it first.
      throw new TransferError(
        'An http(s) URL is not a local file. Send the URL directly with the channel tool, or download it to a file first.'
      )
    }

    const candidate = this.resolveLocal(raw, opts)
    let validated: string
    try {
      validated = this.deps.paths.validate(candidate)
    } catch (err) {
      throw new TransferError(`Refused: ${err instanceof Error ? err.message : String(err)}`)
    }
    let size: number
    try {
      const st = await stat(validated)
      if (!st.isFile()) throw new TransferError(`Not a file: ${validated}`)
      size = st.size
    } catch (err) {
      if (err instanceof TransferError) throw err
      throw new TransferError(
        `Could not read "${raw}" (looked at ${validated}). Check the path, or create the file first.`
      )
    }
    if (size === 0) throw new TransferError(`"${basename(validated)}" is empty (0 bytes), so there is nothing to send.`)
    const name = basename(validated) || 'file'
    const mime = mimeForPath(name)
    return { path: validated, name, mime, size, kind: kindForMime(mime), captured: false }
  }

  /** Read a materialized file back as a `data:` URL (for an inline preview or a
   *  vision attachment). Returns null when it is larger than `maxBytes`. */
  async toDataUrl(file: MaterializedFile, maxBytes = 4 * 1024 * 1024): Promise<string | null> {
    if (file.size > maxBytes) return null
    try {
      const bytes = await readFile(file.path)
      return `data:${file.mime};base64,${bytes.toString('base64')}`
    } catch (err) {
      log.debug('transfer preview read failed', err)
      return null
    }
  }

  /** Run a live screen capture through the configured provider. */
  private async capture(): Promise<MaterializedFile> {
    const cap = this.deps.captureScreen
    const what = 'the desktop screen'
    if (!cap) throw new TransferError(`Capturing ${what} is not available here.`)
    let dataUrl: string | null
    try {
      dataUrl = await cap()
    } catch (err) {
      throw new TransferError(`Capturing ${what} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (!dataUrl) throw new TransferError(`Could not capture ${what} (nothing to capture).`)
    const parsed = parseDataUrl(dataUrl)
    if (!parsed) throw new TransferError(`The ${what} capture returned unreadable image data.`)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    return this.writeCaptured(parsed.bytes, parsed.mime, `screen-${stamp}${extForMime(parsed.mime)}`)
  }

  /**
   * Persist captured/decoded bytes into the shared transfers directory so ANY
   * workspace can read them by absolute path, then validate + return metadata.
   */
  private async writeCaptured(bytes: Buffer, mime: string, name: string): Promise<MaterializedFile> {
    try {
      mkdirSync(this.transfersDir, { recursive: true })
    } catch (err) {
      throw new TransferError(`Could not create the transfers folder: ${err instanceof Error ? err.message : String(err)}`)
    }
    // A short unique prefix keeps two same-second captures from colliding.
    const safeName = `${randomUUID().slice(0, 8)}-${basename(name).replace(/[^a-zA-Z0-9._-]/g, '_')}`
    const target = join(this.transfersDir, safeName)
    let validated: string
    try {
      validated = this.deps.paths.validate(target)
    } catch (err) {
      throw new TransferError(`Refused: ${err instanceof Error ? err.message : String(err)}`)
    }
    try {
      writeFileSync(validated, bytes)
    } catch (err) {
      throw new TransferError(`Could not write the file to send: ${err instanceof Error ? err.message : String(err)}`)
    }
    this.prune()
    return {
      path: validated,
      name: basename(validated),
      mime,
      size: bytes.length,
      kind: kindForMime(mime),
      captured: true
    }
  }

  /**
   * Resolve a non-virtual, non-data source to a concrete candidate path. An
   * absolute path (or file:// URL) is used as-is; a RELATIVE name is probed
   * against the calling workspace's per-user folder and then its bare root —
   * the two places the file tools and document/whiteboard creation write — so
   * the first path that EXISTS wins. Falls back to the first candidate so the
   * caller reports a meaningful "not found" against a real location.
   */
  private resolveLocal(raw: string, opts: { workspace?: WorkspaceId; conversationId?: string }): string {
    let p = raw
    if (/^file:\/\//i.test(p)) {
      try {
        p = new URL(p).pathname
      } catch (err) {
        // SILENT-OK: a file:// URL we cannot parse falls back to a literal prefix
        // strip, which the firewall then validates like any other path.
        void err
        p = p.replace(/^file:\/\//i, '')
      }
    }
    if (isAbsolute(p)) {
      // WHATSAPP IS JAILED TO THE CONTACT'S OWN FOLDER.
      //
      // `~/.codexa/workspaces/whatsapp` is ONE granted root, so the firewall
      // alone does not separate one contact's files from another's: a path
      // naming a sibling contact's folder is inside a granted root and
      // passes validation. Two escapes had to be closed here —
      //
      //   • an ABSOLUTE path was returned as-is, so a contact could name
      //     `.../whatsapp/<other_jid>/file.pdf` outright;
      //   • a RELATIVE path was probed against the BARE ROOT as well as the
      //     contact's own folder, so `../<other_jid>/file.pdf` reached it too.
      //
      // Both now resolve inside the contact's folder, and anything that leaves
      // it is refused.
      const root = this.deps.resolveRoot?.(opts.workspace)
      const isWaMaster = opts.workspace === 'whatsapp' && isMasterConversation(opts.conversationId)
      const sub = perUserSubdir(opts.workspace, opts.conversationId)
      if (opts.workspace === 'whatsapp' && !isWaMaster && root) {
        const jailRoot = sub ? join(root, sub) : root
        const rel = relative(jailRoot, p)
        if (rel.startsWith('..') || isAbsolute(rel)) {
          throw new TransferError('Refused: path escapes the isolated WhatsApp contact folder.')
        }
        return p
      }
      return p
    }
    const root = this.deps.resolveRoot?.(opts.workspace)
    if (!root) return p
    const isWaMaster = opts.workspace === 'whatsapp' && isMasterConversation(opts.conversationId)
    const sub = perUserSubdir(opts.workspace, opts.conversationId)
    if (opts.workspace === 'whatsapp' && !isWaMaster && sub) {
      const jailRoot = join(root, sub)
      const candidate = join(jailRoot, p)
      const rel = relative(jailRoot, candidate)
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new TransferError('Refused: path escapes the isolated WhatsApp contact folder.')
      }
      return candidate
    }
    const candidates = sub ? [join(root, sub, p), join(root, p)] : [join(root, p)]
    for (const c of candidates) {
      try {
        if (existsSync(c)) return c
      } catch (err) {
        // SILENT-OK: a pure existence probe over candidate paths — "not here, try
        // the next one" is the complete meaning of a failure, and the loop is the
        // handler.
        void err
      }
    }
    return candidates[0] ?? p
  }

  /** Keep the transfers directory bounded (newest `keep` files). Best-effort. */
  private prune(): void {
    try {
      const entries = readdirSync(this.transfersDir)
      if (entries.length <= this.keep) return
      const withTime = entries
        .map((f) => {
          const full = join(this.transfersDir, f)
          try {
            return { full, at: statSync(full).mtimeMs }
          } catch (err) {
            // SILENT-OK: an entry that vanished mid-scan is simply not a prune
            // candidate; dropping it from the list IS the handling.
            void err
            return null
          }
        })
        .filter((e): e is { full: string; at: number } => e !== null)
        .sort((a, b) => b.at - a.at)
      for (const stale of withTime.slice(this.keep)) {
        try {
          unlinkSync(stale.full)
        } catch (err) {
          // SILENT-OK: housekeeping. A file we cannot remove (locked, already
          // gone) must never fail the transfer it was cleaning up after.
          void err
        }
      }
    } catch (err) {
      log.debug('transfers prune skipped', err)
    }
  }
}

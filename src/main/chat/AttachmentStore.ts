import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { createLogger } from '@shared/logger'
import type { SessionMessage } from '@shared/ipc'

const log = createLogger('attachment-store')

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg'
}
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml'
}

/** `data:<mime>;base64,<payload>` */
const DATA_URL_RE = /^data:([^;,]+);base64,(.*)$/s
/** A valid store ref is exactly `<64-hex-sha>.<ext>` — no path separators. */
const REF_RE = /^[a-f0-9]{64}\.[a-z0-9]+$/

/**
 * On-disk store for chat-message images so they survive persistence.
 *
 * WHY: message images used to ride inline (base64) inside the `messages.meta`
 * JSON, but that column is capped at 256 KiB and a single base64 image blows
 * past it — so the WHOLE meta blob (image + tool trail) was dropped on write and
 * the image vanished on reload. This store writes the decoded bytes to a
 * content-addressed file and returns a tiny ref; only the ref goes in meta (far
 * under the cap), and it's rehydrated back to a data URL on read. Content
 * addressing means the same image reused across turns is stored once.
 */
export class AttachmentStore {
  constructor(private readonly baseDir: string) {}

  /**
   * Offload a base64 data URL to disk. Returns a compact ref (`<sha>.<ext>`), or
   * null if the input isn't a storable data URL (caller then leaves it inline).
   */
  put(dataUrl: string): string | null {
    const m = typeof dataUrl === 'string' ? dataUrl.match(DATA_URL_RE) : null
    if (!m) return null
    const mime = m[1]!.toLowerCase()
    const b64 = m[2] ?? ''
    const ext = EXT_BY_MIME[mime] ?? 'bin'
    try {
      const bytes = Buffer.from(b64, 'base64')
      if (bytes.length === 0) return null
      const sha = createHash('sha256').update(bytes).digest('hex')
      const ref = `${sha}.${ext}`
      const file = path.join(this.baseDir, ref)
      if (!existsSync(file)) {
        mkdirSync(this.baseDir, { recursive: true })
        writeFileSync(file, bytes)
      }
      return ref
    } catch (err) {
      log.warn('could not store attachment', (err as Error).message)
      return null
    }
  }

  /** Resolve a ref back to a base64 data URL, or null if missing/invalid. */
  get(ref: string): string | null {
    if (typeof ref !== 'string' || !REF_RE.test(ref)) return null
    try {
      const file = path.join(this.baseDir, ref)
      if (!existsSync(file)) return null
      const ext = ref.slice(ref.lastIndexOf('.') + 1)
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream'
      const bytes = readFileSync(file)
      return `data:${mime};base64,${bytes.toString('base64')}`
    } catch (err) {
      log.warn('could not read attachment', ref, (err as Error).message)
      return null
    }
  }
}

/** Minimal seam so the pure helpers below are trivially unit-testable. */
export interface AttachmentPut {
  put(dataUrl: string): string | null
}
export interface AttachmentGet {
  get(ref: string): string | null
}

/**
 * Rewrite a message's `meta` JSON so inline base64 `images` become on-disk
 * `imageRefs` (keeping the meta blob small enough to survive the 256 KiB cap).
 * An image that can't be offloaded stays inline (rare — non-data-URL); a meta
 * with no images is returned unchanged. Pure + defensive: any parse error leaves
 * the original meta intact.
 */
export function offloadMessageImages(meta: string | undefined, store: AttachmentPut): string | undefined {
  if (!meta) return meta
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(meta) as Record<string, unknown>
  } catch {
    return meta
  }
  const imgs = parsed.images
  if (!Array.isArray(imgs) || imgs.length === 0) return meta
  const refs: string[] = []
  const inline: string[] = []
  for (const img of imgs) {
    if (typeof img !== 'string') continue
    const ref = store.put(img)
    if (ref) refs.push(ref)
    else inline.push(img)
  }
  if (refs.length === 0) return meta // nothing offloaded — leave as-is
  const existingRefs = Array.isArray(parsed.imageRefs) ? (parsed.imageRefs as unknown[]).filter((r): r is string => typeof r === 'string') : []
  parsed.imageRefs = [...existingRefs, ...refs]
  if (inline.length > 0) parsed.images = inline
  else delete parsed.images
  return JSON.stringify(parsed)
}

/**
 * Resolve a restored message's `imageRefs` back into `images` (base64 data URLs)
 * so the rest of the pipeline (renderer + resume-vision memory) sees `images`
 * exactly as before offloading. Missing/invalid refs are skipped. Pure.
 */
export function rehydrateMessageImages(msg: SessionMessage, store: AttachmentGet): SessionMessage {
  const refs = msg.imageRefs
  if (!refs || refs.length === 0) return msg
  const fromRefs = refs.map((r) => store.get(r)).filter((x): x is string => typeof x === 'string')
  if (fromRefs.length === 0) return msg
  return { ...msg, images: [...(msg.images ?? []), ...fromRefs] }
}

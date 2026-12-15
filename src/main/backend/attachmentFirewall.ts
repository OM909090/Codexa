import type { ChatAttachment } from '@shared/ipc'
// The limits now live in `shared/` so the COMPOSER can apply the same policy at
// staging time without importing a main-process module. Re-exported here because
// this module is the authoritative ENFORCER and existing callers/tests import them
// from it.
import {
  MAX_ATTACHMENTS,
  MAX_FILE_DATA_URL,
  MAX_IMAGE_DATA_URL,
  MAX_TEXT_CHARS,
  MAX_TOTAL_ATTACHMENT_BYTES
} from '@shared/attachmentLimits'
export { MAX_ATTACHMENTS, MAX_FILE_DATA_URL, MAX_IMAGE_DATA_URL, MAX_TEXT_CHARS, MAX_TOTAL_ATTACHMENT_BYTES }

/**
 * The IPC attachment firewall, extracted from the ipc composition root so it is
 * pure and unit-testable without a live Electron surface.
 *
 * Its job is a SHAPE + SIZE guard, not a semantic accept/reject decision:
 *   • bound the attachment COUNT (a compromised renderer can't flood the agent);
 *   • require a well-formed base64 `data:` URL and cap its size (no data-URL
 *     bombs) for image/file kinds;
 *   • clamp text length.
 * Anything that passes is handed to {@link prepareChatAttachments}, which makes
 * the real per-type decision (extract PDF text, route images, flag unsupported
 * media, …). Crucially this NO LONGER silently drops a `kind:'file'` attachment
 * (PDF/audio/binary) — the previous firewall had no file branch, so PDFs and
 * every non-image file vanished before validation. Oversized images are also no
 * longer dropped for a too-small cap: the provider gateway downscales/transcodes
 * every image up front, so we accept a generous size and let it normalize.
 */

/** Minimal view of the runtime security helper the firewall needs. */
export interface AttachmentSanitizer {
  sanitize(v: unknown): unknown
  clamp(s: string, n: number): string
}

/** Max base64 `data:` URL length for an IMAGE (~decoded 12 MiB; the provider
 *  gateway downscales anyway, so this only bounds the IPC payload). */
/** Max base64 `data:` URL length for a generic FILE (PDF/audio/binary). Kept in
 *  step with the gateway's decoded 12 MiB file cap plus base64 overhead. */
/** Max inlined text length (chars). */

const IMAGE_MIME = /^image\/(png|jpe?g|gif|webp|bmp|svg\+xml|avif)$/i
const IMAGE_DATA_URL = /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i
const ANY_BASE64_DATA_URL = /^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i

/** Decoded byte size of a base64 `data:` URL (what MAX_TOTAL_ATTACHMENT_BYTES is
 *  stated in — pre-encode bytes, the same measure the composer applies). */
function decodedBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
  return Math.floor((b64.replace(/\s/g, '').length * 3) / 4)
}

/**
 * Coerce an untrusted attachment array into a bounded, well-formed
 * `ChatAttachment[]`. Malformed entries are skipped individually so ONE bad
 * attachment never discards the valid ones in the same batch.
 *
 * The per-message TOTAL budget is enforced here too. The composer applies it at
 * staging time, but this is the authoritative enforcer: a renderer that skips the
 * composer could otherwise send twelve near-cap files in one message. Entries
 * that would push the running total past the budget are skipped (in order), so
 * the earlier attachments still go through.
 */
export function sanitizeAttachments(v: unknown, security: AttachmentSanitizer): ChatAttachment[] {
  if (!Array.isArray(v)) return []
  const out: ChatAttachment[] = []
  let total = 0
  const fits = (bytes: number): boolean => {
    if (total + bytes > MAX_TOTAL_ATTACHMENT_BYTES) return false
    total += bytes
    return true
  }
  for (const raw of v.slice(0, MAX_ATTACHMENTS)) {
    if (typeof raw !== 'object' || raw === null) continue
    // Read fields DIRECTLY — never deep-sanitize the entry. The runtime
    // sanitizer truncates strings at 1 MiB (InputSanitizer.MAX_STRING_LENGTH),
    // which sliced any image over ~768 KB in half mid-base64 before this
    // firewall's own 16 MiB cap ever applied — corrupt image at send time.
    // We only read known scalar keys and build fresh output objects below, so
    // there is no merge surface for prototype pollution; name/mime are clamped
    // and dataUrl/text are shape+size validated per kind underneath.
    const a = raw as Record<string, unknown>
    const name = typeof a.name === 'string' ? security.clamp(a.name, 256) : 'attachment'
    const mime = typeof a.mime === 'string' ? security.clamp(a.mime, 128) : ''

    if (a.kind === 'image') {
      const dataUrl = typeof a.dataUrl === 'string' ? a.dataUrl : ''
      if (!IMAGE_DATA_URL.test(dataUrl) || dataUrl.length > MAX_IMAGE_DATA_URL) continue
      if (mime && !IMAGE_MIME.test(mime)) continue
      if (!fits(decodedBytes(dataUrl))) continue
      out.push({ name, mime: mime || 'image/png', kind: 'image', dataUrl })
      continue
    }

    if (a.kind === 'text') {
      const text = typeof a.text === 'string' ? security.clamp(a.text, MAX_TEXT_CHARS) : ''
      if (!text) continue
      if (!fits(Buffer.byteLength(text, 'utf8'))) continue
      out.push({ name, mime: mime || 'text/plain', kind: 'text', text })
      continue
    }

    if (a.kind === 'file') {
      const dataUrl = typeof a.dataUrl === 'string' ? a.dataUrl : ''
      // Shape + size only. The gateway decodes, verifies magic bytes, extracts
      // PDF text, routes images, and flags unsupported media with a clear error.
      if (!ANY_BASE64_DATA_URL.test(dataUrl) || dataUrl.length > MAX_FILE_DATA_URL) continue
      if (!fits(decodedBytes(dataUrl))) continue
      out.push({ name, mime: mime || 'application/octet-stream', kind: 'file', dataUrl })
      continue
    }
  }
  return out
}

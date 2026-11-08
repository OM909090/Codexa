/**
 * Pure WhatsApp media-pipeline rules.
 *
 * This module owns the constants, MIME guessing, forwarding policy and
 * still-frame extraction used by the bridge and the workspace UI:
 *   • no Electron / service instance / shared DB access
 *   • no side effects other than the explicit ffmpeg child process
 * so it remains unit-testable and auditable in isolation.
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import type { WhatsAppMediaKind } from '@shared/types'

/** Cap on an inbound image/doc we download + forward to the model. */
export const MAX_INBOUND_MEDIA_BYTES = 16 * 1024 * 1024
/** Cap on media downloaded for INLINE VIEWING in the workspace (as a data URL).
 *  Larger than the model cap — the owner explicitly asked to see it — but still
 *  bounded so a huge video can't be base64'd into the renderer. */
export const MAX_VIEW_MEDIA_BYTES = 48 * 1024 * 1024
/** Cap on an inbound voice note / audio clip we download + transcribe. */
export const MAX_INBOUND_AUDIO_BYTES = 25 * 1024 * 1024
/** Max age of messages swept for background auto-downloading media (7 days). */
export const MAX_SWEEP_MEDIA_AGE_MS = 7 * 24 * 60 * 60_000
/** Max consecutive media download failures in one chat before stopping sweep on it. */
export const MAX_SWEEP_CONSECUTIVE_FAILURES = 2
/** Bytes of a media file hashed into its `ukg_assets.content_hash`.
 *
 * `ukg_assets.content_hash` is `NOT NULL`, and an asset row is only useful for
 * dedup/lookup if the hash identifies the CONTENT — so it must be computed from
 * bytes. A large video hashed whole would be slow for no benefit, so a head
 * sample is hashed instead (the same trade `MultimodalExtractor.hashBytes`
 * makes). Mirrored here rather than imported so the bridge does not take a
 * dependency on the extraction pipeline for one hash.
 */
export const ASSET_HASH_SAMPLE_BYTES = 1024 * 1024

/** Normalize the bridge's `media_type` string into our display kind. */
export function mapMediaKind(mediaType: string): WhatsAppMediaKind | undefined {
  switch ((mediaType || '').toLowerCase()) {
    case 'image':
      return 'image'
    case 'video':
    case 'gif':
      return 'video'
    case 'audio':
    case 'ptt':
    case 'voice':
      return 'audio'
    case 'document':
      return 'document'
    case 'sticker':
      return 'sticker'
    default:
      return undefined
  }
}

/** "a photo", "a voice note", "a GIF", … for a bridge media type. */
export function mediaArticle(kind: string): string {
  switch (kind) {
    case 'image':
      return 'a photo'
    case 'audio':
    case 'ptt':
      return 'a voice note'
    case 'gif':
      return 'a GIF'
    case 'sticker':
      return 'a sticker'
    case 'video':
      return 'a video'
    case 'document':
      return 'a document'
    default:
      return `a ${kind}`
  }
}

/**
 * One still frame (PNG) of a video, GIF or (animated) sticker, via ffmpeg, so a
 * vision model can SEE what was sent. Null when ffmpeg is missing or fails —
 * callers then fall back to describing the attachment.
 */
export function extractStillFrame(input: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const out = `${input}.still.png`
    execFile(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', input, '-frames:v', '1', '-vf', 'scale=min(1024\\,iw):-2', out],
      { timeout: 20_000 },
      (err) => {
        if (err) {
          resolve(null)
          return
        }
        readFile(out).then(
          (b) => resolve(b.length > 0 ? b : null),
          () => resolve(null)
        )
      }
    )
  })
}

const FORWARDABLE_DOC_MIME =
  /^(application\/pdf|text\/|application\/(json|xml|javascript|typescript|x-yaml|yaml|x-sh)|application\/[a-z0-9.+-]*\+(json|xml))/i

/** Whether a document should be forwarded to the model (PDF/text-like only). */
export function isForwardableWhatsAppDoc(mime: string, name: string): boolean {
  const m = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (m) return FORWARDABLE_DOC_MIME.test(m)
  return /\.(pdf|txt|md|csv|json|xml|ya?ml|log|tsv)$/i.test(name || '')
}

/** Guess a mime type for VIEWING a downloaded attachment — covers image, video,
 *  audio and common document types, falling back to the media kind. */
export function guessMediaMime(fileName: string, kind?: WhatsAppMediaKind): string {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase()
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    '3gp': 'video/3gpp',
    mkv: 'video/x-matroska',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    amr: 'audio/amr',
    pdf: 'application/pdf',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip'
  }
  if (map[ext]) return map[ext]
  switch (kind) {
    case 'image':
      return 'image/jpeg'
    case 'video':
      return 'video/mp4'
    case 'audio':
      return 'audio/ogg'
    case 'sticker':
      return 'image/webp'
    default:
      return 'application/octet-stream'
  }
}

/** Coarse media kind from a mime type (for a row we couldn't look up). */
export function kindFromMime(mime: string): WhatsAppMediaKind {
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return 'document'
}

/** Guess a mime type from a filename (defaulting sensibly for images/docs). */
export function guessMime(fileName: string, isImage: boolean): string {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase()
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json'
  }
  return map[ext] ?? (isImage ? 'image/jpeg' : 'application/octet-stream')
}

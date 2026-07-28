import { sniffImageType } from '../provider/image'
import { swallow } from '@shared/swallow'

/**
 * Image support for the document-creation pipeline. Markdown `![alt](src)` used
 * to render as a broken LINK (PDF) or literal text (DOCX) — so a report the
 * agent built with a chart/screenshot it downloaded lost the image. These pure
 * helpers let DocumentService resolve an image src to an inline data: URL, and
 * let the PDF (via <img>) and DOCX (via ImageRun) renderers embed the ACTUAL
 * bytes. Kept dependency-light + pure so they stay unit-testable.
 */

/** Matches a Markdown image `![alt](src)` (src has no spaces/closing paren). */
export const IMAGE_MD_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g

/** Max bytes for one embedded image (bounds the doc size + memory). */
export const MAX_EMBED_IMAGE_BYTES = 10 * 1024 * 1024

/** Parse a base64 `data:image/...;base64,...` URL → { mime, buf }, or null.
 *  The mime is re-derived from the magic bytes, never trusted from the header. */
export function parseImageDataUrl(url: string): { mime: string; buf: Buffer } | null {
  const m = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/i.exec(url.trim())
  if (!m) return null
  try {
    const buf = Buffer.from(m[1]!, 'base64')
    if (buf.length === 0) return null
    const sniffed = sniffImageType(buf)
    if (!sniffed) return null
    return { mime: sniffed, buf }
  } catch {
    return null
  }
}

/** The docx ImageRun `type` for a mime (docx v9 supports png/jpg/gif/bmp).
 *  Returns null for formats docx can't embed (e.g. webp) → caller skips it. */
export function docxImageType(mime: string): 'png' | 'jpg' | 'gif' | 'bmp' | null {
  switch (mime) {
    case 'image/png': return 'png'
    case 'image/jpeg': return 'jpg'
    case 'image/gif': return 'gif'
    case 'image/bmp': return 'bmp'
    default: return null
  }
}

/** Best-effort intrinsic pixel dimensions from raw image bytes (PNG/GIF/BMP/
 *  JPEG). Returns null when it can't be determined (caller uses a default). */
export function imageDimensions(buf: Buffer, mime: string): { width: number; height: number } | null {
  try {
    if (mime === 'image/png' && buf.length >= 24) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    }
    if (mime === 'image/gif' && buf.length >= 10) {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    }
    if (mime === 'image/bmp' && buf.length >= 26) {
      return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) }
    }
    if (mime === 'image/jpeg') return jpegSize(buf)
  } catch (err) {
    // A malformed/truncated header yields null, which the caller renders as "no
    // dimensions" — indistinguishable from an image format we simply don't parse.
    swallow(err, 'documents.image_header_unreadable', { mime })
  }
  return null
}

/** Scan JPEG segments for a Start-Of-Frame marker carrying the dimensions. */
function jpegSize(buf: Buffer): { width: number; height: number } | null {
  let off = 2 // skip the FFD8 SOI marker
  while (off + 9 < buf.length) {
    if (buf[off] !== 0xff) {
      off++
      continue
    }
    const marker = buf[off + 1]!
    // SOF0..SOF15 carry the frame size; skip DHT(C4), JPG(C8), DAC(CC), RSTn.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) }
    }
    const len = buf.readUInt16BE(off + 2)
    if (len < 2) return null
    off += 2 + len
  }
  return null
}

/** Scale dimensions to fit a max width, preserving aspect ratio. */
export function fitWidth(dim: { width: number; height: number }, maxW: number): { width: number; height: number } {
  if (dim.width <= 0 || dim.height <= 0) return { width: maxW, height: Math.round(maxW * 0.75) }
  if (dim.width <= maxW) return dim
  const scale = maxW / dim.width
  return { width: maxW, height: Math.max(1, Math.round(dim.height * scale)) }
}

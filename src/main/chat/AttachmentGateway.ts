import { PDFParse } from 'pdf-parse'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { extname, join } from 'node:path'
import type { ChatAttachment } from '@shared/ipc'
import { dataSubdir } from '../core/paths'

const MAX_FILE_BYTES = 12 * 1024 * 1024
const MAX_EXTRACTED_TEXT_CHARS = 200_000
const MAX_TOTAL_EXTRACTED_TEXT_CHARS = 300_000
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

export class AttachmentInputError extends Error {
  readonly code = 'attachment.invalid'

  constructor(message: string) {
    super(message)
    this.name = 'AttachmentInputError'
  }
}

export interface PreparedChatAttachments {
  images: string[]
  textFiles: Array<{ name: string; text: string }>
  /**
   * Absolute on-disk paths of the uploaded IMAGES, in the same order as
   * {@link images}.
   *
   * WHY: an uploaded image used to reach the model ONLY as inline vision content,
   * so the agent could SEE the picture but had no file to act on — it could not
   * hand it to `video_import`, re-read it, crop it, or pass it to any tool that
   * takes a path, and asking it for "the path of the image I just sent" was
   * unanswerable. Every upload is now also written to the uploads directory and its
   * path surfaced alongside the image.
   */
  imagePaths: string[]
}

/** Where uploaded images are persisted so the agent has a real path to work with. */
export const uploadsDir = (): string => dataSubdir('uploads')

/**
 * Persist one uploaded image and return its absolute path (null on failure —
 * an upload must never fail the turn just because the copy could not be written;
 * the inline vision content still reaches the model).
 */
function saveUploadedImage(dataUrl: string, name: string): string | null {
  try {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl ?? '')
    if (!m) return null
    const bytes = Buffer.from(m[2] ?? '', 'base64')
    if (bytes.length === 0) return null
    const dir = uploadsDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Content-addressed, so re-sending the same image reuses one file, with the
    // original name preserved for readability.
    const sha = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    const ext = (extname(name || '') || `.${(m[1] ?? 'image/png').split('/')[1] || 'png'}`).toLowerCase()
    const safe = (name || 'image').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60).replace(/\.[^.]*$/, '')
    const file = join(dir, `${safe || 'image'}-${sha}${ext}`)
    if (!existsSync(file)) writeFileSync(file, bytes, { mode: 0o600 })
    return file
  } catch {
    return null
  }
}

const normalizedMime = (mime: string): string => mime.trim().toLowerCase().split(';', 1)[0] ?? ''

const decodeFileDataUrl = (attachment: ChatAttachment): Buffer => {
  const dataUrl = attachment.dataUrl ?? ''
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl)
  if (!match) {
    throw new AttachmentInputError(`File attachment "${attachment.name}" has invalid encoded data.`)
  }

  const declaredMime = normalizedMime(attachment.mime)
  const encodedMime = normalizedMime(match[1] ?? '')
  if (!declaredMime || declaredMime !== encodedMime) {
    throw new AttachmentInputError(
      `File attachment "${attachment.name}" has mismatched MIME types (${declaredMime || 'missing'} vs ${encodedMime || 'missing'}).`
    )
  }

  const base64 = match[2] ?? ''
  if (!base64 || base64.length % 4 !== 0 || !BASE64.test(base64)) {
    throw new AttachmentInputError(`File attachment "${attachment.name}" has invalid base64 content.`)
  }

  const bytes = Buffer.from(base64, 'base64')
  if (bytes.toString('base64') !== base64) {
    throw new AttachmentInputError(`File attachment "${attachment.name}" has invalid base64 content.`)
  }
  if (bytes.byteLength > MAX_FILE_BYTES) {
    throw new AttachmentInputError(
      `File attachment "${attachment.name}" is too large (${bytes.byteLength} bytes; maximum ${MAX_FILE_BYTES}).`
    )
  }
  return bytes
}

const extractPdfText = async (attachment: ChatAttachment): Promise<string> => {
  const bytes = decodeFileDataUrl(attachment)
  if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new AttachmentInputError(`File attachment "${attachment.name}" is not a valid PDF.`)
  }

  const parser = new PDFParse({ data: bytes })
  try {
    const result = await parser.getText()
    const text = result.text.replace(/\u0000/g, '').trim()
    if (!text) {
      throw new AttachmentInputError(
        `PDF attachment "${attachment.name}" contains no extractable text. It may be scanned or image-only.`
      )
    }
    if (text.length <= MAX_EXTRACTED_TEXT_CHARS) return text
    return `${text.slice(0, MAX_EXTRACTED_TEXT_CHARS)}\n… [PDF text truncated]`
  } catch (error) {
    if (error instanceof AttachmentInputError) throw error
    throw new AttachmentInputError(
      `PDF attachment "${attachment.name}" could not be read. It may be malformed or password-protected.`
    )
  } finally {
    await parser.destroy().catch(() => undefined)
  }
}

/** MIME types we can safely inline as UTF-8 text (documents, code, config). */
const isTextLikeMime = (mime: string): boolean =>
  mime.startsWith('text/') ||
  mime === 'application/json' ||
  mime === 'application/xml' ||
  mime === 'application/javascript' ||
  mime === 'application/typescript' ||
  mime === 'application/x-yaml' ||
  mime === 'application/yaml' ||
  mime === 'application/x-sh' ||
  /\+(json|xml)$/.test(mime)

/** Decode a validated text/code file data URL into inlinable UTF-8 text. */
const decodeFileText = (attachment: ChatAttachment): string => {
  const bytes = decodeFileDataUrl(attachment)
  const text = bytes.toString('utf8').replace(/\u0000/g, '').trim()
  if (!text) {
    throw new AttachmentInputError(`File attachment "${attachment.name}" contains no readable text.`)
  }
  if (text.length <= MAX_EXTRACTED_TEXT_CHARS) return text
  return `${text.slice(0, MAX_EXTRACTED_TEXT_CHARS)}\n… [file text truncated]`
}

/**
 * Validate and classify every attachment before a session or provider request is
 * started.
 *
 * Supported end to end: images (any count — PNG/JPEG/WebP/GIF/BMP, incl. images
 * sent "as a file" and stickers), plain text, and documents that can be turned
 * into text the model can read (PDF → extracted text; JSON/XML/code/config →
 * inlined). Everything is decoded + size/shape-verified here so only
 * provider-safe payloads move on.
 *
 * Media with no portable provider content block (audio, video, archives, other
 * binaries) is not silently dropped or serialized into garbage — it is FLAGGED.
 * Every offending attachment is collected and the whole turn is rejected with a
 * single clear message (zero session/provider side effects, since this runs
 * before any mutation), so the user knows exactly what to remove or convert.
 */
export const prepareChatAttachments = async (
  attachments: readonly ChatAttachment[]
): Promise<PreparedChatAttachments> => {
  const images: string[] = []
  const imagePaths: string[] = []
  const textFiles: Array<{ name: string; text: string }> = []
  const problems: string[] = []
  let totalExtractedChars = 0

  const pushBoundedText = (name: string, rawText: string): void => {
    const remaining = Math.max(0, MAX_TOTAL_EXTRACTED_TEXT_CHARS - totalExtractedChars)
    if (rawText.length <= remaining) {
      totalExtractedChars += rawText.length
      textFiles.push({ name, text: rawText })
      return
    }
    const omitted = rawText.length - remaining
    const clipped =
      remaining > 0
        ? `${rawText.slice(0, remaining)}\n… [aggregate attachment text cap reached; ${omitted.toLocaleString('en-US')} chars omitted]`
        : `… [aggregate attachment text cap reached; ${omitted.toLocaleString('en-US')} chars omitted]`
    totalExtractedChars = MAX_TOTAL_EXTRACTED_TEXT_CHARS
    textFiles.push({ name, text: clipped })
  }

  for (const attachment of attachments) {
    try {
      if (attachment.kind === 'image') {
        if (!attachment.dataUrl) {
          throw new AttachmentInputError(`Image attachment "${attachment.name}" has no readable data.`)
        }
        images.push(attachment.dataUrl)
        // Also persist it so the agent has a real path, not just the pixels.
        const saved = saveUploadedImage(attachment.dataUrl, attachment.name)
        if (saved) imagePaths.push(saved)
        continue
      }

      if (attachment.kind === 'text') {
        if (typeof attachment.text !== 'string' || attachment.text.length === 0) {
          throw new AttachmentInputError(`Text attachment "${attachment.name}" has no readable content.`)
        }
        const bounded =
          attachment.text.length <= MAX_EXTRACTED_TEXT_CHARS
            ? attachment.text
            : `${attachment.text.slice(0, MAX_EXTRACTED_TEXT_CHARS)}\n… [text attachment truncated; ${(attachment.text.length - MAX_EXTRACTED_TEXT_CHARS).toLocaleString('en-US')} chars omitted]`
        pushBoundedText(attachment.name, bounded)
        continue
      }

      if (attachment.kind === 'file') {
        const mime = normalizedMime(attachment.mime)
        // PDF → extract text locally (no provider-specific file block needed).
        if (mime === 'application/pdf') {
          pushBoundedText(attachment.name, await extractPdfText(attachment))
          continue
        }
        // An image sent AS A FILE (a dragged .png, a webp sticker) → validate,
        // then route into the vision channel where the provider gateway sniffs,
        // normalizes, and transcodes it exactly like any pasted image.
        if (mime.startsWith('image/')) {
          decodeFileDataUrl(attachment) // validates base64 + size + mime match
          images.push(attachment.dataUrl ?? '')
          const savedFile = saveUploadedImage(attachment.dataUrl ?? '', attachment.name)
          if (savedFile) imagePaths.push(savedFile)
          continue
        }
        // A text/code/config document → inline its decoded text.
        if (isTextLikeMime(mime)) {
          pushBoundedText(attachment.name, decodeFileText(attachment))
          continue
        }
        // Audio / video / archives / unknown binary — no portable provider
        // content block, so flag rather than earn a guaranteed provider reject.
        throw new AttachmentInputError(
          `"${attachment.name}" (${attachment.mime || 'unknown type'}) can\u2019t be sent to this model`
        )
      }

      throw new AttachmentInputError(
        `Unsupported attachment type for "${attachment.name}" (${attachment.mime || 'unknown MIME type'}).`
      )
    } catch (err) {
      // Collect every attachment-level failure so the message can name ALL
      // offenders at once; a genuinely unexpected error still propagates.
      if (err instanceof AttachmentInputError) {
        problems.push(err.message)
        continue
      }
      throw err
    }
  }

  if (problems.length > 0) {
    throw new AttachmentInputError(
      problems.length === 1
        ? (problems[0] ?? 'Attachment could not be sent.')
        : `Some attachments couldn\u2019t be sent:\n• ${problems.join('\n• ')}`
    )
  }

  return { images, textFiles, imagePaths }
}

import { PDFParse } from 'pdf-parse'
import type { ChatAttachment } from '@shared/ipc'

const MAX_FILE_BYTES = 12 * 1024 * 1024
const MAX_EXTRACTED_TEXT_CHARS = 200_000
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
  const textFiles: Array<{ name: string; text: string }> = []
  const problems: string[] = []

  for (const attachment of attachments) {
    try {
      if (attachment.kind === 'image') {
        if (!attachment.dataUrl) {
          throw new AttachmentInputError(`Image attachment "${attachment.name}" has no readable data.`)
        }
        images.push(attachment.dataUrl)
        continue
      }

      if (attachment.kind === 'text') {
        if (typeof attachment.text !== 'string' || attachment.text.length === 0) {
          throw new AttachmentInputError(`Text attachment "${attachment.name}" has no readable content.`)
        }
        textFiles.push({ name: attachment.name, text: attachment.text })
        continue
      }

      if (attachment.kind === 'file') {
        const mime = normalizedMime(attachment.mime)
        // PDF → extract text locally (no provider-specific file block needed).
        if (mime === 'application/pdf') {
          textFiles.push({ name: attachment.name, text: await extractPdfText(attachment) })
          continue
        }
        // An image sent AS A FILE (a dragged .png, a webp sticker) → validate,
        // then route into the vision channel where the provider gateway sniffs,
        // normalizes, and transcodes it exactly like any pasted image.
        if (mime.startsWith('image/')) {
          decodeFileDataUrl(attachment) // validates base64 + size + mime match
          images.push(attachment.dataUrl ?? '')
          continue
        }
        // A text/code/config document → inline its decoded text.
        if (isTextLikeMime(mime)) {
          textFiles.push({ name: attachment.name, text: decodeFileText(attachment) })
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

  return { images, textFiles }
}

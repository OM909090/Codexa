import { createHash } from 'node:crypto'
import { createLogger } from '@shared/logger'
import type { ChatAttachment } from '@shared/ipc'
import type { IIngestionCoordinator } from './IngestionCoordinator'

const log = createLogger('knowledge:multimodal')

/**
 * MULTIMODAL ASSET PIPELINE — shared helpers (§9).
 *
 * Every eligible media/document/URL asset gets a durable asset record
 * (ukg_assets) + a knowledge-graph reference. Binaries stay in the secure
 * file layer; graph rows reference assets by id, never inline them.
 *
 * Three hook points share this module (one pipeline, §8 shared requirement):
 *   • ChatService attachments (E4/E8) — after prepareChatAttachments
 *   • WhatsAppBridge.fetchMedia (E1) — path/size/mime/JID known
 *   • TelegramBridge.downloadInbound (E2) — name/mime/dataUrl known
 *
 * Extraction-status contract (§9.1, §9.7):
 *   • registration NEVER fails the turn (all errors swallowed, logged)
 *   • failed extraction leaves the source intact + records the failure
 *   • secrets are never embedded (content hashes only, no raw bytes in rows)
 *   • scope checks apply before asset access (contact/group isolation)
 */

/** Cap on base64 bytes hashed per asset (bounds CPU on huge videos). */
const HASH_SAMPLE_BYTES = 256 * 1024

export interface AssetRegistration {
  /** Stable id (caller-provided when a natural key exists, else generated). */
  assetId?: string
  filename?: string
  mime?: string
  sizeBytes?: number
  /** Content hash (sha256, possibly of a head sample for huge files). */
  contentHash?: string
  /** Secure file-layer reference (path, NOT inlined bytes). */
  storageRef?: string
  workspace?: string
  sessionId?: string
  contactId?: string
  groupId?: string
  /** Source message/event id for provenance linkage. */
  sourceId?: string
  /** Short text surrogate: OCR text, caption, or transcript excerpt. */
  caption?: string
}

export interface IMultimodalExtractor {
  registerAsset(reg: AssetRegistration): string | null
  registerChatAttachment(
    att: ChatAttachment,
    scope: { workspace: string; sessionId?: string; contactId?: string; groupId?: string; sourceId?: string }
  ): string | null
}

/**
 * Hash bytes for dedup (samples the head for huge payloads — the hash is a
 * dedup key, not a checksum; full bytes stay in the file layer).
 */
export function hashBytes(data: Buffer | string): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  const sample = buf.length > HASH_SAMPLE_BYTES ? buf.subarray(0, HASH_SAMPLE_BYTES) : buf
  return createHash('sha256').update(sample).digest('hex')
}

/** Decode the payload of a `data:<mime>;base64,…` URL (null when malformed). */
export function decodeDataUrl(dataUrl: string | undefined): Buffer | null {
  if (!dataUrl || typeof dataUrl !== 'string') return null
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  try {
    return Buffer.from(dataUrl.slice(comma + 1), 'base64')
  } catch {
    return null
  }
}

/** Guess a MIME class for extraction routing (image/audio/video/document/url). */
export function mediaClass(mime: string | undefined, filename?: string): 'image' | 'audio' | 'video' | 'document' | 'url' | 'other' {
  const m = (mime ?? '').toLowerCase()
  if (m.startsWith('image/')) return 'image'
  if (m.startsWith('audio/')) return 'audio'
  if (m.startsWith('video/')) return 'video'
  if (m.includes('pdf') || m.startsWith('text/') || /\.(pdf|docx?|txt|md|csv|json)$/i.test(filename ?? '')) return 'document'
  if (m.startsWith('text/uri-list') || /^https?:\/\//i.test(filename ?? '')) return 'url'
  return 'other'
}

export class MultimodalExtractor implements IMultimodalExtractor {
  constructor(private readonly ingestion: IIngestionCoordinator | null) {}

  /**
   * Register one asset (idempotent by assetId). Returns the asset id, or
   * null when ingestion is unavailable. Never throws.
   */
  registerAsset(reg: AssetRegistration): string | null {
    if (!this.ingestion) return null
    try {
      return this.ingestion.registerAsset({
        ...(reg.assetId ? { assetId: reg.assetId } : {}),
        ...(reg.filename ? { filename: reg.filename } : {}),
        ...(reg.mime ? { mime: reg.mime } : {}),
        ...(typeof reg.sizeBytes === 'number' ? { sizeBytes: reg.sizeBytes } : {}),
        ...(reg.contentHash ? { contentHash: reg.contentHash } : {}),
        ...(reg.storageRef ? { storageRef: reg.storageRef } : {}),
        ...(reg.sourceId ? { sourceId: reg.sourceId } : {}),
        ...(reg.workspace ? { workspace: reg.workspace } : {}),
        ...(reg.sessionId ? { sessionId: reg.sessionId } : {}),
        ...(reg.contactId ? { contactId: reg.contactId } : {}),
        ...(reg.groupId ? { groupId: reg.groupId } : {}),
        capturedAt: Date.now(),
        // No extractor consumes this asset — multimodal extraction is
        // registration-only. Report as 'unsupported', never as a pending item.
        extractionStatus: 'unsupported',
        embeddingStatus: 'pending',
        ...(reg.caption ? { caption: reg.caption.slice(0, 500) } : {}),
      })
    } catch (err) {
      log.warn('registerAsset failed:', err)
      return null
    }
  }

  /**
   * Register a ChatAttachment (E4/E8 path). Hashes the dataUrl payload for
   * dedup; stores the storage path when the attachment was saved to disk
   * (imagePaths), never the raw bytes.
   */
  registerChatAttachment(
    att: ChatAttachment,
    scope: { workspace: string; sessionId?: string; contactId?: string; groupId?: string; sourceId?: string; storageRef?: string }
  ): string | null {
    let contentHash: string | undefined
    let sizeBytes: number | undefined
    try {
      if (att.dataUrl) {
        const buf = decodeDataUrl(att.dataUrl)
        if (buf) {
          contentHash = hashBytes(buf)
          sizeBytes = buf.length
        }
      } else if (att.text) {
        contentHash = hashBytes(att.text)
        sizeBytes = Buffer.byteLength(att.text, 'utf8')
      }
    } catch {
      // Hashing must never break the turn.
    }
    // Stable id: same content + same scope ⇒ same asset (dedup across replays).
    const resolvedHash = contentHash ?? hashBytes(att.name || att.mime || 'attachment')
    const assetId = `asset:${scope.workspace}:${resolvedHash.slice(0, 32)}`
    const storageRef = scope.storageRef || `inline:${resolvedHash}`
    return this.registerAsset({
      assetId,
      filename: att.name,
      mime: att.mime,
      ...(typeof sizeBytes === 'number' ? { sizeBytes } : {}),
      contentHash: resolvedHash,
      storageRef,
      workspace: scope.workspace,
      ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
      ...(scope.contactId ? { contactId: scope.contactId } : {}),
      ...(scope.groupId ? { groupId: scope.groupId } : {}),
      ...(scope.sourceId ? { sourceId: scope.sourceId } : {}),
      ...(att.kind === 'text' && att.text ? { caption: att.text.slice(0, 500) } : {}),
    })
  }
}

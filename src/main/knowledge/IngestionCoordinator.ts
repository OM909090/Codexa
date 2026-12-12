import { randomUUID, createHash } from 'node:crypto'
import type { WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'
import type { DatabaseService } from '../core/DatabaseService'
import { UnifiedSourceRepository, type SourceEventDraft } from '../db/repositories/UnifiedSourceRepository'
import { report } from '../core/ErrorReporter'

const log = createLogger('knowledge:ingestion')

/**
 * INGESTION COORDINATOR — shared ingestion lifecycle for all 14 entry points.
 *
 * Every channel (WhatsApp, Telegram, Desktop UI, Voice, Browser, CUA,
 * WebSearch, Files, MCP, Marketplace, Scheduler, Phone, Narration, Transfers)
 * calls `ingest()` to archive a source event durably BEFORE any downstream
 * extraction, indexing, or embedding work begins.
 *
 * Contract:
 *   1. Archive first   — complete original content, NO truncation.
 *   2. Never block UI  — all heavy work happens off the hot path.
 *   3. Fail-safe       — any error here is logged and reported; it never
 *                        throws to the caller.
 *
 * Downstream work (KG extraction, embeddings) is owned by KnowledgeExtractor
 * and EmbeddingService on their own scheduled passes — there is no separate
 * "ingest queue". An earlier draft enqueued a `ukg_ingest_queue` row per
 * archive and a 10s drain flipped it straight to `done` without doing any
 * work; nothing ever read those rows, so the queue was pure overhead on every
 * archived message. The table is left in place (additive schema; inert) but
 * nothing writes to it.
 */

export interface IngestEvent {
  /** Upstream message/event id (used for idempotency). */
  eventId?: string
  /** Which workspace produced this event: assistant | code | telegram | whatsapp. */
  workspace: WorkspaceId | string
  sessionId?: string
  conversationId?: string
  /** Channel: desktop | telegram | whatsapp | voice | browser | cua | websearch |
   *  file | mcp | marketplace | scheduler | phone | narration | transfer */
  sourceChannel: string
  /** user_message | assistant_response | tool_call | tool_result | system */
  sourceType: string
  speakerId?: string
  speakerType?: string
  speakerName?: string
  /** WhatsApp contact JID (stable, not display name). */
  contactId?: string
  /** WhatsApp group JID. */
  groupId?: string
  parentMessageId?: string
  replyToMessageId?: string
  timestamp?: number
  sequenceNumber?: number
  contentFormat?: string
  /** Complete original content — NEVER truncated at this layer. */
  content: string
  contentRef?: string
  attachmentIds?: string[]
}

export interface IngestAsset {
  assetId?: string
  filename?: string
  mime?: string
  sizeBytes?: number
  contentHash?: string
  storageRef?: string
  sourceId?: string
  workspace?: string
  sessionId?: string
  contactId?: string
  groupId?: string
  capturedAt?: number
  extractionStatus?: string
  ocrTextRef?: string
  caption?: string
  transcriptRef?: string
  embeddingStatus?: string
}

export interface IngestResult {
  sourceId: string
  eventId?: string
  alreadyArchived: boolean
}

export interface IIngestionCoordinator {
  /** Archive one source event idempotently. Fire-and-forget safe. */
  ingest(event: IngestEvent): IngestResult
  /** Register a media asset. */
  registerAsset(asset: IngestAsset): string
  /** Retrieve asset by id. */
  getAsset(assetId: string): Record<string, unknown> | undefined
  /** Retrieve asset by WhatsApp message id. */
  getAssetByMessageId?(messageId: string): Record<string, unknown> | undefined
  /** Retrieve asset by the absolute path it was stored to (`storage_ref`). */
  getAssetByStorageRef?(storageRef: string): Record<string, unknown> | undefined
  /** List recent assets for a contact or group JID. */
  listAssetsForScope?(jid: string, limit?: number): Array<Record<string, unknown>>
  dispose(): void
}

export class IngestionCoordinator implements IIngestionCoordinator {
  private readonly repo: UnifiedSourceRepository

  constructor(db: DatabaseService) {
    this.repo = new UnifiedSourceRepository(db)
    log.info('IngestionCoordinator ready')
  }

  /**
   * Archive one source event idempotently. Returns immediately after the
   * synchronous SQLite write — never awaits downstream work. Safe to call
   * from any hot path (WhatsApp receive, Telegram turn, voice transcript, …).
   */
  ingest(event: IngestEvent): IngestResult {
    // Detect duplicate by eventId before even attempting a write.
    if (event.eventId) {
      const existing = this.repo.byEventId(event.eventId)
      if (existing) {
        return { sourceId: existing.sourceId, eventId: existing.eventId, alreadyArchived: true }
      }
    }

    let row: { sourceId: string; eventId?: string } | undefined
    try {
      const draft: SourceEventDraft = {
        eventId: event.eventId,
        workspace: event.workspace,
        sessionId: event.sessionId,
        conversationId: event.conversationId,
        sourceChannel: event.sourceChannel,
        sourceType: event.sourceType,
        speakerId: event.speakerId,
        speakerType: event.speakerType,
        speakerName: event.speakerName,
        contactId: event.contactId,
        groupId: event.groupId,
        parentMessageId: event.parentMessageId,
        replyToMessageId: event.replyToMessageId,
        timestamp: event.timestamp ?? Date.now(),
        sequenceNumber: event.sequenceNumber,
        contentFormat: event.contentFormat ?? 'text',
        content: event.content,           // ← COMPLETE, no truncation
        contentRef: event.contentRef,
        attachmentIds: event.attachmentIds,
      }
      row = this.repo.archive(draft)
    } catch (err) {
      report({
        code: 'ingestion.archive_failed',
        source: 'knowledge',
        severity: 'warning',
        userMessage: 'A message could not be archived to the knowledge store.',
        error: err,
        recoverable: true,
        notify: false,
      })
      // Return a synthetic id so callers can still proceed
      return { sourceId: `err:${randomUUID()}`, alreadyArchived: false }
    }

    return { sourceId: row.sourceId, eventId: row.eventId, alreadyArchived: false }
  }

  registerAsset(asset: IngestAsset): string {
    const assetId = asset.assetId ?? `asset:${randomUUID()}`
    const now = Date.now()
    const contentHash =
      asset.contentHash && asset.contentHash.trim() !== ''
        ? asset.contentHash
        : createHash('sha256')
            .update(asset.storageRef || asset.filename || assetId)
            .digest('hex')
    const storageRef =
      asset.storageRef && asset.storageRef.trim() !== ''
        ? asset.storageRef
        : `inline:${contentHash}`
    try {
      this.repo.upsertAsset({
        assetId,
        filename: asset.filename ?? null,
        mime: asset.mime ?? null,
        sizeBytes: asset.sizeBytes ?? null,
        contentHash,
        storageRef,
        sourceId: asset.sourceId ?? null,
        workspace: asset.workspace ?? null,
        sessionId: asset.sessionId ?? null,
        contactId: asset.contactId ?? null,
        groupId: asset.groupId ?? null,
        capturedAt: asset.capturedAt ?? now,
        extractionStatus: asset.extractionStatus ?? 'pending',
        ocrTextRef: asset.ocrTextRef ?? null,
        caption: asset.caption ?? null,
        transcriptRef: asset.transcriptRef ?? null,
        embeddingStatus: asset.embeddingStatus ?? 'pending',
        createdAt: now,
        updatedAt: now,
      })
    } catch (err) {
      log.warn('registerAsset failed:', err)
    }
    return assetId
  }

  /**
   * Retrieve one asset row by id. Kept as the deliberate read counterpart of
   * `registerAsset`: the multimodal pipeline is registration-only today, so no
   * consumer extracts or verifies assets, but removing the read would leave
   * the asset registry write-only — a half-API. Tests exercise it; health
   * counts depend on its counterpart behaviour.
   */
  getAsset(assetId: string): Record<string, unknown> | undefined {
    try {
      return this.repo.asset(assetId)
    } catch (err) {
      log.debug('getAsset failed:', err)
      return undefined
    }
  }

  getAssetByMessageId(messageId: string): Record<string, unknown> | undefined {
    try {
      return this.repo.assetByMessageId(messageId)
    } catch (err) {
      log.debug('getAssetByMessageId failed:', err)
      return undefined
    }
  }

  /**
   * Retrieve one asset row by the absolute path it was stored to. The
   * pre-send hash lookup's read path (`WhatsAppBridge.lookupAssetHash`):
   * the tools know only the file's path, never its message id, so the
   * `storage_ref` — which `fetchMedia` sets to the saved path — is the join.
   * Never throws: a failed read is "no registered hash", never a broken send.
   */
  getAssetByStorageRef(storageRef: string): Record<string, unknown> | undefined {
    try {
      return this.repo.assetByStorageRef(storageRef)
    } catch (err) {
      log.debug('getAssetByStorageRef failed:', err)
      return undefined
    }
  }

  listAssetsForScope(jid: string, limit = 25): Array<Record<string, unknown>> {
    try {
      return this.repo.listAssetsForScope(jid, limit)
    } catch (err) {
      log.debug('listAssetsForScope failed:', err)
      return []
    }
  }

  dispose(): void {
    // No background timers — archive is a synchronous SQLite write.
  }
}

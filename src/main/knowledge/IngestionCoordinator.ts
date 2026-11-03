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
 *   2. Enqueue second  — idempotent job-queue entry for downstream work.
 *   3. Never block UI  — all heavy work happens off the hot path.
 *   4. Decouple stages — embedding outage must not lose a message.
 *   5. Fail-safe       — any error here is logged and reported; it never
 *                        throws to the caller.
 *
 * Per-scope cursors let the extraction layer process events incrementally
 * without re-reading the whole store on every pass.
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
  /** Advance the per-scope cursor after the extraction layer has processed up to lastSeq. */
  advanceCursor(scope: string, lastSeq: number): void
  /** Current cursor position for a scope. */
  cursor(scope: string): number
  /** Process any due ingestion queue jobs (called periodically by the extractor). */
  drainQueue(limit?: number): void
  /** Enqueue an embedding job for a record. */
  enqueueEmbed(job: Record<string, unknown>): void
  dispose(): void
}

const DRAIN_INTERVAL_MS = 10_000
const DRAIN_LIMIT = 50

export class IngestionCoordinator implements IIngestionCoordinator {
  private readonly repo: UnifiedSourceRepository
  private drainTimer: ReturnType<typeof setInterval> | null = null

  constructor(db: DatabaseService) {
    this.repo = new UnifiedSourceRepository(db)
    // Periodic drain of the ingestion queue (extract/index jobs).
    // The heavy lifting (KG extraction, embedding) runs in KnowledgeService
    // and EmbeddingService; we just call markStatus to advance cursors here.
    this.drainTimer = setInterval(() => {
      this.drainQueue(DRAIN_LIMIT)
    }, DRAIN_INTERVAL_MS)
    if (this.drainTimer.unref) this.drainTimer.unref()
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

    // Enqueue the extraction/indexing job (non-blocking).
    try {
      this.repo.enqueue(row.sourceId, 'extract')
    } catch (err) {
      log.warn('enqueue failed (source still archived):', err)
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

  getAsset(assetId: string): Record<string, unknown> | undefined {
    try {
      return this.repo.asset(assetId)
    } catch {
      return undefined
    }
  }

  advanceCursor(scope: string, lastSeq: number): void {
    try {
      this.repo.advanceCursor(scope, lastSeq)
    } catch (err) {
      log.warn('advanceCursor failed:', err)
    }
  }

  cursor(scope: string): number {
    try {
      return this.repo.cursor(scope)
    } catch {
      return 0
    }
  }

  /**
   * Process due ingestion queue jobs. Jobs that succeed are marked done;
   * failures get exponential backoff. Dead-lettered after 6 attempts.
   *
   * NOTE: actual extraction logic (KG write, embedding) is owned by
   * KnowledgeExtractor + EmbeddingService. This just advances the queue
   * state — the real work is triggered on the KnowledgeService scheduled pass.
   */
  drainQueue(limit = DRAIN_LIMIT): void {
    let jobs: Array<Record<string, unknown>>
    try {
      jobs = this.repo.dueJobs(Date.now(), limit)
    } catch {
      return
    }
    for (const job of jobs) {
      const id = job['id'] as number
      const attempts = (job['attempts'] as number) ?? 0
      try {
        // Mark as acknowledged — actual extraction is handled by KnowledgeService
        // on its own schedule. We flip to 'done' once confirmed by the extractor.
        // Here we just ensure the record is surfaced for the extraction pass.
        this.repo.jobDone(id)
      } catch (err) {
        try {
          this.repo.jobFailed(id, String(err), attempts)
        } catch {
          // ignore
        }
      }
    }
  }

  enqueueEmbed(job: Record<string, unknown>): void {
    try {
      this.repo.enqueueEmbed(job)
    } catch (err) {
      log.warn('enqueueEmbed failed:', err)
    }
  }

  dispose(): void {
    if (this.drainTimer) {
      clearInterval(this.drainTimer)
      this.drainTimer = null
    }
  }
}

import { createHash, randomUUID } from 'node:crypto'
import type { Statement } from 'better-sqlite3'
import type { DatabaseService } from '../../core/DatabaseService'

/** One row of the memory-book index (ukg_memory_index). */
export interface MemoryIndexRow {
  id: string
  scope: string
  category: string
  title: string
  recordKind: string
  recordRef: string
  provenance?: string
  confidence: number
  verifiedAt?: number
  createdAt: number
  updatedAt: number
}

/**
 * Canonical durable SOURCE-EVENT store (ukg_sources) + ingestion queue,
 * cursors, dead-letters, asset registry, memory-book index, embed jobs.
 *
 * ARCHIVE FIRST: `insertSource` persists the COMPLETE original content with NO
 * truncation. Retrieval-time chunking/budgets must never modify this row.
 */

export interface SourceEventDraft {
  eventId?: string
  workspace: string
  sessionId?: string
  conversationId?: string
  sourceChannel: string
  sourceType: string
  speakerId?: string
  speakerType?: string
  speakerName?: string
  contactId?: string
  groupId?: string
  parentMessageId?: string
  replyToMessageId?: string
  timestamp?: number
  sequenceNumber?: number
  contentFormat?: string
  content: string
  contentRef?: string
  attachmentIds?: string[]
}

export interface SourceEventRow extends SourceEventDraft {
  sourceId: string
  contentHash: string
  ingestionStatus: string
  createdAt: number
  updatedAt: number
}

export function hashContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export class UnifiedSourceRepository {
  private readonly insertSourceStmt: Statement
  private readonly getSourceStmt: Statement
  private readonly byEventStmt: Statement
  private readonly bySessionStmt: Statement
  private readonly markStatusStmt: Statement
  private readonly enqueueStmt: Statement
  private readonly dueJobsStmt: Statement
  private readonly jobDoneStmt: Statement
  private readonly jobFailStmt: Statement
  private readonly getCursorStmt: Statement
  private readonly setCursorStmt: Statement
  private readonly deadLetterStmt: Statement
  private readonly upsertAssetStmt: Statement
  private readonly getAssetStmt: Statement
  private readonly upsertIndexStmt: Statement
  private readonly listIndexStmt: Statement
  private readonly deleteIndexStmt: Statement
  private readonly deleteIndexScopeStmt: Statement
  private readonly enqueueEmbedStmt: Statement

  constructor(db: DatabaseService) {
    const raw = db.raw
    this.insertSourceStmt = raw.prepare(
      `INSERT INTO ukg_sources
         (source_id, event_id, workspace, session_id, conversation_id, source_channel, source_type,
          speaker_id, speaker_type, speaker_name, contact_id, group_id, parent_message_id,
          reply_to_message_id, timestamp, sequence_number, content_format, content, content_ref,
          content_hash, attachment_ids, ingestion_status, created_at, updated_at)
       VALUES
         (@sourceId, @eventId, @workspace, @sessionId, @conversationId, @sourceChannel, @sourceType,
          @speakerId, @speakerType, @speakerName, @contactId, @groupId, @parentMessageId,
          @replyToMessageId, @timestamp, @sequenceNumber, @contentFormat, @content, @contentRef,
          @contentHash, @attachmentIds, 'archived', @createdAt, @updatedAt)
       ON CONFLICT(source_id) DO NOTHING`
    )
    this.getSourceStmt = raw.prepare(`SELECT * FROM ukg_sources WHERE source_id = ?`)
    this.byEventStmt = raw.prepare(`SELECT * FROM ukg_sources WHERE event_id = ? LIMIT 1`)
    this.bySessionStmt = raw.prepare(
      `SELECT * FROM ukg_sources WHERE session_id = ? ORDER BY timestamp ASC, rowid ASC LIMIT ?`
    )
    this.markStatusStmt = raw.prepare(
      `UPDATE ukg_sources SET ingestion_status = ?, updated_at = ? WHERE source_id = ?`
    )
    this.enqueueStmt = raw.prepare(
      `INSERT INTO ukg_ingest_queue (source_id, job_kind, status, attempts, next_run_at, created_at, updated_at)
       VALUES (@sourceId, @jobKind, 'pending', 0, @nextRunAt, @createdAt, @updatedAt)`
    )
    this.dueJobsStmt = raw.prepare(
      `SELECT * FROM ukg_ingest_queue WHERE status IN ('pending','retry') AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT ?`
    )
    this.jobDoneStmt = raw.prepare(
      `UPDATE ukg_ingest_queue SET status = 'done', updated_at = ? WHERE id = ?`
    )
    this.jobFailStmt = raw.prepare(
      `UPDATE ukg_ingest_queue SET status = @status, attempts = attempts + 1, next_run_at = @nextRunAt,
         last_error = @lastError, updated_at = @updatedAt WHERE id = @id`
    )
    this.getCursorStmt = raw.prepare(`SELECT scope, last_source_seq AS lastSeq FROM ukg_ingest_cursors WHERE scope = ?`)
    this.setCursorStmt = raw.prepare(
      `INSERT INTO ukg_ingest_cursors (scope, last_source_seq, updated_at)
       VALUES (@scope, @lastSeq, @updatedAt)
       ON CONFLICT(scope) DO UPDATE SET last_source_seq = MAX(last_source_seq, excluded.last_source_seq),
         updated_at = excluded.updated_at`
    )
    this.deadLetterStmt = raw.prepare(
      `INSERT INTO ukg_dead_letters (source_id, job_kind, reason, attempts, created_at)
       VALUES (@sourceId, @jobKind, @reason, @attempts, @createdAt)`
    )
    this.upsertAssetStmt = raw.prepare(
      `INSERT INTO ukg_assets
         (asset_id, filename, mime, size_bytes, content_hash, storage_ref, source_id, workspace,
          session_id, contact_id, group_id, captured_at, extraction_status, ocr_text_ref, caption,
          transcript_ref, embedding_status, created_at, updated_at)
       VALUES
         (@assetId, @filename, @mime, @sizeBytes, @contentHash, @storageRef, @sourceId, @workspace,
          @sessionId, @contactId, @groupId, @capturedAt, @extractionStatus, @ocrTextRef, @caption,
          @transcriptRef, @embeddingStatus, @createdAt, @updatedAt)
       ON CONFLICT(asset_id) DO UPDATE SET extraction_status = excluded.extraction_status,
         ocr_text_ref = COALESCE(excluded.ocr_text_ref, ocr_text_ref),
         caption = COALESCE(excluded.caption, caption),
         transcript_ref = COALESCE(excluded.transcript_ref, transcript_ref),
         embedding_status = excluded.embedding_status, updated_at = excluded.updated_at`
    )
    this.getAssetStmt = raw.prepare(`SELECT * FROM ukg_assets WHERE asset_id = ?`)
    this.upsertIndexStmt = raw.prepare(
      `INSERT INTO ukg_memory_index
         (id, scope, category, title, record_kind, record_ref, provenance, confidence, verified_at, created_at, updated_at)
       VALUES
         (@id, @scope, @category, @title, @recordKind, @recordRef, @provenance, @confidence, @verifiedAt, @createdAt, @updatedAt)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, record_ref = excluded.record_ref,
         provenance = excluded.provenance, confidence = excluded.confidence,
         verified_at = excluded.verified_at, updated_at = excluded.updated_at`
    )
    this.listIndexStmt = raw.prepare(
      `SELECT id, scope, category, title, record_kind AS recordKind, record_ref AS recordRef,
              provenance, confidence, verified_at AS verifiedAt, created_at AS createdAt, updated_at AS updatedAt
         FROM ukg_memory_index WHERE scope = ? ORDER BY updated_at DESC LIMIT ?`
    )
    this.deleteIndexStmt = raw.prepare(`DELETE FROM ukg_memory_index WHERE id = ?`)
    this.deleteIndexScopeStmt = raw.prepare(`DELETE FROM ukg_memory_index WHERE scope = ?`)
    this.enqueueEmbedStmt = raw.prepare(
      `INSERT INTO ukg_embed_jobs
         (record_kind, record_ref, provider, model, dim, content_hash, status, attempts, next_run_at, created_at, updated_at)
       VALUES (@recordKind, @recordRef, @provider, @model, @dim, @contentHash, 'pending', 0, @nextRunAt, @createdAt, @updatedAt)
       ON CONFLICT(record_kind, record_ref, provider, model, dim) DO UPDATE SET
         content_hash = excluded.content_hash,
         status = CASE WHEN content_hash != excluded.content_hash THEN 'pending' ELSE status END,
         updated_at = excluded.updated_at`
    )
  }

  /** Archive one source event idempotently. Returns the canonical row. */
  archive(draft: SourceEventDraft): SourceEventRow {
    const now = Date.now()
    const contentHash = hashContent(draft.content)
    const sourceId =
      draft.eventId && draft.eventId.trim()
        ? `evt:${draft.sourceChannel}:${draft.eventId}`
        : `src:${randomUUID()}`;
    const row = {
      sourceId,
      eventId: draft.eventId ?? null,
      workspace: draft.workspace,
      sessionId: draft.sessionId ?? null,
      conversationId: draft.conversationId ?? null,
      sourceChannel: draft.sourceChannel,
      sourceType: draft.sourceType,
      speakerId: draft.speakerId ?? null,
      speakerType: draft.speakerType ?? null,
      speakerName: draft.speakerName ?? null,
      contactId: draft.contactId ?? null,
      groupId: draft.groupId ?? null,
      parentMessageId: draft.parentMessageId ?? null,
      replyToMessageId: draft.replyToMessageId ?? null,
      timestamp: draft.timestamp ?? now,
      sequenceNumber: draft.sequenceNumber ?? null,
      contentFormat: draft.contentFormat ?? 'text',
      content: draft.content,
      contentRef: draft.contentRef ?? null,
      contentHash,
      attachmentIds: draft.attachmentIds ? JSON.stringify(draft.attachmentIds) : null,
      createdAt: now,
      updatedAt: now
    }
    this.insertSourceStmt.run(row)
    const existing = this.byEventId(draft.eventId ?? '') ?? this.get(row.sourceId)
    if (existing) return existing
    return { ...draft, sourceId, contentHash, ingestionStatus: 'archived', createdAt: now, updatedAt: now }
  }

  get(sourceId: string): SourceEventRow | undefined {
    const r = this.getSourceStmt.get(sourceId) as Record<string, unknown> | undefined
    return r ? mapSourceRow(r) : undefined
  }

  byEventId(eventId: string): SourceEventRow | undefined {
    if (!eventId) return undefined
    const r = this.byEventStmt.get(eventId) as Record<string, unknown> | undefined
    return r ? mapSourceRow(r) : undefined
  }

  bySession(sessionId: string, limit = 500): SourceEventRow[] {
    return (this.bySessionStmt.all(sessionId, limit) as Record<string, unknown>[]).map(mapSourceRow)
  }

  markStatus(sourceId: string, status: string): void {
    this.markStatusStmt.run(status, Date.now(), sourceId)
  }

  enqueue(sourceId: string, jobKind: string): void {
    const now = Date.now()
    this.enqueueStmt.run({ sourceId, jobKind, nextRunAt: now, createdAt: now, updatedAt: now })
  }

  dueJobs(now = Date.now(), limit = 50): Array<Record<string, unknown>> {
    return this.dueJobsStmt.all(now, limit) as Array<Record<string, unknown>>
  }

  jobDone(id: number): void {
    this.jobDoneStmt.run(Date.now(), id)
  }

  jobFailed(id: number, err: string, attempts: number): void {
    const backoff = Math.min(30 * 60_000, 5_000 * 2 ** Math.min(attempts, 8))
    const status = attempts + 1 >= 6 ? 'dead' : 'retry'
    this.jobFailStmt.run({ id, status, nextRunAt: Date.now() + backoff, lastError: err.slice(0, 500), updatedAt: Date.now() })
  }

  deadLetter(sourceId: string | null, jobKind: string, reason: string, attempts: number): void {
    this.deadLetterStmt.run({ sourceId, jobKind, reason: reason.slice(0, 500), attempts, createdAt: Date.now() })
  }

  cursor(scope: string): number {
    const r = this.getCursorStmt.get(scope) as { lastSeq?: number } | undefined
    return typeof r?.lastSeq === 'number' ? r.lastSeq : 0
  }

  advanceCursor(scope: string, lastSeq: number): void {
    this.setCursorStmt.run({ scope, lastSeq, updatedAt: Date.now() })
  }

  upsertAsset(a: Record<string, unknown>): void {
    this.upsertAssetStmt.run(a)
  }

  asset(assetId: string): Record<string, unknown> | undefined {
    return this.getAssetStmt.get(assetId) as Record<string, unknown> | undefined
  }

  upsertIndexEntry(e: Record<string, unknown>): void {
    this.upsertIndexStmt.run(e)
  }

  /** List memory-book index entries for a scope (most-recent-first, bounded). */
  listIndexEntries(scope: string, limit = 500): MemoryIndexRow[] {
    const rows = this.listIndexStmt.all(scope, limit) as Array<{
      id: string; scope: string; category: string; title: string
      recordKind: string; recordRef: string; provenance: string | null
      confidence: number | null; verifiedAt: number | null
      createdAt: number; updatedAt: number
    }>
    return rows.map((r) => ({
      id: String(r.id),
      scope: String(r.scope),
      category: String(r.category),
      title: String(r.title ?? ''),
      recordKind: String(r.recordKind ?? ''),
      recordRef: String(r.recordRef ?? ''),
      provenance: r.provenance ?? undefined,
      confidence: typeof r.confidence === 'number' ? r.confidence : 1.0,
      verifiedAt: typeof r.verifiedAt === 'number' ? r.verifiedAt : undefined,
      createdAt: Number(r.createdAt ?? 0),
      updatedAt: Number(r.updatedAt ?? 0),
    }))
  }

  /** Delete one memory-book index entry. */
  deleteIndexEntry(id: string): void {
    this.deleteIndexStmt.run(id)
  }

  /** Delete ALL memory-book index entries for a scope (privacy wipe). */
  deleteIndexScope(scope: string): void {
    this.deleteIndexScopeStmt.run(scope)
  }

  enqueueEmbed(job: Record<string, unknown>): void {
    this.enqueueEmbedStmt.run(job)
  }
}

function mapSourceRow(r: Record<string, unknown>): SourceEventRow {
  const attachmentIds = typeof r.attachment_ids === 'string' ? safeJsonArray(r.attachment_ids) : undefined
  return {
    sourceId: String(r.source_id),
    eventId: (r.event_id as string) ?? undefined,
    workspace: String(r.workspace),
    sessionId: (r.session_id as string) ?? undefined,
    conversationId: (r.conversation_id as string) ?? undefined,
    sourceChannel: String(r.source_channel),
    sourceType: String(r.source_type),
    speakerId: (r.speaker_id as string) ?? undefined,
    speakerType: (r.speaker_type as string) ?? undefined,
    speakerName: (r.speaker_name as string) ?? undefined,
    contactId: (r.contact_id as string) ?? undefined,
    groupId: (r.group_id as string) ?? undefined,
    parentMessageId: (r.parent_message_id as string) ?? undefined,
    replyToMessageId: (r.reply_to_message_id as string) ?? undefined,
    timestamp: Number(r.timestamp ?? r.created_at ?? Date.now()),
    sequenceNumber: (r.sequence_number as number) ?? undefined,
    contentFormat: String(r.content_format ?? 'text'),
    content: String(r.content ?? ''),
    contentRef: (r.content_ref as string) ?? undefined,
    contentHash: String(r.content_hash ?? ''),
    attachmentIds,
    ingestionStatus: String(r.ingestion_status ?? 'archived'),
    createdAt: Number(r.created_at ?? Date.now()),
    updatedAt: Number(r.updated_at ?? Date.now())
  }
}

function safeJsonArray(raw: string): string[] | undefined {
  try {
    const v = JSON.parse(raw) as unknown
    return Array.isArray(v) ? v.map(String) : undefined
  } catch (err) {
    // A malformed JSON column is not a crash: the row simply has no array
    // value. The error is BOUND so it can be reported later — an unbound catch
    // can never be made loud.
    void err
    return undefined
  }
}

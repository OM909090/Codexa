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
 * Canonical durable SOURCE-EVENT store (ukg_sources) + asset registry +
 * memory-book index.
 *
 * ARCHIVE FIRST: `insertSource` persists the COMPLETE original content with NO
 * truncation. Retrieval-time chunking/budgets must never modify this row.
 *
 * The (previously) ingestion-queue/cursor/dead-letter/embed-jobs tables are
 * retained in the schema (additive, inert) but this repository no longer
 * writes to them: the queue was never a real worker — rows were flipped to
 * `done` without doing any work, and nothing ever read them.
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
  private readonly upsertAssetStmt: Statement
  private readonly getAssetStmt: Statement
  private readonly getAssetByMsgStmt: Statement
  /** Lookup by stored path — the pre-send hash check's read path (Item 3). */
  private readonly getAssetByStorageRefStmt: Statement
  private readonly listAssetsByScopeStmt: Statement
  private readonly upsertIndexStmt: Statement | null
  private readonly listIndexStmt: Statement | null
  private readonly deleteIndexStmt: Statement | null
  private readonly deleteIndexScopeStmt: Statement | null
  private readonly countSourcesStmt: Statement
  private readonly countSourcesLast24hStmt: Statement
  private readonly assetsExtractionStmt: Statement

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
    this.getAssetByStorageRefStmt = raw.prepare(
      `SELECT * FROM ukg_assets WHERE storage_ref = ? AND asset_id LIKE 'asset:wa:%' ORDER BY updated_at DESC LIMIT 1`
    )
    this.getAssetByMsgStmt = raw.prepare(`SELECT * FROM ukg_assets WHERE asset_id LIKE '%:' || ? ORDER BY updated_at DESC LIMIT 1`)
    this.listAssetsByScopeStmt = raw.prepare(
      `SELECT * FROM ukg_assets WHERE contact_id = ? OR group_id = ? OR asset_id LIKE 'asset:wa:' || ? || ':%' ORDER BY captured_at DESC, updated_at DESC LIMIT ?`
    )
    const hasLegacyMemoryIndex =
      raw.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='ukg_memory_index'`).get() !== undefined
    if (hasLegacyMemoryIndex) {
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
    } else {
      this.upsertIndexStmt = null
      this.listIndexStmt = null
      this.deleteIndexStmt = null
      this.deleteIndexScopeStmt = null
    }
    this.countSourcesStmt = raw.prepare('SELECT COUNT(*) AS n FROM ukg_sources')
    this.countSourcesLast24hStmt = raw.prepare('SELECT COUNT(*) AS n FROM ukg_sources WHERE created_at >= ?')
    this.assetsExtractionStmt = raw.prepare(
      'SELECT extraction_status AS s, COUNT(*) AS n FROM ukg_assets GROUP BY extraction_status'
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

  stats(now = Date.now()): {
    sourcesTotal: number
    sourcesLast24h: number
    assetsPending: number
    assetsCompleted: number
    /** Assets explicitly registered with no extractor (registration-only). */
    assetsUnsupported: number
    assetsOther: number
    /** Always 'pending-only' — nothing consumes asset rows for extraction. */
    assetsExtraction: 'pending-only'
  } {
    const day = now - 24 * 60 * 60 * 1000
    const total = (this.countSourcesStmt.get() as { n: number } | undefined)?.n ?? 0
    const last24h = (this.countSourcesLast24hStmt.get(day) as { n: number } | undefined)?.n ?? 0
    const rows = this.assetsExtractionStmt.all() as Array<{ s: string; n: number }>
    let pending = 0, completed = 0, unsupported = 0, other = 0
    for (const r of rows) {
      const n = Number(r.n) || 0
      if (r.s === 'pending') pending += n
      else if (r.s === 'unsupported') unsupported += n
      else if (r.s === 'completed' || r.s === 'extracted' || r.s === 'done') completed += n
      else other += n
    }
    return {
      sourcesTotal: Number(total),
      sourcesLast24h: Number(last24h),
      assetsPending: pending,
      assetsCompleted: completed,
      assetsUnsupported: unsupported,
      assetsOther: other,
      assetsExtraction: 'pending-only'
    }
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









  upsertAsset(a: Record<string, unknown>): void {
    this.upsertAssetStmt.run(a)
  }

  asset(assetId: string): Record<string, unknown> | undefined {
    return this.getAssetStmt.get(assetId) as Record<string, unknown> | undefined
  }

  assetByMessageId(messageId: string): Record<string, unknown> | undefined {
    if (!messageId) return undefined
    return this.getAssetByMsgStmt.get(messageId) as Record<string, unknown> | undefined
  }

  /**
   * The asset row for a Codexa-stored file, by the absolute path it was saved
   * to (`storage_ref`) — the pre-send hash lookup (`lookupAssetHash`, Item 3).
   *
   * Restricted to `asset:wa:%` rows on purpose: only WhatsApp inbound media
   * (`WhatsAppBridge.fetchMedia`) registers a `storage_ref` that IS the saved
   * absolute path together with a FULL-file SHA-256 `content_hash`. Other
   * writers register `inline:<hash>` refs, or head-sample hashes that must
   * never be compared against a file's full bytes — a match there would
   * falsely refuse a good send. No row ⇒ undefined: the hash check is
   * skipped and the other pre-send checks still run.
   */
  assetByStorageRef(storageRef: string): Record<string, unknown> | undefined {
    if (!storageRef) return undefined
    return this.getAssetByStorageRefStmt.get(storageRef) as Record<string, unknown> | undefined
  }

  listAssetsForScope(jid: string, limit = 25): Array<Record<string, unknown>> {
    if (!jid) return []
    return this.listAssetsByScopeStmt.all(jid, jid, jid, limit) as Array<Record<string, unknown>>
  }

  upsertIndexEntry(e: Record<string, unknown>): void {
    this.upsertIndexStmt?.run(e)
  }

  /** List memory-book index entries for a scope (most-recent-first, bounded). */
  listIndexEntries(scope: string, limit = 500): MemoryIndexRow[] {
    if (!this.listIndexStmt) return []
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
    this.deleteIndexStmt?.run(id)
  }

  /** Delete ALL memory-book index entries for a scope (privacy wipe). */
  deleteIndexScope(scope: string): void {
    this.deleteIndexScopeStmt?.run(scope)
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

import type { Statement } from 'better-sqlite3'
import type { RetrievalRecord } from '../../contracts'
import type { DatabaseService } from '../../core/DatabaseService'

/** Row shape as stored in the `memory_embeddings` table. */
interface EmbeddingRow {
  id: number
  scope: string
  role: string | null
  text: string
  vector: Buffer
  created_at: number
}

/**
 * Thin prepared-statement wrapper over the `memory_embeddings` vector store.
 * Vectors are stored as raw little-endian Float32 bytes in a BLOB column and
 * decoded back to a `Float32Array` on read. A linear cosine scan over a bounded
 * candidate window (see RetrievalService) is plenty for a personal app, so no
 * native ANN extension is required.
 */
export class RetrievalRepository {
  private readonly insertStmt: Statement
  private readonly hasHashStmt: Statement
  private readonly listByScopeStmt: Statement
  private readonly pruneStmt: Statement

  constructor(db: DatabaseService) {
    this.insertStmt = db.raw.prepare(
      `INSERT OR IGNORE INTO memory_embeddings
         (scope, kind, role, text, hash, model, dim, vector, created_at)
       VALUES (@scope, @kind, @role, @text, @hash, @model, @dim, @vector, @createdAt)`
    )
    this.hasHashStmt = db.raw.prepare(
      `SELECT 1 FROM memory_embeddings WHERE scope = ? AND hash = ? LIMIT 1`
    )
    this.listByScopeStmt = db.raw.prepare(
      `SELECT id, scope, role, text, vector, created_at
       FROM memory_embeddings
       WHERE scope = ?
       ORDER BY id DESC
       LIMIT ?`
    )
    // Keep only the most-recent `@keep` rows for a scope (bounds growth).
    this.pruneStmt = db.raw.prepare(
      `DELETE FROM memory_embeddings
       WHERE scope = @scope
         AND id NOT IN (
           SELECT id FROM memory_embeddings WHERE scope = @scope ORDER BY id DESC LIMIT @keep
         )`
    )
  }

  insert(row: {
    scope: string
    kind?: string
    role?: string
    text: string
    hash: string
    model: string
    vector: Float32Array
  }): void {
    this.insertStmt.run({
      scope: row.scope,
      kind: row.kind ?? null,
      role: row.role ?? null,
      text: row.text,
      hash: row.hash,
      model: row.model,
      dim: row.vector.length,
      vector: f32ToBuffer(row.vector),
      createdAt: Date.now()
    })
  }

  hasHash(scope: string, hash: string): boolean {
    return this.hasHashStmt.get(scope, hash) !== undefined
  }

  listByScope(scope: string, limit: number): RetrievalRecord[] {
    const safe = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 500
    const rows = this.listByScopeStmt.all(scope, safe) as EmbeddingRow[]
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      role: r.role ?? undefined,
      text: r.text,
      vector: bufferToF32(r.vector),
      createdAt: r.created_at
    }))
  }

  pruneScope(scope: string, keep: number): void {
    const safe = Number.isFinite(keep) && keep > 0 ? Math.floor(keep) : 1000
    this.pruneStmt.run({ scope, keep: safe })
  }
}

/** Serialize a Float32Array as raw little-endian bytes for a BLOB column. */
function f32ToBuffer(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
}

/**
 * Decode a stored BLOB back into a Float32Array. better-sqlite3 returns a Node
 * Buffer that is a view into a SHARED, possibly-unaligned pool, so copy the
 * bytes into a fresh, 4-byte-aligned ArrayBuffer before reinterpreting them —
 * a direct `new Float32Array(buf.buffer)` would be wrong when the buffer is
 * offset/oversized.
 */
function bufferToF32(buf: Buffer): Float32Array {
  const bytes = buf.byteLength - (buf.byteLength % 4)
  const ab = new ArrayBuffer(bytes)
  new Uint8Array(ab).set(buf.subarray(0, bytes))
  return new Float32Array(ab)
}

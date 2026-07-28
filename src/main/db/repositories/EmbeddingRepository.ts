import type { Statement } from 'better-sqlite3'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'
import { packVector, unpackVector } from '../../memory/embedding/vectorMath'

/** A stored embedding row (vector unpacked). */
export interface StoredEmbedding {
  vec: Float32Array
  textHash: string | null
}

/** Ring-buffer cap so the local vector cache can't grow without bound. */
const MAX_EMBEDDINGS = 50_000

/**
 * Prepared-statement wrapper over the `embeddings` table — the LOCAL semantic-
 * recall vector cache. Vectors are stored as raw Float32 BLOBs keyed by
 * "<kind>:<id>" and tagged with the model that produced them (a model change
 * simply misses the cache and re-embeds). All calls are synchronous
 * better-sqlite3 (reads happen on the query path; writes off it).
 */
export class EmbeddingRepository {
  private readonly getManyBase: string
  private readonly upsertStmt: Statement
  private readonly countStmt: Statement
  private readonly pruneStmt: Statement

  constructor(private readonly db: DatabaseService) {
    this.getManyBase =
      'SELECT key, vec, text_hash FROM embeddings WHERE model = ? AND key IN '
    this.upsertStmt = db.raw.prepare(
      `INSERT INTO embeddings (key, scope, model, dim, vec, text_hash, updated_at)
       VALUES (@key, @scope, @model, @dim, @vec, @textHash, @updatedAt)
       ON CONFLICT(key) DO UPDATE SET
         scope = @scope, model = @model, dim = @dim, vec = @vec, text_hash = @textHash, updated_at = @updatedAt`
    )
    this.countStmt = db.raw.prepare('SELECT COUNT(*) AS n FROM embeddings')
    this.pruneStmt = db.raw.prepare(
      `DELETE FROM embeddings WHERE key IN (
         SELECT key FROM embeddings ORDER BY updated_at ASC LIMIT @drop
       )`
    )
  }

  /** Fetch stored vectors for `keys` produced by `model` (unpacked). */
  getMany(keys: string[], model: string): Map<string, StoredEmbedding> {
    const out = new Map<string, StoredEmbedding>()
    if (keys.length === 0) return out
    // Chunk the IN(...) list so a large candidate set stays under SQLite's
    // variable limit (999). Each chunk binds model + its keys.
    const CHUNK = 400
    for (let i = 0; i < keys.length; i += CHUNK) {
      const slice = keys.slice(i, i + CHUNK)
      const sql = `${this.getManyBase}(${slice.map(() => '?').join(',')})`
      const rows = this.db.raw.prepare(sql).all(model, ...slice) as Array<{
        key: string
        vec: Buffer
        text_hash: string | null
      }>
      for (const r of rows) {
        try {
          out.set(r.key, { vec: unpackVector(r.vec), textHash: r.text_hash })
        } catch (err) {
          // A blob whose byte-length isn't a multiple of 4 (or is otherwise
          // unreadable) is skipped rather than crashing the batch read — but it
          // is now traceable instead of making semantic recall quietly degrade.
          corruptRow('embeddings.vec', err, undefined)
        }
      }
    }
    return out
  }

  upsert(entry: { key: string; scope: string; model: string; vec: Float32Array; textHash: string }): void {
    this.upsertStmt.run({
      key: entry.key,
      scope: entry.scope,
      model: entry.model,
      dim: entry.vec.length,
      vec: packVector(entry.vec),
      textHash: entry.textHash,
      updatedAt: Date.now()
    })
    // Opportunistic bound: only check the count occasionally (cheap COUNT) and
    // trim the oldest when over cap.
    const n = (this.countStmt.get() as { n: number }).n
    if (n > MAX_EMBEDDINGS) this.pruneStmt.run({ drop: n - MAX_EMBEDDINGS })
  }
}

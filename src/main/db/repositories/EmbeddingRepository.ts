import type { Statement } from 'better-sqlite3'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'
import { packVector, unpackVector } from '../../memory/embedding/vectorMath'

/** A stored embedding row (vector unpacked). */
export interface StoredEmbedding {
  vec: Float32Array
  textHash: string | null
}

export interface EmbeddingUpsert {
  key: string
  scope: string
  model: string
  vec: Float32Array
  textHash: string
}

/** Ring-buffer cap so the local vector cache can't grow without bound. */
const MAX_EMBEDDINGS = 50_000
/** How many writes may land between two row-count checks. The count is a full
 *  scan of the table, so doing it after EVERY upsert (as before) made a
 *  128-vector cache fill pay 128 table scans. */
const PRUNE_CHECK_EVERY = 256

/**
 * The exclusive upper bound for a key-prefix range scan: `kg:` → `kg;`.
 * `key >= prefix AND key < upper` is an index range on the PRIMARY KEY, unlike
 * `LIKE 'kg:%'`, which SQLite will not use the index for by default.
 */
function prefixUpperBound(prefix: string): string {
  const last = prefix.charCodeAt(prefix.length - 1)
  return prefix.slice(0, -1) + String.fromCharCode(last + 1)
}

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
  private readonly upsertTx: (entries: EmbeddingUpsert[]) => void
  private writesSinceCheck = PRUNE_CHECK_EVERY // check on the first write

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
    this.upsertTx = db.raw.transaction((entries: EmbeddingUpsert[]) => {
      const now = Date.now()
      for (const e of entries) {
        this.upsertStmt.run({
          key: e.key,
          scope: e.scope,
          model: e.model,
          dim: e.vec.length,
          vec: packVector(e.vec),
          textHash: e.textHash,
          updatedAt: now
        })
      }
    })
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

  /**
   * Every stored vector for `model` whose `scope` is in `scopes` OR starts with
   * one of `prefixes`, capped at `limit` (most recently updated first),
   * optionally restricted to keys of one kind (`keyPrefix`, e.g. `kg:`).
   *
   * The key restriction matters at scale: knowledge-node (`kg:`) and episode
   * (`ep:`) vectors share this table, so an unrestricted "most recent N" scan let
   * a burst of episode vectors crowd older knowledge vectors out of the window —
   * the bigger the knowledge base, the less of it semantic search could reach.
   *
   * The scope filter is not optional: it is what keeps owner knowledge off the
   * contact-facing surface, so an empty request fails CLOSED (returns nothing).
   */
  allForScopes(
    model: string,
    scopes: readonly string[],
    prefixes: readonly string[] = [],
    limit = 4000,
    keyPrefix?: string
  ): Map<string, StoredEmbedding> {
    const out = new Map<string, StoredEmbedding>()
    if (scopes.length === 0 && prefixes.length === 0) return out
    const ors: string[] = []
    const params: unknown[] = [model]
    if (scopes.length > 0) {
      ors.push(`scope IN (${scopes.map(() => '?').join(',')})`)
      params.push(...scopes)
    }
    for (const p of prefixes) {
      ors.push(`scope LIKE ? ESCAPE '\\'`)
      params.push(`${p.replace(/[%_\\]/g, (m) => `\\${m}`)}%`)
    }
    let keyClause = ''
    if (keyPrefix) {
      keyClause = ' AND key >= ? AND key < ?'
      params.push(keyPrefix, prefixUpperBound(keyPrefix))
    }
    const capped = Math.max(1, Math.min(20_000, Math.floor(limit)))
    const rows = this.db.raw
      .prepare(
        `SELECT key, vec, text_hash FROM embeddings
         WHERE model = ? AND (${ors.join(' OR ')})${keyClause}
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(...params, capped) as Array<{ key: string; vec: Buffer; text_hash: string | null }>
    for (const r of rows) {
      try {
        out.set(r.key, { vec: unpackVector(r.vec), textHash: r.text_hash })
      } catch (err) {
        corruptRow('embeddings.vec', err, undefined)
      }
    }
    return out
  }

  upsert(entry: EmbeddingUpsert): void {
    this.upsertMany([entry])
  }

  /** Write many vectors in ONE transaction, then bound the table size. */
  upsertMany(entries: EmbeddingUpsert[]): void {
    if (entries.length === 0) return
    this.upsertTx(entries)
    this.writesSinceCheck += entries.length
    if (this.writesSinceCheck < PRUNE_CHECK_EVERY) return
    this.writesSinceCheck = 0
    const n = (this.countStmt.get() as { n: number }).n
    if (n > MAX_EMBEDDINGS) this.pruneStmt.run({ drop: n - MAX_EMBEDDINGS })
  }

  /** Row count (diagnostics). */
  count(): number {
    return (this.countStmt.get() as { n: number }).n
  }
}

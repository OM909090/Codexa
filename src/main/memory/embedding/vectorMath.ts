import { createHash } from 'node:crypto'

/**
 * Tiny, dependency-free vector math for the local semantic-recall layer:
 * pack/unpack Float32 vectors to/from SQLite BLOBs and cosine similarity. Kept
 * pure so it is trivially unit-testable and shared by the store + the re-ranker.
 */

/** Pack a Float32 vector into a Buffer (a COPY — never a view onto a shared,
 *  possibly-reused ArrayBuffer) for BLOB storage. */
export function packVector(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength))
}

/** Unpack a BLOB back into a Float32 vector. Copies into a fresh, 4-byte-aligned
 *  ArrayBuffer because a better-sqlite3 Buffer's byteOffset may be unaligned. */
export function unpackVector(buf: Buffer): Float32Array {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  return new Float32Array(ab)
}

/** Cosine similarity in [-1, 1]; 0 when lengths mismatch or either norm is 0. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** Short stable hash of the embedded text, so unchanged text skips re-embedding. */
export function textHash(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 16)
}

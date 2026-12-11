import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, readdir, stat, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import { dataDir } from '../../core/paths'

const log = createLogger('voice:clipstore')

/** Where synthesized clips persist between runs (0700, like the rest of app state). */
export const VOICE_CACHE_DIR = join(dataDir(), 'voice-cache')

/**
 * A durable backing store for synthesized speech clips.
 *
 * Kept as an interface so {@link AudioCache} has no filesystem dependency and
 * can be unit-tested (and so a future in-memory or encrypted store drops in).
 */
export interface ClipStore {
  /** The clip for this synth key, or undefined when not stored. Never throws. */
  read(key: string): Promise<Buffer | undefined>
  /** Persist a clip. Best-effort: never throws, never blocks the caller. */
  write(key: string, wav: Buffer): Promise<void>
}

/** Largest single clip worth persisting (a sentence of speech is ~100–300 KB). */
const MAX_CLIP_BYTES = 4 * 1024 * 1024
/** Total on-disk budget across all clips. */
const MAX_TOTAL_BYTES = 64 * 1024 * 1024
/** Hard cap on file count, so many tiny clips can't exhaust inodes either. */
const MAX_FILES = 400

interface Entry {
  file: string
  bytes: number
  /** Last use (ms). Seeded from mtime on load, refreshed on every read/write. */
  usedAt: number
}

/**
 * Disk-backed clip store.
 *
 * The in-memory {@link AudioCache} is cleared on dispose and starts empty every
 * launch, so its whole premise — "a line the assistant repeats replays with no
 * inference" — could only pay off twice within a single session and never across
 * restarts. That is backwards for the lines it matters most for: the warm-up
 * phrases and the thinking backchannel exist specifically to cover latency, and
 * they are identical on every run. Persisting them means the FIRST turn after a
 * cold start can answer from disk in ~2 ms instead of waiting on a model.
 *
 * Every operation is best-effort and bounded: a corrupt or unreadable clip
 * degrades to a normal synthesis, and the directory is pruned (least-recently-
 * used first) against both a byte and a file-count budget.
 */
export class DiskClipStore implements ClipStore {
  private index: Map<string, Entry> | null = null
  private loading: Promise<Map<string, Entry>> | null = null
  private bytes = 0
  /** Latched after a write failure so a read-only/full disk isn't retried per clip. */
  private writable = true

  constructor(private readonly dir: string = VOICE_CACHE_DIR) {}

  async read(key: string): Promise<Buffer | undefined> {
    const index = await this.ensureIndex()
    const file = fileFor(key)
    const entry = index.get(file)
    if (!entry) return undefined
    try {
      const buf = await readFile(join(this.dir, file))
      entry.usedAt = Date.now()
      return buf
    } catch (err) {
      // The index said it was there and it wasn't (deleted underneath us, or
      // unreadable). Forget it so we don't keep trying, and let the caller synth.
      index.delete(file)
      this.bytes -= entry.bytes
      log.debug(`cached clip unreadable, dropping from index: ${(err as Error).message}`)
      return undefined
    }
  }

  async write(key: string, wav: Buffer): Promise<void> {
    if (!this.writable || wav.byteLength === 0 || wav.byteLength > MAX_CLIP_BYTES) return
    const index = await this.ensureIndex()
    const file = fileFor(key)
    const target = join(this.dir, file)
    // temp + rename: unique per-write temp file prevents concurrent writes to
    // the same key from clobbering each other, and a crash mid-write never
    // leaves a truncated WAV at the final path.
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 })
      await writeFile(temp, wav, { mode: 0o600 })
      await rename(temp, target)
    } catch (err) {
      await rm(temp, { force: true }).catch((rmErr) =>
        log.debug(`could not remove a failed temp clip: ${(rmErr as Error).message}`)
      )
      this.writable = false
      log.warn('could not persist a synthesized clip; the audio cache is session-only now:', err)
      return
    }
    const existing = index.get(file)
    if (existing) this.bytes = Math.max(0, this.bytes - existing.bytes)
    index.set(file, { file, bytes: wav.byteLength, usedAt: Date.now() })
    this.bytes += wav.byteLength
    await this.prune(index)
  }

  /** Read (once) what is already on disk so budgets and hits are accurate. */
  private ensureIndex(): Promise<Map<string, Entry>> {
    if (this.index) return Promise.resolve(this.index)
    if (!this.loading) {
      this.loading = this.buildIndex().then((index) => {
        this.index = index
        this.loading = null
        return index
      })
    }
    return this.loading
  }

  private async buildIndex(): Promise<Map<string, Entry>> {
    const index = new Map<string, Entry>()
    this.bytes = 0
    let names: string[]
    try {
      names = await readdir(this.dir)
    } catch (err) {
      // A missing directory is the normal first-run case, not a fault.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.debug(`could not list the clip cache: ${(err as Error).message}`)
      }
      return index
    }
    for (const name of names) {
      if (!name.endsWith('.wav')) {
        // Leftover temp file from a crashed write — reclaim the space.
        if (name.endsWith('.tmp')) {
          await rm(join(this.dir, name), { force: true }).catch((err) =>
            log.debug(`could not reclaim an orphaned temp clip: ${(err as Error).message}`)
          )
        }
        continue
      }
      try {
        const s = await stat(join(this.dir, name))
        if (!s.isFile()) continue
        if (s.size === 0 || s.size > MAX_CLIP_BYTES) {
          // Drop zero-byte or oversized corrupt clips from interrupted writes.
          await rm(join(this.dir, name), { force: true }).catch((rmErr) =>
            log.debug(`could not reclaim corrupt clip ${name}: ${(rmErr as Error).message}`)
          )
          continue
        }
        index.set(name, { file: name, bytes: s.size, usedAt: s.mtimeMs })
        this.bytes += s.size
      } catch (err) {
        // Raced with an external delete, or unreadable — it just isn't indexed.
        log.debug(`skipping an unstattable cache entry ${name}: ${(err as Error).message}`)
      }
    }
    await this.prune(index)
    return index
  }

  /** Evict least-recently-used clips until both budgets are satisfied. */
  private async prune(index: Map<string, Entry>): Promise<void> {
    if (this.bytes <= MAX_TOTAL_BYTES && index.size <= MAX_FILES) return
    const byAge = [...index.values()].sort((a, b) => a.usedAt - b.usedAt)
    for (const entry of byAge) {
      if (this.bytes <= MAX_TOTAL_BYTES && index.size <= MAX_FILES) break
      index.delete(entry.file)
      this.bytes = Math.max(0, this.bytes - entry.bytes)
      await rm(join(this.dir, entry.file), { force: true }).catch((err) =>
        log.debug(`could not evict a cached clip: ${(err as Error).message}`)
      )
    }
  }
}

/**
 * Map a synth key (engine|voice|speed|noise|emotion|text) to a filename.
 *
 * Hashed rather than escaped for two reasons: the key embeds arbitrary spoken
 * text (length and characters unusable as a path), and the digest keeps reply
 * content out of the directory listing.
 */
function fileFor(key: string): string {
  return `${createHash('sha256').update(key).digest('hex').slice(0, 40)}.wav`
}

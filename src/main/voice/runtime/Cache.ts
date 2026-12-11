import { createLogger } from '@shared/logger'
import type { ClipStore } from './ClipStore'

const log = createLogger('voice:cache')

/**
 * Audio Cache — an LRU of synthesized clips keyed by their exact synth inputs
 * (engine + voice + params + text). Recurring lines the assistant says a lot —
 * "Good morning.", "Searching…", "Done." — are then instant on repeat, with no
 * model inference at all. Bounded by BOTH entry count and total bytes so it can
 * never grow unbounded.
 *
 * With a {@link ClipStore} attached it is two-tier: memory in front of a durable
 * store. That matters because the in-memory tier is empty at every launch, so on
 * its own it could only ever help the SECOND occurrence of a line within one
 * session — while the lines that most need to be instant (the warm-up phrases
 * and the thinking backchannel) are the same on every single run. Disk hits are
 * promoted into memory, so a phrase costs one file read per session at most.
 */
/** Node's shared Buffer pool size (8 KiB); buffers larger than this own their slab. */
const BUFFER_POOL_THRESHOLD = 8192

/**
 * Real memory footprint retained by a cached Buffer. If a caller slices a small
 * view out of a large dedicated ArrayBuffer (> 8 KiB), retaining the view keeps
 * the entire backing ArrayBuffer alive in memory — count that retained size
 * against the byte budget so PCM slices cannot silently blow past `maxBytes`.
 */
export function retainedBufferBytes(buf: Buffer): number {
  const backing = buf.buffer?.byteLength ?? buf.byteLength
  if (backing > BUFFER_POOL_THRESHOLD && backing > buf.byteLength) {
    return backing
  }
  return buf.byteLength
}

interface CacheEntry {
  buf: Buffer
  bytes: number
}

export class AudioCache {
  private readonly map = new Map<string, CacheEntry>()
  private bytes = 0

  constructor(
    private readonly maxEntries = 128,
    private readonly maxBytes = 32 * 1024 * 1024,
    /** Optional durable tier. Omitted → the cache is session-only, as before. */
    private readonly store?: ClipStore
  ) {}

  /** Build a stable cache key from the synth inputs. */
  static key(engine: string, voice: string, speed: number, noise: number, emotion: string, text: string): string {
    return `${engine}|${voice}|${speed.toFixed(2)}|${noise.toFixed(2)}|${emotion}|${text}`
  }

  /** Current entry count and tracked byte footprint vs configured budgets. */
  getStats(): { entries: number; bytes: number; maxEntries: number; maxBytes: number } {
    return {
      entries: this.map.size,
      bytes: this.bytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes
    }
  }

  /**
   * Memory-only lookup. Stays synchronous because the latency-critical callers
   * (the thinking backchannel) must decide "is this instant?" without awaiting —
   * the whole point of that path is that it never waits on I/O.
   */
  get(key: string): Buffer | undefined {
    const hit = this.map.get(key)
    if (hit === undefined) return undefined
    // Refresh recency (Map preserves insertion order).
    this.map.delete(key)
    this.map.set(key, hit)
    return hit.buf
  }

  /**
   * Full lookup: memory, then the durable store. A disk hit is promoted into
   * memory (without being re-written) so it is synchronously available to
   * {@link get} for the rest of the session.
   */
  async load(key: string): Promise<Buffer | undefined> {
    const hot = this.get(key)
    if (hot) return hot
    if (!this.store) return undefined
    const cold = await this.store.read(key)
    if (cold) this.remember(key, cold)
    return cold
  }

  /** Record a freshly synthesized clip in memory AND the durable store. */
  set(key: string, value: Buffer): void {
    if (!this.remember(key, value)) return
    // Fire-and-forget: persisting must never delay the clip reaching the speaker.
    // The store reports its own expected failures; this handler covers a fault in
    // the store itself, which would otherwise be an unhandled rejection.
    this.store?.write(key, value).catch((err) => log.warn('durable clip write failed:', err))
  }

  /** Drop the in-memory tier. The durable tier deliberately survives. */
  clear(): void {
    this.map.clear()
    this.bytes = 0
  }

  /** Memory-tier insert. Returns false when the clip is too big to cache at all. */
  private remember(key: string, value: Buffer): boolean {
    const entryBytes = retainedBufferBytes(value)
    if (entryBytes > this.maxBytes) return false // never cache a single oversized clip
    const existing = this.map.get(key)
    if (existing) {
      this.bytes = Math.max(0, this.bytes - existing.bytes)
      this.map.delete(key)
    }
    this.map.set(key, { buf: value, bytes: entryBytes })
    this.bytes += entryBytes
    this.evict()
    return true
  }

  private evict(): void {
    while ((this.map.size > this.maxEntries || this.bytes > this.maxBytes) && this.map.size > 0) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      const entry = this.map.get(oldest)
      this.map.delete(oldest)
      if (entry) this.bytes = Math.max(0, this.bytes - entry.bytes)
    }
  }
}

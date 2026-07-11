/**
 * Audio Cache — an LRU of synthesized clips keyed by their exact synth inputs
 * (engine + voice + params + text). Recurring lines the assistant says a lot —
 * "Good morning.", "Searching…", "Done." — are then instant on repeat, with no
 * model inference at all. Bounded by BOTH entry count and total bytes so it can
 * never grow unbounded.
 */
export class AudioCache {
  private readonly map = new Map<string, Buffer>()
  private bytes = 0

  constructor(
    private readonly maxEntries = 128,
    private readonly maxBytes = 32 * 1024 * 1024
  ) {}

  /** Build a stable cache key from the synth inputs. */
  static key(engine: string, voice: string, speed: number, noise: number, emotion: string, text: string): string {
    return `${engine}|${voice}|${speed.toFixed(2)}|${noise.toFixed(2)}|${emotion}|${text}`
  }

  get(key: string): Buffer | undefined {
    const hit = this.map.get(key)
    if (hit === undefined) return undefined
    // Refresh recency (Map preserves insertion order).
    this.map.delete(key)
    this.map.set(key, hit)
    return hit
  }

  set(key: string, value: Buffer): void {
    if (value.byteLength > this.maxBytes) return // never cache a single oversized clip
    const existing = this.map.get(key)
    if (existing) {
      this.bytes -= existing.byteLength
      this.map.delete(key)
    }
    this.map.set(key, value)
    this.bytes += value.byteLength
    this.evict()
  }

  clear(): void {
    this.map.clear()
    this.bytes = 0
  }

  private evict(): void {
    while ((this.map.size > this.maxEntries || this.bytes > this.maxBytes) && this.map.size > 0) {
      const oldest = this.map.keys().next().value as string | undefined
      if (oldest === undefined) break
      const buf = this.map.get(oldest)
      this.map.delete(oldest)
      if (buf) this.bytes -= buf.byteLength
    }
  }
}

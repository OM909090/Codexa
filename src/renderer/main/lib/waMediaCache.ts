import type { WhatsAppMediaBlob } from '@shared/types'

/**
 * A small cache of already-decoded WhatsApp media blobs, keyed by chat + message.
 *
 * The workspace view mounts one component per media message, and every mount
 * used to fire a fresh `whatsapp:download-media` invoke. In a media-heavy group
 * that is hundreds of parallel invokes: they overrun the IPC rate limit, the
 * guard then locks the whole window out for five minutes, and every attachment
 * in the view ends up showing "Couldn't load". Keeping the decoded blob here
 * means a re-render (or a re-mount after the list re-keys) costs nothing.
 *
 * Bounded on purpose: a blob is a base64 data URL, so a handful of videos
 * would be tens of megabytes of renderer heap. Only small blobs are cached at
 * all, and both the entry count and the total size are capped.
 */

/** Most blobs kept. Oldest entries are evicted first. */
const MAX_ENTRIES = 24
/** Largest single blob worth caching (data URL bytes — ~1.37x the raw file). */
const MAX_ENTRY_BYTES = 4 * 1024 * 1024
/** Largest total cached size. */
const MAX_TOTAL_BYTES = 24 * 1024 * 1024

const cache = new Map<string, WhatsAppMediaBlob>()
let totalBytes = 0

/** Cache key for one attachment: the chat it belongs to plus its WhatsApp id. */
export function waMediaKey(jid: string, waId: string): string {
  return `${jid}|${waId}`
}

/** The cached blob for an attachment, or `null` when it was never loaded. */
export function getWaMedia(key: string): WhatsAppMediaBlob | null {
  const hit = cache.get(key)
  if (!hit) return null
  // Re-insert so the entry becomes the most recently used one.
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

/**
 * Remember a decoded blob. Oversized blobs are dropped rather than cached —
 * a video is not worth keeping in the renderer heap, and the download cap
 * (not the cache) is what keeps a busy group from stampeding the bridge.
 */
export function putWaMedia(key: string, blob: WhatsAppMediaBlob): void {
  const size = blob.dataUrl.length
  if (size > MAX_ENTRY_BYTES) return
  const existing = cache.get(key)
  if (existing) totalBytes -= existing.dataUrl.length
  cache.set(key, blob)
  totalBytes += size
  while (cache.size > MAX_ENTRIES || (totalBytes > MAX_TOTAL_BYTES && cache.size > 1)) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    const evicted = cache.get(oldest.value)
    cache.delete(oldest.value)
    if (evicted) totalBytes -= evicted.dataUrl.length
  }
}

/** Drop everything (used by tests and by a full workspace reset). */
export function clearWaMediaCache(): void {
  cache.clear()
  totalBytes = 0
}

/** Cached entry count — diagnostics and tests. */
export function waMediaCacheSize(): number {
  return cache.size
}

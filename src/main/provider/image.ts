/**
 * Provider image normalization.
 *
 * Vision providers (Anthropic / Bedrock Claude, OpenAI-compatible gateways)
 * validate that an image's DECLARED media type matches its ACTUAL bytes, and
 * accept only a small set of formats. A mislabeled or unsupported image is
 * rejected with a 400 — and some gateways then enter a multi-minute COOLDOWN
 * during which every subsequent request (even valid text) fails. To make sure
 * we never trip that, we sniff the real type from the magic bytes and:
 *
 *   • pass PNG / JPEG through with the CORRECT media type (fixing any mislabel
 *     — this alone fixes the confirmed IMAGE_MIME_MISMATCH trigger);
 *   • transcode GIF / WebP / BMP / anything else decodable to PNG via Electron's
 *     `nativeImage`, so the declared type always matches the bytes;
 *   • drop anything we can't decode (returns null → caller omits it + notes),
 *     rather than sending bytes that would trip the provider.
 *
 * `nativeImage` is an Electron main API. It is loaded through a GUARDED dynamic
 * import so this module also works under vitest/node (where transcoding is
 * unavailable): the pure PNG/JPEG passthrough — which is the confirmed
 * mismatch fix — still works everywhere; only the exotic-format transcode
 * degrades to "drop" when Electron isn't present.
 */

/** Media types a provider accepts verbatim (declared must equal sniffed). */
const PASSTHROUGH_TYPES = new Set(['image/png', 'image/jpeg'])

export interface ProviderImage {
  /** Media type that MATCHES the actual bytes (never the caller's label). */
  mediaType: string
  /** Base64 payload (no `data:` prefix). */
  base64: string
}

/**
 * Sniff the true image media type from magic bytes. NEVER trusts a caller's
 * declared type. Returns null when the bytes aren't a recognized image.
 */
export function sniffImageType(buf: Buffer): string | null {
  if (buf.length < 12) return null
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  // GIF: "GIF8"
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif'
  // WebP: "RIFF"...."WEBP"
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp'
  }
  // BMP: "BM"
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp'
  return null
}

/** Parse a base64 `data:` URL into its declared media type + decoded bytes. */
function parseDataUrl(url: string): { declared: string; buf: Buffer } | null {
  const m = /^data:([^;,]*);base64,(.*)$/is.exec(url)
  if (!m) return null
  const declared = (m[1] ?? '').toLowerCase()
  const payload = m[2] ?? ''
  // Buffer.from(..'base64') is lenient and never throws; guard on the decoded
  // length so a blank/failed capture (empty payload) is dropped, not sent.
  const buf = Buffer.from(payload, 'base64')
  if (buf.length < 8) return null
  return { declared, buf }
}

/**
 * SYNCHRONOUS normalization used by the pure wire builders. Accepts only
 * already-provider-safe formats (PNG/JPEG), returning them with the media type
 * corrected to the sniffed bytes. Returns null for anything else — those are
 * expected to have been transcoded up front by {@link normalizeImageUrl}; if
 * one still reaches here it is dropped rather than risking a provider 400.
 */
export function dataUrlToProviderImage(url: string): ProviderImage | null {
  const parsed = parseDataUrl(url)
  if (!parsed) return null
  const sniffed = sniffImageType(parsed.buf)
  if (sniffed && PASSTHROUGH_TYPES.has(sniffed)) {
    return { mediaType: sniffed, base64: parsed.buf.toString('base64') }
  }
  return null
}

/** Cached `nativeImage` handle: `undefined` = not tried, `null` = unavailable. */
type NativeImageStatic = { createFromBuffer(b: Buffer): { isEmpty(): boolean; toPNG(): Buffer } }
let nativeImageCache: NativeImageStatic | null | undefined

/** Load Electron's `nativeImage` defensively (absent under vitest/node). */
async function getNativeImage(): Promise<NativeImageStatic | null> {
  if (nativeImageCache !== undefined) return nativeImageCache
  try {
    const mod = (await import('electron')) as unknown as {
      nativeImage?: NativeImageStatic
      default?: { nativeImage?: NativeImageStatic }
    }
    nativeImageCache = mod.nativeImage ?? mod.default?.nativeImage ?? null
  } catch {
    nativeImageCache = null
  }
  return nativeImageCache
}

/** Transcode arbitrary decodable image bytes to PNG. Null when Electron's
 *  decoder is unavailable or the bytes can't be decoded. */
async function transcodeToPng(buf: Buffer): Promise<Buffer | null> {
  const ni = await getNativeImage()
  if (!ni) return null
  try {
    const img = ni.createFromBuffer(buf)
    if (img.isEmpty()) return null
    const png = img.toPNG()
    return png.length > 0 ? png : null
  } catch {
    return null
  }
}

/**
 * ASYNC full normalization for one image URL, run up front (before the request
 * body is built):
 *   • http(s) URL   → returned as-is (the provider fetches it);
 *   • PNG/JPEG data → corrected data: URL (media type matched to bytes);
 *   • other data    → transcoded to a PNG data: URL via `nativeImage`;
 *   • undecodable / non-image → null (caller omits it).
 */
export async function normalizeImageUrl(url: string): Promise<string | null> {
  if (/^https?:\/\//i.test(url)) return url
  const parsed = parseDataUrl(url)
  if (!parsed) return null
  const sniffed = sniffImageType(parsed.buf)
  if (sniffed && PASSTHROUGH_TYPES.has(sniffed)) {
    return `data:${sniffed};base64,${parsed.buf.toString('base64')}`
  }
  const png = await transcodeToPng(parsed.buf)
  return png ? `data:image/png;base64,${png.toString('base64')}` : null
}

/** SYNC variant of {@link normalizeImageUrl} for the OpenAI wire path: keeps
 *  http(s) URLs, corrects PNG/JPEG data URLs, drops everything else (already
 *  transcoded up front). */
export function providerImageUrlSync(url: string): string | null {
  if (/^https?:\/\//i.test(url)) return url
  const img = dataUrlToProviderImage(url)
  return img ? `data:${img.mediaType};base64,${img.base64}` : null
}

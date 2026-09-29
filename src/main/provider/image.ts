/**
 * Provider image normalization.
 *
 * Vision providers (Anthropic / Bedrock Claude, OpenAI-compatible gateways)
 * validate that an image's DECLARED media type matches its ACTUAL bytes, accept
 * only a small set of formats, AND reject images that exceed their size /
 * dimension limits. Any of these is a hard 400 — and some gateways then enter a
 * multi-minute COOLDOWN during which every subsequent request (even valid text)
 * fails. To make sure we never trip that, we sniff the real type from the magic
 * bytes and, up front (before the request body is built):
 *
 *   • pass PNG / JPEG through with the CORRECT media type (fixing any mislabel
 *     — the confirmed IMAGE_MIME_MISMATCH trigger) WHEN they are already within
 *     the size/dimension budget;
 *   • DOWNSCALE + re-encode any image whose longest edge or decoded byte size
 *     exceeds the budget — a full-resolution / multi-monitor screenshot or a
 *     large pasted photo is the confirmed IMAGE_FORMAT_UNSUPPORTED ("could not
 *     process image") trigger on strict gateways;
 *   • transcode GIF / WebP / BMP / anything else decodable to PNG (also bounded)
 *     so the declared type always matches the bytes;
 *   • drop anything we can't decode (returns null → caller omits it + notes),
 *     rather than sending bytes that would trip the provider.
 *
 * `nativeImage` is an Electron main API. It is loaded through a GUARDED dynamic
 * import so this module also works under vitest/node (where transcoding and
 * resizing are unavailable): the pure PNG/JPEG passthrough — the confirmed
 * mismatch fix — still works everywhere; only the resize / exotic-format
 * transcode degrades to "ship the original bytes" (passthrough) or "drop"
 * (exotic) when Electron isn't present, so a bad image is never emitted.
 *
 * Every DROP (a `null` return) is logged with a concrete reason — an omitted
 * image is surfaced to the user as a notice, and this log is what turns that
 * notice from a mystery ("couldn't be converted") into something diagnosable
 * (unreadable bytes vs unsupported format vs remote-fetch failure).
 */

import net from 'node:net'
import { createLogger } from '@shared/logger'
import { isPrivateAddress, safeFetchBinary } from '../security/SafeFetch'

const log = createLogger('provider:image')

/** Media types a provider accepts verbatim (declared must equal sniffed). */
const PASSTHROUGH_TYPES = new Set(['image/png', 'image/jpeg'])

/**
 * Longest edge (px) we are willing to send. Anthropic already downsamples
 * anything larger than ~1568px on the long edge, and strict gateways reject
 * very large images outright, so capping here both prevents the rejection and
 * cuts token cost with no perceptible loss. Coordinate tools are unaffected:
 * pointer coordinates are normalized [0,1] and scaled to the LIVE display
 * geometry, not to the resolution of the image we ship to the model.
 */
const MAX_EDGE = 1568

/**
 * Max DECODED image byte size we are willing to send. Providers reject images
 * above ~5MB ("could not process image"); we keep a safety margin below that so
 * the base64-inflated wire payload also stays comfortably within request-size
 * limits.
 */
const MAX_BYTES = 4_500_000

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

/**
 * Parse a base64 `data:` URL into its declared media type + decoded bytes.
 * Lenient by design so we normalize (rather than silently drop) the real-world
 * variants a capture / paste / MCP server can produce:
 *   • media-type PARAMETERS before the `;base64` marker (e.g.
 *     `data:image/png;charset=utf-8;base64,…`) — the strict form only allowed a
 *     bare type and rejected these, sending the raw (unnormalized) URL instead;
 *   • surrounding whitespace and newline-wrapped base64 payloads;
 *   • case-insensitive `data:` / `;base64` markers.
 * Non-base64 data URLs (e.g. `data:image/svg+xml,<svg…>`) are rejected — we only
 * ship base64 image payloads, and SVG/text is not a provider-accepted format.
 */
function parseDataUrl(url: string): { declared: string; buf: Buffer } | null {
  const m = /^\s*data:([^,]*?)(;base64)?,([\s\S]*)$/i.exec(url)
  if (!m) return null
  const isBase64 = Boolean(m[2])
  if (!isBase64) return null
  // Strip any media-type parameters (charset, etc.) — we sniff the real type
  // from the bytes anyway, so the declared value is advisory only.
  const declared = (m[1] ?? '').trim().toLowerCase().split(';')[0] ?? ''
  const payload = m[3] ?? ''
  // Buffer.from(..'base64') is lenient (ignores embedded whitespace/newlines)
  // and never throws; guard on the decoded length so a blank/failed capture
  // (empty payload) is dropped, not sent.
  const buf = Buffer.from(payload, 'base64')
  if (buf.length < 8) return null
  return { declared, buf }
}

/** Assemble a base64 `data:` URL from a media type + raw bytes. */
function toDataUrl(mediaType: string, buf: Buffer): string {
  return `data:${mediaType};base64,${buf.toString('base64')}`
}

/**
 * SYNCHRONOUS normalization used by the pure wire builders. Accepts only
 * already-provider-safe formats (PNG/JPEG), returning them with the media type
 * corrected to the sniffed bytes. Returns null for anything else — those are
 * expected to have been transcoded/downscaled up front by
 * {@link normalizeImageUrl}; if one still reaches here it is dropped rather than
 * risking a provider 400.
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

/** Minimal structural view of Electron's `NativeImage` (only what we use). */
interface NativeImageHandle {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(opts: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): NativeImageHandle
  crop(rect: { x: number; y: number; width: number; height: number }): NativeImageHandle
  getBitmap(): Buffer
  toPNG(): Buffer
  toJPEG(quality: number): Buffer
}
type NativeImageStatic = { createFromBuffer(b: Buffer): NativeImageHandle }

/** Cached `nativeImage` handle: `undefined` = not tried, `null` = unavailable. */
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
  } catch (err) {
    // No Electron nativeImage (unit tests / a headless build). Every image then
    // passes through un-transcoded and un-downscaled, which changes what reaches
    // the provider — so the absence is recorded rather than assumed.
    log.warn('electron nativeImage unavailable — images will not be transcoded/downscaled:', err)
    nativeImageCache = null
  }
  return nativeImageCache
}

/** Decode bytes into a NativeImage, or null when undecodable / empty. */
function decode(ni: NativeImageStatic, buf: Buffer): NativeImageHandle | null {
  try {
    const img = ni.createFromBuffer(buf)
    return img.isEmpty() ? null : img
  } catch (err) {
    // Undecodable bytes. Absorbed on purpose — the caller treats null as "not a
    // usable image" and surfaces a notice — but traced so a systematically
    // undecodable format is diagnosable.
    log.debug('image decode failed:', err)
    return null
  }
}

/** Resize options that scale the LONGEST edge down to {@link MAX_EDGE} while
 *  preserving aspect ratio (nativeImage infers the missing dimension). */
function fitLongEdge(size: { width: number; height: number }): {
  width?: number
  height?: number
  quality: 'better'
} {
  return size.width >= size.height
    ? { width: MAX_EDGE, quality: 'better' }
    : { height: MAX_EDGE, quality: 'better' }
}

/**
 * Re-encode a decoded image into a provider-safe, size-bounded data URL:
 *   • downscale so the longest edge ≤ {@link MAX_EDGE} (skipped when already
 *     smaller — then we only re-encode to shrink an over-{@link MAX_BYTES}
 *     payload);
 *   • prefer PNG (lossless, ideal for UI screenshots); fall back to JPEG when
 *     the PNG is still over the byte budget (photographic content compresses
 *     far better as JPEG).
 * Returns null only when the encoder yields nothing usable.
 */
function reencode(img: NativeImageHandle): string | null {
  const size = img.getSize()
  const scaled = Math.max(size.width, size.height) > MAX_EDGE ? img.resize(fitLongEdge(size)) : img
  const png = scaled.toPNG()
  if (png && png.length > 0 && png.length <= MAX_BYTES) return toDataUrl('image/png', png)
  // PNG missing or still too large → try JPEG, which is dramatically smaller for
  // photos/complex frames.
  const jpeg = scaled.toJPEG(80)
  if (jpeg && jpeg.length > 0) return toDataUrl('image/jpeg', jpeg)
  // Last resort: an oversized PNG is still a VALID image the provider may accept
  // (and is preferable to dropping the frame entirely).
  if (png && png.length > 0) return toDataUrl('image/png', png)
  return null
}

/**
 * Long edge (px) for a screenshot shipped to a VISION model in the desktop /
 * computer-use loop. Computer-use-tuned models (Claude computer use, UI-TARS)
 * localize BEST around ~1280px and gain nothing from a larger frame — a bigger
 * image only costs more image tokens (Anthropic bills roughly w*h/750) and
 * inflates the per-turn payload. Capping here therefore makes every vision turn
 * cheaper AND no less accurate. Deliberately smaller than the generic
 * {@link MAX_EDGE}: this is the hot, many-turn control loop, not a one-off
 * pasted image.
 */
/**
 * Longest-edge cap (px) for a screenshot shipped to a VISION model. Set to the
 * Claude vision ceiling: most models accept at most 1568px on the long edge and
 * DOWNSAMPLE anything larger server-side, so sending more only wastes tokens
 * without adding fidelity (Claude Opus 4.7 goes to 2576px; callers may pass a
 * larger `maxEdge` for such models). To READ small text or click precisely,
 * ZOOM instead — crop a `region` so the area of interest fills the frame at
 * native detail — rather than sending an ever-larger full-screen image.
 */
const SCREENSHOT_VISION_EDGE = 1568

export interface OptimizedFrame {
  /** The (cropped/downscaled + re-encoded) data URL to send to the model. */
  dataUrl: string
  /**
   * Pixel width/height of the frame ACTUALLY produced — the reference a caller
   * uses to map a pixel-style pointer coordinate back to normalized [0,1].
   * Undefined only when the image couldn't be decoded (nativeImage absent /
   * undecodable bytes), in which case the caller falls back to the capture's own
   * reported size.
   */
  width?: number
  height?: number
}

export interface ScreenshotOptimizeOptions {
  /** Longest-edge cap (px). Defaults to {@link SCREENSHOT_VISION_EDGE}. */
  maxEdge?: number
  /**
   * Normalized [0,1] sub-rectangle of the source to CROP to before scaling —
   * the "zoom" path. A small region is sent at high effective resolution so
   * small UI text is legible and a click can be aimed precisely; the CALLER is
   * responsible for remapping the resulting coordinate back to the full screen.
   */
  crop?: { x: number; y: number; width: number; height: number }
}

/** Clamp to the normalized [0,1] range (NaN → 0). */
const clampUnit = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))

/**
 * Optimize a freshly-captured desktop screenshot for a VISION model. Two levers,
 * both aimed at letting the model actually READ the UI and click accurately:
 *   • optional `crop` — zoom into a normalized sub-rectangle at native
 *     resolution (small text becomes legible; a click can be aimed precisely);
 *   • downscale the longest edge to `maxEdge` (default 1568, the Claude ceiling
 *     — the provider downsamples anything larger anyway).
 * The frame is encoded as LOSSLESS PNG when it fits the byte budget (crisp text,
 * the whole point of a screenshot the model must read), falling back to
 * high-quality JPEG for a busy full-screen frame that would otherwise be too
 * large. Click accuracy is unaffected by the scaling: pointer coordinates are
 * normalized and scaled to the LIVE display geometry, never to the frame we
 * ship.
 *
 * Degrades to the ORIGINAL data URL when Electron `nativeImage` is unavailable
 * (unit tests / headless) or the bytes don't decode, so a screenshot is never
 * lost to optimization.
 */
export async function optimizeScreenshotForModel(
  dataUrl: string,
  opts: ScreenshotOptimizeOptions = {}
): Promise<OptimizedFrame> {
  const maxEdge = opts.maxEdge && opts.maxEdge > 0 ? opts.maxEdge : SCREENSHOT_VISION_EDGE
  const ni = await getNativeImage()
  if (!ni) return { dataUrl }
  const parsed = parseDataUrl(dataUrl)
  if (!parsed) return { dataUrl }
  let img = decode(ni, parsed.buf)
  if (!img) return { dataUrl }
  // Zoom: crop to the requested normalized sub-rectangle at native resolution
  // BEFORE any downscale, so the cropped area keeps maximum detail.
  if (opts.crop) {
    const src = img.getSize()
    const x = Math.min(Math.round(clampUnit(opts.crop.x) * src.width), Math.max(0, src.width - 1))
    const y = Math.min(Math.round(clampUnit(opts.crop.y) * src.height), Math.max(0, src.height - 1))
    const w = Math.max(1, Math.min(Math.round(clampUnit(opts.crop.width) * src.width), src.width - x))
    const h = Math.max(1, Math.min(Math.round(clampUnit(opts.crop.height) * src.height), src.height - y))
    try {
      const cropped = img.crop({ x, y, width: w, height: h })
      if (!cropped.isEmpty()) img = cropped
    } catch (err) {
      log.debug('screenshot crop failed; using full frame', err)
    }
  }
  const size = img.getSize()
  const scaled =
    Math.max(size.width, size.height) > maxEdge
      ? img.resize(size.width >= size.height ? { width: maxEdge, quality: 'best' } : { height: maxEdge, quality: 'best' })
      : img
  const out = scaled.getSize()
  // Prefer lossless PNG for crisp text; fall back to high-quality JPEG when a
  // full, busy frame would exceed the byte budget.
  const png = scaled.toPNG()
  if (png && png.length > 0 && png.length <= MAX_BYTES) {
    return { dataUrl: toDataUrl('image/png', png), width: out.width, height: out.height }
  }
  const jpeg = scaled.toJPEG(90)
  if (jpeg && jpeg.length > 0) return { dataUrl: toDataUrl('image/jpeg', jpeg), width: out.width, height: out.height }
  if (png && png.length > 0) return { dataUrl: toDataUrl('image/png', png), width: out.width, height: out.height }
  return { dataUrl, width: size.width, height: size.height }
}

/** A tiny grayscale thumbnail for cheap before/after screen-change detection. */
export interface GrayThumb {
  /** Row-major luma bytes, length = width*height. */
  data: Uint8Array
  width: number
  height: number
}

/** Longest edge (px) of the diff thumbnail. Small on purpose: we only need to
 *  know WHETHER (and roughly WHERE) the screen changed, not pixel detail — a
 *  coarse thumb is fast and ignores sub-pixel/AA noise. */
const DIFF_THUMB_EDGE = 96

/**
 * Downscale a screenshot data URL to a small GRAYSCALE thumbnail for cheap
 * screen-diffing. Returns null when Electron nativeImage is unavailable (unit
 * tests / headless) or the bytes don't decode, so callers skip the diff rather
 * than guessing.
 */
export async function grayscaleThumb(dataUrl: string, edge = DIFF_THUMB_EDGE): Promise<GrayThumb | null> {
  const ni = await getNativeImage()
  if (!ni) return null
  const parsed = parseDataUrl(dataUrl)
  if (!parsed) return null
  const img = decode(ni, parsed.buf)
  if (!img) return null
  const size = img.getSize()
  const scaled =
    Math.max(size.width, size.height) > edge
      ? img.resize(size.width >= size.height ? { width: edge } : { height: edge })
      : img
  const { width, height } = scaled.getSize()
  const bmp = scaled.getBitmap() // BGRA, length = width*height*4
  if (!bmp || width <= 0 || height <= 0 || bmp.length < width * height * 4) return null
  const data = new Uint8Array(width * height)
  for (let p = 0, i = 0; p < width * height; p++, i += 4) {
    // BGRA → Rec.601 luma. Buffer indexes are bytes; guard for the compiler.
    const b = bmp[i] ?? 0
    const g = bmp[i + 1] ?? 0
    const r = bmp[i + 2] ?? 0
    data[p] = (r * 0.299 + g * 0.587 + b * 0.114) | 0
  }
  return { data, width, height }
}

/**
 * Compare two grayscale thumbnails: the fraction of pixels differing by more
 * than `threshold`, plus the NORMALIZED [0,1] bounding box of the changed
 * region (null when nothing changed). Pure + synchronous so it is unit-testable
 * without Electron. Thumbnails of different sizes (a resolution change) count as
 * a full-frame change.
 */
export function diffThumbs(
  a: GrayThumb,
  b: GrayThumb,
  threshold = 16
): { changedFraction: number; bbox: { x: number; y: number; width: number; height: number } | null } {
  if (a.width !== b.width || a.height !== b.height || a.width <= 0 || a.height <= 0) {
    return { changedFraction: 1, bbox: { x: 0, y: 0, width: 1, height: 1 } }
  }
  const { width, height } = a
  let changed = 0
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (Math.abs((a.data[i] ?? 0) - (b.data[i] ?? 0)) > threshold) {
        changed++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (changed === 0 || maxX < 0) return { changedFraction: 0, bbox: null }
  return {
    changedFraction: changed / (width * height),
    bbox: {
      x: minX / width,
      y: minY / height,
      width: (maxX - minX + 1) / width,
      height: (maxY - minY + 1) / height
    }
  }
}

/** Decode a base64 data URL to its raw image bytes (any format), or null. */
export function dataUrlToBytes(dataUrl: string): Buffer | null {
  const parsed = parseDataUrl(dataUrl)
  return parsed ? parsed.buf : null
}

/**
 * Crop a screenshot data URL to a normalized [0,1] sub-rectangle at NATIVE
 * resolution (no downscale — OCR accuracy needs the full detail) and return the
 * PNG bytes + pixel size. Null when Electron nativeImage is unavailable (unit
 * tests / headless) or the bytes don't decode — the caller then OCRs the full
 * frame. Lets the agent OCR just a region of the screen precisely and cheaply.
 */
export async function cropPngNative(
  dataUrl: string,
  region: { x: number; y: number; width: number; height: number }
): Promise<{ buf: Buffer; width: number; height: number } | null> {
  const ni = await getNativeImage()
  if (!ni) return null
  const parsed = parseDataUrl(dataUrl)
  if (!parsed) return null
  const img = decode(ni, parsed.buf)
  if (!img) return null
  const src = img.getSize()
  const x = Math.min(Math.round(clampUnit(region.x) * src.width), Math.max(0, src.width - 1))
  const y = Math.min(Math.round(clampUnit(region.y) * src.height), Math.max(0, src.height - 1))
  const w = Math.max(1, Math.min(Math.round(clampUnit(region.width) * src.width), src.width - x))
  const h = Math.max(1, Math.min(Math.round(clampUnit(region.height) * src.height), src.height - y))
  try {
    const cropped = img.crop({ x, y, width: w, height: h })
    if (cropped.isEmpty()) return null
    const png = cropped.toPNG()
    if (!png || png.length === 0) return null
    const out = cropped.getSize()
    return { buf: png, width: out.width, height: out.height }
  } catch (err) {
    log.debug('cropPngNative failed', err)
    return null
  }
}

/** Ceiling on bytes downloaded for a remote image before giving up (pre-decode,
 *  so above the decoded {@link MAX_BYTES} to allow for compressed formats). */
const MAX_REMOTE_FETCH_BYTES = 8_000_000
/** Byte cap handed to `safeFetchBinary`, so the stream is bounded as it is read
 *  rather than after a whole body has already been buffered in memory. */
const MAX_REMOTE_IMAGE_BYTES = MAX_REMOTE_FETCH_BYTES
/** Header+body deadline for a remote image fetch. */
const REMOTE_FETCH_TIMEOUT_MS = 8_000

/**
 * Best-effort SSRF guard: reject loopback / link-local / private / cloud-metadata
 * hosts so a remote image URL can't be used to probe the local network. Operates
 * on the hostname only (a full resolve-and-check is out of scope); combined with
 * the desktop threat model (URLs originate from the user's own agent/history, not
 * arbitrary external input) this blocks the obvious targets.
 */
export function isBlockedImageHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (h === '0.0.0.0' || h === '::1' || h === '::') return true
  if (h === 'metadata.google.internal') return true // cloud metadata endpoint by name
  // Normalise EVERY legal IPv4 spelling to its 32-bit value before deciding.
  //
  // The check used to match only dotted-quad, so `http://127.1/`, `http://2130706433/`,
  // `http://0x7f000001/` and `http://[::ffff:169.254.169.254]/` all sailed past it
  // — and those forms are exactly what an SSRF probe reaches for. `inet_aton`
  // semantics (which is what the OS resolver and curl implement) accept 1-, 2-, 3-
  // and 4-part addresses in decimal, octal or hex, so the guard has to as well.
  const v4 = parseIPv4Any(h) ?? parseIPv4Any(ipv4MappedPart(h) ?? '')
  if (v4 !== null) {
    const a = (v4 >>> 24) & 0xff
    const b = (v4 >>> 16) & 0xff
    if (a === 127 || a === 10 || a === 0) return true // loopback / private / "this host"
    if (a === 169 && b === 254) return true // link-local, incl. 169.254.169.254 metadata
    if (a === 192 && b === 168) return true // private
    if (a === 172 && b >= 16 && b <= 31) return true // private
    if (a >= 224) return true // multicast / reserved
  }
  // IPv6: delegate to the ONE numeric decoder in SafeFetch rather than matching
  // string prefixes here. The prefix test this replaces (`fc`/`fd`/`fe80`) plus
  // the dotted-only `ipv4MappedPart` above missed every other spelling —
  // `[0:0:0:0:0:0:0:1]` (loopback), `[::ffff:a9fe:a9fe]` (the cloud metadata
  // endpoint in hex), NAT64 and 6to4 all resolved to "not blocked" here even
  // after the same bug was fixed in SafeFetch. Two guards, one rule.
  if (net.isIP(h) !== 0) return isPrivateAddress(h)
  return false
}

/** The embedded IPv4 of an IPv4-mapped/compatible IPv6 literal, e.g. `::ffff:127.0.0.1`. */
function ipv4MappedPart(h: string): string | null {
  const m = /^::(?:ffff:)?((?:\d{1,3}\.){3}\d{1,3})$/.exec(h)
  return m?.[1] ?? null
}

/**
 * Parse any `inet_aton`-style IPv4 spelling into a 32-bit host-order number, or
 * null when the string is not an IPv4 address at all.
 *
 * Accepts 1–4 dot-separated parts, each decimal, octal (`0…`) or hex (`0x…`):
 *   `127.0.0.1` · `127.1` · `2130706433` · `0x7f000001` · `017700000001`
 * The final part absorbs the remaining low-order bytes, which is what makes
 * `127.1` mean 127.0.0.1.
 */
function parseIPv4Any(h: string): number | null {
  if (!h || !/^[0-9a-fx.]+$/i.test(h)) return null
  const parts = h.split('.')
  if (parts.length === 0 || parts.length > 4) return null
  const nums: number[] = []
  for (const raw of parts) {
    if (raw === '') return null
    let n: number
    if (/^0[xX][0-9a-fA-F]+$/.test(raw)) n = parseInt(raw.slice(2), 16)
    else if (/^0[0-7]+$/.test(raw)) n = parseInt(raw.slice(1), 8)
    else if (/^\d+$/.test(raw)) n = parseInt(raw, 10)
    else return null
    if (!Number.isSafeInteger(n) || n < 0) return null
    nums.push(n)
  }
  const last = nums[nums.length - 1]
  if (last === undefined) return null
  // Leading parts are single bytes; the last absorbs the rest of the 32 bits.
  const leading = nums.slice(0, -1)
  if (leading.some((n) => n > 0xff)) return null
  const maxLast = 2 ** (8 * (4 - leading.length))
  if (last >= maxLast) return null
  let value = 0
  for (const n of leading) value = (value << 8) | n
  value = value * maxLast + last
  return value >>> 0
}

/**
 * Fetch + VERIFY a remote image so the provider only ever receives bytes we have
 * CONFIRMED are a supported image. This closes the "pass any http(s) URL straight
 * through" gap: a non-image URL (e.g. an HTML page mistaken for an image) is a
 * hard provider 400 that can trip a cooldown. Bounded by the SSRF host guard, a
 * timeout, and a size cap; the downloaded bytes are then routed through the SAME
 * data-URL normalizer (magic-byte sniff → transcode/downscale). Returns null on
 * ANY failure so the caller simply omits the image (with a notice).
 */
async function normalizeRemoteImage(url: string): Promise<string | null> {
  let hostname: string
  try {
    hostname = new URL(url).hostname
  } catch (err) {
    void err // the warn below is the report; the parse detail adds nothing
    log.warn('remote image dropped: unparseable URL')
    return null
  }
  // Cheap name-based pre-check first: it rejects the obvious literals without a
  // DNS round-trip and gives a precise log line.
  if (isBlockedImageHost(hostname)) {
    log.warn(`remote image dropped: host ${hostname} blocked by the SSRF guard`)
    return null
  }
  try {
    // Through `safeFetchBinary`, NOT a bare `fetch`.
    //
    // `isBlockedImageHost` is a STRING check on the hostname — its own doc comment
    // says a full resolve-and-check is "out of scope" — so `http://evil.test/x.png`
    // whose A record points at 169.254.169.254 passed it. The bare fetch then used
    // `redirect: 'follow'`, so the redirect chain was followed by undici with only
    // a post-hoc re-check of the FINAL url, and the bytes were handed to the LLM.
    // That last part is what makes this more than a probe: the response body is
    // re-encoded into the prompt, so an internal endpoint's contents are exfiltrated
    // to the model.
    //
    // `safeFetchBinary` resolves DNS, rejects any non-public address, PINS the
    // socket to the vetted IP (closing the rebinding window), validates EVERY
    // redirect hop rather than just the last, and enforces a byte cap.
    const res = await safeFetchBinary(url, {
      timeoutMs: REMOTE_FETCH_TIMEOUT_MS,
      maxBytes: MAX_REMOTE_IMAGE_BYTES
    })
    if (res.status < 200 || res.status >= 300) {
      log.warn(`remote image dropped: HTTP ${res.status} fetching ${hostname}`)
      return null
    }
    // Belt-and-braces on the FINAL url. `safeFetchBinary` already validated every
    // hop with a DNS resolve, so this is now a second, cheaper check rather than
    // the only one — which is what it used to be.
    if (res.finalUrl) {
      try {
        if (isBlockedImageHost(new URL(res.finalUrl).hostname)) {
          log.warn('remote image dropped: redirected to a host blocked by the SSRF guard')
          return null
        }
      } catch (err) {
        // An unparseable final URL cannot be re-checked by NAME here; the per-hop
        // DNS validation inside safeFetchBinary already applied, and the
        // content-type + magic-byte checks below still do.
        log.warn('remote image: could not re-check the redirect target host:', err)
      }
    }
    // Reject obvious non-images early via the declared content type (HTML/JSON/…),
    // but never TRUST it — the magic-byte sniff below is authoritative.
    const ctype = res.contentType.toLowerCase().trim()
    if (ctype && !ctype.startsWith('image/')) {
      log.warn(`remote image dropped: non-image content-type "${ctype}" from ${hostname}`)
      return null
    }
    if (res.truncated) {
      log.warn(`remote image dropped: body exceeded the ${MAX_REMOTE_IMAGE_BYTES}-byte cap`)
      return null
    }
    const buf = res.buffer
    if (buf.byteLength === 0 || buf.byteLength > MAX_REMOTE_FETCH_BYTES) {
      log.warn(`remote image dropped: body ${buf.byteLength} bytes is empty or over the ${MAX_REMOTE_FETCH_BYTES}-byte fetch cap`)
      return null
    }
    const sniffed = sniffImageType(buf)
    if (!sniffed) {
      log.warn(`remote image dropped: ${buf.length} bytes from ${hostname} are not a recognized image`)
      return null // not a recognized image → drop, don't gamble
    }
    // Re-enter the data-URL path so remote images get the exact same passthrough
    // / transcode / downscale treatment as pasted or captured ones.
    return await normalizeImageUrl(toDataUrl(sniffed, buf))
  } catch (err) {
    log.warn(`remote image dropped: fetch failed for ${hostname} (${err instanceof Error ? err.message : String(err)})`)
    return null
  }
}

/**
 * ASYNC full normalization for one image URL, run up front (before the request
 * body is built):
 *   • http(s) URL   → FETCHED + verified + normalized to a provider-safe data
 *     URL (or dropped) — never passed through unverified;
 *   • PNG/JPEG data within budget → corrected data: URL (media type matched to
 *     bytes);
 *   • PNG/JPEG data over the size/dimension budget → downscaled + re-encoded;
 *   • other data (GIF/WebP/BMP/…) → transcoded (and bounded) to a PNG/JPEG
 *     data: URL via `nativeImage`;
 *   • undecodable / non-image → null (caller omits it).
 */
export async function normalizeImageUrl(url: string): Promise<string | null> {
  if (/^https?:\/\//i.test(url)) return normalizeRemoteImage(url)
  const parsed = parseDataUrl(url)
  if (!parsed) {
    // Not a base64 `data:` URL (e.g. a non-base64 data URL like `data:image/
    // svg+xml,<svg…>`, a blank/failed capture, or a payload under 8 bytes).
    log.warn(`image dropped: not a decodable base64 data: URL (starts with "${url.slice(0, 24)}", length ${url.length})`)
    return null
  }
  const sniffed = sniffImageType(parsed.buf)
  const ni = await getNativeImage()

  if (sniffed && PASSTHROUGH_TYPES.has(sniffed)) {
    // Already a provider-safe format. Without the native decoder (vitest/node)
    // we can't measure or resize, so ship the bytes with the corrected media
    // type — the confirmed mismatch fix, unchanged from before.
    if (!ni) return toDataUrl(sniffed, parsed.buf)
    const img = decode(ni, parsed.buf)
    // Decode failed but the magic bytes are a real PNG/JPEG → ship as-is.
    if (!img) return toDataUrl(sniffed, parsed.buf)
    const size = img.getSize()
    const withinBudget = Math.max(size.width, size.height) <= MAX_EDGE && parsed.buf.length <= MAX_BYTES
    // Within limits → passthrough the ORIGINAL bytes (no needless re-encode).
    if (withinBudget) return toDataUrl(sniffed, parsed.buf)
    // Oversized → downscale / re-encode; if the encoder somehow yields nothing,
    // fall back to the original bytes rather than dropping the frame.
    return reencode(img) ?? toDataUrl(sniffed, parsed.buf)
  }

  // Exotic / unknown format → must decode to transcode. No decoder available
  // (vitest/node) → drop rather than ship bytes the provider would reject.
  if (!ni) {
    log.warn(
      `image dropped: ${sniffed ?? 'unrecognized bytes'} needs the native decoder to transcode, but it is unavailable (declared "${parsed.declared || 'none'}", ${parsed.buf.length} bytes)`
    )
    return null
  }
  const img = decode(ni, parsed.buf)
  if (!img) {
    log.warn(
      `image dropped: native decoder could not read the bytes (sniffed ${sniffed ?? 'nothing'}, declared "${parsed.declared || 'none'}", ${parsed.buf.length} bytes) — likely corrupt or an unsupported codec`
    )
    return null
  }
  const out = reencode(img)
  if (!out) {
    log.warn(
      `image dropped: re-encode produced no usable PNG/JPEG (sniffed ${sniffed ?? 'unknown'}, ${parsed.buf.length} bytes)`
    )
  }
  return out
}

/** SYNC variant of {@link normalizeImageUrl} for the OpenAI wire path: keeps
 *  http(s) URLs, corrects PNG/JPEG data URLs, drops everything else (already
 *  transcoded/downscaled up front). */
export function providerImageUrlSync(url: string): string | null {
  if (/^https?:\/\//i.test(url)) return url
  const img = dataUrlToProviderImage(url)
  return img ? `data:${img.mediaType};base64,${img.base64}` : null
}

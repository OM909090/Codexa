/**
 * Pure WhatsApp media-pipeline rules.
 *
 * This module owns the constants, MIME guessing, forwarding policy and
 * still-frame extraction used by the bridge and the workspace UI:
 *   • no Electron / service instance / shared DB access
 *   • no side effects other than the explicit ffmpeg child process
 * so it remains unit-testable and auditable in isolation.
 */
import { execFile } from 'node:child_process'
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises'
import { basename, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import type { WhatsAppMediaKind } from '@shared/types'
import { sniffImageType } from '../../provider/image'

/** Cap on an inbound image/doc we download + forward to the model. */
export const MAX_INBOUND_MEDIA_BYTES = 16 * 1024 * 1024
/** Cap on media downloaded for INLINE VIEWING in the workspace (as a data URL).
 *  Larger than the model cap — the owner explicitly asked to see it — but still
 *  bounded so a huge video can't be base64'd into the renderer. */
export const MAX_VIEW_MEDIA_BYTES = 48 * 1024 * 1024
/** Cap on an inbound voice note / audio clip we download + transcribe. */
export const MAX_INBOUND_AUDIO_BYTES = 25 * 1024 * 1024
/** Max age of messages swept for background auto-downloading media (7 days). */
export const MAX_SWEEP_MEDIA_AGE_MS = 7 * 24 * 60 * 60_000
/** Max consecutive media download failures in one chat before stopping sweep on it. */
export const MAX_SWEEP_CONSECUTIVE_FAILURES = 2
/** Bytes of a media file hashed into its `ukg_assets.content_hash`.
 *
 * `ukg_assets.content_hash` is `NOT NULL`, and an asset row is only useful for
 * dedup/lookup if the hash identifies the CONTENT — so it must be computed from
 * bytes. Inbound files are capped at 16 MiB (see
 * {@link MAX_INBOUND_MEDIA_BYTES}), so hashing the WHOLE file is cheap and is
 * what {@link hashMediaBytes} does. The old head-sample trade (hash only the
 * first 1 MiB, mirroring `MultimodalExtractor.hashBytes`) could alias two
 * different files that share a prefix — e.g. two voice notes that start with
 * the same encoder header — so it is no longer used for asset identity.
 * Kept exported for existing importers; new code must use {@link hashMediaBytes}.
 *
 * @deprecated Hash the full file with {@link hashMediaBytes} instead.
 */
export const ASSET_HASH_SAMPLE_BYTES = 1024 * 1024

/** Full-file SHA-256 of a media buffer — the asset identity hash.
 *
 * Inbound media is capped at 16 MiB and audio at 25 MiB, and callers already
 * hold the whole buffer in memory when they call this, so hashing the whole
 * file costs nothing extra over the old 1 MiB head sample — and unlike the
 * sample it cannot alias two files that share a prefix. */
export function hashMediaBytes(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/** Max bytes of ONE file sent OUTBOUND over a channel (WhatsApp/Telegram).
 *
 * The same ceiling `post_media` enforces for one chat item
 * (`MAX_CHAT_MEDIA_BYTES` in `@shared/attachmentLimits`): generous enough for a
 * short video or a high-resolution photo, bounded enough that one send cannot
 * exhaust memory while the bytes are validated. The bridge's INBOUND cap
 * (`MAX_INBOUND_MEDIA_BYTES`, 16 MiB) is deliberately NOT reused here — it
 * governs downloads, and no verified gateway cap of 12 MiB was found in the
 * code read for Item 5d, so no constant was aligned on an unverified claim. */
export const MAX_SEND_MEDIA_BYTES = 25 * 1024 * 1024

/** Declared send types the validator understands (the WhatsApp send types). */
export type SendMediaType = 'image' | 'video' | 'document' | 'audio' | 'sticker' | 'gif' | 'voice'

/**
 * Sniff a media MIME from magic bytes. Images reuse {@link sniffImageType}
 * (never the extension or a declared label); the remaining families are a
 * small magic table — there is no general-purpose sniffer elsewhere in the
 * codebase (`guessMediaMime` is extension-based only), so this extends the
 * image sniffer rather than replacing it. Returns null for unrecognized bytes
 * (a document may still be one — see {@link sniffMatchesDeclared}).
 *
 * Notes: an EBML header cannot distinguish WebM from Matroska, so both read
 * as `video/webm` — the family check is what matters, not the container name.
 * An MP4-container audio file (`ftyp` brand `M4A `) reads as `audio/mp4`, not
 * video. SVG is text, so it is recognised by its `<svg` tag, not magic bytes.
 */
export function sniffMediaMime(buf: Buffer): string | null {
  const img = sniffImageType(buf)
  if (img) return img
  // SVG: text-based — an optional BOM/whitespace, then `<svg`.
  const head = buf.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart()
  if (/^<svg[\s>]/.test(head)) return 'image/svg+xml'
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp') {
    return buf.subarray(8, 12).toString('latin1') === 'M4A ' ? 'audio/mp4' : 'video/mp4'
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm'
  if (buf.length >= 3 && buf.subarray(0, 3).toString('latin1') === 'ID3') return 'audio/mpeg'
  if (buf.length >= 2 && buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2)) return 'audio/mpeg'
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === 'OggS') return 'audio/ogg'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WAVE') {
    return 'audio/wav'
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf'
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'application/zip'
  return null
}

/**
 * Does the sniffed MIME fit the DECLARED send type? A `document` may be any
 * file (sending a photo "as a document" is legitimate), so it never fails on
 * type — but every other type must sniff to its own family, and unrecognized
 * bytes fail every non-document type rather than being sent on a guess.
 */
function sniffMatchesDeclared(sniffed: string | null, declared: SendMediaType): boolean {
  if (declared === 'document') return true
  if (!sniffed) return false
  switch (declared) {
    case 'image':
    case 'sticker':
      return sniffed.startsWith('image/')
    case 'gif':
      return sniffed === 'image/gif' || sniffed === 'video/mp4'
    case 'video':
      return sniffed.startsWith('video/')
    case 'audio':
    case 'voice':
      return sniffed.startsWith('audio/')
    default:
      return false
  }
}

/** Decode a `data:` URL to bytes (base64 or percent-encoded), or null. */
function decodeSendDataUrl(s: string, maxBytes = MAX_SEND_MEDIA_BYTES): Buffer | null {
  const trimmed = s.trim()
  const maxEncodedLen = Math.ceil(maxBytes * 1.4) + 256
  if (trimmed.length > maxEncodedLen) return null
  const m = /^data:[^;,]*(?:;charset=[^;,]+)?(;base64)?,(.*)$/is.exec(trimmed)
  if (!m) return null
  try {
    const payload = m[2] ?? ''
    if (m[1]) {
      const approxBytes = Math.floor((payload.replace(/\s+/g, '').length * 3) / 4)
      if (approxBytes > maxBytes + 64) return null
    }
    const bytes = m[1] ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8')
    return bytes.length > 0 ? bytes : null
  } catch (err) {
    void err
    return null
  }
}

export interface ValidateMediaForSendInput {
  /** Local file path (or `file://` URL) or a `data:` URL. An http(s) URL is
   *  skipped as remote — the bridge fetches + caps it, so there is nothing
   *  local to validate. */
  source: string
  /** How the file will appear in the chat (the tool's `type` argument). */
  declaredType: SendMediaType | string
  /** Size cap in bytes (default {@link MAX_SEND_MEDIA_BYTES}). */
  maxBytes?: number
  /** When set, a local path must resolve inside this folder (a chat's own
   *  folder for workers, the owner scope for the master). */
  allowedRoot?: string
  /** When set, the file's full-file SHA-256 must equal the registered asset
   *  hash (`ukg_assets.content_hash`). Omitted ⇒ the hash check is skipped. */
  expectedHash?: string | null
}

export type ValidateMediaForSendResult =
  | { ok: true; size: number; sniffedMime: string | null; hash: string }
  | { ok: true; skipped: 'remote' }
  | { ok: false; reason: string }

/**
 * Pre-send validation for `whatsapp_send_media` / `post_media` (Item 5a):
 * before anything leaves the device, confirm the file EXISTS, sits inside the
 * allowed scope, matches its DECLARED type by magic bytes (never the extension
 * or a label), is within the size cap, and — when the caller supplies the
 * registered hash — is byte-identical to the asset Codexa stored. A failure is
 * a REFUSAL (`{ ok: false, reason }` — the caller surfaces it as an `isError`
 * result), never a silent send of the wrong file.
 *
 * The size check runs on `stat` BEFORE the file is read, so an oversize file
 * is refused without buffering it. The hash is the full-file SHA-256 from
 * {@link hashMediaBytes} (Item 2), never a head sample.
 */
export async function validateMediaForSend(input: ValidateMediaForSendInput): Promise<ValidateMediaForSendResult> {
  const source = (input.source ?? '').trim()
  const maxBytes = input.maxBytes ?? MAX_SEND_MEDIA_BYTES
  const declared = String(input.declaredType ?? '').toLowerCase() as SendMediaType
  if (!source) return { ok: false, reason: 'Refused: no file to send — pass a file path, a data: URL, or a URL.' }
  if (/^https?:/i.test(source)) return { ok: true, skipped: 'remote' }

  let bytes: Buffer
  let displayName: string
  if (/^data:/i.test(source)) {
    const decoded = decodeSendDataUrl(source, maxBytes)
    if (!decoded) {
      return {
        ok: false,
        reason: `Refused: that data: URL is malformed, empty, or exceeds the ${(maxBytes / 1024 / 1024).toFixed(1)} MB limit.`
      }
    }
    bytes = decoded
    displayName = 'inline data'
  } else {
    const p = source.startsWith('file://')
      ? (() => {
          try {
            return new URL(source).pathname
          } catch (err) {
            void err
            return source.replace(/^file:\/\//i, '')
          }
        })()
      : source
    if (input.allowedRoot) {
      const root = resolve(input.allowedRoot)
      const abs = resolve(p)
      if (abs !== root && !abs.startsWith(root + sep)) {
        return {
          ok: false,
          reason: `Refused: "${basename(p)}" is outside the allowed folder for this chat and cannot be sent.`
        }
      }
    }
    let st
    try {
      st = await stat(p)
    } catch (err) {
      void err
      return { ok: false, reason: `Refused: file not found: ${p}` }
    }
    if (!st.isFile()) return { ok: false, reason: `Refused: not a file: ${p}` }
    if (st.size === 0) return { ok: false, reason: `Refused: "${basename(p)}" is empty (0 bytes), so there is nothing to send.` }
    if (st.size > maxBytes) {
      return {
        ok: false,
        reason: `Refused: "${basename(p)}" is ${(st.size / 1024 / 1024).toFixed(1)} MB, over the ${(maxBytes / 1024 / 1024).toFixed(1)} MB limit for one media send.`
      }
    }
    try {
      bytes = await readFile(p)
    } catch (err) {
      void err
      return { ok: false, reason: `Refused: could not read ${p}` }
    }
    displayName = basename(p)
  }
  if (bytes.length === 0) return { ok: false, reason: 'Refused: that file is empty (0 bytes), so there is nothing to send.' }
  if (bytes.length > maxBytes) {
    return {
      ok: false,
      reason: `Refused: "${displayName}" is ${(bytes.length / 1024 / 1024).toFixed(1)} MB, over the ${(maxBytes / 1024 / 1024).toFixed(1)} MB limit for one media send.`
    }
  }
  const sniffed = sniffMediaMime(bytes)
  if (!sniffMatchesDeclared(sniffed, declared)) {
    return {
      ok: false,
      reason:
        `Refused: "${displayName}" is ${sniffed ? `a ${sniffed} file` : 'not a recognized media file'}, ` +
        `not a ${declared} — refusing to send the wrong file. Open it first and pass the file you actually mean.`
    }
  }
  const hash = hashMediaBytes(bytes)
  if (input.expectedHash && input.expectedHash !== hash) {
    return {
      ok: false,
      reason:
        `Refused: "${displayName}" does not match the registered file (hash mismatch) — it may have changed ` +
        `since it was stored. Re-fetch or re-check it instead of sending a different file.`
    }
  }
  return { ok: true, size: bytes.length, sniffedMime: sniffed, hash }
}

/**
 * CROSS-WORKSPACE FILE-SHARING RULE (Item 5c): a file may only move between
 * scopes as a SCOPED COPY into the destination chat's folder — never by
 * handing a raw path across scopes. A raw path into another chat's folder (or
 * the owner's private dir) is refused by the receiving worker's jail, and
 * would leak one chat's files into another's if it were not. So:
 *   • master → worker: copy the file here and pass the CHAT-LOCAL path on.
 *     `WhatsAppBridge.assignWorkerTask` (`scopeRelayFiles`) does this for
 *     relay files: it reads the relay row, validates + copies each file, and
 *     rewrites the instruction paths before the worker turn starts. The copy
 *     is deliberately NOT registered as an asset — a relay copy has no
 *     WhatsApp message id, and `whatsapp_get_media` / `fetchMedia` are
 *     message-id addressed, so inventing one would fabricate provenance.
 *   • any other cross-workspace hand-off: same rule — copy first, then name
 *     the copy. `FileTransferService` captures already follow it (captures
 *     land in the shared transfers dir, which is a granted root, not a
 *     private folder).
 *
 * Copies into `<destChatDir>/media/` (the same folder `fetchMedia` saves
 * inbound media to, so the worker's file tools and `whatsapp_send_media` —
 * whose allowed root for a worker IS its chat folder — can read the copy
 * back). A file already inside that folder is returned as-is (no copy). A same-name file
 * with DIFFERENT bytes gets a suffixed copy — never an overwrite. A same-name
 * file with IDENTICAL bytes is reused (no duplicate copy).
 */
export async function scopeFileForChat(
  sourcePath: string,
  destChatDir: string,
  opts: { subdir?: string } = {}
): Promise<{ path: string; relPath: string; name: string; size: number; copied: boolean }> {
  const destDir = join(destChatDir, opts.subdir ?? 'media')
  const abs = resolve(sourcePath)
  const destRoot = resolve(destDir)
  const relToChat = (p: string): string => relative(resolve(destChatDir), p)
  if (abs === destRoot || abs.startsWith(destRoot + sep)) {
    const st = await stat(abs)
    if (!st.isFile()) throw new Error(`Not a file: ${sourcePath}`)
    return { path: abs, relPath: relToChat(abs), name: basename(abs), size: st.size, copied: false }
  }
  const st = await stat(abs)
  if (!st.isFile()) throw new Error(`Not a file: ${sourcePath}`)
  const safeName = basename(abs).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80) || 'file'
  await mkdir(destDir, { recursive: true })
  let target = join(destDir, safeName)
  try {
    const existing = await stat(target)
    if (existing.isFile()) {
      const [cur, incoming] = await Promise.all([readFile(target), readFile(abs)])
      if (cur.equals(incoming)) {
        return { path: target, relPath: relToChat(target), name: safeName, size: st.size, copied: false }
      }
      const dot = safeName.lastIndexOf('.')
      const stem = dot > 0 ? safeName.slice(0, dot) : safeName
      const ext = dot > 0 ? safeName.slice(dot) : ''
      target = join(destDir, `${stem}-${Date.now().toString(36)}${ext}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    // Target is free — copy to it below.
  }
  await copyFile(abs, target)
  return { path: target, relPath: relToChat(target), name: basename(target), size: st.size, copied: true }
}

/** Normalize the bridge's `media_type` string into our display kind. */
export function mapMediaKind(mediaType: string): WhatsAppMediaKind | undefined {
  switch ((mediaType || '').toLowerCase()) {
    case 'image':
      return 'image'
    case 'video':
    case 'gif':
      return 'video'
    case 'audio':
    case 'ptt':
    case 'voice':
      return 'audio'
    case 'document':
      return 'document'
    case 'sticker':
      return 'sticker'
    default:
      return undefined
  }
}

/** "a photo", "a voice note", "a GIF", … for a bridge media type. */
export function mediaArticle(kind: string): string {
  switch (kind) {
    case 'image':
      return 'a photo'
    case 'audio':
    case 'ptt':
      return 'a voice note'
    case 'gif':
      return 'a GIF'
    case 'sticker':
      return 'a sticker'
    case 'video':
      return 'a video'
    case 'document':
      return 'a document'
    default:
      return `a ${kind}`
  }
}

/** Max still frames extracted from one video (start / middle / end). */
export const MAX_VIDEO_STILL_FRAMES = 3
/** Per-frame ffmpeg timeout (ms) — the same 20 s the single-frame path already used. */
export const STILL_FRAME_TIMEOUT_MS = 20_000
/** ffprobe timeout (ms) for the duration probe — a metadata read, so shorter than a frame render. */
export const VIDEO_DURATION_PROBE_TIMEOUT_MS = 10_000

/**
 * One still frame (PNG) of a video, GIF or (animated) sticker, via ffmpeg, so a
 * vision model can SEE what was sent. Null when ffmpeg is missing or fails —
 * callers then fall back to describing the attachment.
 */
export function extractStillFrame(input: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const out = `${input}.still.png`
    execFile(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', input, '-frames:v', '1', '-vf', 'scale=min(1024\\,iw):-2', out],
      { timeout: STILL_FRAME_TIMEOUT_MS },
      (err) => {
        if (err) {
          resolve(null)
          return
        }
        readFile(out).then(
          (b) => resolve(b.length > 0 ? b : null),
          (readErr) => {
            void readErr
            resolve(null)
          }
        )
      }
    )
  })
}

/**
 * Still frame of a video/GIF/sticker, reusing a previous extraction when the
 * source is unchanged — `<input>.still.png` is only re-run through ffmpeg when
 * the still is missing, empty, or older than the source file (checked via
 * mtime, not the clock: a still written by an earlier extraction of the same
 * bytes is byte-identical). Without this every `fetchMedia` call re-ran ffmpeg
 * on every video, even for a file that had not changed since the last turn.
 */
export async function getCachedStillFrame(input: string): Promise<Buffer | null> {
  const out = `${input}.still.png`
  try {
    const [inStat, outStat] = await Promise.all([stat(input), stat(out)])
    if (outStat.size > 0 && outStat.mtimeMs >= inStat.mtimeMs) {
      const cached = await readFile(out)
      if (cached.length > 0) return cached
    }
  } catch (err) {
    void err
    /* No usable cached still — fall through to extraction. */
  }
  return extractStillFrame(input)
}

/**
 * Probe a video's duration in seconds with ffprobe — the sibling binary of the
 * ffmpeg install `extractStillFrame` already shells out to (no new dependency:
 * there is no ffmpeg/ffprobe npm package in this repo; both are system binaries
 * from the same ffmpeg distribution). Returns null when ffprobe is missing,
 * fails, or reports no usable duration — callers then fall back to the single
 * first frame instead of inventing timestamps.
 */
export function probeVideoDurationSeconds(input: string): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', input],
      { timeout: VIDEO_DURATION_PROBE_TIMEOUT_MS },
      (err, stdout) => {
        if (err) {
          resolve(null)
          return
        }
        const n = parseFloat(String(stdout ?? '').trim())
        resolve(Number.isFinite(n) && n > 0 ? n : null)
      }
    )
  })
}

/**
 * Frame timestamps (seconds) for a video of `durationSeconds`: start / middle /
 * end for clips up to 30 s, first / middle / last for longer ones (the end frame
 * sits 1 s in from the tail so a fade-to-black closing frame is skipped). At most
 * {@link MAX_VIDEO_STILL_FRAMES}, sorted, and de-duplicated — a sub-second clip
 * collapses to its single midpoint rather than three copies of one frame.
 */
export function videoStillTimestamps(durationSeconds: number): number[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return []
  if (durationSeconds < 1) return [Math.round((durationSeconds / 2) * 10) / 10]
  const first = durationSeconds <= 30 ? 0.5 : 1
  const last = durationSeconds <= 30 ? durationSeconds - 0.5 : durationSeconds - 1
  const seen = new Set<string>()
  const out: number[] = []
  for (const t of [first, durationSeconds / 2, last]) {
    const rounded = Math.round(Math.max(0, t) * 10) / 10
    const key = rounded.toFixed(1)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(rounded)
    }
  }
  return out
}

/** On-disk still file for frame `index` (0-based) of a multi-frame extraction. */
export function stillFramePath(input: string, index: number): string {
  return `${input}.still-${index + 1}.png`
}

/** One still frame (PNG) of a video at `seconds`, via ffmpeg (fast `-ss` seek before `-i`). Null on failure. */
function extractStillFrameAt(input: string, seconds: number, out: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-ss', String(seconds), '-i', input, '-frames:v', '1', '-vf', 'scale=min(1024\\,iw):-2', out],
      { timeout: STILL_FRAME_TIMEOUT_MS },
      (err) => {
        if (err) {
          resolve(null)
          return
        }
        readFile(out).then(
          (b) => resolve(b.length > 0 ? b : null),
          (readErr) => {
            void readErr
            resolve(null)
          }
        )
      }
    )
  })
}

/** A cached multi-frame still, fresh only when it is non-empty and no older than the source (mtime, like {@link getCachedStillFrame}). */
async function readFreshStillFrame(input: string, index: number): Promise<Buffer | null> {
  const out = stillFramePath(input, index)
  try {
    const [inStat, outStat] = await Promise.all([stat(input), stat(out)])
    if (outStat.size > 0 && outStat.mtimeMs >= inStat.mtimeMs) {
      const cached = await readFile(out)
      if (cached.length > 0) return cached
    }
  } catch (err) {
    void err
    /* No usable cached frame — the caller extracts it. */
  }
  return null
}

/**
 * Up to {@link MAX_VIDEO_STILL_FRAMES} still frames (PNG) of a video — start,
 * middle and end — so a vision model can see what happens across the clip, not
 * just its opening frame. Duration is probed with ffprobe at extraction time:
 * no duration metadata exists anywhere else in the codebase (no message, store
 * row or asset field carries it), so probing here is the only honest source.
 * When ffprobe is unavailable the timestamps cannot be aimed, so this falls back
 * to the single first frame from {@link extractStillFrame} — never invented
 * timestamps. The extractions run concurrently, each with its own
 * {@link STILL_FRAME_TIMEOUT_MS} timeout, so the wall-clock cost stays ~one
 * frame's worth, not three. Returns whatever frames succeeded (possibly none).
 */
export async function extractStillFrames(input: string): Promise<Buffer[]> {
  const duration = await probeVideoDurationSeconds(input)
  if (duration === null) {
    const single = await extractStillFrame(input)
    return single ? [single] : []
  }
  const stamps = videoStillTimestamps(duration)
  const frames = await Promise.all(stamps.map((t, i) => extractStillFrameAt(input, t, stillFramePath(input, i))))
  return frames.filter((b): b is Buffer => b !== null)
}

/**
 * Still frames of a video, reusing previous extractions when the source is
 * unchanged (same mtime rule as {@link getCachedStillFrame}, per frame). When
 * ffprobe is unavailable, reuses whatever multi-frame stills are already on
 * disk and fresh, and otherwise falls back to the single first frame — so a
 * machine without ffprobe keeps the old behaviour instead of losing video
 * vision entirely.
 */
export async function getCachedStillFrames(input: string): Promise<Buffer[]> {
  const duration = await probeVideoDurationSeconds(input)
  if (duration === null) {
    const existing: Buffer[] = []
    for (let i = 0; i < MAX_VIDEO_STILL_FRAMES; i++) {
      const buf = await readFreshStillFrame(input, i)
      if (buf) existing.push(buf)
    }
    if (existing.length > 0) return existing
    const single = await extractStillFrame(input)
    return single ? [single] : []
  }
  const stamps = videoStillTimestamps(duration)
  const frames = await Promise.all(
    stamps.map(async (t, i) => {
      const cached = await readFreshStillFrame(input, i)
      if (cached) return cached
      return extractStillFrameAt(input, t, stillFramePath(input, i))
    })
  )
  return frames.filter((b): b is Buffer => b !== null)
}

const FORWARDABLE_DOC_MIME =
  /^(application\/pdf|text\/|application\/(json|xml|javascript|typescript|x-yaml|yaml|x-sh)|application\/[a-z0-9.+-]*\+(json|xml))/i

/** Whether a document should be forwarded to the model (PDF/text-like only). */
export function isForwardableWhatsAppDoc(mime: string, name: string): boolean {
  const m = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (m) return FORWARDABLE_DOC_MIME.test(m)
  return /\.(pdf|txt|md|csv|json|xml|ya?ml|log|tsv)$/i.test(name || '')
}

/** Guess a mime type for VIEWING a downloaded attachment — covers image, video,
 *  audio and common document types, falling back to the media kind. */
export function guessMediaMime(fileName: string, kind?: WhatsAppMediaKind): string {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase()
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    '3gp': 'video/3gpp',
    mkv: 'video/x-matroska',
    ogg: 'audio/ogg',
    opus: 'audio/ogg',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    wav: 'audio/wav',
    amr: 'audio/amr',
    pdf: 'application/pdf',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    zip: 'application/zip'
  }
  if (map[ext]) return map[ext]
  switch (kind) {
    case 'image':
      return 'image/jpeg'
    case 'video':
      return 'video/mp4'
    case 'audio':
      return 'audio/ogg'
    case 'sticker':
      return 'image/webp'
    default:
      return 'application/octet-stream'
  }
}

/**
 * Declared send type for a file NAME (extension-based guess via
 * {@link guessMediaMime} — the magic-byte sniff in
 * {@link validateMediaForSend} is the real check, this only picks which family
 * to check against). Unknown extensions read as `document`, which never fails
 * on type. Used when the caller has a name but no declared type — e.g. a
 * relay file being scoped into a worker chat.
 */
export function declaredSendTypeForFile(name: string): SendMediaType {
  const mime = guessMediaMime(name)
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return 'document'
}

/** Coarse media kind from a mime type (for a row we couldn't look up). */
export function kindFromMime(mime: string): WhatsAppMediaKind {
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return 'document'
}

/** Guess a mime type from a filename (defaulting sensibly for images/docs). */
export function guessMime(fileName: string, isImage: boolean): string {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase()
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json'
  }
  return map[ext] ?? (isImage ? 'image/jpeg' : 'application/octet-stream')
}

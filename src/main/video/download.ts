import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'

const log = createLogger('video:download')

/** Result of a download attempt: the saved path, or a human-readable reason. */
export interface DownloadResult {
  ok: boolean
  path?: string
  reason?: string
}

/** Longest a single download may run (a large/slow source must not hang a turn). */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
/** A still image is never huge — cap a direct image fetch defensively. */
const MAX_IMAGE_BYTES = 40 * 1024 * 1024
/** Retries for a rate-limited (429) or transiently-unavailable (503) image GET. */
const IMAGE_MAX_RETRIES = 4
/** A real desktop-browser User-Agent. The default fetch / yt-dlp agent strings are
 *  a common trigger for 403/429 blocks, so we present a normal browser instead. */
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

/** Image extensions we fetch DIRECTLY over HTTP — yt-dlp is built for streaming
 *  media and cannot download a bare image file. */
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif', '.svg', '.tif', '.tiff'])

/** Map an image content-type to a file extension, for images served without a
 *  usable extension (e.g. ChatGPT / Gemini generated-image URLs). Returns null
 *  for a non-image type. */
function imageExtFromContentType(ct: string): string | null {
  const t = (ct.split(';')[0] ?? '').trim().toLowerCase()
  switch (t) {
    case 'image/jpeg':
      return '.jpg'
    case 'image/png':
      return '.png'
    case 'image/webp':
      return '.webp'
    case 'image/gif':
      return '.gif'
    case 'image/bmp':
      return '.bmp'
    case 'image/avif':
      return '.avif'
    case 'image/svg+xml':
      return '.svg'
    case 'image/tiff':
      return '.tiff'
    default:
      return t.startsWith('image/') ? '.png' : null
  }
}

/** Browser-like request headers (UA + Accept + Referer) so a plain fetch is not
 *  singled out for a 403/429. Referer is set to the URL's own origin. */
function browserHeaders(url: string): Record<string, string> {
  const h: Record<string, string> = {
    'User-Agent': BROWSER_UA,
    Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9'
  }
  if (URL.canParse(url)) {
    const u = new URL(url)
    h.Referer = `${u.protocol}//${u.host}/`
  }
  return h
}

/** The origin to send as a Referer to yt-dlp (falls back to the URL itself). */
function refererFor(url: string): string {
  if (URL.canParse(url)) {
    const u = new URL(url)
    return `${u.protocol}//${u.host}/`
  }
  return url
}

/** Parse a Retry-After header (delta-seconds or HTTP-date) into ms, capped at 30s. */
function retryAfterMs(res: Response, fallbackMs: number): number {
  const ra = res.headers.get('retry-after')
  if (ra) {
    const secs = Number(ra)
    if (Number.isFinite(secs)) return Math.min(30_000, Math.max(0, secs * 1000))
    const when = Date.parse(ra)
    if (Number.isFinite(when)) return Math.min(30_000, Math.max(0, when - Date.now()))
  }
  return fallbackMs
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Optional cookies for yt-dlp so it can reach content gated behind a login
 * (Instagram, etc.). Best-effort and OFF unless configured, so a normal download
 * never breaks: set `CODEXA_DOWNLOAD_COOKIES` to a Netscape cookies.txt path, or
 * `CODEXA_DOWNLOAD_COOKIES_BROWSER` to a browser name yt-dlp can read
 * (e.g. `firefox`, `chrome`).
 */
function cookieArgs(): string[] {
  const file = process.env.CODEXA_DOWNLOAD_COOKIES?.trim()
  if (file && existsSync(file)) return ['--cookies', file]
  const browser = process.env.CODEXA_DOWNLOAD_COOKIES_BROWSER?.trim()
  if (browser) return ['--cookies-from-browser', browser]
  return []
}

/** PATH augmented so a GUI-launched app finds ffmpeg (yt-dlp needs it to merge
 *  separate video+audio streams). */
function downloadEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', '/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin', '/snap/bin', '/usr/bin', `${homedir()}/.local/bin`]
  return { ...process.env, PATH: [process.env.PATH ?? '', ...extra].filter(Boolean).join(':') }
}

/**
 * Resolve the `yt-dlp` executable. Prefers the Codexa voice venv (where the app
 * installs it), then the common user/system locations, then bare `yt-dlp` on
 * PATH. Mirrors how the Python runtime resolves its interpreter, so a
 * desktop-launched app with a thin PATH still finds the installed binary.
 */
function resolveYtDlp(): string {
  const candidates = [
    join(homedir(), '.config', 'codexa', 'venv', 'bin', 'yt-dlp'),
    join(homedir(), '.local', 'bin', 'yt-dlp'),
    '/usr/local/bin/yt-dlp',
    '/opt/homebrew/bin/yt-dlp',
    '/usr/bin/yt-dlp',
    '/snap/bin/yt-dlp'
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return 'yt-dlp'
}

/**
 * Fetch a still IMAGE directly over HTTP(S) into `destDir` with the built-in
 * `fetch` (free, no dependency). This is the path for gathering REAL photos from
 * the open web and for saving an AI image opened at its direct URL in the
 * browser (ChatGPT / Gemini / Imagen) — yt-dlp cannot download a bare image.
 *
 * Returns `{ handled: false }` when the URL is clearly NOT an image, so the
 * caller falls back to yt-dlp for video/audio/streaming pages. Never throws.
 */
async function tryImageDownload(url: string, destDir: string): Promise<{ handled: boolean; result?: DownloadResult }> {
  if (!URL.canParse(url)) return { handled: false }
  const urlExt = extname(new URL(url).pathname).toLowerCase()
  const extLooksImage = IMAGE_EXT.has(urlExt)

  // For an extension-less URL, probe the content-type first with a cheap HEAD.
  // If the server rejects HEAD we stay undecided and let the GET below judge.
  let probedType = ''
  if (!extLooksImage) {
    try {
      const head = await fetch(url, { method: 'HEAD', redirect: 'follow', headers: browserHeaders(url), signal: AbortSignal.timeout(20_000) })
      if (head.ok) probedType = head.headers.get('content-type') ?? ''
    } catch (err) {
      log.debug('HEAD probe failed; deciding from GET', err)
    }
    // A definitively non-image content-type → not our job; hand off to yt-dlp.
    if (probedType && !probedType.toLowerCase().startsWith('image/')) return { handled: false }
  }

  const knownImage = extLooksImage || probedType.toLowerCase().startsWith('image/')
  try {
    let res = await fetch(url, { redirect: 'follow', headers: browserHeaders(url), signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
    // Ride out rate limits (429) / transient unavailability (503) with a capped
    // exponential backoff that honours any Retry-After the server sends.
    for (let attempt = 0; (res.status === 429 || res.status === 503) && attempt < IMAGE_MAX_RETRIES; attempt++) {
      const wait = retryAfterMs(res, Math.min(8_000, 500 * 2 ** attempt))
      log.debug(`image HTTP ${res.status}; retry ${attempt + 1}/${IMAGE_MAX_RETRIES} in ${wait}ms`, url)
      await res.arrayBuffer().catch((e) => swallow(e, 'video.image_retry_drain_failed', {})) // drain the error body to free the socket
      await sleep(wait)
      res = await fetch(url, { redirect: 'follow', headers: browserHeaders(url), signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
    }
    if (!res.ok) {
      // Only claim the failure when we already know it is an image; otherwise
      // let yt-dlp try the URL.
      return knownImage ? { handled: true, result: { ok: false, reason: `Image download failed: HTTP ${res.status} ${res.statusText}`.trim() } } : { handled: false }
    }
    const ct = (res.headers.get('content-type') ?? probedType).toLowerCase()
    if (!(extLooksImage || ct.startsWith('image/'))) return { handled: false } // GET revealed a non-image → yt-dlp
    const declared = Number(res.headers.get('content-length') ?? '0')
    if (declared > MAX_IMAGE_BYTES) {
      return { handled: true, result: { ok: false, reason: `Image is too large (${Math.round(declared / 1e6)} MB > ${MAX_IMAGE_BYTES / 1e6} MB).` } }
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength === 0) return { handled: true, result: { ok: false, reason: 'Image download produced an empty file.' } }
    if (buf.byteLength > MAX_IMAGE_BYTES) {
      return { handled: true, result: { ok: false, reason: `Image is too large (${Math.round(buf.byteLength / 1e6)} MB).` } }
    }
    const ext = imageExtFromContentType(ct) ?? (extLooksImage ? urlExt : '.png')
    const out = join(destDir, `dl-${Date.now()}${ext}`)
    await writeFile(out, buf, { mode: 0o600 })
    log.info('downloaded image', out)
    return { handled: true, result: { ok: true, path: out } }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    return knownImage ? { handled: true, result: { ok: false, reason: `Image download failed: ${reason}` } } : { handled: false }
  }
}

/**
 * Download a media file from a direct URL into `destDir`. Still IMAGES are
 * fetched directly with `fetch`; everything else (video/audio, streaming pages)
 * goes through `yt-dlp` (a FREE, open-source downloader). When yt-dlp isn't
 * installed this returns a clear reason instead of throwing. Uses an argument
 * array (never a shell string) so nothing in the URL is shell-interpreted.
 *
 * Only for media the user is authorised to download (their own uploads, licensed
 * or public-domain sources, or references for private analysis). Respect each
 * platform's Terms of Service.
 */
export async function downloadMedia(url: string, destDir: string): Promise<DownloadResult> {
  // 1) Direct IMAGE fetch (real photos, browser-opened AI images). yt-dlp cannot
  //    fetch a bare image, so images are handled here first.
  const img = await tryImageDownload(url, destDir)
  if (img.handled && img.result) return img.result

  // 2) Streaming media (video/audio, YouTube-style pages) via yt-dlp.
  const stamp = `dl-${Date.now()}`
  const template = join(destDir, `${stamp}.%(ext)s`)
  const bin = resolveYtDlp()
  const args = [
    '-f', 'mp4/bv*+ba/best',
    '-o', template,
    '--no-playlist', '--no-progress', '--restrict-filenames',
    // Present as a real browser and ride out rate limits — the biggest causes of
    // the 403/429 blocks the studio was hitting.
    '--user-agent', BROWSER_UA,
    '--referer', refererFor(url),
    '--retries', '10',
    '--fragment-retries', '10',
    '--extractor-retries', '5',
    '--force-ipv4',
    ...cookieArgs(),
    url
  ]
  return new Promise<DownloadResult>((resolve) => {
    execFile(bin, args, { timeout: DOWNLOAD_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: downloadEnv() }, (err, _stdout, stderr) => {
      if (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          resolve({
            ok: false,
            reason: 'yt-dlp is not installed. Install it (pipx install yt-dlp, pip install yt-dlp, or brew install yt-dlp) to download media by URL.'
          })
          return
        }
        const msg = (stderr || err.message || '').toString().trim()
        resolve({ ok: false, reason: `Download failed: ${msg.slice(0, 300)}` })
        return
      }
      // yt-dlp picks the final extension; find the file we just wrote.
      readdir(destDir)
        .then((files) => {
          const match = files.filter((f) => f.startsWith(stamp)).sort().pop()
          resolve(match ? { ok: true, path: join(destDir, match) } : { ok: false, reason: 'Download reported success but produced no file.' })
        })
        .catch((e) => resolve({ ok: false, reason: `Downloaded but could not locate the file: ${e instanceof Error ? e.message : String(e)}` }))
    })
  }).then((r) => {
    if (r.ok) log.info('downloaded media', r.path)
    return r
  })
}

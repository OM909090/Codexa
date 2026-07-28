import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { createLogger } from '@shared/logger'

const log = createLogger('video:ffmpeg')
const execFileP = promisify(execFile)

/**
 * PATH augmented with the common install locations a GUI-launched Electron app
 * does NOT inherit (Homebrew, /usr/local, ~/.local, snap, linuxbrew). Without
 * this, a user whose ffmpeg/ffprobe lives outside /usr/bin sees "not found" ONLY
 * when the app is launched from the desktop (thin PATH), not from a terminal —
 * which shows up as `video_probe` reporting "ffprobe missing" even though the
 * binary is installed.
 */
function ffmpegEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', '/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin', '/snap/bin', `${homedir()}/.local/bin`]
  return { ...process.env, PATH: [process.env.PATH ?? '', ...extra].filter(Boolean).join(':') }
}

/** execFile with the augmented ffmpeg PATH applied to every spawn (see {@link ffmpegEnv}). */
function exec(cmd: string, args: string[], opts: { timeout?: number; maxBuffer?: number } = {}): Promise<{ stdout: string; stderr: string }> {
  return execFileP(cmd, args, { ...opts, env: ffmpegEnv() })
}

/** True when a file exists and has bytes — used to catch "ffmpeg exited 0 but wrote nothing". */
async function nonEmpty(file: string): Promise<boolean> {
  try {
    const s = await stat(file)
    return s.isFile() && s.size > 0
  } catch (err) {
    log.debug('stat failed (frame not written)', file, err)
    return false
  }
}

/**
 * Thin, dependency-free wrapper over the SYSTEM `ffmpeg`/`ffprobe` binaries.
 *
 * The Content Studio renderer shells out to ffmpeg with an ARGUMENT ARRAY (never
 * a shell string), so nothing in a caller-supplied path/filter can be
 * interpreted as a shell metacharacter. ffmpeg is an OPTIONAL native dependency
 * (the app already warns when it is missing — see the dep-check in App.tsx): if
 * it is absent, {@link ensureFfmpeg} fails loudly with an actionable message
 * rather than the renderer pretending it produced a file.
 */

/** Longest a single render may run before we abort it (guards a hung encode). */
const RENDER_TIMEOUT_MS = 10 * 60_000

/** Cache the probe so repeated renders don't re-spawn `ffmpeg -version`. */
let ffmpegAvailable: boolean | undefined

/** True when a runnable system `ffmpeg` is on PATH. Cached after first probe. */
export async function hasFfmpeg(): Promise<boolean> {
  if (ffmpegAvailable !== undefined) return ffmpegAvailable
  try {
    await exec('ffmpeg', ['-version'], { timeout: 8_000 })
    ffmpegAvailable = true
  } catch (err) {
    log.warn('ffmpeg not available on PATH — renders will be blocked until it is installed:', err)
    ffmpegAvailable = false
  }
  return ffmpegAvailable
}

/** The install hint shown when ffmpeg is missing (platform-specific-ish). */
export const FFMPEG_INSTALL_HINT =
  'ffmpeg is required to render video. Install it (Linux: `sudo apt install ffmpeg`, macOS: ' +
  '`brew install ffmpeg`) and try again.'

/** Throw a clear, actionable error when ffmpeg cannot be found. */
export async function ensureFfmpeg(): Promise<void> {
  if (!(await hasFfmpeg())) throw new Error(FFMPEG_INSTALL_HINT)
}

/**
 * Run `ffmpeg` with the given argument array. Adds `-y` (overwrite) and
 * `-loglevel error` up front so a success is quiet and a failure surfaces only
 * the real error text. Returns ffmpeg's stderr (its progress/diagnostic stream).
 * Throws with trimmed stderr on a non-zero exit.
 */
export async function runFfmpeg(args: string[]): Promise<string> {
  const full = ['-y', '-hide_banner', '-loglevel', 'error', ...args]
  log.debug('ffmpeg', full.join(' '))
  try {
    const { stderr } = await exec('ffmpeg', full, {
      timeout: RENDER_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024
    })
    return stderr ?? ''
  } catch (err) {
    const e = err as { stderr?: string; message?: string }
    const detail = (e.stderr || e.message || String(err)).trim().split('\n').slice(-6).join('\n')
    throw new Error(`ffmpeg failed: ${detail}`)
  }
}

/** Human-readable ffmpeg command string for display / manual re-run (not executed). */
export function ffmpegCommandString(args: string[]): string {
  const quote = (a: string): string => (/[\s"'`$|&;<>()]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a)
  return `ffmpeg -y -hide_banner ${args.map(quote).join(' ')}`
}

/**
 * Detect silent ranges in a media file via the free `silencedetect` filter.
 * Runs at the default `info` log level (NOT `-loglevel error`, which would
 * suppress silencedetect's own log lines) against the null muxer, then parses
 * the `silence_start` / `silence_end` pairs from stderr. Used by "find dead
 * space" so the agent can trim gaps. Returns [] on any failure.
 */
export async function detectSilence(
  source: string,
  noiseDb = -30,
  minDurSec = 0.5
): Promise<Array<{ start: number; end: number }>> {
  const args = [
    '-hide_banner',
    '-nostats',
    '-i',
    source,
    '-af',
    `silencedetect=noise=${noiseDb}dB:d=${minDurSec}`,
    '-f',
    'null',
    '-'
  ]
  let stderr = ''
  try {
    const r = await exec('ffmpeg', args, { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
    stderr = r.stderr ?? ''
  } catch (err) {
    // A non-zero exit can still carry the detection log on stderr — parse it.
    stderr = (err as { stderr?: string }).stderr ?? ''
  }
  const ranges: Array<{ start: number; end: number }> = []
  let curStart: number | null = null
  for (const line of stderr.split('\n')) {
    const s = /silence_start:\s*(-?[\d.]+)/.exec(line)
    if (s) {
      curStart = Number.parseFloat(s[1] ?? '')
      continue
    }
    const e = /silence_end:\s*(-?[\d.]+)/.exec(line)
    if (e && curStart != null) {
      const end = Number.parseFloat(e[1] ?? '')
      if (Number.isFinite(curStart) && Number.isFinite(end) && end > curStart) ranges.push({ start: Math.max(0, curStart), end })
      curStart = null
    }
  }
  return ranges
}

/**
 * Detect scene-cut timestamps (seconds) in a media file via the free
 * `select='gt(scene,threshold)'` filter + `showinfo`. Higher threshold = fewer,
 * stronger cuts (0.3–0.5 typical). Parses `pts_time` from showinfo's stderr.
 * Used by "find jump-cuts / scene detection" so the agent can split on cuts.
 * Returns [] on any failure.
 */
export async function detectScenes(source: string, threshold = 0.4): Promise<number[]> {
  const thr = Math.max(0.05, Math.min(0.95, Number.isFinite(threshold) ? threshold : 0.4))
  const args = [
    '-hide_banner',
    '-nostats',
    '-i',
    source,
    '-filter:v',
    `select='gt(scene,${thr})',showinfo`,
    '-f',
    'null',
    '-'
  ]
  let stderr = ''
  try {
    const r = await exec('ffmpeg', args, { timeout: 180_000, maxBuffer: 32 * 1024 * 1024 })
    stderr = r.stderr ?? ''
  } catch (err) {
    stderr = (err as { stderr?: string }).stderr ?? ''
  }
  const cuts: number[] = []
  for (const line of stderr.split('\n')) {
    const m = /pts_time:\s*([\d.]+)/.exec(line)
    if (m) {
      const t = Number.parseFloat(m[1] ?? '')
      if (Number.isFinite(t) && t >= 0) cuts.push(Math.round(t * 1000) / 1000)
    }
  }
  return cuts
}

/**
 * Extract a single frame from a media file at `atSec` to `destPath` (a still
 * image — jpg/png by extension), optionally scaled to `width` (height auto).
 * Free `ffmpeg -ss … -frames:v 1`. Used for posters / thumbnails. Throws with a
 * trimmed ffmpeg error on failure.
 */
export async function extractFrame(source: string, atSec: number, destPath: string, width?: number): Promise<void> {
  const ss = Math.max(0, Number.isFinite(atSec) ? atSec : 0)
  // `-2` keeps the height even (some encoders reject odd dimensions); JPEG is fine either way.
  const vf = width && width > 0 ? ['-vf', `scale=${Math.round(width)}:-2`] : []

  // 1) Fast INPUT seek (cheap on long files). Can overshoot on short clips / land
  //    on a non-decodable point and exit 0 with an EMPTY file — so we verify.
  if (ss > 0) {
    try {
      await runFfmpeg(['-ss', String(ss), '-i', source, '-frames:v', '1', ...vf, '-q:v', '2', destPath])
      if (await nonEmpty(destPath)) return
    } catch (err) {
      log.debug('extractFrame input-seek failed; retrying with output seek', err)
    }
    // 2) OUTPUT seek: decode from the start, then seek — robust for short clips
    //    and odd keyframe layouts.
    try {
      await runFfmpeg(['-i', source, '-ss', String(ss), '-frames:v', '1', ...vf, '-q:v', '2', destPath])
      if (await nonEmpty(destPath)) return
    } catch (err) {
      log.debug('extractFrame output-seek failed; falling back to first frame', err)
    }
  }
  // 3) First frame — the only valid grab for a still image, or a clip shorter
  //    than `ss`. Any real error here (unreadable file, missing ffmpeg) throws.
  await runFfmpeg(['-i', source, '-frames:v', '1', ...vf, '-q:v', '2', destPath])
  if (!(await nonEmpty(destPath))) {
    throw new Error(`ffmpeg produced no frame from "${source}" (no decodable frame at ${ss}s — the file may be empty or an unsupported codec).`)
  }
}

/** Structural media info from `ffprobe` (best-effort; fields omitted when unknown). */
export interface MediaInfo {
  durationSec?: number
  width?: number
  height?: number
  fps?: number
  hasAudio: boolean
  videoCodec?: string
  audioCodec?: string
  sizeBytes?: number
}

/**
 * Probe a media file's structure via `ffprobe` JSON: duration, dimensions, fps,
 * codecs, and whether it has an audio track. Returns null when ffprobe is
 * missing or the file is unreadable. Used by `video_probe` so the agent can
 * inspect a source before editing.
 */
export async function probeMedia(source: string): Promise<MediaInfo | null> {
  try {
    const { stdout } = await exec(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration,size:stream=codec_type,codec_name,width,height,avg_frame_rate', '-of', 'json', source],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }
    )
    const parsed = JSON.parse(stdout || '{}') as {
      format?: { duration?: string; size?: string }
      streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number; avg_frame_rate?: string }>
    }
    const streams = Array.isArray(parsed.streams) ? parsed.streams : []
    const v = streams.find((s) => s.codec_type === 'video')
    const a = streams.find((s) => s.codec_type === 'audio')
    const dur = Number.parseFloat(parsed.format?.duration ?? '')
    const size = Number.parseInt(parsed.format?.size ?? '', 10)
    const info: MediaInfo = { hasAudio: a !== undefined }
    if (Number.isFinite(dur) && dur > 0) info.durationSec = Math.round(dur * 1000) / 1000
    if (v?.width) info.width = v.width
    if (v?.height) info.height = v.height
    const fps = parseFrameRate(v?.avg_frame_rate)
    if (fps) info.fps = fps
    if (v?.codec_name) info.videoCodec = v.codec_name
    if (a?.codec_name) info.audioCodec = a.codec_name
    if (Number.isFinite(size) && size > 0) info.sizeBytes = size
    return info
  } catch (err) {
    // ffprobe missing (a GUI thin-PATH install, or a package that ships ffmpeg
    // but not ffprobe) — fall back to parsing `ffmpeg -i` so probe / fingerprint
    // / QC still work with ffmpeg alone.
    log.debug('ffprobe failed; falling back to ffmpeg -i', source, err)
    return probeViaFfmpeg(source)
  }
}

/**
 * Best-effort {@link MediaInfo} from `ffmpeg -i` when `ffprobe` is unavailable.
 * `ffmpeg -i` with no output map exits non-zero but prints the stream summary to
 * stderr, which we parse. ffmpeg-only, so probing works on installs that ship
 * ffmpeg but not ffprobe. Returns null when even ffmpeg can't read the file.
 */
async function probeViaFfmpeg(source: string): Promise<MediaInfo | null> {
  let stderr = ''
  try {
    const r = await exec('ffmpeg', ['-hide_banner', '-i', source], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 })
    stderr = r.stderr ?? ''
  } catch (err) {
    // Expected: `ffmpeg -i` with no output exits 1 but still prints the info.
    stderr = (err as { stderr?: string }).stderr ?? ''
  }
  if (!stderr) return null
  const info: MediaInfo = { hasAudio: /Stream #\d+:\d+[^\n]*:\s*Audio:/.test(stderr) }
  const d = /Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(stderr)
  if (d) {
    const sec = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number.parseFloat(d[3] ?? '0')
    if (Number.isFinite(sec) && sec > 0) info.durationSec = Math.round(sec * 1000) / 1000
  }
  const v = /Video:\s*([A-Za-z0-9_]+)[^\n]*?,\s*(\d{2,5})x(\d{2,5})/.exec(stderr)
  if (v) {
    info.videoCodec = v[1]
    info.width = Number(v[2])
    info.height = Number(v[3])
  }
  const fps = /(\d+(?:\.\d+)?)\s*fps/.exec(stderr)
  if (fps) info.fps = Math.round(Number.parseFloat(fps[1] ?? '0') * 100) / 100
  const a = /Audio:\s*([A-Za-z0-9_]+)/.exec(stderr)
  if (a) info.audioCodec = a[1]
  return info.durationSec !== undefined || info.width !== undefined || info.hasAudio ? info : null
}

/** Parse an ffprobe `num/den` frame-rate string into fps (rounded to 0.01). */
function parseFrameRate(raw: string | undefined): number | null {
  if (!raw) return null
  const [n, d] = raw.split('/')
  const num = Number.parseFloat(n ?? '')
  const den = Number.parseFloat(d ?? '1')
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null
  const fps = num / den
  return Number.isFinite(fps) && fps > 0 ? Math.round(fps * 100) / 100 : null
}

/** Loudness profile from ffmpeg's `ebur128` filter (EBU R128 / streaming target). */
export interface LoudnessInfo {
  /** Integrated (program) loudness in LUFS. */
  integratedLufs?: number
  /** True peak in dBFS. */
  truePeakDb?: number
  /** Loudness range in LU. */
  lra?: number
}

/** Take the LAST float captured by `re` across `text` (the ebur128 SUMMARY block
 *  prints after the per-frame lines, so the final match is the program value). */
function lastFloat(re: RegExp, text: string): number | undefined {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
  let m: RegExpExecArray | null
  let last: number | undefined
  while ((m = g.exec(text)) !== null) {
    const v = Number.parseFloat(m[1] ?? '')
    if (Number.isFinite(v)) last = v
  }
  return last
}

/**
 * Measure loudness of a media file's audio with ffmpeg's `ebur128` filter
 * (integrated LUFS, true peak, LRA) — free, no extra tools. ffmpeg prints the
 * summary to stderr and exits 0; we parse the final values. Returns null when
 * there's no audio or the values can't be read. Used for QC (Instagram targets
 * ~ -14 LUFS) and for the reference fingerprint's audio profile.
 */
export async function measureLoudness(source: string): Promise<LoudnessInfo | null> {
  let stderr = ''
  try {
    const r = await exec('ffmpeg', ['-hide_banner', '-nostats', '-i', source, '-af', 'ebur128=peak=true', '-f', 'null', '-'], {
      timeout: 180_000,
      maxBuffer: 24 * 1024 * 1024
    })
    stderr = r.stderr ?? ''
  } catch (err) {
    // ffmpeg exits non-zero for some inputs but still prints the summary.
    stderr = (err as { stderr?: string }).stderr ?? ''
  }
  const round1 = (n: number): number => Math.round(n * 10) / 10
  const info: LoudnessInfo = {}
  const i = lastFloat(/I:\s*(-?[\d.]+)\s*LUFS/i, stderr)
  const peak = lastFloat(/Peak:\s*(-?[\d.]+)\s*dBFS/i, stderr)
  const lra = lastFloat(/LRA:\s*(-?[\d.]+)\s*LU\b/i, stderr)
  if (i !== undefined) info.integratedLufs = round1(i)
  if (peak !== undefined) info.truePeakDb = round1(peak)
  if (lra !== undefined) info.lra = round1(lra)
  if (info.integratedLufs === undefined && info.truePeakDb === undefined) return null
  return info
}

/**
 * Probe a media file's duration in seconds via `ffprobe`, or null when it can't
 * be determined (missing binary, image, or unreadable file). Used to auto-fill a
 * clip's duration when the caller omits it.
 */
export async function probeDurationSec(path: string): Promise<number | null> {
  try {
    const { stdout } = await exec(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', path],
      { timeout: 15_000 }
    )
    const n = Number.parseFloat((stdout ?? '').trim())
    return Number.isFinite(n) && n > 0 ? n : null
  } catch (err) {
    log.debug('ffprobe duration failed', path, err)
    return null
  }
}

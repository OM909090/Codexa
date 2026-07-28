import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import { scrubSecretEnv } from '../../security/EnvScrubber'

/**
 * On-screen OCR via the system `tesseract` binary — a lightweight, CPU-only,
 * precise text engine. It is the "Layer 2" perception path: when an app exposes
 * no accessibility elements and vision can't read small/blurry text, OCR reads
 * (and locates, with word-level boxes) the text so the agent can act on it.
 *
 * Shelling out to a native binary keeps this dependency-light (no npm model, no
 * Python) and consistent with the desktop stack (xdotool/import/cua-driver). It
 * degrades gracefully: {@link ocrAvailable} returns false when tesseract isn't
 * installed, so the tool surfaces an install hint instead of crashing.
 */

const log = createLogger('ocr:tesseract')

export interface OcrWord {
  /** Recognized token as tesseract segmented it. */
  text: string
  /** Confidence 0..100 (tesseract `conf`), or -1 when unknown. */
  conf: number
  /** Pixel box within the OCR'd image. */
  left: number
  top: number
  width: number
  height: number
}

/** The OCR engine seam the desktop tool consults (real impl = tesseract). */
export interface OcrEngine {
  available(): Promise<boolean>
  run(png: Buffer): Promise<OcrWord[]>
}

/** Page segmentation mode 11 = "sparse text: find as much text as possible in
 *  no particular order" — the best fit for scattered desktop UI labels. */
const PSM = '11'
const OCR_TIMEOUT_MS = 15_000

/** Augment PATH so `tesseract` resolves under a thin GUI-launch PATH, and scrub
 *  secret-shaped env from the agent-invoked child (parity with desktopEnv). */
function ocrEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', '/opt/homebrew/bin', `${process.env.HOME ?? ''}/.local/bin`]
  const merged = [process.env.PATH ?? '', ...extra].filter(Boolean).join(':')
  return { ...scrubSecretEnv(process.env), PATH: merged }
}

function run(cmd: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, env: ocrEnv(), maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${(stderr && String(stderr).trim()) || err.message}`))
      else resolve(String(stdout))
    })
  })
}

let availableCache: boolean | undefined
/** Whether the `tesseract` binary is on PATH (cached after the first probe). */
export async function ocrAvailable(): Promise<boolean> {
  if (availableCache !== undefined) return availableCache
  try {
    await run('tesseract', ['--version'], 4000)
    availableCache = true
  } catch {
    availableCache = false
  }
  return availableCache
}

/**
 * Parse tesseract TSV output into word boxes. PURE + unit-testable. TSV columns
 * are: level page block par line word left top width height conf text. Word
 * rows are level 5; we keep those with non-empty text and usable confidence.
 */
export function parseTesseractTsv(tsv: string, minConf = 30): OcrWord[] {
  const out: OcrWord[] = []
  for (const line of tsv.split(/\r?\n/)) {
    if (!line || line.startsWith('level\t')) continue // skip header/blank
    const c = line.split('\t')
    if (c.length < 12 || c[0] !== '5') continue // word-level rows only
    const text = (c[11] ?? '').trim()
    if (!text) continue
    const conf = Number(c[10])
    if (Number.isFinite(conf) && conf >= 0 && conf < minConf) continue
    const left = Number(c[6])
    const top = Number(c[7])
    const width = Number(c[8])
    const height = Number(c[9])
    if (![left, top, width, height].every((n) => Number.isFinite(n)) || width <= 0 || height <= 0) continue
    out.push({ text, conf: Number.isFinite(conf) ? conf : -1, left, top, width, height })
  }
  return out
}

/**
 * OCR a PNG buffer → word boxes (pixels in the image). Writes to a temp file
 * (tesseract reads a path) and cleans up. THROWS when `tesseract` is missing or
 * fails — the caller catches and degrades gracefully.
 */
export async function runOcr(png: Buffer): Promise<OcrWord[]> {
  const dir = await mkdtemp(join(tmpdir(), 'codexa-ocr-'))
  const file = join(dir, 'in.png')
  try {
    await writeFile(file, png)
    const tsv = await run('tesseract', [file, 'stdout', '--psm', PSM, 'tsv'], OCR_TIMEOUT_MS)
    return parseTesseractTsv(tsv)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((err) => log.debug('ocr tempdir cleanup failed', err))
  }
}

/** The production OCR engine (system tesseract). */
export const tesseractEngine: OcrEngine = { available: ocrAvailable, run: runOcr }

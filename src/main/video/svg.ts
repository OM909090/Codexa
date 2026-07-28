import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createLogger } from '@shared/logger'
import { python } from '../voice/plugins/pythonRuntime'

const execFileP = promisify(execFile)
const log = createLogger('video:svg')

/** Headless Chromium/Chrome binaries tried in order for SVG rasterization. */
const CHROME_BINS = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'] as const

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p)
    return st.isFile() && st.size > 0
  } catch (err) {
    // Missing = rasterization hasn't produced it (expected on the failure path).
    log.debug('svg output not present', err)
    return false
  }
}

/**
 * Ensure an SVG document declares the target pixel size (and an xmlns), so the
 * rasterizer fills the frame instead of rendering at an intrinsic/zero size.
 * Injects `width`/`height`/`xmlns` into the root `<svg>` tag when missing; wraps
 * a bare markup fragment in a correctly-sized root.
 */
export function ensureSvgSize(svg: string, width: number, height: number): string {
  const s = svg.trim()
  const open = s.match(/<svg\b[^>]*>/i)
  if (!open) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${s}</svg>`
  }
  let tag = open[0]
  if (!/\bxmlns=/i.test(tag)) tag = tag.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  if (!/\bwidth=/i.test(tag)) tag = tag.replace(/<svg\b/i, `<svg width="${width}"`)
  if (!/\bheight=/i.test(tag)) tag = tag.replace(/<svg\b/i, `<svg height="${height}"`)
  return s.replace(open[0], tag)
}

/**
 * Rasterize an SVG file to a PNG at an exact pixel size — FREE and local, no new
 * npm deps. Tries headless Chromium/Chrome first (best fidelity: gradients,
 * SVG filters, system fonts) and falls back to cairosvg in the voice venv (the
 * system libcairo/librsvg are present). Returns which engine ran, or a reason
 * when none is available so the caller can degrade with a clear hint.
 */
export async function rasterizeSvg(
  svgPath: string,
  outPath: string,
  width: number,
  height: number
): Promise<{ ok: boolean; via?: string; reason?: string }> {
  const w = Math.max(16, Math.round(width))
  const h = Math.max(16, Math.round(height))

  // 1) Headless Chromium — highest fidelity, zero extra install.
  for (const bin of CHROME_BINS) {
    const profile = path.join(os.tmpdir(), `codexa-svg-${crypto.randomUUID()}`)
    try {
      await execFileP(
        bin,
        [
          '--headless=new',
          '--disable-gpu',
          '--no-sandbox',
          '--hide-scrollbars',
          '--force-device-scale-factor=1',
          `--user-data-dir=${profile}`,
          `--screenshot=${outPath}`,
          `--window-size=${w},${h}`,
          svgPath
        ],
        { timeout: 90_000 }
      )
      if (await fileExists(outPath)) return { ok: true, via: bin }
    } catch (err) {
      // ENOENT = binary not installed → try the next candidate; log the rest.
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') log.debug(`svg rasterize via ${bin} failed`, err)
    } finally {
      await fs.rm(profile, { recursive: true, force: true }).catch((err) => log.debug('svg temp profile cleanup failed', err))
    }
  }

  // 2) cairosvg in the voice venv (system libcairo/librsvg present).
  try {
    const py = await python()
    if (py) {
      await execFileP(
        py,
        [
          '-c',
          'import cairosvg,sys; cairosvg.svg2png(url=sys.argv[1], write_to=sys.argv[2], output_width=int(sys.argv[3]), output_height=int(sys.argv[4]))',
          svgPath,
          outPath,
          String(w),
          String(h)
        ],
        { timeout: 90_000 }
      )
      if (await fileExists(outPath)) return { ok: true, via: 'cairosvg' }
    }
  } catch (err) {
    log.debug('svg rasterize via cairosvg failed', err)
  }

  return {
    ok: false,
    reason:
      'no SVG rasterizer available — install chromium or google-chrome, or add cairosvg to the voice env ' +
      '(`~/.config/codexa/venv/bin/pip install cairosvg`)'
  }
}

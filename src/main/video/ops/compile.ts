import { createLogger } from '@shared/logger'
import { OP_BY_ID, resolveOpParams, type OpInstance, type OpSpec } from '@shared/studio/ops'

const log = createLogger('video:ops')

/**
 * The op COMPILER: turns a catalogued {@link OpInstance} into an ffmpeg filter
 * fragment.
 *
 * One builder per catalog entry, and nothing else in the render path knows what
 * an effect is — `buildRenderArgs` just splices the compiled fragments into the
 * clip's chain. That is what makes the instruction set extensible: a new
 * capability is one catalog entry plus one builder here, with no changes to the
 * timeline model, the service, the IPC surface, or the agent tools.
 *
 * Contract for every builder:
 *  • return a single ffmpeg filter string (commas allowed for a mini-chain), or
 *    `null` to compile to NOTHING (an op whose params make it a no-op, or which
 *    is missing a required input like a LUT path). Returning null must never
 *    break the surrounding chain.
 *  • never interpolate a caller string unescaped — colours and paths go through
 *    {@link ffColor} / {@link escapePath}.
 *  • stay pure: no I/O, no clock, so the whole catalog is unit-testable and every
 *    fragment can be validated against the real ffmpeg binary.
 */

/** Frame/stream facts a few ops need (e.g. a fade-out timed off the clip end). */
export interface OpContext {
  width: number
  height: number
  fps: number
  /** The clip's duration on the timeline, in seconds. */
  durationSec: number
}

/** Round to 3dp — keeps generated filter strings short and stable for tests. */
function r3(n: number): number {
  return Math.round(n * 1000) / 1000
}

/**
 * Sanitize a colour for a filter argument: `#rrggbb`/`rrggbb`/`0xrrggbb` →
 * `0xrrggbb`, a bare colour name passes, anything else falls back. Prevents a
 * model-supplied value from injecting filter syntax.
 */
function ffColor(input: unknown, fallback = 'black'): string {
  const s = String(input ?? '').trim()
  const hex = /^(?:#|0x)?([0-9a-fA-F]{6})$/.exec(s)
  if (hex) return `0x${hex[1]!.toLowerCase()}`
  if (/^[a-zA-Z]{2,20}$/.test(s)) return s.toLowerCase()
  return fallback
}

/** Escape a filesystem path for use inside a filter argument. */
function escapePath(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:')
}

/** `unsharp` requires an ODD matrix size in [3,23]. */
function oddSize(n: number): number {
  const v = Math.max(3, Math.min(23, Math.round(n)))
  return v % 2 === 0 ? v + 1 : v
}

type P = Record<string, number | boolean | string>
type Builder = (p: P, ctx: OpContext) => string | null

const nm = (p: P, k: string): number => Number(p[k] ?? 0)
const bl = (p: P, k: string): boolean => p[k] === true
const st = (p: P, k: string): string => String(p[k] ?? '')

/** Builders keyed by catalog op id. Parity with the catalog is enforced by test. */
export const OP_BUILDERS: Readonly<Record<string, Builder>> = {
  // ── transform ─────────────────────────────────────────────────────────────
  crop: (p) => {
    const w = r3(nm(p, 'w'))
    const h = r3(nm(p, 'h'))
    if (w >= 1 && h >= 1 && nm(p, 'x') === 0 && nm(p, 'y') === 0) return null
    return `crop=iw*${w}:ih*${h}:iw*${r3(nm(p, 'x'))}:ih*${r3(nm(p, 'y'))}`
  },
  punch_in: (p, ctx) => {
    const f = r3(Math.max(1.001, nm(p, 'factor')))
    // Crop the centre by 1/f, then scale back to the frame so the clip still fits
    // the timeline's canvas (a punch-in must not change output dimensions).
    return `crop=iw/${f}:ih/${f}:(iw-iw/${f})/2:(ih-ih/${f})/2,scale=${ctx.width}:${ctx.height}`
  },
  rotate: (p) => {
    const deg = nm(p, 'degrees')
    if (deg === 0) return null
    return `rotate=${r3((deg * Math.PI) / 180)}:c=${ffColor(st(p, 'fill'))}`
  },
  flip: (p) => {
    const parts: string[] = []
    if (bl(p, 'horizontal')) parts.push('hflip')
    if (bl(p, 'vertical')) parts.push('vflip')
    return parts.length ? parts.join(',') : null
  },
  // `perspective` evaluates its corner expressions with W/H (frame size) — the
  // `iw`/`ih` used elsewhere are NOT in scope here and silently produce a graph
  // that yields zero frames. Caught by the ffmpeg acceptance sweep.
  perspective: (p) =>
    `perspective=x0=W*${r3(nm(p, 'tlx'))}:y0=H*${r3(nm(p, 'tly'))}:` +
    `x1=W*${r3(nm(p, 'trx'))}:y1=H*${r3(nm(p, 'try'))}:` +
    `x2=W*${r3(nm(p, 'blx'))}:y2=H*${r3(nm(p, 'bly'))}:` +
    `x3=W*${r3(nm(p, 'brx'))}:y3=H*${r3(nm(p, 'bry'))}`,
  lens_correct: (p) => {
    if (nm(p, 'k1') === 0 && nm(p, 'k2') === 0) return null
    return `lenscorrection=k1=${r3(nm(p, 'k1'))}:k2=${r3(nm(p, 'k2'))}`
  },

  // ── colour ────────────────────────────────────────────────────────────────
  exposure: (p) => {
    if (nm(p, 'exposure') === 0 && nm(p, 'black') === 0) return null
    return `exposure=exposure=${r3(nm(p, 'exposure'))}:black=${r3(nm(p, 'black'))}`
  },
  levels: (p) => {
    const b = r3(nm(p, 'brightness'))
    const c = r3(nm(p, 'contrast'))
    const s = r3(nm(p, 'saturation'))
    const g = r3(nm(p, 'gamma'))
    if (b === 0 && c === 1 && s === 1 && g === 1) return null
    return `eq=brightness=${b}:contrast=${c}:saturation=${s}:gamma=${g}`
  },
  color_wheels: (p) => {
    const keys: Array<[string, string]> = [
      ['lift_r', 'rs'], ['lift_g', 'gs'], ['lift_b', 'bs'],
      ['gamma_r', 'rm'], ['gamma_g', 'gm'], ['gamma_b', 'bm'],
      ['gain_r', 'rh'], ['gain_g', 'gh'], ['gain_b', 'bh']
    ]
    const set = keys.filter(([k]) => nm(p, k) !== 0)
    if (set.length === 0) return null
    return `colorbalance=${set.map(([k, f]) => `${f}=${r3(nm(p, k))}`).join(':')}`
  },
  curves: (p) => {
    const preset = st(p, 'preset')
    if (!preset || preset === 'none') return null
    return `curves=preset=${preset}`
  },
  temperature: (p) => {
    const k = Math.round(nm(p, 'kelvin'))
    if (k === 6500) return null
    return `colortemperature=temperature=${k}:mix=${r3(nm(p, 'mix'))}`
  },
  vibrance: (p) => {
    if (nm(p, 'intensity') === 0) return null
    return `vibrance=intensity=${r3(nm(p, 'intensity'))}`
  },
  hue_shift: (p) => {
    const h = r3(nm(p, 'degrees'))
    const s = r3(nm(p, 'saturation'))
    if (h === 0 && s === 1) return null
    return `hue=h=${h}:s=${s}`
  },
  lut: (p) => {
    const f = st(p, 'file').trim()
    if (!f) return null
    return `lut3d='${escapePath(f)}'`
  },
  monochrome: (p) => `monochrome=cb=${r3(nm(p, 'cb'))}:cr=${r3(nm(p, 'cr'))}:size=${r3(nm(p, 'size'))}`,
  invert: (p) => (bl(p, 'alpha') ? 'negate=alpha=1' : 'negate'),

  // ── blur & sharpen ────────────────────────────────────────────────────────
  gaussian_blur: (p) => {
    const s = r3(nm(p, 'sigma'))
    if (s <= 0) return null
    return `gblur=sigma=${s}:steps=${Math.max(1, Math.round(nm(p, 'steps')))}`
  },
  box_blur: (p) => `boxblur=luma_radius=${Math.max(1, Math.round(nm(p, 'radius')))}:luma_power=${Math.max(1, Math.round(nm(p, 'power')))}`,
  motion_blur: (p) => {
    const x = Math.max(0, Math.round(nm(p, 'horizontal')))
    const y = Math.max(0, Math.round(nm(p, 'vertical')))
    if (x === 0 && y === 0) return null
    return `avgblur=sizeX=${Math.max(1, x)}:sizeY=${Math.max(1, y)}`
  },
  smart_blur: (p) =>
    `smartblur=luma_radius=${r3(nm(p, 'radius'))}:luma_strength=${r3(nm(p, 'strength'))}:luma_threshold=${Math.round(nm(p, 'threshold'))}`,
  sharpen: (p) => {
    const a = r3(nm(p, 'amount'))
    if (a === 0) return null
    const s = oddSize(nm(p, 'radius'))
    return `unsharp=luma_msize_x=${s}:luma_msize_y=${s}:luma_amount=${a}`
  },
  deband: (p) => {
    const t = r3(nm(p, 'threshold'))
    return `deband=1thr=${t}:2thr=${t}:3thr=${t}:4thr=${t}:range=${Math.round(nm(p, 'range'))}`
  },

  // ── stylize ───────────────────────────────────────────────────────────────
  film_grain: (p) => {
    const s = Math.round(nm(p, 'strength'))
    if (s <= 0) return null
    return `noise=alls=${s}:allf=t+u`
  },
  vignette: (p) => `vignette=angle=${r3(nm(p, 'angle'))}`,
  pixelate: (p) => {
    const s = Math.max(2, Math.round(nm(p, 'size')))
    return `pixelize=width=${s}:height=${s}`
  },
  edges: (p) => `edgedetect=mode=${st(p, 'mode') || 'wires'}:low=${r3(nm(p, 'low'))}:high=${r3(nm(p, 'high'))}`,
  outline: (p) => `sobel=scale=${r3(nm(p, 'scale'))}`,
  glitch_shift: (p) => {
    const v = ['cbh', 'cbv', 'crh', 'crv'].map((k) => Math.round(nm(p, k)))
    if (v.every((n) => n === 0)) return null
    return `chromashift=cbh=${v[0]}:cbv=${v[1]}:crh=${v[2]}:crv=${v[3]}`
  },
  thicken: (p) => {
    const c = Math.max(0, Math.min(255, Math.round(nm(p, 'coordinates'))))
    return `${st(p, 'mode') === 'erode' ? 'erosion' : 'dilation'}=coordinates=${c}`
  },

  // ── keying ────────────────────────────────────────────────────────────────
  chroma_key: (p) =>
    `chromakey=color=${ffColor(st(p, 'color'), '0x00ff00')}:similarity=${r3(nm(p, 'similarity'))}:blend=${r3(nm(p, 'blend'))}`,
  color_key: (p) =>
    `colorkey=color=${ffColor(st(p, 'color'), '0xffffff')}:similarity=${r3(nm(p, 'similarity'))}:blend=${r3(nm(p, 'blend'))}`,
  luma_key: (p) =>
    `lumakey=threshold=${r3(nm(p, 'threshold'))}:tolerance=${r3(nm(p, 'tolerance'))}:softness=${r3(nm(p, 'softness'))}`,
  despill: (p) =>
    `despill=type=${st(p, 'type') === 'blue' ? 'blue' : 'green'}:mix=${r3(nm(p, 'mix'))}:expand=${r3(nm(p, 'expand'))}`,

  // ── time ──────────────────────────────────────────────────────────────────
  frame_interpolate: (p) => {
    const fps = Math.max(12, Math.min(120, Math.round(nm(p, 'fps'))))
    const mode = st(p, 'mode') || 'mci'
    return `minterpolate=fps=${fps}:mi_mode=${mode}`
  },
  fade_in: (p) => {
    const d = r3(Math.max(0.01, nm(p, 'duration')))
    return `fade=t=in:st=0:d=${d}:color=${ffColor(st(p, 'color'))}`
  },
  fade_out: (p, ctx) => {
    const d = r3(Math.max(0.01, nm(p, 'duration')))
    // Timed off the clip's own end, so the caller never has to compute a start.
    const st0 = r3(Math.max(0, (ctx.durationSec || d) - d))
    return `fade=t=out:st=${st0}:d=${d}:color=${ffColor(st(p, 'color'))}`
  },

  // ── audio: levels & pitch ─────────────────────────────────────────────────
  gain: (p) => {
    const db = r3(nm(p, 'db'))
    if (db === 0) return null
    return `volume=${db}dB`
  },
  loudness: (p) =>
    `loudnorm=I=${r3(nm(p, 'lufs'))}:TP=${r3(nm(p, 'peak'))}:LRA=${r3(nm(p, 'range'))}`,
  auto_level: (p) => `dynaudnorm=f=${Math.round(nm(p, 'framelen'))}:p=${r3(nm(p, 'peak'))}`,
  pitch: (p) => {
    const semis = nm(p, 'semitones')
    if (semis === 0) return null
    const rate = Math.max(8000, Math.round(nm(p, 'rate')))
    const ratio = Math.pow(2, semis / 12)
    // Resample up/down to move pitch, then correct the length back with atempo
    // (both stay inside atempo's supported 0.5–2 range for ±12 semitones).
    return `asetrate=${Math.round(rate * ratio)},aresample=${rate},atempo=${r3(1 / ratio)}`
  },
  tempo: (p) => {
    const f = r3(Math.max(0.5, Math.min(2, nm(p, 'factor'))))
    if (f === 1) return null
    return `atempo=${f}`
  },

  // ── audio: repair ─────────────────────────────────────────────────────────
  denoise: (p) => `afftdn=nr=${r3(nm(p, 'reduction'))}:nf=${Math.round(nm(p, 'floor'))}`,
  denoise_nl: (p) => `anlmdn=s=${nm(p, 'strength')}`,
  dehum: (p) => `highpass=f=${Math.round(nm(p, 'frequency'))}:p=${Math.max(1, Math.round(nm(p, 'poles')))}`,
  declick: (p) => `adeclick=t=${r3(nm(p, 'threshold'))}:w=${r3(nm(p, 'window'))}`,
  declip: (p) => `adeclip=t=${r3(nm(p, 'threshold'))}:w=${r3(nm(p, 'window'))}`,
  silence_trim: (p) =>
    `silenceremove=stop_periods=-1:stop_threshold=${Math.round(nm(p, 'threshold_db'))}dB:stop_duration=${r3(nm(p, 'min_duration'))}`,

  // ── audio: effects ────────────────────────────────────────────────────────
  eq: (p) => {
    const g = r3(nm(p, 'gain'))
    if (g === 0) return null
    return `equalizer=f=${Math.round(nm(p, 'frequency'))}:width_type=h:w=${Math.round(nm(p, 'width'))}:g=${g}`
  },
  tone: (p) => {
    const parts: string[] = []
    if (nm(p, 'bass') !== 0) parts.push(`bass=g=${r3(nm(p, 'bass'))}`)
    if (nm(p, 'treble') !== 0) parts.push(`treble=g=${r3(nm(p, 'treble'))}`)
    return parts.length ? parts.join(',') : null
  },
  compressor: (p) =>
    `acompressor=threshold=${r3(nm(p, 'threshold'))}:ratio=${r3(nm(p, 'ratio'))}:attack=${r3(nm(p, 'attack'))}:release=${r3(nm(p, 'release'))}`,
  limiter: (p) =>
    `alimiter=limit=${r3(nm(p, 'limit'))}:attack=${r3(nm(p, 'attack'))}:release=${r3(nm(p, 'release'))}`,
  echo: (p) =>
    `aecho=${r3(nm(p, 'in_gain'))}:${r3(nm(p, 'out_gain'))}:${Math.round(nm(p, 'delay'))}:${r3(nm(p, 'decay'))}`,
  chorus: (p) =>
    `chorus=${r3(nm(p, 'in_gain'))}:${r3(nm(p, 'out_gain'))}:${Math.round(nm(p, 'delay'))}:0.4:${r3(nm(p, 'speed'))}:${r3(nm(p, 'depth'))}`,
  flanger: (p) =>
    `flanger=delay=${r3(nm(p, 'delay'))}:depth=${r3(nm(p, 'depth'))}:speed=${r3(nm(p, 'speed'))}`,
  phaser: (p) =>
    `aphaser=in_gain=${r3(nm(p, 'in_gain'))}:out_gain=${r3(nm(p, 'out_gain'))}:speed=${r3(nm(p, 'speed'))}`,
  stereo_width: (p) =>
    `stereotools=level_in=${r3(nm(p, 'level_in'))}:level_out=${r3(nm(p, 'level_out'))}:balance_out=${r3(nm(p, 'balance'))}`,
  lofi: (p) =>
    `acrusher=bits=${r3(nm(p, 'bits'))}:mix=${r3(nm(p, 'mix'))}:samples=${Math.max(1, Math.round(nm(p, 'samples')))}`
}

/** Compile ONE op instance, or null when it is unknown/disabled/a no-op. */
export function compileOp(inst: OpInstance, ctx: OpContext): string | null {
  if (inst.enabled === false) return null
  const spec: OpSpec | undefined = OP_BY_ID[inst.op]
  if (!spec) return null
  const build = OP_BUILDERS[inst.op]
  if (!build) return null
  try {
    return build(resolveOpParams(spec, inst.params), ctx)
  } catch (err) {
    // A malformed op must never take the render down with it.
    log.warn('op compile failed; skipping', inst.op, err)
    return null
  }
}

/**
 * Compile every op targeting one stream into ordered filter fragments. Order is
 * preserved — an effect stack is not commutative (blur→sharpen ≠ sharpen→blur).
 */
export function compileOps(
  ops: readonly OpInstance[] | undefined,
  target: 'video' | 'audio',
  ctx: OpContext
): string[] {
  if (!ops || ops.length === 0) return []
  const out: string[] = []
  for (const inst of ops) {
    if (OP_BY_ID[inst.op]?.target !== target) continue
    const f = compileOp(inst, ctx)
    if (f) out.push(f)
  }
  return out
}

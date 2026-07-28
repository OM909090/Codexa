/**
 * The Content Studio OPERATION CATALOG — the "rendering OS" instruction set.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 * Every editing capability used to be a hardcoded branch inside
 * `buildRenderArgs` plus a bespoke field on `VideoClip`. That does not scale: a
 * professional surface needs hundreds of primitives, and each one added that way
 * touched the render builder, the timeline type, the service, the contract, and
 * the tool layer — five files per effect, with a filtergraph bug (see the Ken
 * Burns zoompan collapse) able to silently break unrelated clips.
 *
 * Here a capability is DATA: an {@link OpSpec} declares its id, category, target
 * stream, parameters and defaults. A clip carries a list of {@link OpInstance}
 * values, and a single compiler turns them into ffmpeg filter fragments. Adding
 * a primitive = adding one catalog entry + one builder, with zero changes to the
 * timeline model, the service, the IPC surface, or the agent tools.
 *
 * This module is PURE DATA (no functions, no node imports) so it crosses the IPC
 * boundary and is shared by the main-process compiler, the renderer's inspector
 * UI, and the agent's tool schemas — one source of truth for what the studio can
 * do. The ffmpeg builders live beside the compiler in the main process.
 *
 * Everything catalogued here is FREE and runs LOCALLY on CPU via ffmpeg. Ops
 * that need an optional ML runtime are declared with `engine: 'python'` so the
 * caller can degrade with an install hint instead of failing a render.
 */

/** Which stream an operation processes. */
export type OpTarget = 'video' | 'audio'

/** What executes the operation. */
export type OpEngine =
  /** A pure ffmpeg filter — always available wherever ffmpeg is. */
  | 'ffmpeg'
  /** An optional local ML worker (declares its own install hint). */
  | 'python'

/** Rough CPU cost, so the agent (and a cost estimate) can reason before rendering. */
export type OpCost = 'low' | 'medium' | 'high'

/** Functional grouping — drives the catalog census and the inspector's sections. */
export type OpCategory =
  | 'transform'
  | 'color'
  | 'blur'
  | 'stylize'
  | 'key'
  | 'time'
  | 'audio-basic'
  | 'audio-clean'
  | 'audio-fx'

/** Human labels for each category (UI section headers + agent orientation). */
export const OP_CATEGORY_LABELS: Record<OpCategory, string> = {
  transform: 'Transform & framing',
  color: 'Colour & grade',
  blur: 'Blur & sharpen',
  stylize: 'Stylize & texture',
  key: 'Keying & compositing',
  time: 'Time & frames',
  'audio-basic': 'Audio levels & pitch',
  'audio-clean': 'Audio repair',
  'audio-fx': 'Audio effects'
}

/** One tunable parameter of an operation. */
export interface OpParam {
  key: string
  label: string
  type: 'number' | 'boolean' | 'enum' | 'string'
  /** Default applied when the caller omits it (so every op is one-call usable). */
  default: number | boolean | string
  min?: number
  max?: number
  /** Allowed values for `type: 'enum'`. */
  options?: readonly string[]
  /** Short guidance shown to the agent and in the inspector. */
  hint?: string
}

/** A capability the studio can apply to a clip. */
export interface OpSpec {
  id: string
  label: string
  category: OpCategory
  target: OpTarget
  engine: OpEngine
  cost: OpCost
  /** One line telling the agent WHEN to reach for this. */
  summary: string
  params: readonly OpParam[]
}

/** An applied operation on a clip (the timeline's persisted form). */
export interface OpInstance {
  /** Stable instance id, so it can be tuned or removed individually. */
  id: string
  /** The {@link OpSpec.id} being applied. */
  op: string
  /** Caller-supplied parameter values; absent keys fall back to the spec default. */
  params: Record<string, number | boolean | string>
  /** Bypass without deleting (non-destructive A/B). Default true. */
  enabled?: boolean
}

// ── parameter helpers (keep the catalog readable) ────────────────────────────
const num = (key: string, label: string, def: number, min: number, max: number, hint?: string): OpParam => ({
  key, label, type: 'number', default: def, min, max, ...(hint ? { hint } : {})
})
const bool = (key: string, label: string, def = false, hint?: string): OpParam => ({
  key, label, type: 'boolean', default: def, ...(hint ? { hint } : {})
})
const enm = (key: string, label: string, options: readonly string[], def: string, hint?: string): OpParam => ({
  key, label, type: 'enum', options, default: def, ...(hint ? { hint } : {})
})
const str = (key: string, label: string, def = '', hint?: string): OpParam => ({
  key, label, type: 'string', default: def, ...(hint ? { hint } : {})
})

/**
 * The catalog. Ordered by category so the rendered census reads naturally.
 *
 * Every entry here was validated by compiling it with its DEFAULT parameters and
 * running it through the real ffmpeg binary — see `scripts/validate-studio-ops`
 * and the parity test in `src/__tests__/studio-ops.test.ts`.
 */
export const OP_CATALOG: readonly OpSpec[] = [
  // ── transform & framing ───────────────────────────────────────────────────
  {
    id: 'crop', label: 'Crop / reframe', category: 'transform', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Keep a normalized region of the frame — reframe or remove unwanted edges.',
    params: [
      num('x', 'Left', 0, 0, 1), num('y', 'Top', 0, 0, 1),
      num('w', 'Width', 1, 0.01, 1), num('h', 'Height', 1, 0.01, 1)
    ]
  },
  {
    id: 'punch_in', label: 'Punch in', category: 'transform', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Zoom into the centre by a factor and refill the frame — the classic energy cut.',
    params: [num('factor', 'Zoom', 1.15, 1.01, 4)]
  },
  {
    id: 'rotate', label: 'Rotate', category: 'transform', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Rotate by an arbitrary angle (use `flip` for mirroring, transpose for 90° steps).',
    params: [num('degrees', 'Degrees', 0, -360, 360), str('fill', 'Fill colour', 'black')]
  },
  {
    id: 'flip', label: 'Flip / mirror', category: 'transform', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Mirror horizontally and/or vertically.',
    params: [bool('horizontal', 'Horizontal', true), bool('vertical', 'Vertical', false)]
  },
  {
    id: 'perspective', label: 'Perspective correct', category: 'transform', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Pull the four corners to fix keystoning or fake a 3D tilt.',
    params: [
      num('tlx', 'Top-left X', 0, -0.5, 0.5), num('tly', 'Top-left Y', 0, -0.5, 0.5),
      num('trx', 'Top-right X', 1, 0.5, 1.5), num('try', 'Top-right Y', 0, -0.5, 0.5),
      num('blx', 'Bottom-left X', 0, -0.5, 0.5), num('bly', 'Bottom-left Y', 1, 0.5, 1.5),
      num('brx', 'Bottom-right X', 1, 0.5, 1.5), num('bry', 'Bottom-right Y', 1, 0.5, 1.5)
    ]
  },
  {
    id: 'lens_correct', label: 'Lens correction', category: 'transform', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Remove barrel/pincushion distortion from wide-angle or action-cam footage.',
    params: [num('k1', 'Quadratic', -0.15, -1, 1), num('k2', 'Double quadratic', 0, -1, 1)]
  },
  // NOTE — `stabilize` is deliberately ABSENT. ffmpeg's single-pass `deshake`
  // proved NON-DETERMINISTIC on this toolchain (identical args pass, then fail
  // with "Not yet implemented in FFmpeg, patches welcome" during pixel-format
  // negotiation), and an op that intermittently kills an otherwise-good render is
  // worse than a missing one. Proper stabilization is `vidstab`, which needs TWO
  // passes (detect → transform) and therefore multi-pass op support; it lands
  // with that, not as a fragile single filter.

  // ── colour & grade ────────────────────────────────────────────────────────
  {
    id: 'exposure', label: 'Exposure', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Stops of exposure plus a black-point lift — the first stop for under/over-exposed shots.',
    params: [num('exposure', 'Exposure', 0, -3, 3), num('black', 'Black point', 0, -1, 1)]
  },
  {
    id: 'levels', label: 'Brightness / contrast / saturation', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'The everyday grade: brightness, contrast, saturation and gamma in one op.',
    params: [
      num('brightness', 'Brightness', 0, -1, 1), num('contrast', 'Contrast', 1, 0, 3),
      num('saturation', 'Saturation', 1, 0, 3), num('gamma', 'Gamma', 1, 0.1, 10)
    ]
  },
  {
    id: 'color_wheels', label: 'Lift / gamma / gain', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Professional three-way grade: tint the shadows (lift), midtones (gamma) and highlights (gain) per channel.',
    params: [
      num('lift_r', 'Lift R', 0, -1, 1), num('lift_g', 'Lift G', 0, -1, 1), num('lift_b', 'Lift B', 0, -1, 1),
      num('gamma_r', 'Gamma R', 0, -1, 1), num('gamma_g', 'Gamma G', 0, -1, 1), num('gamma_b', 'Gamma B', 0, -1, 1),
      num('gain_r', 'Gain R', 0, -1, 1), num('gain_g', 'Gain G', 0, -1, 1), num('gain_b', 'Gain B', 0, -1, 1)
    ]
  },
  {
    id: 'curves', label: 'Curves preset', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Apply a tone curve — the fastest way to a consistent look.',
    params: [enm('preset', 'Preset', ['none', 'color_negative', 'cross_process', 'darker', 'increase_contrast', 'lighter', 'linear_contrast', 'medium_contrast', 'negative', 'strong_contrast', 'vintage'], 'medium_contrast')]
  },
  {
    id: 'temperature', label: 'White balance', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Shift colour temperature in kelvin — warm a cold shot or cool a yellow one.',
    params: [num('kelvin', 'Temperature (K)', 6500, 1000, 40000), num('mix', 'Mix', 1, 0, 1)]
  },
  {
    id: 'vibrance', label: 'Vibrance', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Boost muted colours while protecting already-saturated ones (kinder than raw saturation).',
    params: [num('intensity', 'Intensity', 0.3, -2, 2)]
  },
  {
    id: 'hue_shift', label: 'Hue shift', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Rotate every hue and scale saturation — for stylized or corrective colour moves.',
    params: [num('degrees', 'Hue rotation', 0, -180, 180), num('saturation', 'Saturation', 1, 0, 3)]
  },
  {
    id: 'lut', label: 'Apply LUT', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Apply a .cube 3D LUT for a film emulation or a brand-consistent look.',
    params: [str('file', 'LUT file (.cube)', '', 'Absolute path to a .cube file.')]
  },
  {
    id: 'monochrome', label: 'Monochrome', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Convert to black and white with a tintable filter position.',
    params: [num('cb', 'Blue-yellow', 0, -1, 1), num('cr', 'Red-green', 0, -1, 1), num('size', 'Filter size', 1, 0.1, 10)]
  },
  {
    id: 'invert', label: 'Invert', category: 'color', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Photographic negative.',
    params: [bool('alpha', 'Include alpha', false)]
  },

  // ── blur & sharpen ────────────────────────────────────────────────────────
  {
    id: 'gaussian_blur', label: 'Gaussian blur', category: 'blur', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Smooth, natural blur — backgrounds, censoring, or a soft-focus look.',
    params: [num('sigma', 'Sigma', 4, 0, 100), num('steps', 'Steps', 1, 1, 6)]
  },
  {
    id: 'box_blur', label: 'Box blur', category: 'blur', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Cheap blocky blur — fastest option when quality is not critical.',
    params: [num('radius', 'Radius', 4, 1, 50), num('power', 'Passes', 1, 1, 6)]
  },
  {
    id: 'motion_blur', label: 'Directional blur', category: 'blur', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Blur along one axis to fake motion or speed.',
    params: [num('horizontal', 'Horizontal', 8, 0, 50), num('vertical', 'Vertical', 0, 0, 50)]
  },
  {
    id: 'smart_blur', label: 'Smart blur', category: 'blur', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Blur flat areas while keeping edges crisp — skin smoothing without mush.',
    params: [num('radius', 'Radius', 3, 0.1, 5), num('strength', 'Strength', 0.6, -1, 1), num('threshold', 'Edge threshold', 20, -30, 30)]
  },
  {
    id: 'sharpen', label: 'Sharpen', category: 'blur', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Unsharp mask — recover detail after scaling or soften-up from compression.',
    params: [num('amount', 'Amount', 1, -2, 5), num('radius', 'Radius', 5, 3, 23)]
  },
  {
    id: 'deband', label: 'Deband', category: 'blur', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Remove banding from gradients and skies (common after heavy compression).',
    params: [num('threshold', 'Threshold', 0.02, 0.00003, 0.5), num('range', 'Range', 16, 1, 64)]
  },

  // ── stylize & texture ─────────────────────────────────────────────────────
  {
    id: 'film_grain', label: 'Film grain', category: 'stylize', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Add analogue grain — hides compression and makes AI-generated frames feel shot.',
    params: [num('strength', 'Strength', 18, 1, 100)]
  },
  {
    id: 'vignette', label: 'Vignette', category: 'stylize', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Darken the edges to pull the eye to the centre.',
    params: [num('angle', 'Amount', 0.8, 0.1, 1.5)]
  },
  {
    id: 'pixelate', label: 'Pixelate', category: 'stylize', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Mosaic blocks — censoring, or a retro/glitch aesthetic.',
    params: [num('size', 'Block size', 16, 2, 128)]
  },
  {
    id: 'edges', label: 'Edge / sketch', category: 'stylize', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Trace outlines for a sketch, comic or blueprint look.',
    params: [enm('mode', 'Mode', ['wires', 'colormix', 'canny'], 'wires'), num('low', 'Low threshold', 0.1, 0, 1), num('high', 'High threshold', 0.4, 0, 1)]
  },
  {
    id: 'outline', label: 'Outline (sobel)', category: 'stylize', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Strong directional edge emphasis — harder and more graphic than edge/sketch.',
    params: [num('scale', 'Scale', 1, 0, 10)]
  },
  {
    id: 'glitch_shift', label: 'Chroma shift (glitch)', category: 'stylize', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Offset the colour channels for a VHS / datamosh / glitch beat.',
    params: [num('cbh', 'Blue X', 6, -50, 50), num('cbv', 'Blue Y', 0, -50, 50), num('crh', 'Red X', -6, -50, 50), num('crv', 'Red Y', 0, -50, 50)]
  },
  {
    id: 'thicken', label: 'Dilate / erode', category: 'stylize', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Morphological grow or shrink — thickens or thins graphic shapes and text.',
    params: [enm('mode', 'Mode', ['dilate', 'erode'], 'dilate'), num('coordinates', 'Coordinates', 255, 0, 255)]
  },

  // ── keying & compositing ──────────────────────────────────────────────────
  {
    id: 'chroma_key', label: 'Chroma key', category: 'key', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Knock out a green/blue screen by chrominance — the standard keyer.',
    params: [str('color', 'Key colour', '0x00ff00'), num('similarity', 'Similarity', 0.3, 0.01, 1), num('blend', 'Blend', 0.1, 0, 1)]
  },
  {
    id: 'color_key', label: 'Colour key', category: 'key', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Knock out a flat RGB colour — best for graphics and solid backgrounds.',
    params: [str('color', 'Key colour', '0xffffff'), num('similarity', 'Similarity', 0.15, 0.01, 1), num('blend', 'Blend', 0, 0, 1)]
  },
  {
    id: 'luma_key', label: 'Luma key', category: 'key', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Key on brightness — drop blacks or whites (great for light-leak overlays).',
    params: [num('threshold', 'Threshold', 0.1, 0, 1), num('tolerance', 'Tolerance', 0.05, 0, 1), num('softness', 'Softness', 0.1, 0, 1)]
  },
  {
    id: 'despill', label: 'Spill suppression', category: 'key', target: 'video', engine: 'ffmpeg', cost: 'medium',
    summary: 'Remove the green/blue bounce a key leaves on hair and shoulders. Use after a keyer.',
    params: [enm('type', 'Screen', ['green', 'blue'], 'green'), num('mix', 'Mix', 0.5, 0, 1), num('expand', 'Expand', 0, 0, 1)]
  },

  // ── time & frames ─────────────────────────────────────────────────────────
  {
    id: 'frame_interpolate', label: 'Smooth / AI interpolation', category: 'time', target: 'video', engine: 'ffmpeg', cost: 'high',
    summary: 'Synthesize in-between frames with motion estimation — smooth slow-mo or a higher frame rate. Slow.',
    params: [num('fps', 'Target fps', 60, 12, 120), enm('mode', 'Mode', ['mci', 'blend', 'dup'], 'mci')]
  },
  {
    id: 'fade_in', label: 'Fade in', category: 'time', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Fade up from a colour at the clip start.',
    params: [num('duration', 'Seconds', 0.5, 0.05, 10), str('color', 'From colour', 'black')]
  },
  {
    id: 'fade_out', label: 'Fade out', category: 'time', target: 'video', engine: 'ffmpeg', cost: 'low',
    summary: 'Fade down to a colour at the clip end (timed from the clip duration).',
    params: [num('duration', 'Seconds', 0.5, 0.05, 10), str('color', 'To colour', 'black')]
  },

  // ── audio: levels & pitch ─────────────────────────────────────────────────
  {
    id: 'gain', label: 'Gain', category: 'audio-basic', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Raise or lower level in decibels.',
    params: [num('db', 'Gain (dB)', 0, -60, 30)]
  },
  {
    id: 'loudness', label: 'Loudness normalize (EBU R128)', category: 'audio-basic', target: 'audio', engine: 'ffmpeg', cost: 'medium',
    summary: 'Normalize to a broadcast/platform target — use -14 LUFS for social.',
    params: [num('lufs', 'Target LUFS', -14, -70, -5), num('peak', 'True peak (dBFS)', -1.5, -9, 0), num('range', 'Loudness range', 11, 1, 20)]
  },
  {
    id: 'auto_level', label: 'Dynamic normalize', category: 'audio-basic', target: 'audio', engine: 'ffmpeg', cost: 'medium',
    summary: 'Even out level moment-to-moment — rescues a recording with wandering distance.',
    params: [num('framelen', 'Frame (ms)', 500, 10, 8000), num('peak', 'Peak', 0.95, 0, 1)]
  },
  {
    id: 'pitch', label: 'Pitch shift', category: 'audio-basic', target: 'audio', engine: 'ffmpeg', cost: 'medium',
    summary: 'Shift pitch in semitones while keeping the original length.',
    params: [num('semitones', 'Semitones', 0, -12, 12), num('rate', 'Sample rate', 48000, 8000, 192000)]
  },
  {
    id: 'tempo', label: 'Tempo', category: 'audio-basic', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Speed audio up or down without changing pitch.',
    params: [num('factor', 'Factor', 1, 0.5, 2)]
  },

  // ── audio: repair ─────────────────────────────────────────────────────────
  {
    id: 'denoise', label: 'Denoise (FFT)', category: 'audio-clean', target: 'audio', engine: 'ffmpeg', cost: 'medium',
    summary: 'Remove steady hiss/air-con from speech.',
    params: [num('reduction', 'Reduction (dB)', 12, 0.01, 97), num('floor', 'Noise floor (dB)', -50, -80, -20)]
  },
  {
    id: 'denoise_nl', label: 'Denoise (non-local)', category: 'audio-clean', target: 'audio', engine: 'ffmpeg', cost: 'high',
    summary: 'Stronger, slower denoise that preserves more speech detail than the FFT one.',
    params: [num('strength', 'Strength', 0.00001, 0.00001, 10)]
  },
  {
    id: 'dehum', label: 'De-hum / rumble', category: 'audio-clean', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Cut mains hum and low rumble with a high-pass — cleans almost every phone recording.',
    params: [num('frequency', 'Cut below (Hz)', 90, 20, 500), num('poles', 'Poles', 2, 1, 4)]
  },
  {
    id: 'declick', label: 'De-click', category: 'audio-clean', target: 'audio', engine: 'ffmpeg', cost: 'medium',
    summary: 'Repair clicks and mouth noise.',
    params: [num('threshold', 'Threshold', 2, 1, 100), num('window', 'Window (ms)', 55, 10, 100)]
  },
  {
    id: 'declip', label: 'De-clip', category: 'audio-clean', target: 'audio', engine: 'ffmpeg', cost: 'medium',
    summary: 'Rebuild waveform peaks that were recorded into distortion.',
    params: [num('threshold', 'Threshold', 10, 1, 100), num('window', 'Window (ms)', 55, 10, 100)]
  },
  {
    id: 'silence_trim', label: 'Trim silence', category: 'audio-clean', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Strip dead air so the pacing stays tight.',
    params: [num('threshold_db', 'Silence below (dB)', -50, -90, -10), num('min_duration', 'Min silence (s)', 0.5, 0.05, 5)]
  },

  // ── audio: effects ────────────────────────────────────────────────────────
  {
    id: 'eq', label: 'Parametric EQ', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Boost or cut one band — presence around 3kHz, mud around 300Hz.',
    params: [num('frequency', 'Frequency (Hz)', 3000, 20, 20000), num('width', 'Width (Hz)', 200, 1, 8000), num('gain', 'Gain (dB)', 3, -30, 30)]
  },
  {
    id: 'tone', label: 'Bass / treble', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Simple shelf tone control at both ends of the spectrum.',
    params: [num('bass', 'Bass (dB)', 0, -20, 20), num('treble', 'Treble (dB)', 0, -20, 20)]
  },
  {
    id: 'compressor', label: 'Compressor', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Even out dynamics so quiet words stay audible — the voice-over workhorse.',
    params: [num('threshold', 'Threshold', 0.125, 0.001, 1), num('ratio', 'Ratio', 3, 1, 20), num('attack', 'Attack (ms)', 20, 0.01, 2000), num('release', 'Release (ms)', 250, 0.01, 9000)]
  },
  {
    id: 'limiter', label: 'Limiter', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Hard ceiling so nothing clips — always the last thing in the chain.',
    params: [num('limit', 'Ceiling', 0.9, 0.0625, 1), num('attack', 'Attack (ms)', 5, 0.1, 80), num('release', 'Release (ms)', 50, 1, 8000)]
  },
  {
    id: 'echo', label: 'Echo / reverb', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Delay-based space. Short delay + low decay reads as room reverb; long delay is a distinct echo.',
    params: [num('delay', 'Delay (ms)', 60, 1, 2000), num('decay', 'Decay', 0.4, 0.01, 0.99), num('in_gain', 'In gain', 0.8, 0, 1), num('out_gain', 'Out gain', 0.9, 0, 1)]
  },
  {
    id: 'chorus', label: 'Chorus', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Thicken a thin voice or synth by layering detuned copies.',
    params: [num('in_gain', 'In gain', 0.5, 0, 1), num('out_gain', 'Out gain', 0.9, 0, 1), num('delay', 'Delay (ms)', 50, 1, 200), num('depth', 'Depth', 2, 0, 10), num('speed', 'Speed', 0.5, 0.01, 5)]
  },
  {
    id: 'flanger', label: 'Flanger', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Sweeping jet/whoosh colouration — transitions and risers.',
    params: [num('delay', 'Delay (ms)', 0, 0, 30), num('depth', 'Depth (ms)', 2, 0, 10), num('speed', 'Speed (Hz)', 0.5, 0.1, 10)]
  },
  {
    id: 'phaser', label: 'Phaser', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Moving notch sweep — subtler than a flanger, good under music beds.',
    params: [num('in_gain', 'In gain', 0.4, 0, 1), num('out_gain', 'Out gain', 0.74, 0, 1), num('speed', 'Speed (Hz)', 0.5, 0.1, 2)]
  },
  {
    id: 'stereo_width', label: 'Stereo width', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Widen or narrow the stereo image — narrow keeps voice centred and mono-safe.',
    params: [num('level_in', 'In level', 1, 0.015, 64), num('level_out', 'Out level', 1, 0.015, 64), num('balance', 'Balance', 0, -1, 1)]
  },
  {
    id: 'lofi', label: 'Lo-fi crusher', category: 'audio-fx', target: 'audio', engine: 'ffmpeg', cost: 'low',
    summary: 'Bit-crush and sample-reduce for a deliberately degraded, retro texture.',
    params: [num('bits', 'Bit depth', 8, 1, 64), num('mix', 'Mix', 0.5, 0, 1), num('samples', 'Sample reduction', 1, 1, 250)]
  }
]

/** Fast lookup by op id. */
export const OP_BY_ID: Readonly<Record<string, OpSpec>> = Object.fromEntries(
  OP_CATALOG.map((o) => [o.id, o])
)

/** Resolve a caller's params against a spec's defaults (missing keys filled in). */
export function resolveOpParams(spec: OpSpec, params: Record<string, unknown> | undefined): Record<string, number | boolean | string> {
  const out: Record<string, number | boolean | string> = {}
  for (const p of spec.params) {
    const raw = params?.[p.key]
    if (p.type === 'number') {
      const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : Number(p.default)
      const lo = p.min ?? Number.NEGATIVE_INFINITY
      const hi = p.max ?? Number.POSITIVE_INFINITY
      out[p.key] = Math.max(lo, Math.min(hi, n))
    } else if (p.type === 'boolean') {
      out[p.key] = typeof raw === 'boolean' ? raw : Boolean(p.default)
    } else if (p.type === 'enum') {
      const s = typeof raw === 'string' ? raw : String(p.default)
      out[p.key] = (p.options ?? []).includes(s) ? s : String(p.default)
    } else {
      out[p.key] = typeof raw === 'string' ? raw : String(p.default)
    }
  }
  return out
}

/** Group the catalog by category, for a census / inspector sections. */
export function opsByCategory(target?: OpTarget): Array<{ category: OpCategory; label: string; ops: OpSpec[] }> {
  const cats = Object.keys(OP_CATEGORY_LABELS) as OpCategory[]
  return cats
    .map((category) => ({
      category,
      label: OP_CATEGORY_LABELS[category],
      ops: OP_CATALOG.filter((o) => o.category === category && (!target || o.target === target))
    }))
    .filter((g) => g.ops.length > 0)
}

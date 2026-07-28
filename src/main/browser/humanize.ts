import type { WebContents } from 'electron'

/**
 * Human-plausible input synthesis for the embedded agent browser.
 *
 * WHY: the previous implementation was detectable AND functionally broken.
 *
 *   • `type()` called `webContents.insertText()`, which commits text atomically
 *     with NO `keydown`/`keypress`/`keyup` events at all. That is not merely a
 *     behavioural signal — it is a FUNCTIONAL break: login forms and any input
 *     guarded by keystroke handlers (a large share of Instagram/LinkedIn/X flows)
 *     never observe the input.
 *   • `click()` fired `mouseDown`+`mouseUp` at exact coordinates with no
 *     preceding `mousemove`, no travel path, and zero dwell. Pointer dynamics
 *     are among the strongest behavioural classifiers in use.
 *
 * The pacing approach mirrors the pattern already proven in this codebase —
 * `WhatsAppBridge.send()` uses `await delay(400 + Math.random() * 500)` and calls
 * it "human-ish pacing". Same idea, applied at input granularity.
 *
 * DETERMINISM: every function takes an injectable `rng` (default `Math.random`)
 * so tests can pin the jitter and assert exact event sequences.
 */

/** Injectable randomness so tests can make jitter deterministic. */
export type Rng = () => number

export function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)))
}

/** Uniform integer in [min, max]. */
export function jitter(min: number, max: number, rng: Rng = Math.random): number {
  if (max <= min) return min
  return Math.floor(min + rng() * (max - min + 1))
}

// ── Keystroke timing ─────────────────────────────────────────────────────────

/** Base inter-keystroke gap (ms). Real typing clusters roughly here. */
const KEY_MIN_MS = 45
const KEY_MAX_MS = 130
/** Occasional longer pause — a real typist hesitates. */
const KEY_PAUSE_CHANCE = 0.06
const KEY_PAUSE_MIN_MS = 220
const KEY_PAUSE_MAX_MS = 600
/** Extra dwell after a word boundary. */
const WORD_BREAK_EXTRA_MS = 40

/**
 * Per-character delay for a realistic typing cadence: a base gap, a longer gap
 * after whitespace (word boundaries), and an occasional hesitation. Pure +
 * exported so the distribution is testable without timing the real thing.
 */
export function keystrokeDelay(char: string, rng: Rng = Math.random): number {
  let ms = jitter(KEY_MIN_MS, KEY_MAX_MS, rng)
  if (/\s/.test(char)) ms += WORD_BREAK_EXTRA_MS
  if (rng() < KEY_PAUSE_CHANCE) ms += jitter(KEY_PAUSE_MIN_MS, KEY_PAUSE_MAX_MS, rng)
  return ms
}

/**
 * Map a character to the `keyCode` Electron's `sendInputEvent` expects. Electron
 * accepts a single character as the keyCode for printable input; named codes are
 * required for the few control keys we care about mid-typing.
 */
function keyCodeFor(char: string): string {
  if (char === '\n' || char === '\r') return 'Return'
  if (char === '\t') return 'Tab'
  return char
}

/**
 * Type `text` as a real keystroke sequence: `keyDown` → `char` → `keyUp` per
 * character, with human-plausible gaps between them.
 *
 * Replaces `webContents.insertText`, so page-level keystroke handlers (React
 * controlled inputs, validators, autocomplete) actually fire. Aborts cleanly if
 * the webContents is destroyed mid-sequence (long strings + navigation race).
 */
export async function typeHumanly(
  wc: WebContents,
  text: string,
  opts: { rng?: Rng; signal?: AbortSignal } = {}
): Promise<void> {
  const rng = opts.rng ?? Math.random
  for (const char of text) {
    if (opts.signal?.aborted) return
    if (wc.isDestroyed()) return
    const keyCode = keyCodeFor(char)
    wc.sendInputEvent({ type: 'keyDown', keyCode })
    // The `char` event is what actually inserts the character; `keyDown`/`keyUp`
    // alone move focus and fire handlers but insert nothing.
    wc.sendInputEvent({ type: 'char', keyCode })
    wc.sendInputEvent({ type: 'keyUp', keyCode })
    await delay(keystrokeDelay(char, rng))
  }
}

// ── Pointer motion ───────────────────────────────────────────────────────────

/** Number of intermediate mousemove samples along the travel path. */
const MOVE_STEPS_MIN = 8
const MOVE_STEPS_MAX = 18
/** Per-sample gap (ms). */
const MOVE_STEP_MIN_MS = 6
const MOVE_STEP_MAX_MS = 22
/** Dwell between arriving at the target and pressing. */
const PRE_CLICK_DWELL_MIN_MS = 40
const PRE_CLICK_DWELL_MAX_MS = 160
/** Press-to-release hold time. */
const CLICK_HOLD_MIN_MS = 45
const CLICK_HOLD_MAX_MS = 120
/** Peak lateral deviation of the arc, as a fraction of travel distance. */
const ARC_BOW = 0.12

export interface Point {
  x: number
  y: number
}

/**
 * Generate a curved, eased pointer path from `from` to `to`.
 *
 * Two properties make it plausible: an ease-in-out profile (a real hand
 * accelerates then decelerates rather than moving at constant speed) and a
 * slight perpendicular bow (a real hand does not travel a straight line). Both
 * are what separates human motion from a linear interpolation.
 *
 * Pure + exported for tests.
 */
export function pointerPath(from: Point, to: Point, steps: number, rng: Rng = Math.random): Point[] {
  const n = Math.max(2, steps)
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dist = Math.hypot(dx, dy)
  // Perpendicular unit vector, for the bow. Zero-length travel bows nowhere.
  const px = dist > 0 ? -dy / dist : 0
  const py = dist > 0 ? dx / dist : 0
  // Bow direction and magnitude vary per gesture.
  const bow = dist * ARC_BOW * (rng() * 2 - 1)

  const out: Point[] = []
  for (let i = 1; i <= n; i++) {
    const t = i / n
    // Cubic ease-in-out.
    const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
    // Sine bulge: zero at both ends, peak mid-path.
    const bulge = Math.sin(Math.PI * t) * bow
    out.push({
      x: Math.round(from.x + dx * eased + px * bulge),
      y: Math.round(from.y + dy * eased + py * bulge)
    })
  }
  return out
}

/**
 * Move the pointer to `to` along a human-plausible arc, emitting real
 * `mouseMove` events. Tracks nothing itself — the caller supplies the last known
 * position so successive gestures chain from where the pointer actually is.
 */
export async function movePointer(
  wc: WebContents,
  from: Point,
  to: Point,
  opts: { rng?: Rng; signal?: AbortSignal } = {}
): Promise<void> {
  const rng = opts.rng ?? Math.random
  const steps = jitter(MOVE_STEPS_MIN, MOVE_STEPS_MAX, rng)
  for (const p of pointerPath(from, to, steps, rng)) {
    if (opts.signal?.aborted) return
    if (wc.isDestroyed()) return
    wc.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y })
    await delay(jitter(MOVE_STEP_MIN_MS, MOVE_STEP_MAX_MS, rng))
  }
}

/**
 * Click at `to`: travel there along an arc, dwell briefly, press, hold, release.
 * The dwell and hold are what make the press look like a decision rather than a
 * teleport-and-fire.
 */
export async function clickHumanly(
  wc: WebContents,
  from: Point,
  to: Point,
  opts: { rng?: Rng; signal?: AbortSignal } = {}
): Promise<void> {
  const rng = opts.rng ?? Math.random
  await movePointer(wc, from, to, opts)
  if (opts.signal?.aborted || wc.isDestroyed()) return
  await delay(jitter(PRE_CLICK_DWELL_MIN_MS, PRE_CLICK_DWELL_MAX_MS, rng))
  if (wc.isDestroyed()) return
  wc.sendInputEvent({ type: 'mouseDown', x: to.x, y: to.y, button: 'left', clickCount: 1 })
  await delay(jitter(CLICK_HOLD_MIN_MS, CLICK_HOLD_MAX_MS, rng))
  if (wc.isDestroyed()) return
  wc.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 'left', clickCount: 1 })
}

/**
 * Scroll in several smaller steps rather than one large jump. A single
 * `deltaY: -1200` wheel event has no human analogue; a real wheel emits a burst
 * of smaller deltas.
 */
export async function scrollHumanly(
  wc: WebContents,
  at: Point,
  deltaY: number,
  opts: { rng?: Rng; signal?: AbortSignal } = {}
): Promise<void> {
  const rng = opts.rng ?? Math.random
  const steps = Math.max(1, Math.min(8, Math.ceil(Math.abs(deltaY) / 140)))
  const per = deltaY / steps
  for (let i = 0; i < steps; i++) {
    if (opts.signal?.aborted || wc.isDestroyed()) return
    wc.sendInputEvent({
      type: 'mouseWheel',
      x: at.x,
      y: at.y,
      deltaX: 0,
      deltaY: Math.round(per),
      canScroll: true
    })
    await delay(jitter(18, 55, rng))
  }
}

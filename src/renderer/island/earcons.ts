/**
 * Tiny WebAudio earcon helper for the Dynamic Island — pure oscillator blips,
 * zero deps, fully free/offline. Three short cues mark voice state transitions:
 *
 *   • `listen` — a rising two-tone, played when entering `listening`.
 *   • `think`  — a soft falling two-tone, played the moment the turn is accepted.
 *   • `done`   — a soft single tone, played when returning to `idle` after speaking.
 *   • `error`  — a low tone, played on mic error / STT-unavailable.
 *
 * `think` exists because the gap between "the user stopped talking" and "the
 * first synthesized word" is seconds long, and it used to be filled with total
 * silence — indistinguishable from the app having missed the utterance entirely.
 * It is the cheapest possible acknowledgement: ~150 ms, no model, no round-trip.
 *
 * Every cue is debounced so rapid state flips don't machine-gun, and the whole
 * thing is gated by the caller (respects `voice.earcons` + reduced motion). The
 * `AudioContext` is created lazily on first use (browsers block it before a user
 * gesture) and shared across cues.
 */

import { swallow } from '@shared/swallow'

export type Earcon = 'listen' | 'think' | 'done' | 'error'

type ToneStep = { freq: number; at: number; dur: number }

/** Note recipe per cue: each step is one short oscillator ramp. */
const RECIPES: Record<Earcon, { steps: ToneStep[]; gain: number; type: OscillatorType }> = {
  // Rising two-tone (A5 → E6) — "I'm listening".
  listen: { steps: [{ freq: 880, at: 0, dur: 0.09 }, { freq: 1320, at: 0.1, dur: 0.11 }], gain: 0.08, type: 'sine' },
  // Falling two-tone (E6 → A5), quieter than `listen` — "got it, working on it".
  // Deliberately the inverse contour of `listen` so the pair reads as a
  // hand-off (mic closes → thinking starts) rather than two unrelated blips.
  think: { steps: [{ freq: 1320, at: 0, dur: 0.07 }, { freq: 880, at: 0.08, dur: 0.09 }], gain: 0.05, type: 'sine' },
  // Soft single tone (E6) — "done".
  done: { steps: [{ freq: 1320, at: 0, dur: 0.14 }], gain: 0.06, type: 'sine' },
  // Low tone (A3) — "error".
  error: { steps: [{ freq: 220, at: 0, dur: 0.22 }], gain: 0.09, type: 'triangle' }
}

/** Minimum gap between two plays of the SAME cue (ms). */
const DEBOUNCE_MS = 350

let ctx: AudioContext | null = null
const lastPlayed = new Map<Earcon, number>()

/** Lazily obtain (and resume) a shared AudioContext; null if unsupported. */
function audioCtx(): AudioContext | null {
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!ctx) {
    try {
      ctx = new Ctor()
    } catch {
      return null
    }
  }
  // Autoplay policy may leave it suspended until a gesture — best-effort resume.
  // An earcon that cannot sound is cosmetic, but a context that NEVER resumes
  // means the island is silent for the whole session — worth a number.
  if (ctx.state === 'suspended') {
    void ctx.resume().catch((err) => swallow(err, 'voice.earcon_context_resume_failed'))
  }
  return ctx
}

/**
 * Play an earcon. No-op when disabled, unsupported, or debounced. Failures are
 * swallowed — an earcon must never break the UI.
 */
export function playEarcon(cue: Earcon, enabled: boolean): void {
  if (!enabled) return
  const now = Date.now()
  const prev = lastPlayed.get(cue) ?? 0
  if (now - prev < DEBOUNCE_MS) return
  lastPlayed.set(cue, now)

  const context = audioCtx()
  if (!context) return

  const recipe = RECIPES[cue]
  const t0 = context.currentTime
  try {
    for (const step of recipe.steps) {
      const osc = context.createOscillator()
      const gain = context.createGain()
      osc.type = recipe.type
      osc.frequency.setValueAtTime(step.freq, t0 + step.at)
      // Short attack/decay envelope so blips don't click.
      gain.gain.setValueAtTime(0.0001, t0 + step.at)
      gain.gain.exponentialRampToValueAtTime(recipe.gain, t0 + step.at + 0.012)
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + step.at + step.dur)
      osc.connect(gain).connect(context.destination)
      osc.start(t0 + step.at)
      osc.stop(t0 + step.at + step.dur + 0.02)
    }
  } catch {
    /* ignore — earcons are best-effort */
  }
}

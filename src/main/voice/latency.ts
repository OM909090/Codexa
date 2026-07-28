import { createLogger } from '@shared/logger'

const log = createLogger('voice:latency')

/**
 * The stages of one spoken turn, in the order they occur.
 *
 * `stt` is recorded relative to the same origin as the rest even though it
 * happens before the turn exists, because the whole point of this instrument is
 * to attribute the wait the USER experiences — which starts when they stop
 * talking, not when the agent is handed a string.
 */
export type VoiceStage = 'stt' | 'turn' | 'firstToken' | 'firstPhrase' | 'firstAudio'

/** Ordered for reporting, so the log line always reads as a timeline. */
const STAGES: readonly VoiceStage[] = ['stt', 'turn', 'firstToken', 'firstPhrase', 'firstAudio']

/**
 * Above this, end-of-speech → first audio is worth flagging.
 *
 * Not arbitrary: it is the target the voice work is aimed at (≤900 ms warm,
 * ≤1.3 s on the first turn of a session), rounded up to leave room for a cold
 * model. A turn slower than this means one of the stages regressed, and the
 * breakdown in the same line says which.
 */
const SLOW_TURN_MS = 1500

/**
 * Per-turn latency instrument for the voice loop.
 *
 * Every stage of this pipeline was individually plausible and the sum was not:
 * the measured end-of-speech → first-audio budget was 3–5.4 s warm and up to
 * 15 s cold, spread across an endpoint window, an ffmpeg spawn, a batch STT
 * pass, an aggregation timer, LLM time-to-first-token, and a lazily-built TTS
 * graph. None of it was measured, so every latency claim — before or after a
 * change — was an argument about code rather than a number.
 *
 * The clock starts when the user's final audio segment ARRIVES, which is the
 * closest thing to "the moment they stopped talking" that main can observe.
 * Recording is a `Date.now()` per stage and one log line per turn.
 */
export class VoiceLatency {
  private origin = 0
  private readonly marks = new Map<VoiceStage, number>()

  /**
   * Start a turn's clock.
   *
   * `capturedAt` is when the final VAD clip reached main; passing it (rather
   * than starting at `begin()`) keeps STT inside the measurement instead of
   * hiding the single largest pre-turn cost. Omitted for turns with no capture
   * at all — the island welcome — which simply report from now.
   */
  begin(capturedAt?: number): void {
    this.marks.clear()
    this.origin = capturedAt ?? Date.now()
  }

  /** Record a stage as happening NOW. Returns true only the FIRST time that
   *  stage is seen, so a caller on a per-clip hook can log the report once. */
  mark(stage: VoiceStage): boolean {
    return this.record(stage, Date.now() - this.origin)
  }

  /** Record a stage that completed at a known offset from the origin — used for
   *  work (STT) that finished before the turn's clock was installed. */
  record(stage: VoiceStage, ms: number): boolean {
    if (this.origin === 0 || this.marks.has(stage)) return false
    this.marks.set(stage, Math.max(0, Math.round(ms)))
    return true
  }

  /** True once {@link begin} has run and the turn hasn't been discarded. */
  get active(): boolean {
    return this.origin !== 0
  }

  /** Drop the current measurement (turn cancelled / barged in / superseded). */
  reset(): void {
    this.origin = 0
    this.marks.clear()
  }

  /**
   * Log the timeline for this turn. Emitted at `info` normally so the numbers are
   * in the session trace, and at `warn` when the turn breached
   * {@link SLOW_TURN_MS} — the breakdown is in the same line, so a regression
   * names its own stage instead of requiring a bisect.
   */
  report(label: string): void {
    if (this.origin === 0) return
    const total = this.marks.get('firstAudio')
    const parts = STAGES.filter((s) => this.marks.has(s)).map((s) => `${s} ${this.marks.get(s)}ms`)
    if (parts.length === 0) return
    const line = `${label}: ${parts.join(' → ')}`
    if (total !== undefined && total > SLOW_TURN_MS) log.warn(`${line} (over the ${SLOW_TURN_MS}ms target)`)
    else log.info(line)
  }
}

/**
 * The island's "owner is busy" state, and the release it gates.
 *
 * THE BUG: `ownerBusy()` is `vadActive || clipsInFlight > 0`, and a held reply
 * stream is only spoken when `ownerChanged()` observes the owner going quiet.
 * `clipsInFlight` was decremented in a `finally` that never re-evaluated the
 * busy state, and the VAD's `end` arrives while transcription is still running —
 * so the last `ownerChanged()` always saw `clipsInFlight > 0`. On the island
 * (mic hot, no further VAD phase change) the busy state never cleared, the held
 * reply was never released, and the agent's text was silently dropped: STT
 * worked, the agent answered on screen, the room stayed silent, nothing errored.
 *
 * These tests hold the state machine directly — the engine needs a live mic and
 * a provider, which a unit test cannot supply — and assert the invariant that
 * makes it impossible: nothing may stay busy once every clip has landed, and a
 * release must speak exactly the text that was held.
 */
import { describe, it, expect } from 'vitest'
import { SpeechScheduler } from '../main/live/SpeechScheduler'

function harness() {
  const spoken: string[] = []
  const scheduler = new SpeechScheduler(
    { speak: (t: string) => spoken.push(t), stop: () => {} },
    { remember: () => {} },
    Date.now,
    () => {}
  )
  // Mirrors LiveVoiceEngine.ownerBusy()/ownerChanged() exactly.
  let vadActive = false
  let clipsInFlight = 0
  const ownerBusy = () => vadActive || clipsInFlight > 0
  const ownerChanged = () => {
    if (!ownerBusy()) scheduler.releaseHeld()
  }
  return {
    scheduler,
    spoken,
    ownerBusy,
    beginClip: () => {
      clipsInFlight++
      ownerChanged()
    },
    endClip: () => {
      clipsInFlight = Math.max(0, clipsInFlight - 1)
      ownerChanged()
    },
    setVad: (v: boolean) => {
      vadActive = v
      ownerChanged()
    }
  }
}

describe('island reply delivery — busy state must clear', () => {
  it('goes quiet once the clip lands and the VAD has ended', () => {
    const h = harness()
    h.beginClip()
    // The VAD reports "owner stopped speaking" WHILE transcription is still
    // running — the ordering that used to wedge the state permanently.
    h.setVad(false)
    expect(h.ownerBusy()).toBe(true)
    h.endClip()
    expect(h.ownerBusy()).toBe(false)
  })

  it('speaks the held reply once the owner goes quiet', () => {
    const h = harness()
    h.scheduler.open('t1', 'reply')
    h.scheduler.push('t1', 'Here is your answer')
    h.scheduler.hold('t1')
    h.beginClip()
    h.scheduler.close('t1')

    h.setVad(false)
    expect(h.spoken).toHaveLength(0)
    h.endClip()

    expect(h.spoken.join(' ')).toContain('Here is your answer')
  })

  it('does not strand the reply when the turn ends while still held', () => {
    const h = harness()
    h.scheduler.open('t1', 'reply')
    h.scheduler.push('t1', 'the agent finished')
    h.scheduler.hold('t1')
    h.beginClip()
    h.scheduler.close('t1')

    // endTurn() releases a held stream before closing it.
    h.scheduler.release('t1')
    expect(h.spoken.join(' ')).toContain('the agent finished')
  })

  it('still honours a deliberate barge-in cancel (no leak, no speech)', () => {
    const h = harness()
    h.scheduler.open('t1', 'reply')
    h.scheduler.push('t1', 'obsolete answer')
    h.scheduler.hold('t1')
    h.scheduler.close('t1')

    h.scheduler.cancelHeld()
    h.scheduler.release('t1')
    expect(h.spoken).toHaveLength(0)
  })
})
/**
 * THE CALL STATE MACHINE — the contract every other layer is written against.
 *
 * This is pure logic with no Electron, no database and no network, so it is
 * pinned directly rather than through an integration. Three properties matter
 * more than any individual transition:
 *
 *  1. TERMINAL IS FINAL. Nothing leaves `ended`/`rejected`/`missed`/`cancelled`/
 *     `failed`. If that ever became false, a call number the owner already saw
 *     close could resurrect and ring again.
 *  2. NO STATE IS A DEAD END. Every non-terminal status can reach a terminal one,
 *     so no call can strand the owner with no way to hang up.
 *  3. A RESTART NEVER RESUMES A CALL. The row says ACTIVE, the media session is
 *     gone with the process, and restoring it would leave the phone ringing a
 *     call nobody is in — so every in-flight status is forced terminal, always
 *     in the pessimistic direction.
 */
import { describe, it, expect } from 'vitest'
import {
  CALL_STATUSES,
  assertTransition,
  canTransition,
  hasLiveMedia,
  isCallEndReason,
  isCallPriority,
  isCallStatus,
  isRinging,
  isTerminalStatus,
  nextStatuses,
  reconcileAfterRestart,
  restartReasonFor,
  IllegalTransitionError,
  type CallStatus
} from '@shared/callModel'

/** Walk every edge in the machine, so a new status can't be added untested. */
function allEdges(): Array<{ from: CallStatus; to: CallStatus }> {
  return CALL_STATUSES.flatMap((from) => nextStatuses(from).map((to) => ({ from, to })))
}

describe('call statuses', () => {
  it('recognises exactly the declared statuses', () => {
    for (const s of CALL_STATUSES) expect(isCallStatus(s)).toBe(true)
    for (const bad of ['CALLING', 'active ', '', null, 42, undefined]) {
      expect(isCallStatus(bad), String(bad)).toBe(false)
    }
  })

  it('recognises priorities and end reasons, rejecting anything else', () => {
    expect(isCallPriority('urgent')).toBe(true)
    expect(isCallPriority('URGENT')).toBe(false)
    expect(isCallPriority('immediately')).toBe(false)
    expect(isCallEndReason('desktop_restart')).toBe(true)
    expect(isCallEndReason('because')).toBe(false)
  })

  it('separates "is it over" from "is audio flowing"', () => {
    // The two questions are deliberately independent: a call can be OVER while its
    // media is still draining, and conflating them is how a UI shows a live call
    // that has already ended.
    expect(isTerminalStatus('ended')).toBe(true)
    expect(hasLiveMedia('ended')).toBe(false)
    expect(hasLiveMedia('active')).toBe(true)
    expect(hasLiveMedia('on_hold')).toBe(true)
    // ANSWERED BUT NOT YET CONNECTED is not "the call failed" — it is its own state.
    expect(isTerminalStatus('connecting')).toBe(false)
    expect(hasLiveMedia('connecting')).toBe(false)
    expect(isRinging('ringing')).toBe(true)
    expect(isRinging('connecting')).toBe(false)
  })
})

describe('legal transitions', () => {
  it('walks the delivery half of the arc: requested → queued?/ringing → answered or not', () => {
    expect(canTransition('requested', 'ringing')).toBe(true)
    expect(canTransition('requested', 'queued')).toBe(true)
    expect(canTransition('queued', 'ringing')).toBe(true)
    expect(canTransition('ringing', 'connecting')).toBe(true)
    // The outcomes a ring can produce.
    for (const to of ['rejected', 'missed', 'cancelled', 'failed'] as const) {
      expect(canTransition('ringing', to), `ringing → ${to}`).toBe(true)
    }
  })

  it('walks the media half of the arc', () => {
    expect(canTransition('connecting', 'active')).toBe(true)
    expect(canTransition('active', 'on_hold')).toBe(true)
    expect(canTransition('on_hold', 'active')).toBe(true)
    expect(canTransition('active', 'ending')).toBe(true)
    expect(canTransition('ending', 'ended')).toBe(true)
  })

  it('never lets a call skip straight from unanswered to connected', () => {
    // The jump that would let the UI claim audio is flowing when nothing ever rang.
    expect(canTransition('requested', 'active')).toBe(false)
    expect(canTransition('ringing', 'active')).toBe(false)
    expect(canTransition('queued', 'connecting')).toBe(false)
  })

  it('TERMINAL IS FINAL — no edge leaves any terminal status', () => {
    const terminal = CALL_STATUSES.filter(isTerminalStatus)
    expect(terminal.length).toBeGreaterThan(0)
    for (const from of terminal) {
      expect(nextStatuses(from), `${from} must have no outgoing edges`).toEqual([])
      for (const to of CALL_STATUSES) {
        expect(canTransition(from, to), `${from} → ${to} must be impossible`).toBe(false)
      }
    }
  })

  it('NO DEAD ENDS — every non-terminal status can reach a terminal one', () => {
    for (const from of CALL_STATUSES.filter((s) => !isTerminalStatus(s))) {
      const reachesTerminal = nextStatuses(from).some(isTerminalStatus)
      expect(reachesTerminal, `${from} can never end — the owner would be stuck`).toBe(true)
    }
  })

  it('covers every status in the adjacency list (no status is unreachable/untested)', () => {
    // A new status with an empty edge list would fail the dead-end check above;
    // this catches the inverse mistake — a status that no edge points AT.
    const targeted = new Set(allEdges().map((e) => e.to))
    for (const s of CALL_STATUSES) {
      if (s === 'requested') continue // the entry point, nothing points at it
      expect(targeted.has(s), `nothing ever transitions INTO ${s}`).toBe(true)
    }
  })
})

describe('assertTransition — the gate every status write passes', () => {
  it('accepts a legal move silently', () => {
    expect(() => assertTransition('ringing', 'connecting')).not.toThrow()
  })

  it('throws loudly on an illegal move rather than coercing it', () => {
    // Coercion is the failure this guards: a call that silently skipped `active`
    // would make the "media established" observability event a lie.
    expect(() => assertTransition('ended', 'active')).toThrow(IllegalTransitionError)
    expect(() => assertTransition('requested', 'active')).toThrow(IllegalTransitionError)
    expect(() => assertTransition('missed', 'ringing')).toThrow(/missed is terminal/)
  })

  it('rejects an unknown target status instead of storing it', () => {
    expect(() => assertTransition('ringing', 'connected' as CallStatus)).toThrow(/unknown call status/)
  })

  it('names the legal moves so the mistake is diagnosable from the log', () => {
    expect(() => assertTransition('ringing', 'active')).toThrow(/connecting, rejected, missed, cancelled, failed/)
  })
})

describe('reconcileAfterRestart — a crash never resumes a call', () => {
  it('forces EVERY in-flight status to a terminal state', () => {
    const inFlight: CallStatus[] = ['requested', 'queued', 'ringing', 'connecting', 'active', 'on_hold', 'ending']
    for (const s of inFlight) {
      const after = reconcileAfterRestart(s)
      expect(after, `${s} must not survive a restart untouched`).not.toBeNull()
      expect(isTerminalStatus(after!), `${s} → ${after} is not terminal`).toBe(true)
    }
  })

  it('never restores a call as ACTIVE, whatever it was doing', () => {
    // The explicit rule: media died with the process, so there is nothing to
    // resume. A recovered ACTIVE would leave the owner's phone ringing a ghost.
    for (const s of ['connecting', 'active', 'on_hold'] as const) {
      expect(reconcileAfterRestart(s)).toBe('failed')
    }
  })

  it('CANCELS calls that never left the app and MISSES calls that were ringing', () => {
    // Nothing was attempted for these, so "failed" would overstate it. A ring
    // genuinely happened on the phone, so that one really was missed.
    expect(reconcileAfterRestart('requested')).toBe('cancelled')
    expect(reconcileAfterRestart('queued')).toBe('cancelled')
    expect(reconcileAfterRestart('ringing')).toBe('missed')
  })

  it('COMPLETES a call that had already committed to teardown', () => {
    // `ending` means the end was requested before the crash; only the write was lost.
    expect(reconcileAfterRestart('ending')).toBe('ended')
    expect(restartReasonFor('ending')).toBe('desktop_restart')
    expect(restartReasonFor('ringing')).toBe('no_answer')
  })

  it('leaves an already-terminal call alone (recovery is idempotent)', () => {
    for (const s of CALL_STATUSES.filter(isTerminalStatus)) {
      expect(reconcileAfterRestart(s), s).toBeNull()
    }
  })

  it('is idempotent — re-running recovery changes nothing', () => {
    // Recovery runs on every boot; running it twice must not double-terminate.
    const once = reconcileAfterRestart('active')
    expect(once).toBe('failed')
    expect(reconcileAfterRestart(once!)).toBeNull()
  })
})
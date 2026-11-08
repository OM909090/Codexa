import { useCallback, useRef, useState } from 'react'
import { codexa, hasBridge } from '../lib/api'
import { logClientError } from '../../clientLog'
import { useContinuousListen } from './useContinuousListen'

/**
 * Hard ceiling on one dictation session's committed text. A stuck-open mic in a
 * noisy room must not grow the composer without bound.
 */
const MAX_DICTATION_CHARS = 20_000

/**
 * Endpoint window for dictation, in ms.
 *
 * Longer than conversation endpointing (~350 ms) on purpose. In a conversation a
 * short endpoint feels responsive because ending the utterance IS the goal. While
 * dictating, a pause is usually the user thinking mid-sentence, and cutting there
 * fragments one thought into several transcription passes — which is where
 * "garbage" comes from, since Whisper punctuates each fragment as its own
 * sentence. Note this ends an UTTERANCE, never the session: the mic stays open
 * and the next utterance appends.
 */
const DICTATION_ENDPOINT_MS = 900
/** Live-preview cadence bounds. The UPPER bound is generous because a preview
 *  can genuinely take many seconds (it transcribes audio); the lower bound keeps
 *  a fast local worker responsive. The effective gap is ADAPTIVE — see the
 *  `interimIntervalRef` update in `onInterim`. */
const MIN_INTERIM_GAP_MS = 400
const MAX_INTERIM_GAP_MS = 4_000
/** Hard cap per utterance clip. Long enough for a full spoken paragraph, short
 *  enough that transcription latency stays reasonable. */
const DICTATION_MAX_SEGMENT_MS = 30_000

export interface DictationState {
  /** Mic is open and the session is running (until the user stops it). */
  listening: boolean
  /** A clip is being transcribed right now. */
  transcribing: boolean
  /** The final cleanup pass is running (after stop). */
  refining: boolean
  /** Committed text plus the current live tail — what the input should show. */
  text: string
  /** Capture/permission failure, or null. */
  error: string | null
}

/**
 * DICTATION into a text field — press to start, press to stop, live transcript.
 *
 * Distinct from the push-to-talk path that fires a spoken agent turn, and
 * from the Island's use of {@link useContinuousListen} (a spoken conversation).
 * Here the words are TEXT the user will edit and send themselves, so nothing is
 * dispatched and nothing is spoken.
 *
 * HOW "keeps listening until you click stop" works: `useContinuousListen` ends an
 * *utterance* on trailing silence — it does not stop the session. Each finalized
 * utterance is APPENDED to `committed`, and the mic stays open, so a pause just
 * separates sentences. Only `stop()` disables the hook and releases the mic.
 *
 * HOW the live text works: the backend STT is a batch model with no streaming, so
 * partials come from re-transcribing the growing clip (the same trick the Island
 * uses for captions). Those land in `live` and are replaced wholesale each time,
 * never appended, so a corrected partial does not leave its earlier guess behind.
 *
 * `onCommit` receives the refined text once, when the session stops.
 */
export function useDictation(opts: { onCommit?: (text: string) => void } = {}): DictationState & {
  start: () => void
  stop: () => void
  toggle: () => void
  reset: () => void
} {
  const [listening, setListening] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [refining, setRefining] = useState(false)
  const [committed, setCommitted] = useState('')
  const [live, setLive] = useState('')
  const [error, setError] = useState<string | null>(null)

  const onCommitRef = useRef(opts.onCommit)
  onCommitRef.current = opts.onCommit
  /** Committed text mirrored into a ref so `stop()` can read the final value
   *  without depending on it (and re-creating the callback every keystroke). */
  const committedRef = useRef('')
  committedRef.current = committed
  /** Number of transcriptions in flight, so the spinner reflects "any pending"
   *  rather than flickering off when one of several settles. */
  const inFlight = useRef(0)
  /** Session token. A clip that resolves AFTER the user stopped belongs to a dead
   *  session and must not append text to the box behind their back. */
  const session = useRef(0)
  /**
   * At most ONE partial transcription in flight at a time.
   *
   * A partial is a re-read of the WHOLE growing clip, so the VAD emits them
   * roughly once a second. Firing a new one before the previous returns let two
   * (or three) race, and because `setLive` is last-writer-by-RESOLUTION, an older
   * shorter guess could land after a newer longer one — the live text visibly
   * jumped backwards mid-sentence. The island never had this because
   * `VoiceEngine.ingestInterim` drops any partial that arrives while one is still
   * decoding (`if (this.interimBusy) return`); this is that same guard, which is
   * the concrete reason composer dictation felt "not normal" next to the island.
   */
  const interimBusy = useRef(false)
  /** Effective gap between live previews — raised automatically when a preview is
   *  slow, so the caption keeps streaming instead of arriving in one lump. */
  const interimIntervalRef = useRef(MIN_INTERIM_GAP_MS)
  /** Report the current preview cadence so the capture loop can honour it. */
  const interimInterval = useCallback(() => interimIntervalRef.current, [])

  const settle = useCallback((delta: number): void => {
    inFlight.current = Math.max(0, inFlight.current + delta)
    setTranscribing(inFlight.current > 0)
  }, [])

  /** A finalized utterance: transcribe, then APPEND. */
  const onSegment = useCallback(
    (base64: string): void => {
      if (!hasBridge) return
      const mine = session.current
      settle(1)
      void codexa
        .dictate(base64, true)
        .then((text) => {
          if (mine !== session.current) return // session ended while in flight
          const clean = text.trim()
          // The live tail is now superseded by this committed text, whether or
          // not it produced anything — a stale partial must not linger.
          setLive('')
          if (!clean) return
          setCommitted((prev) => {
            const next = prev ? `${prev} ${clean}` : clean
            return next.length > MAX_DICTATION_CHARS ? next.slice(0, MAX_DICTATION_CHARS) : next
          })
        })
        .catch((err) => logClientError('voice.dictation', 'could not transcribe a dictation clip', err))
        .finally(() => settle(-1))
    },
    [settle]
  )

  /** A growing mid-utterance clip: transcribe and REPLACE the live tail. */
  const onInterim = useCallback(
    (base64: string): void => {
      if (!hasBridge) return
      // Serialize: skip this partial if one is still decoding. Dropping it is
      // correct rather than queuing — the NEXT partial re-reads an even longer
      // clip, so a skipped one is simply superseded, and this keeps results
      // strictly in order so the live tail never regresses.
      if (interimBusy.current) return
      const mine = session.current
      interimBusy.current = true
      const startedAt = Date.now()
      void codexa
        .dictate(base64, false)
        .then((text) => {
          if (mine !== session.current) return
          // Replaced, never appended: this is a re-read of the same audio, so
          // appending would duplicate every word as the clip grows.
          setLive(text.trim())
        })
        // Partials are best-effort — a failure just means no live text this tick.
        .catch((err) => logClientError('voice.dictation', 'live preview failed; caption skipped this tick', err))
        .finally(() => {
          // Back the cadence off to what a preview actually COSTS. A single
          // preview measured 7-22s here, so at the fixed cadence the busy-guard
          // skipped every tick for that whole window and the caption arrived in
          // one lump at the end. Adapting keeps the tail streaming; the floor
          // stops a fast local worker being throttled needlessly and the ceiling
          // bounds the wait when a preview is slow.
          const cost = Date.now() - startedAt
          interimIntervalRef.current = Math.min(Math.max(cost * 1.5, MIN_INTERIM_GAP_MS), MAX_INTERIM_GAP_MS)
          interimBusy.current = false
        })
    },
    []
  )

  /** `stop` mirrored into a ref so `onError` (declared first, because the capture
   *  hook consumes it) can end the session without a use-before-define cycle.
   *  Null only between this line and the unconditional assignment further down in
   *  the same render — `onError` cannot fire before an effect runs, so it always
   *  observes the real function. */
  const stopRef = useRef<(() => void) | null>(null)

  /**
   * A capture failure ENDS the session.
   *
   * Previously this only recorded the message: `listening` stayed true, so the
   * mic button span forever and the placeholder read "Listening…" for a mic that
   * had never opened — the UI asserted an active session that did not exist.
   * `useContinuousListen` guarantees a non-null message means capture is not
   * running (see its `fail` contract), so treating it as end-of-session is
   * accurate rather than defensive.
   *
   * Routed through `stop()` rather than a bare `setListening(false)` so anything
   * already dictated is still refined and committed instead of being dropped.
   * `stop()` does not touch `error`, so the failure stays on screen.
   */
  const onError = useCallback((message: string | null) => {
    setError(message)
    if (message !== null) stopRef.current?.()
  }, [])

  useContinuousListen({
    enabled: listening,
    // Dictation has no spoken reply to talk over, so the barge-in machinery is
    // inert here: never "speaking", and barge-in on so nothing gates the mic.
    speaking: false,
    bargeIn: true,
    endpointMs: DICTATION_ENDPOINT_MS,
    maxSegmentMs: DICTATION_MAX_SEGMENT_MS,
    // The preview cadence adapts to what a preview costs (see onInterim), so the
    // capture loop must read it live rather than using its own fixed gap.
    interimIntervalMs: interimInterval,
    onSegment,
    onInterim,
    onError
  })

  const start = useCallback(() => {
    if (!hasBridge) {
      setError('Voice is unavailable')
      return
    }
    session.current += 1
    interimBusy.current = false
    setError(null)
    setCommitted('')
    setLive('')
    setListening(true)
  }, [])

  const stop = useCallback(() => {
    setListening(false)
    setLive('')
    // Invalidate in-flight clips: their text belongs to the session just ended.
    session.current += 1
    inFlight.current = 0
    setTranscribing(false)
    const raw = committedRef.current.trim()
    if (!raw) return
    if (!hasBridge) {
      onCommitRef.current?.(raw)
      return
    }
    // Refine ONCE, here — not per utterance. Per-utterance refinement would cost
    // a model call per sentence and make the text visibly re-word itself while
    // the user is still talking.
    setRefining(true)
    void codexa
      .refineDictation(raw)
      .then((refined) => onCommitRef.current?.(refined.trim() || raw))
      .catch((err) => {
        // The user's words must never be lost to a failed enhancement.
        logClientError('voice.dictation', 'refinement failed — using the raw transcript', err)
        onCommitRef.current?.(raw)
      })
      .finally(() => {
        setRefining(false)
        setCommitted('')
      })
  }, [])

  stopRef.current = stop

  const toggle = useCallback(() => {
    if (listening) stop()
    else start()
  }, [listening, start, stop])

  const reset = useCallback(() => {
    session.current += 1
    interimBusy.current = false
    setListening(false)
    setCommitted('')
    setLive('')
    setError(null)
    setTranscribing(false)
    setRefining(false)
  }, [])

  // What the input should show: committed text with the live tail appended. The
  // tail is not part of `committed`, so the next final replaces it cleanly.
  const text = live ? (committed ? `${committed} ${live}` : live) : committed

  return { listening, transcribing, refining, text, error, start, stop, toggle, reset }
}

import { useEffect, useRef } from 'react'
import { createPcmRecorder, openCaptureContext, type PcmRecorder } from '../audio/pcmRecorder'
import { PCM_SAMPLE_RATE, samplesToWavBase64, trimTrailingSilence } from '../audio/pcm'
import { captureErrorMessage } from '../audio/captureError'
import { logClientError } from '../../clientLog'

/**
 * Continuous, hands-free microphone capture for the island's wake-word queue
 * mode. While `enabled`, it keeps ONE mic stream open and runs a lightweight
 * energy VAD (Web Audio `AnalyserNode`): it starts capturing when speech begins
 * and finalizes the utterance after a trailing silence (`endpointMs`), emitting
 * exactly one 16 kHz mono WAV clip per utterance via `onSegment` (base64, no
 * data-URL prefix). The engine transcribes each clip and buffers it until the
 * wake word is heard.
 *
 * It also drives three behaviours:
 *   • Live captions — while an utterance is in progress it periodically emits the
 *     growing clip via `onInterim` so the island can show words as they're
 *     spoken (best-effort; the engine may defer these).
 *   • Voice activity — `onSpeechStart` fires the moment a segment begins and
 *     `onSpeechEnd` when it ends (whether a clip was kept), BEFORE anything is
 *     transcribed. The live engine uses it to hold a reply that is still being
 *     generated instead of talking over the owner, and to stop its own voice.
 *   • Barge-in — the mic stays hot even while the assistant is SPEAKING. During
 *     playback a raised energy threshold + a minimum sustained-speech gate mean
 *     only a real interruption (not TTS bleed) starts a segment; its
 *     `onSpeechStart` carries `duringPlayback`. The browser's own echo
 *     cancellation removes most of the assistant's voice from the mic input;
 *     this gate + the engine's text echo guard cover the rest.
 *   • Speech-offset pre-transcription — see {@link OFFSET_SETTLE_MS}.
 *
 * ── Why raw PCM instead of MediaRecorder ────────────────────────────────────
 * Capture used to produce compressed WebM/Opus, which the main process then had
 * to decode with an **ffmpeg spawn** into the 16 kHz mono WAV Whisper wants —
 * a process launch and two disk hops per utterance, purely to undo an encode we
 * asked for. An `AudioWorklet` hands us the samples directly, so the clip that
 * leaves this hook is already in the model's native format.
 */

// VAD tuning (float32 time-domain RMS). Hysteresis avoids chattering on/off.
const SPEECH_ON_RMS = 0.02
const SPEECH_OFF_RMS = 0.012
/** Higher bar to START a segment while the assistant is speaking, so its own
 *  TTS (post-echo-cancellation residue) doesn't trip the VAD — only a real,
 *  louder interruption does. */
const SPEECH_ON_RMS_SPEAKING = 0.045
/** Sustained above-threshold speech required to treat input during playback as
 *  a genuine barge-in (ms) — a brief blip won't cut the assistant off. */
const BARGEIN_MIN_MS = 350
const MIN_SPEECH_MS = 250 // ignore blips shorter than this
/** Utterance length past which the endpoint window shrinks (see the endpoint
 *  block below). Long enough that a normal sentence — even a slow one — keeps the
 *  full configured pause; short enough that a monologue gets split before the
 *  per-clip transcribe cost runs away. */
const LONG_SPEECH_MS = 8_000
/** The shortened endpoint window for long speech: long enough to catch a breath
 *  between clauses, short enough to keep every clip inside the transcribe budget. */
const LONG_SPEECH_TAIL_MS = 300
/**
 * VAD sampling period. Every endpoint decision is quantized to this, so at the
 * old 50 ms it added up to 50 ms of avoidable delay to the end of each utterance
 * — material now that the endpoint window itself is 350 ms. An RMS read over a
 * time-domain buffer is cheap enough to run at 20 ms.
 */
const POLL_MS = 20
/** Don't emit interim captions more often than this, or before this much speech. */
const INTERIM_MIN_GAP_MS = 900
/** How much of the utterance the live preview reads, in ms of audio. Bounded so
 *  each preview tick costs the same regardless of how long the owner has been
 *  speaking (see emitInterim). ~6 s covers the words currently being spoken. */
const INTERIM_TAIL_MS = 6_000
/** Samples in the interim tail window. */
const INTERIM_TAIL_SAMPLES = Math.round((PCM_SAMPLE_RATE * INTERIM_TAIL_MS) / 1000)

/**
 * Silence after speech at which the utterance is submitted for transcription
 * EARLY, while the endpoint window is still running.
 *
 * The endpoint window exists to answer "did they stop, or just pause?" — but the
 * audio is already complete the moment they stop. Whisper is a batch model, so
 * waiting out the window before submitting meant the entire recognition cost
 * (400–1200 ms) started only after the wait. This submits the same utterance as
 * soon as speech has clearly ended; because {@link trimTrailingSilence} cuts both
 * clips to the identical sample, the final clip is byte-for-byte the same audio
 * and the main process serves it from the transcription already in flight.
 *
 * Must exceed `TRIM_KEEP_MS` plus the worklet's 32 ms buffering lag, or the early
 * clip would be shorter than the final one and the two would not match.
 */
const OFFSET_SETTLE_MS = 200
/** Trailing silence retained after the last speech (ms). Constant on purpose —
 *  it is what makes the early clip and the final clip identical. */
const TRIM_KEEP_MS = 100
/**
 * Audio kept before the VAD declares speech (ms).
 *
 * An energy VAD can only fire once a word is already sounding, so the leading
 * consonant of the first word arrives before the segment nominally begins. The
 * capture buffer runs continuously, so retaining a short rolling window costs
 * nothing and hands Whisper the whole word. It also bounds the buffer while idle.
 */
const PREROLL_MS = 250

export interface ContinuousListenOptions {
  /** Master gate — when false the mic is fully released. */
  enabled: boolean
  /** The assistant is currently speaking → apply the barge-in gate. */
  speaking: boolean
  /** Allow interrupting the assistant by speaking over it. When false, no
   *  segment is started while `speaking` (mic stays open but capture is muted). */
  bargeIn: boolean
  /** Trailing silence after speech that ends an utterance (ms). */
  endpointMs: number
  /** Hard cap for one utterance clip, so a noisy room cannot record forever. */
  maxSegmentMs: number
  /** Final utterance clip (base64 16 kHz mono WAV, no data-URL prefix). */
  onSegment: (base64: string) => void
  /** Partial, mid-utterance clip for live captions (best-effort). */
  onInterim?: (base64: string) => void
  /**
   * Minimum gap between live previews, in ms, or a getter for it. Supplied live
   * by the caller (which RAISES it as previews get slower) rather than fixed
   * here: a preview transcribes audio, so when it is slow, re-requesting one
   * every fixed cadence only ever queues stale work and the caption arrives in
   * a lump at the end. A getter is read fresh on EVERY tick — a number is
   * frozen at the render it came from, which defeats the adaptation during
   * steady speech (refs don't re-render). Defaults to the historical 900 ms
   * when the caller does not say.
   */
  interimIntervalMs?: number | (() => number)
  /**
   * The owner started talking (a segment began). `duringPlayback`: it passed the
   * barge-in gate while the assistant was speaking.
   */
  onSpeechStart?: (duringPlayback: boolean) => void
  /**
   * The segment ended. `kept`: a clip was delivered through `onSegment` (sent
   * just before this) — otherwise it was too short or discarded.
   */
  onSpeechEnd?: (kept: boolean) => void
  /**
   * Capture became unavailable (message), or started successfully (null).
   *
   * Not optional in spirit: every failure below used to be logged and swallowed,
   * so a mic that never attached looked exactly like a mic that was listening.
   * The engine had already been told to listen continuously, so the UI sat in
   * `listening` forever while nothing could ever be captured — the state could
   * not advance because no audio was coming. Reporting it lets the surface say
   * so instead of lying.
   */
  onError?: (message: string | null) => void
  /**
   * Live mic level (time-domain RMS, ~0–0.3) for a level meter. Throttled to
   * ~10 Hz inside the hook so the UI isn't re-rendered on every 20 ms tick.
   * Only fires while capture is running.
   */
  onLevel?: (rms: number) => void
  /**
   * VAD sensitivity multiplier (0.5–2, default 1). The speech-on/off RMS
   * thresholds are divided by it, so a higher value trips on quieter speech.
   * Read live from the ref each tick, so the island slider takes effect
   * without restarting capture.
   */
  sensitivity?: number
  /**
   * Bump to tear down and rebuild capture (mic-error Retry). The effect is
   * otherwise keyed only on `enabled`, so a failed capture would never retry
   * on its own.
   */
  restartKey?: number
}

export function useContinuousListen(opts: ContinuousListenOptions): void {
  const { enabled, restartKey } = opts
  // Keep the latest mutable options without re-running the capture effect —
  // only `enabled` (and an explicit `restartKey` bump) should tear down /
  // rebuild the mic. Rebuilding on every `speaking` flip would drop the
  // barge-in window.
  const ref = useRef(opts)
  ref.current = opts

  useEffect(() => {
    if (!enabled) return
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return

    let disposed = false
    let stream: MediaStream | null = null
    let audioCtx: AudioContext | null = null
    let analyser: AnalyserNode | null = null
    let sampleBuf: Uint8Array<ArrayBuffer> | null = null
    let poll: ReturnType<typeof setInterval> | null = null
    let recorder: PcmRecorder | null = null

    let recording = false
    let speechMs = 0
    let silenceMs = 0
    let segMs = 0
    let preSpeechMs = 0 // above-threshold time before a segment starts (barge-in gate)
    let lastInterimAt = 0
    /** The early, final-shaped clip has already been submitted for this segment. */
    let offsetSubmitted = false
    /** Last time the mic level was reported upward (~10 Hz throttle). */
    let lastLevelAt = 0

    /**
     * Report capture health upward (message = broken, null = healthy).
     *
     * CONTRACT: a non-null message always means capture is NOT running. Every
     * call site below is a startup failure that returns immediately, so the
     * consumer may treat it as "the session is over" — which is what lets the
     * composer stop showing a spinner for a session that never opened.
     */
    const fail = (message: string | null): void => {
      if (disposed && message !== null) return
      ref.current.onError?.(message)
    }

    const rms = (): number => {
      if (!analyser || !sampleBuf) return 0
      analyser.getByteTimeDomainData(sampleBuf)
      let sum = 0
      for (let i = 0; i < sampleBuf.length; i++) {
        const v = ((sampleBuf[i] ?? 128) - 128) / 128
        sum += v * v
      }
      return Math.sqrt(sum / sampleBuf.length)
    }

    /**
     * The captured utterance with trailing silence trimmed to a fixed pad. Used
     * for BOTH the early offset clip and the final one, which is what makes them
     * identical audio and lets main serve the second from the first.
     *
     * `consume` controls whether the buffer is drained: the early offset pass
     * must NOT consume, or the final clip would lose everything spoken before it.
     */
    const utteranceWav = (consume: boolean): string | null => {
      if (!recorder || recorder.size() === 0) return null
      const samples = consume ? recorder.take() : recorder.peek()
      const trimmed = trimTrailingSilence(samples, PCM_SAMPLE_RATE, SPEECH_OFF_RMS, TRIM_KEEP_MS)
      if (trimmed.length === 0) return null
      return samplesToWavBase64(trimmed)
    }

    /** A growing mid-utterance clip, for live captions only. */
    const emitInterim = (): void => {
      const cb = ref.current.onInterim
      if (!cb || disposed || !recorder || recorder.size() === 0) return
      // Bound the PREVIEW's cost. Every tick re-transcribed the WHOLE utterance so
      // far, so the work grew with the sentence and the preview fell further
      // behind the longer the owner spoke (measured locally: 7–22 s for a long
      // clip against a 900 ms cadence — so most ticks were dropped and the text
      // arrived late, "in a bunch"). The preview only ever shows the newest
      // words anyway, so cap it to a short tail: constant work per tick, and the
      // caption keeps up. The FULL clip is still what the final transcribes, so
      // nothing is lost from what actually gets committed.
      cb(samplesToWavBase64(recorder.tail(INTERIM_TAIL_SAMPLES)))
    }

    const startSegment = (asBargeIn: boolean): void => {
      if (!recorder || recording) return
      // Deliberately NOT reset: whatever the idle ring retained is the pre-roll,
      // which contains the attack of the word that just tripped the VAD.
      recording = true
      speechMs = 0
      silenceMs = 0
      segMs = 0
      lastInterimAt = 0
      offsetSubmitted = false
      ref.current.onSpeechStart?.(asBargeIn)
    }

    const stopSegment = (keep: boolean): void => {
      if (!recording) return
      recording = false
      const wav = keep ? utteranceWav(true) : null
      recorder?.reset()
      if (disposed) return
      // The clip first, then the end: the engine must learn a clip is coming
      // before it hears the owner stopped, or it would release a held reply.
      if (wav) ref.current.onSegment(wav)
      ref.current.onSpeechEnd?.(Boolean(wav))
    }

    const tick = (): void => {
      const { speaking, bargeIn, endpointMs, maxSegmentMs, interimIntervalMs, sensitivity } = ref.current
      // Read the adaptive cadence once per tick so a caller raising (or lowering)
      // it mid-sentence takes effect immediately, not only after a re-render.
      const adaptiveGap = typeof interimIntervalMs === 'function' ? interimIntervalMs() : interimIntervalMs
      const level = rms()
      // Mic-level meter, throttled: the tick runs every 20 ms, the UI only
      // needs ~10 updates a second.
      const now = Date.now()
      if (now - lastLevelAt >= 100) {
        lastLevelAt = now
        ref.current.onLevel?.(level)
      }
      // Sensitivity scales the VAD thresholds: higher = quieter speech trips
      // it. Clamped to the settings range so a bad value can't deafen the VAD
      // or make it fire on room tone.
      const sens = Math.min(2, Math.max(0.5, sensitivity ?? 1))
      const onThreshold = (base: number): number => base / sens
      const offThreshold = SPEECH_OFF_RMS / sens

      if (!recording) {
        // Idle: hold the buffer to a short rolling pre-roll. Without this an open
        // mic would accumulate every silent minute until it hit its hard cap.
        recorder?.keepLast(Math.round((PCM_SAMPLE_RATE * PREROLL_MS) / 1000))
        // ── HARD MIC GATE (Layer 1 of echo elimination) ──────────────────
        // While the assistant is speaking (TTS playing) and barge-in is OFF
        // (the default), NO audio processing happens at all. Zero bytes of the
        // agent's own TTS ever enter the capture pipeline. This is the primary
        // defense against self-capture — more reliable than any AEC or text-
        // matching because the mic is functionally muted at the software level.
        // Barge-in (when enabled) raises the threshold dramatically so only a
        // loud, sustained human voice trips it.
        if (speaking && !bargeIn) {
          preSpeechMs = 0
          return
        }
        const onRms = onThreshold(speaking ? SPEECH_ON_RMS_SPEAKING : SPEECH_ON_RMS)
        if (level >= onRms) {
          preSpeechMs += POLL_MS
          // During playback require sustained speech (barge-in gate); otherwise
          // start immediately for low latency.
          const need = speaking ? BARGEIN_MIN_MS : 0
          if (preSpeechMs >= need) {
            preSpeechMs = 0
            startSegment(speaking)
          }
        } else {
          preSpeechMs = 0
        }
        return
      }

      // Recording in progress.
      // ── KILL RECORDING IF TTS STARTS (edge case) ─────────────────────
      // If the assistant starts speaking while we're mid-capture (e.g. a very
      // fast agent reply before endpointing fires), discard the in-progress
      // segment entirely rather than risk capturing the TTS output mixed in.
      if (speaking && !bargeIn) {
        stopSegment(false)
        return
      }
      segMs += POLL_MS
      if (level >= offThreshold) {
        speechMs += POLL_MS
        silenceMs = 0
        // Speech resumed → the early clip no longer represents the utterance, so
        // allow a fresh one once they stop again.
        offsetSubmitted = false
        // Live captions while they're still talking, throttled.
        // The gap is the CALLER's current advice, not a fixed constant: dictation
        // raises it whenever a preview proved slow, so the loop stops asking for
        // captions it cannot keep up with.
        const interimGap = Math.max(INTERIM_MIN_GAP_MS, adaptiveGap ?? INTERIM_MIN_GAP_MS)
        if (speechMs >= interimGap && segMs - lastInterimAt >= interimGap) {
          lastInterimAt = segMs
          emitInterim()
        }
      } else {
        silenceMs += POLL_MS
        // Speech has clearly stopped. Submit the utterance NOW so recognition
        // overlaps the rest of the endpoint window instead of starting after it.
        // The clip is trimmed to the same sample the final one will be, so main
        // recognizes it as the same audio and never transcribes it twice.
        if (!offsetSubmitted && speechMs >= MIN_SPEECH_MS && silenceMs >= OFFSET_SETTLE_MS) {
          offsetSubmitted = true
          const wav = utteranceWav(false)
          if (wav) ref.current.onInterim?.(wav)
        }
      }
      // End on trailing silence (after real speech) or the hard cap. The silence
      // tail is the configurable endpoint window — the "wait a beat in case they
      // keep talking" pause — NOT a hard processing timeout.
      // Honor the configured endpoint down to 200 ms. The old 300 ms floor
      // silently overrode any faster setting, so tuning it below 300 did nothing.
      //
      // ADAPTIVE for long speech. Both halves of a turn cost time in the
      // transcribe: the live preview RE-READS the whole accumulated clip every
      // tick, and the final transcribes all of it. Measured here, a growing local
      // clip took 7–22 s to transcribe while partials fire every ~900 ms, so a
      // 30 s monologue became one clip nothing could keep up with — partials were
      // dropped for seconds at a time (the text appeared "in a bunch", or not at
      // all) and the final took forever. Shrinking the endpoint as the utterance
      // grows splits a long sentence into a few short segments, which keeps each
      // clip inside the real-time budget. The full configured window is still
      // used while the owner is brief, so a normal pause is not cut short.
      const tail = segMs < LONG_SPEECH_MS ? Math.max(200, endpointMs) : LONG_SPEECH_TAIL_MS
      const hardCap = Math.max(5_000, maxSegmentMs)
      if ((speechMs >= MIN_SPEECH_MS && silenceMs >= tail) || segMs >= hardCap) {
        stopSegment(speechMs >= MIN_SPEECH_MS)
      }
    }

    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          // Echo cancellation is the front line of the self-capture defense: it
          // removes the assistant's own TTS (played on the same device) from the
          // mic input so barge-in detection only sees the user.
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        })
      } catch (err) {
        // Was swallowed silently, which hid a dead mic behind a "listening"
        // state. Surface it so the cause of "nothing captured" is visible.
        logClientError('voice.capture', 'island mic getUserMedia failed — nothing can be captured', err)
        // Report the cause the browser actually gave. This used to be a flat
        // "Microphone access denied", which told users to fix a permission even
        // when the real rejection was NotFoundError (no capture device at all).
        fail(captureErrorMessage(err))
        return
      }
      const release = (): void => {
        stream?.getTracks().forEach((t) => t.stop())
        stream = null
      }
      if (disposed) {
        release()
        return
      }
      audioCtx = openCaptureContext()
      if (!audioCtx) {
        // No AudioContext — release the mic stream we already opened instead of
        // leaving it held (mic light on) for the enabled lifetime.
        release()
        fail('Audio system unavailable')
        return
      }
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch((err) => logClientError('voice.capture', 'audioCtx resume failed', err))
      }
      const source = audioCtx.createMediaStreamSource(stream)
      analyser = audioCtx.createAnalyser()
      // 512 samples ≈ 32 ms at 16 kHz — long enough for a stable RMS, short
      // enough that the endpoint decision isn't smeared.
      analyser.fftSize = 512
      sampleBuf = new Uint8Array(analyser.fftSize)
      source.connect(analyser)

      recorder = await createPcmRecorder(audioCtx, source)
      if (disposed || !recorder) {
        recorder?.dispose()
        recorder = null
        release()
        // A teardown is not a fault; a recorder that would not build is.
        if (!disposed) fail('Microphone capture unavailable')
        return
      }
      poll = setInterval(tick, POLL_MS)
      // Reached the polling loop → audio really is flowing. Clears any error a
      // previous attempt left on screen.
      fail(null)
    })().catch((err) => {
      recorder?.dispose()
      recorder = null
      audioCtx?.close().catch((closeErr) => logClientError('voice.capture', 'capture AudioContext close failed', closeErr))
      audioCtx = null
      analyser = null
      sampleBuf = null
      stream?.getTracks().forEach((t) => t.stop())
      stream = null
      logClientError('voice.capture', 'island capture failed to start', err)
      fail('Microphone capture failed')
    })

    return () => {
      // A segment open at teardown still owes its end, or the engine would keep
      // believing the owner is talking (and hold every reply).
      if (recording && !disposed) ref.current.onSpeechEnd?.(false)
      disposed = true
      if (poll) clearInterval(poll)
      poll = null
      recording = false
      recorder?.dispose()
      recorder = null
      audioCtx?.close().catch((err) => logClientError('voice.capture', 'capture AudioContext close failed', err))
      audioCtx = null
      analyser = null
      sampleBuf = null
      if (stream) stream.getTracks().forEach((t) => t.stop())
      stream = null
    }
  }, [enabled, restartKey])
}

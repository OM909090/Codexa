import { createPcmRecorder, openCaptureContext, type PcmRecorder } from './pcmRecorder'
import { PCM_SAMPLE_RATE, samplesToWavBase64, trimTrailingSilence } from './pcm'
import { classifyCaptureError, type CaptureFailure } from './captureError'
import { logClientError } from '../../clientLog'

/**
 * Press-and-hold microphone capture, shared by the island pill and the composer
 * mic button.
 *
 * Both used to carry their own `MediaRecorder` lifecycle — permission race
 * guards, chunk arrays, `onstop` blob assembly, `FileReader` base64 — in ~60
 * near-identical lines each, producing WebM that the main process then had to
 * shell out to ffmpeg to convert. One implementation, emitting the 16 kHz mono
 * WAV Whisper actually consumes.
 *
 * Unlike {@link useContinuousListen} there is no VAD here: the user's finger is
 * the endpoint detector, so this only trims the trailing silence between "stopped
 * speaking" and "released the button".
 */

/**
 * Why a capture could not start, so callers can keep distinct user-facing copy.
 *
 * The failure kinds come from {@link CaptureFailure}, i.e. from the rejection the
 * browser actually raised. This used to be `'ok' | 'unavailable' | 'denied'`, and
 * every `getUserMedia` rejection returned `'denied'` — so a machine with no
 * capture device at all was reported to the user as a permission problem.
 *
 * `'unavailable'` still covers the non-`getUserMedia` cases: no `mediaDevices` in
 * this window, no `AudioContext`, the worklet would not build, or the caller
 * stopped during the async gap. Those are not failures of the device.
 */
export type CaptureStart = 'ok' | 'unavailable' | CaptureFailure

/** Silence trimmed off the end (the gap before the user let go of the button). */
const TRIM_THRESHOLD = 0.012
/** …but keep this much, so the last word isn't clipped mid-decay. */
const TRIM_KEEP_MS = 200

export interface PushToTalkCapture {
  /** True between a successful {@link start} and a {@link stop}/{@link abort}. */
  readonly active: boolean
  /** Open the mic and begin capturing. */
  start(): Promise<CaptureStart>
  /**
   * Stop, release the mic, and return the utterance as base64 16 kHz mono WAV,
   * or null when nothing usable was captured.
   */
  stop(): Promise<string | null>
  /** Release everything WITHOUT producing a clip (abort / unmount). */
  abort(): void
}

export function createPushToTalkCapture(): PushToTalkCapture {
  let stream: MediaStream | null = null
  let ctx: AudioContext | null = null
  let recorder: PcmRecorder | null = null
  /** Desired state. Guards the async gap while the permission prompt is open: a
   *  stop/unmount during it must release the granted stream rather than leave an
   *  orphaned capture holding the OS mic indicator on. */
  let want = false

  const release = (): void => {
    recorder?.dispose()
    recorder = null
    ctx?.close().catch((err) => logClientError('voice.capture', 'push-to-talk AudioContext close failed', err))
    ctx = null
    stream?.getTracks().forEach((t) => t.stop())
    stream = null
  }

  return {
    get active(): boolean {
      return recorder !== null
    },

    async start(): Promise<CaptureStart> {
      if (recorder) return 'ok'
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return 'unavailable'
      want = true
      let granted: MediaStream
      try {
        granted = await navigator.mediaDevices.getUserMedia({ audio: true })
      } catch (err) {
        want = false
        logClientError('voice.capture', 'push-to-talk getUserMedia was refused', err)
        // The real cause, not a blanket "denied" — see CaptureStart above.
        return classifyCaptureError(err)
      }
      if (!want) {
        granted.getTracks().forEach((t) => t.stop())
        return 'unavailable'
      }
      stream = granted
      ctx = openCaptureContext()
      if (!ctx) {
        want = false
        release()
        return 'unavailable'
      }
      const source = ctx.createMediaStreamSource(granted)
      recorder = await createPcmRecorder(ctx, source)
      if (!recorder || !want) {
        want = false
        release()
        return 'unavailable'
      }
      recorder.reset()
      return 'ok'
    },

    async stop(): Promise<string | null> {
      want = false
      const rec = recorder
      if (!rec) {
        release()
        return null
      }
      // Give the worklet a beat to deliver its last buffered frames (32 ms each)
      // so the final syllable isn't cut off by the button release.
      await new Promise((resolve) => setTimeout(resolve, 60))
      const samples = trimTrailingSilence(rec.take(), PCM_SAMPLE_RATE, TRIM_THRESHOLD, TRIM_KEEP_MS)
      release()
      return samples.length > 0 ? samplesToWavBase64(samples) : null
    },

    abort(): void {
      want = false
      release()
    }
  }
}

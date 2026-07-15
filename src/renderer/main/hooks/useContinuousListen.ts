import { useEffect, useRef } from 'react'

/**
 * Continuous, hands-free microphone capture for the island's wake-word queue
 * mode. While `enabled`, it keeps ONE mic stream open and runs a lightweight
 * energy VAD (Web Audio `AnalyserNode`): it starts a `MediaRecorder` when speech
 * begins and stops it after a trailing silence (`endpointMs`), emitting exactly
 * one webm clip per utterance via `onSegment` (base64, no data-URL prefix). The
 * engine transcribes each clip and buffers it until the wake word is heard.
 *
 * It also drives two newer behaviours:
 *   • Live captions — while a segment is recording it periodically emits the
 *     growing clip via `onInterim` so the island can show words as they're
 *     spoken (best-effort; the engine drops these if STT is busy).
 *   • Barge-in — the mic stays hot even while the assistant is SPEAKING. During
 *     playback a raised energy threshold + a minimum sustained-speech gate mean
 *     only a real interruption (not TTS bleed) starts a segment; when it does,
 *     `onSpeechStart` fires so the engine can cut the reply immediately. The
 *     browser's own echo cancellation removes most of the assistant's voice
 *     from the mic input; this gate + the engine's text echo guard cover the rest.
 *
 * Segment-per-utterance (not one long recording) keeps clips independently
 * decodable and maps the queue 1:1 to things the user actually said. When
 * `enabled` flips false the mic is fully released.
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
const POLL_MS = 50
/** MediaRecorder timeslice → how often chunks flush (also the interim cadence). */
const INTERIM_SLICE_MS = 1000
/** Don't emit interim captions more often than this, or before this much speech. */
const INTERIM_MIN_GAP_MS = 900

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
  /** Final utterance clip (base64 webm/wav, no data-URL prefix). */
  onSegment: (base64: string) => void
  /** Partial, mid-utterance clip for live captions (best-effort). */
  onInterim?: (base64: string) => void
  /** Fired the moment a genuine barge-in segment begins (during playback). */
  onSpeechStart?: () => void
}

function pickMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return undefined
  return MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : undefined
}

function blobToBase64(blob: Blob, cb: (base64: string) => void): void {
  const reader = new FileReader()
  reader.onloadend = () => {
    const result = typeof reader.result === 'string' ? reader.result : ''
    const comma = result.indexOf(',')
    const base64 = comma >= 0 ? result.slice(comma + 1) : ''
    if (base64) cb(base64)
  }
  reader.readAsDataURL(blob)
}

export function useContinuousListen(opts: ContinuousListenOptions): void {
  const { enabled } = opts
  // Keep the latest mutable options without re-running the capture effect —
  // only `enabled` should tear down / rebuild the mic. Rebuilding on every
  // `speaking` flip would drop the barge-in window.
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

    let recorder: MediaRecorder | null = null
    let chunks: Blob[] = []
    let recording = false
    let speechMs = 0
    let silenceMs = 0
    let segMs = 0
    let preSpeechMs = 0 // above-threshold time before a segment starts (barge-in gate)
    let lastInterimAt = 0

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

    const emitInterim = (): void => {
      const cb = ref.current.onInterim
      if (!cb || chunks.length === 0 || disposed) return
      const type = recorder?.mimeType || 'audio/webm'
      // Accumulated chunks from the segment start form a complete, decodable clip.
      const blob = new Blob(chunks, { type })
      if (blob.size === 0) return
      blobToBase64(blob, (b64) => { if (!disposed) cb(b64) })
    }

    const startSegment = (asBargeIn: boolean): void => {
      if (!stream || recording) return
      const mime = pickMime()
      try {
        recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
      } catch {
        return
      }
      chunks = []
      recording = true
      speechMs = 0
      silenceMs = 0
      segMs = 0
      lastInterimAt = 0
      recorder.ondataavailable = (e: BlobEvent) => {
        if (e.data && e.data.size > 0) chunks.push(e.data)
        // Fire a live-caption update once we have enough speech, throttled.
        if (speechMs >= INTERIM_MIN_GAP_MS && segMs - lastInterimAt >= INTERIM_MIN_GAP_MS) {
          lastInterimAt = segMs
          emitInterim()
        }
      }
      recorder.onstop = () => {
        const keep = speechMs >= MIN_SPEECH_MS
        const type = recorder?.mimeType || 'audio/webm'
        const blob = new Blob(chunks, { type })
        chunks = []
        recorder = null
        recording = false
        if (!keep || blob.size === 0 || disposed) return
        blobToBase64(blob, (b64) => { if (!disposed) ref.current.onSegment(b64) })
      }
      try {
        // Timeslice so chunks flush periodically (enables interim captions).
        recorder.start(INTERIM_SLICE_MS)
      } catch {
        recording = false
        recorder = null
      }
      if (asBargeIn) ref.current.onSpeechStart?.()
    }

    const stopSegment = (): void => {
      if (recorder && recording && recorder.state !== 'inactive') {
        try {
          recorder.stop()
        } catch {
          recording = false
          recorder = null
        }
      }
    }

    const tick = (): void => {
      const { speaking, bargeIn, endpointMs, maxSegmentMs } = ref.current
      const level = rms()

      if (!recording) {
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
        const onRms = speaking ? SPEECH_ON_RMS_SPEAKING : SPEECH_ON_RMS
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
        // Discard — set speechMs to 0 so onstop drops it (< MIN_SPEECH_MS).
        speechMs = 0
        stopSegment()
        return
      }
      segMs += POLL_MS
      const offRms = SPEECH_OFF_RMS
      if (level >= offRms) {
        speechMs += POLL_MS
        silenceMs = 0
      } else {
        silenceMs += POLL_MS
      }
      // End on trailing silence (after real speech) or the hard cap. The silence
      // tail is the configurable endpoint window — the "wait a beat in case they
      // keep talking" pause — NOT a hard processing timeout.
      const tail = Math.max(300, endpointMs)
      const hardCap = Math.max(5_000, maxSegmentMs)
      if ((speechMs >= MIN_SPEECH_MS && silenceMs >= tail) || segMs >= hardCap) {
        stopSegment()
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
        // Diagnostic: confirm the island mic actually opened (a working capture
        // device was granted). If this never logs but "listening" shows, the
        // mic is unavailable at the OS level — capture can't work.
        console.info('[voice] island mic opened:', stream.getAudioTracks().map((t) => t.label || 'track').join(', ') || 'no tracks')
      } catch (err) {
        // Was swallowed silently, which hid a dead mic behind a "listening"
        // state. Surface it so the cause of "nothing captured" is visible.
        console.warn('[voice] island mic getUserMedia FAILED:', (err as Error)?.name, (err as Error)?.message)
        return
      }
      if (disposed) {
        stream.getTracks().forEach((t) => t.stop())
        stream = null
        return
      }
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Ctor) {
        // No AudioContext — release the mic stream we already opened instead of
        // leaving it held (mic light on) for the enabled lifetime.
        stream.getTracks().forEach((t) => t.stop())
        stream = null
        return
      }
      audioCtx = new Ctor()
      const source = audioCtx.createMediaStreamSource(stream)
      analyser = audioCtx.createAnalyser()
      analyser.fftSize = 1024
      sampleBuf = new Uint8Array(analyser.fftSize)
      source.connect(analyser)
      poll = setInterval(tick, POLL_MS)
    })()

    return () => {
      disposed = true
      if (poll) clearInterval(poll)
      poll = null
      try {
        if (recorder && recorder.state !== 'inactive') {
          recorder.onstop = null
          recorder.ondataavailable = null
          recorder.stop()
        }
      } catch {
        /* ignore */
      }
      recorder = null
      recording = false
      try {
        void audioCtx?.close()
      } catch {
        /* ignore */
      }
      audioCtx = null
      analyser = null
      sampleBuf = null
      if (stream) stream.getTracks().forEach((t) => t.stop())
      stream = null
    }
  }, [enabled])
}

import { PCM_SAMPLE_RATE, resampleLinear } from './pcm'
import { logClientError } from '../../clientLog'
// A real emitted asset, NOT a blob: an AudioWorklet module is fetched as a
// script, so `addModule()` answers to `script-src`, and both windows declare
// `script-src 'self'`. See pcmCollector.worklet.js for the full story.
import pcmWorkletUrl from './pcmCollector.worklet.js?url'

/**
 * Microphone capture as raw PCM, via an `AudioWorklet`.
 *
 * This replaces three near-identical `MediaRecorder` blocks (island continuous
 * listening, the island's push-to-talk pill, and the composer mic) with one
 * implementation, and removes the encode/decode/ffmpeg round-trip that sat
 * between the mic and Whisper on every utterance.
 *
 * A worklet rather than a `ScriptProcessorNode`: the collector runs on the audio
 * render thread, so a busy renderer (streaming tokens, re-rendering a transcript)
 * cannot drop input frames. The processor lives in its own file and is imported
 * with `?url`, so it is served from the app's own bundle and satisfies the
 * `script-src 'self'` both renderer windows declare.
 */

export interface PcmRecorder {
  /** Discard everything captured so far (i.e. begin a new utterance). */
  reset(): void
  /**
   * The same samples {@link PcmRecorder.take} would return, but WITHOUT clearing
   * the buffer. Used when the caller needs the audio more than once (the early
   * "offset" transcription pass) and intends to consume it properly later.
   */
  peek(): Float32Array
  /** Samples captured since the last {@link reset}, at 16 kHz mono. Clears the buffer. */
  take(): Float32Array
  /** Samples currently buffered — cheap, for gating without copying. */
  size(): number
  /**
   * The most recent `maxSamples` samples (at 16 kHz mono), copying only that
   * window — not the whole buffer. Used for live previews, where re-reading the
   * entire growing utterance every tick makes the preview cost grow with the
   * sentence. Does NOT clear the buffer.
   */
  tail(maxSamples: number): Float32Array
  /**
   * Drop the oldest audio, keeping at most `maxSamples` — turning the buffer into
   * a ring while idle.
   *
   * Callers run this between utterances for two reasons: it stops an idle mic
   * accumulating minutes of silence, and what it retains becomes a PRE-ROLL. An
   * energy VAD only fires once a word is already underway, so the first consonant
   * lands before the segment nominally starts; keeping a couple hundred
   * milliseconds means that attack is in the clip Whisper sees.
   */
  keepLast(maxSamples: number): void
  /** Detach from the graph and release the worklet. */
  dispose(): void
}

/**
 * Open an `AudioContext` for capture, preferring one that runs natively at
 * {@link PCM_SAMPLE_RATE}.
 *
 * Asking the platform for 16 kHz lets Chromium resample inside the audio
 * pipeline, which is both higher quality and free compared with doing it in JS.
 * Some ALSA/PulseAudio configurations refuse the rate, so this falls back to the
 * hardware default and {@link createPcmRecorder} resamples instead.
 */
export function openCaptureContext(): AudioContext | null {
  const Ctor =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) {
    logClientError('voice.capture', 'no AudioContext in this window — the microphone cannot be read')
    return null
  }
  let ctx: AudioContext | null = null
  try {
    ctx = new Ctor({ sampleRate: PCM_SAMPLE_RATE })
  } catch (err) {
    logClientError('voice.capture', `a ${PCM_SAMPLE_RATE} Hz AudioContext was refused; resampling in JS instead`, err)
  }
  if (!ctx) {
    try {
      ctx = new Ctor()
    } catch (err) {
      logClientError('voice.capture', 'could not open an AudioContext for capture', err)
      return null
    }
  }
  if (ctx && ctx.state === 'suspended') {
    void ctx.resume().catch((err) => logClientError('voice.capture', 'capture AudioContext resume failed', err))
  }
  return ctx
}

/**
 * Attach a PCM collector to `source`.
 *
 * `maxSeconds` bounds the buffer so a stuck VAD can't grow it without limit;
 * past the cap, further frames are dropped rather than reallocating (the callers
 * all enforce their own hard segment cap well below it).
 */
export async function createPcmRecorder(
  ctx: AudioContext,
  source: AudioNode,
  maxSeconds = 90
): Promise<PcmRecorder | null> {
  if (!ctx.audioWorklet) {
    logClientError('voice.capture', 'AudioWorklet is unavailable — microphone capture cannot start')
    return null
  }

  let node: AudioWorkletNode
  try {
    // Idempotent per AudioContext: re-adding an already-registered module is a
    // no-op, so this is safe on every recorder even though callers share a ctx.
    await ctx.audioWorklet.addModule(pcmWorkletUrl)
    node = new AudioWorkletNode(ctx, 'codexa-pcm-collector', { numberOfOutputs: 1, channelCount: 1 })
  } catch (err) {
    logClientError('voice.capture', `could not start the PCM capture worklet from ${pcmWorkletUrl}`, err)
    return null
  }

  const maxSamples = Math.max(PCM_SAMPLE_RATE, Math.round(ctx.sampleRate * maxSeconds))
  let chunks: Float32Array[] = []
  let total = 0
  let overflowed = false

  node.port.onmessage = (e: MessageEvent<Float32Array>) => {
    const frame = e.data
    if (!(frame instanceof Float32Array) || frame.length === 0) return
    if (total + frame.length > maxSamples) {
      if (!overflowed) {
        overflowed = true
        logClientError('voice.capture', `capture buffer hit its ${maxSeconds}s cap — further audio is being dropped`)
      }
      return
    }
    chunks.push(frame)
    total += frame.length
  }

  // A worklet is only pulled by the graph if it has a path to the destination, so
  // route it through a muted gain node. Without this, `process()` is never called
  // and the recorder silently captures nothing.
  const silent = ctx.createGain()
  silent.gain.value = 0
  source.connect(node)
  node.connect(silent)
  silent.connect(ctx.destination)

  const flatten = (): Float32Array => {
    const flat = new Float32Array(total)
    let offset = 0
    for (const c of chunks) {
      flat.set(c, offset)
      offset += c.length
    }
    // Only pays a cost on the fallback path where 16 kHz was refused.
    return resampleLinear(flat, ctx.sampleRate, PCM_SAMPLE_RATE)
  }

  return {
    reset(): void {
      chunks = []
      total = 0
      overflowed = false
    },
    size(): number {
      return total
    },
    tail(maxSamples: number): Float32Array {
      const cap = Math.max(0, Math.floor(maxSamples))
      // Walk chunks from the newest backwards until the window is filled, so the
      // copied work is bounded by the window — not by how long the owner has
      // been talking.
      const picked: Float32Array[] = []
      let pickedLen = 0
      for (let i = chunks.length - 1; i >= 0 && pickedLen < cap; i--) {
        const c = chunks[i] as Float32Array
        const need = cap - pickedLen
        if (c.length <= need) {
          picked.unshift(c)
          pickedLen += c.length
        } else {
          picked.unshift(c.subarray(c.length - need))
          pickedLen += need
        }
      }
      if (picked.length === 0) return new Float32Array(0)
      const flat = new Float32Array(pickedLen)
      let offset = 0
      for (const c of picked) {
        flat.set(c, offset)
        offset += c.length
      }
      // Chunks are held at the capture rate; resample only the window when the
      // platform refused 16 kHz.
      return resampleLinear(flat, ctx.sampleRate, PCM_SAMPLE_RATE)
    },
    keepLast(maxSamples: number): void {
      const cap = Math.max(0, maxSamples)
      // Whole chunks only: they are uniform and small (32 ms), so this is exact
      // enough for a pre-roll and avoids reallocating a partial Float32Array.
      while (chunks.length > 0 && total - (chunks[0]?.length ?? 0) >= cap) {
        total -= chunks[0]?.length ?? 0
        chunks.shift()
      }
      if (total <= cap) overflowed = false
    },
    peek(): Float32Array {
      return flatten()
    },
    take(): Float32Array {
      const out = flatten()
      chunks = []
      total = 0
      overflowed = false
      return out
    },
    dispose(): void {
      node.port.onmessage = null
      chunks = []
      total = 0
      try {
        source.disconnect(node)
      } catch (err) {
        void err // already torn down with the stream
      }
      try {
        node.disconnect()
        silent.disconnect()
      } catch (err) {
        void err // already detached
      }
    }
  }
}

/**
 * Raw-PCM helpers for microphone capture.
 *
 * Capture used to go through `MediaRecorder` → a compressed WebM/Opus blob →
 * IPC → a temp file → an **ffmpeg spawn** → a 16 kHz WAV → Whisper. That is a
 * process launch and two disk hops per utterance (60–160 ms plus spawn cost),
 * spent converting audio into the exact format the browser could have handed us
 * directly. Capturing 16 kHz mono PCM ourselves removes the encoder, the
 * decoder, and the external binary from the hot path.
 *
 * Everything here is pure and synchronous so it can be reasoned about (and
 * tested) without an AudioContext.
 */

/** The rate Whisper wants. Capturing at it avoids resampling entirely. */
export const PCM_SAMPLE_RATE = 16_000

/** Bytes in a canonical RIFF/WAVE header for 16-bit PCM. */
const WAV_HEADER_BYTES = 44

/**
 * Linear resample. Only used when the platform refuses a 16 kHz `AudioContext`
 * and hands back the hardware rate instead (typically 44.1/48 kHz).
 *
 * Linear interpolation is not a great anti-aliasing filter, but the source is a
 * mic stream that Chromium has already low-passed, the target is speech
 * recognition rather than playback, and the alternative (a polyphase filter) is
 * a lot of code for a fallback path. Downsampling 48→16 kHz this way costs
 * Whisper nothing measurable.
 */
export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input
  if (!Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) return input
  const ratio = fromRate / toRate
  const outLength = Math.max(1, Math.floor(input.length / ratio))
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio
    const left = Math.floor(pos)
    const right = Math.min(left + 1, input.length - 1)
    const frac = pos - left
    out[i] = (input[left] ?? 0) * (1 - frac) + (input[right] ?? 0) * frac
  }
  return out
}

/** RMS amplitude of a sample window (0–1 for normalized float audio). */
export function rmsOf(samples: Float32Array, start = 0, end = samples.length): number {
  const from = Math.max(0, start)
  const to = Math.min(samples.length, end)
  if (to <= from) return 0
  let sum = 0
  for (let i = from; i < to; i++) {
    const v = samples[i] ?? 0
    sum += v * v
  }
  return Math.sqrt(sum / (to - from))
}

/** Window size used when scanning for the end of speech (ms). */
const TRIM_WINDOW_MS = 10

/**
 * Drop trailing silence, keeping a fixed pad of it.
 *
 * This is what makes the "transcribe at speech-offset, reuse for the final clip"
 * optimization safe. The same utterance is submitted twice: once the moment
 * speech stops, and again when the endpoint window expires — the only difference
 * between the two buffers is *more trailing silence*. Because this scan finds the
 * last above-threshold window and then keeps a CONSTANT pad, both submissions
 * produce byte-identical audio, so main can key a transcript cache on content
 * and the second pass costs nothing.
 *
 * The determinism is the contract: `keepMs` must be smaller than the silence
 * already present at the earlier call, or the two results would differ in length.
 */
export function trimTrailingSilence(
  samples: Float32Array,
  sampleRate: number,
  threshold: number,
  keepMs: number
): Float32Array {
  if (samples.length === 0) return samples
  const window = Math.max(1, Math.round((sampleRate * TRIM_WINDOW_MS) / 1000))
  let end = samples.length
  while (end > 0) {
    const from = Math.max(0, end - window)
    if (rmsOf(samples, from, end) >= threshold) break
    end = from
  }
  // Nothing above the threshold anywhere — it is silence all the way down, so
  // there is no speech boundary to preserve; hand back the buffer unchanged and
  // let the caller's own speech gate reject it.
  if (end === 0) return samples
  const pad = Math.max(0, Math.round((sampleRate * keepMs) / 1000))
  const cut = Math.min(samples.length, end + pad)
  return cut >= samples.length ? samples : samples.subarray(0, cut)
}

/**
 * Encode mono float samples as a 16-bit PCM RIFF/WAVE file.
 *
 * Emitted in exactly the shape Whisper consumes (mono, 16-bit, little-endian) so
 * the main process can hand the bytes straight to the model with no conversion
 * step at all — see `wavIsWhisperReady` on the STT side, which validates this
 * header before skipping ffmpeg.
 */
export function encodeWav16(samples: Float32Array, sampleRate: number = PCM_SAMPLE_RATE): Uint8Array {
  const dataBytes = samples.length * 2
  const out = new Uint8Array(WAV_HEADER_BYTES + dataBytes)
  const view = new DataView(out.buffer)

  ascii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true) // file size minus the leading 8 bytes
  ascii(view, 8, 'WAVE')
  ascii(view, 12, 'fmt ')
  view.setUint32(16, 16, true) // PCM fmt chunk length
  view.setUint16(20, 1, true) // audioFormat: 1 = uncompressed PCM
  view.setUint16(22, 1, true) // channels: mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  ascii(view, 36, 'data')
  view.setUint32(40, dataBytes, true)

  let offset = WAV_HEADER_BYTES
  for (let i = 0; i < samples.length; i++) {
    // Clamp before scaling: a sample outside [-1, 1] would wrap around and
    // become loud noise of the opposite sign.
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return out
}

/** Base64-encode bytes without blowing the argument limit on a large buffer. */
export function bytesToBase64(bytes: Uint8Array): string {
  // `String.fromCharCode(...bytes)` overflows the call stack somewhere around
  // 100k arguments, and one second of audio is already 32k samples.
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

/** Samples → the base64 16 kHz mono WAV payload the voice IPC channels expect. */
export function samplesToWavBase64(samples: Float32Array, sampleRate: number = PCM_SAMPLE_RATE): string {
  return bytesToBase64(encodeWav16(samples, sampleRate))
}

function ascii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
}

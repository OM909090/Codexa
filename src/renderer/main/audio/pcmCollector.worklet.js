/**
 * The audio-thread half of microphone capture.
 *
 * ── Why this is a real file and not an inline blob ──────────────────────────
 * It used to be a template string loaded via `URL.createObjectURL`, which kept
 * it out of the build config — and made microphone capture impossible. An
 * AudioWorklet module is fetched as a script, so `addModule()` is governed by
 * the page's `script-src`; both renderer windows declare `script-src 'self'`,
 * which does not permit `blob:`. Chromium therefore rejected every load with
 * `AbortError: Unable to load a worklet's module`, `createPcmRecorder` returned
 * null, and the island sat in `listening` with no microphone attached at all.
 *
 * The alternative was adding `blob:` to `script-src`, which would re-open the
 * injected-script vector that `lockdown.ts` deliberately closes by omitting
 * `unsafe-inline`. Shipping the worklet as an ordinary same-origin asset costs
 * one emitted file and needs no CSP concession, so that is what this is:
 * imported with `?url` and served from the app's own bundle.
 *
 * Runs on the audio render thread, so a busy renderer (streaming tokens,
 * re-rendering a transcript) cannot drop input frames.
 */

/**
 * Frames accumulated before posting to the main thread.
 *
 * 512 at 16 kHz is 32 ms, so the buffer is never more than 32 ms behind live
 * audio. That bound matters: the speech-offset optimization compares a clip
 * captured mid-silence against the final one, and any lag here is trailing audio
 * missing from the earlier clip. 32 ms keeps it comfortably inside the silence
 * both clips share, at ~31 postMessage hops/second — the same bytes as raw
 * 128-frame quanta, two orders of magnitude fewer hops.
 */
const POST_FRAMES = 512

class CodexaPcmCollector extends AudioWorkletProcessor {
  constructor() {
    super()
    this._buf = new Float32Array(POST_FRAMES)
    this._n = 0
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this._buf[this._n++] = ch[i]
        if (this._n === this._buf.length) {
          this.port.postMessage(this._buf.slice(0))
          this._n = 0
        }
      }
    }
    return true
  }
}

registerProcessor('codexa-pcm-collector', CodexaPcmCollector)

import { useEffect, useRef } from 'react'
import { logClientError } from '../../clientLog'
import { codexa, hasBridge } from '../lib/api'

export interface VoicePlaybackOptions {
  /** Reply volume, 0–1 (default 1). Applied to the master gain node. */
  volume?: number
  /** Mute: gain forced to 0 while true (clips still decode/schedule, so the
   *  drain notice and turn flow are unaffected). */
  muted?: boolean
  /**
   * Called when a clip cannot be played (undecodable payload). The clip's
   * audio is gone — a retry would decode the same bytes and fail again — so
   * the surface should offer to restart listening, not to replay the clip.
   * Reported at most once per speech epoch.
   */
  onPlaybackError?: (message: string) => void
}

function clampVolume(v: number | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1
}

/**
 * Speaker Controller — the renderer end of the Voice Runtime.
 *
 * The main-process runtime synthesizes speech sentence-by-sentence and pushes
 * each clip (a `data:audio/wav` URL) over `voice:audio`, in order. This hook is
 * the "Audio Mixer / Speaker" layer: it decodes each clip with the Web Audio API
 * and schedules them on a shared timeline with a short, natural pause between
 * sentences, through a limiter so summed clips can never clip.
 *
 * Barge-in (`voice:flush`) hard-stops every scheduled source and clears the
 * queue instantly. When the queue drains it notifies main so the hands-free
 * follow-up mic only opens once the bot is actually silent.
 *
 * Two windows (main + island) can subscribe; callers pass `enabled=false` in
 * the window that should NOT play (a never-shown BrowserWindow keeps its
 * AudioContext suspended on Linux Electron), and this hook then no-ops.
 *
 * ── Why the drain notice is unconditional ────────────────────────────────────
 * Main arms an 8 s safety timer (`PLAYBACK_DRAIN_SAFETY_MS`) and only re-opens
 * the mic when this hook reports idle. Previously the report was gated on audio
 * having ACTUALLY played, so a clip that failed to decode reported nothing, and
 * the conversation stalled for the full 8 s of silence with no error anywhere. The drain notice is
 * now owed as soon as a clip is ACCEPTED and is always paid, whether the audio
 * played, failed, or was never decodable.
 */

/**
 * Default silence inserted between consecutive sentences (seconds), used when a
 * clip arrives without an explicit gap.
 *
 * This used to be a NEGATIVE offset: clips were overlapped by a 90 ms crossfade,
 * which removed the pause a human leaves at a sentence boundary and made long
 * replies run together breathlessly — while also summing two unity-gain clips
 * into a unity-gain master, which clips. Real speech pauses ~150–400 ms; 120 ms
 * keeps the delivery brisk while restoring the boundary.
 *
 * Main now sends a per-clip gap derived from the line's inferred emotion, so a
 * warning is given room and an excited line is not. See `Prosody.gapMs`.
 */
const SENTENCE_GAP_S = 0.12
/** Clamp for a gap supplied by main, so a bad value can't stall or run together. */
const MIN_GAP_S = 0.02
const MAX_GAP_S = 0.6
/** Fade in/out envelope length (seconds) — prevents edge clicks. */
const FADE_S = 0.02
/** Minimum lead time before a newly scheduled clip may start. */
const SCHEDULE_LEAD_S = 0.02
/** How many clips may decode concurrently (decode is CPU-bound, not ordered). */
const DECODE_PARALLEL = 2

/**
 * Decode a `data:<mime>;base64,<payload>` URL to an ArrayBuffer without fetch()
 * (which CSP `connect-src` governs for data: URLs). Returns null for non-base64
 * data URLs or anything that isn't a data: URL, so the caller can fall back.
 */
function dataUrlToArrayBuffer(url: string): ArrayBuffer | null {
  if (!url.startsWith('data:')) return null
  const comma = url.indexOf(',')
  if (comma < 0) return null
  const meta = url.slice(5, comma)
  if (!/;base64$/i.test(meta)) return null
  try {
    const bin = atob(url.slice(comma + 1))
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes.buffer
  } catch (err) {
    logClientError('voice.playback', 'clip payload was not valid base64', err)
    return null
  }
}

export function useVoicePlayback(enabled: boolean = true, opts: VoicePlaybackOptions = {}): void {
  // Latest options without rebuilding the audio graph: volume/mute must be
  // adjustable live (island slider) without tearing down the AudioContext.
  const optsRef = useRef(opts)
  optsRef.current = opts
  const { volume, muted } = opts
  /** The master gain node, so a separate effect can apply volume live. */
  const masterRef = useRef<GainNode | null>(null)

  // Apply volume/mute to the live master gain (no-op until the graph exists).
  useEffect(() => {
    const master = masterRef.current
    if (master) master.gain.value = muted ? 0 : clampVolume(volume)
  }, [volume, muted])

  useEffect(() => {
    if (!hasBridge) return
    if (!enabled) return

    const Ctor =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) {
      logClientError('voice.playback', 'no AudioContext in this window — spoken replies cannot play')
      return
    }

    let disposed = false
    const ctx = new Ctor()
    // Limiter before the destination. Every clip is synthesized at full scale, so
    // scheduling two of them with any temporal proximity summed above unity and
    // clipped audibly. A gentle compressor keeps the summed bus clean without
    // audibly pumping single-clip speech.
    const limiter = ctx.createDynamicsCompressor()
    limiter.threshold.value = -3
    limiter.knee.value = 6
    limiter.ratio.value = 12
    limiter.attack.value = 0.003
    limiter.release.value = 0.12
    const master = ctx.createGain()
    master.gain.value = optsRef.current.muted ? 0 : clampVolume(optsRef.current.volume)
    masterRef.current = master
    master.connect(limiter)
    limiter.connect(ctx.destination)

    // Prewarm the context so the FIRST clip doesn't pay a resume. An autoplay
    // policy may keep it suspended until a gesture; `schedule` resumes again.
    if (ctx.state === 'suspended') {
      ctx.resume().catch((err) => logClientError('voice.playback', 'AudioContext prewarm resume failed', err))
    }

    /** One queued clip and the pause its emotion asks for afterwards. */
    const pending: Array<{ url: string; gapS: number }> = []
    const active = new Set<AudioBufferSourceNode>()
    let decoding = 0
    /** Earliest ctx-timeline moment the NEXT clip may start — i.e. the end of the
     *  last scheduled clip plus that clip's own trailing pause. */
    let nextStart = 0
    /**
     * True while main is OWED a drain notice. Set the moment a clip is accepted
     * (not when it successfully plays), so a decode failure or a mute fallback
     * still releases main's 8 s wait instead of stalling the conversation.
     */
    let drainOwed = false
    let speechEpoch = 0
    /** Epoch of the last reported playback failure — one error per epoch, so a
     *  reply made of several bad clips surfaces once, not once per sentence. */
    let errorReportedEpoch = -1
    const reportPlaybackError = (epoch: number): void => {
      if (errorReportedEpoch === epoch) return
      errorReportedEpoch = epoch
      optsRef.current.onPlaybackError?.('Reply could not be played')
    }

    const decodeUrl = async (dataUrl: string): Promise<AudioBuffer | null> => {
      try {
        // Decode the base64 `data:audio/...` payload DIRECTLY rather than via
        // fetch(). A fetch() of a data: URL is governed by CSP `connect-src`;
        // if `data:` isn't allow-listed there the fetch is blocked and every
        // TTS clip silently fails to decode (the island shows "speaking" but is
        // mute). Parsing the base64 ourselves makes playback CSP-independent
        // and avoids a network round-trip. Non-data URLs fall back to fetch.
        const bytes = dataUrlToArrayBuffer(dataUrl) ?? (await (await fetch(dataUrl)).arrayBuffer())
        return await ctx.decodeAudioData(bytes)
      } catch (err) {
        // A failed decode is the exact fault that used to stall the loop for 8 s
        // with only a console line. It is now reported AND it still drains below.
        logClientError('voice.playback', 'clip decode failed — this sentence will be silent', err)
        return null
      }
    }

    const maybeIdle = (): void => {
      if (disposed) return
      if (pending.length === 0 && decoding === 0 && active.size === 0 && drainOwed) {
        drainOwed = false
        codexa.notifyVoicePlaybackIdle().catch((err) =>
          logClientError('voice.playback', 'could not report playback-idle to main', err)
        )
      }
    }

    const schedule = (buf: AudioBuffer, gapAfterS: number): void => {
      if (ctx.state === 'suspended') {
        ctx.resume().catch((err) => logClientError('voice.playback', 'AudioContext resume failed', err))
      }
      const now = ctx.currentTime
      // `nextStart` already includes the PREVIOUS clip's trailing pause, so the
      // boundary is owned by the sentence that ended — which is the one whose
      // emotion decided how much space it needed.
      const start = Math.max(now + SCHEDULE_LEAD_S, nextStart)
      const end = start + buf.duration

      const src = ctx.createBufferSource()
      src.buffer = buf
      const g = ctx.createGain()
      src.connect(g).connect(master)

      // Short click-suppressing envelope (exponential ramps can't hit 0 → 1e-4).
      const fade = Math.min(FADE_S, buf.duration / 4)
      g.gain.setValueAtTime(0.0001, start)
      g.gain.exponentialRampToValueAtTime(1, start + fade)
      g.gain.setValueAtTime(1, Math.max(start + fade, end - fade))
      g.gain.exponentialRampToValueAtTime(0.0001, end)

      src.start(start)
      nextStart = end + gapAfterS
      active.add(src)
      src.onended = () => {
        active.delete(src)
        try {
          g.disconnect()
        } catch (err) {
          void err // node already torn down by stopAll(); nothing to release
        }
        maybeIdle()
      }
    }

    /**
     * Decode workers. Clips must PLAY in order, but they may DECODE in parallel,
     * so a long sentence no longer blocks the decode of the one after it. Order is
     * preserved because `schedule` appends to a monotonic timeline cursor and the
     * queue is drained head-first.
     */
    const pumpDecode = (): void => {
      while (decoding < DECODE_PARALLEL && pending.length > 0 && !disposed) {
        const clip = pending.shift()
        if (clip === undefined) break
        decoding++
        // The epoch this clip belongs to. `stopAll` (barge-in / flush) bumps
        // `speechEpoch`, so a decode already in flight when the user interrupted
        // must NOT be scheduled afterwards. It previously checked only `disposed`,
        // so a clip that finished decoding just after a barge-in was still queued —
        // and because `stopAll` also resets `nextStart` to 0, it played IMMEDIATELY:
        // the assistant carried on speaking a sentence from the reply the user had
        // just interrupted.
        const epoch = speechEpoch
        void (async () => {
          // try/finally, not a bare decrement: if scheduling throws, the decode
          // slot must still be released or the queue wedges and main sits out its
          // full 8 s drain timeout waiting for a clip that will never arrive.
          try {
            const buf = await decodeUrl(clip.url)
            if (disposed || epoch !== speechEpoch) return
            if (buf) {
              schedule(buf, clip.gapS)
            } else {
              // Undecodable clip: the sentence is silent. Report it (once per
              // epoch) instead of leaving the island showing "Speaking" while
              // nothing is heard; the drain notice below still releases main.
              reportPlaybackError(epoch)
            }
          } finally {
            decoding--
          }
          // Continue the chain, then settle the drain if this was the last clip.
          pumpDecode()
          maybeIdle()
        })().catch((err) => {
          logClientError('voice.playback', 'clip decode worker failed', err)
          maybeIdle()
        })
      }
    }

    const stopAll = (): void => {
      speechEpoch++
      for (const src of active) {
        try {
          src.onended = null
          src.stop()
          src.disconnect()
        } catch (err) {
          void err // already stopped/ended — nothing further to release
        }
      }
      active.clear()
      pending.length = 0
      nextStart = 0
      // A barge-in means main is no longer waiting on a natural drain (it drove
      // the interrupt), so the debt is cleared rather than paid.
      drainOwed = false
    }

    const unsub = codexa.onVoiceAudio((dataUrl, gapMs) => {
      if (!dataUrl || disposed) return
      drainOwed = true
      // Main supplies the trailing pause this line's emotion asks for. Clamped
      // here rather than trusted: a bad value would either run sentences together
      // or leave the user waiting through silence that looks like a hang.
      const gapS =
        typeof gapMs === 'number' && Number.isFinite(gapMs)
          ? Math.min(MAX_GAP_S, Math.max(MIN_GAP_S, gapMs / 1000))
          : SENTENCE_GAP_S
      pending.push({ url: dataUrl, gapS })
      pumpDecode()
    })

    // Barge-in: hard-clear the queue + stop every scheduled source immediately.
    const unsubFlush = codexa.onVoiceFlush(() => {
      stopAll()
    })

    return () => {
      disposed = true
      masterRef.current = null
      unsub()
      unsubFlush()
      stopAll()
      ctx.close().catch((err) => logClientError('voice.playback', 'AudioContext close failed', err))
    }
  }, [enabled])
}

import { useEffect } from 'react'
import { codexa, hasBridge } from '../lib/api'

/**
 * Speaker Controller — the renderer end of the Voice Runtime.
 *
 * The main-process runtime synthesizes speech sentence-by-sentence and pushes
 * each clip (a `data:audio/wav` URL) over `voice:audio`, in order. This hook is
 * the "Audio Mixer / Crossfade / Speaker" layer: it decodes each clip with the
 * Web Audio API and schedules them back-to-back on a shared timeline with a
 * short (~90 ms) crossfade, so live speech has no clicks or gaps between
 * sentences — it sounds like one continuous voice.
 *
 * Barge-in (`voice:flush`) hard-stops every scheduled source and clears the
 * queue instantly. When the queue drains after playing, it notifies main so the
 * hands-free follow-up mic only opens once the bot is actually silent.
 *
 * Two windows (main + island) can subscribe; callers pass `enabled=false` in
 * the window that should NOT play (a never-shown BrowserWindow keeps its
 * AudioContext suspended on Linux Electron), and this hook then no-ops.
 */

/** Crossfade overlap between consecutive clips (seconds). */
const CROSSFADE_S = 0.09
/** Fade in/out envelope length (seconds). */
const FADE_S = 0.06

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
  } catch {
    return null
  }
}

export function useVoicePlayback(enabled: boolean = true): void {
  useEffect(() => {
    if (!hasBridge) return
    if (!enabled) return

    const Ctor =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return

    let disposed = false
    const ctx = new Ctor()
    const master = ctx.createGain()
    master.gain.value = 1
    master.connect(ctx.destination)

    const pending: string[] = []
    const active = new Set<AudioBufferSourceNode>()
    let decoding = false
    let scheduledEnd = 0 // ctx-timeline end of the last scheduled clip
    let everPlayed = false
    let speechEpoch = 0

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
        console.warn('[voice] clip decode failed:', (err as Error)?.message || err)
        return null
      }
    }

    const maybeIdle = (): void => {
      if (disposed) return
      if (pending.length === 0 && !decoding && active.size === 0 && everPlayed) {
        everPlayed = false
        if (hasBridge) void codexa.notifyVoicePlaybackIdle()
      }
    }

    const schedule = (buf: AudioBuffer): void => {
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined)
      const now = ctx.currentTime
      // Overlap with the tail of the previous clip for a seamless crossfade.
      const start = Math.max(now + 0.02, scheduledEnd - CROSSFADE_S)
      const end = start + buf.duration

      const src = ctx.createBufferSource()
      src.buffer = buf
      const g = ctx.createGain()
      src.connect(g).connect(master)

      // Fade-in, hold, fade-out (exponential ramps can't hit 0 → use 1e-4).
      g.gain.setValueAtTime(0.0001, start)
      g.gain.exponentialRampToValueAtTime(1, start + FADE_S)
      g.gain.setValueAtTime(1, Math.max(start + FADE_S, end - FADE_S))
      g.gain.exponentialRampToValueAtTime(0.0001, end)

      src.start(start)
      scheduledEnd = end
      everPlayed = true
      active.add(src)
      src.onended = () => {
        active.delete(src)
        try {
          g.disconnect()
        } catch {
          /* ignore */
        }
        maybeIdle()
      }
    }

    const pumpDecode = async (): Promise<void> => {
      if (decoding) return
      decoding = true
      try {
        while (pending.length && !disposed) {
          const url = pending.shift()
          if (url === undefined) break
          const buf = await decodeUrl(url)
          if (disposed) return
          if (buf) schedule(buf)
        }
      } finally {
        decoding = false
        maybeIdle()
      }
    }

    const stopAll = (): void => {
      speechEpoch++
      for (const src of active) {
        try {
          src.onended = null
          src.stop()
          src.disconnect()
        } catch {
          /* ignore */
        }
      }
      active.clear()
      pending.length = 0
      scheduledEnd = 0
      everPlayed = false
      try {
        window.speechSynthesis?.cancel()
      } catch {
        /* ignore */
      }
    }

    const unsub = codexa.onVoiceAudio((dataUrl) => {
      if (!dataUrl || disposed) return
      pending.push(dataUrl)
      void pumpDecode()
    })

    const unsubSpeak = codexa.onVoiceSpeak((text) => {
      if (!text || disposed || typeof window === 'undefined' || !window.speechSynthesis) return
      const epoch = ++speechEpoch
      try {
        window.speechSynthesis.cancel()
        const utterance = new SpeechSynthesisUtterance(text)
        utterance.onend = () => {
          if (!disposed && epoch === speechEpoch) void codexa.notifyVoicePlaybackIdle()
        }
        utterance.onerror = () => {
          if (!disposed && epoch === speechEpoch) void codexa.notifyVoicePlaybackIdle()
        }
        window.speechSynthesis.speak(utterance)
      } catch {
        /* ignore */
      }
    })

    // Barge-in: hard-clear the queue + stop every scheduled source immediately.
    const unsubFlush = codexa.onVoiceFlush(() => {
      stopAll()
    })

    return () => {
      disposed = true
      unsub()
      unsubSpeak()
      unsubFlush()
      stopAll()
      try {
        void ctx.close()
      } catch {
        /* ignore */
      }
    }
  }, [enabled])
}

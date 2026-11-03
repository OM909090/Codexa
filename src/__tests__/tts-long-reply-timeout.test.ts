import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ChatterboxCloudPlugin, type CloudConfig } from '../main/voice/plugins/ChatterboxCloudPlugin'

/**
 * REGRESSION: the cloud voice went SILENT for long agent replies.
 *
 * Reported shape: a short reply spoke fine; a long reply (a ~1200-char news
 * digest) produced the text but NO audio, and nothing was logged — the owner
 * could not tell whether the reply was lost, the server was down, or a setting
 * was wrong.
 *
 * Root cause pinned here: a FLAT 30 s synth budget for every line. Generation
 * time scales with text, so the SentenceSplitter's 240-char units from a long
 * reply exceeded it and were aborted mid-generation — while short lines fit
 * comfortably. That is exactly the size-dependent symptom.
 *
 * These tests drive the plugin's OWN timer with fake timers, and the fetch stub
 * HONOURS its AbortSignal — so a request killed by the budget really does reject,
 * and the assertions below genuinely distinguish the fixed behaviour from the
 * flat-budget bug rather than passing either way.
 */

const endpoint = 'http://127.0.0.1:59999'

/** A minimal but VALID RIFF/WAVE container (8 kHz mono, 8 samples). */
function wavBytes(): Buffer {
  const data = Buffer.alloc(8)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(8000, 24) // sample rate
  header.writeUInt32LE(8000, 28) // byte rate
  header.writeUInt16LE(1, 32)
  header.writeUInt16LE(8, 34) // bits per sample
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

function cloudConfig(): CloudConfig {
  return { endpoint, voice: 'default' } as CloudConfig
}

const PARAMS = { voice: 'default', speed: 1, noise: 0.6, emotion: 'neutral' } as never

/**
 * A fetch stub that resolves with a valid WAV after `delayMs`, but REJECTS with
 * an AbortError as soon as its signal fires — the real behaviour of `fetch`.
 * `resolveNow()` lets a test answer early.
 */
function slowFetch(delayMs: number): { stub: ReturnType<typeof vi.fn>; resolveNow: () => void } {
  let resolveNow!: () => void
  const stub = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
    let settled = false
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        if (settled) return
        settled = true
        const err = new Error('The operation was aborted')
        err.name = 'AbortError'
        reject(err)
      }
      if (init?.signal) {
        if (init.signal.aborted) return onAbort()
        init.signal.addEventListener('abort', onAbort, { once: true })
      }
      resolveNow = () => {
        if (settled) return
        settled = true
        const w = wavBytes()
        resolve({
          ok: true,
          headers: { get: () => 'audio/wav' },
          arrayBuffer: async () => w.buffer.slice(w.byteOffset, w.byteOffset + w.byteLength)
        })
      }
      setTimeout(resolveNow, delayMs)
    })
  })
  return { stub, resolveNow: () => resolveNow() }
}

describe('ChatterboxCloudPlugin — long replies must not time out silently', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('keeps a long line alive past the old flat 30 s budget', async () => {
    // ~330 chars — longer than the 240-char soft cap a long reply is split into.
    const long = 'Aaj ka update Om. '.repeat(15)
    expect(long.length).toBeGreaterThan(240)

    // The server needs 45 s for this line: past the OLD 30 s ceiling, inside the
    // length-scaled one.
    const { stub, resolveNow } = slowFetch(45_000)
    vi.stubGlobal('fetch', stub)

    const plugin = new ChatterboxCloudPlugin(() => cloudConfig())
    const p = plugin.generate(long, PARAMS, new AbortController().signal)

    await vi.advanceTimersByTimeAsync(45_000)

    // Under the old flat budget this request was aborted at 30 s and the line
    // was lost; the length-scaled budget lets it through.
    expect(stub).toHaveBeenCalledTimes(1)
    const clip = await p
    expect(clip, 'a long line must survive past the old 30 s ceiling').not.toBeNull()
    void resolveNow
  })

  it('still gives up eventually when the server never answers', async () => {
    const long = 'Aaj ka update Om. '.repeat(15)
    // Never resolves on its own; only the plugin's budget can end it.
    const { stub } = slowFetch(10 * 60_000)
    vi.stubGlobal('fetch', stub)

    const plugin = new ChatterboxCloudPlugin(() => cloudConfig())
    const p = plugin.generate(long, PARAMS, new AbortController().signal)

    // Past the scaled ceiling (30 s + chars × 0.5 s, clamped to 180 s).
    await vi.advanceTimersByTimeAsync(200_000)

    const clip = await p
    expect(clip).toBeNull()
    // Bounded: a dead server must not hang the speaker indefinitely.
    expect(stub).toHaveBeenCalledTimes(1)
  })

  it('a caller barge-in aborts WITHOUT being treated as a timeout', async () => {
    const long = 'Aaj ka update Om. '.repeat(15)
    const { stub } = slowFetch(10 * 60_000)
    vi.stubGlobal('fetch', stub)

    const ac = new AbortController()
    const plugin = new ChatterboxCloudPlugin(() => cloudConfig())
    const p = plugin.generate(long, PARAMS, ac.signal)

    await vi.advanceTimersByTimeAsync(10)
    ac.abort() // the owner interrupted

    expect(await p).toBeNull()
    expect(stub).toHaveBeenCalledTimes(1)
  })
})
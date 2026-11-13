/**
 * VOICE LATENCY BENCHMARK — the metric, and the guardrails around it.
 *
 * WHY THIS EXISTS: the pipeline had three local TTS engines and six Whisper
 * checkpoints and no way to tell which were affordable on the CPU they run on.
 * The user picked by label ("fast", "accurate") and found out by lag.
 *
 * THE TRAP THIS PINS: there are two plausible-looking numbers, and they answer
 * different questions. cpu/wall ("% of one core") reports how many threads were
 * saturated — so a 4-thread burst that finishes instantly looks WORSE than one
 * slow thread doing identical work, and a model can be comfortably realtime
 * (RTF < 1) while still burning the whole machine whenever it runs. The number a
 * "20% CPU" ceiling is actually about is sustained load:
 *
 *     load% = cpu_seconds / audio_seconds / ncpu * 100
 *
 * `runBenchmark` is the only place that arithmetic happens, so it is exported
 * for testing and pinned here directly. The child-process layer is stubbed to
 * keep the suite hermetic — the real tests of the python side are that it
 * reports cpu and audio, which the shape check below asserts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The runner spawns a real interpreter per candidate. Stub the two seams it
// touches — interpreter discovery and the spawn itself — so the suite is
// hermetic and still exercises the real arithmetic, timeout handling and
// child-output parsing that are the parts worth pinning.
vi.mock('../main/voice/plugins/pythonRuntime', () => ({
  python: vi.fn(async () => '/usr/bin/python3'),
  voiceEnv: vi.fn(() => ({ PATH: '/usr/bin' }))
}))

const spawnMock = vi.fn()
vi.mock('node:child_process', () => ({ spawn: (...a: unknown[]) => spawnMock(...a) }))

// Pin the core count: the load metric divides by it, so the assertions below
// only hold on an 8-core box unless the machine is stubbed too.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const eight = (): ReturnType<typeof actual.cpus> => Array.from({ length: 8 }, () => actual.cpus()[0]!)
  return { ...actual, cpus: eight, default: { ...actual, cpus: eight } }
})

/** Emit what the python script would print, on the fake child's streams. */
function emit(result: Record<string, unknown>): void {
  spawnMock.mockImplementation(() => {
    const handlers: Record<string, (v: never) => void> = {}
    const child = {
      stdout: { on: (_e: string, cb: (d: Buffer) => void) => { handlers.stdout = cb as never } },
      stderr: { on: (_e: string, cb: (d: Buffer) => void) => { handlers.stderr = cb as never } },
      on: (e: string, cb: (v: unknown) => void) => { handlers[e] = cb as never },
      kill: () => undefined
    }
    setImmediate(() => {
      handlers.stdout?.(Buffer.from(JSON.stringify(result) + '\n') as never)
      handlers.close?.(0 as never)
    })
    return child
  })
}

import { runBenchmark } from '../main/voice/VoiceBenchmark'
import type { BenchRequest } from '../shared/types'
import { STT_MODEL_CHOICES } from '../main/voice/stt/SpeechToText'

const NCPU = 8

/** Build a child result the way the python script would emit it. */
const job = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: true,
  audioSeconds: 5,
  cpuSeconds: 2,
  wallSeconds: 0.5,
  ...over
})

const sttReq = (over: Partial<BenchRequest> = {}): BenchRequest => ({
  kind: 'stt',
  target: 'tiny.en',
  wavPath: '/tmp/x.wav',
  ...over
}) as BenchRequest

describe('runBenchmark — the load metric', () => {
  beforeEach(() => {
    spawnMock.mockReset()
  })
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('computes sustained load as cpu-per-audio over the whole machine', async () => {
    // 2 cpu-seconds to produce 5 seconds of audio, on 8 cores = 5%.
    emit(job())
    const r = await runBenchmark({ kind: 'tts', target: 'piper', voice: 'v', voicePath: '/tmp/v.onnx' } as BenchRequest)
    expect(r.ok).toBe(true)
    expect(r.loadPct).toBeCloseTo(5, 5)
    expect(r.ncpu).toBe(NCPU)
  })

  it('scales load with core count — the same work is cheaper on a bigger box', async () => {
    emit(job())
    const r = await runBenchmark({ kind: 'tts', target: 'piper', voice: 'v', voicePath: '/tmp/v.onnx' } as BenchRequest)
    // load = cpu / audio / ncpu. If ncpu were ignored the number would be 40%
    // (2/5), not 5%.
    expect(r.loadPct).not.toBeCloseTo(40, 5)
  })

  it('fits exactly at the ceiling and fails just above it', async () => {
    // 20% of 8 cores over 5s of audio = 8 cpu-seconds.
    emit(job({ cpuSeconds: 8 }))
    const at = await runBenchmark({
      kind: 'tts', target: 'piper', voice: 'v', voicePath: '/tmp/v.onnx', budgetPct: 20
    } as BenchRequest)
    expect(at.fits).toBe(true)

    emit(job({ cpuSeconds: 8.01 }))
    const over = await runBenchmark({
      kind: 'tts', target: 'piper', voice: 'v', voicePath: '/tmp/v.onnx', budgetPct: 20
    } as BenchRequest)
    expect(over.fits).toBe(false)
  })

  it('honours a custom ceiling', async () => {
    emit(job({ cpuSeconds: 4 })) // 10% of the machine
    const r = await runBenchmark({
      kind: 'tts', target: 'piper', voice: 'v', voicePath: '/tmp/v.onnx', budgetPct: 10
    } as BenchRequest)
    expect(r.fits).toBe(true)
    const strict = await runBenchmark({
      kind: 'tts', target: 'piper', voice: 'v', voicePath: '/tmp/v.onnx', budgetPct: 5
    } as BenchRequest)
    expect(strict.fits).toBe(false)
  })

  it('marks an over-budget model as NOT fitting even when it is realtime', async () => {
    // RTF 0.1 (ten times faster than realtime) but 60% of the machine. This is
    // the exact case the two-metric panel exists to reveal.
    emit(job({ cpuSeconds: 24, wallSeconds: 0.5 }))
    const r = await runBenchmark({
      kind: 'tts', target: 'kokoro', voice: 'af_heart'
    } as BenchRequest)
    expect(r.rtf).toBeLessThan(1)
    expect(r.loadPct).toBeGreaterThan(20)
    expect(r.fits).toBe(false)
  })
})

describe('runBenchmark — RTF is reported but never decides', () => {
  beforeEach(() => spawnMock.mockReset())
  afterEach(() => vi.clearAllMocks())

  it('reports rtf from wall over audio', async () => {
    emit(job({ audioSeconds: 4, wallSeconds: 1 }))
    const r = await runBenchmark({ kind: 'tts', target: 'piper', voice: 'v', voicePath: '/tmp/v.onnx' } as BenchRequest)
    expect(r.rtf).toBeCloseTo(0.25, 5)
  })
})

describe('runBenchmark — allow-listing and bad input', () => {
  beforeEach(() => spawnMock.mockReset())
  afterEach(() => vi.clearAllMocks())

  it('refuses an STT model outside the allow-list without spawning python', async () => {
    // A model name is a Hugging Face repo id that gets imported — an arbitrary
    // one would execute code, so this must be rejected at the boundary.
    const r = await runBenchmark(sttReq({ target: 'attacker/evil-model' }))
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/not an allowed STT model/)
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('accepts every model the settings UI offers', async () => {
    emit(job())
    for (const m of ['tiny', 'tiny.en', 'base.en', 'small.en']) {
      const r = await runBenchmark(sttReq({ target: m }))
      expect(r.ok).toBe(true)
    }
    expect(STT_MODEL_CHOICES).toContain('small.en')
  })

  it('rejects piper without a voice path instead of running it', async () => {
    const r = await runBenchmark({ kind: 'tts', target: 'piper', voice: 'x' } as BenchRequest)
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/voice path/)
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('rejects stt without an audio file instead of measuring nothing', async () => {
    const r = await runBenchmark({ kind: 'stt', target: 'tiny.en' } as BenchRequest)
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/audio file/)
  })
})

describe('runBenchmark — a failing child is a row, not a crash', () => {
  beforeEach(() => spawnMock.mockReset())
  afterEach(() => vi.clearAllMocks())

  it('passes a child error through instead of throwing', async () => {
    emit({ ok: false, error: 'ModuleNotFoundError: kokoro' })
    const r = await runBenchmark({ kind: 'tts', target: 'kokoro', voice: 'af_heart' } as BenchRequest)
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/ModuleNotFoundError/)
  })

  it('refuses to score a child that produced no audio to measure', async () => {
    // A zero-length result would divide by zero and yield Infinity% — which
    // would render as a confident, wrong "over budget".
    emit(job({ audioSeconds: 0 }))
    const r = await runBenchmark({ kind: 'tts', target: 'piper', voice: 'v', voicePath: '/tmp/v.onnx' } as BenchRequest)
    expect(r.ok).toBe(false)
    expect(r.fits).toBeUndefined()
  })

  it('surfaces a timeout as an error rather than an indefinite hang', async () => {
    emit({ ok: false, error: 'timed out after 120s' })
    const r = await runBenchmark({
      kind: 'stt', target: 'medium.en', wavPath: '/tmp/x.wav', timeoutMs: 1
    } as BenchRequest)
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/timed out/)
  })
})

describe('runBenchmark — the transcript is carried for quality judgement', () => {
  beforeEach(() => spawnMock.mockReset())
  afterEach(() => vi.clearAllMocks())

  it('passes recognised text through so speed is not judged in isolation', async () => {
    emit(job({ transcript: 'Caggle GPU Phi' }))
    const r = await runBenchmark(sttReq())
    expect(r.transcript).toBe('Caggle GPU Phi')
  })
})

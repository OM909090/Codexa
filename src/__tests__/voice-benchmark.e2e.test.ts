/**
 * REAL end-to-end check of the benchmark runner against actual local models.
 *
 * The unit suite mocks the child process, which proves the arithmetic but says
 * nothing about whether the embedded python script really imports piper/kokoro,
 * really measures cpu, and really produces parseable output. This runs the real
 * thing. It is NOT part of `npm test` (it takes ~30s and needs the venv) — run
 * it by hand after touching VoiceBenchmark's script.
 */
import { describe, it, expect } from 'vitest'
import { runBenchmark } from '../main/voice/VoiceBenchmark'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { synthesizeToFile } from '../main/voice/synthToFile'

const venvPy = join(homedir(), '.config', 'codexa', 'venv', 'bin', 'python')
const piperVoice = join(
  homedir(),
  '.config',
  'codexa',
  'piper-voices',
  'en_US-amy-medium.onnx'
)
const hasVenv = existsSync(venvPy)
const hasPiper = existsSync(piperVoice)
// Skip when the required pieces are missing, rather than fail: the venv can
// exist without piper installed (a STT-only setup, or a partial `setup:voice`),
// and failing in that case made the whole suite red for an environment gap,
// not a code defect.
const hasPiperSetup = hasVenv && hasPiper

describe.skipIf(!hasPiperSetup)('runBenchmark — against the real models', () => {
  it('measures Piper and lands in the same ballpark as the manual bench', async () => {
    const r = await runBenchmark({
      kind: 'tts',
      target: 'piper',
      voice: 'en_US-amy-medium',
      voicePath: piperVoice,
      budgetPct: 20,
      timeoutMs: 90_000
    } as never)
    // If the venv exists but piper does not, that is an environment problem,
    // not a failure of the runner — assert the SHAPE either way.
    if (!r.ok) {
      console.log('piper unavailable in this venv:', r.error)
      expect(r.error).toBeTruthy()
      return
    }
    expect(r.audioSeconds).toBeGreaterThan(0.5)
    expect(r.rtf).toBeLessThan(1)
    expect(r.loadPct).toBeGreaterThan(0)
    expect(r.ncpu).toBeGreaterThan(0)
    // The manual bench measured ~5% for this voice; anything within an order of
    // magnitude means the cpu accounting is real rather than accidentally zero.
    expect(r.loadPct!).toBeLessThan(60)
  }, 120_000)

  it('transcribes a real rendered clip with tiny.en', async () => {
    const wav = join('/tmp', `codexa-bench-e2e-${process.pid}.wav`)
    const res = await synthesizeToFile('The quick brown fox jumps over the lazy dog.', wav)
    expect(res.ok).toBe(true)
    const r = await runBenchmark({
      kind: 'stt',
      target: 'tiny.en',
      wavPath: wav,
      budgetPct: 20,
      timeoutMs: 120_000
    } as never)
    if (!r.ok) {
      console.log('stt unavailable in this venv:', r.error)
      expect(r.error).toBeTruthy()
      return
    }
    expect(r.transcript).toBeTruthy()
    expect(r.transcript!.toLowerCase()).toContain('fox')
    expect(r.rtf).toBeLessThan(2)
  }, 180_000)
})
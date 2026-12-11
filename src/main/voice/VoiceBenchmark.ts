import { spawn } from 'node:child_process'
import { cpus } from 'node:os'
import { createLogger } from '@shared/logger'
import type { BenchRequest, BenchResult } from '@shared/types'
import { python, voiceEnv } from './plugins/pythonRuntime'
import { STT_MODEL_CHOICES } from './stt/SpeechToText'

const log = createLogger('voice:benchmark')

/**
 * Latency + CPU benchmarking for the local voice pipeline.
 *
 * ── Why a real subprocess ────────────────────────────────────────────────────
 * Every candidate is measured in its OWN python process. That matters for
 * correctness, not tidiness: these libraries keep thread pools alive between
 * calls, and in-process timing measures the third candidate with the first
 * one's threads still resident. A fresh process per candidate also means one
 * engine crashing (a bad quantisation, a missing voice) takes down a
 * benchmark rather than the app.
 *
 * ── Why cpu_seconds per audio_second ────────────────────────────────────────
 * The obvious metric — cpu/wall, i.e. "% of one core" — answers the wrong
 * question. It reports how many threads were saturated, so a 6-thread burst
 * that finishes instantly scores worse than one slow thread doing the same
 * work. What a CPU ceiling is actually about is sustained load: given D
 * seconds of audio, how many CPU-seconds are burned? That is
 *
 *     load% = cpu_seconds / audio_seconds / ncpu * 100
 *
 * which is duty-cycle independent and is the number the ceiling should be
 * compared against. Both figures are returned so the UI can show the more
 * familiar RTF alongside it, but the verdict is computed from load%.
 *
 * A candidate scores FITS only if load <= budget. RTF is reported but never
 * gates the verdict: a model can be realtime (RTF<1) and still be over budget
 * if it saturates the box while it runs.
 */

const SAMPLE_TEXT =
  'Hey, this is a low latency voice pipeline test for the desktop assistant.'

/**
 * The child script. Reads a JSON job on argv, prints one JSON line.
 *
 * Deliberately dependency-free apart from numpy/soundfile (already required by
 * the voice stack) and reports failures as JSON rather than tracebacks, so a
 * missing model surfaces as a readable row in Settings instead of a timeout.
 */
const BENCH_SCRIPT = `
import sys, json, time, os
job = json.loads(sys.argv[1])
out = {"ok": False}
def emit():
    sys.stdout.write(json.dumps(out) + "\\n"); sys.stdout.flush()

def cpu_now():
    # process_time() counts user+sys across ALL threads of this process, which
    # is exactly what a CPU ceiling should measure (a pool spinning on 4
    # threads costs 4x one thread doing the same work).
    return time.process_time()

try:
    kind = job["kind"]
    threads = int(job.get("threads", 2))
    for v in ("OMP_NUM_THREADS", "MKL_NUM_THREADS"):
        os.environ[v] = str(threads)

    if kind == "tts":
        engine = job["target"]
        text = job.get("text", "")
        if engine == "piper":
            from piper import PiperVoice
            v = PiperVoice.load(job["voice_path"])
            list(v.synthesize("warm up"))          # exclude model load from the timing
            t0, c0 = time.perf_counter(), cpu_now()
            ch = list(v.synthesize(text))
            wall, cpu = time.perf_counter() - t0, cpu_now() - c0
            rate = int(v.config.sample_rate) if hasattr(v.config, "sample_rate") else 22050
            adur = len(ch[0].audio_int16_bytes) / 2 / float(rate)
        elif engine == "kokoro":
            from kokoro import KPipeline
            lang = job.get("lang", "a")
            p = KPipeline(lang_code=lang, repo_id="hexgrad/Kokoro-82M")
            for _g, _p, _a in p("warm up", voice=job["voice"]):
                pass
            t0, c0 = time.perf_counter(), cpu_now()
            total = 0
            for _g, _p, a in p(text, voice=job["voice"]):
                total += len(a)
            wall, cpu = time.perf_counter() - t0, cpu_now() - c0
            adur = total / 24000.0
        elif engine == "kittentts":
            from kittentts import KittenTTS
            m = KittenTTS(job.get("model", "KittenML/kitten-tts-nano-0.8"))
            m.generate("warm up")
            t0, c0 = time.perf_counter(), cpu_now()
            au = m.generate(text, speed=1.0)
            wall, cpu = time.perf_counter() - t0, cpu_now() - c0
            arr = au.numpy() if hasattr(au, "numpy") else au
            rate = getattr(m, "sampling_rate", 24000) or 24000
            adur = len(arr) / float(rate)
        else:
            out["error"] = "unknown tts engine: " + str(engine)
            emit(); sys.exit(0)
        out.update(ok=True, audioSeconds=adur, cpuSeconds=cpu, wallSeconds=wall)

    else:  # stt
        import numpy as np, soundfile as sf
        from faster_whisper import WhisperModel
        audio, sr = sf.read(job["wav"], dtype="float32")
        if audio.ndim > 1:
            audio = audio.mean(axis=1)
        if sr != 16000:
            n = int(len(audio) * 16000 / sr)
            audio = np.interp(np.linspace(0, len(audio) - 1, n),
                               np.arange(len(audio)), audio).astype("float32")
        dur = len(audio) / 16000.0
        m = WhisperModel(job["target"], device="cpu", compute_type="int8",
                         cpu_threads=threads, num_workers=1)
        t0, c0 = time.perf_counter(), cpu_now()
        segs, _info = m.transcribe(job["wav"], beam_size=1,
                                   language=job.get("language", "en"),
                                   vad_filter=False)
        txt = " ".join(s.text for s in segs).strip()
        wall, cpu = time.perf_counter() - t0, cpu_now() - c0
        out.update(ok=True, audioSeconds=dur, cpuSeconds=cpu, wallSeconds=wall,
                   transcript=txt)

except Exception as e:
    out["ok"] = False
    out["error"] = "%s: %s" % (type(e).__name__, e)

emit()
`

/**
 * Parse and validate the final structured JSON line emitted by the benchmark
 * subprocess, ignoring any noisy library log lines printed to stdout beforehand.
 */
export function parseBenchmarkStdout(stdout: string, stderr = ''): Record<string, unknown> {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line || !line.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rec = parsed as Record<string, unknown>
      if (typeof rec.ok !== 'boolean') continue
      if (rec.ok) {
        const audioSeconds = Number(rec.audioSeconds)
        const cpuSeconds = Number(rec.cpuSeconds)
        const wallSeconds = Number(rec.wallSeconds)
        if (!Number.isFinite(audioSeconds) || !Number.isFinite(cpuSeconds) || !Number.isFinite(wallSeconds)) {
          log.warn('benchmark child returned invalid numeric schema:', line.slice(0, 200))
          return { ok: false, error: 'benchmark returned invalid metric schema' }
        }
      }
      return rec
    } catch (err) {
      // Keep scanning upward for an earlier valid JSON payload.
      log.debug('skipping non-JSON benchmark stdout line:', (err as Error).message)
    }
  }

  const lastLine = lines[lines.length - 1] ?? ''
  const tail = (lastLine || stderr).trim().slice(0, 200)
  log.warn('benchmark child produced no valid JSON payload:', tail || '(empty)')
  return { ok: false, error: tail || 'no output (exit without result)' }
}

/** Run one job in a fresh python process and parse its single JSON line. */
function runJob(
  py: string,
  job: Record<string, unknown>,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const child = spawn(py, ['-u', '-c', BENCH_SCRIPT, JSON.stringify(job)], {
      env: voiceEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let buf = ''
    let err = ''
    let settled = false
    const done = (v: Record<string, unknown>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch (e) {
        // Already exited between the timer firing and the signal landing — the
        // timeout verdict below is still the right one to report.
        log.warn('benchmark child kill failed:', (e as Error).message)
      }
      done({ ok: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` })
    }, timeoutMs)

    child.stdout.on('data', (d: Buffer) => (buf += d.toString()))
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 800) err += d.toString()
    })
    child.on('error', (e) => done({ ok: false, error: `spawn failed: ${e.message}` }))
    child.on('close', () => {
      done(parseBenchmarkStdout(buf, err))
    })
  })
}

/**
 * Run one benchmark. Never throws — an unavailable engine comes back as an
 * `ok:false` row so a bad target can't break the whole Settings panel.
 */
export async function runBenchmark(
  req: BenchRequest & { voicePath?: string; wavPath?: string; timeoutMs?: number }
): Promise<BenchResult> {
  const ncpu = cpus().length
  const budgetPct = req.budgetPct ?? 20
  const timeoutMs = req.timeoutMs ?? 120_000
  const threads = Math.max(1, Math.round((ncpu * budgetPct) / 100))
  const base: BenchResult = {
    kind: req.kind,
    target: req.target,
    voice: req.voice,
    ok: false,
    ncpu
  }

  const py = await python()
  if (!py) return { ...base, error: 'no python interpreter found' }

  // STT is allow-listed because a model name is a HF repo id that gets imported.
  if (req.kind === 'stt' && !STT_MODEL_CHOICES.includes(req.target)) {
    return { ...base, error: 'not an allowed STT model' }
  }

  // The STT benchmark transcribes a rendered sample so the cost is measured on
  // real speech of a known length; the caller supplies that wav.
  const job: Record<string, unknown> = {
    kind: req.kind,
    target: req.target,
    threads,
    text: SAMPLE_TEXT
  }
  if (req.kind === 'tts') {
    job.voice = req.voice
    if (req.target === 'piper') {
      if (!req.voicePath) return { ...base, error: 'piper needs a voice path' }
      job.voice_path = req.voicePath
    }
    if (req.target === 'kokoro') job.lang = req.voice?.charAt(0) === 'h' ? 'h' : 'a'
  } else {
    if (!req.wavPath) return { ...base, error: 'stt benchmark needs an audio file' }
    job.wav = req.wavPath
    job.language = req.target.endsWith('.en') ? 'en' : 'hi'
  }

  const raw = await runJob(py, job, timeoutMs)
  log.info('benchmark', req.kind, req.target, 'ok=' + Boolean(raw.ok))

  if (raw.ok !== true) {
    return { ...base, error: String(raw.error ?? 'benchmark failed') }
  }
  const audioSeconds = Number(raw.audioSeconds)
  const cpuSeconds = Number(raw.cpuSeconds)
  const wallSeconds = Number(raw.wallSeconds)
  if (!(audioSeconds > 0) || !Number.isFinite(cpuSeconds)) {
    return { ...base, error: 'produced no audio to measure' }
  }
  const loadPct = (cpuSeconds / audioSeconds / ncpu) * 100
  return {
    ...base,
    ok: true,
    audioSeconds,
    cpuSeconds,
    wallSeconds,
    rtf: wallSeconds / audioSeconds,
    loadPct,
    fits: loadPct <= budgetPct,
    transcript: typeof raw.transcript === 'string' ? raw.transcript : undefined
  }
}
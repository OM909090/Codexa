import { useCallback, useMemo, useState } from 'react'
import type { BenchResult, VoiceEngineInfo } from '@shared/types'

/**
 * VoiceBenchmarkPanel — measures the LOCAL engines against a CPU ceiling so the
 * user picks a model from numbers on THIS machine instead of vendor claims.
 *
 * ── What is measured, and why that number ───────────────────────────────────
 * Each row reports two speed figures and they answer different questions:
 *
 *   • RTF (wall / audio) — "can it keep up?" <1 means faster than realtime.
 *   • Load % (cpu-seconds per audio-second, over the whole machine) — "what does
 *     it COST?" This is the one the pass/fail badge uses.
 *
 * They are not interchangeable, which is the trap this panel exists to make
 * visible: a model can be comfortably realtime while still saturating the CPU
 * whenever it runs, which is exactly what "only 20% CPU" is complaining about.
 * A second row may be fast AND cheap, or fast AND ruinous.
 *
 * Measurements are deliberately NOT run automatically — they spawn a python
 * process per candidate and would themselves load the CPU being measured. The
 * user presses the button, so the numbers are taken on an otherwise idle box.
 */

/** Engines offered for measurement. Which ones are usable comes from discovery. */
const TTS_CANDIDATES: { id: string; label: string }[] = [
  { id: 'piper', label: 'Piper' },
  { id: 'kokoro', label: 'Kokoro' },
  { id: 'kittentts', label: 'KittenTTS' }
]

/** STT checkpoints worth measuring; `medium` is included deliberately so the
 *  user can SEE how far over budget it lands rather than taking our word. */
const STT_CANDIDATES: { id: string; label: string }[] = [
  { id: 'tiny.en', label: 'tiny.en' },
  { id: 'base.en', label: 'base.en' },
  { id: 'small.en', label: 'small.en' },
  { id: 'tiny', label: 'tiny (multi)' },
  { id: 'base', label: 'base (multi)' },
  { id: 'small', label: 'small (multi)' }
]

function fmt(n: number | undefined, digits = 2): string {
  return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(digits) : '—'
}

/** A one-word verdict column, kept terse so the number stays the hero. */
function verdict(r: BenchResult): { text: string; tone: 'ok' | 'bad' | 'idle' } {
  if (!r.ok) return { text: 'failed', tone: 'bad' }
  if (r.fits === true) return { text: 'fits', tone: 'ok' }
  if (r.fits === false) return { text: 'over budget', tone: 'bad' }
  return { text: '—', tone: 'idle' }
}

export function VoiceBenchmarkPanel({
  engines,
  activeEngine,
  activeVoice,
  activeSttModel,
  onApply
}: {
  engines: VoiceEngineInfo[]
  activeEngine: string
  activeVoice: string
  activeSttModel: string
  onApply: (patch: { sttModel?: string; engine?: string; voices?: Record<string, string> }) => void
}) {
  const [budget, setBudget] = useState(20)
  const [results, setResults] = useState<BenchResult[]>([])
  const [running, setRunning] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const installedTts = useMemo(
    () => new Set(engines.filter((e) => e.available).map((e) => e.id)),
    [engines]
  )

  /** The voice to benchmark per engine: the selected one, else that engine's first. */
  const voiceFor = useCallback(
    (engineId: string): string => {
      if (engineId === activeEngine && activeVoice) return activeVoice
      const e = engines.find((x) => x.id === engineId)
      return e?.voices[0]?.id ?? ''
    },
    [activeEngine, activeVoice, engines]
  )

  const runOne = useCallback(
    async (kind: 'stt' | 'tts', target: string, voice?: string) => {
      const key = kind === 'stt' ? target : `${target}:${voice ?? ''}`
      setRunning(key)
      setErr(null)
      try {
        const r = await window.codexa.benchmarkVoice({ kind, target, voice, budgetPct: budget })
        setResults((prev) => [...prev.filter((x) => `${x.kind}:${x.target}` !== `${kind}:${target}`), r])
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e))
      } finally {
        setRunning(null)
      }
    },
    [budget]
  )

  /**
   * Runs candidates SEQUENTIALLY, never in parallel. Concurrent benchmarks would
   * compete for the same cores and each row would report inflated load — the
   * whole panel would be wrong in a way that looks plausible.
   */
  const runAll = useCallback(
    async (kind: 'stt' | 'tts') => {
      setErr(null)
      const list = kind === 'stt' ? STT_CANDIDATES : TTS_CANDIDATES.filter((c) => installedTts.has(c.id))
      for (const c of list) {
        if (kind === 'tts' && !voiceFor(c.id)) continue
        await runOne(kind, c.id, kind === 'tts' ? voiceFor(c.id) : undefined)
      }
    },
    [installedTts, runOne, voiceFor]
  )

  const ttsRows = results.filter((r) => r.kind === 'tts')
  const sttRows = results.filter((r) => r.kind === 'stt')

  return (
    <div className="cdx-bench" data-testid="voice-bench">
      <div className="cdx-bench__bar">
        <label className="cdx-bench__budget">
          CPU ceiling
          <input
            type="number"
            min={5}
            max={100}
            step={5}
            value={budget}
            onChange={(e) => setBudget(Math.max(5, Math.min(100, Number(e.target.value) || 20)))}
          />
          % of this machine
        </label>
        <div className="cdx-bench__actions">
          <button className="cdx-btn" disabled={!!running} onClick={() => void runAll('tts')}>
            Measure all voices
          </button>
          <button className="cdx-btn" disabled={!!running} onClick={() => void runAll('stt')}>
            Measure all ears
          </button>
          {results.length > 0 && (
            <button className="cdx-btn cdx-btn--ghost" onClick={() => setResults([])}>
              Clear
            </button>
          )}
        </div>
      </div>

      {err && <p className="cdx-bench__err">{err}</p>}

      {results.length === 0 && (
        <p className="cdx-bench__hint">
          Not measured yet. Each row spawns its own process and takes seconds — larger Whisper
          models take much longer. Run it on an otherwise idle machine, since the measurement
          competes for the same CPU it is trying to measure.
        </p>
      )}

      {(['tts', 'stt'] as const).map((kind) => {
        const rows = kind === 'tts' ? ttsRows : sttRows
        if (rows.length === 0) return null
        return (
          <table className="cdx-bench__table" key={kind}>
            <thead>
              <tr>
                <th>{kind === 'tts' ? 'Voice engine' : 'Speech-to-text'}</th>
                <th title="Real-time factor: seconds of compute per second of audio. Under 1 is faster than realtime.">RTF</th>
                <th title="CPU-seconds burned per second of audio, as a percentage of the whole machine. This decides fit.">Load</th>
                <th />
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const v = verdict(r)
                const isCurrent =
                  kind === 'tts' ? r.target === activeEngine : r.target === activeSttModel
                return (
                  <tr key={`${r.kind}-${r.target}`} data-testid={`bench-row-${r.target}`}>
                    <td>
                      <strong>{r.target}</strong>
                      {r.voice && <span className="cdx-bench__sub">{r.voice}</span>}
                      {isCurrent && <span className="cdx-bench__badge">current</span>}
                    </td>
                    <td>{fmt(r.rtf, 3)}</td>
                    <td>
                      {r.ok ? (
                        <>
                          {fmt(r.loadPct, 1)}%
                          <span className={`cdx-bench__verdict cdx-bench__verdict--${v.tone}`}>{v.text}</span>
                        </>
                      ) : (
                        <span className="cdx-bench__verdict cdx-bench__verdict--bad">{r.error ?? 'failed'}</span>
                      )}
                    </td>
                    <td className="cdx-bench__text">{r.transcript ? `“${r.transcript}”` : ''}</td>
                    <td>
                      {r.ok && !isCurrent && (
                        <button
                          className="cdx-btn cdx-btn--ghost"
                          onClick={() =>
                            kind === 'stt'
                              ? onApply({ sttModel: r.target })
                              : onApply({
                                  engine: r.target,
                                  voices: { [r.target]: r.voice ?? voiceFor(r.target) }
                                })
                          }
                        >
                          Use this
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )
      })}
    </div>
  )
}
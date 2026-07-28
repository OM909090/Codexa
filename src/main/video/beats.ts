import { createLogger } from '@shared/logger'
import { exec, python } from '../voice/plugins/pythonRuntime'

const log = createLogger('video:beats')

/**
 * Beat / tempo detection for "cut on the beat" edits, via `librosa` in the
 * shared voice Python env. librosa is FREE and open-source but an OPTIONAL pip
 * package — when it (or Python) is absent this returns null and the caller
 * degrades to a clear notice rather than failing. Never throws.
 */
const BEAT_SCRIPT = `
import sys, json
try:
    import librosa
except Exception as e:
    sys.stderr.write('no-librosa: ' + repr(e)); sys.exit(3)
path = sys.argv[1]
try:
    y, sr = librosa.load(path, mono=True)
    tempo, beats = librosa.beat.beat_track(y=y, sr=sr)
    bpm = float(tempo[0]) if hasattr(tempo, '__len__') else float(tempo)
    times = librosa.frames_to_time(beats, sr=sr)
    print(json.dumps({"bpm": bpm, "beats": [round(float(t), 3) for t in times]}))
except Exception as e:
    sys.stderr.write('beat-failed: ' + repr(e)); sys.exit(4)
`

/** Detect tempo (BPM) and beat times (seconds) in an audio/video file. */
export async function detectBeats(source: string): Promise<{ bpm: number; beats: number[] } | null> {
  const py = await python()
  if (!py) return null
  try {
    const out = await exec(py, ['-c', BEAT_SCRIPT, source], 180_000)
    const parsed = JSON.parse(out.trim()) as { bpm?: number; beats?: number[] }
    const beats = Array.isArray(parsed.beats) ? parsed.beats.filter((n) => Number.isFinite(n)) : []
    const bpm = Number.isFinite(parsed.bpm) ? Number(parsed.bpm) : 0
    return { bpm, beats }
  } catch (err) {
    // librosa missing, media unreadable, or timeout — degrade, don't crash.
    log.debug('beat detection unavailable', err)
    return null
  }
}

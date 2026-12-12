import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../../core/paths'
import type { VoiceOption } from '@shared/types'
import type { SynthParams } from '../runtime/types'
import { PythonWorkerPlugin } from './PythonWorkerPlugin'
import { PARENT_WATCHDOG } from './workerPrelude'

/** Where Piper voice models (.onnx + .onnx.json) live. */
export const PIPER_VOICES_DIR = join(dataDir(), 'piper-voices')
export const DEFAULT_PIPER_VOICE = 'en_US-lessac-medium'

/**
 * A Piper voice id that is safe to interpolate into a filename.
 *
 * Piper voice packs are named like `en_US-lessac-medium`, `hi_IN-pratham-medium` —
 * letters, digits, `_` and `-`, nothing else. Anything outside that shape is
 * refused (falling back to the default) rather than sanitized into something
 * plausible, because a voice id that needed cleaning was not a voice id.
 *
 * `basename` alone would not be enough: it strips directory traversal but leaves
 * other surprises (a leading `-` reads as a flag to some tooling, and NUL truncates
 * a C string). The allow-list is the whole check.
 */
export function safePiperVoice(voice: string | undefined): string {
  const v = (voice ?? '').trim()
  if (!v) return DEFAULT_PIPER_VOICE
  return /^[A-Za-z0-9_-]+$/.test(v) && v.length <= 64 ? v : DEFAULT_PIPER_VOICE
}
/** Piper's own `noise_w` default — the baseline the emotion's cadence scales. */
const PIPER_DEFAULT_NOISE_W = 0.8

/** Curated Piper voices shown in Settings (downloaded on demand by setup). */
const PIPER_VOICES: VoiceOption[] = [
  { id: 'en_US-lessac-medium', label: 'Lessac (US, clean)', gender: 'female' },
  { id: 'en_US-libritts_r-medium', label: 'LibriTTS-R (US, narrator)', gender: 'female' },
  { id: 'en_US-ryan-high', label: 'Ryan (US, professional)', gender: 'male' },
  { id: 'en_US-amy-medium', label: 'Amy (US, friendly)', gender: 'female' },
  { id: 'en_US-joe-medium', label: 'Joe (US, casual)', gender: 'male' },
  { id: 'en_US-hfc_male-medium', label: 'HFC Male (US)', gender: 'male' },
  { id: 'en_US-hfc_female-medium', label: 'HFC Female (US)', gender: 'female' },
  { id: 'en_GB-alba-medium', label: 'Alba (UK, female)', gender: 'female' }
]

/** List installed Piper voices (curated names present as .onnx in the dir),
 *  falling back to the curated catalog so Settings always shows choices. */
export function listPiperVoices(): VoiceOption[] {
  try {
    const present = new Set(
      existsSync(PIPER_VOICES_DIR)
        ? readdirSync(PIPER_VOICES_DIR)
            .filter((f) => f.endsWith('.onnx'))
            .map((f) => f.replace(/\.onnx$/, ''))
        : []
    )
    const installed = PIPER_VOICES.filter((v) => present.has(v.id))
    return installed.length > 0 ? installed : PIPER_VOICES
  } catch (err) {
    void err
    return PIPER_VOICES
  }
}

/**
 * Persistent Piper worker: loads voice models lazily (cached by path) and
 * answers newline-delimited JSON synth requests. Robust across piper-tts API
 * versions — tries the keyword-arg synthesize signature, then falls back.
 */
const PIPER_WORKER_SCRIPT = `
import sys, json, os, wave
${PARENT_WATCHDOG}
def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\\n"); sys.stdout.flush()
def main():
    try:
        from piper import PiperVoice
    except Exception as e:
        sys.stderr.write("import-failed: " + repr(e) + "\\n"); sys.stderr.flush(); sys.exit(3)
    cache = {}
    def load(model):
        v = cache.get(model)
        if v is not None:
            return v
        cfg = None
        for cand in (model + ".json", model.replace(".onnx", ".onnx.json"), model + ".onnx.json"):
            if os.path.exists(cand):
                cfg = cand; break
        v = PiperVoice.load(model, config_path=cfg) if cfg else PiperVoice.load(model)
        cache[model] = v
        return v
    emit({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        if req.get("cmd") == "quit":
            break
        rid = req.get("id")
        try:
            text = (req.get("text") or "").strip()
            out = req["out"]; model = req["model"]
            if not text or not any(ch.isalnum() for ch in text):
                emit({"id": rid, "ok": False, "error": "no-speakable"}); continue
            if not os.path.exists(model):
                emit({"id": rid, "ok": False, "error": "model-missing: " + model}); continue
            v = load(model)
            ls = float(req.get("length_scale", 1.0))
            ns = float(req.get("noise_scale", 0.667))
            nw = float(req.get("noise_w", 0.8))
            with wave.open(out, "wb") as wf:
                try:
                    v.synthesize(text, wf, length_scale=ls, noise_scale=ns, noise_w=nw)
                except TypeError:
                    v.synthesize(text, wf)
            emit({"id": rid, "ok": True, "out": out})
        except Exception as e:
            emit({"id": rid, "ok": False, "error": repr(e)})
if __name__ == "__main__":
    main()
`

/** Piper — neural TTS with downloadable .onnx voice models. */
export class PiperPlugin extends PythonWorkerPlugin {
  readonly id = 'piper'
  readonly label = 'Piper — neural'

  protected workerScript(): string {
    return PIPER_WORKER_SCRIPT
  }

  protected buildRequest(id: string, text: string, params: SynthParams, out: string): Record<string, unknown> {
    // `safePiperVoice` — the voice id is NOT interpolated into a path raw.
    //
    // `params.voice` reaches here from `settings.voice.voices` (a `z.record`, so any
    // string) or from a `say`-style tool argument. `join(DIR, `${voice}.onnx`)` with
    // `voice = '../../../../etc/shadow'` resolves outside the voices directory
    // entirely, turning a voice preference into an arbitrary-file read by the worker.
    // Sibling engines already allow-list their voice ids (Kitten's VALID_VOICE_IDS);
    // Piper did not.
    const model = join(PIPER_VOICES_DIR, `${safePiperVoice(params.voice)}.onnx`)
    // Piper length_scale is the inverse of speaking rate.
    const lengthScale = params.speed > 0 ? 1 / params.speed : 1
    // Piper is the one local engine that exposes real prosody, so it is the one
    // where an emotion can be more than a tempo change:
    //   noise_scale → pitch/prosody excursion (flat ↔ animated)
    //   noise_w     → per-phoneme duration variance (metronomic ↔ considered)
    // `params.noise` already carries the user's setting scaled by the emotion's
    // variation; noise_w is derived here from Piper's own 0.8 default so the
    // cadence multiplier composes with the engine's baseline rather than
    // replacing it. Clamped to the range the model is trained in.
    const noiseW = Math.min(1.2, Math.max(0.2, PIPER_DEFAULT_NOISE_W * params.prosody.cadence))
    return { id, text, out, model, length_scale: lengthScale, noise_scale: params.noise, noise_w: noiseW }
  }

  listVoices(): VoiceOption[] {
    return listPiperVoices()
  }

  defaultVoice(): string {
    return DEFAULT_PIPER_VOICE
  }
}

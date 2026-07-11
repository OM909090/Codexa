import type { VoiceOption } from '@shared/types'
import type { SynthParams } from '../runtime/types'
import { PythonWorkerPlugin } from './PythonWorkerPlugin'
import { PARENT_WATCHDOG } from './workerPrelude'

/** KittenTTS built-in voices (friendly names accepted by `generate(voice=…)`). */
export const KITTEN_VOICES: VoiceOption[] = [
  { id: 'Leo', label: 'Leo', gender: 'male' },
  { id: 'Bruno', label: 'Bruno', gender: 'male' },
  { id: 'Hugo', label: 'Hugo', gender: 'male' },
  { id: 'Jasper', label: 'Jasper', gender: 'male' },
  { id: 'Luna', label: 'Luna', gender: 'female' },
  { id: 'Bella', label: 'Bella', gender: 'female' },
  { id: 'Rosie', label: 'Rosie', gender: 'female' },
  { id: 'Kiki', label: 'Kiki', gender: 'female' }
]

export const DEFAULT_KITTEN_VOICE = 'Leo'
const DEFAULT_KITTEN_MODEL = 'KittenML/kitten-tts-nano-0.8'

const VALID_VOICE_IDS = new Set(KITTEN_VOICES.map((v) => v.id))

/** Coerce an arbitrary voice string to a known KittenTTS voice. */
function normalizeVoice(voice: string | undefined): string {
  const v = (voice ?? '').trim()
  if (VALID_VOICE_IDS.has(v)) return v
  if (/^expr-voice-\d+-[mf]$/.test(v)) return v
  return DEFAULT_KITTEN_VOICE
}

/**
 * Persistent KittenTTS worker: loads a tiny CPU ONNX model once, then answers
 * newline-delimited JSON synth requests → 24 kHz wav. Reports import/model-load
 * failures with distinct exit codes so the runtime can fall back cleanly.
 */
const TTS_WORKER_SCRIPT = `
import sys, json, os
${PARENT_WATCHDOG}
def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()
def main():
    model_id = os.environ.get("CODEXA_TTS_MODEL") or "${DEFAULT_KITTEN_MODEL}"
    try:
        from kittentts import KittenTTS
        import soundfile as sf
    except Exception as e:
        sys.stderr.write("import-failed: " + repr(e) + "\\n"); sys.stderr.flush()
        sys.exit(3)
    try:
        model = KittenTTS(model_id)
    except Exception as e:
        sys.stderr.write("model-load-failed: " + repr(e) + "\\n"); sys.stderr.flush()
        sys.exit(4)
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
            voice = req.get("voice") or "${DEFAULT_KITTEN_VOICE}"
            out = req["out"]
            if not text:
                emit({"id": rid, "ok": False, "error": "empty text"}); continue
            if not any(ch.isalnum() for ch in text):
                emit({"id": rid, "ok": False, "error": "no-speakable"}); continue
            audio = model.generate(text, voice=voice)
            if audio is None or len(audio) == 0:
                emit({"id": rid, "ok": False, "error": "empty-audio"}); continue
            sf.write(out, audio, 24000)
            emit({"id": rid, "ok": True, "out": out})
        except Exception as e:
            emit({"id": rid, "ok": False, "error": repr(e)})
if __name__ == "__main__":
    main()
`

/** KittenTTS — a tiny CPU model kept as the universal fallback engine. */
export class KittenPlugin extends PythonWorkerPlugin {
  readonly id = 'kitten'
  readonly label = 'KittenTTS — tiny fallback'

  protected workerScript(): string {
    return TTS_WORKER_SCRIPT
  }

  protected buildRequest(id: string, text: string, params: SynthParams, out: string): Record<string, unknown> {
    return { id, text, out, voice: normalizeVoice(params.voice) }
  }

  listVoices(): VoiceOption[] {
    return KITTEN_VOICES
  }

  defaultVoice(): string {
    return DEFAULT_KITTEN_VOICE
  }
}

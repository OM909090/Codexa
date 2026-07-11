import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { VoiceOption } from '@shared/types'
import type { SynthParams } from '../runtime/types'
import { PythonWorkerPlugin } from './PythonWorkerPlugin'
import { PARENT_WATCHDOG } from './workerPrelude'

export const DEFAULT_KOKORO_VOICE = 'af_heart'

/** Kokoro language codes (the voice id's first letter) → human label. */
const KOKORO_LANGS: Record<string, string> = {
  a: 'American English',
  b: 'British English',
  j: 'Japanese',
  z: 'Mandarin Chinese',
  e: 'Spanish',
  f: 'French',
  h: 'Hindi',
  i: 'Italian',
  p: 'Brazilian Portuguese'
}

/** Published quality grades for the Kokoro voices that have them. */
const KOKORO_GRADES: Record<string, string> = {
  af_heart: 'A',
  af_bella: 'A-',
  af_nicole: 'B-',
  bf_emma: 'B-',
  ff_siwis: 'B-',
  jf_alpha: 'C+',
  hf_alpha: 'C',
  hf_beta: 'C',
  hm_omega: 'C',
  hm_psi: 'C'
}

/** Well-known Kokoro voices to offer when none are downloaded yet. */
const KOKORO_FALLBACK_IDS = ['af_heart', 'af_bella', 'af_nicole', 'bf_emma', 'am_michael', 'bm_george']

/** Derive display metadata for a Kokoro voice id (`<lang><gender>_<name>`). */
function kokoroMeta(id: string, downloaded: boolean): VoiceOption {
  const lang = KOKORO_LANGS[id.charAt(0)] ?? 'Other'
  const g = id.charAt(1)
  const gender: 'male' | 'female' | undefined = g === 'm' ? 'male' : g === 'f' ? 'female' : undefined
  const name = id.includes('_') ? id.slice(id.indexOf('_') + 1) : id
  const label = name.charAt(0).toUpperCase() + name.slice(1)
  return { id, label, gender, lang, grade: KOKORO_GRADES[id], downloaded }
}

/** Locate the downloaded Kokoro voices directory in the HF cache, if present. */
function kokoroVoicesDir(): string | null {
  const base = join(homedir(), '.cache', 'huggingface', 'hub', 'models--hexgrad--Kokoro-82M', 'snapshots')
  if (!existsSync(base)) return null
  try {
    for (const snap of readdirSync(base)) {
      const vd = join(base, snap, 'voices')
      if (existsSync(vd)) return vd
    }
  } catch {
    /* ignore */
  }
  return null
}

/** Enumerate Kokoro voices from the downloaded set (real discovery). */
export function listKokoroVoices(): VoiceOption[] {
  const dir = kokoroVoicesDir()
  if (!dir) return KOKORO_FALLBACK_IDS.map((id) => kokoroMeta(id, false))
  try {
    const ids = readdirSync(dir)
      .filter((f) => f.endsWith('.pt'))
      .map((f) => f.replace(/\.pt$/, ''))
      .sort()
    return ids.length > 0 ? ids.map((id) => kokoroMeta(id, true)) : KOKORO_FALLBACK_IDS.map((id) => kokoroMeta(id, false))
  } catch {
    return KOKORO_FALLBACK_IDS.map((id) => kokoroMeta(id, false))
  }
}

/**
 * Persistent Kokoro worker: loads a `KPipeline` per language (derived from the
 * voice id's first letter), cached, and synthesizes newline-delimited JSON
 * requests → 24 kHz wav. The model load is heavy (torch) so the first request
 * gets a generous timeout.
 */
const KOKORO_WORKER_SCRIPT = `
import sys, json, os, warnings
warnings.filterwarnings("ignore")
${PARENT_WATCHDOG}
def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\\n"); sys.stdout.flush()
def main():
    try:
        import numpy as np
        import soundfile as sf
        from kokoro import KPipeline
    except Exception as e:
        sys.stderr.write("import-failed: " + repr(e) + "\\n"); sys.stderr.flush(); sys.exit(3)
    pipes = {}
    def pipe(lang):
        p = pipes.get(lang)
        if p is None:
            try:
                p = KPipeline(lang_code=lang, repo_id="hexgrad/Kokoro-82M")
            except TypeError:
                p = KPipeline(lang_code=lang)
            pipes[lang] = p
        return p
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
            out = req["out"]; voice = req.get("voice") or "af_heart"
            speed = float(req.get("speed", 1.0))
            if not text or not any(ch.isalnum() for ch in text):
                emit({"id": rid, "ok": False, "error": "no-speakable"}); continue
            lang = voice[0] if voice else "a"
            chunks = []
            for _, _, audio in pipe(lang)(text, voice=voice, speed=speed):
                if audio is None:
                    continue
                chunks.append(audio.numpy() if hasattr(audio, "numpy") else np.asarray(audio))
            if not chunks:
                emit({"id": rid, "ok": False, "error": "empty-audio"}); continue
            sf.write(out, np.concatenate(chunks), 24000)
            emit({"id": rid, "ok": True, "out": out})
        except Exception as e:
            emit({"id": rid, "ok": False, "error": repr(e)})
if __name__ == "__main__":
    main()
`

/** Kokoro — neural, multilingual (the default, best-quality local engine). */
export class KokoroPlugin extends PythonWorkerPlugin {
  readonly id = 'kokoro'
  readonly label = 'Kokoro — neural, multilingual (best)'
  protected readonly readyTimeoutMs = 90_000
  protected readonly synthTimeoutMs = 45_000

  protected workerScript(): string {
    return KOKORO_WORKER_SCRIPT
  }

  protected buildRequest(id: string, text: string, params: SynthParams, out: string): Record<string, unknown> {
    return { id, text, out, voice: params.voice || DEFAULT_KOKORO_VOICE, speed: params.speed }
  }

  listVoices(): VoiceOption[] {
    return listKokoroVoices()
  }

  defaultVoice(): string {
    return DEFAULT_KOKORO_VOICE
  }
}

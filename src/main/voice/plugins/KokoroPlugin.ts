import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { VoiceOption } from '@shared/types'
import type { SynthParams } from '../runtime/types'
import { PythonWorkerPlugin } from './PythonWorkerPlugin'
import { PARENT_WATCHDOG } from './workerPrelude'
import { splitByScript, type TextScript } from './scriptRouting'
import { prosodyFor } from '../runtime/EmotionAnalyzer'
import { createLogger } from '@shared/logger'

const kokoroLog = createLogger('voice:kokoro')

/**
 * Devanagari warm-up line ("all right") — short, genuinely pronounceable, and
 * only there to force the Hindi phonemizer frontend to be built.
 */
const HINDI_WARMUP_TEXT = 'ठीक है।'

export const DEFAULT_KOKORO_VOICE = 'af_heart'

/**
 * Kokoro's `lang_code` for Hindi (Devanagari), and the fallback for Latin text.
 *
 * Kokoro is ONE model with per-language phonemizer frontends selected by
 * `lang_code`, and a voice is just a 256-dim style vector. Those two facts are
 * what make a single voice bilingual: the same voice pack can be driven through
 * the Hindi frontend for Devanagari and the English frontend for Latin, and the
 * speaker's identity — the thing a user recognises — does not change between them.
 */
const HINDI_LANG_CODE = 'h'
const LATIN_FALLBACK_LANG_CODE = 'a'

/** Kokoro lang codes whose frontend expects Latin script. */
const LATIN_LANG_CODES = new Set(['a', 'b', 'e', 'f', 'i', 'p'])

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

/** Well-known Kokoro voices to offer when none are downloaded yet. Includes the
 *  Hindi pair (hf_alpha / hm_psi): Kokoro's Hindi frontend is a headline
 *  capability, and without them a fresh install offers no Hindi voice at all. */
const KOKORO_FALLBACK_IDS = ['af_heart', 'af_bella', 'af_nicole', 'bf_emma', 'am_michael', 'bm_george', 'hf_alpha', 'hm_psi']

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
  } catch (err) {
    void err
  }
  return null
}

/**
 * Which Kokoro `lang_code` should read a given script, for a given voice.
 *
 * Devanagari always goes to the Hindi frontend — it is the only one that can
 * pronounce it. Latin text goes to the voice's OWN language when that language
 * is Latin-script, and to English otherwise. So `hm_psi` (a Hindi voice) reads
 * Devanagari as Hindi and Latin as English, while `af_heart` (an English voice)
 * reads Latin as English and Devanagari as Hindi. Either way one voice covers
 * both languages, which is what a bilingual speaker sounds like.
 */
export function kokoroLangCode(voice: string, script: TextScript): string {
  if (script === 'devanagari') return HINDI_LANG_CODE
  const base = voice.charAt(0)
  return LATIN_LANG_CODES.has(base) ? base : LATIN_FALLBACK_LANG_CODE
}

/**
 * Split a line into per-language synthesis segments for one voice.
 *
 * Exported so the routing can be tested without spawning a model: this decides
 * whether Hindi is pronounced or read out as gibberish, so it is worth pinning.
 */
export function kokoroSegments(text: string, voice: string): Array<{ text: string; lang: string }> {
  return splitByScript(text).map((run) => ({ text: run.text, lang: kokoroLangCode(voice, run.script) }))
}

/** Enumerate Kokoro voices from the downloaded set (real discovery), unioned
 *  with the well-known fallback IDs so the catalogue always offers the Hindi
 *  pair even when only a subset is downloaded (a partial HF cache otherwise
 *  hides voices the backend can synthesize on demand). The `downloaded` flag
 *  stays truthful per voice — fallback-only entries read `false`. */
export function listKokoroVoices(): VoiceOption[] {
  const dir = kokoroVoicesDir()
  if (!dir) return KOKORO_FALLBACK_IDS.map((id) => kokoroMeta(id, false))
  try {
    const ids = readdirSync(dir)
      .filter((f) => f.endsWith('.pt'))
      .map((f) => f.replace(/\.pt$/, ''))
      .sort()
    if (ids.length === 0) return KOKORO_FALLBACK_IDS.map((id) => kokoroMeta(id, false))
    const downloaded = new Set(ids)
    const merged = [...ids, ...KOKORO_FALLBACK_IDS.filter((id) => !downloaded.has(id))].sort()
    return merged.map((id) => kokoroMeta(id, downloaded.has(id)))
  } catch (err) {
    void err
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
    # 40 ms of silence inserted only where the language actually changes.
    JOINT = np.zeros(int(24000 * 0.04), dtype=np.float32)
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
            out = req["out"]; voice = req.get("voice") or "af_heart"
            speed = float(req.get("speed", 1.0))
            # Segments carry their own lang_code so ONE voice can switch language
            # mid-sentence. Single-language lines are simply a single segment.
            segments = [s for s in (req.get("segments") or []) if (s.get("text") or "").strip()]
            if not segments or not any(ch.isalnum() for s in segments for ch in s["text"]):
                emit({"id": rid, "ok": False, "error": "no-speakable"}); continue
            chunks = []
            for seg in segments:
                lang = seg.get("lang") or (voice[0] if voice else "a")
                for _, _, audio in pipe(lang)(seg["text"].strip(), voice=voice, speed=speed):
                    if audio is None:
                        continue
                    arr = audio.numpy() if hasattr(audio, "numpy") else np.asarray(audio)
                    arr = np.asarray(arr, dtype=np.float32).reshape(-1)
                    if arr.size == 0:
                        continue
                    # A short pause between language switches; without it the join
                    # is audible as a clipped consonant where two passes meet.
                    if chunks:
                        chunks.append(JOINT)
                    chunks.append(arr)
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
/**
 * Reject any voice id that is not a plain Kokoro voice name.
 *
 * WHY THIS IS A SECURITY BOUNDARY, not a formatting nicety: the worker hands
 * `voice` straight to `KPipeline`, which resolves it to
 * `<voices_dir>/<voice>.pt` and `torch.load`s that path. `voice` is
 * AGENT-REACHABLE — `synthesize_speech` takes a `voice` argument straight from
 * model input — so an unvalidated id was a path-traversal primitive into a
 * pickle deserializer: `voice: "../../../../tmp/anything"` made the worker load
 * an arbitrary file. Same bug class this codebase already fixed twice elsewhere
 * (the MCP command validator and the media-path jail), so it is enforced here
 * rather than trusted.
 *
 * A real voice id is `<lang><gender>_<name>` (`af_heart`, `hm_psi`, `zf_xiaobei`)
 * — lowercase letters, digits and a single underscore. Anything containing a
 * separator, a dot or a slash cannot be a voice and is refused up front.
 */
const KOKORO_VOICE_RE = /^[a-z]{2}_[a-z0-9_]+$/

export function isValidKokoroVoice(voice: string): boolean {
  const v = (voice ?? '').trim()
  if (!v || v.length > 64) return false
  if (v.includes('..') || v.includes('/') || v.includes('\\')) return false
  return KOKORO_VOICE_RE.test(v)
}

export class KokoroPlugin extends PythonWorkerPlugin {
  readonly id = 'kokoro'
  readonly label = 'Kokoro — neural, multilingual (best)'
  protected readonly readyTimeoutMs = 90_000
  protected readonly synthTimeoutMs = 45_000

  protected workerScript(): string {
    return KOKORO_WORKER_SCRIPT
  }

  protected buildRequest(id: string, text: string, params: SynthParams, out: string): Record<string, unknown> {
    // Validate at the chokepoint (see isValidKokoroVoice). A bad id falls back
    // to the default voice rather than reaching the worker, so no caller —
    // agent input included — can steer it at an arbitrary path.
    const requested = (params.voice || '').trim()
    const voice = isValidKokoroVoice(requested) ? requested : DEFAULT_KOKORO_VOICE
    if (requested && !isValidKokoroVoice(requested)) {
      kokoroLog.warn('refused an invalid Kokoro voice id; using the default', { requested })
    }
    return { id, out, voice, speed: params.speed, segments: kokoroSegments(text, voice) }
  }

  /**
   * Warm BOTH phonemizer frontends, not just the English one.
   *
   * The worker builds a `KPipeline` per `lang_code` lazily, so the base warm-up —
   * which speaks one English phrase — leaves the Hindi frontend unbuilt. Measured
   * here, that cost ~2.5 s and it landed on the user's first Hindi sentence, as
   * silence after they had already stopped talking. Since a single voice is now
   * expected to switch language mid-conversation, both frontends have to exist
   * before the conversation starts.
   *
   * The pipelines are cached per language and shared across voices, so warming
   * with the default voice prepares the Hindi frontend for whichever voice the
   * user actually selects. Best-effort, like the base implementation: a failure
   * only means the old lazy-load behaviour, so it is logged and swallowed.
   */
  override async warmup(signal: AbortSignal): Promise<boolean> {
    const english = await super.warmup(signal)
    if (!english || signal.aborted) return english
    try {
      const audio = await this.generate(
        HINDI_WARMUP_TEXT,
        { voice: this.defaultVoice(), speed: 1, noise: 0.667, emotion: 'neutral', prosody: prosodyFor('neutral') },
        signal
      )
      if (!audio) this.hindiWarmFailed('no audio from the Hindi frontend')
      return true
    } catch (err) {
      this.hindiWarmFailed((err as Error).message)
      return true
    }
  }

  private hindiWarmFailed(detail: string): void {
    // Not fatal: Hindi still works, it just pays the frontend load once. Worth a
    // line because the symptom is otherwise "the first Hindi reply was slow".
    kokoroLog.warn(`kokoro Hindi frontend not pre-warmed (${detail}) — the first Hindi line will pay the load`)
  }

  listVoices(): VoiceOption[] {
    return listKokoroVoices()
  }

  defaultVoice(): string {
    return DEFAULT_KOKORO_VOICE
  }
}
